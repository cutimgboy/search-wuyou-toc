const path = require('node:path');
const { evaluateTagFilters } = require('./source-loop-tag-filter');
const { evaluateResumeStageFilters } = require('./resume-stage-evaluator');
const { AiFilterEvaluator } = require('./source-loop-ai-filter');
const { evaluateListPrefilterPage } = require('./source-loop-list-prefilter');
const { authBlockedReasonFromProbe } = require('./boss-commands-auth-probe');

const {
  RECOMMEND_DETAILS_SEP,
  parseRecommendErrorDetails,
  cleanRecommendErrorMessage,
  buildJitteredPollDelay,
  buildListPrefilterConfig,
  normalizeRecommendTab,
  parseCardText,
  buildJobRequirementText,
  buildRecommendInitialUrl,
  isRecommendPageUrl,
  nextLocalDayStartIso,
  QUOTA_EXHAUSTED_REASONS,
  isQuotaExhaustedReason,
  AUTH_BLOCKED_REASONS,
  isAuthBlockedReason,
  isDeterministicJobFailureReason,
  quotaMessageForReason,
  authMessageForReason,
  accountSafetyGateForBlockedReason,
  buildCandidateSourceProfile,
  delay,
  normalizeTimeline,
  normalizeFullResumeText,
  normalizeGreetPreemptInterval,
  randomIntInclusive,
  isResumeChromeNoiseLine
} = require('./source-loop-pure');
const { computeCandidatePacing } = require('./risk-pacer');

const BLOCKING_OVERLAY_UNKNOWN_REASON = 'boss_blocking_overlay_unknown';

function normalizeAutomationUncertainReason(reason) {
  const text = String(reason || '').trim();
  if (/greet_result_pending/i.test(text)) return 'boss_recommend_greet_result_pending';
  if (/blocking.*overlay.*unknown|unrecognized.*overlay/i.test(text)) return BLOCKING_OVERLAY_UNKNOWN_REASON;
  if (/blocking.*overlay.*close.*unverified|dismiss.*blocking.*overlay.*unverified/i.test(text)) return 'boss_blocking_overlay_close_unverified';
  if (/blocking.*overlay.*close.*error|dismiss.*blocking.*overlay/i.test(text)) return 'boss_blocking_overlay_close_error';
  if (/popup.*close.*not[_-]?found|close.*not[_-]?found/i.test(text)) return 'boss_recommend_popup_close_not_found';
  if (/popup.*close.*target.*unhittable|close.*unhittable/i.test(text)) return 'boss_recommend_popup_close_unverified';
  if (/popup.*close.*unverified|close.*unverified/i.test(text)) return 'boss_recommend_popup_close_unverified';
  if (/popup.*close.*error|close.*error/i.test(text)) return 'boss_recommend_popup_close_error';
  return text;
}

function isAutomationUncertainReason(reason) {
  if (!reason) return false;
  const normalized = normalizeAutomationUncertainReason(reason);
  return normalized === 'boss_recommend_greet_result_pending'
    || normalized === 'boss_recommend_popup_close_not_found'
    || normalized === 'boss_recommend_popup_close_unverified'
    || normalized === 'boss_recommend_popup_close_error'
    || normalized === BLOCKING_OVERLAY_UNKNOWN_REASON
    || normalized === 'boss_blocking_overlay_close_unverified'
    || normalized === 'boss_blocking_overlay_close_error'
    || normalized === 'source_automation_uncertain';
}

// 「纯 UI 关闭失败」(找不到/关不掉关闭键)与"页面状态不可判定"不同:我们清楚知道有个
// 弹层还开着、只是没点掉它。这类失败默认只软停当前 run(下个 slot 全新导航即清掉残留弹层),
// 不锁账号;仅当同一账号连续达到该阈值仍失败(疑似 BOSS 改版/持续遮挡)才升级到账号硬门。
const POPUP_CLOSE_SOFT_STOP_ESCALATION = 3;
const POPUP_CLOSE_UNCERTAIN_REASONS = new Set([
  'boss_recommend_popup_close_not_found',
  'boss_recommend_popup_close_unverified',
  'boss_recommend_popup_close_error',
  BLOCKING_OVERLAY_UNKNOWN_REASON,
  'boss_blocking_overlay_close_unverified',
  'boss_blocking_overlay_close_error'
]);

// 推荐页归属守卫。BOSS 是 SPA:顶层页面被切去聊天/数据页后 recommendFrame iframe 仍挂在
// DOM 里且有布局,列表读取照常"成功",只有坐标点击全部落在覆盖其上的新页面 —— 循环感知
// 不到,会盲跑烧候选人直到 consecutiveSkipsLimit(真实事故:客户手动使用同一浏览器窗口,
// 两天 75 次 popup_not_opened,单 run 最多连烧 18 人)。守卫在候选人边界比对顶层 href:
// 第一次被切走原地导航回推荐页自愈;同一 run 内再次被切走视为有人持续占用窗口,软停
// (不锁账号)交下个 slot 重试。
const PAGE_HIJACK_SOFT_STOP_THRESHOLD = 2;
// 页面归属正常但 detail 弹层连续打不开:先复查归属(见上),归属完好仍连败到该阈值则视为
// 不可判定的持续遮挡/交互异常,软停交下个 slot 全新导航重试,而不是烧满 consecutiveSkipsLimit。
const POPUP_OPEN_FAILURE_SOFT_STOP_STREAK = 4;
// 连续 detail 打不开达到该值就触发一次页面归属复查(比软停阈值低,先自愈再放弃)。
const POPUP_OPEN_FAILURE_OWNERSHIP_CHECK_STREAK = 2;

class SourceLoopService {
  constructor({
    bossCliRunner,
    agentService,
    llmEvaluator,
    aiFilterEvaluator = null,
    computeUsePushService = null,
    portalIngestPushService = null,
    bossAuthStateService = null,
    accountSafetyService = null,
    targetCount = 5,
    maxSkips = 200,
    consecutiveSkipsLimit = 25,
    // 连续多少次「纯 UI 关闭失败」软停后才升级为账号级硬门(见 POPUP_CLOSE_SOFT_STOP_ESCALATION)。
    popupCloseSoftStopEscalation = null,
    candidateDelayMin = 500,
    candidateDelayMax = 1_500,
    // 拟人停顿总开关:显式 true/false 优先；未显式传入时沿用旧的 delay 阈值策略，
    // 让 candidateDelay=0 的单测不跑真实 sleep。server.js 会传 config 默认 true，生产不受影响。
    humanizeJitterEnabled = null,
    // 会话级疲劳微休息开关。默认(null)跟随 humanizeJitterEnabled:拟人停顿开着才插入
    // 长休息,这样 candidateDelay=0 的单测不会真的 sleep 数十秒。显式 false 可单独关闭。
    fatigueBreakEnabled = null,
    maxRunMs = 60 * 60 * 1000,
    recommendNoCardsBackoffBaseMs = 2_500,
    recommendNoCardsBackoffStepMs = 1_500,
    portalListCardPushIntervalMs = 150,
    projectRoot = path.resolve(__dirname, '..', '..'),
    diagnosticRoot = null,
    random = Math.random,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now
  }) {
    this.bossCliRunner = bossCliRunner;
    this.agentService = agentService;
    this.llmEvaluator = llmEvaluator;
    // D 层 AiFilterEvaluator：默认基于同一 llmEvaluator 构造，让调用方无需关心装配；
    // 测试可注入自定义实例（包括 stub）来精准控制 D 层行为。
    this.aiFilterEvaluator = aiFilterEvaluator
      || (llmEvaluator ? new AiFilterEvaluator({ llmEvaluator }) : null);
    this.computeUsePushService = computeUsePushService;
    this.portalIngestPushService = portalIngestPushService;
    this.bossAuthStateService = bossAuthStateService;
    this.accountSafetyService = accountSafetyService || null;
    // 按账号追踪「纯 UI 关闭失败」连续软停次数(本服务为单例,计数跨 run 存活)。
    // 成功打招呼并成功关闭即清零;连续达到阈值才升级到账号硬门。
    this.popupCloseSoftStopStreak = new Map();
    this.overlayDismissEventSequence = 0;
    this.popupCloseSoftStopEscalation = Number.isFinite(popupCloseSoftStopEscalation) && popupCloseSoftStopEscalation > 0
      ? popupCloseSoftStopEscalation
      : POPUP_CLOSE_SOFT_STOP_ESCALATION;
    this.targetCount = targetCount;
    this.maxSkips = maxSkips;
    // 连续 N 次 skip/error 才停摆，遇到 greet/alreadyChatting 重置；
    // 用来替代旧的"累计 skip 到 30 立即停"硬阈值，让推荐池命中率低时也能跑满额度。
    this.consecutiveSkipsLimit = Number.isFinite(consecutiveSkipsLimit) && consecutiveSkipsLimit > 0
      ? consecutiveSkipsLimit
      : 0;
    this.candidateDelayMin = candidateDelayMin;
    this.candidateDelayMax = candidateDelayMax;
    this.humanizeJitterEnabled = humanizeJitterEnabled === null
      ? Math.max(Number(candidateDelayMin) || 0, Number(candidateDelayMax) || 0) >= 2_000
      : humanizeJitterEnabled !== false;
    this.fatigueBreakEnabled = fatigueBreakEnabled === null
      ? this.humanizeJitterEnabled
      : fatigueBreakEnabled !== false;
    this.maxRunMs = Number.isFinite(maxRunMs) && maxRunMs > 0 ? maxRunMs : 0;
    this.recommendNoCardsBackoffBaseMs = Number.isFinite(recommendNoCardsBackoffBaseMs) && recommendNoCardsBackoffBaseMs >= 0
      ? recommendNoCardsBackoffBaseMs
      : 2_500;
    this.recommendNoCardsBackoffStepMs = Number.isFinite(recommendNoCardsBackoffStepMs) && recommendNoCardsBackoffStepMs >= 0
      ? recommendNoCardsBackoffStepMs
      : 1_500;
    this.portalListCardPushIntervalMs = Number.isFinite(Number(portalListCardPushIntervalMs)) && Number(portalListCardPushIntervalMs) >= 0
      ? Number(portalListCardPushIntervalMs)
      : 150;
    this.projectRoot = projectRoot;
    this.diagnosticRoot = diagnosticRoot || path.join(projectRoot, 'tmp', 'diag');
    this.random = typeof random === 'function' ? random : Math.random;
    this.sleep = typeof sleep === 'function' ? sleep : ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = typeof now === 'function' ? now : Date.now;
  }

  async run({
    runId,
    jobKey,
    targetCount: overrideTargetCount,
    recommendTab,
    bossCliRunner: runnerOverride,
    bossAccountId = null,
    signal,
    heartbeat,
    onTargetBound,
    inboxPreemptEnabled = false,
    inboxPreemptGreetIntervalMin = null,
    inboxPreemptGreetIntervalMax = null
  } = {}) {
    const parsedOverrideTargetCount = Number(overrideTargetCount);
    const effectiveTargetCount = Number.isFinite(parsedOverrideTargetCount) ? parsedOverrideTargetCount : this.targetCount;
    const requestedRecommendTab = recommendTab || null;
    const runner = runnerOverride || this.bossCliRunner;
    const inboxPreemptGreetInterval = normalizeGreetPreemptInterval({
      min: inboxPreemptGreetIntervalMin,
      max: inboxPreemptGreetIntervalMax
    });
    return this.#runImpl({
      runId,
      jobKey,
      bossAccountId,
      effectiveTargetCount,
      requestedRecommendTab,
      runner,
      signal,
      heartbeat,
      onTargetBound,
      inboxPreemptEnabled: Boolean(inboxPreemptEnabled),
      inboxPreemptGreetInterval
    });
  }

  async #runImpl({
    runId,
    jobKey,
    bossAccountId = null,
    effectiveTargetCount,
    requestedRecommendTab,
    runner,
    signal,
    heartbeat,
    onTargetBound,
    inboxPreemptEnabled,
    inboxPreemptGreetInterval
  }) {
    const safeHeartbeat = () => {
      if (typeof heartbeat !== 'function') return;
      try { heartbeat(); } catch (_) { /* non-fatal */ }
    };
    const deadline = this.maxRunMs > 0 ? Date.now() + this.maxRunMs : null;
    // 本次运行(会话)起点,供疲劳微休息按在线时长缩放。用 this.now 便于单测注入。
    const sessionStartedAtMs = this.now();
    const stats = {
      greeted: 0,
      skipped: 0,
      skippedByTagFilter: 0,
      skippedByListPrefilter: 0,
      skippedByResumeStage: 0,
      alreadyChatting: 0,
      errors: 0,
      totalEvaluated: 0,
      skipSummary: {}
    };

    const jobContext = await this.agentService.getJobAutomationContext(jobKey, bossAccountId);
    const effectiveRecommendTab = normalizeRecommendTab(
      requestedRecommendTab
        || jobContext?.recommendFilters?.candidateListSource
        || jobContext?.recommendFilters?.recommendTab
        || 'default'
    );
    const jobRequirement = buildJobRequirementText(jobContext);
    const customRequirement = jobContext.customRequirement || null;
    const enterpriseKnowledge = jobContext.enterpriseKnowledge || null;

    await this.#recordEvent(runId, {
      eventId: `source-loop-start:${runId}`,
      eventType: 'source_loop_started',
      stage: 'source_loop',
      message: 'deterministic source loop started',
      payload: { targetCount: effectiveTargetCount, jobKey, mode: 'deterministic', recommendTab: effectiveRecommendTab }
    });

    // Phase 1: Bind browser target
    let bindResult;
    try {
      bindResult = await runner.bindTarget({
        runId,
        mode: 'source',
        jobKey,
        jobId: jobContext.bossEncryptJobId || null
      });
      if (typeof onTargetBound === 'function') await onTargetBound();
    } catch (error) {
      const authInfo = this.#authInfoFromError(error, 'bind_target');
      if (authInfo) {
        return this.#handleAuthBlocked({
          runId,
          effectiveTargetCount,
          stats,
          authInfo,
          runner,
          jobContext,
          bossAccountId
        });
      }
      await this.#failRun(runId, `browser_bind_failed:${error.message}`, stats, { runner });
      return { ok: false, stats, reason: 'browser_bind_failed' };
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-bound:${runId}`,
      eventType: 'phase_changed',
      stage: 'source_loop',
      message: 'target bound for source loop',
      payload: {
        phase: 'target_bound',
        targetId: bindResult?.session?.targetId || null
      }
    });

    // Phase 1b: 防 Chrome 后台节流。默认由 chrome-launcher 启动时注入的 focus emulation
    // 接管,bringToFront 在该模式下为 no-op(不抢用户前台焦点);设
    // BOSS_BROWSER_FOCUS_EMULATION=0 时此调用回退为 Page.bringToFront 老行为。
    try {
      await runner.bringToFront({ runId });
    } catch (error) {
      // Non-fatal
    }

    // Phase 1c: Close whitelisted non-business BOSS overlays already present
    // on the bound page. The same guard runs again after navigation and at each
    // candidate boundary because BOSS can create the client-download dialog on
    // a reload rather than at bind time.
    const startupOverlayGuard = await this.#dismissBlockingOverlays({
      runId,
      runner,
      phase: 'after_bind'
    });
    if (!startupOverlayGuard.ok) {
      return this.#handleAutomationUncertain({
        runId,
        effectiveTargetCount,
        stats,
        uncertainInfo: startupOverlayGuard,
        runner,
        jobContext,
        bossAccountId,
        phase: 'overlay_guard_after_bind'
      });
    }

    const bindAuthBlocked = await this.#stopIfAuthBlocked({
      runId,
      effectiveTargetCount,
      stats,
      runner,
      jobContext,
      bossAccountId,
      phase: 'after_bind'
    });
    if (bindAuthBlocked) return bindAuthBlocked;

    // 页面切换由「下一个工作流的入口」负责，当前工作流结束时保留现场；这样
    // source → inbox / inbox → source 只发生一次必要跳转，连续 source 还能复用页面。
    // Phase 1d: Ensure recommend URL. 默认 skipIfMatches:true 在 jobid 一致时
    // 短路掉,这是有意的——hard reload 到深层 SPA 路由是 BOSS 风控的强指纹,
    // 一旦命中会回 loading-only 降级页 (boss_recommend_no_job_items)。残留状态
    // 由 Phase 2 的 #ensureRecommendFrameAlive 兜底,iframe 真挂了才会强制
    // renavigate (`navigateTo({ force: true })`)。
    {
      const recommendUrl = buildRecommendInitialUrl(jobContext.bossEncryptJobId);
      const maxNavRetries = 3;
      let navError = null;
      let navDone = false;
      for (let attempt = 0; attempt < maxNavRetries; attempt++) {
        try {
          await runner.navigateTo({ runId, url: recommendUrl });
          navDone = true;
          break;
        } catch (error) {
          navError = error;
          if (attempt < maxNavRetries - 1) {
            await this.#recordEvent(runId, {
              eventId: `source-loop-nav-retry:${runId}:${attempt + 1}`,
              eventType: 'source_loop_warning',
              stage: 'source_loop',
              message: `recommend page navigation retry ${attempt + 1}: ${error.message}`,
              payload: { attempt: attempt + 1, error: error.message }
            });
            await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
          }
        }
      }
      if (!navDone) {
        const authInfo = this.#authInfoFromError(navError, 'recommend_navigation');
        if (authInfo) {
          return this.#handleAuthBlocked({
            runId,
            effectiveTargetCount,
            stats,
            authInfo,
            runner,
            jobContext,
            bossAccountId
          });
        }
        await this.#failRun(runId, `recommend_page_navigation_failed:${navError.message}`, stats, { runner });
        return { ok: false, stats, reason: 'recommend_page_unavailable' };
      }
    }

    // Navigation/reload is the trigger for the daily client-download dialog.
    // Re-run the whitelist after the destination document has settled instead
    // of relying only on the pre-navigation cleanup above.
    const postNavigationOverlayGuard = await this.#dismissBlockingOverlays({
      runId,
      runner,
      phase: 'after_recommend_navigation'
    });
    if (!postNavigationOverlayGuard.ok) {
      return this.#handleAutomationUncertain({
        runId,
        effectiveTargetCount,
        stats,
        uncertainInfo: postNavigationOverlayGuard,
        runner,
        jobContext,
        bossAccountId,
        phase: 'overlay_guard_after_navigation'
      });
    }

    // Phase 2: Wait for recommend iframe to load. Tolerant of transient
    // frame_unavailable caused by BOSS SPA re-renders; falls back to a forced
    // renavigate before giving up.
    const frameAlive = await this.#ensureRecommendFrameAlive({
      runId,
      runner,
      jobContext,
      totalTimeoutMs: 20_000,
      allowRenavigate: true,
      reason: 'phase2_initial_wait'
    });
    if (!frameAlive.ready) {
      const frameAuthInfo = this.#authInfoFromProbe(frameAlive.diagnostic, 'phase2_initial_wait');
      if (frameAuthInfo) {
        return this.#handleAuthBlocked({
          runId,
          effectiveTargetCount,
          stats,
          authInfo: frameAuthInfo,
          runner,
          jobContext,
          bossAccountId
        });
      }
      await this.#failRun(
        runId,
        'recommend_state_failed:iframe_not_loaded_after_polling',
        stats,
        { runner, extraPayload: frameAlive.diagnostic ? { filterDetails: frameAlive.diagnostic } : null }
      );
      return { ok: false, stats, reason: 'recommend_state_unavailable' };
    }

    const frameReadyAuthBlocked = await this.#stopIfAuthBlocked({
      runId,
      effectiveTargetCount,
      stats,
      runner,
      jobContext,
      bossAccountId,
      phase: 'after_recommend_frame_ready'
    });
    if (frameReadyAuthBlocked) return frameReadyAuthBlocked;

    // Phase 2b: Select the correct job in recommend page (retry for DOM render lag)
    {
      const maxRetries = 5;
      let selectError = null;
      let selectDone = false;
      for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
          const selectResult = await runner.selectRecommendJob({
            runId,
            jobName: jobContext.jobName,
            jobId: jobContext.bossEncryptJobId || null
          });
          if (!selectResult.alreadySelected) {
            await new Promise((r) => setTimeout(r, 3_000));
          }
          selectDone = true;
          break;
        } catch (error) {
          selectError = error;
          // ambiguous_* 是同名/前缀岗位列表里命中了多个，重试也不会变好（DOM 不会换岗位列表），
          // 直接 break 让上层带 available 列表 fail 出去，让操作者看到列表自行调整。
          if (/ambiguous/.test(error.message)) {
            break;
          }
          if (/no_job_items|frame_unavailable/.test(error.message) && attempt < maxRetries - 1) {
            await new Promise((r) => setTimeout(r, 2_000));
            continue;
          }
          break;
        }
      }
      if (!selectDone) {
        const selectReason = cleanRecommendErrorMessage(selectError);
        const selectDetails = parseRecommendErrorDetails(selectError);
        // recommendAvailableJobs:推荐页实际可选岗位列表。选岗失败最常见根因是目标岗位
        // 根本不在其中(已下线/不在该账号名下),落库后运维一眼可判,告别"无从诊断"。
        const availableJobs = Array.isArray(selectDetails?.available) ? selectDetails.available : null;
        const jobNotSelectable = isDeterministicJobFailureReason(selectReason);
        await this.#failRun(
          runId,
          `recommend_job_select_failed:${selectReason}`,
          stats,
          {
            runner,
            extraPayload: {
              ...(selectDetails ? { filterDetails: selectDetails } : {}),
              ...(availableJobs ? { recommendAvailableJobs: availableJobs } : {}),
              jobNotSelectable
            }
          }
        );
        // selectReason 上抛给计划调度器:确定性选岗失败(job_not_found/ambiguous)会被熔断,
        // 本 slot_run 内不再重试,根除 ~60s ticker 对不可选岗位的死循环。
        return { ok: false, stats, reason: 'recommend_job_select_failed', selectReason };
      }
    }

    // Phase 2c: Switch to "最新" tab only when configured (default: stay on recommend tab)
    if (effectiveRecommendTab === 'latest') {
      try {
        const latestResult = await runner.switchRecommendToLatest({ runId });
        if (!latestResult.alreadyActive) {
          await new Promise((r) => setTimeout(r, 2_000));
        }
      } catch (error) {
        // Non-fatal: proceed with current tab
      }
    }

    // Phase 2c2: Apply saved recommend filters if configured
    if (jobContext.recommendFilters) {
      try {
        const filterResult = await runner.applyRecommendFilters({
          runId,
          filters: jobContext.recommendFilters
        });
        if (filterResult?.applied) {
          await this.#recordEvent(runId, {
            eventId: `source-loop-filters-applied:${runId}`,
            eventType: 'recommend_filters_applied',
            stage: 'source_loop',
            message: `recommend filters applied: ${(filterResult.filters || []).map((f) => f.label + '=' + f.value).join(', ')}`,
            payload: { filters: filterResult.filters }
          });
        }
      } catch (error) {
        const filterError = error?.message || String(error);
        if (filterError.startsWith('recommend_filter_cleanup_unverified:')) {
          stats.errors += 1;
          await this.#failRun(
            runId,
            'recommend_filter_cleanup_unverified',
            stats,
            {
              runner,
              extraPayload: {
                filterDetails: {
                  reason: 'recommend_filter_cleanup_unverified',
                  error: filterError
                }
              }
            }
          );
          return { ok: false, stats, reason: 'recommend_filter_cleanup_unverified' };
        }

        // A verified-closed filter failure is non-fatal: proceed unfiltered.
        await this.#recordEvent(runId, {
          eventId: `source-loop-filters-error:${runId}`,
          eventType: 'source_loop_warning',
          stage: 'source_loop',
          message: `recommend filters apply failed: ${filterError}`,
          payload: { error: filterError }
        });
      }
    }

    // Phase 2d: Install canvas fillText capture for resume reading
    try {
      await runner.setupResumeCanvasCapture({ runId });
    } catch (error) {
      // Non-fatal: will fall back to DOM text in scrollAndReadResumeDetail
    }

    // Phase 3: Refresh the visible list each round so list identity and detail traversal stay aligned
    const processedGeekIds = new Set();
    // AllInOne 列表卡片推送去重:同一 run 内每个 geekId 只推一次(列表会反复 refetch)。
    const pushedListCardGeekIds = new Set();
    // 列表初筛 verdict 缓存:跨外层 while 迭代常驻。每次 inspectRecommendList
    // 拿到新一页后, 仅对"还没评过 + actionable"的 geekId 发一次 batch LLM,
    // 已评候选人直接查表。一个 geekId 一生只被 LLM 评一次, source-loop
    // refetch 节奏不变, cardX/cardY 始终新鲜。
    const pageVerdictMap = new Map();
    let sawAnyCandidate = false;
    let consecutiveSkips = 0;
    // 页面归属守卫状态:hijackCounter 记录本 run 内被外部导航次数(跨两处检测共享);
    // popupNotOpenedStreak 记录连续 detail 打不开次数 —— popup 真实打开才清零,
    // 未尝试 popup 的跳过(标签/初筛/去重)不影响计数,避免盲跑期间被夹杂的 skip 重置。
    const hijackCounter = { count: 0 };
    let popupNotOpenedStreak = 0;
    let stoppedByConsecutiveSkips = false;
    let noGrowthLoadMoreAttempts = 0;
    let loadMoreAttempts = 0;
    let lastRecommendListTotal = 0;
    let lastInspectLimit = 0;
    const maxNoGrowthLoadMoreAttempts = 3;

    // 红点抢占探针(PRD §6.4.5 v3.3 复活)。drain 现在 30 chunk + Phase 4 点未读
    // 后能稳定清掉,preempt 不再 oscillate。每候选人边界 probe `.menu-chat-badge`:
    //   - >0 → break source loop,reason='inbox_preempted',让 dispatcher 起 drain
    //   - 0  → 正常处理下一个候选人
    // 设计原则:
    //   - opt-in: 只有 plan-dispatcher-service 这种"看得懂 inbox_preempted 并能起 drain"
    //     的调用方才会传 inboxPreemptEnabled=true。老 scheduler-service 不传,默认 false,
    //     避免老调度路径下被 preempt 后无人接手 drain、整 tick 0 greeted 空跑陷阱。
    //   - 起步阶段(stats.totalEvaluated === 0)不查,保证至少打过 1 个再可能退出
    //   - 单次 CDP evaluate ~3ms,频次随候选人节奏自然控制,不需要额外节流
    //   - 不在候选人内部(简历读完前/LLM 评估前/greet 前)再查 —— 保持 candidate 处理
    //     原子性,代码更简单。in-candidate 检查省下来的几秒 LLM 成本不值复杂度
    //   - runner 没有 peekChatUnreadCount(老 runner / 测试 stub)时降级为不抢占
    //   - dispatcher 看到 reason='inbox_preempted' 把 job 退回 pending(累计 greeted
    //     存进 cumulative_greeted) → drain 跑完下一 tick 同一个 job 续 greeting
    let inboxPreempted = false;
    let inboxPreemptUnreadCount = 0;
    const sampleNextInboxPreemptGreetCount = () => {
      if (!inboxPreemptGreetInterval) return null;
      return stats.greeted + randomIntInclusive(inboxPreemptGreetInterval.min, inboxPreemptGreetInterval.max);
    };
    let nextInboxPreemptGreetCount = sampleNextInboxPreemptGreetCount();
    let deadlineExceeded = false;
    while (true) {
      if (signal?.aborted) break;
      if (stats.greeted >= effectiveTargetCount) break;
      if ((stats.skipped + stats.errors) >= this.maxSkips) break;
      if (this.consecutiveSkipsLimit > 0 && consecutiveSkips >= this.consecutiveSkipsLimit) {
        stoppedByConsecutiveSkips = true;
        break;
      }
      if (deadline && Date.now() > deadline) {
        deadlineExceeded = true;
        break;
      }

      const shouldProbeInbox = inboxPreemptEnabled
        && typeof runner.peekChatUnreadCount === 'function'
        && (
          inboxPreemptGreetInterval
            ? (stats.greeted > 0 && stats.greeted >= nextInboxPreemptGreetCount)
            : stats.totalEvaluated > 0
        );
      if (shouldProbeInbox) {
        try {
          const peek = await runner.peekChatUnreadCount({ runId });
          const cnt = Number(peek?.count || 0);
          if (Number.isFinite(cnt) && cnt > 0) {
            inboxPreempted = true;
            inboxPreemptUnreadCount = cnt;
            break;
          }
          if (inboxPreemptGreetInterval) {
            nextInboxPreemptGreetCount = sampleNextInboxPreemptGreetCount();
          }
        } catch (_) {
          // probe 失败不阻塞 source loop;下一轮再试
          if (inboxPreemptGreetInterval) {
            nextInboxPreemptGreetCount = sampleNextInboxPreemptGreetCount();
          }
        }
      }

      safeHeartbeat();

      if (stats.totalEvaluated > 0) {
        // 统一风控节奏(RiskPacer):右偏候选人间隔 + 非周期疲劳微休息。两个反检测属性刻意
        // 保留(见 risk-pacer.js):间隔是右偏+偶发长停顿(非 uniform,BOSS 对均匀分布方差有
        // 高可信检测),疲劳休息是非周期概率驱动(无"每 N 次必停"的规律指纹)。疲劳按累计打
        // 招呼数+在线时长缩放,gate 在 greeted>0:打招呼才是 BOSS 限速的风险动作。
        const pacing = computeCandidatePacing({
          candidateDelayMin: this.candidateDelayMin,
          candidateDelayMax: this.candidateDelayMax,
          fatigueBreakEnabled: this.fatigueBreakEnabled,
          actionCount: stats.greeted,
          sessionElapsedMs: this.now() - sessionStartedAtMs,
          random: this.random
        });
        if (pacing.candidateDelayMs > 0) await this.sleep(pacing.candidateDelayMs);
        // 长疲劳停顿前后各拍一次心跳,避免被误判为停摆。
        if (pacing.fatigueBreakMs > 0) {
          safeHeartbeat();
          await this.sleep(pacing.fatigueBreakMs);
          safeHeartbeat();
        }
      }

      let listResult;
      {
        const maxListAttempts = 3;
        let listError = null;
        let listDone = false;
        const inspectLimit = Math.min(
          300,
          Math.max(
            effectiveTargetCount + this.consecutiveSkipsLimit + 5,
            processedGeekIds.size + effectiveTargetCount + 20
          )
        );
        lastInspectLimit = inspectLimit;
        for (let attempt = 0; attempt < maxListAttempts; attempt++) {
          try {
            // 推荐页一屏渲染 15-20 张卡；红点/补打返回后可能先看到旧列表，
            // 所以 limit 随 processedGeekIds 增长，避免只读前 50 个就误判池子耗尽。
            listResult = await runner.inspectRecommendList({
              runId,
              limit: inspectLimit
            });
            listDone = true;
            break;
          } catch (error) {
            listError = error;
            const msg = error?.message || '';
            const transient = /boss_recommend_frame_unavailable|boss_recommend_state_unavailable|boss_recommend_no_cards/.test(msg);
            if (!transient || attempt === maxListAttempts - 1) break;
            // 第一次 transient 静默重试：iframe 刚 hydrate 时 attempt 1 大概率撞上"卡片还没贴"
            // 的瞬时空状态，attempt 2 在 backoff 后基本能恢复。这种自愈的 transient 没必要刷
            // 一条 SOURCE_LOOP_WARNING 给运营看；只在 attempt 2+ 仍失败时才暴露给上层。
            if (attempt > 0) {
              await this.#recordEvent(runId, {
                eventId: `source-loop-list-retry:${runId}:${Date.now()}`,
                eventType: 'source_loop_warning',
                stage: 'source_loop',
                message: `recommend list transient error (attempt ${attempt + 1}): ${msg}`,
                payload: { attempt: attempt + 1, error: msg }
              });
            }
            const recovered = await this.#ensureRecommendFrameAlive({
              runId,
              runner,
              jobContext,
              totalTimeoutMs: 20_000,
              allowRenavigate: true,
              reason: `phase3_list_attempt_${attempt + 1}`
            });
            if (!recovered.ready) {
              listError = listError || new Error('recommend_list_frame_lost');
              if (recovered.diagnostic) listError.details = recovered.diagnostic;
              break;
            }
            // boss_recommend_no_cards 时 iframe 已经存在，ensureRecommendFrameAlive 立刻返回 true，
            // 没等到 BOSS 把卡片 hydrate 完。这里给一段递增的 backoff，让真正"卡片还在加载"
            // 的偶发情形拿到 ~3-7s 的喘息时间，而不是 1-2s 内连烧 3 次失败。
            if (/boss_recommend_no_cards/.test(msg)) {
              const backoffMs = this.recommendNoCardsBackoffBaseMs + attempt * this.recommendNoCardsBackoffStepMs;
              if (backoffMs > 0) await new Promise((r) => setTimeout(r, backoffMs));
            }
          }
        }
        if (!listDone) {
          const authInfo = this.#authInfoFromError(listError, 'recommend_list');
          if (authInfo) {
            return this.#handleAuthBlocked({
              runId,
              effectiveTargetCount,
              stats,
              authInfo,
              runner,
              jobContext,
              bossAccountId
            });
          }
          const listDetails = parseRecommendErrorDetails(listError);
          await this.#failRun(
            runId,
            `recommend_list_failed:${listError?.message || 'unknown'}`,
            stats,
            { runner, extraPayload: listDetails ? { filterDetails: listDetails } : null }
          );
          return { ok: false, stats, reason: 'recommend_list_unavailable' };
        }
      }

      const candidates = listResult.candidates || [];
      lastRecommendListTotal = Number(listResult.total ?? candidates.length) || candidates.length;
      // AllInOne 节点 1:推荐列表卡片信息推送(fire-and-forget,run 内按 geekId 去重)。
      this.#asyncPushPortalListCards({ runId, jobContext, candidates, pushedListCardGeekIds });
      if (!candidates.length) {
        if (!sawAnyCandidate) {
          await this.#failRun(runId, 'recommend_list_empty', stats, { runner });
          return { ok: false, stats, reason: 'recommend_list_empty' };
        }
        const loaded = await this.#tryLoadMoreRecommendCandidates({
          runId,
          runner,
          noGrowthLoadMoreAttempts,
          maxNoGrowthLoadMoreAttempts
        });
        if (loaded.attempted) {
          loadMoreAttempts += 1;
          noGrowthLoadMoreAttempts = loaded.grew ? 0 : noGrowthLoadMoreAttempts + 1;
          if (loaded.grew || noGrowthLoadMoreAttempts < maxNoGrowthLoadMoreAttempts) {
            continue;
          }
        }
        break;
      }

      sawAnyCandidate = true;

      // 在挑出 target candidate 之前, 先把本页里"还没评过 + actionable"的子集
      // 一次性丢给 LLM 做 list 初筛, verdict 写入 pageVerdictMap。后续 per-card
      // 处理就只查表, 不再调 LLM。
      await this.#prefillListVerdicts({
        runId,
        candidates,
        processedGeekIds,
        pageVerdictMap,
        jobContext
      });

      const candidate = candidates.find((item) => item?.geekId && !processedGeekIds.has(item.geekId));
      if (!candidate) {
        const missingIdentityCandidates = candidates.filter((item) => item && !item.geekId);
        if (missingIdentityCandidates.length > 0) {
          const sample = missingIdentityCandidates[0] || {};
          const sampleName = sample.name || parseCardText(sample.text || '').name || '';
          this.#incrementSkipSummary(stats, 'missingIdentity');
          await this.#recordEvent(runId, {
            eventId: `source-loop-missing-identity:${runId}:${Date.now()}`,
            eventType: 'candidate_missing_identity',
            stage: 'source_loop',
            message: `candidate card missing geekId: ${sampleName || 'unknown candidate'}`,
            payload: {
              candidateName: sampleName,
              cardIndex: typeof sample.index === 'number' ? sample.index : null,
              cardTextLength: String(sample.text || '').length,
              missingCount: missingIdentityCandidates.length,
              totalCandidates: candidates.length,
              reason: 'missing_geek_id'
            }
          });
        }
        const loaded = await this.#tryLoadMoreRecommendCandidates({
          runId,
          runner,
          noGrowthLoadMoreAttempts,
          maxNoGrowthLoadMoreAttempts
        });
        if (loaded.attempted) {
          loadMoreAttempts += 1;
          noGrowthLoadMoreAttempts = loaded.grew ? 0 : noGrowthLoadMoreAttempts + 1;
          if (loaded.grew || noGrowthLoadMoreAttempts < maxNoGrowthLoadMoreAttempts) {
            continue;
          }
        }
        break;
      }
      noGrowthLoadMoreAttempts = 0;

      const greetedBefore = stats.greeted;
      const alreadyChattingBefore = stats.alreadyChatting;
      const tagSkippedBefore = stats.skippedByTagFilter;

      // A human refresh can create the client-download dialog at any point in
      // a long source run. Guard immediately before the first real click so a
      // top-page overlay can never turn into dozens of intercepted card clicks.
      const candidateOverlayGuard = await this.#dismissBlockingOverlays({
        runId,
        runner,
        phase: 'before_candidate_detail'
      });
      if (!candidateOverlayGuard.ok) {
        return this.#handleAutomationUncertain({
          runId,
          effectiveTargetCount,
          stats,
          uncertainInfo: candidateOverlayGuard,
          runner,
          jobContext,
          bossAccountId,
          phase: 'overlay_guard_before_candidate_detail'
        });
      }

      // 候选人边界只探一次顶层页面:同一份探针结果先做 auth 判定(与 #stopIfAuthBlocked
      // 同语义),再做页面归属判定。归属检查是本轮点击落点有效性的前提:顶层页面被切走后
      // recommendFrame 仍挂在 DOM 且有布局,列表读取不报错,只有点击全部落空。
      const boundaryProbe = await this.#inspectTopPageState({ runId, runner });
      const boundaryAuthInfo = this.#authInfoFromProbe(boundaryProbe, 'before_candidate_detail');
      if (boundaryAuthInfo) {
        await this.#recordEvent(runId, {
          eventId: `source-loop-auth-precheck:${runId}:before_candidate_detail`,
          eventType: 'source_loop_auth_precheck_blocked',
          stage: 'source_loop',
          message: `source auth precheck blocked at before_candidate_detail: ${boundaryAuthInfo.authMessage}`,
          payload: boundaryAuthInfo
        });
        return this.#handleAuthBlocked({
          runId,
          effectiveTargetCount,
          stats,
          authInfo: boundaryAuthInfo,
          runner,
          jobContext,
          bossAccountId
        });
      }
      if (this.#classifyPageOwnership(boundaryProbe) === 'lost') {
        const hijackResult = await this.#handlePageOwnershipLost({
          runId,
          runner,
          jobContext,
          effectiveRecommendTab,
          effectiveTargetCount,
          stats,
          bossAccountId,
          href: boundaryProbe?.diagnostic?.href || null,
          hijackCounter,
          phase: 'before_candidate_detail'
        });
        if (hijackResult) return hijackResult;
        continue;
      }

      const loopSignals = {};
      const candidateResult = await this.#processCandidate({
        runId,
        jobKey,
        jobContext,
        jobRequirement,
        customRequirement,
        enterpriseKnowledge,
        candidate,
        processedGeekIds,
        pageVerdictMap,
        stats,
        runner,
        bossAccountId,
        loopSignals
      });

      // 三类权益耗尽(沟通/查看/下载)都走停排:原来只认 boss_chat_quota_exhausted,
      // detail 页的查看/下载墙(boss_view_/boss_resume_quota_exhausted)会被漏掉,这里统一收口。
      if (isQuotaExhaustedReason(candidateResult?.stopReason)) {
        stats.totalEvaluated += 1;
        return this.#handleQuotaExhausted({
          runId,
          effectiveTargetCount,
          stats,
          quotaInfo: candidateResult,
          runner
        });
      }
      if (isAuthBlockedReason(candidateResult?.stopReason)) {
        stats.totalEvaluated += 1;
        return this.#handleAuthBlocked({
          runId,
          effectiveTargetCount,
          stats,
          authInfo: candidateResult,
          runner,
          jobContext,
          bossAccountId
        });
      }
      let popupCloseRecovered = false;
      const popupCloseRawReason = candidateResult?.diagnostic?.rawReason || candidateResult?.suspiciousReason || '';
      if (
        candidateResult?.automationUncertain &&
        candidateResult?.uncertainPhase === 'popup_close_after_greet' &&
        popupCloseRawReason === 'boss_recommend_popup_close_target_unhittable'
      ) {
        // 打招呼已确认并落库后，关闭键连续两次 hit-test 都失败，说明旧弹层 DOM 已不再
        // 可信。继续点/发 ESC 都可能误伤页面；整页导航会确定性销毁旧 document，因此
        // 在同一 run 内重建推荐页状态，再从列表重新取坐标继续下一位候选人。
        const recovery = await this.#recoverRecommendPage({
          runId,
          runner,
          jobContext,
          effectiveRecommendTab
        });
        if (recovery.ok) {
          popupCloseRecovered = true;
          this.#resetPopupCloseStreak(bossAccountId);
          await this.#recordEvent(runId, {
            eventId: `source-loop-popup-close-recovered:${runId}:${candidate.geekId}`,
            eventType: 'source_loop_popup_close_recovered',
            stage: 'source_loop',
            message: `recommend page restored after popup close target became unhittable: ${candidate.name || candidate.geekId}`,
            payload: {
              bossEncryptGeekId: candidate.geekId,
              candidateName: candidate.name || '',
              suspiciousReason: popupCloseRawReason,
              uncertainPhase: candidateResult.uncertainPhase
            }
          });
        } else {
          candidateResult.diagnostic = {
            ...(candidateResult.diagnostic || {}),
            recoveryReason: recovery.reason || 'recommend_page_recovery_failed',
            recoveryDiagnostic: recovery.diagnostic || null
          };
        }
      }
      if (
        !popupCloseRecovered &&
        (candidateResult?.automationUncertain || isAutomationUncertainReason(candidateResult?.stopReason))
      ) {
        stats.totalEvaluated += 1;
        return this.#handleAutomationUncertain({
          runId,
          effectiveTargetCount,
          stats,
          uncertainInfo: candidateResult,
          runner,
          jobContext,
          bossAccountId,
          phase: candidateResult?.uncertainPhase || 'candidate_processing'
        });
      }

      stats.totalEvaluated += 1;
      // 任何"前进"信号都重置连续跳过计数：
      //  - greeted / alreadyChatting：卡片有效、流程正常推进
      //  - skippedByTagFilter：B 层是廉价过滤（不消耗 BOSS 配额、不点不合适按钮），
      //    命中只意味着这一位候选人不合适，不代表"推荐池真的没料了"。如果 HR 配
      //    了"只要北京"的 tag_filter 而推荐池里大量是别的城市，把 B 层算作 skip
      //    会让 consecutiveSkipsLimit 在很短时间内被触发早停 —— 这是误杀。
      // 只有 skip / error 才会让 consecutiveSkips 累加，触发"推荐池真的没料了"早停。
      if (
        stats.greeted > greetedBefore ||
        stats.alreadyChatting > alreadyChattingBefore ||
        stats.skippedByTagFilter > tagSkippedBefore
      ) {
        consecutiveSkips = 0;
      } else {
        consecutiveSkips += 1;
      }

      await this.#recordEvent(runId, {
        eventId: `source-loop-checkpoint:${runId}:${stats.totalEvaluated}`,
        eventType: 'source_checkpoint',
        stage: 'source_loop',
        message: `checkpoint after candidate ${stats.totalEvaluated}`,
        payload: { ...stats }
      });

      // popup 连败熔断:detail 连续打不开先复查页面归属(边界探针到点击之间仍可能被人切走),
      // 被切走 → 恢复路径;归属完好仍连败到阈值 → 软停交下个 slot 全新导航重试。
      if (loopSignals.popupNotOpened) {
        popupNotOpenedStreak += 1;
        if (popupNotOpenedStreak >= POPUP_OPEN_FAILURE_OWNERSHIP_CHECK_STREAK) {
          const streakProbe = await this.#inspectTopPageState({ runId, runner });
          if (this.#classifyPageOwnership(streakProbe) === 'lost') {
            const hijackResult = await this.#handlePageOwnershipLost({
              runId,
              runner,
              jobContext,
              effectiveRecommendTab,
              effectiveTargetCount,
              stats,
              bossAccountId,
              href: streakProbe?.diagnostic?.href || null,
              hijackCounter,
              phase: 'popup_open_streak'
            });
            if (hijackResult) return hijackResult;
            popupNotOpenedStreak = 0;
          } else if (popupNotOpenedStreak >= POPUP_OPEN_FAILURE_SOFT_STOP_STREAK) {
            return this.#softStopRunWithoutLock({
              runId,
              effectiveTargetCount,
              stats,
              runner,
              reason: 'source_popup_open_uncertain',
              eventIdPrefix: 'source-loop-popup-open-soft-stop',
              eventType: 'source_loop_popup_open_soft_stopped',
              message: `detail popup failed to open ${popupNotOpenedStreak} candidates in a row with page ownership intact, soft-stopping run without locking account`,
              extra: { popupNotOpenedStreak, uncertainPhase: 'popup_open_streak' }
            });
          }
        }
      } else if (loopSignals.popupOpened) {
        popupNotOpenedStreak = 0;
      }
    }

    // 红点抢占退出:source loop 主动让位给 inbox drain。stats.greeted 已经是
    // 本 tick 实际打过的招呼数(BOSS 配额已经按 greeted 数扣过)。run 当作 completed
    // 收尾,dispatcher 看到 reason='inbox_preempted' 把 job 回退 pending +
    // cumulative_greeted += greeted,drain 跑完同一 job 接着 greeting 剩余 allocation。
    if (inboxPreempted) {
      const preemptSummary = {
        targetCount: effectiveTargetCount,
        achievedCount: stats.greeted,
        ...stats,
        reason: 'inbox_preempted',
        unreadCount: inboxPreemptUnreadCount,
        finalPageRefreshed: false
      };

      await this.#recordEvent(runId, {
        eventId: `source-loop-inbox-preempted:${runId}`,
        eventType: 'source_loop_inbox_preempted',
        stage: 'source_loop',
        message: `source loop preempted by ${inboxPreemptUnreadCount} unread chat(s)`,
        payload: preemptSummary
      });

      await this.agentService.completeRun({
        runId,
        payload: preemptSummary
      });

      return { ok: true, stats: preemptSummary, reason: 'inbox_preempted' };
    }

    // Handle global deadline exceeded (watchdog)
    if (deadlineExceeded) {
      const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
      const timeoutSummary = {
        targetCount: effectiveTargetCount,
        achievedCount: stats.greeted,
        ...stats,
        reason: 'max_runtime_exceeded',
        maxRunMs: this.maxRunMs,
        finalPageRefreshed: false,
        ...(screenshotPath ? { screenshotPath } : {})
      };

      await this.#recordEvent(runId, {
        eventId: `source-loop-deadline:${runId}`,
        eventType: 'source_loop_failed',
        stage: 'source_loop',
        message: `source loop exceeded max runtime (${this.maxRunMs}ms)`,
        payload: timeoutSummary
      });

      await this.agentService.failRun({
        runId,
        message: 'source_loop_deadline_exceeded',
        payload: timeoutSummary
      });

      return { ok: false, stats: timeoutSummary, reason: 'max_runtime_exceeded' };
    }

    // Handle manual stop
    if (signal?.aborted) {
      const stoppedSummary = {
        targetCount: effectiveTargetCount,
        achievedCount: stats.greeted,
        ...stats,
        reason: 'manually_stopped'
      };

      await this.#recordEvent(runId, {
        eventId: `source-loop-stopped:${runId}`,
        eventType: 'source_loop_stopped',
        stage: 'source_loop',
        message: '寻源任务已手动停止',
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

    // Phase 4: Complete run
    // 批次打满 → 日目标未清,下一 tick 大概率回本岗位续跑,且起手 navigateTo 因 skipIfMatches
    // 短路不会重新加载 —— 此时收尾整页刷新换新鲜推荐池是唯一的列表更新点(不刷的话
    // 下一段重走旧列表,既慢又可能把连跳烧到熔断误判推荐池枯竭)。其余收尾路径
    // (preempt/跑空/配额墙/手动停)后面没人立刻回这份列表,不刷。finalPageRefreshed
    // 透传给 dispatcher 的 peekResidualBadge:没导航过的页面 badge 是活的,peek 免重试等待。
    const batchFilled = Number.isFinite(effectiveTargetCount)
      && effectiveTargetCount > 0
      && stats.greeted >= effectiveTargetCount;
    const summary = {
      targetCount: effectiveTargetCount,
      achievedCount: stats.greeted,
      ...stats,
      finalPageRefreshed: batchFilled
    };

    if (stats.greeted < effectiveTargetCount) {
      if (stoppedByConsecutiveSkips) {
        summary.reason = 'consecutive_skips_limit_reached';
        summary.consecutiveSkipsLimit = this.consecutiveSkipsLimit;
      } else {
        const nonGreeted = stats.skipped + stats.alreadyChatting + stats.errors;
        summary.reason = nonGreeted >= this.maxSkips
          ? 'max_skips_reached'
          : 'candidate_pool_exhausted';
      }
      if (summary.reason === 'candidate_pool_exhausted') {
        summary.poolExhaustionProbe = {
          loadedTotal: lastRecommendListTotal,
          inspectedLimit: lastInspectLimit,
          processedGeekIds: processedGeekIds.size,
          loadMoreAttempts,
          noGrowthLoadMoreAttempts,
          maxNoGrowthLoadMoreAttempts
        };
      }
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-done:${runId}`,
      eventType: 'source_loop_completed',
      stage: 'source_loop',
      message: 'deterministic source loop finished',
      payload: summary
    });

    if (batchFilled) {
      await this.#refreshRecommendAfterBatchFilled({ runId, runner, jobContext });
    }

    await this.agentService.completeRun({
      runId,
      payload: summary
    });

    return { ok: true, stats: summary };
  }

  // 只有「批次打满、同岗下一 tick 续跑」才整页刷新:续跑起手因 skipIfMatches 短路会
  // 直接复用本页,这次刷新是下一段拿到新鲜推荐池的唯一机会。失败只记警告不改 run 结果。
  async #refreshRecommendAfterBatchFilled({ runId, runner, jobContext }) {
    try {
      await runner.navigateTo({
        runId,
        url: buildRecommendInitialUrl(jobContext?.bossEncryptJobId || null),
        force: true
      });
      // 收尾 hard reload 正是"客户端下载"每日推广层的高发触发点,且弹出有 1-2s 延迟;
      // 不清掉它会一直糊在用户屏幕上直到下个 run 的 after_bind。best-effort:关不掉只记
      // 事件。等待 gate 在 humanizeJitterEnabled 上:candidateDelay=0 的单测不跑真实 sleep。
      if (typeof runner?.dismissBlockingOverlays === 'function') {
        if (this.humanizeJitterEnabled) {
          await this.sleep(2_000);
        }
        await this.#dismissBlockingOverlays({ runId, runner, phase: 'after_batch_filled_refresh' });
      }
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `source-loop-refresh-warn:${runId}`,
        eventType: 'source_loop_warning',
        stage: 'source_loop',
        message: `batch-filled recommend refresh failed: ${error.message}`,
        payload: { error: error.message }
      });
    }
  }

  async #tryLoadMoreRecommendCandidates({
    runId,
    runner,
    noGrowthLoadMoreAttempts,
    maxNoGrowthLoadMoreAttempts
  }) {
    if (!runner || typeof runner.loadMoreRecommendCandidates !== 'function') {
      return { attempted: false, grew: false, reason: 'runner_unsupported' };
    }

    let result;
    try {
      result = await runner.loadMoreRecommendCandidates({ runId });
    } catch (error) {
      result = { ok: false, grew: false, reason: error.message || 'load_more_failed' };
    }

    const grew = Boolean(result?.grew);
    await this.#recordEvent(runId, {
      eventId: `source-loop-load-more:${runId}:${Date.now()}:${noGrowthLoadMoreAttempts}`,
      eventType: 'source_loop_load_more',
      stage: 'source_loop',
      message: grew
        ? 'recommend list loaded more candidates'
        : 'recommend list did not grow',
      payload: {
        ...(result || {}),
        grew,
        noGrowthLoadMoreAttemptsBefore: noGrowthLoadMoreAttempts,
        maxNoGrowthLoadMoreAttempts
      }
    });

    return { attempted: true, grew, result };
  }

  // 每次 inspectRecommendList 后调一次:把本页里"还没在 pageVerdictMap 里 + 还没在
  // processedGeekIds 里 + 不是 alreadyChatting + 有 geekId"的子集打包丢给
  // evaluateListPrefilterPage, 一次 LLM 评完所有未评候选人, verdict 写回 map。
  // 一个 geekId 一生只被 LLM 评一次。
  async #prefillListVerdicts({ runId, candidates, processedGeekIds, pageVerdictMap, jobContext }) {
    if (!pageVerdictMap || !Array.isArray(candidates) || candidates.length === 0) return;
    const listPrefilterConfig = buildListPrefilterConfig(jobContext);
    if (!listPrefilterConfig) return;
    const hasAnyRule = (listPrefilterConfig.expectCityWhitelist?.length || 0) > 0
      || (listPrefilterConfig.expectPositionWhitelist?.length || 0) > 0
      || (listPrefilterConfig.candidateActivityWhitelist?.length || 0) > 0
      || (typeof listPrefilterConfig.llmPrompt === 'string' && listPrefilterConfig.llmPrompt.trim() !== '');
    if (!hasAnyRule) return;

    const unmapped = candidates.filter((c) => (
      c?.geekId
      && !pageVerdictMap.has(c.geekId)
      && !processedGeekIds.has(c.geekId)
      && !c.alreadyChatting
    ));
    if (!unmapped.length) return;

    let result;
    try {
      result = await evaluateListPrefilterPage({
        candidates: unmapped,
        config: listPrefilterConfig,
        llmEvaluator: this.llmEvaluator,
        runId
      });
    } catch (error) {
      // 防御性: page evaluator 不应抛错。万一抛了, 把这一批都打成 fall-pass
      // 写入 map, 避免外层每次 refresh 都反复重跑相同的失败路径。
      const msg = error?.message || String(error);
      for (const c of unmapped) {
        pageVerdictMap.set(c.geekId, {
          skip: false,
          source: 'fall-open',
          verdict: 'pass',
          reason: `evaluator_error:${msg}`
        });
      }
      await this.#recordEvent(runId, {
        eventId: `source-loop-list-prefilter-batch-error:${runId}:${Date.now()}`,
        eventType: 'source_loop_warning',
        stage: 'source_loop',
        message: `list prefilter batch evaluator threw: ${msg}`,
        payload: { evaluated: unmapped.length, error: msg }
      });
      return;
    }

    for (const [geekId, verdict] of result.map) {
      pageVerdictMap.set(geekId, verdict);
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-list-prefilter-batch:${runId}:${Date.now()}`,
      eventType: 'candidate_list_prefilter_batch',
      stage: 'source_loop',
      message: `list prefilter batch evaluated ${unmapped.length} candidates`,
      payload: {
        evaluated: unmapped.length,
        tagPass: result.stats?.tagPass || 0,
        tagCityReject: result.stats?.tagCityReject || 0,
        activityReject: result.stats?.activityReject || 0,
        llmPass: result.stats?.llmPass || 0,
        llmReject: result.stats?.llmReject || 0,
        fallOpen: result.stats?.fallOpen || 0,
        llmError: result.llmError || null,
        llmParseError: result.llmParseError || null
      }
    });
  }

  async #processCandidate({ runId, jobKey, jobContext, jobRequirement, customRequirement, enterpriseKnowledge, candidate, processedGeekIds, pageVerdictMap, stats, runner, bossAccountId = null, loopSignals = null }) {
    const bossEncryptGeekId = candidate.geekId;
    const candidateText = candidate.text || '';
    const candidateName = candidate.name || parseCardText(candidateText).name;
    const parsed = {
      name: candidateName,
      gender: candidate.gender || '',
      age: candidate.age || '',
      city: candidate.city || '',
      education: candidate.education || '',
      experience: candidate.experience || '',
      school: candidate.school || '',
      salary: candidate.salary || '',
      expectedPosition: candidate.expectedPosition || candidate.expectPosition || '',
      workStatus: candidate.workStatus || '',
      activeText: candidate.activeText || '',
      online: candidate.online === true,
      advantages: candidate.advantages || '',
      tags: Array.isArray(candidate.tags) ? candidate.tags.filter(Boolean) : []
    };

    if (!bossEncryptGeekId) {
      stats.errors += 1;
      this.#incrementSkipSummary(stats, 'missingIdentity');
      await this.#recordEvent(runId, {
        eventId: `source-loop-missing-identity:${runId}:${Date.now()}`,
        eventType: 'candidate_missing_identity',
        stage: 'source_loop',
        message: `candidate card missing geekId: ${candidateName || 'unknown candidate'}`,
        payload: {
          candidateName,
          cardIndex: typeof candidate.index === 'number' ? candidate.index : null,
          cardTextLength: candidateText.length,
          reason: 'missing_geek_id'
        }
      });
      return;
    }

    // 加入 processedGeekIds 必须在所有 short-circuit 前面：
    // alreadyChatting / B 层 tag_filter / DB dedup / detail popup 失败 等任意分支跳过后，
    // 都不能让下一轮 inspectRecommendList 把同一位再捞回来形成死循环。
    processedGeekIds.add(bossEncryptGeekId);

    // Already chatting detection from button text
    if (candidate.alreadyChatting) {
      stats.alreadyChatting += 1;
      this.#incrementSkipSummary(stats, 'alreadyChatting');
      await this.#recordEvent(runId, {
        eventId: `source-loop-already:${runId}:${bossEncryptGeekId}`,
        eventType: 'candidate_already_chatting',
        stage: 'source_loop',
        message: `already chatting: ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          reason: 'boss_card_already_chatting',
          source: 'boss_card',
          actionText: candidate.actionText || candidate.currentActionText || ''
        }
      });
      return;
    }

    // 4 层筛选 B 层：推荐列表卡片标签初筛。命中即"系统内跳过"——不打开
    // detail popup、不消耗 BOSS 打招呼配额、不点不合适按钮（推荐列表 UI 没有该
    // 按钮，硬规则）。fail-open：candidate 字段缺失则该规则跳过判定，避免误杀。
    {
      // BOSS 卡片字段:`age` 现在是字符串("28岁"),`ageNum` 是数字(28);B 层 tag
      // 筛选用数字阈值,优先用 ageNum,fallback 到 age 字符串解析(兼容旧测试 fixture)。
      const numericAge = (typeof candidate.ageNum === 'number' && Number.isFinite(candidate.ageNum))
        ? candidate.ageNum
        : (typeof candidate.age === 'number' ? candidate.age : (() => {
            const m = String(candidate.age || '').match(/(\d+)/);
            return m ? Number(m[1]) : null;
          })());
      const tagFilterResult = evaluateTagFilters(
        {
          age: numericAge,
          city: candidate.city || '',
          expectPosition: candidate.expectPosition || ''
        },
        jobContext?.tagFilters || null
      );
      if (tagFilterResult.skip) {
        stats.skippedByTagFilter += 1;
        this.#incrementSkipSummary(stats, 'tagFilter');
        // processedGeekIds 已在函数开头加入，这里不重复 add
        await this.#recordEvent(runId, {
          eventId: `source-loop-tag-filter-skip:${runId}:${bossEncryptGeekId}`,
          eventType: 'tag_filter_skipped',
          stage: 'source_loop',
          message: `tag filter skipped: ${candidateName} [${tagFilterResult.hits.join(',')}]`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            hits: tagFilterResult.hits,
            candidateAge: numericAge,
            candidateCity: candidate.city || '',
            candidateExpectPosition: candidate.expectPosition || ''
          }
        });
        return;
      }
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-card-read:${runId}:${bossEncryptGeekId}`,
      eventType: 'candidate_card_read',
      stage: 'source_loop',
      message: `read card: ${candidateName}`,
      payload: {
        bossEncryptGeekId,
        candidateName,
        cardIndex: typeof candidate.index === 'number' ? candidate.index : null,
        cardTextLength: candidateText.length,
        city: candidate.city || '',
        education: candidate.education || '',
        experience: candidate.experience || '',
        school: candidate.school || '',
        age: candidate.age || candidate.ageNum || '',
        expectPosition: candidate.expectPosition || candidate.expectedPosition || '',
        alreadyChatting: candidate.alreadyChatting || false
      }
    });

    // DB dedup (scoped to current job)：必须放在 #openCandidateDetail 之前。
    // BOSS 每次"点开候选人详情"也是要扣权益的；如果一个 geekId 在 job 维度已经被
    // skipped/greeted 过，本轮再点开看一眼只是浪费权益，且 LLM 用同一份简历不会改判。
    // 历史 bug：早先 dedup 是先 openCandidateDetail 再 closeRecommendPopup，HR 在
    // 屏幕上看到的就是"候选人详情被点开后秒关"。geekId 在 inspectRecommendList 阶段
    // 已经拿到了，dedup 不依赖 popup。
    try {
      const existing = await this.agentService.findLatestCandidateByGeekId(bossEncryptGeekId, jobKey, bossAccountId);
      if (existing && existing.lifecycleStatus && existing.lifecycleStatus !== 'discovered') {
        stats.alreadyChatting += 1;
        // dedup 早返回绕开了 #openCandidateDetail 内部的 #ensurePopupClosed preflight。
        // 上一位的 closeRecommendPopup 在 Linux/Xvfb 上偶发关不上，残留 popup 会跨越
        // 多个连续 dedup 候选人，直到下一个非 dedup 候选人才被清掉 —— 期间 inspectRecommendDetail
        // 仍读得到上一位的简历，体验上是一种延迟到下次才暴露的脏状态。这里显式收一次。
        try { await this.#ensurePopupClosed({ runId, runner, bossEncryptGeekId, candidateName, bossAccountId }); } catch (_) {}
        this.#incrementSkipSummary(stats, 'dbDedup');
        await this.#recordEvent(runId, {
          eventId: `source-loop-dedup:${runId}:${bossEncryptGeekId}`,
          eventType: 'candidate_db_dedup_skipped',
          stage: 'source_loop',
          message: `db dedup: ${candidateName} already ${existing.lifecycleStatus}`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            status: existing.lifecycleStatus,
            source: 'local_candidate_history',
            reason: `existing_lifecycle_status:${existing.lifecycleStatus}`
          }
        });
        return;
      }
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `source-loop-dedup-check-failed:${runId}:${bossEncryptGeekId}`,
        eventType: 'candidate_dedup_check_failed',
        stage: 'source_loop',
        message: `dedup check failed: ${candidateName} - ${error.message || 'unknown'}`,
        payload: { bossEncryptGeekId, candidateName, reason: error.message || 'unknown' }
      });
    }

    // 列表初筛 verdict 查表 — 真正 LLM 调用已在外层 #prefillListVerdicts 完成,
    // 这里只按 candidate.geekId 读 pageVerdictMap。
    //   - reject → 跳过, 不打开 detail popup (节省 BOSS 权益), 记 skipped 事件
    //   - pass → 静默通过, 不再单独刷一条 "passed" 事件
    //     (默认行为不需要写日志; 紧接着的 candidate_card_read 已经表示该候选人在被处理)
    if (pageVerdictMap) {
      const prefilterResult = pageVerdictMap.get(bossEncryptGeekId);
      if (prefilterResult?.skip) {
        stats.skippedByListPrefilter += 1;
        this.#incrementSkipSummary(stats, 'listPrefilter');
        await this.#recordEvent(runId, {
          eventId: `source-loop-list-prefilter-skip:${runId}:${bossEncryptGeekId}`,
          eventType: 'candidate_list_prefilter_skipped',
          stage: 'source_loop',
          message: `list pre-filter skipped: ${candidateName} [${prefilterResult.source}/${prefilterResult.reason}]`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            source: prefilterResult.source,
            verdict: prefilterResult.verdict || 'reject',
            reason: prefilterResult.reason,
            candidateCity: candidate.city || '',
            candidateExpectPosition: candidate.expectPosition || candidate.expectedPosition || ''
          }
        });
        return;
      }
    }

    // Step 1: Open detail popup by clicking on the freshly fetched candidate card.
    // 返回结构 { ok, [quotaExhausted, reason, quotaMessage] }:ok 是"详情是否打开"的布尔等价,
    // 下游 5 处仍按布尔消费;quotaExhausted 仅在 detail 撞上权益墙时出现。
    const detailResult = await this.#openCandidateDetail({ runId, bossEncryptGeekId, candidateName, candidate, runner, bossAccountId });

    if (detailResult?.authBlocked) {
      return {
        stopReason: detailResult.reason || 'boss_risk_verify_blocked',
        authMessage: detailResult.authMessage || detailResult.reason || 'boss_risk_verify_blocked',
        authDiagnostic: detailResult.diagnostic || null,
        authPhase: detailResult.authPhase || 'open_candidate_detail'
      };
    }

    // detail 在权益墙后打不开 —— 与 greet 撞墙同处理:翻成 stopReason 信封交给 line ~696
    // 的外层循环路由到 #handleQuotaExhausted 停排,避免循环空转被误标 candidate_pool_exhausted。
    if (detailResult?.quotaExhausted) {
      return {
        stopReason: detailResult.reason || 'boss_chat_quota_exhausted',
        quotaMessage: detailResult.quotaMessage || detailResult.reason || 'boss_chat_quota_exhausted'
      };
    }

    if (detailResult?.automationUncertain || isAutomationUncertainReason(detailResult?.reason)) {
      return {
        stopReason: 'source_automation_uncertain',
        automationUncertain: true,
        suspiciousReason: normalizeAutomationUncertainReason(detailResult.reason) || 'source_automation_uncertain',
        diagnostic: detailResult.diagnostic || null,
        uncertainPhase: detailResult.uncertainPhase || 'open_candidate_detail'
      };
    }

    const popupOpened = !!detailResult?.ok;

    // 上报给外层循环的连败信号:popup 真实打开 / 明确打不开才置位;
    // 走不到 popup 的跳过路径两者都不置,外层 streak 保持不变。
    if (loopSignals) {
      if (detailResult?.popupNotOpened) loopSignals.popupNotOpened = true;
      else if (popupOpened) loopSignals.popupOpened = true;
    }

    // Step 2: Scroll through the full resume and read complete text
    let fullResumeText = '';
    if (popupOpened) {
      try {
        const resumeResult = await runner.scrollAndReadResumeDetail({ runId });
        if (resumeResult?.ok && resumeResult.fullText) {
          fullResumeText = normalizeFullResumeText(resumeResult.fullText);
          await this.#recordEvent(runId, {
            eventId: `source-loop-resume-read:${runId}:${bossEncryptGeekId}`,
            eventType: 'resume_detail_read',
            stage: 'source_loop',
            message: `read full resume: ${candidateName} (${fullResumeText.length} chars, ${resumeResult.segments} segments)`,
            payload: {
              bossEncryptGeekId,
              candidateName,
              textLength: fullResumeText.length,
              rawTextLength: String(resumeResult.fullText || '').length,
              segments: resumeResult.segments,
              mode: resumeResult.mode
            }
          });
          // AllInOne 节点 2:详情读到即推(简历全文 + 卡片字段 + tags),与后续评估/打招呼解耦。
          this.#asyncPushPortalResumeDetail({
            runId,
            jobContext,
            bossEncryptGeekId,
            candidateName,
            parsedCard: parsed,
            fullResumeText,
            candidateSourceType: 'search'
          });
        }
      } catch (error) {
        // Non-fatal: fall back to card text for evaluation
      }
    }

    // Step 2b: 4 层筛选 C/D 层 — 简历到手后命中关键词规则 / LLM 精筛即 unsuitable，
    // 直接点 .btn-quxiao 把候选人从推荐列表清出去，不再消耗 BOSS 打招呼配额。
    // C/D 都未命中时 fall through 到原有 LLM evaluator 兜底（PRD §6.3.2 边界原则）。
    const evaluationText = fullResumeText || candidateText;

    // Step 2b: 4 层筛选 C/D 层(PRD §6.3.2)。命中即 unsuitable —— 顺序:upsert
    // 候选人 → markGuardUnsuitable 翻 guard_status → 点 BOSS .btn-quxiao。
    // 三步都失败也无副作用(下次不会重复打)。未命中 fall through 到 LLM 兜底。
    {
      let stageResult;
      try {
        stageResult = await evaluateResumeStageFilters({
          resumeText: fullResumeText || null,
          candidate: parsed,
          jobContext,
          aiFilterEvaluator: this.aiFilterEvaluator,
          runId
        });
      } catch (error) {
        // C/D 评估器不应抛错，但万一抛了别让它阻塞主流程；当作未命中走兜底
        stageResult = { skip: false, layer: null, error: error.message };
      }

      if (stageResult?.skip) {
        stats.skippedByResumeStage += 1;
        this.#incrementSkipSummary(stats, 'resumeStage');
        const layer = stageResult.layer || 'C';
        const reason = stageResult.reason || `resume_stage_${layer}_unfit`;
        const hits = Array.isArray(stageResult.hits) ? stageResult.hits : [];

        await this.#recordEvent(runId, {
          eventId: `source-loop-resume-stage-skip:${runId}:${bossEncryptGeekId}`,
          eventType: 'candidate_resume_stage_skipped',
          stage: 'source_loop',
          message: `resume-stage ${layer} unfit: ${candidateName} - ${reason}`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            layer,
            hits,
            reason,
            confidence: stageResult.confidence ?? null
          }
        });

        // 顺序固定：先 upsertCandidate 把 job_candidates 行落库（默认 guard_status='active'），
        // 再 markGuardUnsuitable 把它翻成 'unsuitable'。
        // —— 反过来不行：首次发现的候选人 markGuardUnsuitable 通过 (jobKey, bossEncryptGeekId)
        // 走 people / job_candidates join 找不到行，会静默返回 ok:false, updated:0；随后的
        // upsertCandidate 又用默认 'active' 创建行，DB 护栏永远建不起来。
        try {
          const sourceProfile = buildCandidateSourceProfile(candidate);
          await this.agentService.upsertCandidate({
            runId,
            eventId: `source-loop-candidate:${runId}:${bossEncryptGeekId}`,
            occurredAt: new Date().toISOString(),
            jobKey,
            bossEncryptGeekId,
            name: candidateName,
            city: parsed.city,
            education: parsed.education,
            experience: parsed.experience,
            school: parsed.school,
            status: 'discovered',
            metadata: {
              age: candidate.age || '',
              decision: 'skip',
              priority: layer,
              reasoning: reason,
              unfitLayer: layer,
              unfitReason: reason,
              unfitHits: hits,
              unfitConfidence: stageResult.confidence ?? null,
              sourceProfile,
              evaluationMode: fullResumeText ? 'full_resume_detail' : 'list_card_fallback',
              fullResumeText: fullResumeText ? fullResumeText.slice(0, 10000) : undefined,
              resumeReadAt: fullResumeText ? new Date().toISOString() : undefined
            }
          });
        } catch (error) {
          this.#incrementSkipSummary(stats, 'persistenceFailure');
          await this.#recordEvent(runId, {
            eventId: `source-loop-candidate-persist-failed:${runId}:${bossEncryptGeekId}`,
            eventType: 'candidate_persist_failed',
            stage: 'source_loop',
            message: `candidate persist failed: ${candidateName} - ${error.message || 'unknown'}`,
            payload: {
              bossEncryptGeekId,
              candidateName,
              reason: error.message || 'unknown',
              decision: 'skip',
              layer,
              source: 'resume_stage_skip'
            }
          });
        }

        // 候选人 row 落库后再翻 guard_status（本地『不合适』标记，供报表/导出与复聊护栏使用）。
        try {
          await this.agentService.markGuardUnsuitable({
            jobKey,
            bossEncryptGeekId,
            reason: `resume_stage_${layer}:${reason}`,
            runId,
            eventId: `source-loop-guard-unsuit:${runId}:${bossEncryptGeekId}`
          });
        } catch (error) {
          await this.#recordEvent(runId, {
            eventId: `source-loop-guard-unsuit-failed:${runId}:${bossEncryptGeekId}`,
            eventType: 'candidate_guard_mark_failed',
            stage: 'source_loop',
            message: `guard unsuitable mark failed: ${candidateName} - ${error.message || 'unknown'}`,
            payload: { bossEncryptGeekId, candidateName, layer, reason: error.message || 'unknown' }
          });
        }

        // 不再点 BOSS 详情页「不合适」按钮（原 markCandidateUnfit）。但 openCandidateDetail
        // 前的 DB dedup（见本文件 findLatestCandidateByGeekId 早返回）只看 lifecycle_status，
        // guard_status='unsuitable' 不算数；若不把 lifecycle 推进到 'skipped'，候选人会一直留在
        // BOSS 推荐列表，下个 run 被 dedup 放行 → 重新打开详情读简历（白扣 BOSS 详情权益）→
        // 再次命中 C/D，无限重复。这里补一次本地软跳过堵住该洞。
        try {
          await this.agentService.markCandidateSkipped({
            jobKey,
            bossEncryptGeekId,
            reason: `resume_stage_${layer}:${reason}`,
            runId
          });
        } catch (error) {
          await this.#recordEvent(runId, {
            eventId: `source-loop-resume-stage-skip-persist-failed:${runId}:${bossEncryptGeekId}`,
            eventType: 'candidate_skip_persist_failed',
            stage: 'source_loop',
            message: `resume-stage skip persist failed: ${candidateName} - ${error.message || 'unknown'}`,
            payload: { bossEncryptGeekId, candidateName, layer, reason: error.message || 'unknown' }
          });
        }

        // 关闭详情 popup：之前靠点「不合适」让 BOSS 自动关闭，现在不点了，必须显式收一次。
        if (popupOpened) {
          try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
        }

        return;
      }
    }

    // Step 3: LLM evaluation based on full resume detail (fall back to the current list card text)
    // 卡片 DOM 已经结构化拿出来的字段（age/experience/education/workStatus/city/...）
    // 直接当"权威画像"塞给 LLM，省得 LLM 从 canvas 还原文本里再猜一遍。
    const candidateProfile = buildCandidateSourceProfile(candidate);
    let decision;
    try {
      decision = await this.llmEvaluator.evaluateCandidate({
        jobRequirement,
        candidateDetail: { name: candidateName, detailText: evaluationText, profile: candidateProfile },
        customRequirement,
        enterpriseKnowledge
      });
    } catch (error) {
      stats.errors += 1;
      decision = { action: 'skip', tier: 'C', reason: `llm_error:${error.message}`, facts: {} };
    }

    // Record LLM analysis in event log
    await this.#recordEvent(runId, {
      eventId: `source-loop-llm:${runId}:${bossEncryptGeekId}`,
      eventType: 'candidate_evaluated',
      stage: 'source_loop',
      message: `LLM ${decision.action}: ${candidateName} [${decision.tier}] ${decision.reason}`,
      payload: {
        bossEncryptGeekId,
        candidateName,
        action: decision.action,
        tier: decision.tier,
        reason: decision.reason,
        facts: decision.facts,
        evaluationSource: fullResumeText ? 'full_resume' : 'card_text',
        evaluationTextLength: evaluationText.length
      }
    });

    // Write candidate record (with full resume text if available)
    try {
      await this.agentService.upsertCandidate({
        runId,
        eventId: `source-loop-candidate:${runId}:${bossEncryptGeekId}`,
        occurredAt: new Date().toISOString(),
        jobKey,
        bossEncryptGeekId,
        name: candidateName,
        city: parsed.city,
        education: parsed.education,
        experience: parsed.experience,
        school: parsed.school,
        status: 'discovered',
        metadata: {
          age: candidate.age || '',
          decision: decision.action,
          priority: decision.tier,
          facts: decision.facts,
          reasoning: decision.reason,
          sourceProfile: candidateProfile,
          evaluationMode: fullResumeText ? 'full_resume_detail' : 'list_card_fallback',
          fullResumeText: fullResumeText ? fullResumeText.slice(0, 10000) : undefined,
          resumeReadAt: fullResumeText ? new Date().toISOString() : undefined
        }
      });
    } catch (error) {
      this.#incrementSkipSummary(stats, 'persistenceFailure');
      await this.#recordEvent(runId, {
        eventId: `source-loop-candidate-persist-failed:${runId}:${bossEncryptGeekId}`,
        eventType: 'candidate_persist_failed',
        stage: 'source_loop',
        message: `candidate persist failed: ${candidateName} - ${error.message || 'unknown'}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          reason: error.message || 'unknown',
          decision: decision.action,
          tier: decision.tier,
          source: 'candidate_evaluation'
        }
      });
    }

    // Async push no-source resume to external platform (fire-and-forget)
    this.#asyncPushNoSourceResume({
      runId,
      jobContext,
      bossEncryptGeekId,
      candidateName,
      parsedCard: parsed,
      fullResumeText,
      decision,
      candidateSourceType: 'search'
    });

    // Step 4: Execute greet or skip (popup is already open)
    if (decision.action === 'greet' && popupOpened) {
      const greetResult = await this.#greetInOpenPopup({
        runId,
        jobKey,
        bossEncryptGeekId,
        candidateName,
        runner,
        bossAccountId,
        candidate
      });

      if (greetResult.quotaExhausted) {
        return {
          stopReason: 'boss_chat_quota_exhausted',
          quotaMessage: greetResult.resultText || greetResult.reason || 'boss_chat_quota_exhausted'
        };
      }

      if (greetResult.riskBlocked) {
        return {
          stopReason: greetResult.reason || 'boss_risk_verify_blocked',
          authMessage: greetResult.resultText || greetResult.reason || 'boss_risk_verify_blocked'
        };
      }

      if (greetResult.greeted) {
        stats.greeted += 1;
        // 打招呼成功立即异步推 portal sourcing-events:event_type=greet_sent。
        // 智聊老链路没有这条事件类型,不重复推。
        this.#asyncPushPortalGreetEvent({
          runId,
          jobContext,
          bossEncryptGeekId,
          candidateName,
          parsedCard: parsed,
          fullResumeText,
          decision,
          greetResult,
          candidateSourceType: 'search'
        });
      } else if (greetResult.alreadyChatting) {
        stats.alreadyChatting += 1;
      }

      if (greetResult.automationUncertain || isAutomationUncertainReason(greetResult.reason)) {
        return {
          stopReason: 'source_automation_uncertain',
          automationUncertain: true,
          suspiciousReason: normalizeAutomationUncertainReason(greetResult.reason) || 'source_automation_uncertain',
          diagnostic: greetResult.diagnostic || null,
          resultText: greetResult.resultText || '',
          uncertainPhase: greetResult.uncertainPhase || 'greet_result'
        };
      }

      if (!greetResult.greeted && !greetResult.alreadyChatting) {
        stats.errors += 1;
        const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
        await this.#recordEvent(runId, {
          eventId: `source-loop-greet-failed:${runId}:${bossEncryptGeekId}`,
          eventType: 'greet_failed',
          stage: 'source_loop',
          message: `greet failed: ${candidateName} - ${greetResult.reason || 'unknown'}`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            tier: decision.tier,
            reason: greetResult.reason || 'unknown',
            resultText: greetResult.resultText || '',
            ...(screenshotPath ? { screenshotPath } : {})
          }
        });
      }
    } else if (decision.action === 'greet' && !popupOpened) {
      stats.errors += 1;
      this.#incrementSkipSummary(stats, 'popupFailed');
      const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
      await this.#recordEvent(runId, {
        eventId: `source-loop-greet-no-popup:${runId}:${bossEncryptGeekId}`,
        eventType: 'greet_failed',
        stage: 'source_loop',
        message: `greet failed: ${candidateName} - popup not opened`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          tier: decision.tier,
          reason: 'popup_not_opened',
          ...(screenshotPath ? { screenshotPath } : {})
        }
      });
    } else {
      // Close popup if it was opened but we're skipping
      if (popupOpened) {
        try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
      }

      stats.skipped += 1;
      this.#incrementSkipSummary(stats, 'llmSkip');
      const skipReason = decision.reason || decision.reasoning || decision.summary || 'AI 判断不适合，但未返回具体原因';
      try {
        await this.agentService.markCandidateSkipped({
          jobKey,
          bossEncryptGeekId,
          reason: skipReason,
          runId
        });
      } catch (error) {
        await this.#recordEvent(runId, {
          eventId: `source-loop-skip-persist-failed:${runId}:${bossEncryptGeekId}`,
          eventType: 'candidate_skip_persist_failed',
          stage: 'source_loop',
          message: `candidate skip persist failed: ${candidateName} - ${error.message || 'unknown'}`,
          payload: { bossEncryptGeekId, candidateName, reason: error.message || 'unknown', decisionReason: skipReason }
        });
      }
      await this.#recordEvent(runId, {
        eventId: `source-loop-skip:${runId}:${bossEncryptGeekId}`,
        eventType: 'candidate_skipped',
        stage: 'source_loop',
        message: `skipped: ${skipReason}`,
        payload: { bossEncryptGeekId, candidateName, tier: decision.tier, reason: skipReason }
      });
    }

    return null;
  }

  async #openCandidateDetail({
    runId,
    bossEncryptGeekId,
    candidateName,
    candidate,
    runner,
    bossAccountId = null,
    overlayRecoveryAttempted = false
  }) {
    if (!candidate?.cardX || !candidate?.cardY) {
      await this.#recordEvent(runId, {
        eventId: `source-loop-detail-error:${runId}:${bossEncryptGeekId}`,
        eventType: 'source_loop_error',
        stage: 'source_loop',
        message: `no card coordinates for detail popup: ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          cardIndex: typeof candidate?.index === 'number' ? candidate.index : null,
          cardX: candidate?.cardX ?? null,
          cardY: candidate?.cardY ?? null,
          reason: 'missing_card_coordinates'
        }
      });
      return { ok: false };
    }

    // Pre-flight：上一轮 closeRecommendPopup 偶发关不上（Linux/Xvfb click 落点失效），
    // 残留的 .resume-detail-wrap 会让本轮 #waitForPopupOpen 立刻 detailOpen=true，
    // 程序就误以为新卡片打开了，反复读同一份简历。所以这里强制确认上轮已经关闭。
    const preflightOk = await this.#ensurePopupClosed({ runId, runner, bossEncryptGeekId, candidateName, bossAccountId });
    if (preflightOk !== true) {
      return {
        ok: false,
        ...(preflightOk && typeof preflightOk === 'object' ? preflightOk : {})
      };
    }

    const preClickAuthInfo = await this.#inspectAuthBlockInfo({
      runId,
      runner,
      phase: 'before_candidate_click'
    });
    if (preClickAuthInfo) {
      await this.#recordEvent(runId, {
        eventId: `source-loop-detail-auth-blocked:${runId}:${bossEncryptGeekId}:preclick`,
        eventType: 'source_loop_auth_blocked',
        stage: 'source_loop',
        message: `detail click blocked by BOSS auth/risk state: ${candidateName}`,
        payload: { bossEncryptGeekId, candidateName, ...preClickAuthInfo }
      });
      return { ok: false, authBlocked: true, ...preClickAuthInfo };
    }

    // Reset canvas captures before opening new candidate detail
    try {
      await runner.resetResumeCanvasCapture({ runId });
    } catch (error) {
      // Non-fatal
    }

    // click 落点：attempt 1 用上移 40px 瞄准头像/姓名锚点（BOSS 真正绑"打开 detail"
    // 的区域），attempt 2 回退到中部（卡片很矮或上移落到卡外的少数布局兜底）。实测
    // 中部落点偶发会落在"已查看"badge / 技能 tags / AI 解读入口等子元素上被截获
    // click，上 1/3 区域命中率显著更高。retry 不改变 pre-flight 假设：popup 没开就
    // 一定没残留，重复 scroll+click 安全。
    const clickAttempts = [
      { yOffset: -40 },
      { yOffset: 0 }
    ];

    let popupReady = false;
    // 失败诊断留痕:最后一次点击的落点坐标与遮挡元素(clickRecommendCard 的
    // elementFromPoint 检测),popup_not_opened 事件据此区分遮挡/坐标漂移/卡片重排。
    let lastClickX = null;
    let lastClickY = null;
    let lastCoveredBy = null;
    for (let attempt = 0; attempt < clickAttempts.length; attempt++) {
      const { yOffset } = clickAttempts[attempt];

      let clickX = candidate.cardX;
      let clickY = candidate.cardY;
      let clicked = false;
      try {
        if (typeof runner.clickRecommendCard === 'function') {
          const clickResult = await runner.clickRecommendCard({
            runId,
            cardIndex: candidate.index,
            yOffset
          });
          if (clickResult?.x && clickResult?.y) {
            clickX = clickResult.x;
            clickY = clickResult.y;
          }
          lastCoveredBy = clickResult?.coveredBy || lastCoveredBy;
          clicked = true;
        }
      } catch (error) {
        // Fall back to the legacy two-step scroll + coordinate click below.
      }

      if (!clicked) {
        try {
          const scrollResult = await runner.scrollCardIntoView({
            runId,
            cardIndex: candidate.index
          });
          if (scrollResult?.cardX && scrollResult?.cardY) {
            clickX = scrollResult.cardX;
            clickY = scrollResult.cardY;
          }
        } catch (error) {
          // Fall back to original coordinates
        }

        try {
          await runner.clickAtCoords({ runId, x: clickX, y: clickY + yOffset });
        } catch (error) {
          // Non-fatal: popup may still have opened
        }
      }
      lastClickX = clickX;
      lastClickY = clickY;

      // 等 detailOpen=true。timeout 4s 容忍 Linux/Xvfb 慢加载（BOSS 简历 iframe 偶尔
      // 2-3s 才填好首批 fillText，超时会被误判为没开）。pre-flight 已经验证过上轮
      // popup 关闭，这里看到 detailOpen=true 必然是新 popup，不再做硬性身份校验；
      // 身份不匹配只在打开后做一次软提醒，不阻断主流程。
      popupReady = await this.#waitForPopupOpen({
        runId,
        runner,
        timeoutMs: 4000,
        pollIntervalMs: 200
      });
      if (popupReady) break;

      // 第一次没等到 popup 多半是 BOSS 列表卡尚未完成 hydrate / 点击落点轻微偏移，
      // 后面的 yOffset shift 重试基本能命中。和 boss_recommend_no_cards 一样属于自愈 transient，
      // attempt 1 静默重试；attempt 2+ 仍失败才暴露为 warning。
      if (attempt > 0 && attempt < clickAttempts.length - 1) {
        await this.#recordEvent(runId, {
          eventId: `source-loop-popup-retry:${runId}:${bossEncryptGeekId}:${attempt + 1}`,
          eventType: 'source_loop_warning',
          stage: 'source_loop',
          message: `popup did not open on attempt ${attempt + 1}, retrying with shifted click point: ${candidateName}`,
          payload: { bossEncryptGeekId, candidateName, attempt: attempt + 1 }
        });
      }
    }

    if (!popupReady) {
      // 一次探针同时供 auth 判定与 popup_not_opened 的 topHref 诊断,不加 CLI 调用。
      const popupProbe = await this.#inspectTopPageState({ runId, runner });
      const popupAuthInfo = this.#authInfoFromProbe(popupProbe, 'detail_popup_not_opened');
      if (popupAuthInfo) {
        await this.#recordEvent(runId, {
          eventId: `source-loop-detail-auth-blocked:${runId}:${bossEncryptGeekId}:popup`,
          eventType: 'source_loop_auth_blocked',
          stage: 'source_loop',
          message: `detail popup blocked by BOSS auth/risk state: ${candidateName}`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            cardIndex: typeof candidate?.index === 'number' ? candidate.index : null,
            ...popupAuthInfo
          }
        });
        return { ok: false, authBlocked: true, ...popupAuthInfo };
      }

      // detail 没开有两种性质完全不同的成因:
      //  1) BOSS 弹出"主动查看/下载权益已达上限"付费墙(.business-block-wrap 容器),
      //     详情被拦在墙后打不开 —— 这是权益耗尽,继续点别的卡片只会一直撞墙,必须停排;
      //  2) 纯加载慢/点击落点偏移 —— 这是 transient,后续卡片大概率能正常打开,应自愈重试。
      // 旧逻辑只认 (2),把 (1) 也当 popup_not_opened transient,导致候选人被卡片初筛掉后
      // 永远走不到停排,循环空转到 consecutiveSkipsLimit 早停并被误标 candidate_pool_exhausted。
      // 所以这里在记 popup_not_opened 之前先探一次权益墙:主判据是 .business-block-wrap class
      // (已内置于 buildRecommendQuotaStateExpression),不会因"详情没开"就误判成权益耗尽。
      // 只有探测 ok 且 blocked===true 才升级为停排;ok 但 blocked===false 仍走原 transient 自愈。
      const quotaState = await this.#inspectQuotaBlock({ runId, runner });
      if (quotaState?.ok && quotaState.blocked) {
        const reason = isQuotaExhaustedReason(quotaState.reason)
          ? quotaState.reason
          : 'boss_chat_quota_exhausted';
        await this.#recordEvent(runId, {
          eventId: `source-loop-detail-quota-blocked:${runId}:${bossEncryptGeekId}`,
          eventType: 'source_loop_blocked',
          stage: 'source_loop',
          message: `detail blocked by quota wall: ${candidateName} - ${quotaState.dialogText || reason}`,
          payload: {
            bossEncryptGeekId,
            candidateName,
            cardIndex: typeof candidate?.index === 'number' ? candidate.index : null,
            reason,
            source: quotaState.source || null,
            dialogText: quotaState.dialogText || ''
          }
        });
        return {
          ok: false,
          quotaExhausted: true,
          reason,
          // 真实弹层文本优先,缺失时按 reason 给贴切兜底文案(view/resume 不沿用沟通文案)。
          quotaMessage: quotaState.dialogText || quotaMessageForReason(reason)
        };
      }

      // A reload dialog can race with the candidate-boundary guard and appear
      // between its probe and the actual card click. Before treating both click
      // attempts as an ordinary miss, close any newly appeared safe overlay and
      // retry this same candidate once. Never recurse twice.
      if (!overlayRecoveryAttempted) {
        const overlayRecovery = await this.#dismissBlockingOverlays({
          runId,
          runner,
          phase: 'after_candidate_click_blocked'
        });
        if (!overlayRecovery.ok) {
          return {
            ok: false,
            automationUncertain: true,
            reason: overlayRecovery.reason,
            uncertainPhase: 'overlay_guard_after_candidate_click_blocked',
            diagnostic: overlayRecovery.diagnostic || null
          };
        }
        if (overlayRecovery.dismissedCount > 0) {
          return this.#openCandidateDetail({
            runId,
            bossEncryptGeekId,
            candidateName,
            candidate,
            runner,
            bossAccountId,
            overlayRecoveryAttempted: true
          });
        }
      }

      const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
      await this.#recordEvent(runId, {
        eventId: `source-loop-popup-not-open:${runId}:${bossEncryptGeekId}`,
        eventType: 'source_loop_error',
        stage: 'source_loop',
        message: `popup did not open for target candidate: ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          cardIndex: typeof candidate?.index === 'number' ? candidate.index : null,
          attempts: clickAttempts.length,
          reason: 'popup_not_opened',
          topHref: popupProbe?.diagnostic?.href || null,
          ...(lastClickX !== null ? { lastClickX, lastClickY } : {}),
          ...(lastCoveredBy ? { coveredBy: lastCoveredBy } : {}),
          ...(screenshotPath ? { screenshotPath } : {})
        }
      });
      // popupNotOpened 供 #processCandidate 上报外层连败熔断;ok:false 语义不变。
      return { ok: false, popupNotOpened: true };
    }

    // 软身份校验：非阻断；只在 inspectRecommendDetail 能给出明确身份信号时核对。
    // canvas 渲染下身份多半为空，会被 #warnIfDetailMismatch 当不可判定静默放过。
    this.#warnIfDetailMismatch({ runId, runner, bossEncryptGeekId, candidateName }).catch(() => {});

    // 早先这里有 800-2500ms 的"模拟人读简历"空等。但 scrollAndReadResumeDetail 内
    // 自带的分段滚动 + canvas 稳定等待已经构成可见的人类阅读节奏，再叠一段纯 sleep
    // 是双重买单。candidateDelay 仍保留候选人之间的间隔抖动，反风控覆盖足够。
    return { ok: true };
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
      stopReason: reason,
      authMessage: probe.authMessage || probe.resultText || probe.message || authMessageForReason(reason),
      diagnostic,
      authPhase: phase
    };
  }

  // 顶层页面探针原始结果(含 diagnostic.href)。探测失败回 null,调用方 fail-open。
  async #inspectTopPageState({ runId, runner }) {
    if (typeof runner?.inspectTopPageAuthState !== 'function') return null;
    try {
      return await runner.inspectTopPageAuthState({ runId });
    } catch (_) {
      return null;
    }
  }

  async #inspectAuthBlockInfo({ runId, runner, phase = 'unknown' }) {
    const state = await this.#inspectTopPageState({ runId, runner });
    return state ? this.#authInfoFromProbe(state, phase) : null;
  }

  // 顶层页面归属判定:仅当探针明确给出 href 且不在推荐页时才判 lost。
  // href 缺失(探针失败/老 runner/测试 stub)一律 unknown,fail-open 不触发恢复,
  // 避免探测抖动被误判成人工抢占。推荐页判定用 isRecommendPageUrl 唯一权威定义
  // (认全 /web/chat/recommend 与 /web/boss/recommend 两个合法路由,与 followup 共享)。
  #classifyPageOwnership(probe) {
    const href = String(probe?.diagnostic?.href || probe?.href || '');
    if (!href) return 'unknown';
    return isRecommendPageUrl(href) ? 'ok' : 'lost';
  }

  #authInfoFromError(error, phase = 'unknown') {
    const message = String(error?.message || error || '');
    if (!message) return null;
    const explicitReason = isAuthBlockedReason(error?.reason)
      ? error.reason
      : (isAuthBlockedReason(message) ? message : null);
    const reason = explicitReason || (/boss_login_required|boss_api_auth_expired/i.test(message)
      ? 'boss_login_required'
      : /boss_risk_verify_blocked|boss_auth_blocked|security_check|verify\.html/i.test(message)
        ? 'boss_risk_verify_blocked'
        : null);
    if (!reason) return null;
    return {
      reason,
      stopReason: reason,
      authMessage: authMessageForReason(reason),
      diagnostic: { error: message },
      authPhase: phase
    };
  }

  async #stopIfAuthBlocked({ runId, effectiveTargetCount, stats, runner, jobContext, bossAccountId = null, phase }) {
    const authInfo = await this.#inspectAuthBlockInfo({ runId, runner, phase });
    if (!authInfo) return null;
    await this.#recordEvent(runId, {
      eventId: `source-loop-auth-precheck:${runId}:${phase}`,
      eventType: 'source_loop_auth_precheck_blocked',
      stage: 'source_loop',
      message: `source auth precheck blocked at ${phase}: ${authInfo.authMessage}`,
      payload: authInfo
    });
    return this.#handleAuthBlocked({
      runId,
      effectiveTargetCount,
      stats,
      authInfo,
      runner,
      jobContext,
      bossAccountId
    });
  }

  // 只读探测推荐页是否被付费/权益拦截层挡住。runner 跨进程 CLI 调用偶发抛错(子进程
  // 退出码非 0 等),探测失败不应误升级为停排 —— 这里吞掉异常并回 ok:false,让调用方
  // 退回 popup_not_opened 的 transient 自愈路径,宁可漏判一次也不误停。
  async #inspectQuotaBlock({ runId, runner }) {
    if (typeof runner?.inspectRecommendQuotaState !== 'function') {
      return { ok: false, blocked: false };
    }
    try {
      return await runner.inspectRecommendQuotaState({ runId });
    } catch (error) {
      return { ok: false, blocked: false };
    }
  }

  // 确保进入新候选人前，上轮 popup 已经关闭。closeRecommendPopup 自身已带 ESC 重试，
  // 这里只在它最终告诉我们"没关上"时记录诊断 + 返回 false 让 caller 跳过本轮。
  async #ensurePopupClosed({ runId, runner, bossEncryptGeekId, candidateName, bossAccountId = null }) {
    let state;
    try {
      state = await runner.inspectRecommendState({ runId });
    } catch (_) {
      // 状态读不到时按"可能开着"处理，保险起见走一次关闭，不抛错。
      state = { ok: true, detailOpen: true };
    }
    if (!state?.ok || !state.detailOpen) return true;

    const result = await this.#closeRecommendPopup({ runId, runner, bossAccountId });
    if (result?.closed) return true;

    const reason = normalizeAutomationUncertainReason(result?.reason || 'boss_recommend_popup_close_unverified');
    const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
    await this.#recordEvent(runId, {
      eventId: `source-loop-popup-close-failed:${runId}:${bossEncryptGeekId}`,
      eventType: 'source_loop_error',
      stage: 'source_loop',
      message: `popup close verification failed before opening ${candidateName}`,
      payload: {
        bossEncryptGeekId,
        candidateName,
        attempts: result?.attempts || 0,
        reason,
        ...(result?.closeButtonFound !== undefined ? { closeButtonFound: result.closeButtonFound } : {}),
        ...(result?.diagnostics ? { tactics: result.diagnostics } : {}),
        ...(screenshotPath ? { screenshotPath } : {})
      }
    });
    if (isAutomationUncertainReason(reason)) {
      return {
        automationUncertain: true,
        reason,
        uncertainPhase: 'popup_close_preflight',
        diagnostic: {
          bossEncryptGeekId,
          candidateName,
          attempts: result?.attempts || 0,
          rawReason: result?.reason || null,
          ...(result?.closeButtonFound !== undefined ? { closeButtonFound: result.closeButtonFound } : {}),
          ...(result?.diagnostics ? { tactics: result.diagnostics } : {}),
          ...(screenshotPath ? { screenshotPath } : {})
        }
      };
    }
    return false;
  }

  async #waitForPopupOpen({ runId, runner, timeoutMs = 4000, pollIntervalMs = 200 }) {
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      try {
        const state = await runner.inspectRecommendState({ runId });
        if (state?.ok && state.detailOpen) return true;
      } catch (_) {
        // transient — keep polling
      }
      await this.sleep(buildJitteredPollDelay({ baseMs: pollIntervalMs }));
    }
    return false;
  }

  // 软身份校验：BOSS 推荐详情面板的简历正文是 canvas 渲染，c-resume iframe body 没文字、
  // detailFrame.src 也不带 geekId —— 所以打开任何候选时 detail.name / identityHints 都基本是空。
  // 这是 BOSS 的反爬副产品，不是 hydrate 延迟，等多久也补不出身份信号。
  // 因此这里只做一件事：**有身份信号就核对**，没身份信号 → 静默放过（不可判定）。
  // 历史上的"残留上一个候选"误报源于 inspectRecommendDetail 用"列表里有'继续沟通'按钮的卡"
  // 反推 detail 身份，那是错误的——已经在 buildRecommendDetailExpression 里拆掉了。
  async #warnIfDetailMismatch({ runId, runner, bossEncryptGeekId, candidateName }) {
    let detail;
    try {
      detail = await runner.inspectRecommendDetail({ runId });
    } catch (_) {
      return;
    }
    if (!detail?.ok) return;

    const hints = Array.isArray(detail.identityHints) ? detail.identityHints : [];
    const hasIdentitySignal = hints.length > 0
      || Boolean(detail.bossEncryptGeekId)
      || Boolean(detail.name && String(detail.name).trim());
    if (!hasIdentitySignal) return;

    if (bossEncryptGeekId) {
      if (hints.includes(bossEncryptGeekId)) return;
      if (detail.bossEncryptGeekId && detail.bossEncryptGeekId === bossEncryptGeekId) return;
    }
    if (candidateName && detail.name && String(detail.name).includes(String(candidateName))) return;

    await this.#recordEvent(runId, {
      eventId: `source-loop-detail-identity-mismatch:${runId}:${bossEncryptGeekId}`,
      eventType: 'source_loop_warning',
      stage: 'source_loop',
      message: `detail identity differs from target ${candidateName}`,
      payload: {
        targetGeekId: bossEncryptGeekId,
        targetName: candidateName,
        detailGeekId: detail.bossEncryptGeekId || null,
        detailName: detail.name || null
      }
    }).catch(() => {});
  }

  #isHumanizedGreetActionEnabled() {
    // 独立显式开关,不再耦合 candidateDelay 阈值:运营调小延迟提速时不会再静默关闭
    // greet 前后的拟人停顿(那会让"点完即关"贴着成功瞬间,形成机械节奏)。
    return this.humanizeJitterEnabled;
  }

  #boundedRandomMs(minMs, maxMs) {
    const lo = Math.ceil(Number(minMs) || 0);
    const hi = Math.floor(Number(maxMs) || lo);
    if (hi <= lo) return lo;
    let raw;
    try {
      raw = Number(this.random());
    } catch (_) {
      raw = Math.random();
    }
    const ratio = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : Math.random();
    return lo + Math.floor(ratio * (hi - lo + 1));
  }

  async #sleepHumanizedGreetAction(minMs, maxMs) {
    if (!this.#isHumanizedGreetActionEnabled()) return;
    const ms = this.#boundedRandomMs(minMs, maxMs);
    if (ms > 0) await this.sleep(ms);
  }

  #isRecommendDetailClosedError(error) {
    const message = String(error?.message || error || '');
    return /boss_recommend_detail_not_open|boss_recommend_detail_closed|boss_recommend_greet_button_not_found/i.test(message);
  }

  async #greetInOpenPopup({ runId, jobKey, bossEncryptGeekId, candidateName, runner, bossAccountId = null, candidate = null }) {
    const preGreetAuthInfo = await this.#inspectAuthBlockInfo({
      runId,
      runner,
      phase: 'before_greet_click'
    });
    if (preGreetAuthInfo) {
      try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
      return {
        greeted: false,
        alreadyChatting: false,
        quotaExhausted: false,
        riskBlocked: true,
        reason: preGreetAuthInfo.reason || 'boss_risk_verify_blocked',
        resultText: preGreetAuthInfo.authMessage || ''
      };
    }

    // Click greet button inside the already-open popup
    // 证据分级:button_flip/toast/state_recheck_button 为强证据(high);detail_closed/
    // state_recheck_detail_closed(只看到弹窗消失)为弱证据(low)。低置信照样记账
    // (控量保守、防重复打扰),但首页"真实打招呼"只统计 high,与 BOSS 沟通权益对齐。
    let greetEvidence = 'button_flip';
    let greetConfidence = 'high';
    let greetPreClickText = '';
    let greetResultText = '';
    try {
      let greetResult;
      try {
        greetResult = await runner.clickRecommendGreet({ runId });
      } catch (error) {
        if (!candidate || !this.#isRecommendDetailClosedError(error)) throw error;

        const reopenResult = await this.#openCandidateDetail({
          runId,
          bossEncryptGeekId,
          candidateName,
          candidate,
          runner,
          bossAccountId
        });
        if (reopenResult?.authBlocked) {
          return {
            greeted: false,
            alreadyChatting: false,
            quotaExhausted: false,
            riskBlocked: true,
            reason: reopenResult.reason || 'boss_risk_verify_blocked',
            resultText: reopenResult.authMessage || reopenResult.reason || ''
          };
        }
        if (reopenResult?.quotaExhausted) {
          return {
            greeted: false,
            alreadyChatting: false,
            quotaExhausted: true,
            reason: reopenResult.reason || 'boss_chat_quota_exhausted',
            resultText: reopenResult.quotaMessage || reopenResult.reason || ''
          };
        }
        if (reopenResult?.automationUncertain || isAutomationUncertainReason(reopenResult?.reason)) {
          return {
            greeted: false,
            alreadyChatting: false,
            quotaExhausted: false,
            automationUncertain: true,
            reason: normalizeAutomationUncertainReason(reopenResult.reason) || 'source_automation_uncertain',
            resultText: '',
            diagnostic: reopenResult.diagnostic || null,
            uncertainPhase: reopenResult.uncertainPhase || 'reopen_detail_before_greet'
          };
        }
        if (!reopenResult?.ok) throw error;

        await this.#recordEvent(runId, {
          eventId: `source-loop-greet-detail-reopened:${runId}:${bossEncryptGeekId}`,
          eventType: 'source_loop_warning',
          stage: 'source_loop',
          message: `detail closed before greet, reopened: ${candidateName}`,
          payload: { bossEncryptGeekId, candidateName, initialReason: error.message || 'boss_recommend_detail_not_open' }
        });
        greetResult = await runner.clickRecommendGreet({ runId });
      }
      greetPreClickText = greetResult?.preClickText || '';
      greetResultText = greetResult?.resultText || '';
      if (greetResult?.riskBlocked) {
        // 撞到顶层风控验证浮层(登录/安全验证/滑块):关弹窗并把信号上抛,由
        // #processCandidate 停掉整个 run,绝不继续连点下一个候选人——这正是根因①
        // 「撞墙不停手→软验证被喂成账号级硬封」的修复点。
        try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
        return {
          greeted: false,
          alreadyChatting: false,
          quotaExhausted: false,
          riskBlocked: true,
          reason: greetResult.reason || 'boss_risk_verify_blocked',
          resultText: greetResult.resultText || ''
        };
      }
      if (greetResult?.quotaExhausted || greetResult?.reason === 'boss_chat_quota_exhausted') {
        return {
          greeted: false,
          alreadyChatting: false,
          quotaExhausted: true,
          reason: 'boss_chat_quota_exhausted',
          resultText: greetResult.resultText || ''
        };
      }
      if (greetResult.alreadyChatting) {
        try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
        return { greeted: false, alreadyChatting: true };
      }
      if (!greetResult.greeted) {
        // Second-chance confirmation: Boss may not flip the button text within the
        // click-time polling window. Re-inspect the recommend state to see whether the
        // detail action has moved to a post-greet state (继续沟通/已沟通/已打招呼) or the
        // detail has closed. Treat those as success to avoid false GREET_FAILED reports.
        const confirmed = await this.#confirmGreetViaState({ runId, runner });
        if (confirmed.confirmed) {
          greetEvidence = confirmed.evidence;
          greetConfidence = confirmed.evidence === 'state_recheck_detail_closed' ? 'low' : 'high';
          greetResultText = confirmed.resultText || greetResultText;
          await this.#recordEvent(runId, {
            eventId: `source-loop-greet-confirmed:${runId}:${bossEncryptGeekId}`,
            eventType: 'greet_confirmed_by_state',
            stage: 'source_loop',
            message: `greet confirmed via state re-check: ${candidateName}`,
            payload: {
              bossEncryptGeekId,
              candidateName,
              initialReason: greetResult.reason || 'boss_recommend_greet_result_pending',
              evidence: confirmed.evidence,
              confidence: greetConfidence
            }
          });
          // Fall through to the post-greet bookkeeping below (close popup + record action).
        } else {
          const reason = normalizeAutomationUncertainReason(greetResult.reason || 'boss_recommend_greet_result_pending');
          const pendingAuthInfo = await this.#inspectAuthBlockInfo({
            runId,
            runner,
            phase: 'greet_result_pending'
          });
          if (pendingAuthInfo) {
            return {
              greeted: false,
              alreadyChatting: false,
              quotaExhausted: false,
              riskBlocked: true,
              reason: pendingAuthInfo.reason || 'boss_risk_verify_blocked',
              resultText: pendingAuthInfo.authMessage || '',
              diagnostic: pendingAuthInfo.diagnostic || null
            };
          }
          try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
          return {
            greeted: false,
            alreadyChatting: false,
            quotaExhausted: false,
            automationUncertain: true,
            reason,
            resultText: greetResult.resultText || '',
            diagnostic: {
              initialReason: greetResult.reason || 'boss_recommend_greet_result_pending',
              preClickText: greetResult.preClickText || '',
              resultText: greetResult.resultText || ''
            },
            uncertainPhase: 'greet_result_pending'
          };
        }
      } else {
        greetEvidence = greetResult.evidence || 'button_flip';
        greetConfidence = greetEvidence === 'detail_closed' ? 'low' : 'high';
      }
    } catch (error) {
      const authInfo = this.#authInfoFromError(error, 'greet_click_error');
      if (authInfo) {
        return {
          greeted: false,
          alreadyChatting: false,
          quotaExhausted: false,
          riskBlocked: true,
          reason: authInfo.reason || 'boss_risk_verify_blocked',
          resultText: authInfo.authMessage || '',
          diagnostic: authInfo.diagnostic || null
        };
      }
      try { await this.#closeRecommendPopup({ runId, runner, bossAccountId }); } catch (_) {}
      await this.#recordEvent(runId, {
        eventId: `source-loop-greet-error:${runId}:${bossEncryptGeekId}`,
        eventType: 'source_loop_error',
        stage: 'source_loop',
        message: `popup greet failed: ${error.message}`,
        payload: { error: error.message, bossEncryptGeekId }
      });
      return { greeted: false, alreadyChatting: false };
    }

    // Close popup after greeting
    let postGreetCloseUncertain = null;
    try {
      await this.#sleepHumanizedGreetAction(200, 700);
      // 关闭成功时 #closeRecommendPopup 内部已清零该账号连续软停计数。
      const closeResult = await this.#closeRecommendPopup({ runId, runner, bossAccountId });
      if (closeResult && closeResult.closed === false) {
        const reason = normalizeAutomationUncertainReason(closeResult.reason || 'boss_recommend_popup_close_unverified');
        if (isAutomationUncertainReason(reason)) {
          postGreetCloseUncertain = {
            reason,
            uncertainPhase: 'popup_close_after_greet',
            diagnostic: {
              rawReason: closeResult.reason || null,
              attempts: closeResult.attempts || 0,
              // 逐招明细:区分"没找到关闭键"(closeButtonFound=false)和"点了没关掉"。
              closeButtonFound: closeResult.closeButtonFound ?? null,
              tactics: closeResult.diagnostics || null
            }
          };
        }
      }
    } catch (error) {
      postGreetCloseUncertain = {
        reason: 'boss_recommend_popup_close_error',
        uncertainPhase: 'popup_close_after_greet',
        diagnostic: { error: error?.message || 'closeRecommendPopup failed' }
      };
    }

    // Record greet action
    const dedupeKey = `greet:${jobKey}:${bossEncryptGeekId}`;
    try {
      await this.agentService.recordAction({
        runId,
        eventId: `source-loop-greet:${runId}:${bossEncryptGeekId}`,
        occurredAt: new Date().toISOString(),
        actionType: 'greet_sent',
        dedupeKey,
        jobKey,
        bossEncryptGeekId,
        payload: {
          candidateName,
          source: 'full_resume_detail',
          evidence: greetEvidence,
          confidence: greetConfidence,
          preClickText: greetPreClickText,
          resultText: greetResultText
        }
      });
    } catch (error) {
      // Non-fatal
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-greeted:${runId}:${bossEncryptGeekId}`,
      eventType: 'greet_sent',
      stage: 'source_loop',
      message: `greeted: ${candidateName}`,
      payload: { jobKey, bossEncryptGeekId, candidateName, dedupeKey, evidence: greetEvidence, confidence: greetConfidence }
    });

    // 置信/证据随返回值透传:portal 推送的 greet_result 据此带上 confidence,
    // 否则 Portal 侧事件流水仍混入低置信虚招呼且无从区分,客户换个页面对账照样对不上。
    return {
      greeted: true,
      alreadyChatting: false,
      confidence: greetConfidence,
      evidence: greetEvidence,
      resultText: greetResultText,
      preClickText: greetPreClickText,
      ...(postGreetCloseUncertain
        ? {
            automationUncertain: true,
            reason: postGreetCloseUncertain.reason,
            uncertainPhase: postGreetCloseUncertain.uncertainPhase,
            diagnostic: postGreetCloseUncertain.diagnostic
          }
        : {})
    };
  }

  // 返回 {confirmed, evidence, resultText} 而非裸布尔:按钮翻成沟通后态是强证据
  // (state_recheck_button);只看到弹窗不在了是弱证据(state_recheck_detail_closed),
  // 调用方据此降级置信——弹窗被误点关闭/自行收起时招呼可能根本没发出去。
  async #confirmGreetViaState({ runId, runner, maxAttempts = 4, intervalMs = 1_000 } = {}) {
    const postGreetPattern = /(继续沟通|已沟通|已打招呼|打招呼成功|已发送|沟通中)/;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await this.sleep(buildJitteredPollDelay({ baseMs: intervalMs }));
      let state;
      try {
        state = await runner.inspectRecommendState({ runId });
      } catch (_) {
        continue;
      }
      if (!state?.ok) continue;
      if (state.detailOpen === false) {
        return { confirmed: true, evidence: 'state_recheck_detail_closed', resultText: 'detail_closed' };
      }
      if (state.currentActionText && postGreetPattern.test(String(state.currentActionText))) {
        return { confirmed: true, evidence: 'state_recheck_button', resultText: String(state.currentActionText) };
      }
    }
    return { confirmed: false, evidence: null, resultText: '' };
  }

  async #handleQuotaExhausted({ runId, effectiveTargetCount, stats, quotaInfo, runner = null }) {
    const hrAccountId = typeof this.agentService._resolveHrAccountIdFromRun === 'function'
      ? await this.agentService._resolveHrAccountIdFromRun(runId)
      : null;
    const blockedUntil = nextLocalDayStartIso();
    // 停排原因透传:沟通/查看/下载三类权益墙都到这里停一天,旧逻辑硬编码成
    // boss_chat_quota_exhausted 会把 view/resume 误报成沟通耗尽。
    // 注意:唯一调用方(run 主循环)传入的 quotaInfo 是 candidateResult 信封,
    // 真实字段是 stopReason(detail/greet 两条信封都只设 stopReason,不设 reason),
    // 故优先读 reason、回落 stopReason,两者都缺时兜底为 chat,语义与历史一致。
    const quotaReason = quotaInfo?.reason ?? quotaInfo?.stopReason;
    const reason = isQuotaExhaustedReason(quotaReason)
      ? quotaReason
      : 'boss_chat_quota_exhausted';
    const summary = {
      targetCount: effectiveTargetCount,
      achievedCount: stats.greeted,
      ...stats,
      reason,
      quotaMessage: quotaInfo?.quotaMessage || quotaMessageForReason(reason),
      blockedUntil,
      hrAccountId,
      finalPageRefreshed: false
    };

    if (typeof this.agentService.pauseSourceSchedulesForDay === 'function') {
      await this.agentService.pauseSourceSchedulesForDay({
        hrAccountId,
        reason,
        blockedUntil,
        details: {
          runId,
          quotaMessage: summary.quotaMessage
        }
      });
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-blocked:${runId}`,
      eventType: 'source_loop_blocked',
      stage: 'source_loop',
      message: `source blocked: ${summary.quotaMessage}`,
      payload: summary
    });

    // 配额墙常在打招呼/详情弹窗内被检出,而寻源随即停排到次日 —— 不就地关掉
    // 弹层它会挂在用户屏幕上一整天。纯 best-effort,不导航不改 run 结果。
    if (runner) {
      if (typeof runner.closeRecommendPopup === 'function') {
        try { await runner.closeRecommendPopup({ runId }); } catch (_) { /* best-effort */ }
      }
      if (typeof runner.dismissBlockingOverlays === 'function') {
        try {
          await this.#dismissBlockingOverlays({ runId, runner, phase: 'after_quota_blocked' });
        } catch (_) { /* best-effort */ }
      }
    }

    const stopFn = this.agentService.stopRun || this.agentService.failRun;
    await stopFn.call(this.agentService, {
      runId,
      message: reason,
      payload: summary
    });

    return { ok: false, stats: summary, reason };
  }

  #popupCloseStreakKey(bossAccountId) {
    return Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
  }

  #resetPopupCloseStreak(bossAccountId) {
    this.popupCloseSoftStopStreak.set(this.#popupCloseStreakKey(bossAccountId), 0);
  }

  // 统一收口 closeRecommendPopup:任何一次「确实关掉了弹层」(closed:true) 都清零该账号的
  // 连续关闭失败计数,保证 popupCloseSoftStopStreak 真正表示"连续失败"——避免关一次失败、
  // 后续经 preflight/skip/已沟通等路径成功关掉、再失败时被当成连续累加而误升级账号硬门。
  async #closeRecommendPopup({ runId, runner, bossAccountId = null }) {
    let result;
    try {
      result = await runner.closeRecommendPopup({ runId });
    } catch (error) {
      return { ok: false, closed: false, error: error?.message || String(error) };
    }
    if (result?.closed) this.#resetPopupCloseStreak(bossAccountId);
    return result;
  }

  #isPopupCloseUncertainty(reason) {
    return POPUP_CLOSE_UNCERTAIN_REASONS.has(normalizeAutomationUncertainReason(reason));
  }

  // 软停当前 run(不锁账号、不开账号硬门):记录事件 + stopRun,岗位交还调度器稍后重试。
  // 页面被人工占用/弹层持续打不开都走这里 —— 与 #handleAutomationUncertain 的区别是
  // 这类失败没有"BOSS 改版"疑虑,永不升级账号级停摆。
  async #softStopRunWithoutLock({ runId, effectiveTargetCount, stats, runner, reason, eventIdPrefix, eventType, message, extra = {} }) {
    stats.errors += 1;
    const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
    const summary = {
      targetCount: effectiveTargetCount,
      achievedCount: stats.greeted,
      ...stats,
      reason,
      softStopped: true,
      ...extra,
      ...(screenshotPath ? { screenshotPath } : {})
    };
    await this.#recordEvent(runId, {
      eventId: `${eventIdPrefix}:${runId}`,
      eventType,
      stage: 'source_loop',
      message,
      payload: summary
    });
    const stopFn = this.agentService.stopRun || this.agentService.failRun;
    await stopFn.call(this.agentService, {
      runId,
      message: reason,
      payload: summary
    });
    return { ok: false, stats: summary, reason };
  }

  // 页面被外部导航走后的原地恢复:导航回推荐页并重建 run 起始态(弹层清理 / iframe 就绪 /
  // 选岗 / tab / 筛选),与 Phase 1d-2c2 同构,但失败不直接 fail run —— 由调用方决定软停。
  async #recoverRecommendPage({ runId, runner, jobContext, effectiveRecommendTab = null }) {
    try {
      await runner.navigateTo({ runId, url: buildRecommendInitialUrl(jobContext.bossEncryptJobId) });
    } catch (error) {
      return { ok: false, reason: `recommend_renavigation_failed:${error?.message || error}` };
    }
    const overlayGuard = await this.#dismissBlockingOverlays({
      runId,
      runner,
      phase: 'after_page_ownership_recovery'
    });
    if (!overlayGuard.ok) {
      return { ok: false, automationUncertain: true, reason: overlayGuard.reason, diagnostic: overlayGuard.diagnostic || null };
    }
    const frameAlive = await this.#ensureRecommendFrameAlive({
      runId,
      runner,
      jobContext,
      totalTimeoutMs: 20_000,
      allowRenavigate: false,
      reason: 'page_ownership_recovery'
    });
    if (!frameAlive.ready) {
      return { ok: false, reason: 'recommend_frame_not_ready_after_recovery', diagnostic: frameAlive.diagnostic || null };
    }
    try {
      const selectResult = await runner.selectRecommendJob({
        runId,
        jobName: jobContext.jobName,
        jobId: jobContext.bossEncryptJobId || null
      });
      if (!selectResult.alreadySelected) await this.sleep(3_000);
    } catch (error) {
      // 选不回目标岗位就不能继续:列表可能属于别的岗位,打错人比停下贵得多。
      return { ok: false, reason: `recommend_job_select_failed_after_recovery:${cleanRecommendErrorMessage(error)}` };
    }
    if (effectiveRecommendTab === 'latest') {
      try {
        const latestResult = await runner.switchRecommendToLatest({ runId });
        if (!latestResult.alreadyActive) await this.sleep(2_000);
      } catch (_) {
        // 与 Phase 2c 一致:tab 切换失败沿用当前 tab,非致命。
      }
    }
    if (jobContext.recommendFilters) {
      try {
        await runner.applyRecommendFilters({ runId, filters: jobContext.recommendFilters });
      } catch (error) {
        const filterError = error?.message || String(error);
        // 与 Phase 2c2 同语义:清理态不可判定必须停(继续跑会用错筛选池),其余按未筛选继续。
        if (filterError.startsWith('recommend_filter_cleanup_unverified:')) {
          return { ok: false, reason: 'recommend_filter_cleanup_unverified' };
        }
      }
    }
    // canvas fillText hook 与 MutationObserver 都绑在旧 document 上,整页重导航后必然
    // 失效;不重装的话恢复后的简历读取全部退化到 DOM fallback(canvas 简历几乎为空),
    // LLM 只剩卡片文本可判,有误打招呼风险。与初始 Phase 同款 try/catch,失败非致命。
    try {
      await runner.setupResumeCanvasCapture({ runId });
    } catch (_) {
      // Non-fatal: will fall back to DOM text in scrollAndReadResumeDetail
    }
    return { ok: true };
  }

  // 处理"顶层页面不在推荐页"。返回 null = 已原地恢复,调用方 continue 重新读列表
  // (卡片索引/坐标全部重算);返回结果信封 = run 需要终止,调用方直接 return。
  async #handlePageOwnershipLost({
    runId,
    runner,
    jobContext,
    effectiveRecommendTab,
    effectiveTargetCount,
    stats,
    bossAccountId,
    href,
    hijackCounter,
    phase
  }) {
    hijackCounter.count += 1;
    await this.#recordEvent(runId, {
      eventId: `source-loop-page-hijacked:${runId}:${hijackCounter.count}`,
      eventType: 'source_loop_page_hijacked',
      stage: 'source_loop',
      message: `top page navigated away from recommend (${href || 'unknown'}), hijack ${hijackCounter.count}/${PAGE_HIJACK_SOFT_STOP_THRESHOLD}`,
      payload: { href: href || null, hijackCount: hijackCounter.count, threshold: PAGE_HIJACK_SOFT_STOP_THRESHOLD, phase }
    });
    if (hijackCounter.count >= PAGE_HIJACK_SOFT_STOP_THRESHOLD) {
      return this.#softStopRunWithoutLock({
        runId,
        effectiveTargetCount,
        stats,
        runner,
        reason: 'source_page_hijacked',
        eventIdPrefix: 'source-loop-page-hijack-soft-stop',
        eventType: 'source_loop_page_hijack_soft_stopped',
        message: `browser page repeatedly navigated away externally (x${hijackCounter.count}), soft-stopping run without locking account`,
        extra: { hijackCount: hijackCounter.count, lastHref: href || null, uncertainPhase: phase }
      });
    }
    const recovery = await this.#recoverRecommendPage({ runId, runner, jobContext, effectiveRecommendTab });
    if (!recovery.ok) {
      if (recovery.automationUncertain) {
        return this.#handleAutomationUncertain({
          runId,
          effectiveTargetCount,
          stats,
          uncertainInfo: recovery,
          runner,
          jobContext,
          bossAccountId,
          phase: 'page_ownership_recovery'
        });
      }
      return this.#softStopRunWithoutLock({
        runId,
        effectiveTargetCount,
        stats,
        runner,
        reason: 'source_page_hijacked',
        eventIdPrefix: 'source-loop-page-hijack-soft-stop',
        eventType: 'source_loop_page_hijack_soft_stopped',
        message: `recommend page recovery failed after external navigation: ${recovery.reason}`,
        extra: { hijackCount: hijackCounter.count, lastHref: href || null, uncertainPhase: phase, recoveryFailureReason: recovery.reason }
      });
    }
    await this.#recordEvent(runId, {
      eventId: `source-loop-page-recovered:${runId}:${hijackCounter.count}`,
      eventType: 'source_loop_page_recovered',
      stage: 'source_loop',
      message: 'recommend page restored after external navigation',
      payload: { hijackCount: hijackCounter.count }
    });
    return null;
  }

  async #handleAutomationUncertain({ runId, effectiveTargetCount, stats, uncertainInfo, runner, jobContext, bossAccountId = null, phase = 'automation_uncertain' }) {
    const reason = normalizeAutomationUncertainReason(uncertainInfo?.suspiciousReason || uncertainInfo?.reason || uncertainInfo?.stopReason) || 'source_automation_uncertain';
    const authInfo = await this.#inspectAuthBlockInfo({ runId, runner, phase });
    if (authInfo) {
      // 伴随真实登录/风控信号 → 该封就封,走账号硬门(与关闭失败无关的真风险)。
      return this.#handleAuthBlocked({
        runId,
        effectiveTargetCount,
        stats,
        authInfo,
        runner,
        jobContext,
        bossAccountId
      });
    }

    // 纯 UI 关闭失败且无 auth 信号:不为一次找不到关闭键而封停整个账号。先软停当前 run
    // (下个 slot 全新导航即清掉残留弹层),仅当同账号连续失败达到阈值才升级到账号硬门。
    if (this.#isPopupCloseUncertainty(reason)) {
      const streakKey = this.#popupCloseStreakKey(bossAccountId);
      const streak = (this.popupCloseSoftStopStreak.get(streakKey) || 0) + 1;
      if (streak < this.popupCloseSoftStopEscalation) {
        this.popupCloseSoftStopStreak.set(streakKey, streak);
        stats.errors += 1;
        const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
        const summary = {
          targetCount: effectiveTargetCount,
          achievedCount: stats.greeted,
          ...stats,
          reason: 'source_popup_close_uncertain',
          suspiciousReason: reason,
          uncertainPhase: phase,
          softStopped: true,
          closeFailureStreak: streak,
          resultText: uncertainInfo?.resultText || '',
          diagnostic: uncertainInfo?.diagnostic || null,
          ...(screenshotPath ? { screenshotPath } : {})
        };
        await this.#recordEvent(runId, {
          eventId: `source-loop-popup-close-soft-stop:${runId}`,
          eventType: 'source_loop_popup_close_soft_stopped',
          stage: 'source_loop',
          message: `popup close failed (streak ${streak}/${this.popupCloseSoftStopEscalation}), soft-stopping run without locking account: ${reason}`,
          payload: summary
        });
        const stopFn = this.agentService.stopRun || this.agentService.failRun;
        await stopFn.call(this.agentService, {
          runId,
          message: 'source_popup_close_uncertain',
          payload: summary
        });
        return { ok: false, stats: summary, reason: 'source_popup_close_uncertain' };
      }
      // 连续失败达到阈值:疑似结构性异常(BOSS 改版/持续遮挡),清零并落到下方账号硬门。
      this.popupCloseSoftStopStreak.set(streakKey, 0);
    }

    stats.errors += 1;
    const screenshotPath = await this.#captureFailureScreenshot(runId, runner);
    const summary = {
      targetCount: effectiveTargetCount,
      achievedCount: stats.greeted,
      ...stats,
      reason: 'source_automation_uncertain',
      suspiciousReason: reason,
      uncertainPhase: phase,
      resultText: uncertainInfo?.resultText || '',
      diagnostic: uncertainInfo?.diagnostic || null,
      ...(screenshotPath ? { screenshotPath } : {})
    };

    await this.#recordEvent(runId, {
      eventId: `source-loop-suspicious-stop:${runId}`,
      eventType: 'source_loop_suspicious_stopped',
      stage: 'source_loop',
      message: `source stopped after uncertain BOSS automation state: ${reason}`,
      payload: summary
    });

    await this.#openAccountSafetyHardGate({
      bossAccountId,
      runId,
      signalClass: 'automation_uncertain',
      source: 'source_loop_suspicious',
      command: phase,
      diagnostics: summary,
      hrMessage: 'BOSS 页面控制结果不可判定，已停止该账号自动化以避免继续误点。',
      recoveryHint: '请检查 Chrome 中 BOSS 是否出现登录、安全验证或遮罩；确认正常后再恢复自动化。'
    });

    const stopFn = this.agentService.stopRun || this.agentService.failRun;
    await stopFn.call(this.agentService, {
      runId,
      message: 'source_automation_uncertain',
      payload: summary
    });

    return { ok: false, stats: summary, reason: 'source_automation_uncertain' };
  }

  async #handleAuthBlocked({ runId, effectiveTargetCount, stats, authInfo, runner, jobContext, bossAccountId = null }) {
    const authReason = authInfo?.reason ?? authInfo?.stopReason;
    const reason = isAuthBlockedReason(authReason) ? authReason : 'boss_risk_verify_blocked';
    const blockedUntil = authInfo?.blockedUntil || authInfo?.stats?.blockedUntil || nextLocalDayStartIso();
    const summary = {
      targetCount: effectiveTargetCount,
      achievedCount: stats.greeted,
      ...stats,
      reason,
      authMessage: authInfo?.authMessage || authInfo?.resultText || authMessageForReason(reason),
      blockedUntil,
      authPhase: authInfo?.authPhase || authInfo?.source || null,
      authDiagnostic: authInfo?.diagnostic || authInfo?.filterDetails || null
    };

    await this.#recordEvent(runId, {
      eventId: `source-loop-auth-blocked:${runId}`,
      eventType: 'source_loop_auth_blocked',
      stage: 'source_loop',
      message: `source auth blocked: ${summary.authMessage}`,
      payload: summary
    });

    // 登录失效 / 安全验证命中后不要再主动导航重置推荐页：
    // 此时浏览器现场本身就是给人工处理的证据，继续跳转只会制造额外行为。
    const gate = accountSafetyGateForBlockedReason(reason);
    await this.#openAccountSafetyHardGate({
      bossAccountId,
      runId,
      signalClass: gate.signalClass,
      source: 'source_loop',
      command: summary.authPhase || 'auth_blocked',
      diagnostics: summary,
      hrMessage: gate.hrMessage,
      recoveryHint: gate.recoveryHint
    });

    const stopFn = this.agentService.stopRun || this.agentService.failRun;
    await stopFn.call(this.agentService, {
      runId,
      message: reason,
      payload: summary
    });

    return { ok: false, stats: summary, reason };
  }

  async #openAccountSafetyHardGate({ bossAccountId = null, runId = null, signalClass, source, command = null, diagnostics = null, hrMessage = null, recoveryHint = null } = {}) {
    if (!this.accountSafetyService?.openHardGate) return;
    await this.accountSafetyService.openHardGate({
      bossAccountId: Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1,
      signalClass,
      source,
      runId,
      command,
      diagnostics,
      hrMessage,
      recoveryHint
    }).catch((error) => {
      console.warn(`[source-loop] account safety hard gate failed: ${error.message}`);
    });
  }

  async #failRun(runId, message, stats, { runner = null, extraPayload = null } = {}) {
    // 收口：所有 source-loop 终态失败都尝试拍一张现场截图，写入 payload。
    // runner 缺失（异常路径）或 captureScreenshot 抛错时回落 null，不阻塞失败上报。
    const screenshotPath = runner ? await this.#captureFailureScreenshot(runId, runner) : null;
    const basePayload = { ...stats, ...(extraPayload || {}) };
    if (screenshotPath) basePayload.screenshotPath = screenshotPath;

    // 同 followup：登录失效 / 风控验证命中即把账号置为停摆，并贴标签。
    let finalMessage = message;
    if (this.bossAuthStateService && basePayload.filterDetails) {
      try {
        const hrAccountId = await this.agentService._resolveHrAccountIdFromRun(runId);
        const decision = await this.bossAuthStateService.markIfDetected({
          hrAccountId,
          runId,
          filterDetails: basePayload.filterDetails,
          screenshotPath: basePayload.screenshotPath || null
        });
        if (decision) {
          basePayload.pausedReason = decision.state;
          finalMessage = `paused_after_${decision.state}:${message}`;
        }
      } catch (_) {
        // Non-fatal
      }
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-fail:${runId}`,
      eventType: 'source_loop_failed',
      stage: 'source_loop',
      message: finalMessage,
      payload: basePayload
    });

    await this.agentService.failRun({
      runId,
      message: finalMessage,
      payload: {
        targetCount: this.targetCount,
        achievedCount: stats.greeted,
        ...basePayload
      }
    });
  }

  async #captureFailureScreenshot(runId, runner) {
    if (!runner || typeof runner.captureScreenshot !== 'function') {
      return null;
    }
    try {
      const diagDir = this.diagnosticRoot;
      const outPath = path.join(diagDir, `source-fail-${runId}-${Date.now()}.jpg`);
      const result = await runner.captureScreenshot({ runId, outputPath: outPath });
      return result?.path || outPath;
    } catch (_) {
      return null;
    }
  }

  // Returns { ready: true } when the recommend iframe becomes (or already is)
  // reachable, otherwise { ready: false, diagnostic } with the latest top-page
  // probe captured from inspectRecommendState (onLogin / onSafe / href / title).
  // Used by both the initial Phase-2 wait and mid-run recovery so that transient
  // `boss_recommend_frame_unavailable` (BOSS SPA re-render, brief contentDocument
  // null during list lazy-load) do not kill the whole run.
  async #ensureRecommendFrameAlive({
    runId,
    runner,
    jobContext,
    totalTimeoutMs = 20_000,
    allowRenavigate = true,
    reason = 'recover'
  } = {}) {
    let lastDiagnostic = null;
    const pollOnce = async (deadline) => {
      while (Date.now() < deadline) {
        try {
          const state = await runner.inspectRecommendState({ runId });
          if (state?.ok) return true;
          if (state?.diagnostic && typeof state.diagnostic === 'object') {
            lastDiagnostic = state.diagnostic;
          }
        } catch (_) {
          // transient — keep polling
        }
        await new Promise((r) => setTimeout(r, 1_500));
      }
      return false;
    };

    const firstWindow = Math.min(totalTimeoutMs, 10_000);
    if (await pollOnce(Date.now() + firstWindow)) {
      return { ready: true };
    }

    if (!allowRenavigate) {
      return { ready: false, diagnostic: lastDiagnostic };
    }

    await this.#recordEvent(runId, {
      eventId: `source-loop-frame-recover:${runId}:${Date.now()}`,
      eventType: 'source_loop_warning',
      stage: 'source_loop',
      message: `recommend frame unavailable, forcing renavigate (${reason})`,
      payload: { reason, diagnostic: lastDiagnostic }
    });

    try {
      const recommendUrl = buildRecommendInitialUrl(jobContext?.bossEncryptJobId || null);
      await runner.navigateTo({ runId, url: recommendUrl, force: true });
    } catch (_) {
      // fall through to second poll; even a failed renavigate sometimes
      // settles BOSS back into a valid state after another beat
    }

    const secondWindow = Math.max(totalTimeoutMs - firstWindow, 10_000);
    const ready = await pollOnce(Date.now() + secondWindow);
    if (ready) {
      // 强制重导航销毁了旧 document 上的 canvas fillText hook,就地重装;setup 自身
      // 幂等(按 iframe 打 __fillTextInjected 标记 + 重挂 observer),初始阶段重复调用无害。
      try {
        await runner.setupResumeCanvasCapture({ runId });
      } catch (_) {
        // Non-fatal: will fall back to DOM text in scrollAndReadResumeDetail
      }
      return { ready: true, renavigated: true };
    }
    return { ready: false, diagnostic: lastDiagnostic };
  }

  #incrementSkipSummary(stats, key) {
    if (!stats) return;
    if (!stats.skipSummary || typeof stats.skipSummary !== 'object') stats.skipSummary = {};
    stats.skipSummary[key] = Number(stats.skipSummary[key] || 0) + 1;
  }

  async #dismissBlockingOverlays({ runId, runner, phase }) {
    if (typeof runner?.dismissBlockingOverlays !== 'function') {
      return { ok: true, dismissedCount: 0, dismissed: [], phase };
    }

    const sequence = ++this.overlayDismissEventSequence;
    try {
      const result = await runner.dismissBlockingOverlays({ runId });
      const unknownOverlay = result?.unknownOverlay || null;
      if (unknownOverlay) {
        const reason = BLOCKING_OVERLAY_UNKNOWN_REASON;
        await this.#recordEvent(runId, {
          eventId: `source-loop-overlay-unrecognized:${runId}:${phase}:${sequence}`,
          eventType: 'boss_overlay_unrecognized',
          stage: 'source_loop',
          message: `unrecognized blocking BOSS overlay detected at ${phase}; stopping before browser actions`,
          payload: { phase, reason, unknownOverlay }
        });
        return {
          ok: false,
          automationUncertain: true,
          reason,
          suspiciousReason: reason,
          uncertainPhase: `overlay_guard_${phase}`,
          diagnostic: { phase, unknownOverlay }
        };
      }

      if (result?.ok === false) {
        const reason = normalizeAutomationUncertainReason(result.reason)
          || 'boss_blocking_overlay_close_error';
        const overlayDiagnostic = result.overlayDiagnostic || null;
        await this.#recordEvent(runId, {
          eventId: `source-loop-overlay-dismiss-failed:${runId}:${phase}:${sequence}`,
          eventType: 'source_loop_error',
          stage: 'source_loop',
          message: `blocking overlay dismiss failed at ${phase}: ${result.reason || reason}`,
          payload: {
            phase,
            reason,
            error: result.reason || reason,
            ...(overlayDiagnostic ? { overlayDiagnostic } : {})
          }
        });
        return {
          ok: false,
          automationUncertain: true,
          reason,
          suspiciousReason: reason,
          uncertainPhase: `overlay_guard_${phase}`,
          diagnostic: { phase, error: result.reason || reason, overlayDiagnostic }
        };
      }

      const dismissedCount = Number(result?.dismissedCount || 0);
      if (dismissedCount > 0) {
        await this.#recordEvent(runId, {
          eventId: `source-loop-overlay-dismissed:${runId}:${phase}:${sequence}`,
          eventType: 'boss_overlay_dismissed',
          stage: 'source_loop',
          message: `dismissed ${dismissedCount} blocking BOSS overlay(s)`,
          payload: { phase, ...result, dismissedCount }
        });
      }
      return { ok: true, phase, ...result, dismissedCount };
    } catch (error) {
      const reason = normalizeAutomationUncertainReason(error?.message || error)
        || 'boss_blocking_overlay_close_error';
      await this.#recordEvent(runId, {
        eventId: `source-loop-overlay-dismiss-failed:${runId}:${phase}:${sequence}`,
        eventType: 'source_loop_error',
        stage: 'source_loop',
        message: `blocking overlay dismiss failed at ${phase}: ${error?.message || error}`,
        payload: { phase, reason, error: error?.message || String(error) }
      });
      return {
        ok: false,
        automationUncertain: true,
        reason,
        suspiciousReason: reason,
        uncertainPhase: `overlay_guard_${phase}`,
        diagnostic: { phase, error: error?.message || String(error) }
      };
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
      // Event recording failure is non-fatal
    }
  }

  #asyncPushNoSourceResume({ runId, jobContext, bossEncryptGeekId, candidateName, parsedCard, fullResumeText, decision, candidateSourceType = 'search' }) {
    if (!this.computeUsePushService || typeof this.computeUsePushService.pushSourceResume !== 'function') {
      return;
    }
    if (!this.computeUsePushService.isEnabled?.()) {
      this.#recordEvent(runId, {
        eventId: `source-loop-compute-push-skip:${runId}:${bossEncryptGeekId}`,
        eventType: 'compute_use_push_skipped',
        stage: 'source_loop',
        message: `compute-use push skipped: ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          scene: 'no_source_resume',
          reason: this.computeUsePushService.getDisabledReason?.() || 'compute_use_push_disabled'
        }
      }).catch(() => {});
      return;
    }
    setImmediate(() => {
      Promise.resolve()
        .then(() => this.computeUsePushService.pushSourceResume({
          jobContext,
          bossEncryptGeekId,
          candidateName,
          parsedCard,
          fullResumeText,
          decision,
          candidateSourceType
        }))
        .then((result) => {
          if (result && result.skipped) {
            this.#recordEvent(runId, {
              eventId: `source-loop-compute-push-skip:${runId}:${bossEncryptGeekId}`,
              eventType: 'compute_use_push_skipped',
              stage: 'source_loop',
              message: `compute-use push skipped: ${candidateName}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                scene: 'no_source_resume',
                reason: result.reason || 'skipped'
              }
            }).catch(() => {});
          } else if (result && result.ok === false) {
            this.#recordEvent(runId, {
              eventId: `source-loop-push-warn:${runId}:${bossEncryptGeekId}`,
              eventType: 'source_loop_warning',
              stage: 'source_loop',
              message: `compute-use push failed: ${result.reason || result.message || result.code || 'unknown'}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                status: result.status || null,
                code: result.code || null,
                message: result.message || null,
                reason: result.reason || null,
                responseBody: result.responseBody || null
              }
            }).catch(() => {});
          } else if (result && result.ok === true) {
            this.#recordEvent(runId, {
              eventId: `source-loop-push-ok:${runId}:${bossEncryptGeekId}`,
              eventType: 'compute_use_push_succeeded',
              stage: 'source_loop',
              message: `compute-use push succeeded: ${candidateName}`,
              payload: { bossEncryptGeekId, candidateName, scene: 'no_source_resume' }
            }).catch(() => {});
          }
        })
        .catch(() => { /* already logged inside service */ });
    });
  }

  // AllInOne 节点 1:推荐列表卡片批量推送。整页卡片后台串行发送 list_card_viewed
  // 事件,避免一页 15-20 张卡在同一 tick 突刺 TLS;成功/未配置都不刷 run 事件(只在请求失败时记一条 warning),
  // 避免运行记录被推送流水淹没。
  #asyncPushPortalListCards({ runId, jobContext, candidates, pushedListCardGeekIds }) {
    if (!this.portalIngestPushService || typeof this.portalIngestPushService.pushListCard !== 'function') {
      return;
    }
    if (!this.portalIngestPushService.isEnabled?.()) {
      return;
    }
    const fresh = (candidates || []).filter((card) => {
      const geekId = card?.geekId;
      if (!geekId || pushedListCardGeekIds.has(geekId)) return false;
      pushedListCardGeekIds.add(geekId);
      return true;
    });
    if (!fresh.length) return;
    setImmediate(() => {
      this.#pushPortalListCardsSerially({ runId, jobContext, cards: fresh })
        .catch(() => { /* already logged inside service */ });
    });
  }

  async #pushPortalListCardsSerially({ runId, jobContext, cards }) {
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      try {
        const result = await this.portalIngestPushService.pushListCard({
          jobContext,
          bossEncryptGeekId: card.geekId,
          candidateName: card.name || '',
          parsedCard: card,
          candidateSourceType: 'search'
        });
        if (result && result.ok === false && !result.skipped) {
          await this.#recordEvent(runId, {
            eventId: `source-loop-portal-card-warn:${runId}:${card.geekId}`,
            eventType: 'source_loop_warning',
            stage: 'source_loop',
            message: `portal list card push failed: ${result.reason || result.message || result.code || 'unknown'}`,
            payload: {
              bossEncryptGeekId: card.geekId,
              candidateName: card.name || '',
              scene: 'list_card_viewed',
              status: result.status || null,
              reason: result.reason || null
            }
          }).catch(() => {});
        }
      } catch (_) {
        // PortalIngestPushService 已记录请求级错误；这里保持后台推送不影响主寻源流程。
      }
      if (i < cards.length - 1 && this.portalListCardPushIntervalMs > 0) {
        await delay(this.portalListCardPushIntervalMs);
      }
    }
  }

  // AllInOne 节点 2:查看详情(在线简历全文)推送。
  #asyncPushPortalResumeDetail({ runId, jobContext, bossEncryptGeekId, candidateName, parsedCard, fullResumeText, candidateSourceType = 'search' }) {
    if (!this.portalIngestPushService || typeof this.portalIngestPushService.pushResumeDetail !== 'function') {
      return;
    }
    if (!this.portalIngestPushService.isEnabled?.()) {
      return;
    }
    setImmediate(() => {
      Promise.resolve()
        .then(() => this.portalIngestPushService.pushResumeDetail({
          jobContext,
          bossEncryptGeekId,
          candidateName,
          parsedCard,
          fullResumeText,
          candidateSourceType
        }))
        .then((result) => {
          if (result && result.ok === false && !result.skipped) {
            this.#recordEvent(runId, {
              eventId: `source-loop-portal-detail-warn:${runId}:${bossEncryptGeekId}`,
              eventType: 'source_loop_warning',
              stage: 'source_loop',
              message: `portal resume detail push failed: ${result.reason || result.message || result.code || 'unknown'}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                scene: 'resume_detail_viewed',
                status: result.status || null,
                reason: result.reason || null
              }
            }).catch(() => {});
          }
        })
        .catch(() => { /* already logged inside service */ });
    });
  }

  #asyncPushPortalGreetEvent({ runId, jobContext, bossEncryptGeekId, candidateName, parsedCard, fullResumeText, decision, greetResult, candidateSourceType = 'search' }) {
    if (!this.portalIngestPushService || typeof this.portalIngestPushService.pushGreetEvent !== 'function') {
      return;
    }
    if (!this.portalIngestPushService.isEnabled?.()) {
      this.#recordEvent(runId, {
        eventId: `source-loop-portal-greet-skip:${runId}:${bossEncryptGeekId}`,
        eventType: 'portal_ingest_push_skipped',
        stage: 'source_loop',
        message: `portal greet push skipped: ${candidateName}`,
        payload: {
          bossEncryptGeekId,
          candidateName,
          scene: 'greet_sent',
          reason: this.portalIngestPushService.getDisabledReason?.() || 'portal_ingest_push_disabled'
        }
      }).catch(() => {});
      return;
    }
    setImmediate(() => {
      Promise.resolve()
        .then(() => this.portalIngestPushService.pushGreetEvent({
          jobContext,
          bossEncryptGeekId,
          candidateName,
          parsedCard,
          fullResumeText,
          decision,
          greetResult,
          candidateSourceType
        }))
        .then((result) => {
          if (result && result.skipped) {
            this.#recordEvent(runId, {
              eventId: `source-loop-portal-greet-skip:${runId}:${bossEncryptGeekId}`,
              eventType: 'portal_ingest_push_skipped',
              stage: 'source_loop',
              message: `portal greet push skipped: ${candidateName}`,
              payload: {
                bossEncryptGeekId,
                candidateName,
                scene: 'greet_sent',
                reason: result.reason || 'skipped'
              }
            }).catch(() => {});
          } else if (result && result.ok === false) {
            this.#recordEvent(runId, {
              eventId: `source-loop-portal-greet-warn:${runId}:${bossEncryptGeekId}`,
              eventType: 'source_loop_warning',
              stage: 'source_loop',
              message: `portal greet push failed: ${result.reason || result.message || result.code || 'unknown'}`,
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
              eventId: `source-loop-portal-greet-ok:${runId}:${bossEncryptGeekId}`,
              eventType: 'portal_ingest_push_succeeded',
              stage: 'source_loop',
              message: `portal greet push succeeded: ${candidateName}`,
              payload: { bossEncryptGeekId, candidateName, scene: 'greet_sent' }
            }).catch(() => {});
          }
        })
        .catch(() => { /* already logged inside service */ });
    });
  }
}

module.exports = {
  SourceLoopService,
  parseCardText,
  normalizeFullResumeText,
  buildJitteredPollDelay,
  buildCandidateSourceProfile,
  isQuotaExhaustedReason,
  isAuthBlockedReason
};
