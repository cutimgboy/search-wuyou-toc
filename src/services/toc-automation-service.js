const { isSqlitePool } = require('../db/sqlite-pool');

function dateOnly(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function minuteOfDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return 0;
  return d.getHours() * 60 + d.getMinutes();
}

function safeJson(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

// 逐 job 填 inbox_drain 三 Map(供 followup-loop drain 路径按 thread.encryptJobId 路由)。
// 抽成纯函数:dispatcher(PG,sourcing_customization 是对象)与 toC(SQLite,是 JSON 字符串)各自
// 提供 jobRows / resolveJobContext / parseJson,避免两份 Map 逻辑各自演化。
async function buildInboxDrainMaps(jobRows, { resolveJobContext, parseJson }) {
  const jobsByEncryptId = new Map();
  const jobContextByJobKey = new Map();
  const sourcingByJobKey = new Map();
  for (const j of jobRows || []) {
    if (j.boss_encrypt_job_id) jobsByEncryptId.set(j.boss_encrypt_job_id, j);
    try {
      const ctx = await resolveJobContext(j.job_key);
      if (ctx) jobContextByJobKey.set(j.job_key, ctx);
    } catch (_) {
      // 单 job 失败不阻塞整体 drain;该 thread 在 followup-loop 里走 unknown 兜底(仅消红点)
    }
    const sc = parseJson(j.sourcing_customization, null);
    if (sc && typeof sc === 'object') sourcingByJobKey.set(j.job_key, sc);
  }
  return { jobsByEncryptId, jobContextByJobKey, sourcingByJobKey };
}

class TocAutomationService {
  constructor({
    pool,
    agentService,
    jobService,
    planService = null,
    runtimeStateService = null,
    sourceLoopService = null,
    followupLoopService = null,
    bossCliRunner = null,
    nowProvider = () => new Date()
  }) {
    this.pool = pool;
    this.agentService = agentService;
    this.jobService = jobService;
    this.planService = planService;
    this.runtimeStateService = runtimeStateService;
    this.sourceLoopService = sourceLoopService;
    this.followupLoopService = followupLoopService;
    this.bossCliRunner = bossCliRunner;
    this.nowProvider = nowProvider;
    this.isSqlite = isSqlitePool(pool);
    this.abortControllers = new Map();
  }

  async startJobSync() {
    if (!this.jobService?.triggerSync) {
      throw new Error('job_service_not_configured');
    }
    return this.jobService.triggerSync({ hrAccountId: null });
  }

  async startSourceOnce({ jobKey = null, targetCount = null, planSlotRunId = null, reason = 'manual' } = {}) {
    if (!this.sourceLoopService?.run) {
      throw new Error('source_loop_not_configured');
    }
    const job = jobKey ? await this.#findJobByKey(jobKey) : await this.#findFirstOpenJob();
    if (!job) {
      throw new Error('job_not_found');
    }

    const timestamp = this.nowProvider().toISOString();
    const run = await this.agentService.createRun({
      runKey: `source:${job.job_key}:${timestamp}`,
      jobKey: job.job_key,
      mode: 'source',
      planSlotRunId
    });
    await this.agentService.markRunStarted({ runId: run.id, occurredAt: timestamp });
    await this.agentService.recordRunEvent({
      runId: run.id,
      eventId: `toc-source-start:${run.id}`,
      occurredAt: timestamp,
      eventType: 'toc_source_run_started',
      stage: 'bootstrap',
      message: 'TOC source run started',
      payload: {
        reason,
        jobKey: job.job_key,
        targetCount: Number.isFinite(Number(targetCount)) ? Number(targetCount) : null,
        planSlotRunId: planSlotRunId || null
      }
    });

    const controller = new AbortController();
    this.abortControllers.set(Number(run.id), controller);
    const finished = this.#executeSourceRun({
      runId: run.id,
      jobKey: job.job_key,
      targetCount: Number.isFinite(Number(targetCount)) ? Number(targetCount) : null,
      planSlotRunId,
      signal: controller.signal
    }).catch((error) => {
      console.error(`[toc-automation] source run ${run.id} failed: ${error.message}`);
      return { ok: false, error: error.message };
    }).finally(() => {
      this.abortControllers.delete(Number(run.id));
    });

    return {
      ok: true,
      runId: run.id,
      runKey: run.runKey,
      jobKey: job.job_key,
      status: 'running',
      finished
    };
  }

  async stopRun(runId) {
    const id = Number(runId);
    if (!Number.isFinite(id) || id <= 0) {
      return { ok: false, reason: 'invalid_run_id' };
    }
    const status = await this.agentService.getRunStatus?.(id);
    if (!status) {
      return { ok: false, reason: 'run_not_found' };
    }
    if (['completed', 'failed', 'stopped'].includes(status)) {
      return { ok: true, runId: id, status, message: '任务已结束' };
    }

    const controller = this.abortControllers.get(id);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }

    await this.agentService.stopRun({
      runId: id,
      eventId: `toc-run-stop:${id}:${new Date().toISOString()}`,
      message: 'TOC user stopped run',
      payload: {
        source: 'toc-app',
        abortedActiveController: Boolean(controller)
      }
    });
    return {
      ok: true,
      runId: id,
      status: 'stopped',
      aborted: Boolean(controller),
      message: controller ? '已发送停止信号' : '已标记停止'
    };
  }

  async tick(now = this.nowProvider()) {
    if (!this.isSqlite) return { ok: true, handled: false, reason: 'not_sqlite' };
    if (!this.planService) return { ok: true, handled: false, reason: 'plan_service_not_configured' };

    const runtime = this.runtimeStateService?.getState
      ? await this.runtimeStateService.getState({ bossAccountId: 1 })
      : { pause_state: 'running' };
    if (runtime && runtime.pause_state !== 'running') {
      return { ok: true, handled: false, reason: 'paused' };
    }

    const active = await this.#findActiveRun();
    if (active) return { ok: true, handled: false, reason: 'run_already_active', runId: active.id };

    const plan = await this.planService.getPlanByBossAccountId(1);
    if (!plan || plan.status !== 'active') return { ok: true, handled: false, reason: 'plan_not_active' };

    const slot = (plan.slots || [])
      .filter((item) => Boolean(item.applicable_days?.[now.getDay()]))
      .filter((item) => item.start_minute <= minuteOfDay(now) && minuteOfDay(now) < item.end_minute)
      .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id)[0] || null;
    if (!slot) return { ok: true, handled: false, reason: 'no_current_slot' };

    const already = await this.#findSlotRunForDate(slot.id, dateOnly(now));
    if (already) return { ok: true, handled: false, reason: 'slot_already_handled', slotRunId: already.id };

    const slotJob = (slot.jobs || []).slice().sort((a, b) => Number(a.position || 0) - Number(b.position || 0))[0] || null;
    if (!slotJob) return { ok: true, handled: false, reason: 'slot_has_no_jobs' };
    const job = await this.#findJobById(slotJob.job_id);
    if (!job) return { ok: true, handled: false, reason: 'slot_job_not_found' };

    const snapshot = {
      source: 'toc-plan-runner',
      slotType: slot.slot_type,
      jobId: job.id,
      jobKey: job.job_key,
      allocation: slotJob.allocation || null,
      startedAt: now.toISOString()
    };
    const inserted = await this.pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, is_terminal, status, snapshot, started_at)
       values ($1, $2, $3, 0, 'running', $4, $5)
       returning *`,
      [slot.id, plan.id, dateOnly(now), snapshot, now.toISOString()]
    );
    const slotRun = inserted.rows[0];
    const slotType = slot.slot_type;          // 方案 B' 下恒为 'greeting'
    const started = await this.startSourceOnce({
      jobKey: job.job_key,
      targetCount: slotType === 'greeting' ? slotJob.allocation : null,
      planSlotRunId: slotRun.id,
      reason: 'plan_tick'
    });

    const finished = started.finished
      // 1) in-run peek:复用刚跑完、session 仍存活的 source runId 读全局未读 badge(BLOCKER 修复)
      .then(async (result) => {
        const residualBadge = await this.#peekResidualBadge(started.runId);
        return { result, residualBadge };
      })
      // 2) plan_slot_runs 收尾
      .then(async ({ result, residualBadge }) => {
        const status = result?.ok === false ? 'skipped' : 'completed';
        const latest = await this.#findSlotRunById(slotRun.id);
        const nextSnapshot = {
          ...safeJson(latest?.snapshot, snapshot),
          finishedAt: new Date().toISOString(),
          runId: started.runId,
          residualBadge,
          result: result || null
        };
        await this.pool.query(
          `update plan_slot_runs
              set status = $2,
                  snapshot = $3,
                  finished_at = current_timestamp,
                  updated_at = current_timestamp
            where id = $1`,
          [slotRun.id, status, nextSnapshot]
        );
        return { result, residualBadge };
      })
      // 3) 方案 B' 主动复聊触发链:greeting slot.metadata.rechatEnabled 时对该 job 追加 rechat
      .then(async ({ result, residualBadge }) => {
        try {
          await this.#maybeRunRechat(slot, job, now);
        } catch (e) {
          console.warn(`[toc-automation] rechat after greeting failed: ${e.message}`);
        }
        return { result, residualBadge };
      })
      // 4) 收尾 inbox_drain:残留 badge>0 才新建 drain run(该 run 由 followup-loop 自行 bindTarget)
      .then(async ({ result, residualBadge }) => {
        try {
          await this.#maybeDrainInbox({ residualBadge, now });
        } catch (e) {
          console.warn(`[toc-automation] inbox_drain after run failed: ${e.message}`);
        }
        return result;
      })
      .catch(async (error) => {
        const latest = await this.#findSlotRunById(slotRun.id);
        await this.pool.query(
          `update plan_slot_runs
              set status = 'skipped',
                  snapshot = $2,
                  finished_at = current_timestamp,
                  updated_at = current_timestamp
            where id = $1`,
          [slotRun.id, { ...safeJson(latest?.snapshot, snapshot), error: error.message }]
        );
        throw error;
      });

    return {
      ok: true,
      handled: true,
      runId: started.runId,
      slotRunId: slotRun.id,
      jobKey: job.job_key,
      finished
    };
  }

  // 通用 loop run 执行器:source / followup / inbox_drain 三处共用三段式
  // (markBrowserBusy → loopService.run → 终态守卫 → finally releaseBrowser),避免守卫逻辑漂移。
  // 不传 bossCliRunner —— 各 loopService 用注入 singleton(对齐原 source 行为)。
  async #executeLoopRun({ runId, loopService, runOpts, eventPrefix }) {
    try {
      await this.#markBrowserBusy(runId);
      const result = await loopService.run({ runId, signal: runOpts.signal, ...runOpts.options });
      const status = await this.agentService.getRunStatus?.(runId);
      if (!this.#isTerminalStatus(status)) {
        await this.agentService.completeRun({
          runId,
          eventId: `${eventPrefix}-complete:${runId}`,
          payload: result?.stats || result || {}
        });
      }
      return result || { ok: true };
    } catch (error) {
      const status = await this.agentService.getRunStatus?.(runId);
      if (!this.#isTerminalStatus(status)) {
        await this.agentService.failRun({
          runId,
          eventId: `${eventPrefix}-fail:${runId}`,
          message: error.message || `${eventPrefix} run failed`,
          payload: { reason: error.message || `${eventPrefix}_run_failed` }
        });
      }
      throw error;
    } finally {
      await this.#releaseBrowser(runId);
    }
  }

  #isTerminalStatus(status) {
    return ['completed', 'failed', 'stopped'].includes(status);
  }

  async #executeSourceRun({ runId, jobKey, targetCount, signal }) {
    return this.#executeLoopRun({
      runId,
      loopService: this.sourceLoopService,
      eventPrefix: 'toc-source',
      runOpts: {
        signal,
        options: {
          jobKey,
          ...(Number.isFinite(Number(targetCount)) ? { targetCount: Number(targetCount) } : {})
        }
      }
    });
  }

  // followup(未读处理 + 末尾复聊) / rechat(仅主动复聊) 入口,与 startSourceOnce 同构。
  async startFollowupOnce({
    jobKey,
    mode = 'followup',
    interactionTypes = null,
    rechatMaxScanDays = null,
    rechatConsecutiveOutboundLimit = null,
    planSlotRunId = null,
    reason = 'manual'
  } = {}) {
    if (!this.followupLoopService?.run) throw new Error('followup_loop_not_configured');
    const job = await this.#findJobByKey(jobKey);
    if (!job) throw new Error('job_not_found');

    const timestamp = this.nowProvider().toISOString();
    const run = await this.agentService.createRun({
      runKey: `${mode}:${job.job_key}:${timestamp}`,
      jobKey: job.job_key,
      mode,
      planSlotRunId
    });
    await this.agentService.markRunStarted({ runId: run.id, occurredAt: timestamp });
    await this.agentService.recordRunEvent({
      runId: run.id,
      eventId: `toc-followup-start:${run.id}`,
      occurredAt: timestamp,
      eventType: 'toc_followup_run_started',
      stage: 'bootstrap',
      message: `TOC ${mode} run started`,
      payload: { reason, mode, jobKey: job.job_key, interactionTypes, planSlotRunId: planSlotRunId || null }
    });

    const controller = new AbortController();
    this.abortControllers.set(Number(run.id), controller);
    const finished = this.#executeFollowupRun({
      runId: run.id,
      jobKey: job.job_key,
      mode,
      interactionTypes,
      rechatMaxScanDays,
      rechatConsecutiveOutboundLimit,
      signal: controller.signal
    }).catch((error) => {
      console.error(`[toc-automation] ${mode} run ${run.id} failed: ${error.message}`);
      return { ok: false, error: error.message };
    }).finally(() => {
      this.abortControllers.delete(Number(run.id));
    });

    return { ok: true, runId: run.id, runKey: run.runKey, jobKey: job.job_key, status: 'running', finished };
  }

  async #executeFollowupRun({ runId, jobKey, mode = 'followup', interactionTypes, rechatMaxScanDays, rechatConsecutiveOutboundLimit, signal }) {
    return this.#executeLoopRun({
      runId,
      loopService: this.followupLoopService,
      eventPrefix: 'toc-followup',
      runOpts: {
        signal,
        options: {
          jobKey,
          mode,
          ...(Array.isArray(interactionTypes) && interactionTypes.length ? { interactionTypes } : {}),
          ...(Number.isFinite(Number(rechatMaxScanDays)) ? { rechatMaxScanDays: Number(rechatMaxScanDays) } : {}),
          ...(Number.isFinite(Number(rechatConsecutiveOutboundLimit)) ? { rechatConsecutiveOutboundLimit: Number(rechatConsecutiveOutboundLimit) } : {})
        }
      }
    });
  }

  // BLOCKER 修复:复用刚跑完的 source/followup runId(其 CLI session 仍在、targetId 可读)读全局
  // 未读 badge。绝不在无 session 的新 run 上 peek。retry 5×800ms 等 recommend 页 .menu-chat-badge
  // hydrate(对照 plan-dispatcher post-loop peek:导航回 recommend 后 badge 可能尚未渲染)。
  async #peekResidualBadge(runId) {
    if (!this.bossCliRunner?.peekChatUnreadCount || !runId) return 0;
    const maxAttempts = 5;
    let badge = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 800));
      try {
        const peek = await this.bossCliRunner.peekChatUnreadCount({ runId });
        badge = Number(peek?.count || 0);
        if (badge > 0) break;
      } catch (err) {
        console.warn(`[toc-automation] peek attempt ${attempt + 1} failed for run ${runId}: ${err.message}`);
      }
    }
    return badge;
  }

  // 方案 B' 主动复聊触发链:greeting slot.metadata.rechatEnabled 时,在 source run 收尾后
  // (浏览器已 release)显式起一个 mode='rechat' run(只跑主动复聊阶段:沉默者顶一下/到上限停)。
  // 这是 toC 中唯一、明确的复聊触发链 —— source 走 sourceLoopService,根本不进 followup-loop。
  async #maybeRunRechat(slot, job, now = this.nowProvider()) {
    if (!this.followupLoopService?.run) return { ok: true, skipped: 'not_configured' };
    const slotMeta = safeJson(slot?.metadata, {});
    if (!slotMeta.rechatEnabled) return { ok: true, skipped: 'rechat_disabled' };

    const sc = safeJson(job?.sourcing_customization, {});
    const started = await this.startFollowupOnce({
      jobKey: job.job_key,
      mode: 'rechat',
      interactionTypes: Array.isArray(sc.interactionTypes) ? sc.interactionTypes : null,
      rechatMaxScanDays: sc.rechatMaxScanDays ?? null,
      rechatConsecutiveOutboundLimit: sc.rechatConsecutiveOutboundLimit ?? null,
      planSlotRunId: null,
      reason: 'plan_tick_rechat'
    });
    return await started.finished;   // 串行:在 source run 已 release 之后才起,不双占浏览器
  }

  // 残留未读 badge>0 时新建 inbox_drain run(跨所有 active job 清未读,复用 followup-loop)。
  // toC 单账号,省掉 dispatcher 的 inbox_drain_pending/carry/snapshot 标记:maxThreads 截断单次,
  // 下一 tick 的 greeting 收尾 peek 会再发现残留并续 drain,单调收敛。
  async #maybeDrainInbox({ residualBadge, now = this.nowProvider() } = {}) {
    if (!this.isSqlite || !this.followupLoopService?.run) return { ok: true, skipped: 'not_configured' };
    if (Number(residualBadge || 0) <= 0) return { ok: true, drained: false, count: 0 };

    const inboxDrainContext = await this.#buildInboxDrainContext();
    // owner jobKey 仅作 run 的审计占位(createRun 在 SQLite 按 job_key 查 job,需有效值);
    // 真正的 per-thread 路由由 inboxDrainContext.jobsByEncryptId 决定(对齐 dispatcher ownerJobKey)。
    // 无 active job 则不 drain。
    const ownerJob = inboxDrainContext.jobsByEncryptId.values().next().value || (await this.#findFirstOpenJob());
    if (!ownerJob?.job_key) return { ok: true, drained: false, count: 0, skipped: 'no_active_job' };

    const timestamp = now.toISOString();
    const run = await this.agentService.createRun({
      runKey: `inbox_drain:auto:${timestamp}`,
      jobKey: ownerJob.job_key,
      mode: 'inbox_drain',
      planSlotRunId: null
    });
    await this.agentService.markRunStarted({ runId: run.id, occurredAt: timestamp });
    await this.agentService.recordRunEvent({
      runId: run.id,
      eventId: `toc-inbox-drain-start:${run.id}`,
      occurredAt: timestamp,
      eventType: 'toc_inbox_drain_run_started',
      stage: 'bootstrap',
      message: 'TOC inbox drain started',
      payload: { reason: 'post_run_peek', badge: Number(residualBadge) }
    });

    const controller = new AbortController();
    this.abortControllers.set(Number(run.id), controller);
    try {
      // run() 内部对此新 run 自行 bindTarget(mode=inbox_drain → prefer-chat),无需在此预先 bindTarget。
      const result = await this.#executeLoopRun({
        runId: run.id,
        loopService: this.followupLoopService,
        eventPrefix: 'toc-inbox-drain',
        runOpts: {
          signal: controller.signal,
          options: { jobKey: null, mode: 'inbox_drain', maxThreads: 30, inboxDrainContext }
        }
      });
      return { ok: true, drained: true, count: Number(residualBadge), result };
    } finally {
      this.abortControllers.delete(Number(run.id));
    }
  }

  async #markBrowserBusy(runId) {
    if (!this.isSqlite || !runId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'busy',
              current_run_id = $1,
              updated_at = current_timestamp
        where id = 1`,
      [runId]
    );
  }

  async #releaseBrowser(runId) {
    if (!this.isSqlite || !runId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'idle',
              current_run_id = null,
              last_seen_at = current_timestamp,
              updated_at = current_timestamp
        where id = 1
          and current_run_id = $1`,
      [runId]
    );
  }

  async #findFirstOpenJob() {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name
         from jobs
        where status not in ('closed', 'offline')
        order by updated_at desc, id desc
        limit 1`
    );
    return result.rows[0] || null;
  }

  async #findJobByKey(jobKey) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
         from jobs
        where job_key = $1
        limit 1`,
      [jobKey]
    );
    return result.rows[0] || null;
  }

  async #findJobById(jobId) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
         from jobs
        where id = $1
        limit 1`,
      [jobId]
    );
    return result.rows[0] || null;
  }

  async #findActiveRun() {
    const result = await this.pool.query(
      `select id
         from sourcing_runs
        where status in ('pending', 'running')
        order by id desc
        limit 1`
    );
    return result.rows[0] || null;
  }

  async #findSlotRunForDate(slotId, runDate) {
    const result = await this.pool.query(
      `select id, status, snapshot
         from plan_slot_runs
        where slot_id = $1 and run_date = $2
        order by id desc
        limit 1`,
      [slotId, runDate]
    );
    return result.rows[0] || null;
  }

  async #findSlotRunById(slotRunId) {
    const result = await this.pool.query(
      `select id, status, snapshot from plan_slot_runs where id = $1 limit 1`,
      [slotRunId]
    );
    return result.rows[0] || null;
  }

  // inbox_drain context:跨该(单)账号所有 active job 预取 job 行 + nanobot context + sourcing。
  // SQLite 友好:status not in (...) + safeJson(sourcing_customization 读回是 JSON 字符串);
  // 严禁照搬 dispatcher #runInboxDrain 的 PG SQL(now()/@>/any($1::bigint[])/hr_account 维度)。
  async #buildInboxDrainContext() {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, sourcing_customization
         from jobs
        where status not in ('closed', 'offline')`
    );
    return buildInboxDrainMaps(result.rows || [], {
      resolveJobContext: (jobKey) => this.agentService._getJobNanobotContext(jobKey),
      parseJson: (value, fallback) => safeJson(value, fallback)
    });
  }
}

module.exports = {
  TocAutomationService,
  buildInboxDrainMaps
};
