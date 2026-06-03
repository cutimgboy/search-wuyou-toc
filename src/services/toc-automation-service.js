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

class TocAutomationService {
  constructor({
    pool,
    agentService,
    jobService,
    planService = null,
    runtimeStateService = null,
    sourceLoopService = null,
    nowProvider = () => new Date()
  }) {
    this.pool = pool;
    this.agentService = agentService;
    this.jobService = jobService;
    this.planService = planService;
    this.runtimeStateService = runtimeStateService;
    this.sourceLoopService = sourceLoopService;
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
    const source = await this.startSourceOnce({
      jobKey: job.job_key,
      targetCount: slot.slot_type === 'greeting' ? slotJob.allocation : null,
      planSlotRunId: slotRun.id,
      reason: 'plan_tick'
    });
    const finished = source.finished.then(async (result) => {
      const status = result?.ok === false ? 'skipped' : 'completed';
      const latest = await this.#findSlotRunById(slotRun.id);
      const nextSnapshot = {
        ...safeJson(latest?.snapshot, snapshot),
        finishedAt: new Date().toISOString(),
        runId: source.runId,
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
      return result;
    }).catch(async (error) => {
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
      runId: source.runId,
      slotRunId: slotRun.id,
      jobKey: job.job_key,
      finished
    };
  }

  async #executeSourceRun({ runId, jobKey, targetCount, signal }) {
    try {
      await this.#markBrowserBusy(runId);
      const result = await this.sourceLoopService.run({
        runId,
        jobKey,
        signal,
        ...(Number.isFinite(Number(targetCount)) ? { targetCount: Number(targetCount) } : {})
      });
      const status = await this.agentService.getRunStatus?.(runId);
      if (!['completed', 'failed', 'stopped'].includes(status)) {
        await this.agentService.completeRun({
          runId,
          eventId: `toc-source-complete:${runId}`,
          payload: result?.stats || result || {}
        });
      }
      return result || { ok: true };
    } catch (error) {
      const status = await this.agentService.getRunStatus?.(runId);
      if (!['completed', 'failed', 'stopped'].includes(status)) {
        await this.agentService.failRun({
          runId,
          eventId: `toc-source-fail:${runId}`,
          message: error.message || 'source run failed',
          payload: { reason: error.message || 'source_run_failed' }
        });
      }
      throw error;
    } finally {
      await this.#releaseBrowser(runId);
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
      `select id, job_key, boss_encrypt_job_id, job_name
         from jobs
        where job_key = $1
        limit 1`,
      [jobKey]
    );
    return result.rows[0] || null;
  }

  async #findJobById(jobId) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name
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
}

module.exports = {
  TocAutomationService
};
