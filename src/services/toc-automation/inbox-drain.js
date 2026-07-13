const { buildInboxDrainMaps, safeJson } = require('./helpers');
const { authBlockedReasonFromProbe } = require('../boss-commands-auth-probe');
const {
  BOSS_THIRD_PARTY_TOOL_WARNING,
  accountSafetyGateForBlockedReason
} = require('../source-loop-pure');

function runKeyNonce(rng) {
  const random = typeof rng === 'function' ? rng : Math.random;
  return random().toString(36).slice(2, 10);
}

function normalizeAccountId(bossAccountId) {
  const n = Number(bossAccountId);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

function authBlockedReasonFromText(value) {
  const text = String(value || '');
  if (/boss_login_required|boss_api_auth_expired/i.test(text)) return 'boss_login_required';
  if (text.includes(BOSS_THIRD_PARTY_TOOL_WARNING)) return BOSS_THIRD_PARTY_TOOL_WARNING;
  if (/boss_risk_verify_blocked|boss_auth_blocked|verify\.html|security_check|安全验证|滑动验证|code=36/i.test(text)) {
    return 'boss_risk_verify_blocked';
  }
  return null;
}

function authBlockedReasonFromProbeResult(probe) {
  if (!probe || typeof probe !== 'object') return null;
  return authBlockedReasonFromText(probe.reason)
    || authBlockedReasonFromProbe(probe.diagnostic || probe);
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
    periodicInboxDrainFailsafeIntervalMs = 60 * 60_000,
    sourceProtectionAfterDrainMs = 0,
    autoMaxThreadsProvider = null,
    accountSafetyService = null,
    rng = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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
    // peek 干净读到 0 时的盲跑失效保护间隔;0 = 每次 due 都盲跑(退回旧行为,一键回退)。
    const configuredFailsafe = Number(periodicInboxDrainFailsafeIntervalMs);
    this.periodicInboxDrainFailsafeIntervalMs = Number.isFinite(configuredFailsafe) && configuredFailsafe >= 0
      ? configuredFailsafe
      : 60 * 60_000;
    const configuredSourceProtection = Number(sourceProtectionAfterDrainMs);
    this.sourceProtectionAfterDrainMs = Number.isFinite(configuredSourceProtection) && configuredSourceProtection > 0
      ? configuredSourceProtection
      : 0;
    this.autoMaxThreadsProvider = typeof autoMaxThreadsProvider === 'function' ? autoMaxThreadsProvider : null;
    this.accountSafetyService = accountSafetyService || null;
    this.rng = typeof rng === 'function' ? rng : Math.random;
    this.sleep = typeof sleep === 'function' ? sleep : ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._periodicDrainNextDueAtByAccount = new Map();
    // 本协调器最近一次真起 drain 的时刻(account 维度,任意触发链):失效保护的基准。
    this._lastDrainLaunchedAtByAccount = new Map();
    // 自动 drain 完成后的 source 保护窗口(account 维度)。窗口内 watcher 不再连续抢回沟通页。
    this._sourceProtectionUntilByAccount = new Map();
    // 兼容旧单账号测试/调试读取；真实门控使用上面的账号维度 Map。
    this._periodicDrainNextDueAt = 0;
  }

  // BLOCKER 修复:复用刚跑完的 source/followup runId(其 CLI session 仍在、targetId 可读)读全局
  // 未读 badge。绝不在无 session 的新 run 上 peek。retry 5×800ms 等 recommend 页 .menu-chat-badge
  // hydrate(对照 plan-dispatcher post-loop peek:导航回 recommend 后 badge 可能尚未渲染)。
  // 返回 { count, attempted }:attempted=false 仅当无 runId / runner 无 peek 能力(压根没读)——
  // 此时调用方不应据 count=0 兜底 drain(无浏览器可驱动)。runner 在但 5 次全抛错 → attempted=true、
  // count=0,这才是"读失败的假阴性",由 maybeDrainInbox 的周期 due 兜底起 drain 自门控确认。
  // quick=true:刚结束的 run 收尾没导航过(页面一直停在原地),badge 是 WS 活更新的,
  // 干净读到 0 可信,不需要 5×800ms 等 hydrate(源自寻源循环候选人边界单读同款 probe 的
  // 先例);只在读抛错时重试一次。收尾刷新过/不确定时保持老重试节奏。
  async peekResidualBadge(runId, { quick = false } = {}) {
    if (!runId) return { count: 0, attempted: false };
    const runner = await this.#resolveRunnerForRun(runId);
    if (!runner?.peekChatUnreadCount) return { count: 0, attempted: false };
    const maxAttempts = quick ? 2 : 5;
    let badge = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await this.sleep(800);
      try {
        const peek = await runner.peekChatUnreadCount({ runId });
        badge = Number(peek?.count || 0);
        if (badge > 0 || quick) break;
      } catch (err) {
        console.warn(`[toc-automation] peek attempt ${attempt + 1} failed for run ${runId}: ${err.message}`);
      }
    }
    return { count: badge, attempted: true };
  }

  async peekAccountBadge({ bossAccountId = 1, watcherRunId = null } = {}) {
    const accountId = normalizeAccountId(bossAccountId);
    const runner = await this.#resolveRunnerForAccount(accountId);
    if (!runner?.peekChatUnreadCount) return { count: 0, attempted: false, skipped: 'runner_unavailable' };
    const runId = watcherRunId || `inbox-watcher-${accountId}`;

    try {
      // watcher 不创建 sourcing_run;这里只复用 CLI session 文件把当前 BOSS tab 绑定到一个
      // 稳定的伪 runId。bindTarget 只解析 target,不点击、不切页、不写业务 DB。
      if (typeof runner.bindTarget === 'function') {
        await runner.bindTarget({ runId, mode: 'inbox_watcher' });
      }
      const authBlocked = await this.#openHardGateIfAuthBlocked({
        bossAccountId: accountId,
        runId,
        runner,
        source: 'inbox_watcher',
        command: 'peek_account_badge'
      });
      if (authBlocked) {
        return { count: 0, attempted: true, authBlocked: true, reason: authBlocked.reason, peek: authBlocked.probe };
      }
      const peek = await runner.peekChatUnreadCount({ runId });
      return { count: Number(peek?.count || 0), attempted: true, peek };
    } catch (error) {
      const authBlocked = await this.#openHardGateIfAuthBlocked({
        bossAccountId: accountId,
        runId,
        runner,
        source: 'inbox_watcher',
        command: 'peek_account_badge',
        error
      });
      if (authBlocked) {
        return { count: 0, attempted: true, authBlocked: true, reason: authBlocked.reason, error: error.message };
      }
      return { count: 0, attempted: true, error: error.message };
    }
  }

  async #openHardGateIfAuthBlocked({ bossAccountId, runId = null, runner, source, command, error = null } = {}) {
    if (!this.accountSafetyService?.openHardGate) return null;
    let probe = null;
    let reason = authBlockedReasonFromText(error?.reason || error?.code || error?.message || error);
    if (!reason && typeof runner?.inspectTopPageAuthState === 'function') {
      try {
        probe = await runner.inspectTopPageAuthState({ runId });
        reason = authBlockedReasonFromProbeResult(probe);
      } catch (_) {
        return null;
      }
    }
    if (!reason) return null;
    const gate = accountSafetyGateForBlockedReason(reason);
    await this.accountSafetyService.openHardGate({
      bossAccountId: normalizeAccountId(bossAccountId),
      signalClass: gate.signalClass,
      source: source || 'inbox_watcher',
      command: command || null,
      diagnostics: {
        reason,
        runId,
        probe
      },
      hrMessage: gate.hrMessage,
      recoveryHint: gate.recoveryHint
    }).catch((error) => {
      console.warn(`[toc-automation] inbox watcher hard gate failed: ${error.message}`);
    });
    return { reason, probe };
  }

  async #resolveRunnerForAccount(bossAccountId) {
    const accountId = normalizeAccountId(bossAccountId);
    if (this.agentService?.browserInstanceManager?.resolveRunnerForAccount) {
      try {
        return await this.agentService.browserInstanceManager.resolveRunnerForAccount(accountId);
      } catch (_) { /* fall through to default runner */ }
    }
    return this.bossCliRunner || null;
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

  // inbox_drain context:跨该(单)账号所有已知 job 预取 job 行 + 自动化上下文 + sourcing。
  // 包含 closed/offline,仅用于候选人消息归属;不会用于启动寻源。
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

  #shouldStartSourceProtection(reason) {
    if (!(this.sourceProtectionAfterDrainMs > 0)) return false;
    // 手动消红点是用户显式动作,不额外干预后续自动化节奏；自动 drain 才进入保护。
    return reason !== 'manual';
  }

  #drainHadWork({ result }) {
    if (result?.reason === 'no_unread_threads') return false;
    const stats = result?.stats && typeof result.stats === 'object' ? result.stats : result;
    if (!stats || typeof stats !== 'object') return false;
    return [
      'processed',
      'replied',
      'messagesSynced',
      'resumeRequested',
      'consentAccepted',
      'attachmentFound',
      'resumeDownloaded'
    ].some((key) => Number(stats[key] || 0) > 0);
  }

  #noteSourceProtectionAfterDrain({ bossAccountId, reason, result }) {
    if (!this.#shouldStartSourceProtection(reason)) return;
    if (result?.ok === false) return;
    // 兜底空跑(no unread thread)不保护:否则之后新来的真实红点会被窗口挡住。
    if (!this.#drainHadWork({ result })) return;
    const accountId = normalizeAccountId(bossAccountId);
    const now = this.nowProvider ? this.nowProvider() : new Date();
    const until = now.getTime() + this.sourceProtectionAfterDrainMs;
    this._sourceProtectionUntilByAccount.set(accountId, until);
  }

  getSourceProtectionState({ bossAccountId = 1, now = new Date() } = {}) {
    const accountId = normalizeAccountId(bossAccountId);
    const until = Number(this._sourceProtectionUntilByAccount.get(accountId) || 0);
    if (!(until > now.getTime())) {
      if (until) this._sourceProtectionUntilByAccount.delete(accountId);
      return { active: false, protectedUntil: null };
    }
    return { active: true, protectedUntil: new Date(until).toISOString() };
  }

  async launchDrainRun({ reason, badge = null, now, maxThreads = null, bossAccountId = 1 }) {
    const context = await this.buildContext(bossAccountId);
    // owner jobKey 仅作 run 的审计占位(createRun 在 SQLite 按 job_key 查 job,需有效值);
    // 真正的 per-thread 路由由 inboxDrainContext.jobsByEncryptId 决定(对齐 dispatcher ownerJobKey)。
    // 优先用 active job 做 owner；如果账号只剩下架/离线岗位,仍允许 drain 清理这些岗位上的未读。
    const ownerJob = (await this.repository.findFirstOpenJob(bossAccountId)) || context.jobsByEncryptId.values().next().value;
    if (!ownerJob?.job_key) return { ok: true, drained: false, count: 0, skipped: 'no_known_job' };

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
        allowPaused: reason === 'manual',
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
    this._lastDrainLaunchedAtByAccount.set(normalizeAccountId(bossAccountId), now.getTime());
    const finished = Promise.resolve(started.finished).then((result) => {
      this.#noteSourceProtectionAfterDrain({ bossAccountId, reason, result });
      return result;
    });
    return { ok: true, drained: true, runId: started.runId, finished };
  }

  // 收尾 inbox_drain。两类触发:
  //  (1) peek 读到 badge>0 → 立即 drain(及时回复,不等周期 due)。
  //  (2) badge<=0 但这次确实发起过 peek(peekAttempted,排除无 runner 退化场景的空跑)且周期 due
  //      到点 → 兜底 drain。覆盖 peek 失败 / badge 未 hydrate 的假阴性,并把"到点必消红点"带进
  //      持续寻源期间(那段 tick 走 source 分支、压根走不到 maybePeriodicDrain)。drain run 自门控:
  //      followup-loop inbox_drain 无未读返回 no_unread_threads,廉价幂等,空跑无副作用。
  // maxThreads 截断单次,下一 tick 的收尾 peek / 周期 drain 会再发现残留续 drain,单调收敛。
  async maybeDrainInbox({ residualBadge, peekAttempted = true, now, bossAccountId = 1 }) {
    if (!this.followupLoopService?.run) return { ok: true, skipped: 'not_configured' };
    const accountId = normalizeAccountId(bossAccountId);
    const badge = Number(residualBadge || 0);

    if (badge > 0) {
      const started = await this.launchDrainRun({ reason: 'post_run_peek', badge, now, bossAccountId: accountId });
      if (!started.drained) return started;
      const result = await started.finished;
      return { ok: true, drained: true, count: badge, result };
    }

    if (!(peekAttempted && this.#isPeriodicDrainDue(accountId, now))) {
      return { ok: true, drained: false, count: 0 };
    }
    const started = await this.launchDrainRun({ reason: 'post_run_due_fallback', badge: null, now, bossAccountId: accountId });
    if (!started.drained) return started;
    this.#advancePeriodicDue(accountId, now);  // 与 periodic 共享节拍,避免随后 idle tick 重复 drain
    const result = await started.finished;
    return { ok: true, drained: true, count: 0, fallback: true, result };
  }

  // 周期 due 门控(account 维度)。post-run 兜底 drain 与 periodic drain 共用同一节拍,
  // 互不重复:任一方真起了 drain 都 #advancePeriodicDue 推进下次到期。
  #isPeriodicDrainDue(accountId, now) {
    const minInterval = Number(this.periodicInboxDrainIntervalMs || 0);
    if (!(minInterval > 0)) return false;
    const nextDueAt = this._periodicDrainNextDueAtByAccount.get(accountId) || 0;
    return now.getTime() >= nextDueAt;
  }

  // 反风控:下一次 due 在 [minInterval, maxInterval] 内按毫秒随机(默认 1-15 分钟),
  // 秒/毫秒都随机,避免固定 5min/整分钟节拍。
  #advancePeriodicDue(accountId, now) {
    const minInterval = Math.max(0, Number(this.periodicInboxDrainIntervalMs || 0));
    if (!(minInterval > 0)) return;
    const maxInterval = Math.max(minInterval, Number(this.periodicInboxDrainMaxIntervalMs || minInterval));
    const span = Math.max(0, maxInterval - minInterval);
    const randomExtra = span > 0 ? Math.floor(this.rng() * span) : 0;
    const dueAt = now.getTime() + minInterval + randomExtra;
    this._periodicDrainNextDueAtByAccount.set(accountId, dueAt);
    this._periodicDrainNextDueAt = dueAt;
  }

  // active plan 工作范围内的机会型消红点。due 到点后先用 watcher 同款的账号级只读 peek
  // 自证红点确实在:干净读到 0 → 跳过并推进 due(消掉安静期每 1-15 分钟点进聊天页/点未读
  // 过滤的空跑痕迹);读到 badge>0 或 peek 不可信(报错/无 runner)→ 起 drain(后者保留旧盲跑,
  // drain run 自门控无未读返回 no_unread_threads)。另设失效保护:干净 0 也可能是持续假阴性
  // (badge 选择器烂掉/未 hydrate,刘炎式静默失败潜伏),距上次真起 drain 超过 failsafe 间隔
  // (默认 1h)仍盲跑一次自证消红点管道活着。不 await finished —— 让 tick() 立即返回。
  async maybePeriodicDrain({ now, bossAccountId = 1 }) {
    if (!this.followupLoopService?.run) return { drained: false, reason: 'not_configured' };
    const minInterval = Number(this.periodicInboxDrainIntervalMs || 0);
    if (!(minInterval > 0)) return { drained: false, reason: 'disabled' };
    const accountId = normalizeAccountId(bossAccountId);
    if (!this.#isPeriodicDrainDue(accountId, now)) return { drained: false, reason: 'not_due' };

    const peek = await this.peekAccountBadge({ bossAccountId: accountId });
    if (peek?.authBlocked) {
      return { drained: false, reason: peek.reason || 'boss_risk_verify_blocked', authBlocked: true };
    }
    const badge = Number(peek?.count || 0);
    const peekTrustworthy = peek?.attempted === true && !peek?.error;
    if (peekTrustworthy && badge <= 0 && !this.#isPeekFailsafeDue(accountId, now)) {
      // 推进 due 保持 1-15 分钟节拍;不推进的话随后每个 ~60s tick 都会重复 peek。
      this.#advancePeriodicDue(accountId, now);
      return { drained: false, reason: 'no_unread_badge', badge: 0 };
    }
    const reason = peekTrustworthy && badge <= 0 ? 'periodic_peek_failsafe' : 'periodic_active_window';
    const started = await this.launchDrainRun({ reason, badge: badge > 0 ? badge : null, now, bossAccountId: accountId });
    // 仅在真起了 drain 才推进 due;撞全局锁让位或无 active job(drained=false)不推进,
    // 下一 tick 再尝试,避免因一次让位漏掉整个消红点周期。
    if (started?.drained) this.#advancePeriodicDue(accountId, now);
    return started;
  }

  // 失效保护 due:距上次(任意触发链)真起 drain 是否已超 failsafe 间隔。启动后无记录
  // 视为 due —— 首个周期 due 会盲跑一次,顺带扫掉进程停摆期间漏掉的红点。
  #isPeekFailsafeDue(accountId, now) {
    const interval = Number(this.periodicInboxDrainFailsafeIntervalMs || 0);
    if (!(interval > 0)) return true;
    const lastAt = this._lastDrainLaunchedAtByAccount.get(accountId) || 0;
    return now.getTime() - lastAt >= interval;
  }

  // watcher 成功消红点后调用:把 periodic due 推到 [min,max] 之后。这样旧 periodic drain
  // 退化为纯兜底(仅在 watcher 长时间未成功 drain、如 peek 持续假阴性时才到点),
  // 不再紧接着空跑,也不会抢在 watcher 的非高峰罚站前把红点秒清。
  notePeriodicDrainDone({ now, bossAccountId = 1 } = {}) {
    this.#advancePeriodicDue(normalizeAccountId(bossAccountId), now instanceof Date ? now : new Date(now));
  }
}

module.exports = { TocInboxDrainCoordinator };
