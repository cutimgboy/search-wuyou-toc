const path = require('node:path');
const crypto = require('node:crypto');
const { evaluateResumeStageFilters } = require('./resume-stage-evaluator');
const { AiFilterEvaluator } = require('./source-loop-ai-filter');
// 复用寻源列表初筛的城市匹配(白名单展开成 市 + 下辖区/县级市,且支持候选人多城期望
// "杭州 & 北京" 任一命中),保证复聊/消红点的期望工作地判定与寻源初筛语义完全一致。
const { cityHitsWhitelist } = require('./source-loop-list-prefilter');
const { authBlockedReasonFromProbe } = require('./boss-commands-auth-probe');
const { authMessageForReason, isAuthBlockedReason, isBossHostname, isRecommendPageUrl, nextLocalDayStartIso } = require('./source-loop-pure');
const { findForbiddenPhrase, stableHash } = require('./message-policy');

const RESUMES_DIR = 'resumes';

function toResumeStoredPath(resumesRoot, actualPath, fallbackStoredPath) {
  if (!actualPath) return fallbackStoredPath;
  const root = path.resolve(resumesRoot);
  const absolute = path.resolve(actualPath);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return fallbackStoredPath;
  return `${RESUMES_DIR}/${relative.split(path.sep).join('/')}`;
}

// experience 只记录为 unsupported：BOSS 卡片上的 "5年" / "应届" / "26年毕业" 写法
// 与 filter 配置值（区间 / 数组 / 毕业年）真实组合过多，误杀面太大；
// followup/rechat 的 B 层不按 recommendFilters.experience 做硬拦截。
const {
  FOLLOWUP_UNSUPPORTED_FILTER_KEYS,
  ACTIVITY_RANKS,
  SALARY_RANGE_PATTERN,
  SALARY_BELOW_PATTERN,
  SALARY_ABOVE_PATTERN,
  RECHAT_MAX_SCAN_DAYS,
  RECHAT_CONSECUTIVE_OUTBOUND_LIMIT,
  RECHAT_MAX_PER_DAY,
  RECHAT_ACTIVE_MINUTES_START,
  RECHAT_ACTIVE_MINUTES_END,
  RECHAT_REQUIRED_INFO,
  RECHAT_REQUIRED_INFO_LOGIC,
  deterministicUnitFloat,
  buildHumanizedInteractionDelay,
  ACK_TOKENS,
  isPureAcknowledgement,
  extractJobNameShort,
  FILTER_DETAILS_SEP,
  parseFilterErrorDetails,
  cleanFilterErrorMessage,
  contentHash,
  normalizeContactValue,
  resolveThreadSourceChannelId,
  normalizeIdentifier,
  buildThreadMessageStableId,
  buildThreadMessageOccurredAt,
  buildVisibleThreadKey,
  buildFilterProfileEvidence,
  buildResumeTextFromPanel,
  buildResumePanelProfile,
  buildFollowupCandidateMetadata,
  buildChatPanelSourceProfile,
  parseExpectedPositionAndSalary,
  normalizeTimelineRows,
  hasResumePanelContent,
  evaluateRecommendFilters,
  evaluateInboundFilters,
  detectHardRejectedCandidateCondition,
  normalizeFilterArray,
  hasMeaningfulFilterValue,
  normalizeString,
  matchesDegreeFilters,
  matchesDegreeFilter,
  parseAge,
  matchesActivityFilter,
  matchesSalaryFilter,
  parseSalaryRange,
  extractExpectedCity,
  resolveFollowupImageSendTriggers,
  normalizeFollowupSourceType,
  resolveFollowupCaptionForSource,
  localDateKey,
  extractSchoolName,
  deepMergeObjects,
  parseChatDecision,
  normalizeRequirementEvidence,
  parseLastTimeDaysAgo,
  hasConsecutiveUnrepliedMessages,
  buildLlmEvaluationMessage,
  countConsecutiveOutbound,
  hasCandidateInboundMessage,
  findLastOutboundMessage,
  isWithinActiveMinutes,
  formatMinuteRange,
  isRequiredInfoCollected,
  getMissingRequiredInfo,
  interactionTypesToRequiredInfo
} = require('./followup-loop-pure');

const MESSAGE_READ_FAILURE_BREAKER = 3;
const CHAT_INDEX_URL = 'https://www.zhipin.com/web/chat/index';
const RESUME_RECOVERY_MAX_PER_RUN = 2;
const CONTACT_RECOVERY_MAX_PER_RUN = 2;
const RECOMMEND_INDEX_URL = 'https://www.zhipin.com/web/chat/recommend';

// isBossHostname / isRecommendPageUrl 统一从 source-loop-pure 引入(唯一权威定义,
// 与寻源页面归属守卫共享)——历史上两处各写一份,守卫侧漏认 /web/boss/recommend 备用路由。
function isChatIndexUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return isBossHostname(url.hostname)
      && url.pathname === '/web/chat/index'
      && !/_security_check|verify|safe/i.test(`${url.pathname}${url.search}`);
  } catch (_) {
    return false;
  }
}

const CLICKED_THREAD_FAILURE_REASONS = new Set([
  'thread_state_unavailable',
  'uid_mismatch',
  'message_read_failed'
]);

function normalizeCandidateSourceType(value) {
  const normalized = normalizeString(value).toLowerCase();
  return normalized || null;
}

class FollowupLoopService {
  constructor({
    bossCliRunner,
    agentService,
    llmEvaluator,
    aiFilterEvaluator = null,
    computeUsePushService = null,
    portalIngestPushService = null,
    bossAuthStateService = null,
    followupImageService = null,
    projectRoot = path.resolve(__dirname, '..', '..'),
    resumesRoot = null,
    diagnosticRoot = null,
    maxThreads = 20,
    threadDelayMin = 600,
    threadDelayMax = 1_800,
    resumePreviewCloseDelayMin = 400,
    resumePreviewCloseDelayMax = 900,
    resumeRequestAttachmentPollIntervalMs = 750,
    resumeRequestAttachmentPollAttempts = 8,
    resumeRequestAttachmentProbeAttempts = 1,
    activeThreadLeaveSweepSettleMs = 0,
    rechatMaxScanDays = RECHAT_MAX_SCAN_DAYS,
    rechatMaxPerDay = RECHAT_MAX_PER_DAY,
    rechatConsecutiveOutboundLimit = RECHAT_CONSECUTIVE_OUTBOUND_LIMIT,
    rechatActiveMinutesStart = RECHAT_ACTIVE_MINUTES_START,
    rechatActiveMinutesEnd = RECHAT_ACTIVE_MINUTES_END,
    rechatRequiredInfo = RECHAT_REQUIRED_INFO,
    rechatRequiredInfoLogic = RECHAT_REQUIRED_INFO_LOGIC,
    // 拟人停顿总开关:显式 true/false 优先；未显式传入时沿用旧的 delay 阈值策略，
    // 让 threadDelay=0 的单测不跑真实 sleep。server.js 会传 config 默认 true，生产不受影响。
    humanizeJitterEnabled = null,
    deviceEntropy = '',
    rechatMaxPerDayJitterRatio = 0,
    random = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  }) {
    this.bossCliRunner = bossCliRunner;
    this.agentService = agentService;
    this.llmEvaluator = llmEvaluator;
    // D 层 AiFilterEvaluator：默认基于同一 llmEvaluator 构造（与 source-loop 保持一致）。
    this.aiFilterEvaluator = aiFilterEvaluator
      || (llmEvaluator ? new AiFilterEvaluator({ llmEvaluator }) : null);
    this.computeUsePushService = computeUsePushService;
    this.portalIngestPushService = portalIngestPushService;
    this.bossAuthStateService = bossAuthStateService;
    this.followupImageService = followupImageService;
    this.projectRoot = projectRoot;
    // 打包后 projectRoot 在 app.asar 内只读,Electron 通过 RESUMES_ROOT 注入可写目录。
    this.resumesRoot = resumesRoot || path.join(projectRoot, 'resumes');
    this.diagnosticRoot = diagnosticRoot || path.join(projectRoot, 'tmp', 'diag');
    this.maxThreads = maxThreads;
    this.threadDelayMin = threadDelayMin;
    this.threadDelayMax = threadDelayMax;
    this.resumePreviewCloseDelayMin = resumePreviewCloseDelayMin;
    this.resumePreviewCloseDelayMax = resumePreviewCloseDelayMax;
    this.resumeRequestAttachmentPollIntervalMs = Math.max(0, Number(resumeRequestAttachmentPollIntervalMs) || 0);
    this.resumeRequestAttachmentPollAttempts = Math.max(1, Math.round(Number(resumeRequestAttachmentPollAttempts) || 1));
    this.resumeRequestAttachmentProbeAttempts = Math.max(1, Math.round(Number(resumeRequestAttachmentProbeAttempts) || 1));
    this.activeThreadLeaveSweepSettleMs = Math.max(0, Number(activeThreadLeaveSweepSettleMs) || 0);
    this.rechatMaxScanDays = rechatMaxScanDays;
    this.rechatMaxPerDay = rechatMaxPerDay;
    this.rechatConsecutiveOutboundLimit = rechatConsecutiveOutboundLimit;
    this.rechatActiveMinutesStart = rechatActiveMinutesStart;
    this.rechatActiveMinutesEnd = rechatActiveMinutesEnd;
    this.rechatRequiredInfo = rechatRequiredInfo;
    this.rechatRequiredInfoLogic = rechatRequiredInfoLogic;
    this.humanizeJitterEnabled = humanizeJitterEnabled === null
      ? Math.max(Number(threadDelayMin) || 0, Number(threadDelayMax) || 0) >= 2_000
      : humanizeJitterEnabled !== false;
    this.deviceEntropy = deviceEntropy || '';
    this.rechatMaxPerDayJitterRatio = Math.max(0, Math.min(1, Number(rechatMaxPerDayJitterRatio) || 0));
    this.random = typeof random === 'function' ? random : Math.random;
    this.sleep = sleep;
    this.syncedMessageIdsByRun = new Map();
    this.resumeDownloadKeysByRun = new Map();
    this.contactPersistKeysByRun = new Map();
    this.overlayDismissEventSequence = 0;
    // 单例 loopService 并发处理多账号 run,账号必须按 runId 隔离(不能存 this.bossAccountId,
    // 会被并发 run 互相覆盖)。run() 入口登记、收尾清除,#sendFollowupImageAfterContact 凭 runId 取回。
    this.runBossAccountById = new Map();
  }

  async run({
    runId,
    jobKey,
    mode = 'followup',
    maxThreads: overrideMaxThreads,
    interactionTypes,
    rechatMaxScanDays: overrideRechatMaxScanDays,
    rechatConsecutiveOutboundLimit: overrideRechatConsecutiveOutboundLimit,
    rechatActiveMinutesStart: overrideRechatActiveMinutesStart,
    rechatActiveMinutesEnd: overrideRechatActiveMinutesEnd,
    bossCliRunner: runnerOverride,
    bossAccountId = null,
    inboxDrainContext,
    signal,
    heartbeat,
    onTargetBound
  } = {}) {
    const runner = runnerOverride || this.bossCliRunner;
    const effectiveMaxThreads = overrideMaxThreads || this.maxThreads;
    const effectiveInteractionTypes = Array.isArray(interactionTypes) && interactionTypes.length > 0
      ? interactionTypes
      : ['request_resume'];
    const effectiveRechatMaxScanDays = Number.isFinite(Number(overrideRechatMaxScanDays)) && Number(overrideRechatMaxScanDays) > 0
      ? Math.round(Number(overrideRechatMaxScanDays))
      : this.rechatMaxScanDays;
    const effectiveRechatConsecutiveOutboundLimit = Number.isFinite(Number(overrideRechatConsecutiveOutboundLimit)) && Number(overrideRechatConsecutiveOutboundLimit) > 0
      ? Math.round(Number(overrideRechatConsecutiveOutboundLimit))
      : this.rechatConsecutiveOutboundLimit;
    const effectiveRechatActiveMinutesStart = Number.isFinite(Number(overrideRechatActiveMinutesStart))
      ? Number(overrideRechatActiveMinutesStart)
      : this.rechatActiveMinutesStart;
    const effectiveRechatActiveMinutesEnd = Number.isFinite(Number(overrideRechatActiveMinutesEnd))
      ? Number(overrideRechatActiveMinutesEnd)
      : this.rechatActiveMinutesEnd;
    const followupBossAccountId = Number.isFinite(Number(bossAccountId)) && Number(bossAccountId) > 0
      ? Number(bossAccountId)
      : null;
    if (runId != null) this.runBossAccountById.set(Number(runId), followupBossAccountId);
    const pageHandoff = { bound: false, originUrl: null, parked: false };
    let runResult = null;
    let runError = null;
    try {
      runResult = await this.#runImpl({
        runId,
        jobKey,
        mode,
        effectiveMaxThreads,
        effectiveInteractionTypes,
        effectiveRechatMaxScanDays,
        effectiveRechatConsecutiveOutboundLimit,
        effectiveRechatActiveMinutesStart,
        effectiveRechatActiveMinutesEnd,
        runner,
        inboxDrainContext,
        signal,
        heartbeat,
        onTargetBound,
        pageHandoff
      });
      return runResult;
    } catch (error) {
      runError = error;
      throw error;
    } finally {
      try {
        const terminalReason = runResult?.reason || runResult?.stats?.reason || runError?.message || '';
        if (pageHandoff.bound && !pageHandoff.parked && !isAuthBlockedReason(terminalReason)) {
          await this.#parkActiveChatAfterRun({
            runId,
            runner,
            mode,
            originUrl: pageHandoff.originUrl
          });
        }
      } finally {
        if (runId != null) {
          this.runBossAccountById.delete(Number(runId));
          this.syncedMessageIdsByRun.delete(Number(runId));
          this.resumeDownloadKeysByRun.delete(Number(runId));
          this.contactPersistKeysByRun.delete(Number(runId));
        }
      }
    }
  }

  async #runImpl({ runId, jobKey, mode, effectiveMaxThreads, effectiveInteractionTypes, effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit, effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd, runner, inboxDrainContext, signal, heartbeat, onTargetBound, pageHandoff }) {
    const safeHeartbeat = () => {
      if (typeof heartbeat !== 'function') return;
      try { heartbeat(); } catch (_) { /* non-fatal */ }
    };
    const stats = {
      processed: 0,
      replied: 0,
      resumeRequested: 0,
      consentAccepted: 0,
      attachmentFound: 0,
      resumeDownloaded: 0,
      resumeRecovered: 0,
      contactRecovered: 0,
      messagesSynced: 0,
      rechatSent: 0,
      skipped: 0,
      skippedByResumeStage: 0,
      skippedByInboundFilter: 0,
      errors: 0
    };
    const parkPage = async () => {
      if (!pageHandoff.bound || pageHandoff.parked) return;
      await this.#parkActiveChatAfterRun({
        runId,
        runner,
        mode,
        originUrl: pageHandoff.originUrl
      });
      pageHandoff.parked = true;
    };

    // Pre-check: active hours only gate rechat-only runs. Followup / download
    // should still process unread threads regardless of hour, and the inner
    // #runRechatPhase applies the hour gate itself for the re-chat phase.
    if (mode === 'rechat' && !isWithinActiveMinutes(effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd)) {
      await this.agentService.completeRun({
        runId,
        payload: { ...stats, reason: 'outside_active_hours' }
      });
      return { ok: true, stats, reason: 'outside_active_hours' };
    }

    // inbox_drain 模式不绑定单一 job context —— jobContext 在 for 循环里按
    // 每条 thread 的 encryptJobId 从 inboxDrainContext.jobContextByJobKey 中现取。
    // 顶层 jobContext / jobKey 仅用作 fallback 和 agent_runs 行的 owner 元数据。
    const jobContext = mode === 'inbox_drain'
      ? null
      : await this.agentService.getJobAutomationContext(jobKey, this.runBossAccountById.get(Number(runId)) ?? null);

    await this.#recordEvent(runId, {
      eventId: `followup-loop-start:${runId}`,
      eventType: 'followup_loop_started',
      stage: 'followup_loop',
      message: 'deterministic followup loop started',
      payload: {
        mode,
        jobKey,
        maxThreads: effectiveMaxThreads,
        ...(mode === 'inbox_drain' ? {
          inboxDrainJobCacheSize: inboxDrainContext?.jobsByEncryptId?.size || 0,
          inboxDrainContextCacheSize: inboxDrainContext?.jobContextByJobKey?.size || 0
        } : {})
      }
    });

    // Phase 1: Bind browser target (prefer chat page)
    // inbox_drain 跨多个 job,不能 pin 到单一 jobId —— 否则 CDP session 元数据被限
    // 死到 owner job,后续 thread 落到别的 job 时上下文不对齐
    try {
      const bindResult = await runner.bindTarget({
        runId,
        mode,
        jobKey,
        jobId: mode === 'inbox_drain' ? null : (jobContext?.bossEncryptJobId || null)
      });
      pageHandoff.bound = true;
      pageHandoff.originUrl = bindResult?.session?.tabUrl || null;
      if (typeof onTargetBound === 'function') await onTargetBound();
    } catch (error) {
      const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase: 'browser_bind_failed', error });
      if (authBlocked) return authBlocked;
      await this.#failRun(runId, `browser_bind_failed:${error.message}`, stats, { runner });
      return { ok: false, stats, reason: 'browser_bind_failed' };
    }

    await this.#recordEvent(runId, {
      eventId: `followup-loop-bound:${runId}`,
      eventType: 'phase_changed',
      stage: 'followup_loop',
      message: 'target bound for followup loop',
      payload: { phase: 'target_bound' }
    });

    // Phase 1b: 防 Chrome 后台节流。默认由 chrome-launcher 启动时注入的 focus emulation
    // 接管,bringToFront 在该模式下为 no-op(不抢用户前台焦点);设
    // BOSS_BROWSER_FOCUS_EMULATION=0 时此调用回退为 Page.bringToFront 老行为。
    try {
      await runner.bringToFront({ runId });
    } catch (error) {
      // Non-fatal
    }

    const startupOverlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      mode,
      phase: 'after_bind'
    });
    if (!startupOverlayGuard.ok) return startupOverlayGuard.result;

    // 入口只在确实跨页时进入沟通页；run 收尾若仍有活动聊天框，会直接回到 bind 时的
    // 推荐页（没有安全返回页才停靠到通用推荐页），避免候选人新消息被自动读掉，也避免
    // 先强刷沟通页、下一 workflow 再跳推荐页的双重导航。
    // Phase 2: Ensure chat initial URL. 默认 skipIfMatches:true 在已经在
    // /web/chat/index 时短路;hard reload 到 SPA 深层路由是 BOSS 风控指纹,
    // 没必要每轮都付。残留 thread state 由后面的 selectChatJobFilter
    // 失败重试路径(同文件 #~253)兜底强刷。
    try {
      await runner.navigateTo({
        runId,
        url: 'https://www.zhipin.com/web/chat/index'
      });
    } catch (error) {
      const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase: 'chat_page_navigation_failed', error });
      if (authBlocked) return authBlocked;
      await this.#failRun(runId, `chat_page_navigation_failed:${error.message}`, stats, { runner });
      return { ok: false, stats, reason: 'chat_page_unavailable' };
    }

    const postNavigationOverlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      mode,
      phase: 'after_chat_navigation'
    });
    if (!postNavigationOverlayGuard.ok) return postNavigationOverlayGuard.result;

    // Phase 3: Select job filter (with page refresh retry)
    // inbox_drain **跳过** per-job filter —— 沟通页直接走全局未读列表,每条 thread
    // 在 for 循环里按 dataSources 暴露的 encryptJobId 路由到对应 jobContext。
    // 这样 source loop probe (.menu-chat-badge) 跟 drain 看到的池子严格对齐 ——
    // drain 把 HR 全部 active job 的未读一次性清完,不会出现"drain 不动 badge → 反复
    // preempt"的死循环。前提:dispatcher 已经 pre-cache 了 inboxDrainContext。
    if (mode !== 'inbox_drain') {
      try {
        const jobNameShort = extractJobNameShort(jobContext.jobName);
        let jobFilterOk = false;
        let lastFilterError;

        try {
          await runner.selectChatJobFilter({
            runId,
            jobName: jobNameShort,
            jobId: jobContext.bossEncryptJobId || null
          });
          jobFilterOk = true;
        } catch (err) {
          lastFilterError = err;
        }

        if (!jobFilterOk) {
          const firstReason = cleanFilterErrorMessage(lastFilterError);
          const firstDetails = parseFilterErrorDetails(lastFilterError);
          await this.#recordEvent(runId, {
            eventId: `followup-loop-job-filter-retry:${runId}`,
            eventType: 'followup_loop_warning',
            stage: 'followup_loop',
            message: `job filter failed (${firstReason}), refreshing page and retrying`,
            payload: { firstError: firstReason, firstDetails }
          });

          await runner.navigateTo({
            runId,
            url: 'https://www.zhipin.com/web/chat/index',
            force: true
          });
          await this.sleep(3_000);

          const retryNavigationOverlayGuard = await this.#guardBlockingOverlays({
            runId,
            runner,
            stats,
            mode,
            phase: 'after_chat_navigation_retry'
          });
          if (!retryNavigationOverlayGuard.ok) return retryNavigationOverlayGuard.result;

          await runner.selectChatJobFilter({
            runId,
            jobName: jobNameShort,
            jobId: jobContext.bossEncryptJobId || null
          });
        }

        await this.#recordEvent(runId, {
          eventId: `followup-loop-job-filtered:${runId}`,
          eventType: 'followup_loop_job_filtered',
          stage: 'followup_loop',
          message: `job filter set to ${jobNameShort}`,
          payload: { jobName: jobNameShort }
        });
      } catch (error) {
        const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase: 'job_filter_failed', error });
        if (authBlocked) return authBlocked;
        const reason = cleanFilterErrorMessage(error);
        const details = parseFilterErrorDetails(error);
        // 截图由 #failRun 内部统一捕获，避免和原显式调用重复落盘。
        await this.#failRun(
          runId,
          `job_filter_failed:${reason}`,
          stats,
          { runner, extraPayload: { filterDetails: details } }
        );
        return { ok: false, stats, reason: 'job_filter_failed' };
      }
    }

    if (mode === 'rechat') {
      const rechatResult = await this.#runRechatPhase({
        runId, jobKey, jobContext, mode,
        effectiveMaxThreads, effectiveInteractionTypes,
        effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit,
        effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd,
        runner, signal, stats,
        processedUids: new Set(),
        heartbeat
      });
      if (rechatResult?.ok === false) return rechatResult;

      const summary = { ...stats };
      await parkPage();
      await this.#recordEvent(runId, {
        eventId: `followup-loop-done:${runId}`,
        eventType: 'followup_loop_completed',
        stage: 'followup_loop',
        message: 'deterministic followup loop finished',
        payload: summary
      });
      await this.agentService.completeRun({ runId, payload: summary });
      return { ok: true, stats };
    }

    // Phase 4: Select unread filter
    // drain 模式必须点 —— BOSS "全部" tab 的 dataSources 只装"按时间最新的 100 条 thread",
    // 未读会话可能散落在更早的位置(实拍 run 401: badge=406 未读,但 "全部" tab dataSources
    // 里 newMsgCount>0 的只有 1 条)。点 "未读" tab 后 BOSS 同步替换 dataSources 为最多 100
    // 条全 unread(实测 click→<32ms 内 ready,不存在之前担心的异步重载 race)。
    // 之前担心的"点击触发空读"实际不存在,真正问题是 nav 后 newMsgCount 字段 hydrate 慢,
    // 这一点由 Phase 5a 的 6×800ms readiness 轮询处理。
    const unreadOverlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      mode,
      phase: 'before_unread_filter'
    });
    if (!unreadOverlayGuard.ok) return unreadOverlayGuard.result;

    let unreadFilterError = null;
    let unreadFilterRecovered = false;
    let firstUnreadFilterError = null;
    try {
      await runner.selectChatUnreadFilter({ runId });
    } catch (error) {
      unreadFilterError = error;
      firstUnreadFilterError = error;

      const retryableReadinessFailure = /boss_chat_(?:filter_area_not_found|unread_tab_not_found|unread_filter_unverified)/
        .test(String(error?.message || error || ''));
      if (mode === 'inbox_drain' && retryableReadinessFailure) {
        const authBlocked = await this.#stopIfAuthBlocked({
          runId,
          runner,
          stats,
          phase: 'unread_filter_first_attempt_failed',
          error
        });
        if (authBlocked) return authBlocked;

        await this.#recordEvent(runId, {
          eventId: `followup-loop-unread-filter-retry:${runId}`,
          eventType: 'followup_loop_warning',
          stage: 'followup_loop',
          message: `unread filter unavailable (${error.message}), refreshing page and retrying`,
          payload: { firstError: error.message }
        });

        try {
          await runner.navigateTo({
            runId,
            url: 'https://www.zhipin.com/web/chat/index',
            force: true
          });
          await this.sleep(3_000);

          const retryOverlayGuard = await this.#guardBlockingOverlays({
            runId,
            runner,
            stats,
            mode,
            phase: 'after_chat_navigation_unread_retry'
          });
          if (!retryOverlayGuard.ok) return retryOverlayGuard.result;

          await runner.selectChatUnreadFilter({ runId });
          unreadFilterError = null;
          unreadFilterRecovered = true;
        } catch (retryError) {
          unreadFilterError = retryError;
        }
      }
    }

    if (!unreadFilterError) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unread-filtered:${runId}`,
        eventType: 'followup_loop_unread_filtered',
        stage: 'followup_loop',
        message: 'unread filter activated',
        payload: unreadFilterRecovered
          ? { recovered: true, firstError: firstUnreadFilterError?.message || '' }
          : {}
      });

      if (mode === 'inbox_drain') {
        await this.#sleepHumanizedAction({ minMs: 650, maxMs: 1800 });
      }
    } else {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unread-filter-warn:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `unread filter failed: ${unreadFilterError.message}`,
        payload: {
          error: unreadFilterError.message,
          ...(firstUnreadFilterError && firstUnreadFilterError !== unreadFilterError
            ? { firstError: firstUnreadFilterError.message }
            : {})
        }
      });

      const authBlocked = await this.#stopIfAuthBlocked({
        runId,
        runner,
        stats,
        phase: 'unread_filter_failed',
        error: unreadFilterError
      });
      if (authBlocked) return authBlocked;
      if (mode === 'inbox_drain') {
        stats.errors += 1;
        const failReason = 'unread_filter_failed';
        await this.#failRun(runId, `${failReason}:${unreadFilterError.message}`, stats, {
          runner,
          extraPayload: { reason: failReason, error: unreadFilterError.message }
        });
        return { ok: false, stats, reason: failReason };
      }
    }

    // Phase 5: Build stable processing queue from Vue dataSources (full list, not just visible DOM)
    // This avoids desync caused by the virtual scroll list reordering after each interaction.
    const processedUids = new Set();
    let sawAnyThread = false;

    // Phase 5a: Snapshot the full thread list from Vue dataSources for stable traversal order.
    // The list is sorted by lastTs desc at the time of snapshot. We freeze this order so that
    // thread reordering during processing does not cause us to revisit the same candidate.
    //
    // drain 模式额外按 unreadCount > 0 过滤 —— Phase 4 点完未读 tab 后,dataSources 通常
    // 就只剩 unread。保留这个 filter 是防御性的:即使 BOSS 未来改成保留全 thread,我们也不
    // 会点开已读会话。followup 模式保留原行为,rechat 阶段仍需要老 thread。
    //
    // drain 模式额外 readiness 轮询:实拍 BOSS Vue 在 navigateTo /chat/index 后,
    // `encryptJobId` 字段 ~1s 即填充,但 `newMsgCount` 要 ~3s+ 才有值。Phase 4 点击 + 自身
    // delay 已经覆盖大部分时间,但极端情况下还是可能在 hydrate 完之前读取,导致 fullThreadQueue
    // 空 → Phase 5b DOM 兜底没 encryptJobId → 全部 skip(run 383 实证)。轮询 6 轮 × 800ms
    // 做兜底保险。
    let fullThreadQueue = [];
    const dsAttempts = mode === 'inbox_drain' ? 6 : 1;
    let lastDsTotal = 0;
    for (let attempt = 0; attempt < dsAttempts; attempt++) {
      if (attempt > 0) {
        await this.sleep(800);
      }
      try {
        const dsResult = await runner.inspectFullChatDataSources({ runId });
        if (dsResult?.ok && Array.isArray(dsResult.threads)) {
          lastDsTotal = dsResult.threads.length;
          fullThreadQueue = dsResult.threads.filter((t) => {
            if (!t.encryptUid) return false;
            if (mode === 'inbox_drain' && !(Number(t.unreadCount) > 0)) return false;
            return true;
          });
          // drain 模式沿用 BOSS 列表顺序截断 top N。unknown job 也会进入队列并被点开
          // 清红点,但不会 upsert candidate / 发送回复。
          if (mode === 'inbox_drain' && fullThreadQueue.length > effectiveMaxThreads) {
            fullThreadQueue = fullThreadQueue.slice(0, effectiveMaxThreads);
          }
          if (fullThreadQueue.length > 0) break;            // 有可处理的就出去
          if (mode !== 'inbox_drain' && lastDsTotal > 0) break;  // 非 drain 不需要轮询
          // drain + 0 unread + total=0:可能 page 还没 hydrate,继续轮询
          // drain + 0 unread + total>0:已读会话已加载但未读 newMsgCount 字段还没到位,继续等
        }
      } catch (_) {
        // Non-fatal: try next attempt or fall back to DOM-only visible list below
      }
    }

    // Phase 5b: If dataSources unavailable, fall back to visible list
    if (fullThreadQueue.length === 0) {
      try {
        const listResult = await runner.inspectVisibleChatList({
          runId,
          limit: effectiveMaxThreads
        });
        const threads = Array.isArray(listResult?.threads) ? listResult.threads : [];
        fullThreadQueue = threads.map((t) => ({
          index: t.index,
          encryptUid: t.encryptUid || '',
          name: t.name || '',
          dataId: t.dataId || '',
          unreadCount: Number(t.unreadCount || 0) || (t.hasUnread ? 1 : 0)
        }));
      } catch (error) {
        const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase: 'visible_list_failed', error });
        if (authBlocked) return authBlocked;
        await this.#failRun(runId, `visible_list_failed:${error.message}`, stats, { runner });
        return { ok: false, stats, reason: 'visible_list_unavailable' };
      }
    }

    if (fullThreadQueue.length === 0) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-empty:${runId}`,
        eventType: 'followup_loop_empty',
        stage: 'followup_loop',
        message: 'no unread threads visible',
        payload: { jobKey }
      });

      if (mode === 'followup') {
        const rechatResult = await this.#runRechatPhase({
          runId, jobKey, jobContext, mode,
          effectiveMaxThreads, effectiveInteractionTypes,
          effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit,
          effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd,
          runner, signal, stats,
          processedUids,
          heartbeat
        });
        if (rechatResult?.ok === false) return rechatResult;
      }

      if (mode === 'inbox_drain' && !signal?.aborted) {
        const recoveryResult = await this.#runResumeRecoveryPhase({ runId, runner, stats, signal });
        if (recoveryResult?.ok === false) return recoveryResult;
        const contactRecoveryResult = await this.#runContactRecoveryPhase({ runId, runner, stats, signal });
        if (contactRecoveryResult?.ok === false) return contactRecoveryResult;
      }

      await parkPage();
      await this.agentService.completeRun({
        runId,
        payload: { ...stats, reason: fullThreadQueue.length === 0 ? 'no_unread_threads' : 'followup_complete' }
      });
      return { ok: true, stats };
    }

    sawAnyThread = true;
    await this.#recordEvent(runId, {
      eventId: `followup-loop-threads:${runId}`,
      eventType: 'followup_loop_threads_found',
      stage: 'followup_loop',
      message: `found ${fullThreadQueue.length} threads in queue`,
      payload: {
        threadCount: fullThreadQueue.length,
        threads: fullThreadQueue.slice(0, 30).map((t) => ({ name: t.name, encryptUid: t.encryptUid, index: t.index }))
      }
    });

    // Phase 6: Process threads sequentially from the frozen queue
    let consecutiveClickedThreadFailures = 0;
    let pendingActiveThreadLeaveSweep = null;
    for (const queuedThread of fullThreadQueue) {
      if (signal?.aborted) break;
      if (stats.processed >= effectiveMaxThreads) break;

      safeHeartbeat();

      const threadUid = queuedThread.encryptUid || buildVisibleThreadKey(queuedThread);
      if (!threadUid || processedUids.has(threadUid)) continue;

      if (mode === 'inbox_drain') {
        const recorded = await this.#recordCandidateSightingSafe(runId, queuedThread, 'pending');
        if (!recorded) {
          stats.skipped += 1;
          processedUids.add(threadUid);
          continue;
        }
      }

      // Random delay between threads to avoid detection
      if (stats.processed > 0) {
        const delayMs = buildHumanizedInteractionDelay({
          min: this.threadDelayMin,
          max: this.threadDelayMax
        });
        await this.sleep(delayMs);
        // 注意：移除了"每 3-5 条 +8-23s 长 idle"。规律周期 stall 是行为指纹。
      }

      // 当前会话打开期间,新消息会被 BOSS 自动视为已读、不再产生红点。
      // 因此在真正切走前统一 flush 右侧会话,避免停留窗口里到达的消息/简历/联系方式被静默吞掉。
      if (pendingActiveThreadLeaveSweep && !signal?.aborted) {
        await this.#sweepActiveThreadBeforeLeaving({
          ...pendingActiveThreadLeaveSweep,
          settleMs: 0
        });
        pendingActiveThreadLeaveSweep = null;
      }

      // Scroll the virtual list to bring this thread into the rendered range before clicking.
      // After each interaction the list reorders, so we must re-locate the thread by UID.
      if (queuedThread.encryptUid && typeof runner.scrollChatListToUid === 'function') {
        try {
          await runner.scrollChatListToUid({ runId, encryptUid: queuedThread.encryptUid });
          if (this.#isHumanActionJitterEnabled()) {
            await this.#sleepHumanizedAction({ minMs: 450, maxMs: 1400 });
          } else if (this.#shouldUseScrollSettleDelay()) {
            await this.sleep(800);
          }
        } catch (_) {
          // scroll failed — the row may already be visible, continue to click attempt
        }
      }

      // Re-read the visible DOM list to find the row's current index (it may have moved)
      let thread;
      try {
        const listResult = await runner.inspectVisibleChatList({
          runId,
          limit: 50
        });
        const visibleThreads = Array.isArray(listResult?.threads) ? listResult.threads : [];
        thread = queuedThread.encryptUid
          ? visibleThreads.find((t) => t.encryptUid === queuedThread.encryptUid)
          : visibleThreads.find((t) => buildVisibleThreadKey(t) === threadUid);
      } catch (_) {
        // visible list read failed
      }

      if (!thread) {
        // Thread not in rendered DOM — it may have been removed from list after filter change
        stats.skipped += 1;
        processedUids.add(threadUid);
        continue;
      }

      const processThread = {
        ...queuedThread,
        ...thread,
        name: thread.name || queuedThread.name || '',
        encryptJobId: thread.encryptJobId || queuedThread.encryptJobId || '',
        lastMsgId: thread.lastMsgId ?? queuedThread.lastMsgId,
        lastTs: thread.lastTs ?? queuedThread.lastTs,
        unreadCount: thread.unreadCount ?? queuedThread.unreadCount,
        unreadMidArr: Array.isArray(thread.unreadMidArr) ? thread.unreadMidArr : queuedThread.unreadMidArr,
        relationLabelList: Array.isArray(thread.relationLabelList) ? thread.relationLabelList : queuedThread.relationLabelList
      };

      const threadOverlayGuard = await this.#guardBlockingOverlays({
        runId,
        runner,
        stats,
        mode,
        phase: 'before_thread_interaction'
      });
      if (!threadOverlayGuard.ok) return threadOverlayGuard.result;

      // inbox_drain 模式按 thread.encryptJobId 路由到正确 jobKey/jobContext。
      // 如果左侧 dataSources 的岗位缺失/本地 cache 查不到,先点开右侧聊天框读取
      // 「沟通职位」真实 encryptJobId 兜底；仍查不到才进入 unknown 保护逻辑。
      let effectiveJobKey = jobKey;
      let effectiveJobContext = jobContext;
      let preopenedThreadState = null;
      // 寻源定制:drain 跨 job,interactionTypes 必须按 thread 落到的 job 走自己的
      // 配置;没匹配上(unknown encryptJobId / job 没配)就回到顶层 effective 默认。
      let perThreadInteractionTypes = effectiveInteractionTypes;
      if (mode === 'inbox_drain') {
        let route = this.#resolveInboxDrainRoute(processThread, inboxDrainContext);
        let matchedJob = route.matchedJob;
        let matchedCtx = route.matchedCtx;
        let routeStatus = 'job_matched';

        if (!matchedJob || !matchedCtx) {
          const fallback = await this.#resolveInboxDrainUnknownJobViaRightPane({
            runId,
            thread: processThread,
            runner,
            inboxDrainContext,
            stats
          });
          if (fallback?.matchedJob && fallback?.matchedCtx) {
            route = fallback;
            matchedJob = fallback.matchedJob;
            matchedCtx = fallback.matchedCtx;
            routeStatus = 'job_matched_from_right_pane';
            preopenedThreadState = fallback.threadState || null;
            processThread.dataSourceEncryptJobId = processThread.encryptJobId || '';
            processThread.encryptJobId = fallback.threadEncJobId || processThread.encryptJobId || '';
            processThread.rightPaneEncryptJobId = fallback.threadEncJobId || '';
            processThread.rightPaneJobName = fallback.threadState?.communicatedJobName || fallback.threadState?.job?.name || '';
          } else {
            stats.skipped += 1;
            processedUids.add(threadUid);
            stats.processed += 1;
            if (fallback?.clicked) {
              await this.#persistContactForUnknownJobThread({
                runId,
                encryptUid: processThread.encryptUid || '',
                candidateName: processThread.name || '',
                runner
              });
            }
            await this.#recordInboxDrainUnknownJob(runId, {
              ...processThread,
              dataSourceEncryptJobId: processThread.encryptJobId || '',
              encryptJobId: fallback?.threadEncJobId || processThread.encryptJobId || '',
              rightPaneEncryptJobId: fallback?.threadEncJobId || '',
              rightPaneJobName: fallback?.threadState?.communicatedJobName || fallback?.threadState?.job?.name || ''
            }, {
              preQueue: false,
              clickedToClearRedDot: Boolean(fallback?.clicked),
              clickError: fallback?.error || ''
            });
            continue;
          }
        }

        effectiveJobKey = matchedJob.job_key;
        effectiveJobContext = matchedCtx;
        const jobSourcing = inboxDrainContext?.sourcingByJobKey?.get(matchedJob.job_key);
        const jobInteraction = jobSourcing && Array.isArray(jobSourcing.interactionTypes)
          ? jobSourcing.interactionTypes.filter((t) => typeof t === 'string')
          : null;
        if (jobInteraction && jobInteraction.length > 0) {
          perThreadInteractionTypes = jobInteraction;
        }
        await this.#recordCandidateSightingSafe(runId, processThread, routeStatus);
      }


      const threadUiState = { needsUnreadFilterRestore: false };
      let threadResult;
      let unreadFilterRestored = true;
      try {
        threadResult = await this.#processOneThread({
          runId,
          jobKey: effectiveJobKey,
          jobContext: effectiveJobContext,
          thread: processThread,
          mode,
          interactionTypes: perThreadInteractionTypes,
          stats,
          runner,
          preopenedThreadState,
          uiState: threadUiState
        });
      } finally {
        if (mode === 'inbox_drain' && threadUiState.needsUnreadFilterRestore) {
          unreadFilterRestored = await this.#restoreInboxDrainUnreadFilter({ runId, runner, threadUid });
        }
      }

      if (!unreadFilterRestored) {
        stats.errors += 1;
        const restoreReason = 'unread_filter_restore_failed';
        await this.#failRun(runId, restoreReason, stats, {
          runner,
          extraPayload: { reason: restoreReason, threadUid }
        });
        return { ok: false, stats, reason: restoreReason };
      }

      if (isAuthBlockedReason(threadResult?.reason)) {
        return threadResult;
      }

      // A mid-thread overlay guard already failed the run: exit the queue
      // instead of treating it as a single-thread failure and clicking on.
      if (threadResult?.runStopped) {
        return threadResult;
      }

      pendingActiveThreadLeaveSweep = threadResult?.leaveSweep || null;

      processedUids.add(threadUid);
      stats.processed += 1;

      await this.#recordEvent(runId, {
        eventId: `followup-loop-checkpoint:${runId}:${stats.processed}`,
        eventType: 'followup_checkpoint',
        stage: 'followup_loop',
        message: `checkpoint after thread ${stats.processed}`,
        payload: { ...stats, lastThread: thread.name }
      });

      if (CLICKED_THREAD_FAILURE_REASONS.has(threadResult?.reason)) {
        consecutiveClickedThreadFailures += 1;
        if (consecutiveClickedThreadFailures >= MESSAGE_READ_FAILURE_BREAKER) {
          const breakerReason = threadResult.reason === 'message_read_failed'
            ? 'message_read_failed_breaker'
            : `${threadResult.reason}_breaker`;
          const authBlocked = await this.#stopIfAuthBlocked({
            runId,
            runner,
            stats,
            phase: breakerReason,
            error: new Error(threadResult.reason)
          });
          if (authBlocked) return authBlocked;
          await this.#failRun(runId, breakerReason, stats, {
            runner,
            extraPayload: {
              reason: breakerReason,
              lastReason: threadResult.reason,
              threshold: MESSAGE_READ_FAILURE_BREAKER
            }
          });
          return { ok: false, stats, reason: breakerReason };
        }
      } else {
        consecutiveClickedThreadFailures = 0;
      }
    }

    if (pendingActiveThreadLeaveSweep && !signal?.aborted) {
      await this.#sweepActiveThreadBeforeLeaving({
        ...pendingActiveThreadLeaveSweep,
        settleMs: this.activeThreadLeaveSweepSettleMs
      });
      pendingActiveThreadLeaveSweep = null;
    }

    // Handle manual stop
    if (signal?.aborted) {
      const stoppedSummary = { ...stats, reason: 'manually_stopped' };

      await parkPage();
      await this.#recordEvent(runId, {
        eventId: `followup-loop-stopped:${runId}`,
        eventType: 'followup_loop_stopped',
        stage: 'followup_loop',
        message: '跟进任务已手动停止',
        payload: stoppedSummary
      });

      const stopFn = this.agentService.stopRun || this.agentService.failRun;
      await stopFn.call(this.agentService, {
        runId,
        message: 'manually_stopped',
        payload: stoppedSummary
      });

      return { ok: false, stats: stoppedSummary, reason: 'manually_stopped' };
    }

    // Phase 7b: unread 队列处理完后补偿「已收到但未下载」的简历 / 「已交换未落库」的电话微信。
    if (mode === 'inbox_drain' && !signal?.aborted) {
      const recoveryResult = await this.#runResumeRecoveryPhase({ runId, runner, stats, signal });
      if (recoveryResult?.ok === false) return recoveryResult;
      const contactRecoveryResult = await this.#runContactRecoveryPhase({ runId, runner, stats, signal });
      if (contactRecoveryResult?.ok === false) return contactRecoveryResult;
    }

    // Phase 7: Re-chat phase (after processing unread threads)
    if (mode === 'followup' && !signal?.aborted) {
      const rechatResult = await this.#runRechatPhase({
        runId, jobKey, jobContext, mode,
        effectiveMaxThreads, effectiveInteractionTypes,
        effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit,
        effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd,
        runner, signal, stats,
        processedUids,
        heartbeat
      });
      if (rechatResult?.ok === false) return rechatResult;
    }

    // Phase 8: Complete
    const summary = { ...stats };

    await parkPage();
    await this.#recordEvent(runId, {
      eventId: `followup-loop-done:${runId}`,
      eventType: 'followup_loop_completed',
      stage: 'followup_loop',
      message: 'deterministic followup loop finished',
      payload: summary
    });

    await this.agentService.completeRun({ runId, payload: summary });

    return { ok: true, stats: summary };
  }

  #isHumanActionJitterEnabled() {
    // 独立显式开关,不再耦合 threadDelay 阈值:调小 LOOP_DELAY_MAX 提速时不会再一次性
    // 静默关闭点行前后/滚动/阅读的全部人性化停顿(那会让 drain 退化成无停顿高频连点)。
    return this.humanizeJitterEnabled;
  }

  #shouldUseScrollSettleDelay() {
    return Math.max(Number(this.threadDelayMin) || 0, Number(this.threadDelayMax) || 0) > 0;
  }

  // 复聊日上限的个体确定性抖动:实际上限 = base*(1 - unit*ratio),unit 按 (deviceEntropy,
  // 当天日期) 派生 —— 同设备同一天恒定、跨设备/跨天不同。ratio=0 时回退 base(零侵入)。
  #resolveRechatMaxPerDay() {
    const base = Math.max(1, Math.floor(Number(this.rechatMaxPerDay) || 0));
    const ratio = this.rechatMaxPerDayJitterRatio;
    if (!ratio || ratio <= 0) return base;
    const day = new Date().toISOString().slice(0, 10);
    const unit = deterministicUnitFloat(`rechat-cap:${this.deviceEntropy || ''}:${day}`);
    return Math.max(1, Math.round(base * (1 - unit * ratio)));
  }

  #boundedRandom(min, max) {
    const lo = Math.min(Number(min) || 0, Number(max) || 0);
    const hi = Math.max(Number(min) || 0, Number(max) || 0);
    const raw = Number(this.random());
    const ratio = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : Math.random();
    return lo + Math.floor(ratio * (hi - lo + 1));
  }

  async #sleepHumanizedAction({ minMs, maxMs }) {
    if (!this.#isHumanActionJitterEnabled()) return;
    const delayMs = this.#boundedRandom(minMs, maxMs);
    if (delayMs > 0) await this.sleep(delayMs);
  }

  async #sleepForThreadReading({ messages, mode }) {
    if (!this.#isHumanActionJitterEnabled()) return;
    const recentText = (Array.isArray(messages) ? messages.slice(-4) : [])
      .map((message) => String(message?.text || message?.content || ''))
      .join(' ');
    const textLen = Math.min(260, recentText.length);
    const baseMin = mode === 'inbox_drain' ? 650 : 450;
    const baseMax = mode === 'inbox_drain' ? 1800 : 1400;
    const extra = textLen * (mode === 'inbox_drain' ? 10 : 7);
    const minMs = Math.min(3_500, baseMin + Math.floor(extra * 0.35));
    const maxMs = Math.min(5_000, baseMax + extra);
    await this.#sleepHumanizedAction({ minMs, maxMs });
  }

  async #processOneThread({ runId, jobKey, jobContext, thread, mode, interactionTypes, stats, runner, rechat = false, preopenedThreadState = null, uiState = null }) {
    const threadId = thread.dataId || `idx-${thread.index}`;
    const expectedUid = thread.encryptUid || '';
    const preopenedUid = preopenedThreadState?.encryptUid || preopenedThreadState?.activeUid || '';
    const usePreopenedThread = Boolean(preopenedThreadState?.threadOpen) && (!expectedUid || preopenedUid === expectedUid);

    // Step 1: Click the row in the left-side chat list unless an earlier right-pane
    // fallback already opened and verified the same thread.
    if (!usePreopenedThread) {
      try {
        await this.#sleepHumanizedAction({ minMs: 250, maxMs: 900 });
        await runner.clickChatRow({
          runId,
          index: thread.index,
          dataId: thread.dataId
        });
        const authBlocked = await this.#stopIfAuthBlocked({
          runId,
          runner,
          stats,
          phase: 'after_row_click'
        });
        if (authBlocked) return authBlocked;
        await this.#sleepHumanizedAction({ minMs: 500, maxMs: 1600 });
      } catch (error) {
        const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase: 'row_click_failed', error });
        if (authBlocked) return authBlocked;
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `followup-loop-click-error:${runId}:${threadId}`,
          eventType: 'followup_loop_error',
          stage: 'followup_loop',
          message: `row click failed: ${error.message}`,
          payload: { error: error.message, threadId, candidateName: thread.name }
        });
        if (mode === 'inbox_drain') {
          await this.#recordCandidateSightingSafe(runId, thread, 'thread_open_failed');
        }
        return;
      }
    }

    // Step 2: Read the encryptUid from the active thread state (right panel).
    // BOSS sometimes clears the unread row before the right pane's active class / Vue state hydrates;
    // retry before declaring the red-dot thread unprocessable.
    let threadState = usePreopenedThread ? preopenedThreadState : null;
    let threadStateError = '';
    const maxRetries = expectedUid ? 3 : 2;
    for (let attempt = 0; !usePreopenedThread && attempt < maxRetries; attempt++) {
      try {
        threadState = await runner.inspectChatThreadState({ runId });
      } catch (error) {
        threadState = null;
        threadStateError = error?.message || String(error);
      }

      if (threadState?.threadOpen) {
        const currentUid = threadState.encryptUid || threadState.activeUid || '';
        if (!expectedUid || currentUid === expectedUid) {
          threadStateError = '';
          break;
        }
        threadStateError = `uid_mismatch:${currentUid || 'empty'}`;
      } else {
        threadStateError = threadState ? 'thread_not_open' : (threadStateError || 'thread_state_missing');
      }

      if (attempt < maxRetries - 1) {
        await this.sleep(1500);
      }
    }

    const currentThreadUid = threadState?.encryptUid || threadState?.activeUid || '';
    const uidMismatch = Boolean(threadState?.threadOpen) && expectedUid && currentThreadUid !== expectedUid;
    const shouldRecoverThreadOpen = mode === 'inbox_drain'
      && expectedUid
      && !usePreopenedThread
      && (!threadState?.threadOpen || uidMismatch);
    if (shouldRecoverThreadOpen) {
      const recovered = await this.#recoverInboxDrainThreadOpen({
        runId,
        thread,
        runner,
        stats,
        mode,
        lastReason: uidMismatch ? `uid_mismatch:${currentThreadUid || 'empty'}` : (threadStateError || 'thread_not_open'),
        uiState
      });
      if (recovered?.runStopped) {
        // The run is already failed by the overlay guard. Skip the unread
        // filter restore too: it would click the same blocked page, and the
        // next run rebuilds filter state from scratch anyway.
        if (uiState) uiState.needsUnreadFilterRestore = false;
        return { ...recovered.runStopped, runStopped: true };
      }
      if (recovered?.threadState?.threadOpen) {
        threadState = recovered.threadState;
        threadStateError = '';
      } else if (recovered?.reason) {
        threadStateError = recovered.reason;
      }
    }

    if (!threadState?.threadOpen) {
      const authBlocked = await this.#stopIfAuthBlocked({
        runId,
        runner,
        stats,
        phase: 'thread_state_unavailable',
        error: threadStateError ? new Error(threadStateError) : null
      });
      if (authBlocked) return authBlocked;
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-thread-state-unavailable:${runId}:${threadId}`,
        eventType: 'followup_thread_state_unavailable',
        stage: 'followup_loop',
        message: `thread state unavailable after clicking ${thread.name || threadId}: ${threadStateError || 'unknown'}`,
        payload: {
          threadId,
          expectedUid,
          candidateName: thread.name,
          reason: threadStateError || 'unknown',
          activeUid: threadState?.activeUid || '',
          encryptUid: threadState?.encryptUid || '',
          threadOpen: Boolean(threadState?.threadOpen)
        }
      });
      if (mode === 'inbox_drain') {
        await this.#recordCandidateSightingSafe(runId, thread, 'thread_open_failed');
      }
      return { ok: false, reason: 'thread_state_unavailable' };
    }

    const encryptUid = threadState.encryptUid || threadState.activeUid || threadId;
    const sourceChannelId = resolveThreadSourceChannelId(threadState);

    // Verify the right panel matches the expected candidate
    if (expectedUid && encryptUid !== expectedUid) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-uid-mismatch:${runId}:${threadId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `thread switch mismatch: expected ${expectedUid} but got ${encryptUid}, skipping to avoid data cross-contamination`,
        payload: { expectedUid, actualUid: encryptUid, candidateName: thread.name }
      });
      if (mode === 'inbox_drain') {
        await this.#recordCandidateSightingSafe(runId, { ...thread, encryptUid }, 'identity_mismatch');
      }
      return { ok: false, reason: 'uid_mismatch' };
    }

    // Step 2b: Upsert candidate record
    let candidateId = null;
    try {
      const upsertResult = await this.agentService.upsertCandidate({
        runId,
        eventId: `followup-loop-candidate:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        jobKey,
        bossEncryptGeekId: encryptUid,
        name: thread.name || threadState.activeName || null,
        status: 'greeted',
        metadata: { source: 'deterministic_followup_loop' }
      });
      candidateId = upsertResult?.candidateId || null;
      if (mode === 'inbox_drain' && candidateId) {
        await this.#recordCandidateSightingSafe(
          runId,
          { ...thread, encryptUid, jobCandidateId: candidateId },
          'candidate_created',
          { jobCandidateId: candidateId }
        );
      }
    } catch (error) {
      if (error?.message === 'job_not_found' && this.runBossAccountById.get(Number(runId)) != null) {
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `followup-loop-candidate-job-mismatch:${runId}:${encryptUid}`,
          eventType: 'followup_loop_warning',
          stage: 'followup_loop',
          message: `candidate job/account mismatch for ${thread.name || encryptUid}, skipped to avoid data cross-contamination`,
          payload: { encryptUid, candidateName: thread.name, jobKey, error: error.message }
        });
        return;
      }
      // Non-fatal: try lookup as fallback, but keep it scoped to this run/account.
      candidateId = await this.#resolveCandidateId({ runId, jobKey, encryptUid });
    }

    // Step 2c: Check and accept resume consent if pending
    const consentResult = await this.#handleResumeConsentIfNeeded({ runId, encryptUid, candidateName: thread.name, stats, runner });

    // Step 2c-bis: 候选人主动发起的电话/微信交换请求 —— 与简历 consent 对称处理。
    // 不点这里的话,LLM 会把卡片文字"想要和您交换微信"当成聊天上下文,生成"同意"
    // 作为聊天文本发出去(用户实际反馈过这个 bug)。点完后,后续 step 2d 的
    // inspectContactExchangeState 会探到 collected=true,#persistExchangedContacts 落库。
    const contactConsentResult = await this.#handleContactRequestConsentIfNeeded({ runId, encryptUid, candidateName: thread.name, stats, runner, interactionTypes });

    let resumePanel = null;
    try {
      const panelResult = await runner.getResumePanel({ runId, uid: encryptUid });
      resumePanel = panelResult?.resume || panelResult || null;
    } catch (error) {
      resumePanel = null;
    }

    const buildLeaveSweep = () => ({
      runId,
      jobKey,
      jobContext,
      encryptUid,
      sourceChannelId,
      resumePanel,
      candidateName: thread.name,
      candidateId,
      interactionTypes,
      stats,
      runner
    });

    // Step 2d: Probe phone / wechat exchange state.
    // 只信当前 job_candidate 维度的 DB 采集动作:同一 Geek 跨多个岗位时,某岗位拿到电话
    // 不代表另一个岗位的 BOSS 沟通线程也已交换联系方式。DB 没有本岗位采集动作时,才使用
    // 当前页面上的「查看电话」/联系方式卡片作为本轮新采集来源。
    const contactProbe = await this.#inspectContactInfo({ runId, encryptUid, candidateId, jobKey, runner });
    let contactInfo = contactProbe.contactInfo;
    let persistableContactInfo = contactProbe.persistableContactInfo;
    if (contactConsentResult?.accepted && contactConsentResult?.contactType === 'phone' && !contactInfo.phone) {
      contactInfo.phone = true;
      contactInfo.phoneSource = contactConsentResult.source || 'contact_consent';
      persistableContactInfo.phone = true;
      persistableContactInfo.phoneSource = contactConsentResult.source || 'contact_consent';
    }
    if (contactConsentResult?.accepted && contactConsentResult?.contactType === 'wechat' && !contactInfo.wechat) {
      contactInfo.wechat = true;
      contactInfo.wechatSource = contactConsentResult.source || 'contact_consent';
      persistableContactInfo.wechat = true;
      persistableContactInfo.wechatSource = contactConsentResult.source || 'contact_consent';
    }
    // 本轮是否随引导图片发出了固定话术 —— 若发出,后面 Step10 会跳过模型对话回复,
    // 让该轮只发「引导图片 + 固定话术」,不再让 AI 单独回一句(按用户配置)。
    let captionSentThisTurn = false;
    try {
      const persistResult = await this.#persistExchangedContacts({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel,
        candidateId,
        candidateName: thread.name,
        collectedInfo: persistableContactInfo,
        runner,
        stage: 'followup_loop'
      });
      if (persistResult?.phoneValue) contactInfo.phoneValue = persistResult.phoneValue;
      if (persistResult?.wechatValue) contactInfo.wechatValue = persistResult.wechatValue;
      captionSentThisTurn = Boolean(persistResult?.captionSent);
      if (mode === 'inbox_drain' && candidateId && (persistResult?.phoneValue || persistResult?.wechatValue)) {
        await this.#recordCandidateSightingSafe(
          runId,
          { ...thread, encryptUid, jobCandidateId: candidateId },
          'contact_synced',
          { jobCandidateId: candidateId }
        );
      }
    } catch (_) { /* non-fatal: contact persistence is best-effort */ }

    // Step 2e: Inspect attachment state (UI 上候选人是否已主动给简历)
    let attachmentState;
    try {
      attachmentState = await runner.inspectAttachmentState({ runId });
    } catch (error) {
      attachmentState = { present: false, buttonEnabled: false, fileName: '' };
    }
    if (!attachmentState?.present && consentResult?.attachmentAppeared) {
      attachmentState = { present: true, buttonEnabled: true, fileName: attachmentState?.fileName || '' };
    }

    // Step 3: Read messages from right panel + sync to DB
    let messages;
    try {
      const msgResult = await runner.readOpenThreadMessages({ runId, limit: 50 });
      messages = Array.isArray(msgResult?.messages) ? msgResult.messages : [];
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-message-read-failed:${runId}:${encryptUid}`,
        eventType: 'followup_message_read_failed',
        stage: 'followup_loop',
        message: `message read failed after clicking ${thread.name || encryptUid}: ${error.message}`,
        payload: {
          threadId,
          encryptUid,
          candidateName: thread.name,
          jobKey,
          mode,
          error: error.message
        }
      });
      return { ok: false, reason: 'message_read_failed' };
    }

    await this.#sleepForThreadReading({ messages, mode });

    // 历史代码:messages.length === 0 时直接 skipped。新流程仍要走匹配度 + 可能仍然
    // 要点 BOSS 操作(比如 thread 是被自动 popup 拉起的、消息列表暂时没渲染),所以这里
    // 不再早返回 —— 让 missing 计算和后续 gate 自己决定。
    if (messages.length > 0) {
      const synced = await this.#syncAllThreadMessages({
        runId,
        jobKey,
        encryptUid,
        candidateId,
        candidateName: thread.name,
        messages
      });
      stats.messagesSynced += synced;
      if (mode === 'inbox_drain' && candidateId && synced > 0) {
        await this.#recordCandidateSightingSafe(
          runId,
          { ...thread, encryptUid, jobCandidateId: candidateId },
          'message_synced',
          { jobCandidateId: candidateId }
        );
      }
    }

    // BOSS 的「优选额外曝光」联系方式卡片有时比右侧会话状态晚一点渲染。
    // 首次探测没拿到时,等消息读取/同步后再探一次,避免后续 B 层不合适短路前漏存手机号。
    const needsLateContactProbe = (!contactInfo.phone && !contactInfo.wechat)
      || (contactInfo.phone && !contactInfo.phoneValue)
      || (contactInfo.wechat && !contactInfo.wechatValue);
    if (needsLateContactProbe) {
      const lateContactProbe = await this.#inspectContactInfo({ runId, encryptUid, candidateId, jobKey, runner });
      const latePersistableContactInfo = lateContactProbe.persistableContactInfo;
      if (latePersistableContactInfo?.phone || latePersistableContactInfo?.wechat) {
        contactInfo = lateContactProbe.contactInfo;
        persistableContactInfo = latePersistableContactInfo;
        try {
          const persistResult = await this.#persistExchangedContacts({
            runId,
            jobKey,
            jobContext,
            encryptUid,
            sourceChannelId,
            resumePanel,
            candidateId,
            candidateName: thread.name,
            collectedInfo: persistableContactInfo,
            runner,
            stage: 'followup_loop'
          });
          if (persistResult?.phoneValue) contactInfo.phoneValue = persistResult.phoneValue;
          if (persistResult?.wechatValue) contactInfo.wechatValue = persistResult.wechatValue;
          captionSentThisTurn = captionSentThisTurn || Boolean(persistResult?.captionSent);
          if (mode === 'inbox_drain' && candidateId && (persistResult?.phoneValue || persistResult?.wechatValue)) {
            await this.#recordCandidateSightingSafe(
              runId,
              { ...thread, encryptUid, jobCandidateId: candidateId },
              'contact_synced',
              { jobCandidateId: candidateId }
            );
          }
        } catch (_) { /* non-fatal: late contact persistence is best-effort */ }
      }
    }

    // Step 4: Build resumeProfile + persist (匹配度判断之前要落档,失败也不阻塞)
    const resumeProfile = buildResumePanelProfile({ resumePanel, fallbackName: thread.name });
    if (hasResumePanelContent(resumePanel) || resumeProfile) {
      candidateId = await this.#persistFollowupCandidateProfile({
        runId,
        jobKey,
        encryptUid,
        candidateName: thread.name,
        candidateId,
        status: 'greeted',
        resumePanel,
        resumeProfile
      }) || candidateId;
    }

    // Step 5a: B 层(recommend_filters)匹配度 gate —— 与 C/D 行为对齐:命中即点不合适。
    // 候选人主动回未读消息的路径:活跃度(activity)是随时间衰减的易变信号,不作为淘汰
    // 理由(否则第一次来时“刚刚活跃”通过、隔天回消息掉到“今日活跃”会被反悔式点不合适)。
    // 活跃度筛选在寻源打招呼阶段已执行;性别/年龄/学历/城市/薪资等稳定硬信号仍生效。
    const filterGate = evaluateRecommendFilters(
      jobContext.recommendFilters,
      hasResumePanelContent(resumePanel) ? resumePanel : null,
      { treatActivityAsDefinitive: false }
    );

    // Step 5a-guard: engagement 短路(纵深防御)—— 已建立实质会话的候选人不回放 B 层初筛。
    // recommend_filters 是“该不该打招呼”的寻源初筛条件;一旦对方已进来来回聊(我方已回复过 /
    // 已交换手机或微信 / 已收到简历),就不该再拿初筛条件反悔式点“不合适”。P0 已摘掉活跃度这
    // 一衰减信号,这里进一步兜底其余信号的边界误判。首次进线尚未回复的候选人 B 层稳定信号仍
    // 生效,C/D 层简历硬伤也仍生效。
    const hasRepliedOutbound = Array.isArray(messages) && messages.some((m) => m && m.from === 'me');
    const hasEngagementSignal = Boolean(
      contactInfo?.phone || contactInfo?.wechat || attachmentState?.present
    );
    const alreadyInConversation = hasRepliedOutbound || hasEngagementSignal;
    if (filterGate.definitiveMismatch && alreadyInConversation) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-filter-unfit-skipped-in-convo:${runId}:${threadId}`,
        eventType: 'followup_filter_unfit_skipped_in_conversation',
        stage: 'followup_loop',
        message: `B-layer recommend_filter mismatch skipped (already in conversation): ${thread.name} - ${filterGate.reasons.join(', ')}`,
        payload: {
          encryptUid,
          candidateName: thread.name,
          reasons: filterGate.reasons,
          hasRepliedOutbound,
          hasEngagementSignal
        }
      });
    }
    // 主投筛选接管声明:岗位已配置 inbound_filters 时,主投(inbound)候选人不再走 B 层
    // recommend_filters 淘汰(那是主搜初筛条件,4 步弹窗里第 1 步只管 BOSS 搜索范围),
    // 改由 Step 5b 前置的主投筛选层判定;未配置岗位维持现状,存量行为零回退。
    // 候选人来源在此单点解析(B 层让位判定与主投筛选层共用,避免同线程双查与失败极性漂移);
    // 查询异常置 'unresolved':让位判定按「让位」处理(宁可少点一次不可逆的 BOSS「不合适」,
    // 主投层对非 'inbound' 一律放行,候选人本轮不淘汰、下轮红点重判),绝不因 DB 抖动误杀。
    let inboundSourceType = null;
    if (jobContext?.inboundFilters && candidateId) {
      try {
        inboundSourceType = await this.agentService.findCandidateSourceTypeById(candidateId);
      } catch (_) {
        inboundSourceType = 'unresolved';
      }
    }
    let bGateDeferredToInbound = false;
    if (filterGate.definitiveMismatch && !alreadyInConversation && jobContext?.inboundFilters && candidateId) {
      bGateDeferredToInbound = inboundSourceType === 'inbound' || inboundSourceType === 'unresolved';
      if (bGateDeferredToInbound) {
        await this.#recordEvent(runId, {
          eventId: `followup-loop-bgate-deferred-inbound:${runId}:${threadId}`,
          eventType: 'followup_bfilter_deferred_to_inbound',
          stage: 'followup_loop',
          message: `B-layer mismatch deferred to inbound filter: ${thread.name} - ${filterGate.reasons.join(', ')}`,
          payload: { encryptUid, candidateName: thread.name, reasons: filterGate.reasons, sourceType: inboundSourceType }
        });
      }
    }
    if (filterGate.definitiveMismatch && !alreadyInConversation && !bGateDeferredToInbound) {
      candidateId = await this.#persistFollowupCandidateProfile({
        runId,
        jobKey,
        encryptUid,
        candidateName: thread.name,
        candidateId,
        status: 'greeted',
        resumePanel,
        resumeProfile,
        filterGate,
        followupDecision: {
          action: 'unfit',
          reason: filterGate.reasons.join(', '),
          requirementEvidence: filterGate.reasons,
          source: 'recommend_filters'
        }
      }) || candidateId;
      await this.#applyRecommendFilterUnfit({
        runId,
        jobKey,
        encryptUid,
        candidateId,
        candidateName: thread.name,
        threadId,
        filterGate,
        resumePanel,
        runner,
        stats
      });
      return;
    }

    // Step 5b: C/D 层 —— 只在 resumePanel 有简历内容时跑;命中即 markGuardUnsuitable + 点不合适。
    // 若本轮确认会下载简历，则推迟到 #executeResumeDownload 内部，做到先下载留档、再判不合适。
    const willDownloadAndReviewAfter = attachmentState?.present
      && attachmentState?.buttonEnabled
      && (mode === 'download' || mode === 'followup' || mode === 'inbox_drain');
    if (!willDownloadAndReviewAfter) {
      const skipped = await this.#applyResumeStageFilters({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        candidateId,
        candidateName: thread.name,
        threadId,
        resumePanel,
        resumeProfile,
        runner,
        unfitContext: 'chat_dialog',
        eventTypeSkip: 'followup_resume_stage_skipped',
        eventTypeUnfitFailed: 'followup_unfit_click_failed',
        eventIdPrefixSkip: `followup-loop-resume-stage-skip:${runId}:${threadId}`,
        eventIdPrefixGuard: `followup-loop-guard-unsuit:${runId}:${threadId}`,
        eventIdPrefixUnfitFail: `followup-loop-unfit-click-failed:${runId}:${threadId}`,
        stage: 'followup_loop',
        stats,
        inboundExempt: alreadyInConversation,
        inboundSourceType
      });
      if (skipped) {
        return;
      }
    }

    // Step 5c: 岗位硬性拒绝本地兜底 —— 例如知识库/回复规则写了“不招暑假工/短期工/学生工”,
    // 候选人又明确询问或表达这类诉求时,不能把是否拒绝交给 LLM 自由发挥;
    // 直接按规则回绝、标 guard,并停止后续索简历/换电话/换微信动作。
    const hardReject = detectHardRejectedCandidateCondition({ jobContext, messages });
    if (hardReject) {
      candidateId = await this.#persistFollowupCandidateProfile({
        runId,
        jobKey,
        encryptUid,
        candidateName: thread.name,
        candidateId,
        status: 'greeted',
        resumePanel,
        resumeProfile,
        followupDecision: {
          action: 'unfit',
          reason: hardReject.reason,
          replyText: hardReject.replyText,
          requirementEvidence: hardReject.requirementEvidence,
          source: 'reply_rule_local_hard_condition',
          matchedTerms: hardReject.matchedTerms
        }
      }) || candidateId;

      await this.#recordEvent(runId, {
        eventId: `followup-loop-hard-condition:${runId}:${threadId}`,
        eventType: 'followup_hard_condition_rejected',
        stage: 'followup_loop',
        message: `hard condition rejected: ${thread.name} - ${hardReject.reason}`,
        payload: {
          encryptUid,
          candidateName: thread.name,
          reason: hardReject.reason,
          replyText: hardReject.replyText,
          requirementEvidence: hardReject.requirementEvidence,
          matchedTerms: hardReject.matchedTerms
        }
      });

      try {
        await this.agentService.markGuardUnsuitable({
          jobCandidateId: candidateId || null,
          jobKey,
          bossEncryptGeekId: encryptUid,
          reason: hardReject.reason,
          runId,
          eventId: `followup-loop-hard-condition-guard:${runId}:${threadId}`
        });
      } catch (_) { /* non-fatal */ }

      if (hardReject.replyText) {
        await this.#executeSendMessage({
          runId,
          jobKey,
          encryptUid,
          candidateName: thread.name,
          candidateId,
          text: hardReject.replyText,
          stats,
          runner
        });
      }
      return;
    }

    // Step 6: 信息预检 + 算 missing = interactionTypes - collected
    const { collected, missing: rawMissing } = this.#computeCollectedAndMissing({
      attachmentState,
      contactInfo,
      interactionTypes
    });
    let missing = rawMissing;

    // Step 7: 后端配额 gate —— 仅过滤 request_resume(防超 BOSS 索要配额)
    let followupDecision = null;
    let canRequestResume = false;
    if (missing.includes('request_resume') && candidateId) {
      try {
        followupDecision = await this.agentService.getFollowupDecision(candidateId);
      } catch (_) { /* non-fatal */ }
      canRequestResume = followupDecision?.allowed === true
        && followupDecision?.recommendedAction === 'resume_request'
        && !attachmentState.present;
      if (!canRequestResume) {
        missing = missing.filter((t) => t !== 'request_resume');
        await this.#recordEvent(runId, {
          eventId: `followup-loop-request-resume-blocked:${runId}:${threadId}`,
          eventType: 'followup_request_resume_blocked',
          stage: 'followup_loop',
          message: `request_resume blocked by quota gate`,
          payload: {
            encryptUid,
            candidateName: thread.name,
            allowed: followupDecision?.allowed ?? null,
            recommendedAction: followupDecision?.recommendedAction ?? null,
            attachmentAlreadyPresent: Boolean(attachmentState.present)
          }
        });
      }
    }

    // Step 8: 会话节奏 gate —— 两条短路,避免把"我们已经发过、对方没动"当成
    // 要追的会话:
    //   (a) 我们最后说话 + 没有任何 engagement(无简历 / 无 phone / 无 wechat)
    //       → 纯"对方查看了你"风格的 unread,不点 BOSS 操作,直接 skip
    //   (b) 我们最后说话 + 有 engagement,但 missing 已空 → 也跳过,信息齐了不打扰
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
    const lastFromMe = lastMessage && lastMessage.from === 'me';
    const hasFreshEngagement = Boolean(
      contactInfo?.phone || contactInfo?.wechat || attachmentState?.present
    );
    if (lastFromMe && !hasFreshEngagement) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-no-engagement:${runId}:${threadId}`,
        eventType: 'followup_skipped_no_engagement',
        stage: 'followup_loop',
        message: `skipped ${thread.name}: last message from me and no engagement signal`,
        payload: {
          encryptUid,
          candidateName: thread.name,
          missing,
          configuredInteractionTypes: Array.isArray(interactionTypes) ? interactionTypes : []
        }
      });
      return;
    }
    // Step 9: 附件下载 —— 候选人已主动给简历:即便不再 request_resume,也要把附件
    // 落到本地。必须早于“lastFromMe + missing 为空”的短路,否则本轮刚发过跟进话术
    // 后收到附件时会被判定为 nothing_to_do,错过实际下载。
    if (attachmentState.present && attachmentState.buttonEnabled
        && (mode === 'download' || mode === 'followup' || mode === 'inbox_drain')) {
      stats.attachmentFound += 1;
      const resumeUnfit = await this.#executeResumeDownload({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel,
        attachmentState,
        candidateName: thread.name,
        candidateId,
        stats,
        runner
      });
      if (resumeUnfit) {
        return;
      }
    } else if (attachmentState.present && attachmentState.buttonEnabled && mode === 'chat') {
      // 调试模式只记不下
      stats.attachmentFound += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-attachment-noted:${runId}:${threadId}`,
        eventType: 'attachment_discovered',
        stage: 'followup_loop',
        message: `attachment found for ${thread.name} (chat mode, noted only)`,
        payload: { encryptUid, candidateName: thread.name }
      });
    }

    if (lastFromMe && missing.length === 0) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-nothing-to-do:${runId}:${threadId}`,
        eventType: 'followup_skipped_nothing_to_do',
        stage: 'followup_loop',
        message: `nothing to do for ${thread.name}: last message from me and all interactions satisfied`,
        payload: {
          encryptUid,
          candidateName: thread.name,
          collected,
          configuredInteractionTypes: Array.isArray(interactionTypes) ? interactionTypes : []
        }
      });
      return;
    }

    // Step 9.5: 回复规则2 本地兜底 —— 岗位配置了「回复规则」、所需信息均已收集、
    // 且候选人最近一条只是纯回应词(好的/嗯嗯/谢谢…)时,判为「无需回复」直接跳过:
    // 不发收尾句、不点任何 BOSS 按钮。与 #generateReplyForActions 里 LLM 的
    // noReplyNeeded 判定形成确定性双保险 —— prompt 漏判时这里硬兜底,避免对一句
    // 「好的」还硬凑一条收尾句(既打扰候选人,也徒增 BOSS 发信频次)。
    if (
      jobContext.replyRulePrompt
      && missing.length === 0
      && !lastFromMe
      && isPureAcknowledgement(lastMessage?.text)
    ) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-ack-no-reply:${runId}:${threadId}`,
        eventType: 'candidate_no_reply_needed',
        stage: 'followup_loop',
        message: `no reply needed for ${thread.name}: info collected and candidate acked (${lastMessage?.text || ''})`,
        payload: {
          encryptUid,
          threadId,
          candidateName: thread.name,
          reason: 'info_collected_pure_ack',
          lastMessageText: lastMessage?.text || '',
          collected,
          source: 'reply_rule_local_ack'
        }
      });
      return;
    }

    // Step 10: LLM 生成回复文本(不再决定 action) —— 把 collected / missing 一并喂入。
    // 本轮已随引导图片发出固定话术时,按用户配置跳过模型对话回复(该轮只发图片+固定话术),
    // 但仍保留后续按 missing 点 BOSS 交互按钮的逻辑。
    let decision;
    if (captionSentThisTurn) {
      decision = { replyText: '', reason: 'fixed_caption_sent', requirementEvidence: [], noReplyNeeded: false };
      await this.#recordEvent(runId, {
        eventId: `followup-loop-fixed-caption-skip-reply:${runId}:${threadId}`,
        eventType: 'candidate_no_reply_needed',
        stage: 'followup_loop',
        message: `skip AI reply for ${thread.name}: fixed caption already sent with image this turn`,
        payload: { encryptUid, threadId, candidateName: thread.name, reason: 'fixed_caption_sent' }
      });
    } else {
      try {
        const recentMessages = messages.slice(-10).map((m) =>
          `${m.from === 'me' ? '我' : thread.name || '对方'}：${m.text}`
        ).join('\n');

        decision = await this.#generateReplyForActions({
          jobContext,
          candidateName: thread.name,
          recentMessages,
          collected,
          missing
        });
      } catch (error) {
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `followup-loop-llm-error:${runId}:${threadId}`,
          eventType: 'followup_loop_error',
          stage: 'followup_loop',
          message: `llm reply generation failed: ${error.message}`,
          payload: { error: error.message, encryptUid, threadId }
        });
        return;
      }
    }

    // 无需回复:LLM 按岗位「回复规则」判定本条无需回复时,直接跳过该候选人 ——
    // 不发文本、不点任何 BOSS 交互按钮,只记一条可追溯的事件。
    if (decision.noReplyNeeded) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-no-reply:${runId}:${threadId}`,
        eventType: 'candidate_no_reply_needed',
        stage: 'followup_loop',
        message: `no reply needed for ${thread.name}: ${decision.reason || 'reply_rule_matched'}`,
        payload: {
          encryptUid,
          threadId,
          candidateName: thread.name,
          reason: decision.reason || '',
          source: 'reply_rule_prompt'
        }
      });
      return;
    }

    const evaluationActionLabel = missing.length > 0 ? 'reply_with_actions' : 'closing_reply';
    candidateId = await this.#persistFollowupCandidateProfile({
      runId,
      jobKey,
      encryptUid,
      candidateName: thread.name,
      candidateId,
      status: 'greeted',
      resumePanel,
      resumeProfile,
      filterGate,
      followupDecision: {
        action: evaluationActionLabel,
        reason: decision.reason,
        replyText: decision.replyText,
        requirementEvidence: decision.requirementEvidence,
        source: 'llm',
        collected,
        missing
      }
    }) || candidateId;

    await this.#recordEvent(runId, {
      eventId: `followup-loop-llm:${runId}:${threadId}`,
      eventType: 'candidate_evaluated',
      stage: 'followup_loop',
      message: buildLlmEvaluationMessage({
        action: evaluationActionLabel,
        candidateName: thread.name,
        reason: decision.reason,
        requirementEvidence: decision.requirementEvidence
      }),
      payload: {
        encryptUid,
        candidateName: thread.name,
        action: evaluationActionLabel,
        reason: decision.reason,
        replyText: decision.replyText || '',
        collected,
        missing,
        requirementEvidence: decision.requirementEvidence,
        profile: resumeProfile,
        unsupportedFilters: filterGate.unsupportedFilters
      }
    });

    // Step 11: Send reply
    let replySent = true;
    if (decision.replyText) {
      replySent = await this.#executeSendMessage({
        runId,
        jobKey,
        encryptUid,
        candidateName: thread.name,
        candidateId,
        text: decision.replyText,
        stats,
        runner
      });
    }

    // Step 12: 按 missing 顺序执行 BOSS 交互
    const replyNeedsLeaveSweep = Boolean(replySent && decision.replyText && missing.length > 0);
    if (!replySent || missing.length === 0) {
      return;
    }
    let protocolActionTouched = false;
    for (const actionType of missing) {
      const actionGap = buildHumanizedInteractionDelay({
        min: this.threadDelayMin,
        max: this.threadDelayMax
      });
      await this.sleep(actionGap);
      if (actionType === 'request_resume') {
        // 通常 step 11 已经发过 LLM 回复,此处只点按钮;但 LLM 没生成 replyText 时
        // (新 prompt 兜不住)按钮可能仍是 disabled,允许 warmup 模板兜底。
        const resumeRequestResult = await this.#requestResumeWhenReady({
          runId,
          jobKey,
          jobContext,
          encryptUid,
          sourceChannelId,
          resumePanel,
          candidateName: thread.name,
          candidateId,
          replyText: '',
          // 固定话术已发出时,不要再为了启用索简历按钮补一条 warmup 模板,避免同轮多发文本。
          allowWarmupReply: !decision.replyText && !captionSentThisTurn,
          stats,
          runner
        });
        protocolActionTouched = protocolActionTouched || Boolean(resumeRequestResult?.requested || resumeRequestResult?.messaged);
        if (resumeRequestResult?.resumeUnfit) {
          return;
        }
      } else {
        const exchanged = await this.#executeExchangeAction({
          runId,
          jobKey,
          encryptUid,
          candidateName: thread.name,
          candidateId,
          actionType,
          stats,
          runner
        });
        protocolActionTouched = protocolActionTouched || exchanged;
      }
    }

    if (protocolActionTouched || replyNeedsLeaveSweep) {
      return { ok: true, leaveSweep: buildLeaveSweep() };
    }

    return { ok: true };
  }

  // PRD §6.3.2 / §6.4.4 4 层筛选 — 简历到手后命中 unsuit 的统一处理路径。
  // 覆盖三条调用路径：未读 chat（#processOneThread）、简历到手分支（#executeResumeDownload）、
  // 复聊（#processRechatThread）。三处都拿得到 resumePanel，逻辑等价；唯一差异是 unfitContext
  // 与 event prefix。
  // 返回 true 表示已经命中并完成 guard 标记 + 不合适按钮点击 + event 记录，调用方应当 return；
  // 返回 false 表示未命中，调用方继续往下走原流程。
  async #applyResumeStageFilters({
    runId,
    jobKey,
    jobContext,
    encryptUid,
    candidateId,
    candidateName,
    threadId,
    resumePanel,
    resumeProfile = null,
    runner,
    unfitContext,
    eventTypeSkip,
    eventTypeUnfitFailed,
    eventIdPrefixSkip,
    eventIdPrefixGuard,
    eventIdPrefixUnfitFail,
    stage,
    stats,
    inboundExempt = false,
    inboundSourceType = null
  }) {
    // 主投筛选(配置寻源第 2 步):先于 C/D 层执行,仅作用于主投(inbound)候选人。
    // 放在本函数内 = 三条调用路径(未读 thread / rechat / 简历下载后)自动继承
    // 「先存后判」——走到这里时联系方式/画像/附件都已落库,跳过不丢档。
    const inboundSkipped = await this.#applyInboundFilters({
      runId,
      jobKey,
      jobContext,
      encryptUid,
      candidateId,
      candidateName,
      threadId,
      resumePanel,
      resumeProfile,
      stage,
      stats,
      inboundExempt,
      inboundSourceType
    });
    if (inboundSkipped) {
      return true;
    }

    const resumeTextForCD = buildResumeTextFromPanel(resumePanel);
    let stageResult;
    try {
      stageResult = await evaluateResumeStageFilters({
        resumeText: resumeTextForCD,
        candidate: { ...(resumeProfile || {}), education: resumePanel?.degree || null },
        jobContext,
        aiFilterEvaluator: this.aiFilterEvaluator,
        runId
      });
    } catch (error) {
      stageResult = { skip: false, layer: null, error: error.message };
    }

    if (!stageResult?.skip) {
      return false;
    }

    if (stats && typeof stats === 'object') {
      stats.skippedByResumeStage = (stats.skippedByResumeStage || 0) + 1;
    }
    const layer = stageResult.layer || 'C';
    const reason = stageResult.reason || `resume_stage_${layer}_unfit`;
    const hits = Array.isArray(stageResult.hits) ? stageResult.hits : [];

    await this.#recordEvent(runId, {
      eventId: eventIdPrefixSkip,
      eventType: eventTypeSkip,
      stage,
      message: `resume-stage ${layer} unfit: ${candidateName} - ${reason}`,
      payload: {
        encryptUid,
        candidateName,
        layer,
        hits,
        reason,
        confidence: stageResult.confidence ?? null
      }
    });

    // 先标 guard_status：DB 状态确定，浏览器点击是 effortful 但失败也不影响 DB 标记
    try {
      await this.agentService.markGuardUnsuitable({
        jobCandidateId: candidateId || null,
        jobKey,
        bossEncryptGeekId: encryptUid,
        reason: `resume_stage_${layer}:${reason}`,
        runId,
        eventId: eventIdPrefixGuard
      });
    } catch (_) {
      // Non-fatal
    }

    // 点 chat 对话框 / 推荐详情 popup 里的 .btn-quxiao。失败时记 event，不抛错。
    let unfitClick = null;
    try {
      unfitClick = await runner.markCandidateUnfit({ runId, context: unfitContext });
    } catch (error) {
      unfitClick = { ok: false, reason: `exception:${error.message}` };
    }

    if (!unfitClick?.ok) {
      await this.#recordEvent(runId, {
        eventId: eventIdPrefixUnfitFail,
        eventType: eventTypeUnfitFailed,
        stage,
        message: `markCandidateUnfit failed: ${unfitClick?.reason || 'unknown'}`,
        payload: {
          encryptUid,
          candidateName,
          layer,
          reason: unfitClick?.reason || 'unknown'
        }
      });
    }

    return true;
  }

  // 主投筛选(inbound_filters,配置寻源第 2 步):本地过滤主动投递进来的候选人。
  // 语义边界:
  //  - 仅 candidate_source_type === 'inbound' 执行;search/both/unknown 一律放行
  //    (被寻源打过招呼后回复的人是 search/both,历史数据 backfill 前大量 unknown,都不能误杀);
  //  - 主投筛选是用户显式配置的硬门槛,即使此前已经误回复/已收到附件也继续拦截,
  //    防止一次错误回复把后续本地筛选永久豁免;
  //  - 命中只本地打标 guard_status='unsuitable' + 落 followupDecision,不点 BOSS
  //    「不合适」按钮(纯本地规则命中量可能远大于 C/D,批量对外点击风控敏感且不可逆);
  //  - 不合格也不丢档:调用方(#applyResumeStageFilters 顶部)保证联系方式/画像/附件先落库。
  // 返回 true = 已拦截,调用方应停止后续 AI 评估与跟进。
  async #applyInboundFilters({
    runId,
    jobKey,
    jobContext,
    encryptUid,
    candidateId,
    candidateName,
    threadId,
    resumePanel,
    resumeProfile = null,
    stage,
    stats,
    inboundExempt = false,
    inboundSourceType = null
  }) {
    const inboundFilters = jobContext?.inboundFilters;
    if (!inboundFilters || typeof inboundFilters !== 'object') return false;
    // 无候选人档案 → 无法确定来源,fail-open(按主键取来源天然带账号隔离)。
    if (!candidateId) return false;

    // 未读 thread 路径由 #processOneThread 单点解析后透传;rechat / 简历下载后路径自查。
    // 查询异常一律 fail-open(非 'inbound' 放行),与 B 层让位判定的「失败不做不可逆动作」同向。
    let sourceType = inboundSourceType;
    if (sourceType == null) {
      try {
        sourceType = await this.agentService.findCandidateSourceTypeById(candidateId);
      } catch (_) {
        return false;
      }
    }
    if (sourceType !== 'inbound') return false;

    const gate = evaluateInboundFilters(inboundFilters, resumePanel);
    if (!gate.definitiveMismatch) return false;

    const reasons = Array.isArray(gate.reasons) ? gate.reasons : [];
    const reasonText = reasons.join(', ') || 'inbound_filter_mismatch';

    if (inboundExempt) {
      await this.#recordEvent(runId, {
        eventId: `followup-inbound-filter-hard-after-engagement:${runId}:${threadId}`,
        eventType: 'followup_inbound_filter_hard_after_engagement',
        stage,
        message: `inbound filter hard stop despite existing conversation: ${candidateName} - ${reasonText}`,
        payload: { encryptUid, candidateName, reasons }
      });
    }

    if (stats && typeof stats === 'object') {
      stats.skippedByInboundFilter = (stats.skippedByInboundFilter || 0) + 1;
    }

    await this.#recordEvent(runId, {
      eventId: `followup-inbound-filter-skip:${runId}:${threadId}`,
      eventType: 'followup_inbound_filter_skipped',
      stage,
      message: `inbound filter unfit: ${candidateName} - ${reasonText}`,
      payload: {
        encryptUid,
        candidateName,
        layer: 'inbound',
        reasons,
        profile: buildFilterProfileEvidence(resumePanel)
      }
    });

    // 先落淘汰决策(展示层按 followupDecision.source==='inbound_filters' 渲染原因),再打 guard 标。
    try {
      await this.#persistFollowupCandidateProfile({
        runId,
        jobKey,
        encryptUid,
        candidateName,
        candidateId,
        status: 'greeted',
        resumePanel,
        resumeProfile,
        followupDecision: {
          action: 'unfit',
          reason: reasonText,
          requirementEvidence: reasons,
          source: 'inbound_filters'
        }
      });
    } catch (_) { /* non-fatal */ }

    try {
      await this.agentService.markGuardUnsuitable({
        jobCandidateId: candidateId,
        jobKey,
        bossEncryptGeekId: encryptUid,
        reason: `inbound_filter:${reasonText}`,
        runId,
        eventId: `followup-inbound-guard-unsuit:${runId}:${threadId}`
      });
    } catch (_) { /* non-fatal */ }

    return true;
  }

  // B 层 (recommend_filters) 命中时的统一处理:与 #applyResumeStageFilters (C/D 层)
  // 对齐 —— markGuardUnsuitable + markCandidateUnfit('chat_dialog') + 记事件。
  // 调用方:#processOneThread 在 B 层 evaluateRecommendFilters 命中时调。
  // 返回 true 表示已经命中并执行了 unfit,调用方应 return。
  async #applyRecommendFilterUnfit({
    runId,
    jobKey,
    encryptUid,
    candidateId,
    candidateName,
    threadId,
    filterGate,
    resumePanel,
    runner,
    stats
  }) {
    if (!filterGate?.definitiveMismatch) return false;

    if (stats && typeof stats === 'object') {
      stats.skipped = (stats.skipped || 0) + 1;
    }
    const reasons = Array.isArray(filterGate.reasons) ? filterGate.reasons : [];
    const reasonText = reasons.join(', ') || 'recommend_filter_mismatch';

    await this.#recordEvent(runId, {
      eventId: `followup-loop-filter-unfit:${runId}:${threadId}`,
      eventType: 'followup_filter_unfit',
      stage: 'followup_loop',
      message: `B-layer recommend_filter unfit: ${candidateName} - ${reasonText}`,
      payload: {
        encryptUid,
        candidateName,
        layer: 'B',
        reason: reasonText,
        reasons,
        unsupportedFilters: filterGate.unsupportedFilters || [],
        profile: buildFilterProfileEvidence(resumePanel)
      }
    });

    try {
      await this.agentService.markGuardUnsuitable({
        jobCandidateId: candidateId || null,
        jobKey,
        bossEncryptGeekId: encryptUid,
        reason: `recommend_filter:${reasonText}`,
        runId,
        eventId: `followup-loop-guard-unsuit-b:${runId}:${threadId}`
      });
    } catch (_) { /* non-fatal */ }

    let unfitClick = null;
    try {
      unfitClick = await runner.markCandidateUnfit({ runId, context: 'chat_dialog' });
    } catch (error) {
      unfitClick = { ok: false, reason: `exception:${error.message}` };
    }

    if (!unfitClick?.ok) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-filter-unfit-click-failed:${runId}:${threadId}`,
        eventType: 'followup_unfit_click_failed',
        stage: 'followup_loop',
        message: `markCandidateUnfit (B layer) failed: ${unfitClick?.reason || 'unknown'}`,
        payload: {
          encryptUid,
          candidateName,
          layer: 'B',
          reason: unfitClick?.reason || 'unknown'
        }
      });
    }

    return true;
  }

  async #recoverInboxDrainThreadOpen({ runId, thread, runner, stats, mode, lastReason, uiState = null }) {
    const expectedUid = thread?.encryptUid || '';
    if (!expectedUid || typeof runner?.selectChatAllFilter !== 'function') {
      return { ok: false, reason: lastReason || 'thread_not_open' };
    }

    const candidateName = thread.name || '';
    const baseReason = lastReason || 'thread_not_open';

    const recordRecovered = async (threadState, forcedRefresh, previousReason) => {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-thread-open-recovered:${runId}:${expectedUid}`,
        eventType: 'followup_thread_open_recovered',
        stage: 'followup_loop',
        message: `opened ${candidateName || expectedUid} from all filter fallback`,
        payload: {
          encryptUid: expectedUid,
          candidateName,
          previousReason: previousReason || baseReason,
          forcedRefresh: Boolean(forcedRefresh)
        }
      });
      return { ok: true, threadState };
    };

    const openFromAllFilter = async ({ forcedRefresh = false, previousReason = baseReason } = {}) => {
      try {
        if (forcedRefresh) {
          if (typeof runner.navigateTo !== 'function') {
            return { ok: false, reason: 'force_refresh_unavailable' };
          }
          await this.#recordEvent(runId, {
            eventId: `followup-loop-thread-open-force-refresh:${runId}:${expectedUid}`,
            eventType: 'followup_thread_open_force_refresh',
            stage: 'followup_loop',
            message: `force refresh chat page before reopening ${candidateName || expectedUid}`,
            payload: {
              encryptUid: expectedUid,
              candidateName,
              previousReason
            }
          });
          const navigation = await runner.navigateTo({ runId, url: CHAT_INDEX_URL, force: true });
          const refreshedUrl = navigation?.url || '';
          const refreshUrlOk = Boolean(refreshedUrl) && isChatIndexUrl(refreshedUrl);
          const refreshReadyOk = navigation?.readyOk !== false;
          if (!refreshUrlOk || !refreshReadyOk) {
            await this.#recordEvent(runId, {
              eventId: `followup-loop-thread-open-force-refresh-unverified:${runId}:${expectedUid}`,
              eventType: 'followup_thread_open_force_refresh_unverified',
              stage: 'followup_loop',
              message: `force refresh chat page not fully verified before reopening ${candidateName || expectedUid}`,
              payload: {
                encryptUid: expectedUid,
                candidateName,
                previousReason,
                url: refreshedUrl,
                readyOk: navigation?.readyOk ?? null
              }
            });
          }
          if (!refreshUrlOk) {
            return { ok: false, reason: 'force_refresh_url_unverified' };
          }
          // The refreshed page must pass the same overlay guard as every
          // thread boundary: an unknown blocker here means the follow-up
          // clicks (filter/scroll/open) would land on an unvetted dialog.
          const refreshOverlayGuard = await this.#guardBlockingOverlays({
            runId,
            runner,
            stats,
            mode,
            phase: 'after_thread_open_force_refresh'
          });
          if (!refreshOverlayGuard.ok) {
            return {
              ok: false,
              reason: 'followup_blocking_overlay_close_uncertain',
              runStopped: refreshOverlayGuard.result
            };
          }
          await this.#sleepHumanizedAction({ minMs: 650, maxMs: 1600 });
        }

        await runner.selectChatAllFilter({ runId });
        if (uiState) uiState.needsUnreadFilterRestore = true;
        await this.#sleepHumanizedAction({ minMs: 450, maxMs: 1200 });

        if (typeof runner.scrollChatListToUid === 'function') {
          try {
            await runner.scrollChatListToUid({ runId, encryptUid: expectedUid });
            await this.#sleepHumanizedAction({ minMs: 350, maxMs: 1000 });
          } catch (_) {
            // Row may already be visible in the all filter; openChatThread will verify.
          }
        }

        try {
          if (typeof runner.openChatThread === 'function') {
            await runner.openChatThread({ runId, uid: expectedUid });
          } else {
            await runner.clickChatRow({ runId, index: thread.index, dataId: thread.dataId });
          }
        } catch (error) {
          return { ok: false, reason: error?.message || String(error) };
        }

        let threadState = null;
        let reason = '';
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            threadState = await runner.inspectChatThreadState({ runId });
          } catch (error) {
            threadState = null;
            reason = error?.message || String(error);
          }

          const activeUid = threadState?.encryptUid || threadState?.activeUid || '';
          if (threadState?.threadOpen && activeUid === expectedUid) {
            return recordRecovered(threadState, forcedRefresh, previousReason);
          }

          reason = threadState?.threadOpen
            ? `uid_mismatch:${activeUid || 'empty'}`
            : (reason || 'thread_not_open');
          if (attempt < 2) await this.sleep(900);
        }

        return { ok: false, reason };
      } catch (error) {
        return { ok: false, reason: error?.message || String(error) };
      }
    };

    await this.#recordEvent(runId, {
      eventId: `followup-loop-thread-open-recovering:${runId}:${expectedUid}`,
      eventType: 'followup_thread_open_recovering',
      stage: 'followup_loop',
      message: `retry opening ${candidateName || expectedUid} from all filter after ${baseReason}`,
      payload: {
        encryptUid: expectedUid,
        candidateName,
        lastReason: baseReason
      }
    });

    const firstAttempt = await openFromAllFilter({ forcedRefresh: false, previousReason: baseReason });
    if (firstAttempt?.ok) return firstAttempt;

    const firstReason = firstAttempt?.reason || 'thread_not_open';
    const shouldForceRefresh = typeof runner.navigateTo === 'function'
      && /uid_mismatch|thread_not_open|thread_state|boss_chat_thread_not_open_after_click|boss_chat_thread_not_found/.test(firstReason);
    if (shouldForceRefresh) {
      const secondAttempt = await openFromAllFilter({ forcedRefresh: true, previousReason: firstReason });
      if (secondAttempt?.ok) return secondAttempt;
      // The overlay guard already recorded the stop event and failed the run;
      // surface it so the thread loop exits instead of processing more rows.
      if (secondAttempt?.runStopped) {
        return { ok: false, reason: secondAttempt.reason, runStopped: secondAttempt.runStopped };
      }
      await this.#recordEvent(runId, {
        eventId: `followup-loop-thread-open-recovery-failed:${runId}:${expectedUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `thread open recovery failed for ${candidateName || expectedUid}: ${secondAttempt?.reason || firstReason}`,
        payload: {
          encryptUid: expectedUid,
          candidateName,
          error: secondAttempt?.reason || firstReason,
          firstError: firstReason,
          previousReason: baseReason,
          forcedRefresh: true
        }
      });
      return { ok: false, reason: secondAttempt?.reason || firstReason };
    }

    await this.#recordEvent(runId, {
      eventId: `followup-loop-thread-open-recovery-failed:${runId}:${expectedUid}`,
      eventType: 'followup_loop_warning',
      stage: 'followup_loop',
      message: `thread open recovery failed for ${candidateName || expectedUid}: ${firstReason}`,
      payload: {
        encryptUid: expectedUid,
        candidateName,
        error: firstReason,
        previousReason: baseReason
      }
    });
    return { ok: false, reason: firstReason };
  }

  async #restoreInboxDrainUnreadFilter({ runId, runner, threadUid }) {
    try {
      await runner.selectChatUnreadFilter({ runId });
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unread-filter-restored:${runId}:${threadUid || 'unknown'}`,
        eventType: 'followup_loop_unread_filter_restored',
        stage: 'followup_loop',
        message: 'unread filter restored after thread-open recovery',
        payload: { threadUid: threadUid || '' }
      });
      await this.#sleepHumanizedAction({ minMs: 450, maxMs: 1200 });
      return true;
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unread-filter-restore-warn:${runId}:${threadUid || 'unknown'}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `restore unread filter failed after recovery: ${error.message}`,
        payload: { threadUid: threadUid || '', error: error.message }
      });
      return false;
    }
  }

  // 已收集信息 vs 岗位 interactionTypes 做差集,得到本轮需要点的 BOSS 操作集合。
  // collected 来自 UI 实时探测(attachmentState / contactInfo),不查 DB —— DB 里
  // resume_state/people.phone 等是长期信号,但 UI 当下可能还没渲染完。
  #computeCollectedAndMissing({ attachmentState, contactInfo, interactionTypes }) {
    const collected = {
      resume: Boolean(attachmentState?.present),
      phone: Boolean(contactInfo?.phone),
      wechat: Boolean(contactInfo?.wechat)
    };
    const types = Array.isArray(interactionTypes) ? interactionTypes : [];
    const missing = [];
    for (const t of types) {
      if (t === 'request_resume' && !collected.resume) missing.push(t);
      else if (t === 'exchange_phone' && !collected.phone) missing.push(t);
      else if (t === 'exchange_wechat' && !collected.wechat) missing.push(t);
    }
    return { collected, missing };
  }

  async #runRechatPhase({ runId, jobKey, jobContext, mode, effectiveMaxThreads, effectiveInteractionTypes, effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit, effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd, runner, signal, stats, processedUids, heartbeat }) {
    const safeHeartbeat = () => {
      if (typeof heartbeat !== 'function') return;
      try { heartbeat(); } catch (_) { /* non-fatal */ }
    };
    const rechatMaxScanDays = effectiveRechatMaxScanDays || this.rechatMaxScanDays;
    const rechatConsecutiveOutboundLimit = effectiveRechatConsecutiveOutboundLimit || this.rechatConsecutiveOutboundLimit;

    // Pre-check: active hours only gate the re-chat phase, not the unread-thread followup.
    if (!isWithinActiveMinutes(effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd)) {
      await this.#recordEvent(runId, {
        eventId: `rechat-skipped-off-hours:${runId}`,
        eventType: 'rechat_skipped_off_hours',
        stage: 'rechat',
        message: `rechat phase skipped: outside active window ${formatMinuteRange(effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd)}`,
        payload: {
          activeMinutesStart: effectiveRechatActiveMinutesStart,
          activeMinutesEnd: effectiveRechatActiveMinutesEnd
        }
      });
      return;
    }

    // Phase R1: Switch to "全部" filter
    const allFilterOverlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      mode,
      phase: 'before_rechat_all_filter'
    });
    if (!allFilterOverlayGuard.ok) return allFilterOverlayGuard.result;

    try {
      await runner.selectChatAllFilter({ runId });
      await this.#recordEvent(runId, {
        eventId: `rechat-started:${runId}`,
        eventType: 'rechat_phase_started',
        stage: 'rechat',
        message: 'switched to all filter for re-chat phase',
        payload: { jobKey, maxScanDays: rechatMaxScanDays, maxPerDay: this.rechatMaxPerDay, consecutiveOutboundLimit: rechatConsecutiveOutboundLimit }
      });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `rechat-all-filter-failed:${runId}`,
        eventType: 'rechat_warning',
        stage: 'rechat',
        message: `switch to all filter failed: ${error.message}`,
        payload: { error: error.message }
      });
      return;
    }

    // Phase R2: Build re-chat queue by scrolling through the visible list
    const rechatQueue = [];
    const seenUids = new Set(processedUids);
    const maxScrollAttempts = 30;
    let scrollAttempt = 0;
    let foundPastWindow = false;
    let noNewThreadsStreak = 0;

    while (scrollAttempt < maxScrollAttempts && !foundPastWindow && !signal?.aborted) {
      let threads = [];
      try {
        const listResult = await runner.inspectVisibleChatList({ runId, limit: 50 });
        threads = Array.isArray(listResult?.threads) ? listResult.threads : [];
      } catch (error) {
        break;
      }

      let newThreadsFound = 0;
      for (const thread of threads) {
        const uid = thread.encryptUid || buildVisibleThreadKey(thread);
        if (!uid || seenUids.has(uid)) continue;
        seenUids.add(uid);
        newThreadsFound += 1;

        const daysAgo = parseLastTimeDaysAgo(thread.lastTime);

        if (daysAgo === 0) {
          continue;
        }

        if (daysAgo >= 1 && daysAgo <= rechatMaxScanDays) {
          rechatQueue.push(thread);
          continue;
        }

        if (daysAgo > rechatMaxScanDays) {
          foundPastWindow = true;
          break;
        }
      }

      if (foundPastWindow) break;

      if (newThreadsFound === 0) {
        noNewThreadsStreak += 1;
        if (noNewThreadsStreak >= 3) break;
      } else {
        noNewThreadsStreak = 0;
      }

      try {
        await runner.scrollChatList({ runId });
        await this.sleep(1000);
      } catch (error) {
        break;
      }

      scrollAttempt += 1;
    }

    if (rechatQueue.length === 0) {
      await this.#recordEvent(runId, {
        eventId: `rechat-empty:${runId}`,
        eventType: 'rechat_empty',
        stage: 'rechat',
        message: 'no candidates in re-chat time window',
        payload: { jobKey, windowDays: `1-${rechatMaxScanDays}` }
      });
      return;
    }

    await this.#recordEvent(runId, {
      eventId: `rechat-queue-built:${runId}`,
      eventType: 'rechat_queue_built',
      stage: 'rechat',
      message: `found ${rechatQueue.length} candidates for re-chat`,
      payload: {
        count: rechatQueue.length,
        candidates: rechatQueue.slice(0, 30).map((t) => ({ name: t.name, lastTime: t.lastTime, encryptUid: t.encryptUid }))
      }
    });

    // Phase R3: Process each candidate in the re-chat queue
    let rechatProcessed = 0;
    let pendingRechatLeaveSweep = null;
    for (const queuedThread of rechatQueue) {
      if (signal?.aborted) break;

      safeHeartbeat();

      // Per-run processing limit (shared with unread phase)
      if (stats.processed >= effectiveMaxThreads) {
        await this.#recordEvent(runId, {
          eventId: `rechat-max-threads:${runId}`,
          eventType: 'rechat_max_threads_reached',
          stage: 'rechat',
          message: `per-run processing limit reached (${effectiveMaxThreads})`,
          payload: { processed: stats.processed, limit: effectiveMaxThreads }
        });
        break;
      }

      // Daily limit check（按 设备+当天 派生的个体上限，消除全站同日精确停在 50 的横向指纹）
      const rechatCap = this.#resolveRechatMaxPerDay();
      if (stats.rechatSent >= rechatCap) {
        await this.#recordEvent(runId, {
          eventId: `rechat-daily-limit:${runId}`,
          eventType: 'rechat_daily_limit_reached',
          stage: 'rechat',
          message: `daily re-chat limit reached (${rechatCap})`,
          payload: { rechatSent: stats.rechatSent, limit: rechatCap }
        });
        break;
      }

      // Random delay between threads
      if (rechatProcessed > 0) {
        const delayMs = buildHumanizedInteractionDelay({
          min: this.threadDelayMin,
          max: this.threadDelayMax
        });
        await this.sleep(delayMs);
        // 注意：移除了周期性 +8-23s idle，理由同 followup 主循环。
      }

      if (pendingRechatLeaveSweep && !signal?.aborted) {
        await this.#sweepActiveThreadBeforeLeaving({
          ...pendingRechatLeaveSweep,
          settleMs: 0
        });
        pendingRechatLeaveSweep = null;
      }

      if (queuedThread.encryptUid && typeof runner.scrollChatListToUid === 'function') {
        try {
          await runner.scrollChatListToUid({ runId, encryptUid: queuedThread.encryptUid });
          if (this.#shouldUseScrollSettleDelay()) await this.sleep(800);
        } catch (_) {
          // scroll failed — the row may already be visible
        }
      }

      let thread;
      try {
        const listResult = await runner.inspectVisibleChatList({ runId, limit: 50 });
        const visibleThreads = Array.isArray(listResult?.threads) ? listResult.threads : [];
        thread = queuedThread.encryptUid
          ? visibleThreads.find((t) => t.encryptUid === queuedThread.encryptUid)
          : visibleThreads.find((t) => buildVisibleThreadKey(t) === buildVisibleThreadKey(queuedThread));
      } catch (_) {
        // visible list read failed
      }

      if (!thread) {
        stats.skipped += 1;
        continue;
      }

      if (!thread.name && queuedThread.name) {
        thread.name = queuedThread.name;
      }

      const rechatThreadOverlayGuard = await this.#guardBlockingOverlays({
        runId,
        runner,
        stats,
        mode,
        phase: 'before_rechat_thread_interaction'
      });
      if (!rechatThreadOverlayGuard.ok) return rechatThreadOverlayGuard.result;

      const sent = await this.#processRechatThread({
        runId,
        jobKey,
        jobContext,
        thread,
        mode,
        interactionTypes: effectiveInteractionTypes,
        rechatConsecutiveOutboundLimit,
        stats,
        runner
      });

      if (sent) {
        pendingRechatLeaveSweep = {
          runId,
          jobKey,
          jobContext,
          encryptUid: thread.encryptUid || queuedThread.encryptUid || buildVisibleThreadKey(thread),
          sourceChannelId: '',
          resumePanel: null,
          candidateName: thread.name || queuedThread.name || '',
          candidateId: null,
          interactionTypes: effectiveInteractionTypes,
          stats,
          runner
        };
        stats.rechatSent += 1;
        rechatProcessed += 1;
        stats.processed += 1;
      }

      processedUids.add(queuedThread.encryptUid || buildVisibleThreadKey(queuedThread));

      await this.#recordEvent(runId, {
        eventId: `rechat-checkpoint:${runId}:${rechatProcessed}`,
        eventType: 'rechat_checkpoint',
        stage: 'rechat',
        message: `re-chat checkpoint after thread ${rechatProcessed}/${rechatQueue.length}`,
        payload: { ...stats, lastThread: thread.name, rechatProcessed }
      });
    }

    if (pendingRechatLeaveSweep && !signal?.aborted) {
      await this.#sweepActiveThreadBeforeLeaving({
        ...pendingRechatLeaveSweep,
        settleMs: this.activeThreadLeaveSweepSettleMs
      });
      pendingRechatLeaveSweep = null;
    }

    await this.#recordEvent(runId, {
      eventId: `rechat-done:${runId}`,
      eventType: 'rechat_phase_completed',
      stage: 'rechat',
      message: `re-chat phase completed: ${rechatProcessed}/${rechatQueue.length} processed, ${stats.rechatSent} messages sent`,
      payload: { rechatProcessed, rechatTotal: rechatQueue.length, rechatSent: stats.rechatSent }
    });
  }

  async #processRechatThread({ runId, jobKey, jobContext, thread, mode, interactionTypes, rechatConsecutiveOutboundLimit, stats, runner }) {
    const threadId = thread.dataId || `idx-${thread.index}`;
    const expectedUid = thread.encryptUid || '';
    const effectiveConsecutiveLimit = Number.isFinite(Number(rechatConsecutiveOutboundLimit)) && Number(rechatConsecutiveOutboundLimit) > 0
      ? Math.round(Number(rechatConsecutiveOutboundLimit))
      : this.rechatConsecutiveOutboundLimit;

    // Step 1: Click the row
    try {
      await runner.clickChatRow({ runId, index: thread.index, dataId: thread.dataId });
    } catch (error) {
      stats.errors += 1;
      return false;
    }

    // Step 2: Verify thread state
    let threadState;
    const maxRetries = expectedUid ? 3 : 1;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        threadState = await runner.inspectChatThreadState({ runId });
      } catch (error) {
        stats.errors += 1;
        return false;
      }
      if (!threadState.threadOpen) { stats.errors += 1; return false; }
      const currentUid = threadState.encryptUid || threadState.activeUid || '';
      if (!expectedUid || currentUid === expectedUid) break;
      if (attempt < maxRetries - 1) await this.sleep(1500);
    }

    const encryptUid = threadState.encryptUid || threadState.activeUid || threadId;
    const sourceChannelId = resolveThreadSourceChannelId(threadState);
    if (expectedUid && encryptUid !== expectedUid) {
      stats.errors += 1;
      return false;
    }

    // Read resume panel early so downstream branches (including the
    // info-collected early-return path) can propagate panel data. Declaring
    // it here also eliminates the TDZ that occurred when later references
    // accessed `resumePanel` before its original `let` declaration further
    // below.
    let resumePanel = null;
    try {
      const panelResult = await runner.getResumePanel({ runId, uid: encryptUid });
      resumePanel = panelResult?.resume || panelResult || null;
    } catch (_) {
      resumePanel = null;
    }

    // "required info" 从 interactionTypes 派生 —— 配置 [exchange_wechat] 时,
    // 必收线索就只有 wechat;简历已下载 ≠ 收齐了,仍要继续往下走点 换微信。
    // 兜底:interactionTypes 为空时退回到旧的 instance 默认。
    const fromInteraction = interactionTypesToRequiredInfo(interactionTypes);
    const rechatRequiredInfo = fromInteraction.length > 0
      ? fromInteraction
      : (Array.isArray(this.rechatRequiredInfo) ? this.rechatRequiredInfo : []);

    // Step 3: Check required info collection status
    const requiredInfoState = await this.#inspectRequiredInfoState({ runId, encryptUid, jobKey, runner });
    const collectedInfo = requiredInfoState.collectedInfo;
    const persistableContactInfo = requiredInfoState.persistableContactInfo;
    // 复聊本轮是否随引导图片发出了固定话术 —— 若发出,Step8 跳过复聊 AI 文案(该轮只发图片+话术)。
    let rechatCaptionSent = false;
    if (persistableContactInfo?.phone || persistableContactInfo?.wechat) {
      let rechatCandidateId = null;
      try {
        const upsertResult = await this.agentService.upsertCandidate({
          runId,
          eventId: `rechat-candidate-contact:${runId}:${encryptUid}`,
          occurredAt: new Date().toISOString(),
          jobKey,
          bossEncryptGeekId: encryptUid,
          name: thread.name || threadState.activeName || null,
          status: 'greeted',
          metadata: { source: 'rechat_loop' }
        });
        rechatCandidateId = upsertResult?.candidateId || null;
      } catch (_) {
        rechatCandidateId = await this.#resolveCandidateId({ runId, jobKey, encryptUid });
      }
      const persistResult = await this.#persistExchangedContacts({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel: hasResumePanelContent(resumePanel) ? resumePanel : null,
        candidateId: rechatCandidateId,
        candidateName: thread.name,
        collectedInfo: persistableContactInfo,
        runner,
        stage: 'rechat'
      });
      rechatCaptionSent = Boolean(persistResult?.captionSent);
    }
    if (rechatRequiredInfo.length > 0 && isRequiredInfoCollected(collectedInfo, rechatRequiredInfo, 'all')) {
      let resumeDownloadStatus = 'no_resume_on_page';

      if (collectedInfo.resume) {
        let alreadyDownloaded = false;
        try {
          alreadyDownloaded = await this.agentService.hasDownloadedAttachment(encryptUid, jobKey, { runId });
        } catch (_) {
          // Non-fatal: default to not downloaded
        }

        if (alreadyDownloaded) {
          resumeDownloadStatus = 'already_downloaded';
        } else {
          resumeDownloadStatus = 'not_downloaded';

          await this.#recordEvent(runId, {
            eventId: `rechat-resume-check:${runId}:${encryptUid}`,
            eventType: 'rechat_resume_not_downloaded',
            stage: 'rechat',
            message: `${thread.name}: resume visible but not downloaded, attempting download`,
            payload: { encryptUid, candidateName: thread.name }
          });

          let candidateId = null;
          try {
            const upsertResult = await this.agentService.upsertCandidate({
              runId,
              eventId: `rechat-candidate:${runId}:${encryptUid}`,
              occurredAt: new Date().toISOString(),
              jobKey,
              bossEncryptGeekId: encryptUid,
              name: thread.name || threadState.activeName || null,
              status: 'greeted',
              metadata: { source: 'rechat_loop' }
            });
            candidateId = upsertResult?.candidateId || null;
          } catch (error) {
            candidateId = await this.#resolveCandidateId({ runId, jobKey, encryptUid });
          }

          // Accept resume consent if pending (mirrors #processOneThread Step 2c)
          await this.#handleResumeConsentIfNeeded({ runId, encryptUid, candidateName: thread.name, stats, runner });

          // Re-check attachment state after consent handling
          let attachmentState;
          try {
            attachmentState = await runner.inspectAttachmentState({ runId });
          } catch (error) {
            attachmentState = { present: false, buttonEnabled: false };
          }

          if (attachmentState.present && attachmentState.buttonEnabled) {
            await this.#executeResumeDownload({
              runId,
              jobKey,
              jobContext,
              encryptUid,
              sourceChannelId,
              resumePanel: hasResumePanelContent(resumePanel) ? resumePanel : null,
              attachmentState,
              candidateName: thread.name,
              candidateId,
              stats,
              runner
            });
            resumeDownloadStatus = 'download_attempted';
          } else {
            resumeDownloadStatus = 'attachment_not_ready';
            await this.#recordEvent(runId, {
              eventId: `rechat-resume-not-ready:${runId}:${encryptUid}`,
              eventType: 'rechat_resume_attachment_not_ready',
              stage: 'rechat',
              message: `${thread.name}: resume not downloadable (present=${attachmentState.present}, enabled=${attachmentState.buttonEnabled})`,
              payload: { encryptUid, candidateName: thread.name, attachmentState }
            });
          }
        }
      }

      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `rechat-info-collected:${runId}:${encryptUid}`,
        eventType: 'rechat_info_collected_skip',
        stage: 'rechat',
        message: `skipped ${thread.name}: required info already collected (resume: ${resumeDownloadStatus})`,
        payload: { encryptUid, candidateName: thread.name, collectedInfo, resumeDownloadStatus }
      });
      return false;
    }

    // Step 4: Run job requirement filters against the resume panel
    // (panel was fetched earlier; reuse it here without re-fetching).
    const filterGate = evaluateRecommendFilters(jobContext.recommendFilters, resumePanel);
    if (filterGate.definitiveMismatch) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `rechat-filter-skip:${runId}:${encryptUid}`,
        eventType: 'rechat_filter_skipped',
        stage: 'rechat',
        message: `skipped ${thread.name}: filter mismatch: ${filterGate.reasons.join(', ')}`,
        payload: {
          encryptUid,
          candidateName: thread.name,
          reasons: filterGate.reasons,
          unsupportedFilters: filterGate.unsupportedFilters,
          profile: buildFilterProfileEvidence(resumePanel)
        }
      });
      return false;
    }

    // Step 5: Read messages and check consecutive outbound
    let messages;
    try {
      const msgResult = await runner.readOpenThreadMessages({ runId, limit: 50 });
      messages = Array.isArray(msgResult?.messages) ? msgResult.messages : [];
    } catch (error) {
      stats.errors += 1;
      return false;
    }

    if (messages.length === 0) {
      stats.skipped += 1;
      return false;
    }

    // Sync messages to DB
    let candidateId = null;
    try {
      const upsertResult = await this.agentService.upsertCandidate({
        runId,
        eventId: `rechat-candidate:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        jobKey,
        bossEncryptGeekId: encryptUid,
        name: thread.name || threadState.activeName || null,
        status: 'greeted',
        metadata: { source: 'rechat_loop' }
      });
      candidateId = upsertResult?.candidateId || null;
    } catch (error) {
      candidateId = await this.#resolveCandidateId({ runId, jobKey, encryptUid });
    }

    const synced = await this.#syncAllThreadMessages({
      runId, jobKey, encryptUid, candidateId,
      candidateName: thread.name, messages
    });
    stats.messagesSynced += synced;

    // PRD §6.4.4：复聊阶段同样需要跑 4 层筛选 C/D —— 命中 unsuit 立刻点 chat 对话框 .btn-quxiao
    // 并标 guard_status='unsuitable'，下一轮该候选人会因 guard != 'active' 被过滤；不再继续生成
    // 复聊回复消耗模型与配额。复用 #applyResumeStageFilters 与 #processOneThread 等价。
    {
      const resumeProfile = buildResumePanelProfile({ resumePanel, fallbackName: thread.name });
      const skipped = await this.#applyResumeStageFilters({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        candidateId,
        candidateName: thread.name,
        threadId,
        resumePanel,
        resumeProfile,
        runner,
        unfitContext: 'chat_dialog',
        eventTypeSkip: 'rechat_resume_stage_skipped',
        eventTypeUnfitFailed: 'rechat_unfit_click_failed',
        eventIdPrefixSkip: `rechat-resume-stage-skip:${runId}:${threadId}`,
        eventIdPrefixGuard: `rechat-guard-unsuit:${runId}:${threadId}`,
        eventIdPrefixUnfitFail: `rechat-unfit-click-failed:${runId}:${threadId}`,
        stage: 'rechat',
        stats,
        // 复聊捞的旧会话:我方已回复过或已换到任一线索 → 主投筛选豁免(不反悔式淘汰)
        inboundExempt: messages.some((m) => m && m.from === 'me')
          || Boolean(collectedInfo.resume || collectedInfo.phone || collectedInfo.wechat)
      });
      if (skipped) {
        return false;
      }
    }

    // Count consecutive outbound messages
    const consecutiveOutbound = countConsecutiveOutbound(messages);
    if (consecutiveOutbound >= effectiveConsecutiveLimit) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `rechat-consecutive-skip:${runId}:${encryptUid}`,
        eventType: 'rechat_consecutive_skip',
        stage: 'rechat',
        message: `skipped ${thread.name}: ${consecutiveOutbound} consecutive outbound messages without reply`,
        payload: { encryptUid, candidateName: thread.name, consecutiveOutbound, threshold: effectiveConsecutiveLimit }
      });
      return false;
    }

    // Step 6: Determine last message read status
    const lastOutboundMsg = findLastOutboundMessage(messages);
    const lastReadStatus = lastOutboundMsg?.readStatus || '';

    // Step 7: Determine missing required info for prompt context
    // 用 interactionTypes 派生出来的 rechatRequiredInfo,确保 LLM 拿到
    // 的"缺什么"跟实际要追的目标(微信/电话/简历)一致。
    const missingInfo = getMissingRequiredInfo(collectedInfo, rechatRequiredInfo);

    // Step 8: Generate re-chat message via LLM。
    // 本轮已随引导图片发出固定话术时,按用户配置跳过复聊 AI 文案(该轮只发图片+固定话术)。
    let decision;
    if (rechatCaptionSent) {
      decision = { action: 'skip', replyText: '', reason: 'fixed_caption_sent' };
      await this.#recordEvent(runId, {
        eventId: `rechat-fixed-caption-skip-reply:${runId}:${encryptUid}`,
        eventType: 'candidate_no_reply_needed',
        stage: 'rechat',
        message: `skip rechat AI reply for ${thread.name}: fixed caption already sent with image this turn`,
        payload: { encryptUid, candidateName: thread.name, reason: 'fixed_caption_sent' }
      });
    } else {
      try {
        decision = await this.#decideRechatReply({
          jobContext,
          candidateName: thread.name,
          recentMessages: messages.slice(-10).map((m) =>
            `${m.from === 'me' ? '我' : thread.name || '对方'}：${m.text}`
          ).join('\n'),
          consecutiveOutbound,
          lastReadStatus,
          missingInfo
        });
      } catch (error) {
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `rechat-llm-error:${runId}:${encryptUid}`,
          eventType: 'rechat_error',
          stage: 'rechat',
          message: `rechat llm decision failed: ${error.message}`,
          payload: { error: error.message, encryptUid }
        });
        return false;
      }
    }

    await this.#recordEvent(runId, {
      eventId: `rechat-llm:${runId}:${encryptUid}`,
      eventType: 'candidate_evaluated',
      stage: 'rechat',
      message: `rechat LLM ${decision.action}: ${thread.name} ${decision.reason}`,
      payload: {
        encryptUid, candidateName: thread.name,
        action: decision.action, reason: decision.reason,
        replyText: decision.replyText || '',
        consecutiveOutbound, lastReadStatus, missingInfo
      }
    });

    if (decision.action === 'skip' || !decision.replyText) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `rechat-skipped:${runId}:${encryptUid}`,
        eventType: 'candidate_skipped',
        stage: 'rechat',
        message: `rechat skipped: ${decision.reason || (decision.replyText ? 'unknown' : 'empty_reply')}`,
        payload: {
          encryptUid,
          candidateName: thread.name,
          reason: decision.reason || null,
          action: decision.action,
          hasReplyText: Boolean(decision.replyText)
        }
      });
      return false;
    }

    // Step 8: Send the re-chat message
    const sent = await this.#executeSendMessage({
      runId, jobKey, encryptUid,
      candidateName: thread.name, candidateId,
      text: decision.replyText, stats, runner
    });

    // Step 9: Execute configured interaction types after rechat reply.
    // BOSS protocol buttons such as "索要简历/换电话/换微信" are only useful after
    // the candidate has actually engaged. For pure one-sided rechat nudges, the
    // platform keeps these buttons unavailable (for example "双方回复后可用"), so
    // clicking them only creates noisy warnings and unnatural behavior.
    if (sent) {
      const pendingInteractionTypes = interactionTypes.filter((actionType) => {
        if (actionType === 'request_resume') return !collectedInfo.resume;
        if (actionType === 'exchange_phone') return !collectedInfo.phone;
        if (actionType === 'exchange_wechat') return !collectedInfo.wechat;
        return false;
      });
      const hasCandidateEngagement = hasCandidateInboundMessage(messages)
        || Boolean(collectedInfo.resume || collectedInfo.phone || collectedInfo.wechat);

      if (pendingInteractionTypes.length > 0 && !hasCandidateEngagement) {
        await this.#recordEvent(runId, {
          eventId: `rechat-interactions-skip-no-candidate-reply:${runId}:${encryptUid}`,
          eventType: 'rechat_interactions_skipped_no_candidate_reply',
          stage: 'rechat',
          message: `skipped BOSS protocol buttons for ${thread.name}: candidate has not replied yet`,
          payload: {
            encryptUid,
            candidateName: thread.name,
            pendingInteractionTypes,
            consecutiveOutbound,
            lastReadStatus
          }
        });
        return sent;
      }

      const hasResumeRequest = interactionTypes.includes('request_resume');
      if (hasResumeRequest && !collectedInfo.resume) {
        const resumeRequestResult = await this.#requestResumeWhenReady({
          runId,
          jobKey,
          jobContext,
          encryptUid,
          sourceChannelId,
          resumePanel,
          candidateName: thread.name,
          candidateId,
          replyText: '',
          allowWarmupReply: false,
          stats,
          runner
        });
        if (resumeRequestResult?.resumeUnfit) {
          return sent;
        }
      }
      const extraTypes = interactionTypes.filter((t) => t !== 'request_resume');
      for (let ei = 0; ei < extraTypes.length; ei++) {
        const actionType = extraTypes[ei];
        const alreadyCollected =
          (actionType === 'exchange_phone' && collectedInfo.phone) ||
          (actionType === 'exchange_wechat' && collectedInfo.wechat);
        if (alreadyCollected) continue;

        const actionGap = buildHumanizedInteractionDelay({
          min: this.threadDelayMin,
          max: this.threadDelayMax
        });
        await this.sleep(actionGap);
        await this.#executeExchangeAction({
          runId, jobKey, encryptUid,
          candidateName: thread.name, candidateId,
          actionType, stats, runner
        });
      }
    }

    return sent;
  }

  async #loadStoredContactInfo({ runId, encryptUid, candidateId = null, jobKey = null }) {
    const empty = { phone: false, wechat: false, phoneValue: '', wechatValue: '' };
    if (!encryptUid || typeof this.agentService?.findJobCandidateContact !== 'function') {
      return empty;
    }

    try {
      const contact = await this.agentService.findJobCandidateContact({
        candidateId,
        bossEncryptGeekId: encryptUid,
        jobKey,
        runId,
        bossAccountId: this.runBossAccountById.get(Number(runId)) ?? null
      });
      const phoneValue = normalizeContactValue(contact?.phone, 'phone');
      const wechatValue = normalizeContactValue(contact?.wechat, 'wechat');
      return {
        phone: Boolean(phoneValue),
        wechat: Boolean(wechatValue),
        phoneValue,
        wechatValue,
        phoneSource: phoneValue ? 'database' : '',
        wechatSource: wechatValue ? 'database' : ''
      };
    } catch (_) {
      return empty;
    }
  }

  async #inspectContactInfo({ runId, encryptUid, candidateId = null, jobKey = null, runner }) {
    const stored = await this.#loadStoredContactInfo({ runId, encryptUid, candidateId, jobKey });
    const contactInfo = {
      phone: Boolean(stored.phone),
      wechat: Boolean(stored.wechat),
      phoneValue: stored.phoneValue || '',
      wechatValue: stored.wechatValue || '',
      phoneSource: stored.phoneSource || '',
      wechatSource: stored.wechatSource || ''
    };
    const persistableContactInfo = {
      phone: false,
      wechat: false,
      phoneValue: '',
      wechatValue: '',
      phoneSource: '',
      wechatSource: ''
    };

    let exchangeState = null;
    try {
      exchangeState = await runner.inspectContactExchangeState({ runId });
    } catch (_) {
      exchangeState = null;
    }

    const mergeVisibleContact = (type, state) => {
      const valueKey = `${type}Value`;
      const sourceKey = `${type}Source`;
      const value = normalizeContactValue(state?.value, type);
      const source = state?.valueSource || state?.source || (state?.collected ? 'boss_ui' : '');
      if (!contactInfo[type] && state?.collected) {
        contactInfo[type] = true;
        contactInfo[valueKey] = value;
        contactInfo[sourceKey] = source;
        persistableContactInfo[type] = true;
        persistableContactInfo[valueKey] = value;
        persistableContactInfo[sourceKey] = source;
      }
    };

    mergeVisibleContact('phone', exchangeState?.phone);
    mergeVisibleContact('wechat', exchangeState?.wechat);

    return { contactInfo, persistableContactInfo };
  }

  async #inspectRequiredInfoState({ runId, encryptUid, jobKey = null, runner }) {
    const collectedInfo = { resume: false, phone: false, wechat: false, phoneValue: '', wechatValue: '' };

    try {
      const attachmentState = await runner.inspectAttachmentState({ runId });
      collectedInfo.resume = Boolean(attachmentState?.present && attachmentState?.buttonEnabled);
    } catch (_) {
      // Non-fatal
    }

    const contactState = await this.#inspectContactInfo({ runId, encryptUid, jobKey, runner });
    Object.assign(collectedInfo, contactState.contactInfo);

    return {
      collectedInfo,
      persistableContactInfo: contactState.persistableContactInfo
    };
  }

  async #fetchExchangedContactValue({ runId, contactType, expectedUid, runner }) {
    if (typeof runner?.inspectExchangedContactValue !== 'function') return '';
    try {
      const result = await runner.inspectExchangedContactValue({ runId, contactType, expectedUid });
      return normalizeContactValue(result?.value, contactType);
    } catch (_) {
      return '';
    }
  }

  // unknown-encryptJobId 的 drain thread 专用:只把已交换到的手机号/微信按
  // bossEncryptGeekId 落 people 表(recordPersonContact 不需要 jobKey/candidateId)。
  // 不写 candidate_actions、不推 Portal —— 那些是 job 维度动作,job 未知时不做,
  // 避免 :649 注释所述的「用错 jobContext 污染数据」。纯尽力而为,任何失败都吞掉。
  async #persistContactForUnknownJobThread({ runId, encryptUid, candidateName, runner }) {
    if (!encryptUid) return;
    if (typeof this.agentService.recordPersonContact !== 'function') return;

    let exchangeState = null;
    try {
      exchangeState = await runner.inspectContactExchangeState({ runId });
    } catch (_) {
      return;
    }

    let phoneValue = exchangeState?.phone?.collected
      ? normalizeContactValue(exchangeState.phone.value, 'phone')
      : '';
    let wechatValue = exchangeState?.wechat?.collected
      ? normalizeContactValue(exchangeState.wechat.value, 'wechat')
      : '';
    // collected=true 但号码没直接渲染在会话卡里(藏在「查看电话 / 查看微信」按钮后)时 value 为空
    // —— 用 #fetchExchangedContactValue 补取(纯读值,不写 candidate_actions / 不推 Portal / 不碰 job)。
    // 这正是词蒽型「已交换但号码不在当前卡片」的场景,不补取就仍会静默漏号。
    if (exchangeState?.phone?.collected && !phoneValue) {
      phoneValue = await this.#fetchExchangedContactValue({ runId, contactType: 'phone', expectedUid: encryptUid, runner });
    }
    if (exchangeState?.wechat?.collected && !wechatValue) {
      wechatValue = await this.#fetchExchangedContactValue({ runId, contactType: 'wechat', expectedUid: encryptUid, runner });
    }
    if (!phoneValue && !wechatValue) return;

    try {
      const persistResult = await this.agentService.recordPersonContact({
        bossEncryptGeekId: encryptUid,
        phone: phoneValue || undefined,
        wechat: wechatValue || undefined,
        occurredAt: new Date().toISOString(),
        runId,
        bossAccountId: this.runBossAccountById.get(Number(runId)) ?? null
      });
      // recordPersonContact 是纯 UPDATE:people 里还没有这个 geek(unknown-job 从未建档)时会
      // person_not_found、号码没真正落库。别在这种情况谎报 persisted 成功,改记一条可排查的事件。
      if (persistResult && persistResult.ok === false) {
        await this.#recordEvent(runId, {
          eventId: `followup-loop-unknown-job-contact-nolanding:${runId}:${encryptUid}`,
          eventType: 'inbox_drain_unknown_job_contact_not_landed',
          stage: 'followup_loop',
          message: `exchanged contact read but not landed (${persistResult?.reason || 'person_missing'}) for ${candidateName || encryptUid}`,
          payload: { encryptUid, candidateName, reason: persistResult?.reason || 'person_not_found' }
        });
        return;
      }
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unknown-job-contact:${runId}:${encryptUid}`,
        eventType: 'inbox_drain_unknown_job_contact_persisted',
        stage: 'followup_loop',
        message: `persisted exchanged contact for unknown-job thread ${candidateName || encryptUid}`,
        payload: {
          encryptUid,
          candidateName,
          hasPhone: Boolean(phoneValue),
          hasWechat: Boolean(wechatValue)
        }
      });
    } catch (_) {
      // Non-fatal: contact persistence for unknown-job thread is best-effort.
    }
  }

  async #persistExchangedContacts({
    runId,
    jobKey,
    jobContext = null,
    encryptUid,
    sourceChannelId = '',
    resumePanel = null,
    candidateId,
    candidateName,
    collectedInfo,
    runner,
    stage = 'followup_loop',
    suppressExternalEffects = false,
    requireActionPersistence = false
  }) {
    if (!encryptUid) return { captionSent: false };
    const hasPhoneCollected = Boolean(collectedInfo?.phone);
    const hasWechatCollected = Boolean(collectedInfo?.wechat);
    if (!hasPhoneCollected && !hasWechatCollected) return { captionSent: false };

    let phoneValue = normalizeContactValue(collectedInfo?.phoneValue, 'phone');
    let wechatValue = normalizeContactValue(collectedInfo?.wechatValue, 'wechat');
    const phoneSource = collectedInfo?.phoneSource || 'deterministic_loop';
    const wechatSource = collectedInfo?.wechatSource || 'deterministic_loop';

    if (hasPhoneCollected && !phoneValue) {
      phoneValue = await this.#fetchExchangedContactValue({ runId, contactType: 'phone', expectedUid: encryptUid, runner });
    }
    if (hasWechatCollected && !wechatValue) {
      wechatValue = await this.#fetchExchangedContactValue({ runId, contactType: 'wechat', expectedUid: encryptUid, runner });
    }

    if (!phoneValue && !wechatValue) return { captionSent: false, persisted: false, phoneValue: '', wechatValue: '' };

    const phoneAlreadyHandled = phoneValue
      ? this.#hasContactPersistedThisRun(runId, jobKey, encryptUid, 'phone', phoneValue)
      : true;
    const wechatAlreadyHandled = wechatValue
      ? this.#hasContactPersistedThisRun(runId, jobKey, encryptUid, 'wechat', wechatValue)
      : true;
    if (phoneAlreadyHandled && wechatAlreadyHandled) {
      return { captionSent: false, persisted: false, duplicate: true, phoneValue, wechatValue };
    }

    try {
      const persistResult = typeof this.agentService.recordPersonContact === 'function'
        ? await this.agentService.recordPersonContact({
          bossEncryptGeekId: encryptUid,
          phone: phoneValue || undefined,
          wechat: wechatValue || undefined,
          occurredAt: new Date().toISOString(),
          runId,
          bossAccountId: this.runBossAccountById.get(Number(runId)) ?? null
        })
        : null;

      if (requireActionPersistence && persistResult?.ok !== true) {
        throw new Error(`contact_person_persist_failed:${persistResult?.reason || 'unknown'}`);
      }

      let shouldPushPortalContact = false;
      let phoneActionPersisted = !phoneValue;
      let wechatActionPersisted = !wechatValue;
      if (phoneValue) {
        const phoneActionResult = await this.#recordContactActionSafe({
          runId,
          candidateId,
          encryptUid,
          jobKey,
          actionType: 'exchange_phone_collected',
          candidateName,
          value: phoneValue,
          source: phoneSource,
          persistResult,
          stage
        });
        phoneActionPersisted = phoneActionResult.ok;
        if (requireActionPersistence && !phoneActionPersisted) {
          throw new Error('contact_phone_action_persist_failed');
        }
        if (phoneActionResult.created) shouldPushPortalContact = true;
      }
      if (wechatValue) {
        const wechatActionResult = await this.#recordContactActionSafe({
          runId,
          candidateId,
          encryptUid,
          jobKey,
          actionType: 'exchange_wechat_collected',
          candidateName,
          value: wechatValue,
          source: wechatSource,
          persistResult,
          stage
        });
        wechatActionPersisted = wechatActionResult.ok;
        if (requireActionPersistence && !wechatActionPersisted) {
          throw new Error('contact_wechat_action_persist_failed');
        }
        if (wechatActionResult.created) shouldPushPortalContact = true;
      }

      if (phoneValue) {
        this.#markContactPersistedThisRun(runId, jobKey, encryptUid, 'phone', phoneValue);
      }
      if (wechatValue) {
        this.#markContactPersistedThisRun(runId, jobKey, encryptUid, 'wechat', wechatValue);
      }

      // Async push contact info to external platform (fire-and-forget)。
      // 两条链路并行:智聊老接口仍走 #asyncPushFollowupUpdate;portal 改走
      // /open/sourcing-events 的 contact_collected,portal 内部会自动 fanout 到
      // intake 完成 candidate + application 建档。Portal 推送只在本次新记录到联系方式
      // action 时触发;如果 candidate_actions dedupe 命中,说明这是历史已收集联系方式,
      // 不再重复 POST Portal。
      if (!suppressExternalEffects && (phoneValue || wechatValue)) {
        const candidateSourceType = await this.#resolveCandidateSourceType({
          runId,
          candidateId,
          jobKey,
          bossEncryptGeekId: encryptUid
        });
        this.#asyncPushFollowupUpdate({
          runId,
          jobContext,
          bossEncryptGeekId: encryptUid,
          sourceChannelId,
          bossConversationId: sourceChannelId,
          resumePanel,
          candidateName,
          phone: phoneValue || '',
          wechat: wechatValue || '',
          candidateSourceType,
          scene: phoneValue && wechatValue ? 'contact_both' : (phoneValue ? 'contact_phone' : 'contact_wechat'),
          stage
        });
        if (shouldPushPortalContact) {
          this.#asyncPushPortalContactCollected({
            runId,
            jobContext,
            bossEncryptGeekId: encryptUid,
            sourceChannelId,
            bossConversationId: sourceChannelId,
            resumePanel,
            candidateName,
            phone: phoneValue || '',
            wechat: wechatValue || '',
            candidateSourceType,
            stage
          });
        }
      }

      const sendResult = suppressExternalEffects
        ? { captionSent: false }
        : await this.#sendFollowupImageAfterContact({
          runId,
          jobKey,
          jobContext,
          encryptUid,
          candidateId,
          candidateName,
          phoneValue,
          wechatValue,
          runner,
          stage
        });
      return {
        captionSent: Boolean(sendResult?.captionSent),
        persisted: Boolean(phoneValue || wechatValue),
        phonePersisted: Boolean(phoneValue && phoneActionPersisted),
        wechatPersisted: Boolean(wechatValue && wechatActionPersisted),
        phoneValue,
        wechatValue
      };
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `contact-persist-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage,
        message: `persist exchanged contact failed: ${error.message}`,
        payload: { encryptUid, candidateName, error: error.message }
      });
      if (requireActionPersistence) throw error;
      return { captionSent: false, persisted: false, phoneValue: '', wechatValue: '' };
    }
  }

  async #sendFollowupImageAfterContact({
    runId,
    jobKey,
    jobContext = null,
    encryptUid,
    candidateId,
    candidateName,
    phoneValue,
    wechatValue,
    resumeValue = '',
    runner,
    stage
  }) {
    const collectedTypes = [
      ...(resumeValue ? ['resume'] : []),
      ...(phoneValue ? ['phone'] : []),
      ...(wechatValue ? ['wechat'] : [])
    ];
    if (!this.followupImageService || !jobKey || !encryptUid || collectedTypes.length === 0) {
      return { captionSent: false };
    }

    // 按岗位配置的触发条件过滤:本次拿到的信息类型命中配置才发图。
    // 未配置时沿用历史默认 phone/wechat(简历触发是新增项,需显式勾选)。
    const sendTriggers = resolveFollowupImageSendTriggers(jobContext);
    if (!collectedTypes.some((type) => sendTriggers.includes(type))) {
      return { captionSent: false };
    }

    // 账号维度:jobKey 现为账号内唯一(同 jobKey 可跨账号各存一份),followup_image 配置与
    // 发送台账(followup_image_sends 唯一键含 boss_account_id)都必须落到本 run 归属账号。
    const bossAccountId = this.runBossAccountById.get(Number(runId)) ?? null;

    // 候选人来源(主搜/主投)→ 决定发哪套引导图片与固定话术;
    // both→主搜,unknown/查不到→null(=按未配置兜底:不发图、不发话术)。
    // 优先用 candidateId 直查(账号隔离);缺 candidateId 时退回 geekId+jobKey 查并按账号过滤。
    let sourceType = null;
    try {
      const rawSourceType = candidateId
        ? await this.agentService.findCandidateSourceTypeById(candidateId)
        : (await this.agentService.findLatestCandidateByGeekId(encryptUid, jobKey, bossAccountId))?.candidateSourceType;
      sourceType = normalizeFollowupSourceType(rawSourceType);
    } catch (_) {
      sourceType = null;
    }
    const caption = resolveFollowupCaptionForSource(jobContext, sourceType);

    let image = null;
    try {
      image = await this.followupImageService.getImageForJobKey(jobKey, { bossAccountId, sourceType });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-image-metadata-error:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image metadata lookup failed: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, error: error.message }
      });
      // 取图失败不阻塞固定话术:image 维持 null,后面若配了 caption 仍会发。
    }

    // 既没配图也没配话术 → 本次没有可发的跟进内容。
    if (!image && !caption) {
      await this.#recordEvent(runId, {
        eventId: `followup-image-skip-no-image:${runId}:${encryptUid}`,
        eventType: 'followup_image_skipped_no_image',
        stage,
        message: `no followup image/caption configured for ${candidateName || encryptUid}`,
        payload: {
          jobKey,
          bossEncryptGeekId: encryptUid,
          candidateName,
          collectedTypes,
          sourceType
        }
      });
      return { captionSent: false };
    }

    let claim;
    try {
      claim = await this.followupImageService.claimSend({
        jobKey,
        bossEncryptGeekId: encryptUid,
        jobCandidateId: candidateId || null,
        imageSha256: image?.sha256 || null,
        bossAccountId
      });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-image-claim-error:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image send claim failed: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, error: error.message }
      });
      return { captionSent: false };
    }
    if (!claim.claimed) {
      const eventType = claim.reason === 'sent' || claim.reason === 'unknown_after_click'
        ? 'followup_image_skipped_duplicate'
        : 'followup_image_skipped_in_progress';
      await this.#recordEvent(runId, {
        eventId: `${eventType}:${runId}:${encryptUid}`,
        eventType,
        stage,
        message: `followup image send skipped (${claim.reason || 'claim_conflict'}) for ${candidateName || encryptUid}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, reason: claim.reason || 'claim_conflict' }
      });
      return { captionSent: false };
    }

    // 1) 发引导图片(配了图才发);终态(sent/unknown/failed)由发图逻辑负责。
    let imageDelivery = null;
    if (image) {
      imageDelivery = await this.#deliverFollowupImage({
        runId, jobKey, encryptUid, candidateName, candidateId, image, claim, bossAccountId, stage, runner
      });
    }

    // 2) 随图补发固定话术(配了话术才发);只配话术、没配图时由话术结果决定 claim 终态。
    // 若图片失败但固定话术成功,把本次 claim 改成终态 sent,避免下一轮重抢后重复发送固定话术。
    let captionSent = false;
    if (caption) {
      captionSent = await this.#deliverFollowupCaption({
        runId, jobKey, encryptUid, candidateName, candidateId, caption, sourceType, stage, runner
      });
      if (!image) {
        if (captionSent) {
          await this.followupImageService.markSent({
            jobKey, bossEncryptGeekId: encryptUid, claimToken: claim.claimToken,
            resultPayload: { captionOnly: true }, bossAccountId
          }).catch(() => null);
        } else {
          await this.followupImageService.markFailed({
            jobKey, bossEncryptGeekId: encryptUid, claimToken: claim.claimToken,
            resultPayload: { captionOnly: true }, lastError: 'caption_send_failed', bossAccountId
          }).catch(() => null);
        }
      } else if (captionSent && imageDelivery?.status === 'failed') {
        await this.followupImageService.markSent({
          jobKey,
          bossEncryptGeekId: encryptUid,
          claimToken: claim.claimToken,
          resultPayload: {
            captionSent: true,
            imageStatus: 'failed',
            imageResult: imageDelivery.resultPayload || null,
            imageError: imageDelivery.lastError || null
          },
          bossAccountId
        }).catch(() => null);
      }
    }
    // captionSent=true 时,调用方(#processOneThread)据此跳过本轮 Step10/11 的模型对话回复。
    return { captionSent };
  }

  // 发引导图片:沿用原有发图 + 台账(markSent/Unknown/Failed)逻辑,从 #sendFollowupImageAfterContact 抽出,
  // 以便发完图后还能继续补发固定话术(原先各分支直接 return 会吃掉后续话术)。
  // 返回图片发送状态,供固定话术成功时处理「图片失败但话术已发」的终态去重。
  async #deliverFollowupImage({ runId, jobKey, encryptUid, candidateName, candidateId, image, claim, bossAccountId, stage, runner }) {
    let imagePath = '';
    try {
      imagePath = this.followupImageService.resolveImagePath(image);
      const sendResult = await runner.sendChatImage({ runId, imagePath });
      const payload = {
        jobKey,
        bossEncryptGeekId: encryptUid,
        candidateName,
        candidateId,
        imageSha256: image.sha256 || null,
        result: sendResult
      };

      if (sendResult?.sent && sendResult?.verified) {
        await this.followupImageService.markSent({
          jobKey,
          bossEncryptGeekId: encryptUid,
          claimToken: claim.claimToken,
          resultPayload: sendResult,
          bossAccountId
        });
        await this.#recordFollowupImageActionSafe({
          runId,
          candidateId,
          encryptUid,
          jobKey,
          actionType: 'followup_image_sent',
          payload,
          stage
        });
        return { status: 'sent', resultPayload: sendResult };
      }

      // editorStillHasImage=图片发送后仍卡在输入框,是「确证没发出」而非「点了但不确定」。
      // 只有真·不确定(editor 已动、无法从消息流确认收讫)才进终态 unknown_after_click;
      // 确证没发出的走下方 markFailed 让它可被重新抢单重试,不再永久沉底。
      if ((sendResult?.sent || sendResult?.clickedSend) && !sendResult?.editorStillHasImage) {
        await this.followupImageService.markUnknownAfterClick({
          jobKey,
          bossEncryptGeekId: encryptUid,
          claimToken: claim.claimToken,
          resultPayload: sendResult,
          lastError: sendResult?.reason || 'clicked_but_unverified',
          bossAccountId
        });
        await this.#recordFollowupImageActionSafe({
          runId,
          candidateId,
          encryptUid,
          jobKey,
          actionType: 'followup_image_unknown_after_click',
          payload,
          stage
        });
        return { status: 'unknown_after_click', resultPayload: sendResult, lastError: sendResult?.reason || 'clicked_but_unverified' };
      }

      const lastError = sendResult?.reason || 'not_sent';
      await this.followupImageService.markFailed({
        jobKey,
        bossEncryptGeekId: encryptUid,
        claimToken: claim.claimToken,
        resultPayload: sendResult,
        lastError,
        bossAccountId
      });
      await this.#recordEvent(runId, {
        eventId: `followup-image-failed:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image send failed for ${candidateName || encryptUid}: ${lastError}`,
        payload
      });
      return { status: 'failed', resultPayload: sendResult, lastError };
    } catch (error) {
      await this.followupImageService.markFailed({
        jobKey,
        bossEncryptGeekId: encryptUid,
        claimToken: claim.claimToken,
        resultPayload: { error: error.message, imagePath },
        lastError: error.message,
        bossAccountId
      }).catch(() => null);
      await this.#recordEvent(runId, {
        eventId: `followup-image-error:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image send error for ${candidateName || encryptUid}: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, candidateId, error: error.message }
      });
      return { status: 'failed', resultPayload: { error: error.message, imagePath }, lastError: error.message };
    }
  }

  // 发固定话术:拿到联系方式后随引导图片一起推送的固定文本(主搜/主投各一段),不走模型。
  // 返回是否成功发出(供「只配话术、没配图」时决定 claim 终态)。
  //
  // 注:本路径**不**过 #executeSendMessage 的站外引流禁语闸,这是有意为之——固定话术是
  // 运营在配置里显式写死、且在**拿到联系方式之后**推送的引导文案(如"加个微信发您岗位
  // 详情"),属既定业务流程。禁语闸只管模型不可预测的自发引流;若连运营显式配的话术也
  // 拦,等于系统悄悄推翻运营配置(且会砍掉现有测试 followup-loop-service.test.js:3443)。若运营需
  // 对固定话术也做合规校验,应在**配置保存入口**校验,而非在发送时静默拦截。
  async #deliverFollowupCaption({ runId, jobKey, encryptUid, candidateName, candidateId, caption, sourceType, stage, runner }) {
    try {
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats: {},
        phase: 'before_followup_caption'
      });
      const sendResult = await runner.sendChatMessage({ runId, text: caption });
      const ok = sendResult?.sent === true && sendResult?.verified === true;
      if (ok) {
        await this.agentService.recordMessage({
          runId,
          candidateId,
          eventId: `followup-caption:${runId}:${encryptUid}`,
          occurredAt: new Date().toISOString(),
          jobKey,
          bossEncryptGeekId: encryptUid,
          bossMessageId: `auto:${runId}:caption:${new Date().toISOString()}`,
          direction: 'outbound',
          messageType: 'text',
          contentText: caption
        }).catch(() => null);
      }
      await this.#recordEvent(runId, {
        eventId: `followup-caption-${ok ? 'sent' : 'failed'}:${runId}:${encryptUid}`,
        eventType: ok ? 'followup_caption_sent' : 'followup_caption_failed',
        stage,
        message: ok
          ? `followup caption sent to ${candidateName || encryptUid}`
          : `followup caption send failed for ${candidateName || encryptUid}: ${sendResult?.reason || sendResult?.method || 'unverified'}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, candidateId, sourceType, captionLength: caption.length, result: sendResult }
      });
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats: {},
        phase: 'after_followup_caption'
      });
      return ok;
    } catch (error) {
      if (isAuthBlockedReason(error?.reason || error?.message)) throw error;
      await this.#recordEvent(runId, {
        eventId: `followup-caption-error:${runId}:${encryptUid}`,
        eventType: 'followup_caption_failed',
        stage,
        message: `followup caption send error for ${candidateName || encryptUid}: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, candidateId, sourceType, error: error.message }
      });
      return false;
    }
  }

  async #recordFollowupImageActionSafe({ runId, candidateId, encryptUid, jobKey, actionType, payload, stage }) {
    try {
      if (candidateId) {
        await this.agentService.recordAction({
          runId,
          candidateId,
          eventId: `${actionType}:${runId}:${encryptUid}`,
          occurredAt: new Date().toISOString(),
          actionType,
          dedupeKey: `${actionType}:${candidateId || jobKey}:${encryptUid}`,
          jobKey,
          bossEncryptGeekId: encryptUid,
          payload
        });
      }
    } catch (_) {
      // Non-fatal: action recording is best-effort.
    }
    await this.#recordEvent(runId, {
      eventId: `${actionType}-event:${runId}:${encryptUid}`,
      eventType: actionType,
      stage,
      message: actionType === 'followup_image_sent'
        ? `followup image sent to ${payload.candidateName || encryptUid}`
        : `followup image clicked but unverified for ${payload.candidateName || encryptUid}`,
      payload
    });
  }

  async #recordContactActionSafe({ runId, candidateId, encryptUid, jobKey, actionType, candidateName, value, source, persistResult, stage }) {
    let actionResult = null;
    try {
      actionResult = await this.agentService.recordAction({
        runId,
        candidateId,
        eventId: `${actionType}:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        actionType,
        dedupeKey: `${actionType}:${candidateId || jobKey || runId}:${encryptUid}`,
        jobKey,
        bossEncryptGeekId: encryptUid,
        payload: {
          candidateName,
          value,
          persisted: Boolean(persistResult?.ok),
          source: source || 'deterministic_loop'
        }
      });
    } catch (_) {
      // Non-fatal: action recording is best-effort.
    }
    await this.#recordEvent(runId, {
      eventId: `${actionType}-event:${runId}:${encryptUid}`,
      eventType: actionType,
      stage,
      message: `${actionType === 'exchange_phone_collected' ? '手机号' : '微信号'} collected from ${candidateName}`,
      payload: {
        encryptUid,
        candidateName,
        contactType: actionType === 'exchange_phone_collected' ? 'phone' : 'wechat',
        hasValue: Boolean(value),
        source: source || 'deterministic_loop',
        persisted: Boolean(persistResult?.ok)
      }
    });
    return {
      ok: Boolean(actionResult?.ok),
      actionId: actionResult?.actionId || null,
      duplicated: actionResult?.duplicated === true,
      created: Boolean(actionResult) && actionResult?.duplicated !== true
    };
  }

  // 新流程下 LLM 只负责生成回复文本,不再决定 action(skip/reply/request_resume)。
  // 代码先算出 collected(已收集)与 missing(还要点的 BOSS 交互),把信息塞进 prompt:
  //   - missing.length > 0 → 让 LLM 写一句引导候选人补 missing 项的回复(代码随后会
  //     点对应的 BOSS 按钮,LLM 的文本只用来"软化"接下来的交互动作)
  //   - missing.length === 0 → 先让 LLM 按「回复规则」判是否无需回复(信息齐全 + 候选人
  //     只回了纯回应词时返回 noReplyNeeded:true、replyText 留空);确需回复才写一句
  //     "信息齐全,等后续通知"风格的礼貌句。此时代码都不会再点任何 BOSS 操作。
  //     ⚠️ 纯回应词这一确定性场景已在 #processOneThread 的 Step 9.5 做了本地硬兜底
  //     (isPureAcknowledgement),根本不会走到这里;此处的 LLM 判定是模糊场景的补充。
  // 返回:{ replyText, reason, requirementEvidence, noReplyNeeded }
  async #generateReplyForActions({ jobContext, candidateName, recentMessages, collected, missing }) {
    const systemPrompt = [
      '你是一个招聘顾问，正在 BOSS 直聘上跟进候选人的聊天回复。',
      '代码已经决定了下一步要不要点击"索要简历/换电话/换微信"按钮，你只负责生成那段口语化的中文回复文本。只输出纯 JSON。'
    ].join('\n');

    const missingLabelMap = { request_resume: '简历', exchange_phone: '电话', exchange_wechat: '微信' };
    const missingLabels = (missing || []).map((t) => missingLabelMap[t] || t).filter(Boolean);
    const collectedLabels = [];
    if (collected?.resume) collectedLabels.push('简历');
    if (collected?.phone) collectedLabels.push('电话');
    if (collected?.wechat) collectedLabels.push('微信');

    const guidanceLines = [];
    if (missingLabels.length > 0) {
      guidanceLines.push(`代码随后会自动点击"索要 ${missingLabels.join(' / ')}"。你的回复要自然铺垫这个动作,不要让候选人感到被流程化追问。`);
      guidanceLines.push('不要在回复里再次重复索要(BOSS 按钮已经会带提示),你只是把对话气氛接续上,简单介绍 / 推进一步即可。');
    } else {
      guidanceLines.push('信息已齐全,本轮不再点任何 BOSS 交互。先判断是否需要回复:若所需信息均已收集齐全、且候选人最近一条只是「好的 / 嗯嗯 / 谢谢 / 收到」之类纯回应词(没有新的问题或诉求),即属于「无需回复」,请返回 {"noReplyNeeded":true,"replyText":"","reason":"信息齐全且候选人已回应,无需回复"},不要硬凑收尾句;只有确需回复时,才给一句得体的告知(如"信息我都收到了,后续有进展会主动联系")收尾,不要再追问。');
    }

    const userPrompt = [
      `## 岗位：${jobContext.jobName || '未知'}`,
      jobContext.city ? `工作地点：${jobContext.city}` : '',
      jobContext.salary ? `薪资范围：${jobContext.salary}` : '',
      jobContext.jdText ? `岗位说明：${String(jobContext.jdText).slice(0, 200)}` : '',
      jobContext.customRequirement ? `## 岗位附加要求（内部参考）\n${jobContext.customRequirement}` : '',
      jobContext.enterpriseKnowledge ? `## 企业知识库\n${jobContext.enterpriseKnowledge}` : '',
      jobContext.replyRulePrompt ? `## 回复规则（必须严格遵守，优先级高于下面的通用要求）\n${jobContext.replyRulePrompt}` : '',
      `## 候选人：${candidateName}`,
      '',
      '## 最近对话',
      recentMessages,
      '',
      '## 已收集到的信息',
      collectedLabels.length > 0 ? collectedLabels.join('、') : '(暂无)',
      '',
      '## 本轮代码即将执行的 BOSS 操作',
      missingLabels.length > 0 ? `点击索要：${missingLabels.join('、')}` : '不点任何按钮(等候选人后续动作)',
      '',
      '## 回复要求',
      ...guidanceLines.map((l) => `- ${l}`),
      '- 回复必须使用 BOSS直聘聊天口吻，像真人招聘顾问即时沟通，不要写成正式邮件、分析报告或客服话术。',
      '- 优先短句、口语化、自然推进沟通，避免过度包装和空泛赞美。',
      '- 避免“从您的表达来看”“匹配度”“沟通意愿较强”“初步评估”“综合判断”等 AI/书面分析腔。',
      '- 除非候选人明确追问，不要上来重复“岗位还在招聘中”“感谢关注”等模板化开场。',
      '- 只能使用上面明确提供的岗位信息；如果缺少地点、薪资、班次等信息，就不要写。',
      '- 岗位附加要求仅用于内部判断回复策略，不要机械复述给候选人。',
      '- 若附加要求属于内部筛选口径或不适合直接对外表达，回复时要转化为自然、合规的话术，或避免直接提及。',
      '- requirementEvidence 用 1-3 条短句说明依据(经验、活跃度、附加要求、对话信号等)。',
      '- 禁止输出`[工作地点]`、`[薪资]`这类占位符，也不要自行脑补未提供的信息。',
      '- 永远不要主动提及"知识库""配置""我没有相关资料""暂未配置"等系统/内部用语；信息不足时按招聘顾问口吻自然带过或转交人工。',
      '- 如果候选人明确提出某项硬性条件（如必须双休、最低薪资、不出差等），先严格对照本岗位「岗位附加要求」与岗位说明判断；不满足时在 reason 标注 "candidate_condition_unmet"，replyText 给一句不承诺的转交人工话术。',
      '- ⚠️ 对话历史里如果出现 BOSS 系统卡片文字(例如「想要和您交换微信」「想要和您交换电话」「想发送附件简历给您」「想与你交换联系方式」「拒绝同意」等),这些是 BOSS 协议卡片,系统已经在后台自动点击同意/拒绝按钮处理。replyText 里**严禁**回复"同意"/"同意交换"/"接受"/"好的同意"等协议性确认文字 —— 这只是聊天文本,不会触发 BOSS 真正的交换协议。该回复请聚焦于业务沟通本身(介绍岗位、了解候选人情况等)。',
      jobContext.replyRulePrompt ? '- 若按「回复规则」判断本条消息/该候选人无需回复，返回 {"noReplyNeeded":true,"replyText":"","reason":"命中的规则"}，不要硬编一条回复。典型无需回复场景:(1)候选人明确表达「不考虑/别打扰/放弃」等拒绝意图;(2)所需信息均已收集齐全、且候选人最近一条只是「好的/嗯嗯/谢谢/收到」之类纯回应词。' : '',
      '',
      '返回纯 JSON：{"replyText":"中文回复","reason":"简要说明你写这条回复的依据","requirementEvidence":["依据1","依据2"],"noReplyNeeded":false}'
    ].filter(Boolean).join('\n');

    const raw = await this.llmEvaluator.chat({ systemPrompt, userPrompt });
    return parseChatDecision(raw);
  }

  async #decideRechatReply({ jobContext, candidateName, recentMessages, consecutiveOutbound, lastReadStatus, missingInfo }) {
    const systemPrompt = [
      '你是一个招聘顾问，正在对沉默的候选人进行复聊。',
      '根据复聊策略生成一条复聊消息。只输出纯 JSON，不要添加任何解释文字。'
    ].join('\n');

    const roundNumber = consecutiveOutbound + 1;
    const missingInfoText = missingInfo.length > 0
      ? `当前缺失信息：${missingInfo.map((i) => ({ resume: '简历', phone: '手机号', wechat: '微信' }[i] || i)).join('、')}`
      : '所有目标信息均已收集';

    const readStatusGuide = lastReadStatus === '已读'
      ? '候选人已读但未回复：换一个角度介绍岗位亮点，重新吸引兴趣。'
      : '候选人尚未阅读消息（送达未读）：简短提醒，把消息"顶上去"即可。';

    const userPrompt = [
      `## 岗位：${jobContext.jobName || '未知'}`,
      jobContext.city ? `工作地点：${jobContext.city}` : '',
      jobContext.salary ? `薪资范围：${jobContext.salary}` : '',
      jobContext.jdText ? `岗位说明：${String(jobContext.jdText).slice(0, 200)}` : '',
      jobContext.customRequirement ? `## 岗位附加要求（内部参考）\n${jobContext.customRequirement}` : '',
      jobContext.enterpriseKnowledge ? `## 企业知识库\n${jobContext.enterpriseKnowledge}` : '',
      jobContext.replyRulePrompt ? `## 回复规则（必须严格遵守，优先级高于下面的通用要求）\n${jobContext.replyRulePrompt}` : '',
      `## 候选人：${candidateName}`,
      '',
      '## 最近对话',
      recentMessages,
      '',
      '## 复聊上下文',
      `当前是第 ${roundNumber} 次复聊（已连续发送 ${consecutiveOutbound} 条未获回复）`,
      `最后一条消息状态：${lastReadStatus || '未知'}`,
      missingInfoText,
      '',
      '## 复聊策略',
      readStatusGuide,
      roundNumber === 1
        ? '第1次复聊：可适当补充岗位亮点或换角度切入。'
        : '第2次复聊：降低门槛，直接邀请候选人提供缺失信息或简单回复。',
      missingInfo.length > 0 ? `引导方向：优先引导候选人提供${missingInfo.includes('resume') ? '简历' : missingInfo.map((i) => ({ phone: '电话', wechat: '微信' }[i] || i)).join('或')}。` : '',
      '',
      '## 要求',
      '- 使用 BOSS直聘聊天口吻，像真人招聘顾问即时沟通。',
      '- 优先短句、口语化。',
      '- 避免 AI/书面分析腔和模板化开场。',
      '- 只能使用上面明确提供的岗位信息，不要脑补。',
      '- 禁止输出 `[工作地点]`、`[薪资]` 等占位符。',
      '- 岗位附加要求仅用于内部判断，不要机械复述给候选人。',
      '- 永远不要主动提及"知识库""配置""我没有相关资料"等系统/内部用语。',
      '- action 为 reply 时必须提供 replyText。',
      '- action 为 skip 仅在认为继续复聊完全不合适时使用，并在 reason 字段写明原因（例如 "candidate_unresponsive_3rounds"）。',
      jobContext.replyRulePrompt ? '- 若按「回复规则」判断该候选人无需回复，action 用 "skip" 并在 reason 写明命中的规则。' : '',
      '',
      '返回纯 JSON：{"action":"reply"|"skip","replyText":"复聊消息内容","reason":"简要原因"}'
    ].filter(Boolean).join('\n');

    const raw = await this.llmEvaluator.chat({ systemPrompt, userPrompt });
    return parseChatDecision(raw);
  }

  async #persistFollowupCandidateProfile({
    runId,
    jobKey,
    encryptUid,
    candidateName,
    candidateId,
    status,
    resumePanel,
    resumeProfile,
    filterGate = null,
    followupDecision = null
  }) {
    try {
      const existing = candidateId && this.agentService.getCandidatePersistence
        ? await this.agentService.getCandidatePersistence(candidateId)
        : null;
      const upsertResult = await this.agentService.upsertCandidate({
        runId,
        eventId: `followup-loop-candidate-profile:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        jobKey,
        bossEncryptGeekId: encryptUid,
        name: resumeProfile?.name || candidateName || null,
        city: resumeProfile?.city || null,
        education: resumeProfile?.degree || null,
        experience: resumeProfile?.experience || null,
        school: resumeProfile?.school || null,
        status: status || 'greeted',
        metadata: buildFollowupCandidateMetadata({
          existing,
          resumePanel,
          resumeProfile,
          filterGate,
          followupDecision
        })
      });
      return upsertResult?.candidateId || candidateId || null;
    } catch (error) {
      return candidateId || null;
    }
  }

  // 候选人通过 BOSS"换电话/微信"协议主动发起交换请求时,UI 上会出现 consent 卡
  // (底部 .notice-list 横条 + 聊天内 .message-card-wrap.boss-green)。这里跟简历
  // consent 完全对称,在 inbox_drain / followup 流程进入 thread 后第一时间点同意,
  // 避免 LLM 看到聊天历史里的卡片文字 → 把"同意"作为聊天文本误回复出去。
  // 点同意后,后续 step 2d 的 inspectContactExchangeState 会拿到 collected=true,
  // #persistExchangedContacts 会把电话/微信落库。
  async #handleContactRequestConsentIfNeeded({ runId, encryptUid, candidateName, stats, runner, interactionTypes }) {
    if (typeof runner?.inspectContactRequestConsentState !== 'function'
      || typeof runner?.acceptContactRequestConsent !== 'function') {
      return { accepted: false };
    }
    let consentState;
    try {
      consentState = await runner.inspectContactRequestConsentState({ runId });
    } catch (_) {
      return { accepted: false };
    }
    if (!consentState?.consentPending) {
      return { accepted: false };
    }

    // 被动 consent 策略:简历在 #handleResumeConsentIfNeeded 里无脑接;联系方式里
    // 手机号也无脑接;微信只有岗位配置了 exchange_wechat 才接。interactionTypes
    // 仍限制我方主动点击「换电话/换微信」,这里额外兜住候选人主动发起的卡片。
    const configuredTypes = Array.isArray(interactionTypes) ? interactionTypes : [];
    const requestedType = consentState.contactType || 'unknown';
    const allowsWechat = configuredTypes.includes('exchange_wechat');
    const isAllowedType = requestedType === 'phone'
      || (requestedType === 'wechat' && allowsWechat)
      || (requestedType === 'unknown' && allowsWechat);
    if (!isAllowedType) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-contact-consent-skipped:${runId}:${encryptUid}`,
        eventType: 'contact_request_consent_skipped',
        stage: 'followup_loop',
        message: `skipped contact-exchange consent (${requestedType}) — wechat not configured`,
        payload: {
          encryptUid,
          candidateName,
          contactType: requestedType,
          source: consentState.source || null,
          interactionTypes: configuredTypes
        }
      });
      return { accepted: false, skipped: true };
    }

    try {
      const result = await runner.acceptContactRequestConsent({ runId, expectedUid: encryptUid });
      stats.contactConsentAccepted = (stats.contactConsentAccepted || 0) + 1;
      // notice_bar"交换联系方式"泛指时 consentState.contactType='unknown',但同意
      // 后 acceptContactRequestConsent 内部已经 poll 出真实类型(实测韩孟桀:'unknown'
      // → 'phone')。result.contactType 优先,只有它为空/'unknown' 才回退到
      // consentState.contactType。
      const isMeaningful = (t) => t && t !== 'unknown';
      const resolvedContactType = (isMeaningful(result?.contactType) ? result.contactType : null)
        || (isMeaningful(consentState.contactType) ? consentState.contactType : null)
        || result?.contactType
        || consentState.contactType
        || 'unknown';
      await this.#recordEvent(runId, {
        eventId: `followup-loop-contact-consent-accepted:${runId}:${encryptUid}`,
        eventType: 'contact_request_consent_accepted',
        stage: 'followup_loop',
        message: `accepted contact-exchange consent (${resolvedContactType}) from ${candidateName}`,
        payload: {
          encryptUid,
          candidateName,
          contactType: resolvedContactType,
          source: consentState.source,
          exchangeCollected: Boolean(result?.exchangeCollected)
        }
      });
      return { accepted: true, contactType: resolvedContactType, source: consentState.source || result?.source || null };
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-contact-consent-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `contact-exchange consent accept failed: ${error.message}`,
        payload: { error: error.message, encryptUid, candidateName, contactType: consentState.contactType || null }
      });
      return { accepted: false };
    }
  }

  #resumeDownloadKey(jobKey, encryptUid) {
    return `${jobKey || ''}:${encryptUid || ''}`;
  }

  #resumeDownloadSetForRun(runId) {
    const runKey = Number(runId);
    let keys = this.resumeDownloadKeysByRun.get(runKey);
    if (!keys) {
      keys = new Set();
      this.resumeDownloadKeysByRun.set(runKey, keys);
    }
    return keys;
  }

  #hasResumeDownloadHandledThisRun(runId, jobKey, encryptUid) {
    return this.#resumeDownloadSetForRun(runId).has(this.#resumeDownloadKey(jobKey, encryptUid));
  }

  #markResumeDownloadHandledThisRun(runId, jobKey, encryptUid) {
    this.#resumeDownloadSetForRun(runId).add(this.#resumeDownloadKey(jobKey, encryptUid));
  }

  #contactPersistKey(jobKey, encryptUid, type, value) {
    return `${jobKey || ''}:${encryptUid || ''}:${type || ''}:${value || ''}`;
  }

  #contactPersistSetForRun(runId) {
    const runKey = Number(runId);
    let keys = this.contactPersistKeysByRun.get(runKey);
    if (!keys) {
      keys = new Set();
      this.contactPersistKeysByRun.set(runKey, keys);
    }
    return keys;
  }

  #hasContactPersistedThisRun(runId, jobKey, encryptUid, type, value) {
    return this.#contactPersistSetForRun(runId).has(this.#contactPersistKey(jobKey, encryptUid, type, value));
  }

  #markContactPersistedThisRun(runId, jobKey, encryptUid, type, value) {
    this.#contactPersistSetForRun(runId).add(this.#contactPersistKey(jobKey, encryptUid, type, value));
  }

  async #handleResumeConsentIfNeeded({ runId, encryptUid, candidateName, stats, runner }) {
    let consentState;
    try {
      consentState = await runner.inspectResumeConsentState({ runId });
    } catch (error) {
      return { accepted: false };
    }

    if (!consentState?.consentPending) {
      return { accepted: false };
    }

    try {
      const result = await runner.acceptResumeConsent({ runId, expectedUid: encryptUid });
      stats.consentAccepted += 1;

      await this.#recordEvent(runId, {
        eventId: `followup-loop-consent-accepted:${runId}:${encryptUid}`,
        eventType: 'resume_consent_accepted',
        stage: 'followup_loop',
        message: `accepted resume consent from ${candidateName}`,
        payload: {
          encryptUid,
          candidateName,
          source: consentState.source,
          attachmentAppeared: result?.attachmentAppeared || false
        }
      });

      return { accepted: true, attachmentAppeared: result?.attachmentAppeared || false };
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-consent-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume consent accept failed: ${error.message}`,
        payload: { error: error.message, encryptUid, candidateName }
      });
      return { accepted: false };
    }
  }

  async #executeResumeDownload({ runId, jobKey, jobContext = null, encryptUid, sourceChannelId = '', resumePanel = null, attachmentState = null, candidateName, candidateId, stats, runner }) {

    if (this.#hasResumeDownloadHandledThisRun(runId, jobKey, encryptUid)) {
      return false;
    }

    // 返回 true = 该候选人被 C/D 判为不合适、已点「不合适」,调用方应 return 停止一切后续触达;
    // 返回 false = 未被淘汰,调用方继续正常流程。
    //
    // 结构原则(评审修正后):C/D 4 层淘汰对「已下载 / 本轮新下载成功 / 本轮下载失败」三条路径
    // 都恰好各判一次 —— 淘汰不再耦合到「下载成功」这个前提。已下载走幂等闸不重复抓 PDF,但仍复判
    // C/D(在线简历硬伤可能这一轮才出现);下载失败也不提前 return,仍复判 C/D 再交给调用方。

    // 幂等闸:DB 里已有 downloaded attachment 就不重复抓 PDF(inbox_drain 每次消红点都会再看到
    // attachmentState.present=true),但**不** return —— 继续往下跑一次 C/D。
    let alreadyDownloaded = false;
    try {
      if (typeof this.agentService.hasDownloadedAttachment === 'function') {
        alreadyDownloaded = Boolean(await this.agentService.hasDownloadedAttachment(encryptUid, jobKey, { runId }));
      }
    } catch (_) {
      // Fail open: 去重探测失败时当作没下过,照常走下载路径,避免漏收新简历。
      alreadyDownloaded = false;
    }
    if (alreadyDownloaded) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-download-skipped-existing:${runId}:${encryptUid}`,
        eventType: 'resume_download_skipped',
        stage: 'followup_loop',
        message: `resume already downloaded for ${candidateName}`,
        payload: { encryptUid, candidateName, jobKey, reason: 'already_downloaded' }
      });
    }

    const fileName = `${candidateName}_${encryptUid}.pdf`;
    const resumeDateKey = localDateKey();
    let downloadResult = null;
    let downloadedThisCall = false;

    if (!alreadyDownloaded) {
      // Step 1: Get preview metadata(失败不 return,记录后 fall through 到 C/D)
      let previewMeta = null;
      let previewOk = true;
      try {
        previewMeta = await runner.getResumePreviewMeta({ runId });
      } catch (error) {
        previewOk = false;
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `followup-loop-preview-error:${runId}:${encryptUid}`,
          eventType: 'followup_loop_error',
          stage: 'followup_loop',
          message: `resume preview meta failed: ${error.message}`,
          payload: { error: error.message, encryptUid }
        });
      }

      if (previewOk) {
        const bossAttachmentId = previewMeta?.encryptResumeId || previewMeta?.encryptGeekId || null;
        // 按日期/岗位分文件夹:resumes/<YYYY-MM-DD>/<jobKey>/<file>,方便按天按岗位翻找。
        const outputPath = path.join(this.resumesRoot, resumeDateKey, jobKey, fileName);

        // Step 2: Record attachment discovered
        try {
          await this.agentService.recordAttachment({
            runId,
            candidateId,
            eventId: `followup-loop-att-discovered:${runId}:${encryptUid}`,
            occurredAt: new Date().toISOString(),
            jobKey,
            bossEncryptGeekId: encryptUid,
            bossAttachmentId,
            fileName: attachmentState?.fileName || null,
            status: 'discovered'
          });
        } catch (error) {
          // Non-fatal
        }

        // Step 3: Download the attachment resume(失败不 return,记录后 fall through)
        try {
          downloadResult = await runner.resumeDownload({ runId, outputPath, expectedUid: encryptUid });
        } catch (error) {
          stats.errors += 1;
          await this.#recordEvent(runId, {
            eventId: `followup-loop-download-error:${runId}:${encryptUid}`,
            eventType: 'followup_loop_error',
            stage: 'followup_loop',
            message: `resume download failed: ${error.message}`,
            payload: { error: error.message, encryptUid }
          });
          downloadResult = null;
        }

        if (downloadResult?.ok && downloadResult?.fileName) {
          const storedPath = toResumeStoredPath(
            this.resumesRoot,
            downloadResult?.storedPath,
            `${RESUMES_DIR}/${resumeDateKey}/${jobKey}/${fileName}`
          );
          // Step 5: Record attachment downloaded
          try {
            await this.agentService.recordAttachment({
              runId,
              candidateId,
              eventId: `followup-loop-att-downloaded:${runId}:${encryptUid}`,
              occurredAt: new Date().toISOString(),
              jobKey,
              bossEncryptGeekId: encryptUid,
              bossAttachmentId,
              fileName: downloadResult?.fileName || fileName,
              sha256: downloadResult?.sha256 || null,
              storedPath,
              status: 'downloaded'
            });
          } catch (error) {
            // Non-fatal
          }

          // Step 6: Record resume_downloaded action
          try {
            await this.agentService.recordAction({
              runId,
              candidateId,
              eventId: `followup-loop-resume-dl:${runId}:${encryptUid}`,
              occurredAt: new Date().toISOString(),
              actionType: 'resume_downloaded',
              dedupeKey: `resume-download:${candidateId || encryptUid}:${bossAttachmentId || runId}`,
              jobKey,
              bossEncryptGeekId: encryptUid,
              payload: { storedPath, source: 'deterministic_loop' }
            });
          } catch (error) {
            // Non-fatal
          }

          stats.resumeDownloaded += 1;
          downloadedThisCall = true;
          await this.#recordEvent(runId, {
            eventId: `followup-loop-downloaded:${runId}:${encryptUid}`,
            eventType: 'resume_downloaded',
            stage: 'followup_loop',
            message: `resume downloaded for ${candidateName}`,
            payload: {
              encryptUid,
              candidateName,
              storedPath,
              sha256: downloadResult?.sha256 || null
            }
          });
        } else if (downloadResult !== null) {
          // Step 4: 下载调用返回但不完整
          stats.errors += 1;
          await this.#recordEvent(runId, {
            eventId: `followup-loop-download-incomplete:${runId}:${encryptUid}`,
            eventType: 'followup_loop_error',
            stage: 'followup_loop',
            message: `resume download incomplete for ${candidateName}`,
            payload: { encryptUid, downloadResult }
          });
        }
      }

      // Step 7: Close resume detail page(本轮开过简历预览就关掉,让后续 C/D「点不合适」落在
      // 干净的聊天对话框上 —— chat_dialog 的 .btn-quxiao 选择器依赖聊天面板,预览页开着会失效)。
      await this.#waitBeforeClosingResumePreview();
      await this.#closeResumeDetailSafe(runId, encryptUid, runner);
    }

    if (alreadyDownloaded || downloadedThisCall) {
      this.#markResumeDownloadHandledThisRun(runId, jobKey, encryptUid);
    }

    // Step 7b: 后判 C/D —— 对「已下载 / 新下载成功 / 下载失败」三条路径都判恰好一次。命中 unfit
    // 则标 guard_status='unsuitable' + 点「不合适」,并 return true 让调用方 return(停止一切后续
    // 触达)。已落库的 PDF / attachment 记录保留,由展示 / 导出侧按 guard_status 过滤。
    if (jobContext) {
      const resumeProfile = buildResumePanelProfile({ resumePanel, fallbackName: candidateName });
      const skipped = await this.#applyResumeStageFilters({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        candidateId,
        candidateName,
        threadId: encryptUid,
        resumePanel,
        resumeProfile,
        runner,
        unfitContext: 'chat_dialog',
        eventTypeSkip: 'followup_resume_stage_skipped',
        eventTypeUnfitFailed: 'followup_unfit_click_failed',
        eventIdPrefixSkip: `followup-loop-resume-stage-skip-rd:${runId}:${encryptUid}`,
        eventIdPrefixGuard: `followup-loop-guard-unsuit-rd:${runId}:${encryptUid}`,
        eventIdPrefixUnfitFail: `followup-loop-unfit-click-failed-rd:${runId}:${encryptUid}`,
        stage: 'followup_loop',
        stats,
        // 走到下载后判 = 候选人已给附件,属实质会话 → 主投筛选豁免(C/D 简历硬伤仍生效)
        inboundExempt: true
      });
      if (skipped) {
        return true;
      }
    }

    // 只有本轮新下载成功、且未被 C/D 淘汰,才推 Portal + 发跟进图(已下载轮次早前已推过,
    // 下载失败则没内容可推)。
    if (downloadedThisCall) {
      // Step 8a: 智聊只接联系方式（已在 #persistExchangedContacts 推过），此处只补 Portal contact_collected。
      if (resumePanel?.phone || resumePanel?.wechat || resumePanel?.email) {
        const candidateSourceType = await this.#resolveCandidateSourceType({
          runId,
          candidateId,
          jobKey,
          bossEncryptGeekId: encryptUid
        });
        this.#asyncPushPortalContactCollected({
          runId,
          jobContext,
          bossEncryptGeekId: encryptUid,
          sourceChannelId,
          bossConversationId: sourceChannelId,
          resumePanel,
          candidateName,
          phone: resumePanel?.phone || '',
          wechat: resumePanel?.wechat || '',
          candidateSourceType,
          stage: 'followup_loop'
        });
      }

      // Step 8b: 配置了「拿到简历后发图」时,回到聊天窗口补发跟进图片。
      // claimSend 保证同一候选人只发一次,与 phone/wechat 触发互不重复。
      await this.#sendFollowupImageAfterContact({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        candidateId,
        candidateName,
        phoneValue: '',
        wechatValue: '',
        resumeValue: downloadResult?.fileName || fileName,
        runner,
        stage: 'followup_loop'
      });
    }

    return false;
  }

  async #runResumeRecoveryPhase({ runId, runner, stats, signal }) {
    if (typeof this.agentService.listResumeRecoveryCandidates !== 'function') return { ok: true };
    let dueProbe;
    try {
      dueProbe = await this.agentService.listResumeRecoveryCandidates({ runId, limit: 1 });
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `resume-recovery-list-error:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume recovery list failed: ${error.message}`,
        payload: { error: error.message }
      });
      return { ok: true };
    }
    if (!Array.isArray(dueProbe) || dueProbe.length === 0) return { ok: true };

    const overlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      mode: 'inbox_drain',
      phase: 'before_resume_recovery'
    });
    if (!overlayGuard.ok) return overlayGuard.result;

    try {
      await runner.selectChatAllFilter({ runId });
      await this.#sleepHumanizedAction({ minMs: 400, maxMs: 1000 });
    } catch (error) {
      const authBlocked = await this.#stopIfAuthBlocked({
        runId,
        runner,
        stats,
        phase: 'resume_recovery_select_all_failed',
        error
      });
      if (authBlocked) return authBlocked;
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `resume-recovery-select-all-error:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume recovery could not select all chats: ${error.message}`,
        payload: { error: error.message }
      });
      return { ok: true };
    }

    let loadedEncryptUids;
    try {
      if (typeof runner.inspectFullChatDataSources !== 'function') {
        throw new Error('boss_chat_datasources_unavailable');
      }
      const dataSources = await runner.inspectFullChatDataSources({ runId });
      if (!dataSources?.ok || !Array.isArray(dataSources.threads)) {
        throw new Error(dataSources?.reason || 'boss_chat_datasources_unavailable');
      }
      loadedEncryptUids = [...new Set(
        dataSources.threads.map((thread) => String(thread?.encryptUid || '').trim()).filter(Boolean)
      )];
    } catch (error) {
      const authBlocked = await this.#stopIfAuthBlocked({
        runId,
        runner,
        stats,
        phase: 'resume_recovery_datasources_failed',
        error
      });
      if (authBlocked) return authBlocked;
      if (String(error?.message || error) === 'boss_chat_datasources_empty') {
        return { ok: true };
      }
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `resume-recovery-datasources-error:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume recovery could not inspect loaded chats: ${error.message}`,
        payload: { error: error.message }
      });
      return { ok: true };
    }
    if (loadedEncryptUids.length === 0) return { ok: true };

    let pending;
    try {
      pending = await this.agentService.listResumeRecoveryCandidates({
        runId,
        limit: RESUME_RECOVERY_MAX_PER_RUN,
        loadedEncryptUids
      });
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `resume-recovery-list-error:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume recovery list failed: ${error.message}`,
        payload: { error: error.message }
      });
      return { ok: true };
    }
    if (!Array.isArray(pending) || pending.length === 0) return { ok: true };

    for (const item of pending) {
      if (signal?.aborted) break;
      const guard = await this.#guardBlockingOverlays({
        runId,
        runner,
        stats,
        mode: 'inbox_drain',
        phase: 'before_resume_recovery_candidate'
      });
      if (!guard.ok) return guard.result;
      const result = await this.#recoverOneResume({ runId, runner, stats, item });
      if (result?.ok === false) return result;
    }
    return { ok: true };
  }

  async #assertRecoveryThreadActive({ runId, runner, expectedUid, purpose }) {
    if (typeof runner.inspectTarget === 'function') {
      const target = await runner.inspectTarget({ runId });
      const currentUrl = target?.currentUrl || target?.session?.tabUrl || '';
      if (!isChatIndexUrl(currentUrl)) {
        throw new Error(`boss_chat_page_left:${purpose}`);
      }
    }
    const threadState = await runner.inspectChatThreadState({ runId, strict: true });
    const activeUid = String(threadState?.encryptUid || threadState?.activeUid || '');
    if (!threadState?.threadOpen || activeUid !== String(expectedUid || '')) {
      throw new Error(`boss_chat_thread_changed:${purpose}`);
    }
    return threadState;
  }

  async #recoverOneResume({ runId, runner, stats, item }) {
    const candidateId = Number(item?.candidateId);
    const encryptUid = String(item?.encryptUid || '');
    const jobKey = String(item?.jobKey || '');
    const candidateName = String(item?.name || encryptUid || candidateId);
    let attemptStarted = false;
    let attemptStatus = 'backoff';
    let attemptError = 'resume_recovery_failed';
    let terminalResult = null;
    let threadMayBeOpen = false;
    let previewMayBeOpen = false;
    let recoveryWorkComplete = Boolean(Number(item?.downloadedAlready));

    try {
      if (typeof runner.scrollChatListToUid === 'function') {
        try {
          await runner.scrollChatListToUid({ runId, encryptUid });
          await this.#sleepHumanizedAction({ minMs: 350, maxMs: 900 });
        } catch (error) {
          if (String(error?.message || error) === 'boss_chat_uid_not_in_datasources') {
            try {
              await this.#assertRecoveryThreadActive({
                runId,
                runner,
                expectedUid: encryptUid,
                purpose: 'resume_recovery_scroll_race_probe'
              });
              threadMayBeOpen = true;
            } catch (_) {
              // dataSources 快照已失效且右侧也不是目标候选人:静默保留待办,不消耗退避次数。
              return { ok: true };
            }
          }
          // 其它滚动失败时行仍可能已在可视区,openChatThread 会继续校验精确 UID。
        }
      }

      await this.agentService.beginResumeRecoveryAttempt({
        runId,
        candidateId,
        occurredAt: new Date().toISOString()
      });
      attemptStarted = true;

      if (!threadMayBeOpen) {
        try {
          await runner.openChatThread({ runId, uid: encryptUid });
          threadMayBeOpen = true;
        } catch (error) {
          // not_found 也可能是第一次已点击、第二次重定位时列表重排导致;所有错误都重验精确 UID。
          try {
            await this.#assertRecoveryThreadActive({
              runId,
              runner,
              expectedUid: encryptUid,
              purpose: 'resume_recovery_open_failure_probe'
            });
            threadMayBeOpen = true;
          } catch (_) {
            // 未验证为目标候选人时 fail-closed,不读取当前右侧会话。
          }
          throw error;
        }
      }
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: 'after_resume_recovery_thread_open'
      });
      await this.#sleepHumanizedAction({ minMs: 400, maxMs: 1100 });
      await this.#assertRecoveryThreadActive({
        runId,
        runner,
        expectedUid: encryptUid,
        purpose: 'resume_recovery'
      });

      if (!recoveryWorkComplete) {
        const attachmentState = await runner.inspectAttachmentState({ runId });
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: 'after_resume_recovery_attachment_probe'
        });
        if (!attachmentState?.present || !attachmentState?.buttonEnabled) {
          throw new Error('resume_recovery_attachment_not_downloadable');
        }

        const fileName = `${candidateName}_${encryptUid}.pdf`;
        const resumeDateKey = localDateKey();
        const outputPath = path.join(this.resumesRoot, resumeDateKey, jobKey, fileName);
        previewMayBeOpen = true;
        const downloadResult = await runner.resumeDownload({ runId, outputPath, expectedUid: encryptUid });
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: 'after_resume_recovery_download'
        });
        if (!downloadResult?.ok || !downloadResult?.fileName) {
          throw new Error('resume_recovery_download_incomplete');
        }

        let previewMeta = null;
        try {
          previewMeta = await runner.getResumePreviewMeta({ runId });
        } catch (_) {
          // 文件名仍可完成精确关联;拿不到 meta 不扩大匹配范围。
        }
        const attachment = this.#matchResumeRecoveryAttachment({
          pendingAttachments: item.pendingAttachments,
          attachmentState,
          previewMeta,
          downloadResult
        });
        // 身份冲突时不篡改任一旧 discovered 行;以下载内容 SHA 新建真实 downloaded 行。
        // SHA 缺失则无法安全关联,保持 backoff 等待后续可验证重试。
        if (!attachment && !downloadResult.sha256) {
          throw new Error('resume_recovery_attachment_match_ambiguous');
        }

        const storedPath = toResumeStoredPath(
          this.resumesRoot,
          downloadResult.storedPath,
          `${RESUMES_DIR}/${resumeDateKey}/${jobKey}/${fileName}`
        );
        const occurredAt = new Date().toISOString();
        await this.agentService.recordAttachment({
          runId,
          candidateId,
          attachmentId: attachment?.id || undefined,
          eventId: `resume-recovery-att-downloaded:${runId}:${candidateId}`,
          occurredAt,
          jobKey,
          bossEncryptGeekId: encryptUid,
          bossAttachmentId: attachment
            ? (attachment.bossAttachmentId || previewMeta?.encryptResumeId || previewMeta?.encryptGeekId || null)
            : null,
          fileName: downloadResult.fileName || attachment?.fileName || fileName,
          sha256: downloadResult.sha256 || null,
          storedPath,
          status: 'downloaded',
          preserveLastInboundAt: true
        });
        try {
          await this.agentService.recordAction({
            runId,
            candidateId,
            eventId: `resume-recovery-action:${runId}:${candidateId}`,
            occurredAt,
            actionType: 'resume_downloaded',
            dedupeKey: `resume-recovery-download:${candidateId}:${attachment?.id || downloadResult.sha256}`,
            jobKey,
            bossEncryptGeekId: encryptUid,
            payload: { storedPath, source: 'resume_recovery', attachmentId: attachment?.id || null, association: attachment ? 'existing_row' : 'sha256' }
          });
        } catch (_) {
          // 附件真值已经落库;动作流水失败不回滚文件状态。
        }

        recoveryWorkComplete = true;
        stats.resumeDownloaded += 1;
        stats.resumeRecovered += 1;
        await this.#recordEvent(runId, {
          eventId: `resume-recovery-downloaded:${runId}:${candidateId}`,
          eventType: 'resume_recovery_downloaded',
          stage: 'followup_loop',
          message: `resume recovered for ${candidateName}`,
          payload: { candidateId, encryptUid, jobKey, attachmentId: attachment?.id || null, association: attachment ? 'existing_row' : 'sha256', storedPath }
        });
      }
    } catch (error) {
      attemptError = error?.message || String(error);
      if (error?.authBlockedResult) {
        terminalResult = error.authBlockedResult;
      } else {
        const authBlocked = await this.#stopIfAuthBlocked({
          runId,
          runner,
          stats,
          phase: 'resume_recovery_failed',
          error
        });
        if (authBlocked) {
          terminalResult = authBlocked;
        } else {
          stats.errors += 1;
          await this.#recordEvent(runId, {
            eventId: `resume-recovery-error:${runId}:${candidateId}`,
            eventType: 'followup_loop_warning',
            stage: 'followup_loop',
            message: `resume recovery failed for ${candidateName}: ${attemptError}`,
            payload: { candidateId, encryptUid, jobKey, error: attemptError }
          });
        }
      }
    } finally {
      if (!terminalResult && threadMayBeOpen) {
        if (previewMayBeOpen) {
          await this.#waitBeforeClosingResumePreview();
          try {
            await runner.closeResumeDetail({ runId });
          } catch (_) {
            // 关闭失败不应跳过离场消息同步;下轮页面守卫会处理残留预览。
          }
        }
        try {
          await this.#assertRecoveryThreadActive({
            runId,
            runner,
            expectedUid: encryptUid,
            purpose: 'resume_recovery_leave_sync'
          });
          await this.#syncRecoveryThreadBeforeLeaving({
            runId,
            jobKey,
            encryptUid,
            candidateId,
            candidateName,
            stats,
            runner,
            context: 'resume_recovery'
          });
          if (recoveryWorkComplete) {
            attemptStatus = 'completed';
            attemptError = null;
          }
        } catch (error) {
          attemptError = error?.message || String(error);
          if (error?.authBlockedResult) {
            terminalResult = error.authBlockedResult;
          } else {
            const authBlocked = await this.#stopIfAuthBlocked({
              runId,
              runner,
              stats,
              phase: 'resume_recovery_leave_sync_failed',
              error
            });
            if (authBlocked) {
              terminalResult = authBlocked;
            } else {
              stats.errors += 1;
              await this.#recordEvent(runId, {
                eventId: `resume-recovery-leave-sync-error:${runId}:${candidateId}`,
                eventType: 'followup_loop_warning',
                stage: 'followup_loop',
                message: `resume recovery leave sync failed for ${candidateName}: ${attemptError}`,
                payload: { candidateId, encryptUid, jobKey, error: attemptError }
              });
            }
          }
        }
      }
      if (attemptStarted) {
        try {
          await this.agentService.finishResumeRecoveryAttempt({
            runId,
            candidateId,
            status: attemptStatus,
            error: attemptError
          });
        } catch (error) {
          stats.errors += 1;
          await this.#recordEvent(runId, {
            eventId: `resume-recovery-state-error:${runId}:${candidateId}`,
            eventType: 'followup_loop_warning',
            stage: 'followup_loop',
            message: `resume recovery state update failed: ${error.message}`,
            payload: { candidateId, error: error.message }
          });
        }
      }
    }

    return terminalResult || { ok: true };
  }

  #matchResumeRecoveryAttachment({ pendingAttachments, attachmentState, previewMeta, downloadResult }) {
    const pending = Array.isArray(pendingAttachments) ? pendingAttachments : [];
    if (pending.length === 0) return null;
    const normalizeFileName = (value) => path.basename(String(value || '')).trim().toLowerCase();
    const previewIds = new Set([
      previewMeta?.encryptResumeId,
      previewMeta?.encryptGeekId
    ].filter(Boolean).map(String));
    const explicitName = normalizeFileName(attachmentState?.fileName);
    const fallbackName = normalizeFileName(downloadResult?.fileName);
    const observedNames = new Set([explicitName, fallbackName].filter(Boolean));
    const byId = previewIds.size > 0
      ? pending.filter((attachment) => attachment?.bossAttachmentId && previewIds.has(String(attachment.bossAttachmentId)))
      : [];
    const byName = observedNames.size > 0
      ? pending.filter((attachment) => observedNames.has(normalizeFileName(attachment?.fileName)))
      : [];

    if (byId.length === 1) {
      const matched = byId[0];
      const matchedName = normalizeFileName(matched.fileName);
      if (explicitName && matchedName && explicitName !== matchedName) return null;
      if (byName.length === 1 && Number(byName[0].id) !== Number(matched.id)) return null;
      return matched;
    }
    if (previewIds.size > 0 && pending.some((attachment) => attachment?.bossAttachmentId)) {
      // BOSS 明确给了身份但与已持久化身份冲突,不能降级到文件名/单行猜测。
      return null;
    }
    if (byName.length === 1) return byName[0];
    if (pending.length !== 1) return null;

    const only = pending[0];
    const onlyName = normalizeFileName(only.fileName);
    if (explicitName && onlyName && explicitName !== onlyName) return null;
    return only;
  }


  // 电话/微信补采(inbox_drain 收尾):只补读已交换但未落库的联系方式,不重新点交换按钮。
  async #runContactRecoveryPhase({ runId, runner, stats, signal }) {
    if (typeof this.agentService.listContactRecoveryCandidates !== 'function') return { ok: true };
    let pending;
    try {
      pending = await this.agentService.listContactRecoveryCandidates({
        runId,
        limit: CONTACT_RECOVERY_MAX_PER_RUN
      });
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `contact-recovery-list-error:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `contact recovery list failed: ${error.message}`,
        payload: { error: error.message }
      });
      return { ok: true };
    }
    if (!Array.isArray(pending) || pending.length === 0) return { ok: true };

    const overlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      mode: 'inbox_drain',
      phase: 'before_contact_recovery'
    });
    if (!overlayGuard.ok) return overlayGuard.result;

    try {
      await runner.selectChatAllFilter({ runId });
      await this.#sleepHumanizedAction({ minMs: 400, maxMs: 1000 });
    } catch (error) {
      const authBlocked = await this.#stopIfAuthBlocked({
        runId,
        runner,
        stats,
        phase: 'contact_recovery_select_all_failed',
        error
      });
      if (authBlocked) return authBlocked;
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `contact-recovery-select-all-error:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `contact recovery could not select all chats: ${error.message}`,
        payload: { error: error.message }
      });
      return { ok: true };
    }

    for (const item of pending) {
      if (signal?.aborted) break;
      const guard = await this.#guardBlockingOverlays({
        runId,
        runner,
        stats,
        mode: 'inbox_drain',
        phase: 'before_contact_recovery_candidate'
      });
      if (!guard.ok) return guard.result;
      const result = await this.#recoverOneContact({ runId, runner, stats, item });
      if (result?.ok === false) return result;
    }
    return { ok: true };
  }

  async #recoverOneContact({ runId, runner, stats, item }) {
    const candidateId = Number(item?.candidateId);
    const encryptUid = String(item?.encryptUid || '');
    const jobKey = String(item?.jobKey || '');
    const candidateName = String(item?.name || encryptUid || candidateId);
    const needPhone = Boolean(item?.needPhone);
    const needWechat = Boolean(item?.needWechat);
    if (!candidateId || !encryptUid || !jobKey || (!needPhone && !needWechat)) {
      return { ok: true };
    }

    const contactTypes = [
      ...(needPhone ? ['phone'] : []),
      ...(needWechat ? ['wechat'] : [])
    ];
    const completedTypes = new Set();
    let attemptStarted = false;
    let attemptError = 'contact_recovery_not_ready';
    let terminalResult = null;
    let threadMayBeOpen = false;
    let threadSynced = false;

    try {
      await this.agentService.beginContactRecoveryAttempts({
        runId,
        candidateId,
        contactTypes,
        occurredAt: new Date().toISOString()
      });
      attemptStarted = true;

      const storedPhone = needPhone ? normalizeContactValue(item?.storedPhone, 'phone') : '';
      const storedWechat = needWechat ? normalizeContactValue(item?.storedWechat, 'wechat') : '';
      const collectedInfo = {
        phone: Boolean(storedPhone),
        wechat: Boolean(storedWechat),
        phoneValue: storedPhone,
        wechatValue: storedWechat,
        phoneSource: storedPhone ? 'contact_recovery_database' : 'contact_recovery',
        wechatSource: storedWechat ? 'contact_recovery_database' : 'contact_recovery'
      };
      const needsBrowserRead = (needPhone && !storedPhone) || (needWechat && !storedWechat);

      if (needsBrowserRead) {
        if (typeof runner.scrollChatListToUid === 'function') {
          try {
            await runner.scrollChatListToUid({ runId, encryptUid });
          } catch (_) { /* openChatThread still validates */ }
        }
        try {
          await runner.openChatThread({ runId, uid: encryptUid });
          threadMayBeOpen = true;
        } catch (error) {
          // 与简历补采一致:命令报错也可能发生在点击后,仅精确 UID 仍活跃时执行离场同步。
          try {
            await this.#assertRecoveryThreadActive({
              runId,
              runner,
              expectedUid: encryptUid,
              purpose: 'contact_recovery_open_failure_probe'
            });
            threadMayBeOpen = true;
          } catch (_) {
            // 未验证为目标候选人时 fail-closed,不读取当前右侧会话。
          }
          throw error;
        }
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: 'after_contact_recovery_thread_open'
        });
        await this.#sleepHumanizedAction({ minMs: 350, maxMs: 900 });

        await this.#assertRecoveryThreadActive({
          runId,
          runner,
          expectedUid: encryptUid,
          purpose: 'contact_recovery'
        });

        let exchangeState;
        try {
          exchangeState = await runner.inspectContactExchangeState({ runId });
        } catch (error) {
          throw new Error(`contact_recovery_inspect_failed:${error.message}`);
        }
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: 'after_contact_recovery_inspect'
        });
        if (needPhone && !collectedInfo.phone && exchangeState?.phone?.collected) {
          collectedInfo.phone = true;
          collectedInfo.phoneValue = normalizeContactValue(exchangeState.phone.value, 'phone');
        }
        if (needWechat && !collectedInfo.wechat && exchangeState?.wechat?.collected) {
          collectedInfo.wechat = true;
          collectedInfo.wechatValue = normalizeContactValue(exchangeState.wechat.value, 'wechat');
        }

        // 打开会话会消费未读;任何联系方式落库前先把当前消息窗口严格同步完成。
        await this.#syncRecoveryThreadBeforeLeaving({
          runId,
          jobKey,
          encryptUid,
          candidateId,
          candidateName,
          stats,
          runner,
          context: 'contact_recovery'
        });
        threadSynced = true;
      }

      if (!collectedInfo.phone && !collectedInfo.wechat) {
        await this.#recordEvent(runId, {
          eventId: `contact-recovery-not-ready:${runId}:${candidateId}`,
          eventType: 'followup_loop_warning',
          stage: 'followup_loop',
          message: `contact recovery skipped ${candidateName}: exchange not collected on page`,
          payload: { encryptUid, candidateId, needPhone, needWechat }
        });
      } else {
        const persistResult = await this.#persistExchangedContacts({
          runId,
          jobKey,
          encryptUid,
          candidateId,
          candidateName,
          collectedInfo,
          runner,
          stage: 'contact_recovery',
          suppressExternalEffects: true,
          requireActionPersistence: true
        });
        if (needPhone && persistResult?.phonePersisted) completedTypes.add('phone');
        if (needWechat && persistResult?.wechatPersisted) completedTypes.add('wechat');
        if (completedTypes.size > 0) {
          attemptError = null;
          stats.contactRecovered = Number(stats.contactRecovered || 0) + 1;
          await this.#recordEvent(runId, {
            eventId: `contact-recovery-done:${runId}:${candidateId}`,
            eventType: 'contact_recovery_collected',
            stage: 'followup_loop',
            message: `contact recovery collected for ${candidateName}`,
            payload: {
              encryptUid,
              candidateId,
              phone: completedTypes.has('phone'),
              wechat: completedTypes.has('wechat')
            }
          });
        }
      }
    } catch (error) {
      attemptError = error?.message || String(error);
      const authBlocked = await this.#stopIfAuthBlocked({
        runId,
        runner,
        stats,
        phase: 'contact_recovery_candidate_failed',
        error
      });
      if (authBlocked) {
        terminalResult = authBlocked;
      } else {
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `contact-recovery-error:${runId}:${candidateId || encryptUid}`,
          eventType: 'followup_loop_warning',
          stage: 'followup_loop',
          message: `contact recovery failed for ${candidateName}: ${attemptError}`,
          payload: { encryptUid, candidateId, error: attemptError, needPhone, needWechat }
        });
      }
    } finally {
      if (!terminalResult && threadMayBeOpen && !threadSynced) {
        try {
          await this.#assertRecoveryThreadActive({
            runId,
            runner,
            expectedUid: encryptUid,
            purpose: 'contact_recovery_leave_sync'
          });
          await this.#syncRecoveryThreadBeforeLeaving({
            runId,
            jobKey,
            encryptUid,
            candidateId,
            candidateName,
            stats,
            runner,
            context: 'contact_recovery'
          });
        } catch (error) {
          attemptError = error?.message || String(error);
          const authBlocked = await this.#stopIfAuthBlocked({
            runId,
            runner,
            stats,
            phase: 'contact_recovery_leave_sync_failed',
            error
          });
          if (authBlocked) terminalResult = authBlocked;
        }
      }
      if (attemptStarted) {
        for (const contactType of contactTypes) {
          try {
            await this.agentService.finishContactRecoveryAttempt({
              runId,
              candidateId,
              contactType,
              status: completedTypes.has(contactType) ? 'completed' : 'backoff',
              error: completedTypes.has(contactType) ? null : attemptError
            });
          } catch (error) {
            stats.errors += 1;
            await this.#recordEvent(runId, {
              eventId: `contact-recovery-state-error:${runId}:${candidateId}:${contactType}`,
              eventType: 'followup_loop_warning',
              stage: 'followup_loop',
              message: `contact recovery state update failed: ${error.message}`,
              payload: { candidateId, contactType, error: error.message }
            });
          }
        }
      }
    }

    return terminalResult || { ok: true };
  }

  // context 区分调用来源('resume_recovery' / 'contact_recovery'):phase 与错误名按来源命名,
  // 否则联系方式补采的离场失败会被误标成 resume_recovery,污染事件/诊断口径。
  async #syncRecoveryThreadBeforeLeaving({ runId, jobKey, encryptUid, candidateId, candidateName, stats, runner, context = 'recovery' }) {
    if (this.activeThreadLeaveSweepSettleMs > 0) {
      await this.sleep(this.activeThreadLeaveSweepSettleMs);
    }
    const threadState = await runner.inspectChatThreadState({ runId });
    await this.#throwIfAuthBlockedAfterAction({
      runId,
      runner,
      stats,
      phase: `${context}_leave_thread_probe`
    });
    const currentUid = threadState?.encryptUid || threadState?.activeUid || '';
    if (!currentUid) throw new Error(`${context}_leave_thread_unavailable`);
    if (encryptUid && currentUid !== encryptUid) throw new Error(`${context}_leave_thread_changed`);

    const messageResult = await runner.readOpenThreadMessages({ runId, limit: 50 });
    await this.#throwIfAuthBlockedAfterAction({
      runId,
      runner,
      stats,
      phase: `${context}_leave_message_read`
    });
    const messages = Array.isArray(messageResult?.messages) ? messageResult.messages : [];
    if (messages.length === 0) return true;
    const synced = await this.#syncAllThreadMessages({
      runId,
      jobKey,
      encryptUid,
      candidateId,
      candidateName,
      messages,
      strict: true
    });
    stats.messagesSynced += synced;
    return true;
  }

  async #executeSendMessage({ runId, jobKey, encryptUid, candidateName, candidateId, text, stats, runner }) {
    // 合规红线:禁止把沟通引流到站外(加微信/vx 等),发出去本身就是账号风险信号。
    // 发送前拦截,记 message_policy_blocked 取证事件并按 skip 计。只用规范化副本检测,
    // 发送仍用原文,不动已生成的消息内容。
    // 作用域=模型/AI 生成的回复文本(不可预测,可能自发引流)。运营在配置里显式写死的
    // 「固定话术」走 #deliverFollowupCaption,是拿到联系方式后的既定引导流程,刻意不受本闸
    // 约束(否则会悄悄改写运营明确配置的行为)——见该方法处的说明。
    const forbiddenPhrase = findForbiddenPhrase(String(text || '').replace(/\s+/g, ' ').trim());
    if (forbiddenPhrase) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-message-policy-blocked:${runId}:${encryptUid}:${stableHash(String(text || '')).slice(0, 12)}`,
        eventType: 'message_policy_blocked',
        stage: 'followup_loop',
        message: `message blocked by policy for ${candidateName}: ${forbiddenPhrase}`,
        payload: { jobKey, encryptUid, candidateName, candidateId, forbiddenPhrase, messageHash: stableHash(String(text || '')) }
      });
      return false;
    }
    try {
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: 'before_message_send'
      });
      const sendResult = await runner.sendChatMessage({ runId, text });
      if (!sendResult?.sent || sendResult?.verified !== true) {
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: 'after_message_send_unverified'
        });
        throw new Error(sendResult?.method || 'boss_chat_send_unverified');
      }

      stats.replied += 1;

      await this.agentService.recordMessage({
        runId,
        candidateId,
        eventId: `followup-loop-reply:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        jobKey,
        bossEncryptGeekId: encryptUid,
        bossMessageId: `auto:${runId}:outbound:${new Date().toISOString()}`,
        direction: 'outbound',
        messageType: 'text',
        contentText: text
      });
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: 'after_message_send'
      });
      return true;
    } catch (error) {
      if (isAuthBlockedReason(error?.reason || error?.message)) throw error;
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-send-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `reply send failed for ${candidateName}: ${error.message}`,
        payload: { encryptUid, candidateName, error: error.message }
      });
      return false;
    }
  }

  async #executeResumeRequest({ runId, jobKey, encryptUid, candidateName, candidateId, stats, runner }) {
    try {
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: 'before_resume_request'
      });
      const resumeResult = await runner.clickRequestResume({ runId, expectedUid: encryptUid });
      if (!resumeResult?.requested || resumeResult?.confirmed !== true) {
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: 'after_resume_request_unverified'
        });
        throw new Error('boss_chat_request_resume_unconfirmed');
      }

      const confirmed = resumeResult?.confirmed === true;
      stats.resumeRequested += 1;

      await this.agentService.recordAction({
        runId,
        candidateId,
        eventId: `followup-loop-resume-req:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        actionType: 'resume_request_sent',
        dedupeKey: `resume-request:${runId}:${encryptUid}`,
        jobKey,
        bossEncryptGeekId: encryptUid,
        payload: { candidateName, confirmed, source: 'deterministic_loop' }
      });

      await this.#recordEvent(runId, {
        eventId: `followup-loop-resume-requested:${runId}:${encryptUid}`,
        eventType: 'resume_request_sent',
        stage: 'followup_loop',
        message: `resume requested from ${candidateName} (confirmed=${confirmed})`,
        payload: { encryptUid, candidateName, confirmed }
      });
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: 'after_resume_request'
      });
      return true;
    } catch (error) {
      if (isAuthBlockedReason(error?.reason || error?.message)) throw error;
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-resume-request-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume request failed for ${candidateName}: ${error.message}`,
        payload: { encryptUid, candidateName, error: error.message }
      });
      return false;
    }
  }

  async #executeExchangeAction({ runId, jobKey, encryptUid, candidateName, candidateId, actionType, stats, runner }) {
    const actionTextMap = {
      exchange_phone: '换电话',
      exchange_wechat: '换微信'
    };
    const actionText = actionTextMap[actionType];
    if (!actionText) return false;

    try {
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: `before_${actionType}`
      });
      const result = await runner.clickExchangeAction({ runId, actionText, expectedUid: encryptUid });
      if (!result?.confirmed) {
        await this.#throwIfAuthBlockedAfterAction({
          runId,
          runner,
          stats,
          phase: `after_${actionType}_unverified`
        });
        throw new Error(`boss_chat_exchange_${actionType}_unconfirmed`);
      }

      await this.agentService.recordAction({
        runId,
        candidateId,
        eventId: `followup-loop-exchange-${actionType}:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        actionType: `${actionType}_sent`,
        dedupeKey: `${actionType}:${runId}:${encryptUid}`,
        jobKey,
        bossEncryptGeekId: encryptUid,
        payload: { candidateName, actionType, confirmed: true, source: 'deterministic_loop' }
      });

      await this.#recordEvent(runId, {
        eventId: `followup-loop-exchange-done:${runId}:${encryptUid}:${actionType}`,
        eventType: `${actionType}_sent`,
        stage: 'followup_loop',
        message: `${actionText} sent to ${candidateName}`,
        payload: { encryptUid, candidateName, actionType }
      });
      await this.#throwIfAuthBlockedAfterAction({
        runId,
        runner,
        stats,
        phase: `after_${actionType}`
      });
      return true;
    } catch (error) {
      if (isAuthBlockedReason(error?.reason || error?.message)) throw error;
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-exchange-error:${runId}:${encryptUid}:${actionType}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `${actionText} failed for ${candidateName}: ${error.message}`,
        payload: { encryptUid, candidateName, actionType, error: error.message }
      });
      return false;
    }
  }

  async #requestResumeWhenReady({
    runId,
    jobKey,
    jobContext = null,
    encryptUid,
    sourceChannelId = '',
    resumePanel = null,
    candidateName,
    candidateId,
    replyText,
    allowWarmupReply,
    stats,
    runner
  }) {
    let textToSend = replyText || '';
    const initialState = await this.#inspectResumeRequestStateSafe({ runId, runner });

    if (!textToSend && allowWarmupReply && initialState?.disabled) {
      textToSend = this.#buildResumeRequestWarmupReply();
    }

    let messaged = false;
    if (textToSend) {
      const replySent = await this.#executeSendMessage({
        runId,
        jobKey,
        encryptUid,
        candidateName,
        candidateId,
        text: textToSend,
        stats,
        runner
      });
      if (!replySent) {
        return { requested: false, messaged: false, downloaded: false, resumeUnfit: false };
      }
      messaged = true;
    }

    const readyState = await this.#waitForResumeRequestEnabled({
      runId,
      runner,
      initialState: textToSend ? null : initialState
    });

    if (!readyState?.enabled) {
      if (readyState?.attachmentPresent || readyState?.resumeConsentPending) {
        const downloadResult = await this.#downloadResumeIfAppearedAfterRequest({
          runId,
          jobKey,
          jobContext,
          encryptUid,
          sourceChannelId,
          resumePanel,
          candidateName,
          candidateId,
          stats,
          runner
        });
        return { requested: false, messaged, ...downloadResult };
      }

      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-resume-request-blocked:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume request blocked for ${candidateName}: ${readyState?.hintText || readyState?.reason || 'button_not_enabled'}`,
        payload: {
          encryptUid,
          candidateName,
          state: readyState || null
        }
      });
      return { requested: false, messaged, downloaded: false, resumeUnfit: false };
    }

    const requested = await this.#executeResumeRequest({
      runId,
      jobKey,
      encryptUid,
      candidateName,
      candidateId,
      stats,
      runner
    });
    if (requested) {
      const downloadResult = await this.#downloadResumeIfAppearedAfterRequest({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel,
        candidateName,
        candidateId,
        stats,
        runner,
        attempts: this.resumeRequestAttachmentProbeAttempts
      });
      return { requested: true, messaged, ...downloadResult };
    }
    return { requested: false, messaged, downloaded: false, resumeUnfit: false };
  }

  async #downloadResumeIfAppearedAfterRequest({
    runId,
    jobKey,
    jobContext = null,
    encryptUid,
    sourceChannelId = '',
    resumePanel = null,
    candidateName,
    candidateId,
    stats,
    runner,
    attempts = null
  }) {
    const intervalMs = this.resumeRequestAttachmentPollIntervalMs;
    const requestedAttempts = attempts !== null && Number.isFinite(Number(attempts))
      ? Number(attempts)
      : this.resumeRequestAttachmentPollAttempts;
    const maxAttempts = intervalMs > 0 ? Math.max(1, Math.round(requestedAttempts)) : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        await this.sleep(intervalMs);
      }

      let attachmentState = null;
      try {
        attachmentState = await runner.inspectAttachmentState({ runId });
      } catch (_) {
        attachmentState = null;
      }

      if (!attachmentState?.present) {
        const consentResult = await this.#handleResumeConsentIfNeeded({ runId, encryptUid, candidateName, stats, runner });
        if (consentResult?.attachmentAppeared) {
          attachmentState = { present: true, buttonEnabled: true, fileName: attachmentState?.fileName || '' };
        }
      }

      if (attachmentState?.present && attachmentState?.buttonEnabled) {
        if (this.#hasResumeDownloadHandledThisRun(runId, jobKey, encryptUid)) {
          return { downloaded: false, resumeUnfit: false };
        }
        stats.attachmentFound += 1;
        const resumeUnfit = await this.#executeResumeDownload({
          runId,
          jobKey,
          jobContext,
          encryptUid,
          sourceChannelId,
          resumePanel,
          attachmentState,
          candidateName,
          candidateId,
          stats,
          runner
        });
        return { downloaded: true, resumeUnfit: Boolean(resumeUnfit) };
      }
    }

    return { downloaded: false, resumeUnfit: false };
  }

  async #sweepActiveThreadBeforeLeaving({
    runId,
    jobKey,
    jobContext = null,
    encryptUid,
    sourceChannelId = '',
    resumePanel = null,
    candidateName,
    candidateId,
    interactionTypes = [],
    stats,
    runner,
    settleMs = 0
  }) {
    if (settleMs > 0) {
      await this.sleep(settleMs);
    }

    let threadState = null;
    try {
      threadState = await runner.inspectChatThreadState({ runId });
      const currentUid = threadState?.encryptUid || threadState?.activeUid || '';
      if (encryptUid && currentUid && currentUid !== encryptUid) {
        return { ok: false, reason: 'thread_changed' };
      }
    } catch (_) {
      return { ok: false, reason: 'thread_state_unavailable' };
    }

    const effectiveSourceChannelId = sourceChannelId || resolveThreadSourceChannelId(threadState);
    const effectiveCandidateId = candidateId || await this.#resolveCandidateId({ runId, jobKey, encryptUid });

    try {
      const msgResult = await runner.readOpenThreadMessages({ runId, limit: 50 });
      const messages = Array.isArray(msgResult?.messages) ? msgResult.messages : [];
      if (messages.length > 0) {
        const synced = await this.#syncAllThreadMessages({
          runId,
          jobKey,
          encryptUid,
          candidateId: effectiveCandidateId,
          candidateName,
          messages
        });
        stats.messagesSynced += synced;
      }
    } catch (_) {
      // Best-effort: still sweep contact/resume state below.
    }

    let latestResumePanel = resumePanel;
    if (!latestResumePanel) {
      try {
        const panelResult = await runner.getResumePanel({ runId, uid: encryptUid });
        latestResumePanel = panelResult?.resume || panelResult || resumePanel;
      } catch (_) {
        latestResumePanel = resumePanel;
      }
    }

    const contactConsentResult = await this.#handleContactRequestConsentIfNeeded({
      runId,
      encryptUid,
      candidateName,
      stats,
      runner,
      interactionTypes
    });

    try {
      const contactProbe = await this.#inspectContactInfo({
        runId,
        encryptUid,
        candidateId: effectiveCandidateId,
        jobKey,
        runner
      });
      const persistableContactInfo = contactProbe.persistableContactInfo || {};
      if (contactConsentResult?.accepted && contactConsentResult?.contactType === 'phone' && !persistableContactInfo.phone) {
        persistableContactInfo.phone = true;
        persistableContactInfo.phoneSource = contactConsentResult.source || 'contact_consent';
      }
      if (contactConsentResult?.accepted && contactConsentResult?.contactType === 'wechat' && !persistableContactInfo.wechat) {
        persistableContactInfo.wechat = true;
        persistableContactInfo.wechatSource = contactConsentResult.source || 'contact_consent';
      }
      if (persistableContactInfo.phone || persistableContactInfo.wechat) {
        await this.#persistExchangedContacts({
          runId,
          jobKey,
          jobContext,
          encryptUid,
          sourceChannelId: effectiveSourceChannelId,
          resumePanel: latestResumePanel,
          candidateId: effectiveCandidateId,
          candidateName,
          collectedInfo: persistableContactInfo,
          runner,
          stage: 'followup_loop'
        });
      }
    } catch (_) {
      // Non-fatal: leave-thread flush must not block navigation to the next candidate.
    }

    const downloadResult = await this.#downloadResumeIfAppearedAfterRequest({
      runId,
      jobKey,
      jobContext,
      encryptUid,
      sourceChannelId: effectiveSourceChannelId,
      resumePanel: latestResumePanel,
      candidateName,
      candidateId: effectiveCandidateId,
      stats,
      runner,
      attempts: this.resumeRequestAttachmentProbeAttempts
    });

    return { ok: true, ...downloadResult };
  }

  async #inspectResumeRequestStateSafe({ runId, runner }) {
    try {
      return await runner.inspectResumeRequestState({ runId });
    } catch (error) {
      return { ok: false, enabled: false, disabled: false, reason: error.message };
    }
  }

  async #waitForResumeRequestEnabled({ runId, runner, initialState = null, attempts = 20, intervalMs = 500 }) {
    let state = initialState;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (!state || attempt > 0) {
        state = await this.#inspectResumeRequestStateSafe({ runId, runner });
      }

      if (state?.enabled || state?.attachmentPresent || state?.resumeConsentPending) {
        return state;
      }

      if (intervalMs > 0) {
        await this.sleep(intervalMs);
      }
    }

    return state;
  }

  #buildResumeRequestWarmupReply() {
    return '您好，方便的话也可以发我一份简历，我进一步看下。';
  }

  async #syncAllThreadMessages({ runId, jobKey, encryptUid, candidateId, candidateName, messages, strict = false }) {
    if (!messages || messages.length === 0) return 0;

    let synced = 0;
    const duplicateCounters = new Map();
    const syncedAt = new Date();
    const runKey = Number(runId);
    let seenIds = this.syncedMessageIdsByRun.get(runKey);
    if (!seenIds) {
      seenIds = new Set();
      this.syncedMessageIdsByRun.set(runKey, seenIds);
    }

    for (let index = 0; index < messages.length; index += 1) {
      const msg = messages[index];
      if (!msg.text) continue;
      const direction = msg.from === 'me' ? 'outbound' : 'inbound';
      const stableId = buildThreadMessageStableId({
        encryptUid,
        direction,
        msg,
        duplicateCounters
      });

      if (seenIds.has(stableId)) {
        continue;
      }

      try {
        const result = await this.agentService.recordMessage({
          runId,
          candidateId,
          eventId: `followup-sync:${runId}:${stableId}`,
          occurredAt: buildThreadMessageOccurredAt({
            syncedAt,
            index,
            total: messages.length
          }),
          jobKey,
          bossEncryptGeekId: encryptUid,
          bossMessageId: stableId,
          direction,
          messageType: msg.type || 'text',
          contentText: msg.text,
          rawPayload: {
            source: 'followup_visible_thread_sync',
            displayTimeText: msg.time || '',
            domKey: msg.domKey || null,
            visibleIndex: index
          },
          skipCandidateStateUpdate: true
        });

        seenIds.add(stableId);
        if (!result?.duplicated) {
          synced += 1;
        }
      } catch (error) {
        if (strict) throw error;
        // Non-fatal: ON CONFLICT DO NOTHING handles duplicates
      }
    }

    if (synced > 0) {
      await this.#recordEvent(runId, {
        eventId: `followup-sync-done:${runId}:${encryptUid}`,
        eventType: 'messages_synced',
        stage: 'followup_loop',
        message: `synced ${synced}/${messages.length} messages for ${candidateName || encryptUid}`,
        payload: { encryptUid, candidateName, synced, total: messages.length }
      });
    }

    return synced;
  }

  async #resolveCandidateId({ runId, jobKey, encryptUid }) {
    try {
      const bossAccountId = this.runBossAccountById.get(Number(runId)) ?? null;
      const candidate = await this.agentService.findLatestCandidateByGeekId(encryptUid, jobKey, bossAccountId);
      return candidate?.id || null;
    } catch (error) {
      return null;
    }
  }

  async #captureFailureScreenshot(runId, runner) {
    if (!runner || typeof runner.captureScreenshot !== 'function') {
      return null;
    }
    try {
      const diagDir = this.diagnosticRoot;
      const outPath = path.join(diagDir, `followup-fail-${runId}-${Date.now()}.jpg`);
      const result = await runner.captureScreenshot({ runId, outputPath: outPath });
      return result?.path || outPath;
    } catch (_) {
      return null;
    }
  }

  // 兼容旧方法名（外部如有引用），内部统一用 #captureFailureScreenshot。
  async #captureFilterFailureScreenshot(runId, runner) {
    return this.#captureFailureScreenshot(runId, runner);
  }

  #authInfoFromProbe(probe, phase = 'unknown') {
    if (!probe || typeof probe !== 'object') return null;
    const diagnostic = probe.diagnostic || probe.filterDetails || probe.probe || probe;
    const reason = isAuthBlockedReason(probe.reason)
      ? probe.reason
      : authBlockedReasonFromProbe(diagnostic);
    if (!isAuthBlockedReason(reason)) return null;
    return {
      reason,
      authMessage: probe.authMessage || probe.resultText || probe.message || authMessageForReason(reason),
      diagnostic,
      authPhase: phase
    };
  }

  #authInfoFromError(error, phase = 'unknown') {
    const message = String(error?.message || error || '');
    if (!message) return null;
    const explicitReason = isAuthBlockedReason(error?.reason)
      ? error.reason
      : (isAuthBlockedReason(message) ? message : null);
    const reason = explicitReason || (/boss_login_required|boss_api_auth_expired/i.test(message)
      ? 'boss_login_required'
      : /boss_risk_verify_blocked|boss_auth_blocked|security_check|verify\.html|安全验证|滑动验证|code=36/i.test(message)
        ? 'boss_risk_verify_blocked'
        : null);
    if (!reason) return null;
    return {
      reason,
      authMessage: authMessageForReason(reason),
      diagnostic: { error: message },
      authPhase: phase
    };
  }

  async #inspectAuthBlockInfo({ runId, runner, phase = 'unknown', error = null }) {
    const errorInfo = this.#authInfoFromError(error, phase);
    if (errorInfo) return errorInfo;
    if (typeof runner?.inspectTopPageAuthState !== 'function') return null;
    try {
      const state = await runner.inspectTopPageAuthState({ runId });
      return this.#authInfoFromProbe(state, phase);
    } catch (_) {
      return null;
    }
  }

  async #guardBlockingOverlays({ runId, runner, stats, mode, phase }) {
    const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase });
    if (authBlocked) {
      return { ok: false, result: authBlocked };
    }
    if (typeof runner?.dismissBlockingOverlays !== 'function') {
      return { ok: true, dismissedCount: 0 };
    }

    const sequence = ++this.overlayDismissEventSequence;
    try {
      const result = await runner.dismissBlockingOverlays({ runId });
      if (result?.ok === false) {
        const failure = new Error(result.reason || 'boss_dismiss_blocking_overlays_failed');
        failure.overlayDiagnostic = result.unknownOverlay || result.overlayDiagnostic || null;
        throw failure;
      }
      const dismissedCount = Number(result?.dismissedCount || 0);
      if (dismissedCount > 0) {
        await this.#recordEvent(runId, {
          eventId: `followup-loop-overlay-dismissed:${runId}:${phase}:${sequence}`,
          eventType: 'boss_overlay_dismissed',
          stage: 'followup_loop',
          message: `dismissed ${dismissedCount} blocking BOSS overlay(s)`,
          payload: { mode, phase, ...result, dismissedCount }
        });
      }
      return { ok: true, dismissedCount };
    } catch (error) {
      stats.errors += 1;
      const reason = 'followup_blocking_overlay_close_uncertain';
      const summary = {
        ...stats,
        reason,
        mode,
        overlayPhase: phase,
        overlayError: error?.message || String(error),
        ...(error?.overlayDiagnostic ? { overlayDiagnostic: error.overlayDiagnostic } : {})
      };
      await this.#recordEvent(runId, {
        eventId: `followup-loop-overlay-stopped:${runId}:${phase}:${sequence}`,
        eventType: 'followup_loop_overlay_close_stopped',
        stage: 'followup_loop',
        message: `blocking overlay could not be verified closed at ${phase}; stopping followup run`,
        payload: summary
      });
      await this.#failRun(runId, reason, summary, {
        runner,
        extraPayload: summary
      });
      return {
        ok: false,
        result: { ok: false, stats: summary, reason }
      };
    }
  }

  async #throwIfAuthBlockedAfterAction({ runId, runner, stats, phase }) {
    const authBlocked = await this.#stopIfAuthBlocked({ runId, runner, stats, phase });
    if (!authBlocked) return;
    const error = new Error(authBlocked.reason);
    error.reason = authBlocked.reason;
    error.authBlockedResult = authBlocked;
    throw error;
  }

  async #stopIfAuthBlocked({ runId, runner, stats, phase, error = null } = {}) {
    const authInfo = await this.#inspectAuthBlockInfo({ runId, runner, phase, error });
    if (!authInfo) return null;
    const reason = isAuthBlockedReason(authInfo.reason) ? authInfo.reason : 'boss_risk_verify_blocked';
    const summary = {
      ...stats,
      reason,
      authMessage: authInfo.authMessage || authMessageForReason(reason),
      blockedUntil: nextLocalDayStartIso(),
      authPhase: authInfo.authPhase || phase || null,
      authDiagnostic: authInfo.diagnostic || null
    };
    await this.#recordEvent(runId, {
      eventId: `followup-loop-auth-blocked:${runId}:${phase || 'unknown'}`,
      eventType: 'followup_loop_auth_blocked',
      stage: 'followup_loop',
      message: `followup auth blocked: ${summary.authMessage}`,
      payload: summary
    });
    await this.agentService.failRun({ runId, message: reason, payload: summary });
    return { ok: false, stats: summary, reason };
  }

  async #failRun(runId, message, stats, extraPayloadOrOpts = null) {
    // 兼容旧签名：第 4 个参数原本是 plain extraPayload 对象。
    // 新签名：{ runner, extraPayload }，runner 给则自动截图注入 screenshotPath。
    let runner = null;
    let extraPayload = null;
    if (extraPayloadOrOpts && typeof extraPayloadOrOpts === 'object') {
      if ('runner' in extraPayloadOrOpts || 'extraPayload' in extraPayloadOrOpts) {
        runner = extraPayloadOrOpts.runner || null;
        extraPayload = extraPayloadOrOpts.extraPayload || null;
      } else {
        extraPayload = extraPayloadOrOpts;
      }
    }

    const screenshotPath = runner ? await this.#captureFailureScreenshot(runId, runner) : null;
    const payload = { ...stats, ...(extraPayload || {}) };
    if (screenshotPath && !payload.screenshotPath) payload.screenshotPath = screenshotPath;

    // 失败收口处统一检测登录失效 / 风控验证：命中即把账号置为停摆，
    // 并在错误消息上贴 paused_after_<state> 标签，让诊断页能直接归因。
    let finalMessage = message;
    if (this.bossAuthStateService && payload.filterDetails) {
      try {
        const hrAccountId = await this.agentService._resolveHrAccountIdFromRun(runId);
        const decision = await this.bossAuthStateService.markIfDetected({
          hrAccountId,
          runId,
          filterDetails: payload.filterDetails,
          screenshotPath: payload.screenshotPath || null
        });
        if (decision) {
          payload.pausedReason = decision.state;
          finalMessage = `paused_after_${decision.state}:${message}`;
        }
      } catch (err) {
        // Non-fatal: 检测/写入异常不应阻塞失败上报
      }
    }

    await this.#recordEvent(runId, {
      eventId: `followup-loop-fail:${runId}`,
      eventType: 'followup_loop_failed',
      stage: 'followup_loop',
      message: finalMessage,
      payload
    });

    await this.agentService.failRun({ runId, message: finalMessage, payload });
  }

  #resolveInboxDrainRoute(thread, inboxDrainContext) {
    const threadEncJobId = thread?.encryptJobId || '';
    const matchedJob = threadEncJobId
      ? inboxDrainContext?.jobsByEncryptId?.get(threadEncJobId)
      : null;
    const matchedCtx = matchedJob
      ? inboxDrainContext?.jobContextByJobKey?.get(matchedJob.job_key)
      : null;
    return { threadEncJobId, matchedJob, matchedCtx };
  }

  #extractRightPaneEncryptJobId(threadState) {
    return String(
      threadState?.communicatedEncryptJobId
      || threadState?.job?.encryptJobId
      || threadState?.rightPaneEncryptJobId
      || ''
    ).trim();
  }

  async #resolveInboxDrainUnknownJobViaRightPane({ runId, thread, runner, inboxDrainContext, stats }) {
    const clearResult = await this.#clickInboxDrainUnknownJob(runId, thread, runner, stats);
    if (!clearResult.clicked) {
      return { clicked: false, error: clearResult.error || 'thread_open_failed' };
    }

    let threadState = null;
    let threadStateError = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        threadState = await runner.inspectChatThreadState({ runId });
      } catch (error) {
        threadState = null;
        threadStateError = error?.message || String(error);
      }

      const currentUid = threadState?.encryptUid || threadState?.activeUid || '';
      const expectedUid = thread?.encryptUid || '';
      if (threadState?.threadOpen && (!expectedUid || currentUid === expectedUid)) {
        break;
      }

      threadStateError = threadState?.threadOpen
        ? `uid_mismatch:${currentUid || 'empty'}`
        : (threadStateError || 'thread_not_open');
      if (attempt < 2) await this.sleep(800);
    }

    const finalUid = threadState?.encryptUid || threadState?.activeUid || '';
    const expectedUid = thread?.encryptUid || '';
    if (!threadState?.threadOpen || (expectedUid && finalUid !== expectedUid)) {
      return {
        clicked: true,
        threadState,
        threadEncJobId: '',
        error: threadStateError || 'right_pane_thread_state_unverified'
      };
    }

    const rightPaneEncryptJobId = this.#extractRightPaneEncryptJobId(threadState);
    if (!rightPaneEncryptJobId) {
      return {
        clicked: true,
        threadState,
        threadEncJobId: '',
        error: threadStateError || 'right_pane_encrypt_job_id_missing'
      };
    }

    const route = this.#resolveInboxDrainRoute({ ...thread, encryptJobId: rightPaneEncryptJobId }, inboxDrainContext);
    return {
      clicked: true,
      threadState,
      threadEncJobId: rightPaneEncryptJobId,
      matchedJob: route.matchedJob,
      matchedCtx: route.matchedCtx,
      error: route.matchedJob && route.matchedCtx ? '' : 'right_pane_job_not_in_cache'
    };
  }

  async #clickInboxDrainUnknownJob(runId, thread, runner, stats) {
    try {
      await this.#sleepHumanizedAction({ minMs: 250, maxMs: 900 });
      await runner.clickChatRow({
        runId,
        index: thread.index,
        dataId: thread.dataId
      });
      await this.#sleepHumanizedAction({ minMs: 500, maxMs: 1600 });
      return { clicked: true, error: '' };
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unknown-job-click-error:${runId}:${thread.encryptUid || buildVisibleThreadKey(thread) || 'unknown'}`,
        eventType: 'followup_loop_error',
        stage: 'followup_loop',
        message: `unknown job row click failed: ${error.message}`,
        payload: {
          error: error.message,
          encryptUid: thread.encryptUid || '',
          encryptJobId: thread.encryptJobId || '',
          candidateName: thread.name || ''
        }
      });
      return { clicked: false, error: error.message };
    }
  }

  async #recordInboxDrainUnknownJob(runId, thread, { preQueue = false, clickedToClearRedDot = false, clickError = '' } = {}) {
    const threadUid = thread?.encryptUid || buildVisibleThreadKey(thread) || '';
    const route = this.#resolveInboxDrainRoute(thread, null);
    await this.#recordCandidateSightingSafe(runId, thread, 'job_unknown');
    await this.#recordEvent(runId, {
      eventId: `followup-loop-drain-unknown-job:${runId}:${threadUid}:${preQueue ? 'prequeue' : 'process'}`,
      eventType: 'inbox_drain_unknown_job_skipped',
      stage: 'followup_loop',
      message: clickedToClearRedDot
        ? `drain cleared unknown-encryptJobId thread without candidate upsert`
        : `drain kept unknown-encryptJobId thread as sighting`,
      payload: {
        encryptUid: thread?.encryptUid || '',
        encryptJobId: route.threadEncJobId,
        dataSourceEncryptJobId: thread?.dataSourceEncryptJobId || '',
        rightPaneEncryptJobId: thread?.rightPaneEncryptJobId || '',
        jobName: thread?.rightPaneJobName || thread?.jobName || '',
        candidateName: thread?.name,
        hasEncryptJobId: Boolean(route.threadEncJobId),
        cacheKnown: false,
        clickedToClearRedDot,
        preQueue,
        clickError
      }
    });
  }

  async #recordCandidateSightingSafe(runId, thread, routeStatus, { jobCandidateId = null } = {}) {
    if (!thread?.encryptUid || typeof this.agentService.recordCandidateSighting !== 'function') {
      return true;
    }
    try {
      await this.agentService.recordCandidateSighting({
        runId,
        bossEncryptGeekId: thread.encryptUid,
        bossEncryptJobId: thread.encryptJobId || '',
        jobCandidateId: jobCandidateId || thread.jobCandidateId || null,
        uid: thread.uid,
        friendId: thread.friendId,
        friendSource: thread.friendSource,
        uniqueId: thread.uniqueId || thread.dataId,
        candidateName: thread.name || '',
        communicatedJobName: thread.rightPaneJobName || thread.jobName || '',
        lastText: thread.lastText || '',
        lastMsgId: thread.lastMsgId,
        lastTs: thread.lastTs,
        formateTime: thread.formateTime || '',
        unreadCount: Number(thread.unreadCount || 0) || 0,
        unreadMidArr: Array.isArray(thread.unreadMidArr) ? thread.unreadMidArr : undefined,
        relationLabelList: Array.isArray(thread.relationLabelList) ? thread.relationLabelList : undefined,
        sourceLabel: 'inbox_drain',
        routeStatus,
        snapshotPayload: {
          source: 'boss_chat_datasources',
          index: thread.index,
          dataId: thread.dataId || '',
          uniqueId: thread.uniqueId || '',
          dataSourceEncryptJobId: thread.dataSourceEncryptJobId || '',
          rightPaneEncryptJobId: thread.rightPaneEncryptJobId || ''
        }
      });
      return true;
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `candidate-sighting-error:${runId}:${thread.encryptUid}:${routeStatus}`,
        eventType: 'candidate_sighting_failed',
        stage: 'followup_loop',
        message: `candidate sighting failed: ${error.message}`,
        payload: {
          encryptUid: thread.encryptUid,
          encryptJobId: thread.encryptJobId || '',
          routeStatus,
          error: error.message
        }
      });
      return false;
    }
  }

  async #recordEvent(runId, { eventId, eventType, stage, message, payload }) {
    try {
      await this.agentService.recordRunEvent({
        runId,
        eventId,
        occurredAt: new Date().toISOString(),
        eventType,
        stage,
        message,
        payload
      });
    } catch (error) {
      // Non-fatal
    }
  }

  async #closeResumeDetailSafe(runId, encryptUid, runner) {
    try {
      await runner.closeResumeDetail({ runId });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-close-detail-warn:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `close resume detail failed: ${error.message}`,
        payload: { error: error.message, encryptUid }
      });
    }
  }

  async #waitBeforeClosingResumePreview() {
    if (this.resumePreviewCloseDelayMax <= 0) {
      return;
    }

    const minDelay = Math.max(0, this.resumePreviewCloseDelayMin);
    const maxDelay = Math.max(minDelay, this.resumePreviewCloseDelayMax);
    const dwellMs = minDelay + Math.random() * (maxDelay - minDelay);
    if (dwellMs <= 0) {
      return;
    }

    await this.sleep(dwellMs);
  }

  async #parkActiveChatAfterRun({ runId, runner, mode, originUrl }) {
    let currentUrl = '';
    try {
      const target = await runner.inspectTarget({ runId });
      currentUrl = target?.currentUrl || target?.session?.tabUrl || '';
      if (currentUrl && !isChatIndexUrl(currentUrl)) return;
    } catch (_) {
      // Thread-state probe below is the fallback when target inspection is unavailable.
    }

    try {
      const state = await runner.inspectChatThreadState({ runId });
      // 只有 drain 允许「无活动会话则免停靠」:followup/rechat 选过职位筛选,即使零候选
      // 没点开会话也必须导航离开 —— 残留筛选会让后续 drain(不设 job filter、起手
      // skipIfMatches 不刷新)只看到单岗未读,漏其他岗位红点且无自愈点;导航离开后
      // 下次进沟通页是全新加载,筛选自然清零。
      if (state?.threadOpen === false && mode === 'inbox_drain') return;
    } catch (_) {
      // A chat-page probe failure is unsafe: park conservatively instead of leaving a
      // possibly active conversation that would auto-read future candidate replies.
    }

    const safeOriginUrl = isRecommendPageUrl(originUrl) ? originUrl : null;
    let strategy = safeOriginUrl ? 'return_to_origin' : 'park_on_recommend';
    let destination = safeOriginUrl || RECOMMEND_INDEX_URL;
    let force = false;

    try {
      const navigation = await runner.navigateTo({ runId, url: destination });
      if (!isRecommendPageUrl(navigation?.url || destination)) {
        throw new Error('followup_safe_origin_navigation_unverified');
      }
    } catch (error) {
      strategy = 'reset_chat_fallback';
      destination = CHAT_INDEX_URL;
      force = true;
      try {
        await runner.navigateTo({ runId, url: destination, force: true });
      } catch (fallbackError) {
        await this.#recordEvent(runId, {
          eventId: `followup-loop-page-park-failed:${runId}`,
          eventType: 'followup_loop_warning',
          stage: 'followup_loop',
          message: `safe chat parking failed: ${fallbackError.message}`,
          payload: {
            mode,
            strategy,
            destination,
            firstError: error.message,
            error: fallbackError.message
          }
        });
        return;
      }
    }

    await this.#recordEvent(runId, {
      eventId: `followup-loop-page-parked:${runId}`,
      eventType: 'followup_loop_page_parked',
      stage: 'followup_loop',
      message: `left active chat via ${strategy}`,
      payload: { mode, strategy, originUrl: originUrl || null, destination, force }
    });

    if (strategy !== 'reset_chat_fallback' && typeof runner.dismissBlockingOverlays === 'function') {
      try {
        if (this.humanizeJitterEnabled) await this.sleep(2_000);
        const result = await runner.dismissBlockingOverlays({ runId });
        if (result?.ok === false) {
          const failure = new Error(result.reason || 'boss_dismiss_blocking_overlays_failed');
          failure.overlayDiagnostic = result.unknownOverlay || result.overlayDiagnostic || null;
          throw failure;
        }
      } catch (error) {
        await this.#recordEvent(runId, {
          eventId: `followup-loop-page-park-overlay-warn:${runId}`,
          eventType: 'followup_loop_warning',
          stage: 'followup_loop',
          message: `post-handoff overlay cleanup failed: ${error.message}`,
          payload: {
            mode,
            destination,
            error: error.message,
            ...(error?.overlayDiagnostic ? { overlayDiagnostic: error.overlayDiagnostic } : {})
          }
        });
      }
    }
  }

  async #resolveCandidateSourceType({ runId, candidateId, jobKey, bossEncryptGeekId }) {
    try {
      if (candidateId && typeof this.agentService.findCandidateSourceTypeById === 'function') {
        const sourceType = normalizeCandidateSourceType(await this.agentService.findCandidateSourceTypeById(candidateId));
        if (sourceType) return sourceType;
      }
      if (bossEncryptGeekId && typeof this.agentService.findLatestCandidateByGeekId === 'function') {
        const bossAccountId = this.runBossAccountById.get(Number(runId)) ?? null;
        const latest = await this.agentService.findLatestCandidateByGeekId(bossEncryptGeekId, jobKey, bossAccountId);
        return normalizeCandidateSourceType(latest?.candidateSourceType);
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  #asyncPushFollowupUpdate({ runId, jobContext, bossEncryptGeekId, sourceChannelId = '', bossConversationId = '', resumePanel = null, candidateName, phone = '', wechat = '', attachment = null, candidateSourceType = null, scene = 'followup_update', stage = 'followup_loop' }) {
    if (!this.computeUsePushService || typeof this.computeUsePushService.pushFollowupUpdate !== 'function') {
      return;
    }
    if (!this.computeUsePushService.isEnabled?.()) {
      this.#recordEvent(runId, {
        eventId: `followup-compute-push-skip:${runId}:${bossEncryptGeekId}:${scene}`,
        eventType: 'compute_use_push_skipped',
        stage,
        message: `compute-use push skipped (${scene}): ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          scene,
          reason: this.computeUsePushService.getDisabledReason?.() || 'compute_use_push_disabled'
        }
      }).catch(() => {});
      return;
    }
    if (!jobContext) {
      return;
    }
    setImmediate(() => {
      Promise.resolve()
        .then(() => this.computeUsePushService.pushFollowupUpdate({
          jobContext,
          bossEncryptGeekId,
          sourceChannelId,
          bossConversationId: bossConversationId || sourceChannelId,
          resumePanel,
          candidateName,
          phone,
          wechat,
          attachment,
          candidateSourceType,
          occurredAt: new Date().toISOString()
        }))
        .then((result) => {
          if (result && result.skipped) {
            this.#recordEvent(runId, {
              eventId: `followup-compute-push-skip:${runId}:${bossEncryptGeekId}:${scene}`,
              eventType: 'compute_use_push_skipped',
              stage,
              message: `compute-use push skipped (${scene}): ${candidateName}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                scene,
                reason: result.reason || 'skipped'
              }
            }).catch(() => {});
          } else if (result && result.ok === false) {
            this.#recordEvent(runId, {
              eventId: `followup-push-warn:${runId}:${bossEncryptGeekId}:${scene}`,
              eventType: 'followup_loop_warning',
              stage,
              message: `compute-use push failed (${scene}): ${result.reason || result.message || result.code || 'unknown'}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                scene,
                status: result.status || null,
                code: result.code || null,
                message: result.message || null,
                reason: result.reason || null,
                responseBody: result.responseBody || null
              }
            }).catch(() => {});
          } else if (result && result.ok === true) {
            this.#recordEvent(runId, {
              eventId: `followup-push-ok:${runId}:${bossEncryptGeekId}:${scene}`,
              eventType: 'compute_use_push_succeeded',
              stage,
              message: `compute-use push succeeded (${scene}): ${candidateName}`,
              payload: { bossEncryptGeekId, candidateName, scene }
            }).catch(() => {});
          }
        })
        .catch(() => { /* already logged inside service */ });
    });
  }

  #asyncPushPortalContactCollected({ runId, jobContext, bossEncryptGeekId, sourceChannelId = '', bossConversationId = '', resumePanel = null, candidateName, phone = '', wechat = '', candidateSourceType = null, stage = 'followup_loop' }) {
    if (!this.portalIngestPushService || typeof this.portalIngestPushService.pushContactCollected !== 'function') {
      return;
    }
    if (!this.portalIngestPushService.isEnabled?.()) {
      this.#recordEvent(runId, {
        eventId: `followup-portal-contact-skip:${runId}:${bossEncryptGeekId}`,
        eventType: 'portal_ingest_push_skipped',
        stage,
        message: `portal contact_collected push skipped: ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          scene: 'contact_collected',
          reason: this.portalIngestPushService.getDisabledReason?.() || 'portal_ingest_push_disabled'
        }
      }).catch(() => {});
      return;
    }
    if (!jobContext) {
      return;
    }
    setImmediate(() => {
      Promise.resolve()
        .then(() => this.portalIngestPushService.pushContactCollected({
          jobContext,
          bossEncryptGeekId,
          sourceChannelId,
          bossConversationId: bossConversationId || sourceChannelId,
          resumePanel,
          candidateName,
          phone,
          wechat,
          candidateSourceType,
          occurredAt: new Date().toISOString()
        }))
        .then((result) => {
          if (result && result.skipped) {
            this.#recordEvent(runId, {
              eventId: `followup-portal-contact-skip:${runId}:${bossEncryptGeekId}`,
              eventType: 'portal_ingest_push_skipped',
              stage,
              message: `portal contact_collected push skipped: ${candidateName}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                scene: 'contact_collected',
                reason: result.reason || 'skipped'
              }
            }).catch(() => {});
          } else if (result && result.ok === false) {
            this.#recordEvent(runId, {
              eventId: `followup-portal-contact-warn:${runId}:${bossEncryptGeekId}`,
              eventType: 'followup_loop_warning',
              stage,
              message: `portal contact_collected push failed: ${result.reason || result.message || result.code || 'unknown'}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                status: result.status || null,
                code: result.code || null,
                message: result.message || null,
                reason: result.reason || null
              }
            }).catch(() => {});
          } else if (result && result.ok === true) {
            this.#recordEvent(runId, {
              eventId: `followup-portal-contact-ok:${runId}:${bossEncryptGeekId}`,
              eventType: 'portal_ingest_push_succeeded',
              stage,
              message: `portal contact_collected push succeeded: ${candidateName}`,
              payload: { bossEncryptGeekId, candidateName, scene: 'contact_collected' }
            }).catch(() => {});
          }
        })
        .catch(() => { /* already logged inside service */ });
    });
  }
}

module.exports = {
  FollowupLoopService,
  parseChatDecision,
  extractJobNameShort,
  parseLastTimeDaysAgo,
  hasConsecutiveUnrepliedMessages,
  countConsecutiveOutbound,
  findLastOutboundMessage,
  isWithinActiveMinutes,
  isRequiredInfoCollected,
  getMissingRequiredInfo,
  interactionTypesToRequiredInfo,
  normalizeContactValue,
  buildHumanizedInteractionDelay,
  evaluateRecommendFilters,
  buildFilterProfileEvidence
};
