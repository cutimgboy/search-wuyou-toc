const {
  dateOnly,
  minuteOfDay,
  safeJson,
  computeInboxReplyDelayMs,
  buildInboxDrainMaps,
  isTerminalRunStatus,
  resolveCurrentSlot,
  parseJobGreetPlan,
  slotGreetPlanWindows,
  deterministicUnitFloat,
  computeSlotWarmupOffsetMinutes,
  computeDailyTargetCount,
  isDailySkipDay
} = require('./toc-automation/helpers');
const { TocAutomationRepository } = require('./toc-automation/repository');
const { TocRunLauncher } = require('./toc-automation/run-launcher');
const { TocInboxDrainCoordinator } = require('./toc-automation/inbox-drain');
const { isQuotaExhaustedReason, isAuthBlockedReason } = require('./source-loop-service');
const {
  BOSS_THIRD_PARTY_TOOL_WARNING,
  accountSafetyGateForBlockedReason,
  isDeterministicJobFailureReason
} = require('./source-loop-pure');
const { pickNextSlotJob, BATCH_HARD_CAP } = require('./toc-automation/budget-dispatcher');

function extractGreetedCount(result) {
  const candidates = [
    result?.stats?.greeted,
    result?.greeted,
    result?.stats?.achievedCount,
    result?.achievedCount
  ];
  for (const value of candidates) {
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.round(n));
  }
  return 0;
}

// source 撞墙停摆的默认解封点:本机时区次日零点。app 跑在用户机器上,本机时区即正确时区。
// 优先用 source-loop 回传的 stats.blockedUntil;这是它缺失时的兜底。
function nextLocalDayStartIso(reference) {
  const d = reference ? new Date(reference) : new Date();
  d.setHours(24, 0, 0, 0);
  return d.toISOString();
}

function runKeyNonce() {
  return Math.random().toString(36).slice(2, 10);
}

function bossAuthBlockedError(block, bossAccountId) {
  const error = new Error('boss_auth_blocked');
  error.code = 'boss_auth_blocked';
  error.reason = block?.reason || 'boss_risk_verify_blocked';
  error.blockedUntil = block?.blockedUntil || null;
  error.bossAccountId = bossAccountId || null;
  return error;
}

function assertBrowserRecoveryConfirmed(recovery) {
  const cdpRecovery = recovery?.cdpRecovery;
  const nativeRecovery = recovery?.nativeRecovery;
  const cdpConfirmed = cdpRecovery?.ok === true && (
    cdpRecovery?.recovered === true
    || ['run_session_missing', 'browser_target_unavailable'].includes(cdpRecovery?.skipped)
  );
  const nativeConfirmed = nativeRecovery?.ok === true && (
    nativeRecovery?.recovered === true
    || (
      nativeRecovery?.skipped === 'browser_window_unavailable'
      && ['run_session_missing', 'browser_target_unavailable'].includes(cdpRecovery?.skipped)
    )
  );
  if (recovery?.ok !== true || !cdpConfirmed || !nativeConfirmed) {
    const error = new Error('browser_window_orphan_recovery_unconfirmed');
    error.code = 'browser_window_orphan_recovery_unconfirmed';
    throw error;
  }
  return recovery;
}

class TocAutomationService {
  constructor({
    pool,
    agentService,
    jobService,
    planService = null,
    runtimeStateService = null,
    taskLock = null,
    sourceLoopService = null,
    followupLoopService = null,
    bossCliRunner = null,
    browserReadiness = null,
    accountSafetyService = null,
    llmConfigChecker = null,
    nowProvider = () => new Date(),
    periodicInboxDrainIntervalMs = 60_000,
    periodicInboxDrainMaxIntervalMs = 15 * 60_000,
    periodicInboxDrainFailsafeIntervalMs = 60 * 60_000,
    inboxPreemptGreetIntervalMin = 1,
    inboxPreemptGreetIntervalMax = 3,
    autoInboxDrainLimit = 8,
    activeRunStaleMs = 30 * 60 * 1000,
    runTimeoutMs = 30 * 60 * 1000,
    runNoProgressTimeoutMs = 0,
    // 反风控 slot 起跑 warm-up:全 0 = 零侵入(整点即跑,旧行为);生产由 server.js 注入非零量级。
    slotWarmup = { firstMinMinutes: 0, firstMaxMinutes: 0, subsequentMaxMinutes: 0 },
    // 每日目标量抖动/周末降频:默认全零侵入,server.js 生产配置注入后生效。
    dailyTargetJitter = { pullbackRatio: 0, minRatio: 1, weekendRatio: 1, weekendSkipRatio: 0 },
    // 跨盒子同构打散用的安装级熵(machine id/主机名);空串=旧种子(零侵入)。
    deviceEntropy = '',
    // P1 单步 dispatcher 开关:默认 false=旧 #finishSlotJobsSequentially 路径(零回归,一键回退);
    // 生产经 env TOC_SINGLE_STEP_DISPATCH 注入 true 后,改走"每 tick 至多一条有界 run 并 await"。
    singleStepDispatch = false,
    // 单步模式下单条 run 的有界小批硬上限(宁可欠配绝不超配);可经 env TOC_SOURCE_BATCH_HARD_CAP 调。
    sourceBatchHardCap = BATCH_HARD_CAP,
    // 反风控(对标网招精灵):watcher 发现红点后按 idle+时段决定秒回还是插几十秒罚站。
    // false = 发现即回(单测零侵入/一键回退)。
    inboxReplyHumanizeEnabled = true,
    // 自动消红点完成后给 source 一个短保护窗口:watcher 在窗口内不再连续抢回沟通页。
    // 0 = 关闭(测试/回退用)。
    sourceProtectionAfterDrainMs = 0,
    inboxDrainSleep = null,
    rng = Math.random
  }) {
    this.pool = pool;
    this.agentService = agentService;
    this.jobService = jobService;
    this.planService = planService;
    this.runtimeStateService = runtimeStateService;
    this.taskLock = taskLock;
    this.sourceLoopService = sourceLoopService;
    this.followupLoopService = followupLoopService;
    this.bossCliRunner = bossCliRunner;
    this.browserReadiness = browserReadiness;
    this.accountSafetyService = accountSafetyService || null;
    // 注入式 LLM 配置校验(async ()=>bool)。缺省 null = 不加闸,保持既有测试与构造方零侵入。
    this.llmConfigChecker = llmConfigChecker;
    this.nowProvider = nowProvider;
    this.slotWarmup = slotWarmup || {};
    this.dailyTargetJitter = dailyTargetJitter || {};
    this.deviceEntropy = deviceEntropy || '';
    this.singleStepDispatch = singleStepDispatch === true;
    this.sourceBatchHardCap = Number.isFinite(Number(sourceBatchHardCap)) && Number(sourceBatchHardCap) > 0
      ? Math.floor(Number(sourceBatchHardCap))
      : BATCH_HARD_CAP;
    this.inboxPreemptGreetIntervalMin = Math.max(1, Math.floor(Number(inboxPreemptGreetIntervalMin) || 1));
    this.inboxPreemptGreetIntervalMax = Math.max(
      this.inboxPreemptGreetIntervalMin,
      Math.floor(Number(inboxPreemptGreetIntervalMax) || 3)
    );
    this.inboxReplyHumanizeEnabled = inboxReplyHumanizeEnabled !== false;
    this.rng = typeof rng === 'function' ? rng : Math.random;
    // watcher 已排程的回复 fireAt(account 维度):drain 发起或红点清空后清除。
    this._inboxReplyFireAtByAccount = new Map();
    // 上次消红点时刻(account 维度):网招精灵式 idle = now - lastDrainAt,用于判是否过门槛。
    this._lastInboxDrainAtByAccount = new Map();
    this.autoInboxDrainLimit = this.#normalizeAutoInboxDrainLimit(autoInboxDrainLimit);
    this.activeRunStaleMs = Number.isFinite(Number(activeRunStaleMs)) && Number(activeRunStaleMs) > 0
      ? Number(activeRunStaleMs)
      : 0;

    this.repository = new TocAutomationRepository({ pool });
    this.launcher = new TocRunLauncher({
      agentService,
      repository: this.repository,
      nowProvider,
      runTimeoutMs,
      runNoProgressTimeoutMs,
      taskLock: this.taskLock,
      accountSafetyService: this.accountSafetyService
    });
    this.inboxDrain = new TocInboxDrainCoordinator({
      repository: this.repository,
      agentService,
      followupLoopService,
      bossCliRunner,
      launcher: this.launcher,
      nowProvider,
      periodicInboxDrainIntervalMs,
      periodicInboxDrainMaxIntervalMs,
      periodicInboxDrainFailsafeIntervalMs,
      sourceProtectionAfterDrainMs,
      autoMaxThreadsProvider: () => this.#readInboxDrainLimit('auto_inbox_drain_limit', this.autoInboxDrainLimit),
      accountSafetyService: this.accountSafetyService,
      ...(typeof inboxDrainSleep === 'function' ? { sleep: inboxDrainSleep } : {})
    });
  }

  #normalizeAutoInboxDrainLimit(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 8;
    return Math.min(30, Math.max(1, Math.round(n)));
  }

  // 按账号解析该账号浏览器实例的 endpoint/整行,传给 readiness(不再恒用 config.bossCdpEndpoint)。
  // 缺省账号 1 / 查不到行 → 不传 instance,readiness 退化用全局 config(单账号零侵入)。
  async #resolveAccountInstance(bossAccountId) {
    const accountId = Number(bossAccountId);
    if (!Number.isInteger(accountId) || accountId <= 0) return null;
    try {
      const result = await this.pool.query(
        `select id, boss_account_id, cdp_endpoint, user_data_dir, download_dir
           from browser_instances where boss_account_id = $1 limit 1`,
        [accountId]
      );
      return result.rows[0] || null;
    } catch (_) {
      return null;
    }
  }

  async #ensureBrowserReady(reason, bossAccountId = null) {
    if (!this.browserReadiness?.ensureReady) return null;
    const instance = bossAccountId ? await this.#resolveAccountInstance(bossAccountId) : null;
    return this.browserReadiness.ensureReady({
      reason,
      requireBossLogin: true,
      // 对齐网招精灵:每次自动化开跑前恢复/最大化 BOSS Chrome，避免外接屏、
      // 最小化或 Windows 原生遮挡节流导致详情 popup 打不开。
      foreground: true,
      ...(instance ? { instance } : {})
    });
  }

  async #readInboxDrainLimit(key, fallback) {
    const result = await this.pool.query('select value from app_settings where key = $1 limit 1', [key]);
    if (!result.rows[0]) return fallback;
    let raw = result.rows[0].value;
    try { raw = raw == null ? null : JSON.parse(raw); } catch (_) {}
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.min(30, Math.max(1, Math.round(n)));
  }

  async #applyManualDailyLimit(targetCount, bossAccountId = 1) {
    const requested = Number(targetCount);
    if (Number.isFinite(requested) && requested <= 0) return targetCount;
    if (!this.planService?.getPlanByBossAccountId || typeof this.repository.ledgerGreetCountForPlan !== 'function') {
      return targetCount;
    }
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const plan = await this.planService.getPlanByBossAccountId(accountId);
    const dailyTotalCap = this.#resolvePlanDailyTotalCap(plan);
    if (dailyTotalCap === null) return targetCount;
    const now = this.nowProvider();
    const runDate = dateOnly(now);
    const greeted = Number(await this.repository.ledgerGreetCountForPlan(plan.id, runDate)) || 0;
    const remaining = Math.max(0, dailyTotalCap - greeted);
    if (remaining <= 0) {
      const blockedUntil = nextLocalDayStartIso(now);
      await this.#safeSetSourceQuotaBlock(plan.id, { blockedUntil, reason: 'daily_total_cap_reached' });
      const error = new Error('source_schedule_blocked');
      error.reason = 'daily_total_cap_reached';
      error.blockedUntil = blockedUntil;
      throw error;
    }
    if (Number.isFinite(requested)) return Math.min(Math.max(0, Math.round(requested)), remaining);
    return remaining;
  }

  async startJobSync({ bossAccountId = 1, manual = false } = {}) {
    if (!this.jobService?.triggerSync) {
      throw new Error('job_service_not_configured');
    }
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId: accountId, allowPaused: manual });
    }
    const authBlock = await this.#activeAuthBlockForAccount(accountId);
    if (authBlock) {
      if (manual) throw bossAuthBlockedError(authBlock, accountId);
      return {
        ok: true,
        skipped: true,
        reason: 'boss_auth_blocked',
        blockReason: authBlock.reason || 'boss_risk_verify_blocked',
        blockedUntil: authBlock.blockedUntil || null
      };
    }
    if (manual) {
      const runtime = this.runtimeStateService?.getState
        ? await this.runtimeStateService.getState({ bossAccountId: accountId })
        : (await this.pool.query('select pause_state from boss_accounts where id = $1 limit 1', [accountId])).rows[0];
      if (runtime?.pause_state !== 'paused') {
        const error = new Error('job_sync_requires_source_paused');
        error.code = 'job_sync_requires_source_paused';
        error.pauseState = runtime?.pause_state || 'running';
        throw error;
      }
    }
    await this.#ensureBrowserReady('job_sync', accountId);
    try {
      return await this.jobService.triggerSync({ hrAccountId: accountId, bossAccountId: accountId, allowPaused: manual });
    } catch (error) {
      await this.#recordApiAuthHardGateIfNeeded({ error, bossAccountId: accountId, source: 'job_sync' });
      throw error;
    }
  }

  async #recordApiAuthHardGateIfNeeded({ error, bossAccountId, source, runId = null, command = null } = {}) {
    const message = String(error?.message || '');
    if (!/boss_api_auth_expired|boss_login_required|boss_auth_blocked/.test(message)) return;
    if (!this.accountSafetyService?.openHardGate) return;
    await this.accountSafetyService.openHardGate({
      bossAccountId,
      signalClass: message.includes('boss_auth_blocked') ? 'verification_required' : 'auth_required',
      source: source || 'boss_api',
      runId,
      command,
      diagnostics: {
        error: message,
        reason: error?.reason || null
      }
    }).catch((gateError) => {
      console.warn(`[toc-automation] account safety hard gate failed: ${gateError.message}`);
    });
  }

  async #activeAuthBlockForAccount(accountId) {
    if (!this.planService?.getPlanByBossAccountId) return null;
    const plan = await this.planService.getPlanByBossAccountId(accountId);
    const block = safeJson(plan?.metadata, {}).authBlock;
    if (!block?.blockedUntil) return null;
    const untilMs = new Date(block.blockedUntil).getTime();
    if (!Number.isFinite(untilMs) || untilMs <= this.nowProvider().getTime()) return null;
    return block;
  }

  async startSourceOnce({
    jobKey = null,
    targetCount = null,
    planSlotRunId = null,
    reason = 'manual',
    bossAccountId = 1,
    inboxPreemptEnabled = false,
    inboxPreemptGreetIntervalMin = null,
    inboxPreemptGreetIntervalMax = null
  } = {}) {
    if (!this.sourceLoopService?.run) {
      throw new Error('source_loop_not_configured');
    }
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const allowPaused = reason === 'manual';
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId: accountId, allowPaused });
    }
    let effectiveTargetCount = targetCount;
    if (reason === 'manual') {
      // 手动「立即寻源」也尊重账号级配额停摆:撞 BOSS 权益墙当天再点也不去撞,
      // 抛 source_schedule_blocked,由全局 error handler 返回 409 + 按 reason 文案。
      // (tick 自动调度由 source_quota_blocked gate 拦截,这里覆盖手动入口。)gate 按本账号 plan 解析。
      const planForGate = this.planService?.getPlanByBossAccountId
        ? await this.planService.getPlanByBossAccountId(accountId)
        : null;
      const gatePlanId = planForGate?.id || null;
      const authBlock = gatePlanId ? await this.repository.getAuthBlock(gatePlanId) : null;
      if (authBlock && new Date(authBlock.blockedUntil).getTime() > this.nowProvider().getTime()) {
        const error = new Error('source_schedule_blocked');
        error.reason = authBlock.reason || 'boss_risk_verify_blocked';
        error.blockedUntil = authBlock.blockedUntil;
        throw error;
      }
      // 配额停摆经 #effectiveSourceQuotaBlock 再判定:每日总闸(daily_total_cap_reached)
      // 在用户当天上调每日上限后立即失效,手动「立即寻源」不用等到次日。
      const quotaBlock = planForGate
        ? await this.#effectiveSourceQuotaBlock(planForGate, this.nowProvider())
        : null;
      if (quotaBlock) {
        const error = new Error('source_schedule_blocked');
        error.reason = quotaBlock.reason || 'boss_chat_quota_exhausted';
        error.blockedUntil = quotaBlock.blockedUntil;
        throw error;
      }
      effectiveTargetCount = await this.#applyManualDailyLimit(targetCount, accountId);
    }

    // 手动入口也先清理陈旧 running run:用户关机/杀进程会留下 sourcing_runs.running + browser busy，
    // 若只等 plan tick 清理，手动「立即寻源」会被 stale active run 一直挡住。
    try {
      await this.#reapStaleActiveRuns(this.nowProvider(), accountId);
    } catch (error) {
      console.warn(`[toc-automation] stale cleanup before source failed: ${error.message}`);
    }

    // 反并发自碰撞(P1):findActiveRun 由「仅 manual」扩展到含 plan_tick——任一活跃 run 在跑时
    // 不再起新的 source run。这堵住根因之一:未 await 的后台 finish-loop 与下一 tick 重入,在同一
    // plan_slot_run 上并发起多条 source run。正常(无并发)场景行为不变:旧循环每次 startSourceOnce
    // 前都已 await 上一条 run 收尾,故此处恒为 null,仅真正并发时才拦截。调用方对 plan_tick 抛出的
    // run_already_active/task_already_running 做优雅让位(见各 startSourceOnce 调用点的 catch)。
    const active = await this.repository.findActiveRun(accountId);
    if (active) {
      const error = new Error('run_already_active');
      error.runId = active.id;
      throw error;
    }

    const job = jobKey
      ? await this.repository.findJobByKey(jobKey, accountId)
      : await this.repository.findFirstOpenJob(accountId);
    if (!job) {
      // 选岗查询只认 BOSS「开放中」职位。报错语义分两层:
      // - 显式 jobKey:该 key 本地存在但非开放 → job_not_open;本地根本没有
      //   (残留 key/换账号) → job_not_found,不能误导用户去 BOSS 开放一个不存在的职位。
      // - 自动选岗:账号下有职位但没有开放中的 → job_not_open,引导去 BOSS 开放
      //   职位而不是误导成「请先同步」。
      if (jobKey) {
        const anyJob = typeof this.repository.findAnyJobByKey === 'function'
          ? await this.repository.findAnyJobByKey(jobKey, accountId)
          : null;
        throw new Error(anyJob ? 'job_not_open' : 'job_not_found');
      }
      const hasAnyJob = typeof this.repository.hasAnyJob === 'function'
        ? await this.repository.hasAnyJob(accountId)
        : false;
      throw new Error(hasAnyJob ? 'job_not_open' : 'job_not_found');
    }

    const normalizedTarget = Number.isFinite(Number(effectiveTargetCount)) ? Number(effectiveTargetCount) : null;
    // 浏览器锁已下沉到 launcher.start(按 boss:<id> taskLock,covers source/drain/rechat 入口),
    // 此处不再 per-entry 加锁(TaskLock 非可重入,重复 acquire 会自死锁)。findActiveRun 预检(上方)保留。
    await this.#ensureBrowserReady('source', accountId);
    return this.launcher.start({
      runKey: `source:boss:${accountId}:${job.job_key}:${this.nowProvider().toISOString()}:${runKeyNonce()}`,
      jobKey: job.job_key,
      mode: 'source',
      planSlotRunId,
      bossAccountId: accountId,
      startEventPrefix: 'toc-source-start',
      startEventType: 'toc_source_run_started',
      startStage: 'bootstrap',
      startMessage: 'TOC source run started',
      startPayload: {
        reason,
        jobKey: job.job_key,
        targetCount: normalizedTarget,
        planSlotRunId: planSlotRunId || null
      },
      loopService: this.sourceLoopService,
      runOptions: {
        jobKey: job.job_key,
        ...(Number.isFinite(Number(effectiveTargetCount)) ? { targetCount: Number(effectiveTargetCount) } : {}),
        ...(inboxPreemptEnabled ? {
          inboxPreemptEnabled: true,
          inboxPreemptGreetIntervalMin: inboxPreemptGreetIntervalMin !== null && Number.isFinite(Number(inboxPreemptGreetIntervalMin))
            ? Number(inboxPreemptGreetIntervalMin)
            : this.inboxPreemptGreetIntervalMin,
          inboxPreemptGreetIntervalMax: inboxPreemptGreetIntervalMax !== null && Number.isFinite(Number(inboxPreemptGreetIntervalMax))
            ? Number(inboxPreemptGreetIntervalMax)
            : this.inboxPreemptGreetIntervalMax
        } : {})
      },
      eventPrefix: 'toc-source',
      onError: (error, runId) => {
        console.error(`[toc-automation] source run ${runId} failed: ${error.message}`);
        return { ok: false, error: error.message };
      },
      allowPaused
    });
  }

  async startInboxDrainOnce({ maxThreads = null, reason = 'manual', bossAccountId = 1 } = {}) {
    if (!this.followupLoopService?.run) {
      throw new Error('followup_loop_not_configured');
    }
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const allowPaused = reason === 'manual';
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId: accountId, allowPaused });
    }
    if (reason === 'manual') {
      try {
        await this.#reapStaleActiveRuns(this.nowProvider(), accountId);
      } catch (error) {
        console.warn(`[toc-automation] stale cleanup before inbox_drain failed: ${error.message}`);
      }
      const active = await this.repository.findActiveRun(accountId);
      if (active) {
        const error = new Error('run_already_active');
        error.runId = active.id;
        throw error;
      }
    }
    const effectiveMaxThreads = Number.isFinite(Number(maxThreads))
      ? Math.min(30, Math.max(1, Math.round(Number(maxThreads))))
      : 3;
    // 浏览器锁由 launcher.start 按 boss:<id> 持有(经 launchDrainRun);此处不再 per-entry 加锁(非可重入)。
    await this.#ensureBrowserReady('inbox_drain', accountId);
    const started = await this.inboxDrain.launchDrainRun({
      reason,
      badge: null,
      now: this.nowProvider(),
      maxThreads: effectiveMaxThreads,
      bossAccountId: accountId
    });
    if (!started?.drained && reason === 'manual') {
      // 手动「立即消红点」:无 active job → job_not_found;撞全局浏览器锁 → task_already_running(前端按「正忙」提示)。
      if (started?.skipped === 'no_active_job') throw new Error('job_not_found');
      if (started?.skipped === 'task_already_running') throw new Error('task_already_running');
    }
    return started;
  }

  // followup(未读处理 + 末尾复聊) / rechat(仅主动复聊) 入口,与 startSourceOnce 同构。
  async startFollowupOnce({
    jobKey,
    mode = 'followup',
    interactionTypes = null,
    rechatMaxScanDays = null,
    rechatConsecutiveOutboundLimit = null,
    rechatActiveMinutesStart = null,
    rechatActiveMinutesEnd = null,
    planSlotRunId = null,
    bossAccountId = 1,
    reason = 'manual'
  } = {}) {
    if (!this.followupLoopService?.run) throw new Error('followup_loop_not_configured');
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const allowPaused = reason === 'manual';
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId: accountId, allowPaused });
    }
    const job = await this.repository.findJobByKey(jobKey, accountId);
    if (!job) throw new Error('job_not_found');

    await this.#ensureBrowserReady(mode, accountId);
    return this.launcher.start({
      runKey: `${mode}:boss:${accountId}:${job.job_key}:${this.nowProvider().toISOString()}:${runKeyNonce()}`,
      jobKey: job.job_key,
      mode,
      planSlotRunId,
      bossAccountId: accountId,
      startEventPrefix: 'toc-followup-start',
      startEventType: 'toc_followup_run_started',
      startStage: 'bootstrap',
      startMessage: `TOC ${mode} run started`,
      startPayload: { reason, mode, jobKey: job.job_key, interactionTypes, planSlotRunId: planSlotRunId || null },
      loopService: this.followupLoopService,
      runOptions: {
        jobKey: job.job_key,
        mode,
        ...(Array.isArray(interactionTypes) && interactionTypes.length ? { interactionTypes } : {}),
        ...(Number.isFinite(Number(rechatMaxScanDays)) ? { rechatMaxScanDays: Number(rechatMaxScanDays) } : {}),
        ...(Number.isFinite(Number(rechatConsecutiveOutboundLimit)) ? { rechatConsecutiveOutboundLimit: Number(rechatConsecutiveOutboundLimit) } : {}),
        ...(Number.isFinite(Number(rechatActiveMinutesStart)) ? { rechatActiveMinutesStart: Number(rechatActiveMinutesStart) } : {}),
        ...(Number.isFinite(Number(rechatActiveMinutesEnd)) ? { rechatActiveMinutesEnd: Number(rechatActiveMinutesEnd) } : {})
      },
      eventPrefix: 'toc-followup',
      onError: (error, runId) => {
        console.error(`[toc-automation] ${mode} run ${runId} failed: ${error.message}`);
        return { ok: false, error: error.message };
      },
      allowPaused
    });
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
    if (isTerminalRunStatus(status)) {
      return { ok: true, runId: id, status, message: '任务已结束' };
    }

    const controller = this.launcher.getController(id);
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

  async reapStaleActiveRuns(now = this.nowProvider(), bossAccountId = null, { force = false } = {}) {
    return this.#reapStaleActiveRuns(now, bossAccountId, { force });
  }

  async shutdown({ timeoutMs = 15_000 } = {}) {
    const runIds = this.launcher.abortAll();
    if (runIds.length === 0) return { ok: true, abortedRunIds: [], drained: true };
    const timeout = Math.max(0, Number(timeoutMs) || 0);
    const deadline = Date.now() + timeout;
    while (runIds.some((runId) => this.launcher.getController(runId))) {
      if (Date.now() >= deadline) {
        return { ok: false, abortedRunIds: runIds, drained: false, reason: 'shutdown_drain_timeout' };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { ok: true, abortedRunIds: runIds, drained: true };
  }

  async #reapStaleActiveRuns(now, bossAccountId = null, { force = false } = {}) {
    if (!force && !this.activeRunStaleMs) return 0;
    const activeRuns = force && typeof this.repository.listActiveRuns === 'function'
      ? await this.repository.listActiveRuns({ bossAccountId })
      : await this.repository.listStaleActiveRuns({ now, staleMs: this.activeRunStaleMs, bossAccountId });
    let reaped = 0;
    for (const run of activeRuns) {
      const runId = Number(run.id);
      if (!Number.isFinite(runId) || runId <= 0) continue;
      try {
        const controller = this.launcher.getController(runId);
        if (controller && !controller.signal.aborted) controller.abort();
        let browserRecovery = null;
        // 只要持久化 run 已无本进程 controller,它就是 orphan；无论 startup force 还是
        // 后续普通 stale tick,终结前都必须先恢复 CDP/native 输入。否则 startup 留下的
        // 待恢复 run 会被第一个普通 tick 直接 fail+release,再次永久丢失恢复机会。
        if (!controller && typeof this.agentService.recoverBrowserWindowInteraction === 'function') {
          try {
            browserRecovery = assertBrowserRecoveryConfirmed(
              await this.agentService.recoverBrowserWindowInteraction({ runId })
            );
          } catch (error) {
            const browserRecoveryError = error?.message || 'browser_window_orphan_recovery_failed';
            console.warn(`[toc-automation] orphan browser recovery failed for run ${runId}: ${browserRecoveryError}`);
            // 恢复失败 = CDP/native 输入可能仍被禁用。绝不能在此终结 run:orphan 对账只扫
            // pending/running,一旦 failRun 该 run 就永久失去被重试恢复的机会,浏览器可能
            // 长期滞留禁用态。留 run 于 active,后续 tick/重启继续重试;只有恢复确认成功
            // 才走下面的 failRun/releaseBrowser 终结。
            const gateAccountId = Number(run.boss_account_id);
            if (Number.isFinite(gateAccountId) && gateAccountId > 0 && this.accountSafetyService?.openHardGate) {
              await this.accountSafetyService.openHardGate({
                bossAccountId: gateAccountId,
                signalClass: 'automation_uncertain',
                source: force ? 'startup_orphan_recovery' : 'stale_orphan_recovery',
                runId,
                command: 'browser_window_recover',
                diagnostics: { reason: 'browser_window_orphan_recovery_failed', error: browserRecoveryError },
                hrMessage: '遗留任务的浏览器输入保护未能恢复，已停止该账号自动化。',
                recoveryHint: '请重启寻源助手并确认浏览器可以正常操作后，再恢复自动化。'
              }).catch(() => {});
            } else {
              // 账号未知就无法安全地对特定账号开门禁(旧代码 || 1 会误锁账号 1);仍保留 run
              // 让下次重启重试,未清理的 orphan 也让人能察觉。
              console.warn(`[toc-automation] orphan run ${runId} missing boss_account_id; kept active for retry without account hard gate`);
            }
            continue;
          }
        }
        const reason = force ? 'toc_orphan_active_run_reaped' : 'toc_stale_active_run_reaped';
        await this.agentService.failRun({
          runId,
          eventId: `toc-active-run-reaped:${runId}:${now.toISOString()}`,
          occurredAt: now.toISOString(),
          message: reason,
          payload: {
            reason,
            force: Boolean(force),
            staleMs: force ? null : this.activeRunStaleMs,
            previousStatus: run.status || null,
            mode: run.mode || null,
            planSlotRunId: run.plan_slot_run_id || null,
            browserRecovery: browserRecovery
              ? {
                ok: true,
                cdpRecovered: browserRecovery.cdpRecovery?.recovered === true,
                nativeRecovered: browserRecovery.nativeRecovery?.recovered === true
              }
              : null
          }
        });
        await this.repository.releaseBrowser(runId);
        reaped += 1;
      } catch (error) {
        console.warn(`[toc-automation] reap active run ${runId} failed: ${error.message}`);
      }
    }
    return reaped;
  }

  // 单账号入口(向后兼容):默认账号 1。bootstrap 多账号扇出直接调 tickForAccount(id, now)。
  async tick(now = this.nowProvider()) {
    return this.tickForAccount(1, now);
  }

  // 轻量红点 watcher:工作窗口内、无 active run 时只读 .menu-chat-badge;
  // 只有 badge>0 才启动真正的 inbox_drain。用于 plan ticker 的 60s 粒度之外,
  // 在寻源结束/slot 空档期间更及时地处理候选人回复。
  async watchInboxOnceForAccount(bossAccountId, now = this.nowProvider()) {
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    if (!this.planService) return { ok: true, handled: false, reason: 'plan_service_not_configured' };
    if (!this.followupLoopService?.run) return { ok: true, handled: false, reason: 'followup_loop_not_configured' };

    const runtime = this.runtimeStateService?.getState
      ? await this.runtimeStateService.getState({ bossAccountId: accountId })
      : { pause_state: 'running' };
    if (runtime && runtime.pause_state !== 'running') {
      return { ok: true, handled: false, reason: 'paused' };
    }
    const safetyBlocked = await this.#blockedByAccountSafety(accountId);
    if (safetyBlocked) return safetyBlocked;

    const active = await this.repository.findActiveRun(accountId);
    if (active) return { ok: true, handled: false, reason: 'run_already_active', runId: active.id };

    if (this.llmConfigChecker) {
      let llmReady = true;
      try { llmReady = await this.llmConfigChecker(); } catch (_) { llmReady = true; }
      if (!llmReady) return { ok: true, handled: false, reason: 'llm_not_configured' };
    }

    const plan = await this.planService.getPlanByBossAccountId(accountId);
    if (!plan || plan.status !== 'active') return { ok: true, handled: false, reason: 'plan_not_active' };
    const { slot, todaysSlots, withinWindow } = resolveCurrentSlot(plan, now);
    if (!withinWindow) return { ok: true, handled: false, reason: 'outside_work_window' };

    const authBlock = safeJson(plan.metadata, {}).authBlock;
    if (authBlock?.blockedUntil && new Date(authBlock.blockedUntil).getTime() > now.getTime()) {
      return { ok: true, handled: false, reason: 'boss_auth_blocked', blockedUntil: authBlock.blockedUntil };
    }

    // 寻源保护窗口:刚自动消完红点后,如果当前 tick 确实有 source 工作可推进且未被
    // 配额墙停摆,watcher 先让位,避免“刚切到候选人列表又被红点拉回沟通页”。
    // 先查内存保护窗口;只有窗口 active 时才做 source runnable 的 SQLite probe。
    const sourceProtection = this.inboxDrain.getSourceProtectionState?.({
      bossAccountId: accountId,
      now
    });
    if (sourceProtection?.active) {
      const sourceQuotaBlock = slot ? await this.#effectiveSourceQuotaBlock(plan, now) : null;
      const hasRunnableSourceWork = !sourceQuotaBlock && await this.#hasRunnableSourceWorkNow({
        plan,
        slot,
        todaysSlots,
        now
      });
      if (hasRunnableSourceWork) {
        // 保护窗口跳过 peek,也要丢弃之前 watcher 罚站留下的 fireAt。
        // 否则窗口过期后旧 fireAt 可能已过期,下一次真实红点会绕过 humanize 直接 drain。
        this._inboxReplyFireAtByAccount.delete(accountId);
        return {
          ok: true,
          handled: false,
          reason: 'source_protection_window',
          protectedUntil: sourceProtection.protectedUntil
        };
      }
    }

    const peek = await this.inboxDrain.peekAccountBadge({ bossAccountId: accountId });
    const badge = Number(peek?.count || 0);
    if (!(badge > 0)) {
      // 红点已清(或本就没有):复位待回复计时,下次红点重新起算延迟。
      // peek 失败不复位(可能是假阴性,保留已排程的 fireAt,免被一次抖动重置回零)。
      if (!peek?.error) this._inboxReplyFireAtByAccount.delete(accountId);
      return { ok: true, handled: false, reason: peek?.error ? 'peek_failed' : 'no_unread_badge', badge: 0 };
    }

    // 反 BOSS 风控(对标网招精灵):不一律秒回,也不一律拖分钟。首次发现红点时按
    // idle(距上次消红点)+当前时段算一个 fireAt:高峰(上班)门槛高→几乎秒回;非高峰/
    // 久空闲→插几十秒罚站再 drain。到点前持续等待,模拟“上班盯屏秒回、下班/午休慢半拍”。
    const fireAt = this.#ensureInboxReplyFireAt(accountId, now);
    if (now.getTime() < fireAt) {
      return { ok: true, handled: false, reason: 'reply_delay_pending', badge, fireAt: new Date(fireAt).toISOString() };
    }
    this._inboxReplyFireAtByAccount.delete(accountId);

    const started = await this.inboxDrain.launchDrainRun({
      reason: 'inbox_watcher_badge',
      badge,
      now,
      bossAccountId: accountId
    });
    if (!started?.drained) {
      return { ok: true, handled: false, reason: started?.skipped || 'drain_skipped', badge };
    }
    // 记下本次消红点时刻,作为下一轮 idle 基准(连续处理→idle 小→秒回)。
    this._lastInboxDrainAtByAccount.set(accountId, now.getTime());
    // 推进旧 periodic drain 的 due:watcher 已接管消红点,periodic 退为纯兜底。
    // 避免紧接着空跑 + 不抢在 watcher 非高峰罚站前秒清红点。
    this.inboxDrain.notePeriodicDrainDone?.({ now, bossAccountId: accountId });
    return { ok: true, handled: true, reason: 'inbox_watcher_badge', badge, runId: started.runId, finished: started.finished };
  }

  async #blockedByAccountSafety(accountId) {
    if (!this.accountSafetyService?.getStatus) return null;
    const status = await this.accountSafetyService.getStatus({ bossAccountId: accountId });
    if (status.automationEligible) return null;
    return {
      ok: true,
      handled: false,
      reason: 'account_automation_ineligible',
      accountSafety: status
    };
  }

  // 反风控回复延迟(网招精灵式):首次发现红点时按 idle = now - lastDrainAt + 当前钟点
  // 算出罚站 g(0=秒回),得到 fireAt=now+g;缓存到 drain 发起或红点清空为止,后续轮询复用。
  // 首次无 lastDrainAt 记录→idle=0→过不了门槛→秒回(当作“刚上线在岗”)。
  #ensureInboxReplyFireAt(accountId, now) {
    if (!this.inboxReplyHumanizeEnabled) return now.getTime();
    const existing = this._inboxReplyFireAtByAccount.get(accountId);
    if (existing) return existing;
    const lastAt = this._lastInboxDrainAtByAccount.get(accountId);
    const idleMs = lastAt ? Math.max(0, now.getTime() - lastAt) : 0;
    const delayMs = computeInboxReplyDelayMs({ idleMs, now, random: this.rng });
    const fireAt = now.getTime() + delayMs;
    this._inboxReplyFireAtByAccount.set(accountId, fireAt);
    return fireAt;
  }

  #isSourceWarmupPending({ slot, todaysSlots, now }) {
    if (!slot) return false;
    const runDate = dateOnly(now);
    const warmupOffset = computeSlotWarmupOffsetMinutes(slot, todaysSlots || [], runDate, this.slotWarmup, this.deviceEntropy);
    const minuteNow = minuteOfDay(now);
    const inGlobalSlotWindow = slot.start_minute <= minuteNow && minuteNow < slot.end_minute;
    const inAnyCustomWindow = slotGreetPlanWindows(slot).some((w) => w.start <= minuteNow && minuteNow < w.end);
    return warmupOffset > 0
      && inGlobalSlotWindow
      && !inAnyCustomWindow
      && minuteNow < slot.start_minute + warmupOffset;
  }

  #greetPlanWindowStartOffset({ jobId, window, runDate }) {
    const warmupMax = Math.max(0, Number(this.slotWarmup?.subsequentMaxMinutes) || 0);
    const warmupSpan = Math.max(0, window.end - window.start - 1);
    return warmupMax > 0
      ? Math.min(Math.round(deterministicUnitFloat(
        `${this.deviceEntropy || ''}:gp-warmup:${jobId}:${window.startText}:${runDate}`
      ) * warmupMax), warmupSpan)
      : 0;
  }

  #greetPlanWindowEffectiveStart({ jobId, window, runDate }) {
    return window.start + this.#greetPlanWindowStartOffset({ jobId, window, runDate });
  }

  async #hasRunnableSourceWorkNow({ plan, slot, todaysSlots, now }) {
    if (!slot || slot.slot_type !== 'greeting') return false;
    if (this.#isSourceWarmupPending({ slot, todaysSlots, now })) return false;

    const runDate = dateOnly(now);
    const dayOfWeek = now.getDay();
    const already = await this.repository.findSlotRunForDate(slot.id, runDate);
    let runnableJobs = [];
    if (already) {
      const resumeJobs = await this.#buildRunnableSlotJobsForResume({
        slot,
        snapshot: safeJson(already.snapshot, {}),
        runDate,
        dayOfWeek,
        slotRunId: null,
        slotRunStatus: already.status
      });
      runnableJobs = Array.isArray(resumeJobs.items) ? resumeJobs.items : [];
    } else {
      const slotJobs = await this.#buildRunnableSlotJobs({ slot, runDate, dayOfWeek });
      runnableJobs = Array.isArray(slotJobs.items) ? slotJobs.items : [];
    }
    // 旧路径不支持 custom greetPlan,保护窗口也不能为它挡红点。
    const effectiveJobs = this.singleStepDispatch ? runnableJobs : runnableJobs.filter((item) => !item.greetPlan);
    if (!effectiveJobs.length) return false;

    const sourceStep = await this.#buildSourceStepDecision({
      slot,
      runnableJobs: effectiveJobs,
      now,
      planId: plan?.id || null,
      slotRunId: already?.id || null,
      checkActiveRun: true
    });
    return sourceStep.decision?.action === 'run';
  }

  // 账号级调度:getState/getPlan/auth&quota gate/findActiveRun/stale cleanup/manualDailyLimit
  // 全部按 bossAccountId。账号间可并发(锁键 boss:<id> + 浏览器实例已隔离);单账号路径零行为漂移。
  async tickForAccount(bossAccountId, now = this.nowProvider()) {
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    if (!this.planService) return { ok: true, handled: false, reason: 'plan_service_not_configured' };

    // 跨日收尾先于一切闸门(含 paused):昨天遗留的 running run 只是显示残留,
    // 不收掉的话计划页会一直把它渲染成「执行中」。幂等,失败不阻塞调度。按账号收尾,不动他账号。
    try {
      await this.repository.closeStaleSlotRunsBefore(dateOnly(now), accountId);
      await this.#reapStaleActiveRuns(now, accountId);
    } catch (error) {
      console.warn(`[toc-automation] stale cleanup failed: ${error.message}`);
    }

    const runtime = this.runtimeStateService?.getState
      ? await this.runtimeStateService.getState({ bossAccountId: accountId })
      : { pause_state: 'running' };
    if (runtime && runtime.pause_state !== 'running') {
      return { ok: true, handled: false, reason: 'paused' };
    }
    const safetyBlocked = await this.#blockedByAccountSafety(accountId);
    if (safetyBlocked) return safetyBlocked;

    // LLM 硬门槛:未配 AI 评分时,寻源会点开每个候选人详情却恒判 skip、一个招呼都不打
    // (source-loop #processCandidate:llmEvaluator 缺失→evaluateCandidate 抛错→action='skip'),
    // 白费 BOSS 点开权益、形成"大量看人零互动"风控可疑模式;复聊/消红点同样依赖 LLM 生成内容。
    // 故未配置时整个 tick 跳过,不空跑。缺省无 checker = 不加闸(测试与既有构造零侵入)。
    if (this.llmConfigChecker) {
      let llmReady = true;
      try {
        llmReady = await this.llmConfigChecker();
      } catch (_) {
        // checker 异常 → fail-open:不因瞬时校验错误误停已配置用户;source-loop 自身仍有 skip 兜底。
        llmReady = true;
      }
      if (!llmReady) {
        return { ok: true, handled: false, reason: 'llm_not_configured' };
      }
    }

    const active = await this.repository.findActiveRun(accountId);
    if (active) return { ok: true, handled: false, reason: 'run_already_active', runId: active.id };

    const plan = await this.planService.getPlanByBossAccountId(accountId);
    if (!plan || plan.status !== 'active') return { ok: true, handled: false, reason: 'plan_not_active' };

    // slot 选择策略剥离到 helpers.resolveCurrentSlot(纯函数):当前生效 slot + 当日适用 slot 集 + 是否仍在当日工作窗内。
    const { slot, todaysSlots, withinWindow } = resolveCurrentSlot(plan, now);

    // 账号级 auth 停摆 gate:撞到登录失效 / 安全验证后,到 blockedUntil 前不再启动
    // 寻源、消红点或周期 drain,避免"软验证"期间继续自动化把账号喂成硬封。
    const authBlock = safeJson(plan.metadata, {}).authBlock;
    if (authBlock?.blockedUntil
        && new Date(authBlock.blockedUntil).getTime() > now.getTime()) {
      return {
        ok: true,
        handled: false,
        reason: 'boss_auth_blocked',
        blockedUntil: authBlock.blockedUntil
      };
    }

    // 账号级 source 配额停摆 gate:撞 BOSS 权益墙后 #finishSlotJobsSequentially 会把
    // sourceQuotaBlock 写进 plan.metadata。到 blockedUntil(次日零点)前跳过 source 寻源,
    // 否则当天后续时段的 slot 会再逐个去撞同一堵墙。消红点/复聊不消耗查看权益,照常放行。
    // 过期自动失效(次日 now > blockedUntil);每日总闸(daily_total_cap_reached)属本地配置闸,
    // 用户当天上调每日上限后由 #effectiveSourceQuotaBlock 立即解除,当天生效。
    const sourceQuotaBlock = await this.#effectiveSourceQuotaBlock(plan, now);
    if (sourceQuotaBlock) {
      const periodic = await this.#maybeRunPeriodicInboxDrain({ now, withinWindow, bossAccountId: accountId });
      if (periodic) return periodic;
      return {
        ok: true,
        handled: false,
        reason: 'source_quota_blocked',
        blockedUntil: sourceQuotaBlock.blockedUntil
      };
    }

    if (!slot) {
      const periodic = await this.#maybeRunPeriodicInboxDrain({ now, withinWindow, bossAccountId: accountId });
      if (periodic) return periodic;
      return { ok: true, handled: false, reason: 'no_current_slot' };
    }

    // 反 BOSS 风控 warm-up:slot 命中后不在 start_minute 整点硬起跑,而是延后一个按
    // (slotId, 当天) 确定性派生的偏移(首个 slot 模拟上班热身、偏移更大)。这样跨多天看,
    // 每日首次寻源的起跑时刻不再聚集在同一分钟。
    // 关键:warm-up 期只是"还没到点",绝不 insertSlotRun —— 否则会被下面的
    // findSlotRunForDate 当成 slot_already_handled,当天就再也不会跑。
    const runDate = dateOnly(now);
    const warmupOffset = computeSlotWarmupOffsetMinutes(slot, todaysSlots, runDate, this.slotWarmup, this.deviceEntropy);
    // warm-up 只作用于全局工作窗的起跑段:slot 命中若来自岗位自定义时段(当前分钟在全局窗之外,
    // 如全局窗前的早班窗/窗后的晚班窗),不能拿全局窗起点 + 偏移去拦 —— 否则早于全局窗的自定义
    // 时段永远过不了这道闸。自定义窗口的起跑抖动由 tick 自身 ±jitter 承担,不再额外热身。
    const minuteNow = minuteOfDay(now);
    const inGlobalSlotWindow = slot.start_minute <= minuteNow && minuteNow < slot.end_minute;
    // 当前分钟若落在某岗自定义时段内(即便同时也在全局窗起跑段内),不能被全局 warm-up 挡住:
    // 否则「与全局窗起点重叠的短自定义窗」(如全局 09:00-12:00 + 自定义 09:00-09:20)会被
    // warm-up 整段吃掉;自定义窗口有自己的确定性起跑偏移(dispatch step3)。
    const inAnyCustomWindow = slotGreetPlanWindows(slot).some((w) => w.start <= minuteNow && minuteNow < w.end);
    if (warmupOffset > 0 && inGlobalSlotWindow && !inAnyCustomWindow && minuteNow < slot.start_minute + warmupOffset) {
      const periodic = await this.#maybeRunPeriodicInboxDrain({ now, withinWindow, bossAccountId: accountId });
      if (periodic) return periodic;
      return { ok: true, handled: false, reason: 'slot_warmup_pending', slotId: slot.id, warmupOffset };
    }

    const already = await this.repository.findSlotRunForDate(slot.id, runDate);
    if (already) {
      const existingSnapshot = safeJson(already.snapshot, {});
      // 当天改计划当天生效:resume 不再只读冻结 snapshot,而是按当前 slot 配置重建岗位清单
      // (调额/加减岗/调优先级/改自定义时段立即生效),再逐岗从 snapshot 合并运行进度;
      // 控量真值仍由 candidate_actions 账本兜底(dispatch step3),重建不会重复打。
      // 配置未变时与旧「只读 snapshot」路径逐字段同构(targetCount/skip-day 均按
      // (slot, job, runDate) 确定性派生);快照全完工但用户上调目标 → 岗位重新入列,
      // 不再被旧的「snapshot complete ⇒ slot_already_handled」整天封死。
      {
        const resumeJobs = await this.#buildRunnableSlotJobsForResume({
          slot,
          snapshot: existingSnapshot,
          runDate,
          dayOfWeek: now.getDay(),
          slotRunId: already.id,
          slotRunStatus: already.status
        });
        if (resumeJobs.items?.length) {
          // 反并发自碰撞(P0):本 slot_run 已有活跃 source run(上一 tick 的 finish-loop 实例仍在后台
          // 推进)→ 不再起第二条并发实例,交给活跃实例续跑。这是根因(未 await 长循环 + 下一 tick 重入)
          // 的直接闸门之一;配合 while 循环内的同名守卫与账本权威粗闸,共同阻断"同一 psr 多 run 并发"。
          if (typeof this.repository.findActiveSourceRunForSlotRun === 'function') {
            const activeForPsr = await this.repository.findActiveSourceRunForSlotRun(already.id);
            if (activeForPsr) {
              return { ok: true, handled: false, reason: 'slot_already_handled', slotRunId: already.id, activeRunId: activeForPsr.id };
            }
          }
          // P1 单步 dispatcher(flag on):await 一条有界 run,不再预起 firstStarted、不再未 await 分离长循环。
          if (this.singleStepDispatch) {
            const finished = await this.#dispatchOneSourceStep({
              slot,
              slotRun: already,
              runnableJobs: resumeJobs.items,
              now,
              planId: plan.id,
              bossAccountId: accountId
            });
            return {
              ok: true,
              handled: finished.ran === true,
              reason: 'slot_resumed',
              runId: finished.runId || null,
              slotRunId: already.id,
              jobKey: resumeJobs.items[0].job.job_key,
              finished
            };
          }

          // 旧路径(TOC_SINGLE_STEP_DISPATCH=false 回退)不支持岗位自定义时段:while 续打
          // 循环没有窗口重判,会在用户指定时段之外打招呼。custom 岗直接跳过(宁可不打不乱打)。
          const legacyResumeJobs = resumeJobs.items.filter((it) => !it.greetPlan);
          if (!legacyResumeJobs.length) {
            // 只剩 custom 岗:把 slot_run 收尾,否则它全天挂 running,每 ~60s 重入本分支
            // 刷 warn + plan UI 卡「执行中」直到次日跨日清理。
            this.#warnLegacyCustomSkipOnce(slot.id, dateOnly(now));
            await this.#commitSlotRunSnapshot(already.id, 'completed', {
              topPatch: { finishedAt: new Date().toISOString(), legacySkippedCustomJobs: true }
            });
            return { ok: true, handled: false, reason: 'custom_greet_plan_requires_single_step', slotRunId: already.id };
          }
          const firstJob = legacyResumeJobs[0];
          let firstStarted;
          try {
            firstStarted = await this.startSourceOnce({
              jobKey: firstJob.job.job_key,
              targetCount: this.#remainingTargetForSlotJob(firstJob),
              planSlotRunId: already.id,
              reason: 'plan_tick',
              bossAccountId: accountId,
              inboxPreemptEnabled: true
            });
          } catch (e) {
            // 全局反并发闸命中(另一 tick/后台实例正持 run 或锁)→ 安静让位,本 slot_run 留待下一 tick 续跑。
            if (e?.message === 'run_already_active' || e?.message === 'task_already_running') {
              return { ok: true, handled: false, reason: 'run_already_active', slotRunId: already.id };
            }
            throw e;
          }

          const finished = this.#finishSlotJobsSequentially({
            slot,
            slotRun: already,
            snapshot: {
              ...existingSnapshot,
              resumedAt: now.toISOString()
            },
            runnableJobs: legacyResumeJobs,
            firstStarted,
            now,
            planId: plan.id,
            bossAccountId: accountId
          });

          return {
            ok: true,
            handled: true,
            reason: 'slot_resumed',
            runId: firstStarted.runId,
            slotRunId: already.id,
            jobKey: firstJob.job.job_key,
            finished
          };
        }
      }

      if (already.status === 'running') {
        // 按当前配置已无可跑岗位但 slot_run 还挂 running(岗位被移出计划 / 目标被当天下调
        // 后就地满足):就地收尾,否则计划页全天显示「执行中」直到次日跨日清理。
        // (builder 已把可定案的残留条目补记 settled,这里按最新 snapshot 复核。)
        const latest = await this.repository.findSlotRunById(already.id);
        const latestSnapshot = safeJson(latest?.snapshot, {});
        if (this.#isSlotRunSnapshotComplete(latestSnapshot)) {
          await this.#commitSlotRunSnapshot(already.id, 'completed', {
            topPatch: { finishedAt: new Date().toISOString() }
          });
        }
        return { ok: true, handled: false, reason: 'slot_already_handled', slotRunId: already.id };
      }
      const periodic = await this.#maybeRunPeriodicInboxDrain({ now, withinWindow, bossAccountId: accountId });
      if (periodic) return periodic;
      return { ok: true, handled: false, reason: 'slot_already_handled', slotRunId: already.id };
    }

    const dayOfWeek = now.getDay();
    const slotJobs = await this.#buildRunnableSlotJobs({ slot, runDate, dayOfWeek });
    if (slotJobs.reason === 'slot_has_no_jobs') return { ok: true, handled: false, reason: 'slot_has_no_jobs' };
    if (slotJobs.reason === 'slot_job_not_found') return { ok: true, handled: false, reason: 'slot_job_not_found' };
    if (slotJobs.reason === 'daily_skip_day') {
      const periodic = await this.#maybeRunPeriodicInboxDrain({ now, withinWindow, bossAccountId: accountId });
      if (periodic) return periodic;
      return { ok: true, handled: false, reason: 'daily_skip_day', slotId: slot.id };
    }

    const runnableJobs = slotJobs.items;
    // 旧路径(TOC_SINGLE_STEP_DISPATCH=false 回退)不支持岗位自定义时段:全 custom 时在
    // 插 slot_run 之前就返回 —— 插了不推进的 slot_run 会让后续每个 tick 走 resume 分支
    // 空转刷 warn,且计划页全天卡「执行中」。
    if (!this.singleStepDispatch && !runnableJobs.some((it) => !it.greetPlan)) {
      this.#warnLegacyCustomSkipOnce(slot.id, runDate);
      return { ok: true, handled: false, reason: 'custom_greet_plan_requires_single_step' };
    }
    const firstJob = runnableJobs[0];
    const snapshot = this.#buildSlotRunSnapshot({ slot, runnableJobs, now });
    const slotRun = await this.repository.insertSlotRun({
      slotId: slot.id,
      planId: plan.id,
      runDate,
      snapshot,
      startedAt: now.toISOString()
    });

    // P1 单步 dispatcher(flag on):insertSlotRun 后直接 await 一条有界 run,不再预起、不再分离长循环。
    if (this.singleStepDispatch) {
      const finished = await this.#dispatchOneSourceStep({
        slot,
        slotRun,
        runnableJobs,
        now,
        planId: plan.id,
        bossAccountId: accountId
      });
      return {
        ok: true,
        handled: finished.ran === true,
        runId: finished.runId || null,
        slotRunId: slotRun.id,
        jobKey: firstJob.job.job_key,
        finished
      };
    }

    // 旧路径混排:custom 岗直接跳过(宁可不打不乱打),其 snapshot 条目留 pending,由次日
    // 跨日收尾闭合;全 custom 已在 insertSlotRun 之前返回,此处 legacyJobs 必非空。
    const legacyJobs = runnableJobs.filter((it) => !it.greetPlan);
    if (legacyJobs.length < runnableJobs.length) {
      this.#warnLegacyCustomSkipOnce(slot.id, runDate);
    }
    const legacyFirstJob = legacyJobs[0];
    let firstStarted;
    try {
      firstStarted = await this.startSourceOnce({
        jobKey: legacyFirstJob.job.job_key,
        targetCount: legacyFirstJob.targetCount,
        planSlotRunId: slotRun.id,
        reason: 'plan_tick',
        bossAccountId: accountId,
        inboxPreemptEnabled: true
      });
    } catch (e) {
      // 全局反并发闸命中(另一 tick 已在跑)→ 不接着起第二条;本 slot_run 已落库,留待下一 tick 续跑。
      if (e?.message === 'run_already_active' || e?.message === 'task_already_running') {
        return { ok: true, handled: false, reason: 'run_already_active', slotRunId: slotRun.id };
      }
      throw e;
    }

    const finished = this.#finishSlotJobsSequentially({
      slot,
      slotRun,
      snapshot,
      runnableJobs: legacyJobs,
      firstStarted,
      now,
      planId: plan.id,
      bossAccountId: accountId
    });

    return {
      ok: true,
      handled: true,
      runId: firstStarted.runId,
      slotRunId: slotRun.id,
      jobKey: legacyFirstJob.job.job_key,
      finished
    };
  }

  async #buildRunnableSlotJobs({ slot, runDate, dayOfWeek }) {
    const rawJobs = (slot?.jobs || [])
      .filter((item) => Number(item.allocation) > 0)
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0) || Number(a.id || 0) - Number(b.id || 0));
    if (!rawJobs.length) return { reason: 'slot_has_no_jobs' };

    const items = [];
    let foundAnyJob = false;
    for (const slotJob of rawJobs) {
      const job = await this.repository.findJobById(slotJob.job_id);
      if (!job) continue;
      foundAnyJob = true;
      // 岗位级自定义打招呼时段:custom 岗是用户显式意图(「18:00-21:00 打 5 个」),
      // 不参与每日目标回撤/周末降频/周末跳过日抖动,targetCount = 各时段 count 合计(=allocation)。
      const greetPlan = slot.slot_type === 'greeting' ? parseJobGreetPlan(slotJob.metadata) : null;
      if (!greetPlan && isDailySkipDay({
        slotId: slot.id,
        jobId: job.id,
        runDate,
        dayOfWeek,
        jitter: this.dailyTargetJitter,
        entropy: this.deviceEntropy
      })) {
        continue;
      }
      const allocation = Number.isFinite(Number(slotJob.allocation)) ? Number(slotJob.allocation) : null;
      const targetCount = slot.slot_type === 'greeting' && allocation !== null
        ? (greetPlan
          ? allocation
          : computeDailyTargetCount(allocation, {
            slotId: slot.id,
            jobId: job.id,
            runDate,
            dayOfWeek,
            jitter: this.dailyTargetJitter,
            entropy: this.deviceEntropy
          }))
        : null;
      items.push({ slotJob, job, allocation, targetCount, greetPlan });
    }

    if (!foundAnyJob) return { reason: 'slot_job_not_found' };
    if (!items.length) return { reason: 'daily_skip_day' };
    return { items };
  }

  // resume 用:按【当前计划配置】重建岗位清单 + 从 snapshot 合并运行进度(当天改计划当天生效的核心)。
  //  - 岗位集/allocation/targetCount/greetPlan/position 一律以当前配置为权威;
  //  - 每岗进度(cumulativeGreeted/segments/窗口跑空/熔断)按 job_id 从 snapshot 继承;
  //  - 熔断岗(terminalFailure)当天不因改配置复活(确定性选岗失败,重建也选不上,防重试风暴);
  //  - system 岗过滤:已打 >= 当前目标,或「快照定案(completed 且余额归 0,含窗口过点 shortfall)
  //    且目标未上调」;跑空欠额岗(completed 但 remainingTarget>0)与旧行为一致保留当天重试;
  //  - custom 岗不按日级余额过滤(窗口配额由 pickNextSlotJob 按窗口账本独立门控),仅在
  //    「快照定案且 greetPlan 配置未变」时过滤;exhausted 标记只继承给起止/count 完全未变的窗口;
  //  - 被移出计划(或 allocation 归 0)的岗:把 snapshot 残留条目补记 settled(removedFromPlan),
  //    否则全 slot 完工判定被残留 pending/running 卡住,计划页全天挂「执行中」。
  async #buildRunnableSlotJobsForResume({ slot, snapshot, runDate, dayOfWeek, slotRunId = null, slotRunStatus = null }) {
    const snapshotJobs = Array.isArray(snapshot?.jobs) ? snapshot.jobs : [];
    // 兼容旧格式/不透明 snapshot(无 jobs 数组,如历史数据、外部写入的 running 行):
    // 一律不参与当天重建 —— 终态行视为当日已了(否则升级后已完成的当日配额会被整个
    // 重打一遍),running 行维持旧的 hands-off 语义,由跨日清理收尾。
    if (!snapshotJobs.length) {
      return { items: [] };
    }
    const built = await this.#buildRunnableSlotJobs({ slot, runDate, dayOfWeek });
    const builtItems = Array.isArray(built.items) ? built.items : [];
    const snapshotByJobId = new Map(snapshotJobs.map((j) => [Number(j.job_id), j]));

    const items = [];
    const settlePatches = {};
    for (const item of builtItems) {
      const snap = snapshotByJobId.get(Number(item.job.id)) || null;
      if (snap?.terminalFailure === true) continue;
      const targetCount = Number.isFinite(Number(item.targetCount)) ? Number(item.targetCount) : null;
      const resumeCumulativeGreeted = snap && Number.isFinite(Number(snap.cumulativeGreeted))
        ? Math.max(0, Math.round(Number(snap.cumulativeGreeted)))
        : 0;
      const snapSettled = snap ? this.#isSlotRunSnapshotJobComplete(snap) : false;
      // 因每日总闸被批量定案的岗位不算真定案:总闸解除(用户当天上调每日上限)后应继续补打。
      const capSettled = snap?.dailyTotalCapReached === true;
      let greetPlanExhaustedWindows = [];
      if (item.greetPlan) {
        const frozen = this.#frozenGreetPlanSpec(item.greetPlan);
        const prevFrozen = snap?.greetPlan || null;
        const greetPlanChanged = JSON.stringify(frozen) !== JSON.stringify(prevFrozen);
        if (snapSettled && !greetPlanChanged && !capSettled) continue;
        // exhausted(窗口内跑空)只继承给完全未变的窗口:用户改动过的窗口是新意图,给一次
        // 有界重试机会;仍跑空会被 dispatch 重新标回 exhausted,不会形成风暴。
        const prevWindows = new Map((prevFrozen?.slots || []).map((s) => [String(s.start), s]));
        greetPlanExhaustedWindows = (Array.isArray(snap?.greetPlanExhaustedWindows) ? snap.greetPlanExhaustedWindows : [])
          .filter((startText) => {
            const prev = prevWindows.get(String(startText));
            const cur = item.greetPlan.windows.find((w) => String(w.startText) === String(startText));
            return Boolean(prev && cur && String(prev.end) === String(cur.endText) && Number(prev.count) === Number(cur.count));
          });
      } else {
        if (targetCount !== null && resumeCumulativeGreeted >= targetCount) {
          // 按当前目标已打满:快照条目若还挂非完结态(进程中断残留 / 目标被当天下调),
          // 补记完结,让"全岗定案 → slot_run 收尾"的判定走得通。
          if (snap && !snapSettled) {
            settlePatches[Number(item.job.id)] = {
              job_key: item.job.job_key,
              allocation: Number.isFinite(Number(item.allocation)) ? Number(item.allocation) : null,
              targetCount,
              status: 'completed',
              remainingTarget: 0,
              cumulativeGreeted: resumeCumulativeGreeted
            };
          }
          continue;
        }
        const snapTarget = snap && Number.isFinite(Number(snap.targetCount)) ? Number(snap.targetCount) : null;
        const targetRaised = targetCount !== null && snapTarget !== null && targetCount > snapTarget;
        if (snapSettled && !targetRaised && !capSettled) continue;
      }
      items.push({
        ...item,
        resumeCumulativeGreeted,
        resumeSegments: Array.isArray(snap?.segments) ? snap.segments.slice() : [],
        resumeRemainingTarget: targetCount === null ? null : Math.max(0, targetCount - resumeCumulativeGreeted),
        greetPlanExhaustedWindows
      });
    }

    // 被移出计划(或 allocation 归 0)的岗位:结清 snapshot 残留条目(幂等,只补未定案的)。
    const currentJobIds = new Set(builtItems.map((it) => Number(it.job.id)));
    for (const snap of snapshotJobs) {
      const jobId = Number(snap.job_id);
      if (currentJobIds.has(jobId)) continue;
      if (snap.removedFromPlan === true) continue;
      if (this.#isSlotRunSnapshotJobComplete(snap)) continue;
      settlePatches[jobId] = { status: 'completed', remainingTarget: 0, removedFromPlan: true };
    }
    if (slotRunId != null && Object.keys(settlePatches).length) {
      try {
        await this.#commitSlotRunSnapshot(slotRunId, slotRunStatus || 'running', { jobPatchesById: settlePatches });
      } catch (e) {
        console.warn(`[toc-automation] settle stale slot job entries failed: ${e.message}`);
      }
    }
    return { items };
  }

  #buildSlotRunSnapshot({ slot, runnableJobs, now }) {
    const first = runnableJobs[0];
    return {
      source: 'toc-plan-runner',
      slotType: slot.slot_type,
      jobId: first.job.id,
      jobKey: first.job.job_key,
      allocation: first.allocation,
      targetCount: first.targetCount,
      dailyTargetJitter: this.dailyTargetJitter,
      startedAt: now.toISOString(),
      jobs: runnableJobs.map((item) => ({
        job_id: item.job.id,
        job_key: item.job.job_key,
        allocation: item.allocation,
        targetCount: item.targetCount,
        status: 'pending',
        // 岗位自定义时段落进 snapshot:一是留档(当天按哪套窗口跑的),二是 resume 重建时
        // 用来对比 greetPlan 配置是否被改过(改过 → 岗位重新入列、变动窗口清 exhausted)。
        ...(item.greetPlan ? { greetPlan: this.#frozenGreetPlanSpec(item.greetPlan) } : {})
      }))
    };
  }

  // greetPlan 的 snapshot 冻结格式(与 plan_slot_jobs.metadata.greetPlan 存储格式同构),
  // 供 snapshot 落档与 resume 配置对比共用一份序列化口径。
  #frozenGreetPlanSpec(greetPlan) {
    if (!greetPlan?.windows?.length) return null;
    return {
      mode: 'custom',
      slots: greetPlan.windows.map((w) => ({ start: w.startText, end: w.endText, count: w.count }))
    };
  }

  async #buildSourceStepDecision({ slot, runnableJobs, now, planId, slotRunId = null, checkActiveRun = false }) {
    const runDate = dateOnly(now);
    const dailyTotalCap = this.#resolveDailyTotalCap(slot);
    if (dailyTotalCap !== null && planId != null && typeof this.repository.ledgerGreetCountForPlan === 'function') {
      const planGreeted = Number(await this.repository.ledgerGreetCountForPlan(planId, runDate)) || 0;
      if (planGreeted >= dailyTotalCap) {
        return { ok: true, decision: { action: 'blocked' }, dailyTotalCapReached: true, planGreeted, dailyTotalCap, runDate };
      }
    }

    if (checkActiveRun && slotRunId != null && typeof this.repository.findActiveSourceRunForSlotRun === 'function') {
      const active = await this.repository.findActiveSourceRunForSlotRun(slotRunId);
      if (active) return { ok: true, decision: { action: 'yield' }, yieldedToActiveRun: active.id, runDate };
    }

    // 逐岗账本真值:completedGreeted = max(resume 累计, candidate_actions 账本真值)。
    // 自定义时段岗补充窗口账本(每窗独立计数,硬隔离);system 岗带全局窗门控。
    const items = [];
    const nowMinute = minuteOfDay(now);
    const localTzOffsetMinutes = -now.getTimezoneOffset();
    for (let i = 0; i < runnableJobs.length; i += 1) {
      const it = runnableJobs[i];
      const position = Number.isFinite(Number(it.slotJob?.position)) ? Number(it.slotJob.position)
        : Number.isFinite(Number(it.position)) ? Number(it.position) : i;
      const resumeCum = Math.max(0, Math.round(Number(it.resumeCumulativeGreeted) || 0));
      const ledger = typeof this.repository.ledgerGreetCountForJob === 'function'
        ? Number(await this.repository.ledgerGreetCountForJob(it.job.id, runDate)) || 0
        : 0;
      const base = { ...it, position, completedGreeted: Math.max(resumeCum, ledger) };
      if (it.greetPlan?.windows?.length) {
        const exhausted = new Set(Array.isArray(it.greetPlanExhaustedWindows) ? it.greetPlanExhaustedWindows : []);
        const greetWindows = [];
        for (const w of it.greetPlan.windows) {
          // 反指纹:窗口起跑不贴着配置分钟整点,加 (岗位,窗口,当天) 确定性小偏移。
          const effectiveStart = this.#greetPlanWindowEffectiveStart({ jobId: it.job.id, window: w, runDate });
          // 只查「当前时刻所在窗口」的账本:过去窗口由 end<=now 判 settled,未来窗口今天尚未发生。
          const isCurrent = w.start <= nowMinute && nowMinute < w.end;
          const wGreeted = isCurrent && typeof this.repository.ledgerGreetCountForJobInWindow === 'function'
            ? Number(await this.repository.ledgerGreetCountForJobInWindow(
              it.job.id, runDate, w.start, w.end, localTzOffsetMinutes
            )) || 0
            : 0;
          greetWindows.push({ ...w, start: effectiveStart, greeted: wGreeted, exhausted: exhausted.has(w.startText) });
        }
        base.greetWindows = greetWindows;
      } else {
        base.activeWindow = { start: slot.start_minute, end: slot.end_minute };
      }
      items.push(base);
    }

    return {
      ok: true,
      decision: pickNextSlotJob({ items, batchHardCap: this.sourceBatchHardCap, nowMinute }),
      items,
      runDate
    };
  }

  // ── P1 单步 dispatcher(flag on)──────────────────────────────────────────────
  // 每个 tick 至多起一条有界小批 source run 并【await 它结束】→ merge 回灌 snapshot → return,
  // 不再后台跑40分钟、不再一个实例跨岗轮转。跨岗推进/续打/撞墙停排全部由"下一 tick 重入 + 入口 gate"承担。
  // P0 的三道闸(账本粗闸/每日总闸/反并发守卫)平移成单步前置守卫;4 类副作用(rechat/inbox-drain/
  // 权益墙/风控墙)零漂移迁移。返回 { ok, ran, ... }:ran=true 表示本 tick 真起了一条 run。
  async #dispatchOneSourceStep({ slot, slotRun, runnableJobs, now, planId, bossAccountId = 1 }) {
    try {
      const sourceStep = await this.#buildSourceStepDecision({
        slot,
        runnableJobs,
        now,
        planId,
        slotRunId: slotRun.id,
        checkActiveRun: true
      });
      const { decision, items, runDate } = sourceStep;
      if (sourceStep.dailyTotalCapReached) {
        await this.#safeSetSourceQuotaBlock(planId, { blockedUntil: nextLocalDayStartIso(now), reason: 'daily_total_cap_reached' });
        // per-job 也标 dailyTotalCapReached:这是"总闸定案"不是"岗位真完工",用户当天
        // 上调每日上限解除停摆后,resume 重建要能把这些岗位重新入列继续补打。
        await this.#commitSlotRunSnapshot(slotRun.id, 'completed', {
          markAllJobs: { status: 'completed', remainingTarget: 0, dailyTotalCapReached: true },
          topPatch: { finishedAt: new Date().toISOString(), dailyTotalCapReached: true }
        });
        return { ok: true, ran: false, dailyTotalCapReached: true };
      }
      if (sourceStep.yieldedToActiveRun) {
        return { ok: true, ran: false, yieldedToActiveRun: sourceStep.yieldedToActiveRun };
      }
      if (decision.action === 'wait') {
        // 等岗位自定义时段(或未来窗口):不起 run、不 commit、不写任何岗位状态 —— 纯过滤,
        // 每 tick 成本为零,天然无重试风暴;slot_run 保持 running,下一 tick 重入判定。
        // 顺带跑一次 periodic drain:等窗期间 watcher 若被禁用,红点仍有人兜底。
        try {
          await this.inboxDrain.maybePeriodicDrain({ now, bossAccountId });
        } catch (e) {
          console.warn(`[toc-automation] periodic drain while waiting greet window failed: ${e.message}`);
        }
        return { ok: true, ran: false, waitingForGreetWindow: true };
      }
      if (decision.action === 'done') {
        // 逐岗按账本真值收尾,欠额岗(窗口已过没打满,如白天瞬态失败后全局窗关闭)留 shortfall
        // 痕迹 —— 不再用 markAllJobs 把缺口一律抹成 remainingTarget=0 的"全部完成"假象
        // (对位 greet-shortfall 死统计教训);remainingTarget 仍归 0 保证完工判定终态。
        const donePatches = {};
        for (const it of items) {
          const target = Number.isFinite(Number(it.targetCount)) ? Number(it.targetCount) : null;
          const doneCount = Math.max(0, Math.round(Number(it.completedGreeted) || 0));
          donePatches[it.job.id] = {
            status: 'completed',
            remainingTarget: 0,
            cumulativeGreeted: doneCount,
            ...(target !== null && doneCount < target ? { shortfall: target - doneCount } : {})
          };
        }
        await this.#commitSlotRunSnapshot(slotRun.id, 'completed', {
          markAllJobs: { status: 'completed', remainingTarget: 0 },
          jobPatchesById: donePatches,
          topPatch: { finishedAt: new Date().toISOString() }
        });
        return { ok: true, ran: false, done: true };
      }

      // [step5] 起一条有界小批 source run(每 tick 唯一一处 startSourceOnce)。
      const item = decision.item;
      const targetCount = Number.isFinite(Number(item.targetCount)) ? Number(item.targetCount) : null;
      const batchSize = decision.batchSize; // null=无限量岗透传(保留旧 unbounded 语义)
      // 配置同步补丁:每次 commit 把当前配置(job_key/allocation/targetCount/greetPlan)一并
      // 写回 snapshot 条目 —— 当天调额/改时段后 snapshot 不再滞留旧配置,中途新加的岗位
      // 经 #markSlotRunJob upsert 也能落全字段条目。
      const jobConfigPatch = {
        job_key: item.job.job_key,
        allocation: Number.isFinite(Number(item.allocation)) ? Number(item.allocation) : null,
        targetCount,
        greetPlan: item.greetPlan ? this.#frozenGreetPlanSpec(item.greetPlan) : null
      };
      let started;
      try {
        started = await this.startSourceOnce({
          jobKey: item.job.job_key,
          targetCount: batchSize,
          planSlotRunId: slotRun.id,
          reason: 'plan_tick',
          bossAccountId,
          inboxPreemptEnabled: true
        });
      } catch (e) {
        // 撞 plan_tick 互斥(已有活跃 run)→ 让位,等下一 tick。
        if (e?.message === 'run_already_active' || e?.message === 'task_already_running') {
          return { ok: true, ran: false, reason: e.message };
        }
        throw e;
      }
      await this.#commitSlotRunSnapshot(slotRun.id, 'running', {
        jobId: item.job.id,
        jobPatch: {
          ...jobConfigPatch,
          status: 'running',
          runId: started.runId,
          startedAt: new Date().toISOString(),
          cumulativeGreeted: item.completedGreeted,
          remainingTarget: batchSize
        }
      });

      // [step6] 唯一一次 await:本 tick 至多一条 run。
      const result = await started.finished;
      const greeted = extractGreetedCount(result);
      const completedGreeted2 = item.completedGreeted + greeted;
      const segments = (Array.isArray(item.resumeSegments) ? item.resumeSegments.slice() : []).concat({
        runId: started.runId,
        targetCount: batchSize,
        greeted,
        reason: result?.reason || result?.stats?.reason || null
      });
      const blockReason = result?.reason || result?.stats?.reason || null;

      // [step7-6a] inbox 抢占:本段提前结束 → 落 snapshot(保持 running)→ drain → return,下一 tick 续打。
      if (result?.reason === 'inbox_preempted') {
        const residualBadge = Number(result?.stats?.unreadCount || result?.unreadCount || 0);
        await this.#commitSlotRunSnapshot(slotRun.id, 'running', {
          jobId: item.job.id,
          jobPatch: {
            ...jobConfigPatch,
            status: 'running',
            runId: started.runId,
            lastPreemptedAt: new Date().toISOString(),
            residualBadge,
            cumulativeGreeted: completedGreeted2,
            remainingTarget: targetCount === null ? null : Math.max(0, targetCount - completedGreeted2),
            segments
          }
        });
        try {
          await this.inboxDrain.maybeDrainInbox({ residualBadge, peekAttempted: false, now, bossAccountId });
        } catch (e) {
          console.warn(`[toc-automation] inbox_drain after preempt failed: ${e.message}`);
        }
        return { ok: true, ran: true, preempted: true, runId: started.runId };
      }

      // [step7-6b] 正常结束。jobDone:满额 / 跑空(没填满有界 batch=候选枯竭) / null 无限量岗一次跑完 / 出错。
      //   —— 与旧"非抢占完成即移交下一岗"语义一致,杜绝低优岗跑空饿死后续岗。
      const { count: residualBadge, attempted: peekAttempted } = await this.inboxDrain.peekResidualBadge(started.runId, {
        // 收尾没刷新过页面的 run,badge 是活的,免 hydrate 重试等待。
        quick: result?.stats?.finalPageRefreshed === false
      });
      // 确定性选岗失败 → 标 terminalFailure,本 slot_run 内熔断不再重试(防 ~60s ticker 死循环)。
      const terminalFailure = result?.ok === false && isDeterministicJobFailureReason(result?.selectReason);
      // 岗位自定义时段:按窗口记账 —— 单窗跑空只把该窗标 exhausted(同窗不再派发),绝不吞掉
      // 后续窗口;岗位仅当「今天所有窗口都已打满 / 跑空 / 过点」才标 completed,并把
      // remainingTarget 归 0 让纯完工判定(#isSlotRunSnapshotJobComplete)一致通过。
      // 失败态映射两条路径共用一份:skipped(瞬态,resume 可重试)/failed(确定性熔断)的语义
      // 是重试风暴 P0 的关键开关,不允许 custom/system 两分支各自漂移。
      const runFailed = result?.ok === false;
      const failStatus = terminalFailure ? 'failed' : 'skipped';
      const dispatchWindow = decision.window || null;
      let jobDone;
      let jobStatus;
      let customJobPatch = {};
      if (dispatchWindow && Array.isArray(item.greetWindows)) {
        const windowGreeted2 = Math.max(0, Math.round(Number(dispatchWindow.greeted) || 0)) + greeted;
        const windowFilled = windowGreeted2 >= dispatchWindow.count;
        // 只有「run 正常结束但没填满有界 batch」才算窗口跑空(候选池枯竭);瞬态失败
        // (浏览器/页面错误,ok=false 非 terminal)不标 exhausted —— 与 system 岗一致,
        // skipped 后下一 tick 在窗口内重试,而不是一次故障吞掉整个时段。
        // batchSize 被日级余额截短(小于窗口剩余)时不算跑空:greeted<窗口剩余是配额封顶,
        // 不是候选枯竭,误标 exhausted 会把用户次日仍要用的窗口在今天就吞掉。
        const windowRanDry = !runFailed && batchSize !== null && greeted < batchSize && !windowFilled;
        const exhaustedWindows = new Set(
          Array.isArray(item.greetPlanExhaustedWindows) ? item.greetPlanExhaustedWindows : []
        );
        if (windowRanDry) exhaustedWindows.add(dispatchWindow.startText);
        const afterMinute = minuteOfDay(this.nowProvider ? this.nowProvider() : new Date());
        const allWindowsSettled = item.greetWindows.every((w) => {
          const wGreeted = w.startText === dispatchWindow.startText
            ? windowGreeted2
            : Math.max(0, Math.round(Number(w.greeted) || 0));
          return wGreeted >= w.count || exhaustedWindows.has(w.startText) || w.end <= afterMinute;
        });
        // 日级已打满(全天账本 ≥ Σcount)与全窗定案同为完工条件:当天改配置前打的招呼
        // 不落在任何新窗口里,只按窗口判定会在窗口内再打满一遍(设置数+原有数双计数)。
        const dayFilled = targetCount !== null && completedGreeted2 >= targetCount;
        jobDone = runFailed ? true : (allWindowsSettled || dayFilled);
        jobStatus = runFailed ? failStatus : (jobDone ? 'completed' : 'running');
        customJobPatch = { greetPlanExhaustedWindows: [...exhaustedWindows] };
      } else {
        const reachedTarget = targetCount !== null && completedGreeted2 >= targetCount;
        const ranDry = batchSize !== null && greeted < batchSize;
        jobDone = batchSize === null || reachedTarget || ranDry || runFailed;
        jobStatus = jobDone
          ? (runFailed ? failStatus : 'completed')
          : 'running';
      }
      let merged = await this.#commitSlotRunSnapshot(slotRun.id, 'running', {
        jobId: item.job.id,
        jobPatch: {
          ...jobConfigPatch,
          status: jobStatus,
          ...(terminalFailure ? { terminalFailure: true, failReason: result?.selectReason || null } : {}),
          ...customJobPatch,
          runId: started.runId,
          finishedAt: jobStatus !== 'running' ? new Date().toISOString() : undefined,
          residualBadge,
          cumulativeGreeted: completedGreeted2,
          remainingTarget: dispatchWindow
            ? (jobStatus === 'completed' ? 0 : Math.max(0, (targetCount ?? 0) - completedGreeted2))
            : (targetCount === null ? (jobDone ? 0 : null) : Math.max(0, targetCount - completedGreeted2)),
          segments,
          result
        }
      });

      // 撞 BOSS 权益墙 / 风控墙:写停摆 + 标 slot_run 终态 + return(不 rechat/不 drain,等价旧路径 break→completed)。
      // 必须把 slot_run 标 completed:否则单步路径下它停在上方 commit 的 'running',当天后续 tick 被
      // source_quota_blocked / boss_auth_blocked gate 跳过、永不收尾,plan UI 卡"执行中"直到次日 stale 清理。
      if (isQuotaExhaustedReason(blockReason)) {
        await this.#safeSetSourceQuotaBlock(planId, { blockedUntil: result?.stats?.blockedUntil || nextLocalDayStartIso(now), reason: blockReason });
        await this.#commitSlotRunSnapshot(slotRun.id, 'completed', { topPatch: { finishedAt: new Date().toISOString() } });
        return { ok: true, ran: true, quotaBlocked: true, runId: started.runId };
      }
      if (isAuthBlockedReason(blockReason)) {
        if (blockReason !== BOSS_THIRD_PARTY_TOOL_WARNING) {
          await this.#safeSetAuthBlock(planId, { blockedUntil: result?.stats?.blockedUntil || nextLocalDayStartIso(now), reason: blockReason });
        }
        await this.#openHardGateForAuthBlock({ bossAccountId, runId: started.runId, reason: blockReason, source: 'source_loop', diagnostics: result?.stats || {} });
        await this.#commitSlotRunSnapshot(slotRun.id, 'completed', { topPatch: { finishedAt: new Date().toISOString() } });
        return { ok: true, ran: true, authBlocked: true, runId: started.runId };
      }

      // 确定性选岗失败只做本地熔断,不再额外触发 rechat / inbox_drain,避免为了一个
      // BOSS 下拉里不可选的岗位继续切沟通页、制造新的浏览器状态扰动。
      if (terminalFailure) {
        if (this.#isSlotRunSnapshotComplete(merged)) {
          merged = await this.#commitSlotRunSnapshot(slotRun.id, 'completed', { topPatch: { finishedAt: new Date().toISOString() } });
        }
        return { ok: true, ran: true, runId: started.runId, terminalFailure: true, selectReason: result?.selectReason || null };
      }

      // 该岗收尾后,若全 slot 完工则增量标 completed(否则 resume 全过滤后 slot 卡在 running)。
      if (this.#isSlotRunSnapshotComplete(merged)) {
        merged = await this.#commitSlotRunSnapshot(slotRun.id, 'completed', { topPatch: { finishedAt: new Date().toISOString() } });
      }

      // rechat:仅在该岗本 tick 真正收尾时触发(与旧"每岗一次"一致,避免每 batch 过频);drain 每条 run 后都做(廉价幂等)。
      if (jobDone) {
        try {
          await this.#maybeRunRechat(slot, item.job, now, bossAccountId);
        } catch (e) {
          console.warn(`[toc-automation] rechat after greeting failed: ${e.message}`);
        }
      }
      try {
        await this.inboxDrain.maybeDrainInbox({ residualBadge, peekAttempted, now, bossAccountId });
      } catch (e) {
        console.warn(`[toc-automation] inbox_drain after run failed: ${e.message}`);
      }
      return { ok: true, ran: true, runId: started.runId, greeted, jobDone };
    } catch (error) {
      // 保留 P0/旧路径兜底:以 DB 最新行为基底 merge error,不用过期内存覆盖并发段。
      try {
        await this.#commitSlotRunSnapshot(slotRun.id, 'skipped', { topPatch: { error: error.message } });
      } catch (e) {
        console.warn(`[toc-automation] dispatch error commit failed: ${e.message}`);
      }
      throw error;
    }
  }

  async #finishSlotJobsSequentially({ slot, slotRun, snapshot, runnableJobs, firstStarted, now, planId, bossAccountId = 1 }) {
    let currentSnapshot = snapshot;
    let lastResult = null;
    const runDate = dateOnly(now);
    const dailyTotalCap = this.#resolveDailyTotalCap(slot);
    try {
      for (let index = 0; index < runnableJobs.length; index += 1) {
        const item = runnableJobs[index];
        const targetCount = Number.isFinite(Number(item.targetCount)) ? Number(item.targetCount) : null;
        let completedGreeted = Number.isFinite(Number(item.resumeCumulativeGreeted))
          ? Math.max(0, Math.round(Number(item.resumeCumulativeGreeted)))
          : 0;
        let started = index === 0 ? firstStarted : null;
        const segments = Array.isArray(item.resumeSegments) ? item.resumeSegments.slice() : [];
        let residualBadge = 0;
        let peekAttempted = false;
        let result = null;

        while (true) {
          // 账本权威:per-job 已打数改读 candidate_actions DB 真值(抗并发自碰撞 + 抗 snapshot 丢段),
          // 不再单独信任会被并发覆盖而低估的内存 completedGreeted。测试桩 repository 无此方法时
          // 回退内存累加(向后兼容)。Math.max 兜底:真实库账本权威,桩库保留内存值。
          if (typeof this.repository.ledgerGreetCountForJob === 'function') {
            const ledgerGreeted = Number(await this.repository.ledgerGreetCountForJob(item.job.id, runDate)) || 0;
            completedGreeted = Math.max(completedGreeted, ledgerGreeted);
          }
          const remainingTarget = targetCount === null ? null : Math.max(0, targetCount - completedGreeted);

          // 每日总闸:全 plan 当日合计达上限 → 写账号级停摆(复用 sourceQuotaBlock,后续 tick 经 gate 跳过)
          // 并收尾本 slot。本案此闸完全缺失(metadata 无 dailyLimit、后端零读取),总量 48 才靠撞 BOSS 权益墙停。
          if (dailyTotalCap !== null && typeof this.repository.ledgerGreetCountForPlan === 'function') {
            const planGreeted = Number(await this.repository.ledgerGreetCountForPlan(planId, runDate)) || 0;
            if (planGreeted >= dailyTotalCap) {
              try {
                await this.repository.setSourceQuotaBlock(planId, {
                  blockedUntil: nextLocalDayStartIso(now),
                  reason: 'daily_total_cap_reached'
                });
              } catch (e) {
                console.warn(`[toc-automation] setSourceQuotaBlock(daily cap) failed: ${e.message}`);
              }
              console.warn(`[toc-automation] daily total cap reached (${planGreeted}/${dailyTotalCap}); slot_run ${slotRun.id} stopped`);
              currentSnapshot = this.#markSlotRunJob(currentSnapshot, item.job.id, {
                status: 'completed',
                cumulativeGreeted: completedGreeted,
                remainingTarget,
                segments,
                dailyTotalCapReached: true
              });
              currentSnapshot = { ...currentSnapshot, finishedAt: new Date().toISOString() };
              await this.repository.updateSlotRun({ slotRunId: slotRun.id, status: 'completed', snapshot: currentSnapshot });
              return lastResult || { ok: true, dailyTotalCapReached: true };
            }
          }

          if (targetCount !== null && remainingTarget <= 0) break;

          if (!started) {
            // 反并发自碰撞:本 psr 已有活跃 source run(另一未 await 实例在推进)→ 本实例安静退出,
            // 不再起第二条并发 run。合法的串行续跑发生在上一条 run 已 await 结束后,不会被误伤。
            if (typeof this.repository.findActiveSourceRunForSlotRun === 'function') {
              const activeForPsr = await this.repository.findActiveSourceRunForSlotRun(slotRun.id);
              if (activeForPsr) return lastResult || { ok: true, yieldedToActiveRun: activeForPsr.id };
            }
            try {
              started = await this.startSourceOnce({
                jobKey: item.job.job_key,
                targetCount: this.#remainingTargetForSlotJob({ ...item, resumeCumulativeGreeted: completedGreeted }),
                planSlotRunId: slotRun.id,
                reason: 'plan_tick',
                bossAccountId,
                inboxPreemptEnabled: true
              });
            } catch (e) {
              // 撞全局反并发闸(另一 tick/后台实例正持 run 或锁)→ 安静让位,等下一 tick 续跑,
              // 不把本 slot_run 误标 skipped。与上方 findActiveSourceRunForSlotRun 同 psr 守卫、
              // 单步 dispatcher 的让位语义一致。
              if (e?.message === 'run_already_active' || e?.message === 'task_already_running') {
                return lastResult || { ok: true, yieldedToActiveRun: true };
              }
              throw e;
            }
          }

          currentSnapshot = this.#markSlotRunJob(currentSnapshot, item.job.id, {
            status: 'running',
            runId: started.runId,
            startedAt: new Date().toISOString(),
            cumulativeGreeted: completedGreeted,
            remainingTarget
          });
          await this.repository.updateSlotRun({ slotRunId: slotRun.id, status: 'running', snapshot: currentSnapshot });

          result = await started.finished;
          lastResult = result;
          const greetedThisSegment = extractGreetedCount(result);
          completedGreeted += greetedThisSegment;
          segments.push({
            runId: started.runId,
            targetCount: remainingTarget,
            greeted: greetedThisSegment,
            reason: result?.reason || result?.stats?.reason || null
          });

          if (result?.reason !== 'inbox_preempted') {
            const peek = await this.inboxDrain.peekResidualBadge(started.runId, {
              quick: result?.stats?.finalPageRefreshed === false
            });
            residualBadge = peek.count;
            peekAttempted = peek.attempted;
            break;
          }

          residualBadge = Number(result?.stats?.unreadCount || result?.unreadCount || 0);
          currentSnapshot = this.#markSlotRunJob(currentSnapshot, item.job.id, {
            status: 'running',
            runId: started.runId,
            lastPreemptedAt: new Date().toISOString(),
            residualBadge,
            cumulativeGreeted: completedGreeted,
            remainingTarget: targetCount === null ? null : Math.max(0, targetCount - completedGreeted),
            segments,
            result: result || null
          });
          currentSnapshot = {
            ...currentSnapshot,
            runId: started.runId,
            residualBadge,
            result: result || null
          };
          await this.repository.updateSlotRun({ slotRunId: slotRun.id, status: 'running', snapshot: currentSnapshot });

          try {
            await this.inboxDrain.maybeDrainInbox({ residualBadge, peekAttempted: false, now, bossAccountId });
          } catch (e) {
            console.warn(`[toc-automation] inbox_drain after preempt failed: ${e.message}`);
          }

          // 下一段重新进入推荐页,不依赖被 drain 切走前的 DOM 状态。
          started = null;
        }

        // 确定性选岗失败 → 标 terminalFailure,本 slot_run 内熔断不再 resume(防 ~60s ticker 死循环)。
        const terminalFailure = result?.ok === false && isDeterministicJobFailureReason(result?.selectReason);
        currentSnapshot = this.#markSlotRunJob(currentSnapshot, item.job.id, {
          status: result?.ok === false ? (terminalFailure ? 'failed' : 'skipped') : 'completed',
          ...(terminalFailure ? { terminalFailure: true, failReason: result?.selectReason || null } : {}),
          runId: segments[segments.length - 1]?.runId || started?.runId || null,
          finishedAt: new Date().toISOString(),
          residualBadge,
          cumulativeGreeted: completedGreeted,
          remainingTarget: targetCount === null ? null : Math.max(0, targetCount - completedGreeted),
          segments,
          result: result || null
        });
        currentSnapshot = {
          ...currentSnapshot,
          runId: segments[segments.length - 1]?.runId || started?.runId || null,
          residualBadge,
          result: result || null
        };
        await this.repository.updateSlotRun({ slotRunId: slotRun.id, status: 'running', snapshot: currentSnapshot });

        // 撞上 BOSS 账号级权益墙(查看/沟通/下载):本 slot 立即停排,不再轮转后续岗位
        // —— 否则会逐个岗位去撞同一堵墙(用户复测到的"来回切岗位")。同时把账号级停摆
        // 写进 plan.metadata,让当天后续时段的 slot 也跳过(见 tick 的 source_quota_blocked gate)。
        // blockedUntil 优先用 source-loop 回传的 stats.blockedUntil(本机时区次日零点)。
        const blockReason = result?.reason || result?.stats?.reason || null;
        if (isQuotaExhaustedReason(blockReason)) {
          const blockedUntil = result?.stats?.blockedUntil || nextLocalDayStartIso(now);
          try {
            await this.repository.setSourceQuotaBlock(planId, { blockedUntil, reason: blockReason });
          } catch (e) {
            console.warn(`[toc-automation] setSourceQuotaBlock failed: ${e.message}`);
          }
          console.warn(`[toc-automation] source quota wall hit (${blockReason}); slot_run ${slotRun.id} stopped, source paused until ${blockedUntil}`);
          break;
        }
        if (isAuthBlockedReason(blockReason)) {
          const blockedUntil = result?.stats?.blockedUntil || nextLocalDayStartIso(now);
          try {
            if (blockReason !== BOSS_THIRD_PARTY_TOOL_WARNING) {
              await this.repository.setAuthBlock(planId, { blockedUntil, reason: blockReason });
            }
            await this.#openHardGateForAuthBlock({ bossAccountId, runId: started.runId, reason: blockReason, source: 'source_loop', diagnostics: result?.stats || {} });
          } catch (e) {
            console.warn(`[toc-automation] setAuthBlock failed: ${e.message}`);
          }
          console.warn(`[toc-automation] source auth block hit (${blockReason}); slot_run ${slotRun.id} stopped, automation paused until ${blockedUntil}`);
          break;
        }

        // 确定性选岗失败只熔断该岗位,不触发 rechat/drain;若还有后续岗位,旧路径继续按顺序推进。
        if (terminalFailure) {
          continue;
        }

        try {
          await this.#maybeRunRechat(slot, item.job, now, bossAccountId);
        } catch (e) {
          console.warn(`[toc-automation] rechat after greeting failed: ${e.message}`);
        }

        try {
          await this.inboxDrain.maybeDrainInbox({ residualBadge, peekAttempted, now, bossAccountId });
        } catch (e) {
          console.warn(`[toc-automation] inbox_drain after run failed: ${e.message}`);
        }
      }

      currentSnapshot = {
        ...currentSnapshot,
        finishedAt: new Date().toISOString()
      };
      await this.repository.updateSlotRun({ slotRunId: slotRun.id, status: 'completed', snapshot: currentSnapshot });
      return lastResult || { ok: true };
    } catch (error) {
      const latest = await this.repository.findSlotRunById(slotRun.id);
      await this.repository.updateSlotRun({
        slotRunId: slotRun.id,
        status: 'skipped',
        snapshot: { ...safeJson(latest?.snapshot, currentSnapshot), error: error.message }
      });
      throw error;
    }
  }

  // 旧路径跳过 custom 岗的告警按 (slot, 当天) 去重:~60s ticker 下不去重会全天刷屏。
  #warnLegacyCustomSkipOnce(slotId, runDate) {
    if (!this._legacyCustomWarned) this._legacyCustomWarned = new Set();
    const key = `${slotId}:${runDate}`;
    if (this._legacyCustomWarned.has(key)) return;
    this._legacyCustomWarned.add(key);
    console.warn('[toc-automation] legacy dispatch path skips custom greet-plan jobs; set TOC_SINGLE_STEP_DISPATCH=true');
  }

  #markSlotRunJob(snapshot, jobId, patch) {
    const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
    const index = jobs.findIndex((job) => Number(job.job_id) === Number(jobId));
    // 当天中途新加进计划的岗位在冻结 snapshot 里没有条目:补插一条(upsert),否则它的
    // 进度补丁会被静默丢弃 —— 全 slot 完工判定看不到它,计划页进度也缺档。
    if (index < 0) {
      return { ...snapshot, jobs: [...jobs, { job_id: Number(jobId), ...patch }] };
    }
    return {
      ...snapshot,
      jobs: jobs.map((job, i) => (i === index ? { ...job, ...patch } : job))
    };
  }

  // 撞 BOSS 沟通权益墙 / 每日总闸时写账号级停摆(单步与旧路径共用,消重 try/catch)。
  async #safeSetSourceQuotaBlock(planId, { blockedUntil, reason } = {}) {
    try {
      await this.repository.setSourceQuotaBlock(planId, { blockedUntil, reason });
    } catch (e) {
      console.warn(`[toc-automation] setSourceQuotaBlock failed: ${e.message}`);
    }
  }

  // source 配额停摆的「有效性」再判定(当天改计划当天生效):
  //  - daily_total_cap_reached 是本地每日总闸(非 BOSS 权益墙)。用户当天上调每日上限后,
  //    若当前配置总上限已高于账本已打数,立即清除停摆放行 —— 否则改了上限也要等次日;
  //  - BOSS 权益墙 / 其它 reason 与本地配置无关,保持到 blockedUntil 自动失效。
  // 返回仍然有效的 block,或 null(无停摆 / 已过期 / 已因配置上调解除)。
  async #effectiveSourceQuotaBlock(plan, now) {
    const block = safeJson(plan?.metadata, {}).sourceQuotaBlock;
    if (!block?.blockedUntil || new Date(block.blockedUntil).getTime() <= now.getTime()) return null;
    if (block.reason === 'daily_total_cap_reached'
        && typeof this.repository.ledgerGreetCountForPlan === 'function') {
      const dailyTotalCap = this.#resolvePlanDailyTotalCap(plan);
      const greeted = Number(await this.repository.ledgerGreetCountForPlan(plan.id, dateOnly(now))) || 0;
      if (dailyTotalCap === null || greeted < dailyTotalCap) {
        await this.#safeClearSourceQuotaBlock(plan.id);
        return null;
      }
    }
    return block;
  }

  async #safeClearSourceQuotaBlock(planId) {
    if (typeof this.repository.clearSourceQuotaBlock !== 'function') return;
    try {
      await this.repository.clearSourceQuotaBlock(planId);
    } catch (e) {
      console.warn(`[toc-automation] clearSourceQuotaBlock failed: ${e.message}`);
    }
  }

  // 撞登录失效 / 风控墙时写账号级停摆。
  async #safeSetAuthBlock(planId, { blockedUntil, reason } = {}) {
    try {
      await this.repository.setAuthBlock(planId, { blockedUntil, reason });
    } catch (e) {
      console.warn(`[toc-automation] setAuthBlock failed: ${e.message}`);
    }
  }

  async #openHardGateForAuthBlock({ bossAccountId, runId = null, reason, source, diagnostics = {} } = {}) {
    if (!this.accountSafetyService?.openHardGate) return;
    const gate = accountSafetyGateForBlockedReason(reason);
    await this.accountSafetyService.openHardGate({
      bossAccountId,
      signalClass: gate.signalClass,
      source: source || 'toc_automation',
      runId,
      diagnostics,
      hrMessage: gate.hrMessage,
      recoveryHint: gate.recoveryHint
    }).catch((error) => {
      console.warn(`[toc-automation] open hard gate failed: ${error.message}`);
    });
  }

  // 读-改-写 merge 回灌 slot_run snapshot(取代整列盲写,消除并发覆盖丢段)。
  // 以 DB 最新行为基底:可选 markAllJobs(给所有 job 节点打补丁,done/总闸早退用)、
  // 单 job 节点补丁(jobId+jobPatch)、顶层标量补丁(topPatch)。返回 merge 后 snapshot。
  async #commitSlotRunSnapshot(slotRunId, status, { jobId = null, jobPatch = null, topPatch = null, markAllJobs = null, jobPatchesById = null } = {}) {
    const latest = await this.repository.findSlotRunById(slotRunId);
    let base = safeJson(latest?.snapshot, {});
    if (markAllJobs) {
      base = { ...base, jobs: (base.jobs || []).map((job) => ({ ...job, ...markAllJobs })) };
    }
    if (jobPatchesById && typeof jobPatchesById === 'object') {
      for (const [patchJobId, patch] of Object.entries(jobPatchesById)) {
        base = this.#markSlotRunJob(base, patchJobId, patch);
      }
    }
    if (jobId != null && jobPatch) {
      base = this.#markSlotRunJob(base, jobId, jobPatch);
    }
    if (topPatch) {
      base = { ...base, ...topPatch };
    }
    await this.repository.updateSlotRun({ slotRunId, status, snapshot: base });
    return base;
  }

  // 每日总上限真值:优先取 slot.metadata.dailyLimit(前端滑块/setup 落库);
  // 历史 plan(如 toc_activate_sourcing 路径)无 dailyLimit 时兜底=各岗 allocation 之和——
  // 因"各岗 allocation 之和 ≤ 总上限"恒成立,该兜底既安全(绝不超过用户配置)又与 per-job 细闸一致。
  #resolveDailyTotalCap(slot) {
    const meta = slot?.metadata && typeof slot.metadata === 'object' && !Array.isArray(slot.metadata)
      ? slot.metadata
      : {};
    const raw = Number(meta.dailyLimit);
    if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
    const sumAllocation = (slot?.jobs || []).reduce(
      (acc, j) => acc + (Number(j.allocation) > 0 ? Number(j.allocation) : 0),
      0
    );
    return sumAllocation > 0 ? sumAllocation : null;
  }

  #resolvePlanDailyTotalCap(plan) {
    const slots = Array.isArray(plan?.slots) ? plan.slots : [];
    const greeting = slots.find((slot) => slot.slot_type === 'greeting') || null;
    return greeting ? this.#resolveDailyTotalCap(greeting) : null;
  }

  #remainingTargetForSlotJob(item) {
    if (Number.isFinite(Number(item?.resumeRemainingTarget))) {
      return Math.max(0, Math.round(Number(item.resumeRemainingTarget)));
    }
    const targetCount = Number.isFinite(Number(item?.targetCount)) ? Number(item.targetCount) : null;
    if (targetCount === null) return null;
    const completedGreeted = Number.isFinite(Number(item?.resumeCumulativeGreeted))
      ? Math.max(0, Math.round(Number(item.resumeCumulativeGreeted)))
      : 0;
    return Math.max(0, targetCount - completedGreeted);
  }

  #isSlotRunSnapshotComplete(snapshot) {
    const jobs = Array.isArray(snapshot?.jobs) ? snapshot.jobs : [];
    if (!jobs.length) return false;
    return jobs.every((job) => this.#isSlotRunSnapshotJobComplete(job));
  }

  #isSlotRunSnapshotJobComplete(job) {
    if (!job) return false;
    // 确定性选岗失败(job_not_found/ambiguous):本 slot_run 内视为终态,不再 resume 重试。
    // 这是根除 ~60s plan ticker 对"推荐页不可选岗位"无限重试(单日 217 次/5h)的关键闸门。
    if (job.terminalFailure === true) return true;
    if (job.status !== 'completed') return false;
    const targetCount = Number.isFinite(Number(job.targetCount)) ? Number(job.targetCount) : null;
    if (targetCount === null) return true;
    if (Number.isFinite(Number(job.remainingTarget))) {
      return Number(job.remainingTarget) <= 0;
    }
    if (Number.isFinite(Number(job.cumulativeGreeted))) {
      return Number(job.cumulativeGreeted) >= targetCount;
    }
    return true;
  }


  async #maybeRunPeriodicInboxDrain({ now, withinWindow, bossAccountId = 1 }) {
    if (!withinWindow) return null;
    const drained = await this.inboxDrain.maybePeriodicDrain({ now, bossAccountId }).catch((e) => {
      console.warn(`[toc-automation] periodic inbox_drain failed: ${e.message}`);
      return null;
    });
    if (!drained?.drained) return null;
    return { ok: true, handled: true, reason: 'periodic_inbox_drain', runId: drained.runId, finished: drained.finished };
  }

  // 方案 B' 主动复聊触发链:greeting slot.metadata.rechatEnabled 时,在 source run 收尾后
  // (浏览器已 release)显式起一个 mode='rechat' run(只跑主动复聊阶段:沉默者顶一下/到上限停)。
  // 这是 toC 中唯一、明确的复聊触发链 —— source 走 sourceLoopService,根本不进 followup-loop。
  async #maybeRunRechat(slot, job, now = this.nowProvider(), bossAccountId = 1) {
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
      rechatActiveMinutesStart: slot.start_minute,
      rechatActiveMinutesEnd: slot.end_minute,
      planSlotRunId: null,
      bossAccountId,
      reason: 'plan_tick_rechat'
    });
    return await started.finished;   // 串行:在 source run 已 release 之后才起,不双占浏览器
  }
}

module.exports = {
  TocAutomationService,
  buildInboxDrainMaps
};
