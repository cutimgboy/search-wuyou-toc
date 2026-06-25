const { buildInboxDrainMaps, safeJson } = require('./helpers');

function runKeyNonce(rng) {
  const random = typeof rng === 'function' ? rng : Math.random;
  return random().toString(36).slice(2, 10);
}

class TocInboxDrainCoordinator {
  constructor({
    repository,
    agentService,
    followupLoopService,
    bossCliRunner,
    launcher,
    nowProvider,
    periodicInboxDrainIntervalMs,
    periodicInboxDrainMaxIntervalMs = 15 * 60_000,
    autoMaxThreadsProvider = null,
    rng = Math.random
  }) {
    this.repository = repository;
    this.agentService = agentService;
    this.followupLoopService = followupLoopService;
    this.bossCliRunner = bossCliRunner;
    this.launcher = launcher;
    this.nowProvider = nowProvider;
    this.periodicInboxDrainIntervalMs = periodicInboxDrainIntervalMs;
    const minInterval = Math.max(0, Number(periodicInboxDrainIntervalMs) || 0);
    const configuredMax = Number(periodicInboxDrainMaxIntervalMs);
    this.periodicInboxDrainMaxIntervalMs = Math.max(minInterval, Number.isFinite(configuredMax) ? configuredMax : 15 * 60_000);
    this.autoMaxThreadsProvider = typeof autoMaxThreadsProvider === 'function' ? autoMaxThreadsProvider : null;
    this.rng = typeof rng === 'function' ? rng : Math.random;
    this._periodicDrainNextDueAtByAccount = new Map();
    // 兼容旧单账号测试/调试读取；真实门控使用上面的账号维度 Map。
    this._periodicDrainNextDueAt = 0;
  }

  // BLOCKER 修复:复用刚跑完的 source/followup runId(其 CLI session 仍在、targetId 可读)读全局
  // 未读 badge。绝不在无 session 的新 run 上 peek。retry 5×800ms 等 recommend 页 .menu-chat-badge
  // hydrate(对照 plan-dispatcher post-loop peek:导航回 recommend 后 badge 可能尚未渲染)。
  async peekResidualBadge(runId) {
    if (!runId) return 0;
    const runner = await this.#resolveRunnerForRun(runId);
    if (!runner?.peekChatUnreadCount) return 0;
    const maxAttempts = 5;
    let badge = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 800));
      try {
        const peek = await runner.peekChatUnreadCount({ runId });
        badge = Number(peek?.count || 0);
        if (badge > 0) break;
      } catch (err) {
        console.warn(`[toc-automation] peek attempt ${attempt + 1} failed for run ${runId}: ${err.message}`);
      }
    }
    return badge;
  }

  async #resolveRunnerForRun(runId) {
    let bossAccountId = null;
    try {
      const result = await this.repository.pool.query(
        'select boss_account_id from sourcing_runs where id = $1 limit 1',
        [runId]
      );
      const id = Number(result.rows[0]?.boss_account_id);
      if (Number.isInteger(id) && id > 0) bossAccountId = id;
    } catch (_) { /* fall through to default runner */ }

    if (bossAccountId && this.agentService?.browserInstanceManager?.resolveRunnerForAccount) {
      try {
        return await this.agentService.browserInstanceManager.resolveRunnerForAccount(bossAccountId);
      } catch (_) { /* fall through to default runner */ }
    }
    return this.bossCliRunner || null;
  }

  // inbox_drain context:跨该(单)账号所有 active job 预取 job 行 + 自动化上下文 + sourcing。
  async buildContext(bossAccountId = null) {
    const rows = await this.repository.listActiveJobsForDrain(bossAccountId);
    return buildInboxDrainMaps(rows || [], {
      resolveJobContext: (jobKey) => this.agentService.getJobAutomationContext(jobKey, bossAccountId),
      parseJson: (value, fallback) => safeJson(value, fallback)
    });
  }

  async #resolveMaxThreads(maxThreads) {
    const value = maxThreads == null && this.autoMaxThreadsProvider
      ? await this.autoMaxThreadsProvider()
      : maxThreads;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(30, Math.max(1, Math.round(n)));
  }

  async launchDrainRun({ reason, badge = null, now, maxThreads = null, bossAccountId = 1 }) {
    const context = await this.buildContext(bossAccountId);
    // owner jobKey 仅作 run 的审计占位(createRun 在 SQLite 按 job_key 查 job,需有效值);
    // 真正的 per-thread 路由由 inboxDrainContext.jobsByEncryptId 决定(对齐 dispatcher ownerJobKey)。
    // 无 active job 则不 drain。
    const ownerJob = context.jobsByEncryptId.values().next().value || (await this.repository.findFirstOpenJob(bossAccountId));
    if (!ownerJob?.job_key) return { ok: true, drained: false, count: 0, skipped: 'no_active_job' };

    const timestamp = now.toISOString();
    const effectiveMaxThreads = await this.#resolveMaxThreads(maxThreads);
    let started;
    try {
      started = await this.launcher.start({
        runKey: `inbox_drain:boss:${bossAccountId || 1}:auto:${timestamp}:${runKeyNonce(this.rng)}`,
        jobKey: ownerJob.job_key,
        mode: 'inbox_drain',
        planSlotRunId: null,
        bossAccountId: bossAccountId || 1,
        startEventPrefix: 'toc-inbox-drain-start',
        startEventType: 'toc_inbox_drain_run_started',
        startStage: 'bootstrap',
        startMessage: 'TOC inbox drain started',
        startPayload: { reason, badge, maxThreads: effectiveMaxThreads },
        loopService: this.followupLoopService,
        runOptions: { jobKey: null, mode: 'inbox_drain', maxThreads: effectiveMaxThreads, inboxDrainContext: context },
        eventPrefix: 'toc-inbox-drain',
        // drain run 的 finished 可能被 maybePeriodicDrain 透传到 tick 而不被 await,
        // 故必须自带 onError 让其 resolve,杜绝周期 drain 失败时的 unhandled rejection。
        onError: (error, runId) => {
          console.warn(`[toc-automation] inbox_drain run ${runId} failed: ${error.message}`);
          return { ok: false, error: error.message };
        }
      });
    } catch (e) {
      // 撞全局浏览器锁(launcher.start 的 __global__ taskLock):有其它 run 正占 9223 → 安静让位,
      // 等下一 tick 再消红点,绝不并发抢浏览器。drained:false 让调用方(maybeDrainInbox/maybePeriodicDrain)走 skipped 分支。
      if (e?.message === 'task_already_running') {
        return { ok: true, drained: false, count: 0, skipped: 'task_already_running' };
      }
      throw e;
    }
    return { ok: true, drained: true, runId: started.runId, finished: started.finished };
  }

  // 收尾 inbox_drain:残留未读 badge>0 时新建 drain run(跨所有 active job 清未读,复用 followup-loop)。
  // toC 单账号,省掉 dispatcher 的 inbox_drain_pending/carry/snapshot 标记:maxThreads 截断单次,
  // 下一 tick 的 greeting 收尾 peek 会再发现残留并续 drain,单调收敛。
  async maybeDrainInbox({ residualBadge, now, bossAccountId = 1 }) {
    if (!this.followupLoopService?.run) return { ok: true, skipped: 'not_configured' };
    if (Number(residualBadge || 0) <= 0) return { ok: true, drained: false, count: 0 };

    const started = await this.launchDrainRun({ reason: 'post_run_peek', badge: Number(residualBadge), now, bossAccountId });
    if (!started.drained) return started;
    const result = await started.finished;
    return { ok: true, drained: true, count: Number(residualBadge), result };
  }

  // active plan 工作范围内的机会型消红点:只要当前没有其他 run/待启动任务占用浏览器,
  // due 门控到点即可起一次 drain。drain run 自门控:followup-loop inbox_drain 无未读时
  // 返回 no_unread_threads,无需预 peek(此时通常没有存活 CLI session 可 peek)。
  // 不 await finished —— 让 tick() 立即返回。
  async maybePeriodicDrain({ now, bossAccountId = 1 }) {
    if (!this.followupLoopService?.run) return { drained: false, reason: 'not_configured' };
    const minInterval = Number(this.periodicInboxDrainIntervalMs || 0);
    if (!(minInterval > 0)) return { drained: false, reason: 'disabled' };
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const nextDueAt = this._periodicDrainNextDueAtByAccount.get(accountId) || 0;
    if (now.getTime() < nextDueAt) return { drained: false, reason: 'not_due' };

    // 反风控:下一次 due 在 [minInterval, maxInterval] 内按毫秒随机。默认 1-15 分钟,
    // 秒/毫秒都随机,避免固定 5min/整分钟节拍。
    const maxInterval = Math.max(minInterval, Number(this.periodicInboxDrainMaxIntervalMs || minInterval));
    const span = Math.max(0, maxInterval - minInterval);
    const randomExtra = span > 0 ? Math.floor(this.rng() * span) : 0;
    const started = await this.launchDrainRun({ reason: 'periodic_active_window', badge: null, now, bossAccountId });
    // 仅在真起了 drain 才推进 due;撞全局锁让位或无 active job(drained=false)不推进,
    // 下一 tick 再尝试,避免因一次让位漏掉整个消红点周期。
    if (started?.drained) {
      const dueAt = now.getTime() + minInterval + randomExtra;
      this._periodicDrainNextDueAtByAccount.set(accountId, dueAt);
      this._periodicDrainNextDueAt = dueAt;
    }
    return started;
  }
}

module.exports = { TocInboxDrainCoordinator };
