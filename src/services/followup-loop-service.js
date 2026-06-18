const path = require('node:path');
const crypto = require('node:crypto');
const { evaluateResumeStageFilters } = require('./resume-stage-evaluator');
const { AiFilterEvaluator } = require('./source-loop-ai-filter');
// 复用寻源列表初筛的城市匹配(白名单展开成 市 + 下辖区/县级市,且支持候选人多城期望
// "杭州 & 北京" 任一命中),保证复聊/消红点的期望工作地判定与寻源初筛语义完全一致。
const { cityHitsWhitelist } = require('./source-loop-list-prefilter');

// experience 只记录为 unsupported：BOSS 卡片上的 "5年" / "应届" / "26年毕业" 写法
// 与 filter 配置值（区间 / 数组 / 毕业年）真实组合过多，误杀面太大；
// followup/rechat 的 B 层不按 recommendFilters.experience 做硬拦截。
const FOLLOWUP_UNSUPPORTED_FILTER_KEYS = ['notViewed', 'notExchanged', 'school', 'jobHopFrequency', 'jobIntent', 'experience'];
const ACTIVITY_RANKS = new Map([
  ['刚刚活跃', 1],
  ['今日活跃', 2],
  ['3日内活跃', 3],
  ['本周活跃', 4],
  ['本月活跃', 5]
]);
const SALARY_RANGE_PATTERN = /(\d+)\s*-\s*(\d+)\s*K/;
const SALARY_BELOW_PATTERN = /(\d+)\s*K以下/;
const SALARY_ABOVE_PATTERN = /(\d+)\s*K以上/;
const RECHAT_MAX_SCAN_DAYS = 7;
const RECHAT_CONSECUTIVE_OUTBOUND_LIMIT = 3;
const RECHAT_MAX_PER_DAY = 50;
const RECHAT_ACTIVE_MINUTES_START = 9 * 60;
const RECHAT_ACTIVE_MINUTES_END = 21 * 60;
const RECHAT_REQUIRED_INFO = ['resume'];
const RECHAT_REQUIRED_INFO_LOGIC = 'any';

// 确定性字符串 hash(FNV-1a 32-bit)→ [0,1)。用于复聊日上限的个体抖动:对"同设备 +
// 同一天"恒定(同一天多次跑 run 上限一致),跨设备/跨天自然不同,打散"全站同日精确停在
// 50"的横向指纹。与 toc-automation/helpers 同算法,内联以避免反向跨目录依赖。
function deterministicUnitFloat(seedStr) {
  let h = 2166136261;
  const s = String(seedStr);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1_000_000) / 1_000_000;
}

function buildHumanizedInteractionDelay({
  min,
  max,
  random = Math.random
} = {}) {
  const safeRandom = typeof random === 'function' ? random : Math.random;
  const lo = Math.max(0, Math.floor(Number(min) || 0));
  const hi = Math.max(lo, Math.floor(Number(max) || 0));
  if (hi <= lo) return lo;

  const span = hi - lo;
  const base = lo + Math.min(safeRandom(), safeRandom()) * span;
  const pause = safeRandom() > 0.86
    ? span * (0.6 + safeRandom() * 2.4)
    : 0;
  return Math.round(Math.min(base + pause, hi + span * 3));
}

// 纯回应词识别:候选人最后一条消息是否只是「好的 / 嗯嗯 / 谢谢 / 收到」这类
// 客套回应(无新问题、无新诉求)。命中后,配合「信息已齐全」即满足岗位回复规则2
// 「已收集信息 + 候选人已回应 → 无需回复」,本地直接短路跳过,不再发收尾句。
// 实现:去标点空白后,整条文本必须能被回应词 token 完整切分;含问号或残留
// 任何非回应词片段(如「好的,薪资能再谈谈吗」)即判否,交回 LLM 处理。
const ACK_TOKENS = [
  '谢谢您', '谢谢你', '嗯好的', '哦好的', '收到了', '没问题', '知道了',
  '好的', '好滴', '好哒', '好呢', '谢谢', '多谢', '感谢', '收到',
  '嗯嗯', '嗯呢', '嗯好', '了解', '明白', '可以', '行吧', 'okay',
  '好', '嗯', '行', '哦', 'ok'
]; // 长 token 在前,避免「谢谢您」被「谢谢」贪婪误切

function isPureAcknowledgement(text) {
  if (!text) return false;
  const raw = String(text).trim();
  if (!raw) return false;
  if (/[?？]/.test(raw)) return false; // 带问句 → 有诉求,需回复
  // 去掉空白、标点、符号(含 emoji),只留文字
  const cleaned = raw.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  if (!cleaned || cleaned.length > 12) return false;
  let rest = cleaned;
  let matched = true;
  while (rest && matched) {
    matched = false;
    for (const token of ACK_TOKENS) {
      if (rest.startsWith(token)) {
        rest = rest.slice(token.length);
        matched = true;
        break;
      }
    }
  }
  return rest.length === 0;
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
    inboxDrainContext,
    signal,
    heartbeat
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
    return this.#runImpl({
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
      heartbeat
    });
  }

  async #runImpl({ runId, jobKey, mode, effectiveMaxThreads, effectiveInteractionTypes, effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit, effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd, runner, inboxDrainContext, signal, heartbeat }) {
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
      messagesSynced: 0,
      rechatSent: 0,
      skipped: 0,
      skippedByResumeStage: 0,
      errors: 0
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
      : await this.agentService._getJobNanobotContext(jobKey);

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
      await runner.bindTarget({
        runId,
        mode,
        jobKey,
        jobId: mode === 'inbox_drain' ? null : (jobContext?.bossEncryptJobId || null)
      });
    } catch (error) {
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

    // Best-effort close of known non-business BOSS overlays before reading the
    // chat list. The whitelist lives in boss-browser-commands; failures are
    // logged but must not interrupt followup / inbox drain.
    try {
      if (typeof runner.dismissBlockingOverlays === 'function') {
        const overlayResult = await runner.dismissBlockingOverlays({ runId });
        if (Number(overlayResult?.dismissedCount || 0) > 0) {
          await this.#recordEvent(runId, {
            eventId: `followup-loop-overlay-dismissed:${runId}`,
            eventType: 'boss_overlay_dismissed',
            stage: 'followup_loop',
            message: `dismissed ${overlayResult.dismissedCount} blocking BOSS overlay(s)`,
            payload: { mode, ...overlayResult }
          });
        }
      }
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-overlay-dismiss-warn:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `overlay dismiss skipped: ${error.message}`,
        payload: { mode, reason: error.message }
      });
    }

    // Phase 2: Reset to chat initial URL. 默认 skipIfMatches:true 在已经在
    // /web/chat/index 时短路;hard reload 到 SPA 深层路由是 BOSS 风控指纹,
    // 没必要每轮都付。残留 thread state 由后面的 selectChatJobFilter
    // 失败重试路径(同文件 #~253)兜底强刷。
    try {
      await runner.navigateTo({
        runId,
        url: 'https://www.zhipin.com/web/chat/index'
      });
    } catch (error) {
      await this.#failRun(runId, `chat_page_navigation_failed:${error.message}`, stats, { runner });
      return { ok: false, stats, reason: 'chat_page_unavailable' };
    }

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
          await runner.selectChatJobFilter({ runId, jobName: jobNameShort });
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

          await runner.selectChatJobFilter({ runId, jobName: jobNameShort });
        }

        await this.#recordEvent(runId, {
          eventId: `followup-loop-job-filtered:${runId}`,
          eventType: 'followup_loop_job_filtered',
          stage: 'followup_loop',
          message: `job filter set to ${jobNameShort}`,
          payload: { jobName: jobNameShort }
        });
      } catch (error) {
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
      await this.#runRechatPhase({
        runId, jobKey, jobContext, mode,
        effectiveMaxThreads, effectiveInteractionTypes,
        effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit,
        effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd,
        runner, signal, stats,
        processedUids: new Set(),
        heartbeat
      });

      const summary = { ...stats };
      await this.#recordEvent(runId, {
        eventId: `followup-loop-done:${runId}`,
        eventType: 'followup_loop_completed',
        stage: 'followup_loop',
        message: 'deterministic followup loop finished',
        payload: summary
      });
      await this.#resetChatPageAfterCompletion({ runId, runner });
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
    try {
      await runner.selectChatUnreadFilter({ runId });

      await this.#recordEvent(runId, {
        eventId: `followup-loop-unread-filtered:${runId}`,
        eventType: 'followup_loop_unread_filtered',
        stage: 'followup_loop',
        message: 'unread filter activated',
        payload: {}
      });

      if (mode === 'inbox_drain') {
        await this.#sleepHumanizedAction({ minMs: 650, maxMs: 1800 });
      }
    } catch (error) {
      // Non-fatal: proceed with visible list even if unread filter fails
      await this.#recordEvent(runId, {
        eventId: `followup-loop-unread-filter-warn:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `unread filter failed: ${error.message}`,
        payload: { error: error.message }
      });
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
          // drain 模式按 maxThreads 截断 queue —— 只处理 dataSources 顶部 N 条:
          //   - top N 落在虚拟列表浅层,scrollChatListToUid 命中率高
          //   - 深位 thread 触发 BOSS lazy load + 已读项实时清理,frozen snapshot 跟实时
          //     dataSources 偏离,大量 silent skip(实证 run 409:146→34/112)
          //   - 剩余积压 dispatcher post-peek 自动续 drain,每轮取新鲜 snapshot,不丢量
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
          unreadCount: t.hasUnread ? 1 : 0
        }));
      } catch (error) {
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
        await this.#runRechatPhase({
          runId, jobKey, jobContext, mode,
          effectiveMaxThreads, effectiveInteractionTypes,
          effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit,
          effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd,
          runner, signal, stats,
          processedUids,
          heartbeat
        });
      }

      await this.#resetChatPageAfterCompletion({ runId, runner });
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
    for (const queuedThread of fullThreadQueue) {
      if (signal?.aborted) break;
      if (stats.processed >= effectiveMaxThreads) break;

      safeHeartbeat();

      const threadUid = queuedThread.encryptUid || buildVisibleThreadKey(queuedThread);
      if (!threadUid || processedUids.has(threadUid)) continue;

      // Random delay between threads to avoid detection
      if (stats.processed > 0) {
        const delayMs = buildHumanizedInteractionDelay({
          min: this.threadDelayMin,
          max: this.threadDelayMax
        });
        await this.sleep(delayMs);
        // 注意：移除了"每 3-5 条 +8-23s 长 idle"。规律周期 stall 是行为指纹。
      }

      // Scroll the virtual list to bring this thread into the rendered range before clicking.
      // After each interaction the list reorders, so we must re-locate the thread by UID.
      if (queuedThread.encryptUid && typeof runner.scrollChatListToUid === 'function') {
        try {
          await runner.scrollChatListToUid({ runId, encryptUid: queuedThread.encryptUid });
          if (this.#isHumanActionJitterEnabled()) {
            await this.#sleepHumanizedAction({ minMs: 450, maxMs: 1400 });
          } else {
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

      // Merge name from queue if DOM didn't have it
      if (!thread.name && queuedThread.name) {
        thread.name = queuedThread.name;
      }
      // 把 dataSources 上的 encryptJobId 透传给后续 per-thread 路由(visible list
      // 重读时可能丢字段,以 queuedThread 为准)。
      if (!thread.encryptJobId && queuedThread.encryptJobId) {
        thread.encryptJobId = queuedThread.encryptJobId;
      }

      // inbox_drain 模式按 thread.encryptJobId 路由到正确的 jobKey/jobContext。
      // 未知 encryptJobId(BOSS 有 job 但我们库里没有,或字段拿不到)→ 只点开消红点,
      // 不入库不回复,避免用错的 jobContext 污染数据,也避免红点永远残留导致
      // dispatcher 反复 drain 同一条 thread 把后续 greeting 卡死(实测同一 encryptJobId
      // 一天被 skip 178 次,residual=1 永不归零)。
      let effectiveJobKey = jobKey;
      let effectiveJobContext = jobContext;
      // 寻源定制:drain 跨 job,interactionTypes 必须按 thread 落到的 job 走自己的
      // 配置;没匹配上(unknown encryptJobId / job 没配)就回到顶层 effective 默认。
      let perThreadInteractionTypes = effectiveInteractionTypes;
      if (mode === 'inbox_drain') {
        const threadEncJobId = thread.encryptJobId || queuedThread.encryptJobId || '';
        const matchedJob = threadEncJobId
          ? inboxDrainContext?.jobsByEncryptId?.get(threadEncJobId)
          : null;
        const matchedCtx = matchedJob
          ? inboxDrainContext?.jobContextByJobKey?.get(matchedJob.job_key)
          : null;
        if (!matchedJob || !matchedCtx) {
          stats.skipped += 1;
          processedUids.add(threadUid);

          let clicked = false;
          let clickError = '';
          try {
            await this.#sleepHumanizedAction({ minMs: 250, maxMs: 900 });
            await runner.clickChatRow({
              runId,
              index: thread.index,
              dataId: thread.dataId
            });
            await this.#sleepHumanizedAction({ minMs: 500, maxMs: 1500 });
            clicked = true;
          } catch (error) {
            clickError = error?.message || String(error);
          }

          await this.#recordEvent(runId, {
            eventId: `followup-loop-drain-unknown-job:${runId}:${threadUid}`,
            eventType: 'inbox_drain_unknown_job_skipped',
            stage: 'followup_loop',
            message: clicked
              ? `drain clicked unknown-encryptJobId thread to clear red dot`
              : `drain skipped thread with unknown encryptJobId (click failed: ${clickError})`,
            payload: {
              encryptUid: thread.encryptUid || queuedThread.encryptUid || '',
              encryptJobId: threadEncJobId,
              jobName: thread.jobName || queuedThread.jobName || '',
              candidateName: thread.name,
              hasEncryptJobId: Boolean(threadEncJobId),
              cacheKnown: matchedJob ? true : false,
              clickedToClearRedDot: clicked,
              clickError
            }
          });
          continue;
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
      }

      await this.#processOneThread({
        runId,
        jobKey: effectiveJobKey,
        jobContext: effectiveJobContext,
        thread,
        mode,
        interactionTypes: perThreadInteractionTypes,
        stats,
        runner
      });

      processedUids.add(threadUid);
      stats.processed += 1;

      await this.#recordEvent(runId, {
        eventId: `followup-loop-checkpoint:${runId}:${stats.processed}`,
        eventType: 'followup_checkpoint',
        stage: 'followup_loop',
        message: `checkpoint after thread ${stats.processed}`,
        payload: { ...stats, lastThread: thread.name }
      });
    }

    // Handle manual stop
    if (signal?.aborted) {
      await this.#resetChatPageAfterCompletion({ runId, runner });

      const stoppedSummary = { ...stats, reason: 'manually_stopped' };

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

    // Phase 7: Re-chat phase (after processing unread threads)
    if (mode === 'followup' && !signal?.aborted) {
      await this.#runRechatPhase({
        runId, jobKey, jobContext, mode,
        effectiveMaxThreads, effectiveInteractionTypes,
        effectiveRechatMaxScanDays, effectiveRechatConsecutiveOutboundLimit,
        effectiveRechatActiveMinutesStart, effectiveRechatActiveMinutesEnd,
        runner, signal, stats,
        processedUids,
        heartbeat
      });
    }

    // Phase 8: Complete
    const summary = { ...stats };

    await this.#recordEvent(runId, {
      eventId: `followup-loop-done:${runId}`,
      eventType: 'followup_loop_completed',
      stage: 'followup_loop',
      message: 'deterministic followup loop finished',
      payload: summary
    });

    await this.#resetChatPageAfterCompletion({ runId, runner });
    await this.agentService.completeRun({ runId, payload: summary });

    return { ok: true, stats: summary };
  }

  #isHumanActionJitterEnabled() {
    // 独立显式开关,不再耦合 threadDelay 阈值:调小 LOOP_DELAY_MAX 提速时不会再一次性
    // 静默关闭点行前后/滚动/阅读的全部人性化停顿(那会让 drain 退化成无停顿高频连点)。
    return this.humanizeJitterEnabled;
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

  async #processOneThread({ runId, jobKey, jobContext, thread, mode, interactionTypes, stats, runner, rechat = false }) {
    const threadId = thread.dataId || `idx-${thread.index}`;
    const expectedUid = thread.encryptUid || '';

    // Step 1: Click the row in the left-side chat list
    try {
      await this.#sleepHumanizedAction({ minMs: 250, maxMs: 900 });
      await runner.clickChatRow({
        runId,
        index: thread.index,
        dataId: thread.dataId
      });
      await this.#sleepHumanizedAction({ minMs: 500, maxMs: 1600 });
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-click-error:${runId}:${threadId}`,
        eventType: 'followup_loop_error',
        stage: 'followup_loop',
        message: `row click failed: ${error.message}`,
        payload: { error: error.message, threadId, candidateName: thread.name }
      });
      return;
    }

    // Step 2: Read the encryptUid from the active thread state (right panel)
    // Retry up to 3 times to ensure the right panel has switched to the correct thread
    let threadState;
    const maxRetries = expectedUid ? 3 : 1;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        threadState = await runner.inspectChatThreadState({ runId });
      } catch (error) {
        stats.errors += 1;
        return;
      }

      if (!threadState.threadOpen) {
        stats.errors += 1;
        return;
      }

      const currentUid = threadState.encryptUid || threadState.activeUid || '';
      if (!expectedUid || currentUid === expectedUid) {
        break;
      }

      // Right panel hasn't switched yet — wait and retry
      if (attempt < maxRetries - 1) {
        await this.sleep(1500);
      }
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
      return;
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
    } catch (error) {
      // Non-fatal: try lookup as fallback
      candidateId = await this.#resolveCandidateId({ encryptUid });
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

    // Step 2d: Probe phone / wechat exchange state (右栏 exchange popover 渲染状态)
    let contactInfo = { phone: false, wechat: false, phoneValue: '', wechatValue: '' };
    try {
      const exchangeState = await runner.inspectContactExchangeState({ runId });
      contactInfo = {
        phone: Boolean(exchangeState?.phone?.collected),
        wechat: Boolean(exchangeState?.wechat?.collected),
        phoneValue: normalizeContactValue(exchangeState?.phone?.value, 'phone'),
        wechatValue: normalizeContactValue(exchangeState?.wechat?.value, 'wechat')
      };
    } catch (_) { /* non-fatal: consent result below can still drive contact persistence */ }
    if (contactConsentResult?.accepted && contactConsentResult?.contactType === 'phone' && !contactInfo.phone) {
      contactInfo.phone = true;
    }
    if (contactConsentResult?.accepted && contactConsentResult?.contactType === 'wechat' && !contactInfo.wechat) {
      contactInfo.wechat = true;
    }
    try {
      await this.#persistExchangedContacts({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel,
        candidateId,
        candidateName: thread.name,
        collectedInfo: contactInfo,
        runner,
        stage: 'followup_loop'
      });
    } catch (_) { /* non-fatal: contact persistence is best-effort */ }

    // Step 2e: Inspect attachment state (UI 上候选人是否已主动给简历)
    let attachmentState;
    try {
      attachmentState = await runner.inspectAttachmentState({ runId });
    } catch (error) {
      attachmentState = { present: false, buttonEnabled: false, fileName: '' };
    }

    // Step 3: Read messages from right panel + sync to DB
    let messages;
    try {
      const msgResult = await runner.readOpenThreadMessages({ runId, limit: 50 });
      messages = Array.isArray(msgResult?.messages) ? msgResult.messages : [];
    } catch (error) {
      stats.errors += 1;
      return;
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

    // Step 5a: B 层(recommend_filters)匹配度 gate —— 与 C/D 行为对齐:命中即点不合适
    const filterGate = evaluateRecommendFilters(
      jobContext.recommendFilters,
      hasResumePanelContent(resumePanel) ? resumePanel : null
    );
    if (filterGate.definitiveMismatch) {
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

    // Step 5b: C/D 层 —— 只在 resumePanel 有简历内容时跑;命中即 markGuardUnsuitable + 点不合适
    {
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
        stats
      });
      if (skipped) {
        return;
      }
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

    // Step 9: 附件下载 —— 候选人已主动给简历:即便不再 request_resume,也要把附件
    // 落到本地;#executeResumeDownload 里会再跑一次 C/D 兜底(markGuardUnsuitable 幂等)
    if (attachmentState.present && attachmentState.buttonEnabled
        && (mode === 'download' || mode === 'followup' || mode === 'inbox_drain')) {
      stats.attachmentFound += 1;
      await this.#executeResumeDownload({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel,
        candidateName: thread.name,
        candidateId,
        stats,
        runner
      });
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

    // Step 10: LLM 生成回复文本(不再决定 action) —— 把 collected / missing 一并喂入
    let decision;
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
    if (!replySent || missing.length === 0) {
      return;
    }
    for (const actionType of missing) {
      const actionGap = buildHumanizedInteractionDelay({
        min: this.threadDelayMin,
        max: this.threadDelayMax
      });
      await this.sleep(actionGap);
      if (actionType === 'request_resume') {
        // 通常 step 11 已经发过 LLM 回复,此处只点按钮;但 LLM 没生成 replyText 时
        // (新 prompt 兜不住)按钮可能仍是 disabled,允许 warmup 模板兜底。
        await this.#requestResumeWhenReady({
          runId,
          jobKey,
          encryptUid,
          candidateName: thread.name,
          candidateId,
          replyText: '',
          allowWarmupReply: !decision.replyText,
          stats,
          runner
        });
      } else {
        await this.#executeExchangeAction({
          runId,
          jobKey,
          encryptUid,
          candidateName: thread.name,
          candidateId,
          actionType,
          stats,
          runner
        });
      }
    }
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
    stats
  }) {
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

      if (queuedThread.encryptUid && typeof runner.scrollChatListToUid === 'function') {
        try {
          await runner.scrollChatListToUid({ runId, encryptUid: queuedThread.encryptUid });
          await this.sleep(800);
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
    const collectedInfo = await this.#inspectRequiredInfoState({ runId, runner });
    if (collectedInfo?.phone || collectedInfo?.wechat) {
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
        rechatCandidateId = await this.#resolveCandidateId({ encryptUid });
      }
      await this.#persistExchangedContacts({
        runId,
        jobKey,
        jobContext,
        encryptUid,
        sourceChannelId,
        resumePanel: hasResumePanelContent(resumePanel) ? resumePanel : null,
        candidateId: rechatCandidateId,
        candidateName: thread.name,
        collectedInfo,
        runner,
        stage: 'rechat'
      });
    }
    if (rechatRequiredInfo.length > 0 && isRequiredInfoCollected(collectedInfo, rechatRequiredInfo, 'all')) {
      let resumeDownloadStatus = 'no_resume_on_page';

      if (collectedInfo.resume) {
        let alreadyDownloaded = false;
        try {
          alreadyDownloaded = await this.agentService.hasDownloadedAttachment(encryptUid, jobKey);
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
            candidateId = await this.#resolveCandidateId({ encryptUid });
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
      candidateId = await this.#resolveCandidateId({ encryptUid });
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
        stats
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

    // Step 8: Generate re-chat message via LLM
    let decision;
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
        await this.#requestResumeWhenReady({
          runId,
          jobKey,
          encryptUid,
          candidateName: thread.name,
          candidateId,
          replyText: '',
          allowWarmupReply: false,
          stats,
          runner
        });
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

  async #inspectRequiredInfoState({ runId, runner }) {
    const result = { resume: false, phone: false, wechat: false, phoneValue: '', wechatValue: '' };

    try {
      const attachmentState = await runner.inspectAttachmentState({ runId });
      result.resume = Boolean(attachmentState?.present && attachmentState?.buttonEnabled);
    } catch (_) {
      // Non-fatal
    }

    try {
      const exchangeState = await runner.inspectContactExchangeState({ runId });
      result.phone = Boolean(exchangeState?.phone?.collected);
      result.wechat = Boolean(exchangeState?.wechat?.collected);
      result.phoneValue = normalizeContactValue(exchangeState?.phone?.value, 'phone');
      result.wechatValue = normalizeContactValue(exchangeState?.wechat?.value, 'wechat');
    } catch (_) {
      // Non-fatal
    }

    return result;
  }

  async #fetchExchangedContactValue({ runId, contactType, runner }) {
    if (typeof runner?.inspectExchangedContactValue !== 'function') return '';
    try {
      const result = await runner.inspectExchangedContactValue({ runId, contactType });
      return normalizeContactValue(result?.value, contactType);
    } catch (_) {
      return '';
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
    stage = 'followup_loop'
  }) {
    if (!encryptUid) return;
    const hasPhoneCollected = Boolean(collectedInfo?.phone);
    const hasWechatCollected = Boolean(collectedInfo?.wechat);
    if (!hasPhoneCollected && !hasWechatCollected) return;

    let phoneValue = normalizeContactValue(collectedInfo?.phoneValue, 'phone');
    let wechatValue = normalizeContactValue(collectedInfo?.wechatValue, 'wechat');

    if (hasPhoneCollected && !phoneValue) {
      phoneValue = await this.#fetchExchangedContactValue({ runId, contactType: 'phone', runner });
    }
    if (hasWechatCollected && !wechatValue) {
      wechatValue = await this.#fetchExchangedContactValue({ runId, contactType: 'wechat', runner });
    }

    if (!phoneValue && !wechatValue) return;

    try {
      const persistResult = typeof this.agentService.recordPersonContact === 'function'
        ? await this.agentService.recordPersonContact({
          bossEncryptGeekId: encryptUid,
          phone: phoneValue || undefined,
          wechat: wechatValue || undefined,
          occurredAt: new Date().toISOString()
        })
        : null;

      let shouldPushPortalContact = false;
      if (phoneValue) {
        const phoneActionResult = await this.#recordContactActionSafe({
          runId,
          candidateId,
          encryptUid,
          jobKey,
          actionType: 'exchange_phone_collected',
          candidateName,
          value: phoneValue,
          persistResult,
          stage
        });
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
          persistResult,
          stage
        });
        if (wechatActionResult.created) shouldPushPortalContact = true;
      }

      // Async push contact info to external platform (fire-and-forget)。
      // 两条链路并行:智聊老接口仍走 #asyncPushFollowupUpdate;portal 改走
      // /open/sourcing-events 的 contact_collected,portal 内部会自动 fanout 到
      // intake 完成 candidate + application 建档。Portal 推送只在本次新记录到联系方式
      // action 时触发;如果 candidate_actions dedupe 命中,说明这是历史已收集联系方式,
      // 不再重复 POST Portal。
      if (phoneValue || wechatValue) {
        this.#asyncPushFollowupUpdate({
          runId,
          jobContext,
          bossEncryptGeekId: encryptUid,
          sourceChannelId,
          resumePanel,
          candidateName,
          phone: phoneValue || '',
          wechat: wechatValue || '',
          scene: phoneValue && wechatValue ? 'contact_both' : (phoneValue ? 'contact_phone' : 'contact_wechat'),
          stage
        });
        if (shouldPushPortalContact) {
          this.#asyncPushPortalContactCollected({
            runId,
            jobContext,
            bossEncryptGeekId: encryptUid,
            sourceChannelId,
            resumePanel,
            candidateName,
            phone: phoneValue || '',
            wechat: wechatValue || '',
            stage
          });
        }
      }

      await this.#sendFollowupImageAfterContact({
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
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `contact-persist-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage,
        message: `persist exchanged contact failed: ${error.message}`,
        payload: { encryptUid, candidateName, error: error.message }
      });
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
      return;
    }

    // 按岗位配置的触发条件过滤:本次拿到的信息类型命中配置才发图。
    // 未配置时沿用历史默认 phone/wechat(简历触发是新增项,需显式勾选)。
    const sendTriggers = resolveFollowupImageSendTriggers(jobContext);
    if (!collectedTypes.some((type) => sendTriggers.includes(type))) {
      return;
    }

    let image = null;
    try {
      image = await this.followupImageService.getImageForJobKey(jobKey);
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-image-metadata-error:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image metadata lookup failed: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, error: error.message }
      });
      return;
    }

    if (!image) {
      await this.#recordEvent(runId, {
        eventId: `followup-image-skip-no-image:${runId}:${encryptUid}`,
        eventType: 'followup_image_skipped_no_image',
        stage,
        message: `no followup image configured for ${candidateName || encryptUid}`,
        payload: {
          jobKey,
          bossEncryptGeekId: encryptUid,
          candidateName,
          collectedTypes
        }
      });
      return;
    }

    let claim;
    try {
      claim = await this.followupImageService.claimSend({
        jobKey,
        bossEncryptGeekId: encryptUid,
        jobCandidateId: candidateId || null,
        imageSha256: image.sha256 || null
      });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-image-claim-error:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image send claim failed: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, error: error.message }
      });
      return;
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
      return;
    }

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
          resultPayload: sendResult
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
        return;
      }

      if (sendResult?.sent || sendResult?.clickedSend) {
        await this.followupImageService.markUnknownAfterClick({
          jobKey,
          bossEncryptGeekId: encryptUid,
          claimToken: claim.claimToken,
          resultPayload: sendResult,
          lastError: sendResult?.reason || 'clicked_but_unverified'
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
        return;
      }

      await this.followupImageService.markFailed({
        jobKey,
        bossEncryptGeekId: encryptUid,
        claimToken: claim.claimToken,
        resultPayload: sendResult,
        lastError: sendResult?.reason || 'not_sent'
      });
      await this.#recordEvent(runId, {
        eventId: `followup-image-failed:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image send failed for ${candidateName || encryptUid}: ${sendResult?.reason || 'not_sent'}`,
        payload
      });
    } catch (error) {
      await this.followupImageService.markFailed({
        jobKey,
        bossEncryptGeekId: encryptUid,
        claimToken: claim.claimToken,
        resultPayload: { error: error.message, imagePath },
        lastError: error.message
      }).catch(() => null);
      await this.#recordEvent(runId, {
        eventId: `followup-image-error:${runId}:${encryptUid}`,
        eventType: 'followup_image_failed',
        stage,
        message: `followup image send error for ${candidateName || encryptUid}: ${error.message}`,
        payload: { jobKey, bossEncryptGeekId: encryptUid, candidateName, candidateId, error: error.message }
      });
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
          dedupeKey: `${actionType}:${jobKey}:${encryptUid}`,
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

  async #recordContactActionSafe({ runId, candidateId, encryptUid, jobKey, actionType, candidateName, value, persistResult, stage }) {
    let actionResult = null;
    try {
      actionResult = await this.agentService.recordAction({
        runId,
        candidateId,
        eventId: `${actionType}:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        actionType,
        dedupeKey: `${actionType}:${encryptUid}`,
        jobKey,
        bossEncryptGeekId: encryptUid,
        payload: {
          candidateName,
          value,
          persisted: Boolean(persistResult?.ok),
          source: 'deterministic_loop'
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
      payload: { encryptUid, candidateName, value, persisted: Boolean(persistResult?.ok) }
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

    // 岗位 interactionTypes 不允许换电话/微信时,不要主动同意候选人发起的卡片 ——
    // 否则 inspectContactExchangeState 立刻翻成 collected=true,#persistExchangedContacts
    // 就会无视配置把电话/微信落库 + 推 portal。让卡片留在 pending 状态,Step 10 LLM
    // prompt 里也已经被 missing 框住,不会把"同意"作为聊天文本回。
    // 兼容:未传 interactionTypes(老调用方)时按"全允许"放行,保留旧行为。
    const configuredTypes = Array.isArray(interactionTypes) ? interactionTypes : null;
    if (configuredTypes) {
      const allowsPhone = configuredTypes.includes('exchange_phone');
      const allowsWechat = configuredTypes.includes('exchange_wechat');
      const requestedType = consentState.contactType;
      // unknown / 缺省:contactType 要等 acceptContactRequestConsent 内部 poll 后才能拿到,
      // 所以这里看不到真实类型。要保守 —— 只在 phone+wechat 都允许时才接受 unknown 卡,
      // 否则可能 poll 出来发现是被禁的那种,落库 + 推 portal 就违反 interactionTypes 配置了。
      // 副作用:只允许一种时 unknown 卡会留 pending;候选人后续走 BOSS UI 明确按钮(换电话/
      // 换微信)再发一次,contactType 就不是 unknown 了,gate 能正确放行。
      const isAllowedType =
        (requestedType === 'phone' && allowsPhone) ||
        (requestedType === 'wechat' && allowsWechat) ||
        ((requestedType === 'unknown' || !requestedType) && allowsPhone && allowsWechat);
      if (!isAllowedType) {
        await this.#recordEvent(runId, {
          eventId: `followup-loop-contact-consent-skipped:${runId}:${encryptUid}`,
          eventType: 'contact_request_consent_skipped',
          stage: 'followup_loop',
          message: `skipped contact-exchange consent (${requestedType || 'unknown'}) — not in interactionTypes`,
          payload: {
            encryptUid,
            candidateName,
            contactType: requestedType || null,
            source: consentState.source || null,
            interactionTypes: configuredTypes
          }
        });
        return { accepted: false, skipped: true };
      }
    }

    try {
      const result = await runner.acceptContactRequestConsent({ runId });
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
      return { accepted: true, contactType: resolvedContactType };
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
      const result = await runner.acceptResumeConsent({ runId });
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

  async #executeResumeDownload({ runId, jobKey, jobContext = null, encryptUid, sourceChannelId = '', resumePanel = null, candidateName, candidateId, stats, runner }) {

    // 已经下载过的简历不再重复抓取。BOSS 沟通页会长期保留附件按钮；
    // inbox_drain 每次消红点都会再次看到 attachmentState.present=true，
    // 所以必须用 DB 里的 downloaded attachment 状态做幂等闸门，而不是只看 UI。
    try {
      if (typeof this.agentService.hasDownloadedAttachment === 'function') {
        const alreadyDownloaded = await this.agentService.hasDownloadedAttachment(encryptUid, jobKey);
        if (alreadyDownloaded) {
          await this.#recordEvent(runId, {
            eventId: `followup-loop-download-skipped-existing:${runId}:${encryptUid}`,
            eventType: 'resume_download_skipped',
            stage: 'followup_loop',
            message: `resume already downloaded for ${candidateName}`,
            payload: { encryptUid, candidateName, jobKey, reason: 'already_downloaded' }
          });
          return;
        }
      }
    } catch (_) {
      // Fail open: 去重探测失败时沿用旧下载路径，避免漏收新简历。
    }

    // Step 0: 4 层筛选 C/D —— 简历到手是 PRD §6.3.2 明确要求的执行点。
    // 调用方（#processOneThread / #processRechatThread）在 attachmentState.present 命中后直接走过来，
    // 那条路径之前 didn't pass through Step 7b 的 chat 对话框 C/D；这里补上 ——
    // 命中 unsuit 立即清出去，省掉 PDF 下载 + 后续上传，并标 guard_status='unsuitable'。
    // 用 chat_dialog 作为 unfitContext —— 此时聊天面板是打开状态，.btn-quxiao 在右上角更多菜单里。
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
        stats
      });
      if (skipped) {
        return;
      }
    }

    // Step 1: Get preview metadata
    let previewMeta;
    try {
      previewMeta = await runner.getResumePreviewMeta({ runId });
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-preview-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_error',
        stage: 'followup_loop',
        message: `resume preview meta failed: ${error.message}`,
        payload: { error: error.message, encryptUid }
      });
      return;
    }

    const bossAttachmentId = previewMeta?.encryptResumeId || previewMeta?.encryptGeekId || null;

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
        status: 'discovered'
      });
    } catch (error) {
      // Non-fatal
    }

    // Step 3: Download the PDF
    // 按日期/岗位分文件夹:resumes/<YYYY-MM-DD>/<jobKey>/<file>,方便按天按岗位翻找。
    const fileName = `${candidateName}_${encryptUid}.pdf`;
    const resumeDateKey = localDateKey();
    const outputPath = path.join(this.resumesRoot, resumeDateKey, jobKey, fileName);
    let downloadResult;
    try {
      downloadResult = await runner.resumeDownload({ runId, outputPath });
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-download-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_error',
        stage: 'followup_loop',
        message: `resume download failed: ${error.message}`,
        payload: { error: error.message, encryptUid }
      });
      // Close resume detail page even on download failure
      await this.#closeResumeDetailSafe(runId, encryptUid, runner);
      return;
    }

    // Step 4: Verify download completion
    if (!downloadResult?.ok || !downloadResult?.fileName) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-download-incomplete:${runId}:${encryptUid}`,
        eventType: 'followup_loop_error',
        stage: 'followup_loop',
        message: `resume download incomplete for ${candidateName}`,
        payload: { encryptUid, downloadResult }
      });
      await this.#closeResumeDetailSafe(runId, encryptUid, runner);
      return;
    }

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
        storedPath: `resumes/${resumeDateKey}/${jobKey}/${fileName}`,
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
        payload: { storedPath: `resumes/${resumeDateKey}/${jobKey}/${fileName}`, source: 'deterministic_loop' }
      });
    } catch (error) {
      // Non-fatal
    }

    stats.resumeDownloaded += 1;

    await this.#recordEvent(runId, {
      eventId: `followup-loop-downloaded:${runId}:${encryptUid}`,
      eventType: 'resume_downloaded',
      stage: 'followup_loop',
      message: `resume downloaded for ${candidateName}`,
      payload: {
        encryptUid,
        candidateName,
        storedPath: `resumes/${resumeDateKey}/${jobKey}/${fileName}`,
        sha256: downloadResult?.sha256 || null
      }
    });

    // 智聊只接联系方式（已在 #persistExchangedContacts 推过），此处只补 Portal contact_collected。
    if (resumePanel?.phone || resumePanel?.wechat || resumePanel?.email) {
      this.#asyncPushPortalContactCollected({
        runId,
        jobContext,
        bossEncryptGeekId: encryptUid,
        sourceChannelId,
        resumePanel,
        candidateName,
        phone: resumePanel?.phone || '',
        wechat: resumePanel?.wechat || '',
        stage: 'followup_loop'
      });
    }

    // Step 7: Close resume detail page after successful download
    await this.#waitBeforeClosingResumePreview();
    await this.#closeResumeDetailSafe(runId, encryptUid, runner);

    // Step 8: 配置了「拿到简历后发图」时,回到聊天窗口补发跟进图片。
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

  async #executeSendMessage({ runId, jobKey, encryptUid, candidateName, candidateId, text, stats, runner }) {
    try {
      const sendResult = await runner.sendChatMessage({ runId, text });
      if (!sendResult?.sent || sendResult?.verified !== true) {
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
      return true;
    } catch (error) {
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
      const resumeResult = await runner.clickRequestResume({ runId });
      if (!resumeResult?.requested || resumeResult?.confirmed !== true) {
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
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-resume-request-error:${runId}:${encryptUid}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `resume request failed for ${candidateName}: ${error.message}`,
        payload: { encryptUid, candidateName, error: error.message }
      });
    }
  }

  async #executeExchangeAction({ runId, jobKey, encryptUid, candidateName, candidateId, actionType, stats, runner }) {
    const actionTextMap = {
      exchange_phone: '换电话',
      exchange_wechat: '换微信'
    };
    const actionText = actionTextMap[actionType];
    if (!actionText) return;

    try {
      const result = await runner.clickExchangeAction({ runId, actionText });
      if (!result?.confirmed) {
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
    } catch (error) {
      stats.errors += 1;
      await this.#recordEvent(runId, {
        eventId: `followup-loop-exchange-error:${runId}:${encryptUid}:${actionType}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `${actionText} failed for ${candidateName}: ${error.message}`,
        payload: { encryptUid, candidateName, actionType, error: error.message }
      });
    }
  }

  async #requestResumeWhenReady({
    runId,
    jobKey,
    encryptUid,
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
        return false;
      }
    }

    const readyState = await this.#waitForResumeRequestEnabled({
      runId,
      runner,
      initialState: textToSend ? null : initialState
    });

    if (!readyState?.enabled) {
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
      return false;
    }

    await this.#executeResumeRequest({
      runId,
      jobKey,
      encryptUid,
      candidateName,
      candidateId,
      stats,
      runner
    });
    return true;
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

      if (state?.enabled) {
        return state;
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    return state;
  }

  #buildResumeRequestWarmupReply() {
    return '您好，方便的话也可以发我一份简历，我进一步看下。';
  }

  async #syncAllThreadMessages({ runId, jobKey, encryptUid, candidateId, candidateName, messages }) {
    if (!messages || messages.length === 0) return 0;

    let synced = 0;
    const duplicateCounters = new Map();
    const syncedAt = new Date();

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

        if (!result?.duplicated) {
          synced += 1;
        }
      } catch (error) {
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

  async #resolveCandidateId({ encryptUid }) {
    try {
      const candidate = await this.agentService.findLatestCandidateByGeekId(encryptUid);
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

  async #resetChatPageAfterCompletion({ runId, runner }) {
    try {
      await runner.navigateTo({
        runId,
        url: 'https://www.zhipin.com/web/chat/index',
        force: true
      });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `followup-loop-reset-warn:${runId}`,
        eventType: 'followup_loop_warning',
        stage: 'followup_loop',
        message: `final chat reset failed: ${error.message}`,
        payload: { error: error.message }
      });
    }
  }

  #asyncPushFollowupUpdate({ runId, jobContext, bossEncryptGeekId, sourceChannelId = '', resumePanel = null, candidateName, phone = '', wechat = '', attachment = null, scene = 'followup_update', stage = 'followup_loop' }) {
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
          resumePanel,
          candidateName,
          phone,
          wechat,
          attachment,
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
                reason: result.reason || null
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

  #asyncPushPortalContactCollected({ runId, jobContext, bossEncryptGeekId, sourceChannelId = '', resumePanel = null, candidateName, phone = '', wechat = '', stage = 'followup_loop' }) {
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
          resumePanel,
          candidateName,
          phone,
          wechat,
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

function extractJobNameShort(fullJobName) {
  if (!fullJobName) {
    return '';
  }

  const match = fullJobName.match(/^([^（(]+)/);
  return match ? match[1].trim() : fullJobName.trim();
}

const FILTER_DETAILS_SEP = '|details=';

function parseFilterErrorDetails(error) {
  if (error && error.details && typeof error.details === 'object') {
    return error.details;
  }
  const message = error?.message || '';
  const idx = message.indexOf(FILTER_DETAILS_SEP);
  if (idx === -1) return null;
  try {
    return JSON.parse(message.slice(idx + FILTER_DETAILS_SEP.length));
  } catch (_) {
    return null;
  }
}

function cleanFilterErrorMessage(error) {
  const message = error?.message || '';
  const idx = message.indexOf(FILTER_DETAILS_SEP);
  return idx === -1 ? message : message.slice(0, idx);
}

function contentHash(text) {
  return crypto.createHash('md5').update(text || '').digest('hex').slice(0, 12);
}

function normalizeContactValue(value, contactType) {
  if (value === null || value === undefined) return '';
  const raw = String(value).replace(/\s+/g, '').trim();
  if (!raw) return '';
  if (contactType === 'phone') {
    const digits = raw.replace(/\D+/g, '');
    if (digits.length >= 7 && digits.length <= 20) return digits;
    return '';
  }
  // WeChat ID: keep the raw visible token (letters/digits/hyphen/underscore), strip trailing 复制 etc.
  const cleaned = raw.replace(/复制.*$/, '').trim();
  if (!cleaned) return '';
  if (cleaned.length > 64) return cleaned.slice(0, 64);
  return cleaned;
}

function resolveThreadSourceChannelId(threadState) {
  if (!threadState || typeof threadState !== 'object') {
    return '';
  }

  const directUid = normalizeIdentifier(threadState.uid);
  if (directUid) {
    return directUid;
  }

  const threadId = normalizeIdentifier(threadState.threadId);
  if (/^\d+(?:-\d+)?$/.test(threadId)) {
    return threadId.split('-')[0];
  }

  return '';
}

function normalizeIdentifier(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

function buildThreadMessageStableId({ encryptUid, direction, msg, duplicateCounters }) {
  const domKey = typeof msg?.domKey === 'string' ? msg.domKey.trim() : '';
  if (domKey) {
    return `thread:${encryptUid}:${direction}:dom:${contentHash(domKey)}`;
  }

  // Do NOT include msg.time — it is a relative display string ("刚刚", "1分钟前")
  // that changes between reads, causing duplicate DB entries.
  const signature = `${direction}:${contentHash(msg?.text || '')}`;
  const nextCount = (duplicateCounters.get(signature) || 0) + 1;
  duplicateCounters.set(signature, nextCount);
  return `thread:${encryptUid}:${signature}:${nextCount}`;
}

function buildThreadMessageOccurredAt({ syncedAt, index, total }) {
  const baseTime = syncedAt instanceof Date ? syncedAt.getTime() : Date.now();
  const remaining = Math.max(total - index, 1);
  return new Date(baseTime - remaining * 1000).toISOString();
}

function buildVisibleThreadKey(thread) {
  if (!thread || typeof thread !== 'object') {
    return '';
  }
  if (thread.encryptUid) {
    return `uid:${thread.encryptUid}`;
  }
  if (thread.dataId) {
    return `data:${thread.dataId}`;
  }
  if (thread.name) {
    return `name:${thread.name}`;
  }
  return `idx:${thread.index ?? ''}`;
}

function buildFilterProfileEvidence(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') {
    return null;
  }

  return {
    name: normalizeString(resumePanel.name),
    gender: normalizeString(resumePanel.gender),
    // resumePanel.city 是 panel 端已用 · 切好的期望城市(最可靠);兜底再从 expect 串切。
    city: normalizeString(resumePanel.city) || extractExpectedCity(resumePanel.expect),
    age: normalizeString(resumePanel.age),
    experience: normalizeString(resumePanel.experience),
    degree: normalizeString(resumePanel.degree),
    activeTime: normalizeString(resumePanel.activeTime),
    expect: normalizeString(resumePanel.expect),
    school: extractSchoolName(resumePanel.education),
    jobChatting: normalizeString(resumePanel.jobChatting)
  };
}

// 把 chat 右栏 resume panel 拼成纯文本，喂给 4 层筛选 C/D 评估器（C 层做关键词扫，
// D 层做 LLM 精筛）。chat 阶段没有 source-loop 那种 canvas 全文，但 panel 字段已含
// 足够多关键词（工作经历 / 教育 / 期望职位 / 活跃度）支撑大多数关键词规则命中。
// 没有任何字段时返回 null，C/D 评估器会 fail-open。
function buildResumeTextFromPanel(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') return null;
  const parts = [];
  const push = (label, value) => {
    const s = normalizeString(value);
    if (s) parts.push(`${label}: ${s}`);
  };
  push('姓名', resumePanel.name);
  push('性别', resumePanel.gender);
  push('年龄', resumePanel.age);
  push('经验', resumePanel.experience);
  push('学历', resumePanel.degree);
  push('活跃度', resumePanel.activeTime);
  push('期望', resumePanel.expect);
  push('在聊岗位', resumePanel.jobChatting);
  if (Array.isArray(resumePanel.workHistory) && resumePanel.workHistory.length > 0) {
    parts.push('工作经历:');
    for (const item of resumePanel.workHistory.slice(0, 10)) {
      const s = normalizeString(item);
      if (s) parts.push('  ' + s);
    }
  }
  if (Array.isArray(resumePanel.education) && resumePanel.education.length > 0) {
    parts.push('教育经历:');
    for (const item of resumePanel.education.slice(0, 10)) {
      const s = normalizeString(item);
      if (s) parts.push('  ' + s);
    }
  }
  if (parts.length === 0) return null;
  return parts.join('\n');
}

function buildResumePanelProfile({ resumePanel, fallbackName, fallbackCity }) {
  if (!resumePanel || typeof resumePanel !== 'object') {
    return fallbackName || fallbackCity
      ? {
        name: normalizeString(fallbackName),
        city: normalizeString(fallbackCity)
      }
      : null;
  }

  const profile = buildFilterProfileEvidence(resumePanel) || {};
  return {
    ...profile,
    name: profile.name || normalizeString(fallbackName),
    city: profile.city || normalizeString(resumePanel.city) || normalizeString(fallbackCity)
  };
}

function buildFollowupCandidateMetadata({ existing, resumePanel, resumeProfile, filterGate, followupDecision }) {
  const metadata = deepMergeObjects(
    {},
    existing?.profileMetadata,
    existing?.workflowMetadata,
    { source: 'deterministic_followup_loop' }
  );

  if (resumeProfile) {
    metadata.profile = resumeProfile;
  }

  if (resumePanel && typeof resumePanel === 'object') {
    metadata.resumePanel = {
      name: normalizeString(resumePanel.name),
      gender: normalizeString(resumePanel.gender),
      age: normalizeString(resumePanel.age),
      experience: normalizeString(resumePanel.experience),
      degree: normalizeString(resumePanel.degree),
      activeTime: normalizeString(resumePanel.activeTime),
      workHistory: Array.isArray(resumePanel.workHistory) ? resumePanel.workHistory.slice(0, 10) : [],
      education: Array.isArray(resumePanel.education) ? resumePanel.education.slice(0, 10) : [],
      jobChatting: normalizeString(resumePanel.jobChatting),
      expect: normalizeString(resumePanel.expect),
      resumeReadAt: new Date().toISOString()
    };
    const sourceProfile = buildChatPanelSourceProfile(resumePanel);
    if (Object.keys(sourceProfile).length > 0
      && (!metadata.sourceProfile || metadata.sourceProfileSource === 'chat_panel')) {
      metadata.sourceProfile = sourceProfile;
      metadata.sourceProfileSource = 'chat_panel';
    }
  }

  if (filterGate) {
    metadata.filterGate = {
      definitiveMismatch: Boolean(filterGate.definitiveMismatch),
      reasons: Array.isArray(filterGate.reasons) ? filterGate.reasons : [],
      unsupportedFilters: Array.isArray(filterGate.unsupportedFilters) ? filterGate.unsupportedFilters : []
    };
  }

  if (followupDecision) {
    metadata.followupDecision = followupDecision;
  }

  return metadata;
}

function buildChatPanelSourceProfile(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') return {};
  const expected = parseExpectedPositionAndSalary(resumePanel.expect);
  const profile = {
    age: normalizeString(resumePanel.age),
    experience: normalizeString(resumePanel.experience),
    education: normalizeString(resumePanel.degree),
    gender: normalizeString(resumePanel.gender),
    city: expected.city || normalizeString(resumePanel.city),
    expectedPosition: expected.position,
    salary: expected.salary,
    activeText: normalizeString(resumePanel.activeTime),
    school: extractSchoolName(resumePanel.education),
    workHistory: normalizeTimelineRows(resumePanel.workHistory),
    eduHistory: normalizeTimelineRows(resumePanel.education)
  };
  return Object.fromEntries(
    Object.entries(profile).filter(([, value]) => {
      if (Array.isArray(value)) return value.length > 0;
      return value !== null && value !== undefined && String(value).trim() !== '';
    })
  );
}

function parseExpectedPositionAndSalary(value) {
  const text = normalizeString(value);
  if (!text) return { city: '', position: '', salary: '' };
  const parts = text.split('·').map((part) => normalizeString(part)).filter(Boolean);
  const city = parts[0] || '';
  const salaryPattern = /(?:\d+\s*-\s*\d+\s*K|\d+\s*K(?:以下|以上)?|面议)/i;
  let salary = '';
  const positionParts = [];
  for (const part of parts.slice(1)) {
    const match = part.match(salaryPattern);
    if (match && !salary) {
      salary = normalizeString(match[0]);
    }
    const position = normalizeString(part.replace(salaryPattern, ''));
    if (position) {
      positionParts.push(position);
    }
  }
  return {
    city,
    position: positionParts.join(' · '),
    salary
  };
}

function normalizeTimelineRows(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (item && typeof item === 'object') {
        return {
          time: normalizeString(item.time),
          content: normalizeString(item.content)
        };
      }
      const text = normalizeString(item);
      if (!text) return { time: '', content: '' };
      const match = text.match(/^([12]\d{3}(?:[./-]\d{1,2})?\s*(?:-|–|—|至)\s*(?:[12]\d{3}(?:[./-]\d{1,2})?|至今|现在|今)?)(?:\s+|$)(.*)$/);
      if (match) {
        return {
          time: normalizeString(match[1]),
          content: normalizeString(match[2])
        };
      }
      return { time: '', content: text };
    })
    .filter((item) => item.time || item.content);
}

function hasResumePanelContent(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') return false;
  return Boolean(
    normalizeString(resumePanel.name)
    || normalizeString(resumePanel.gender)
    || normalizeString(resumePanel.age)
    || normalizeString(resumePanel.experience)
    || normalizeString(resumePanel.degree)
    || normalizeString(resumePanel.activeTime)
    || normalizeString(resumePanel.city)
    || normalizeString(resumePanel.jobChatting)
    || normalizeString(resumePanel.expect)
    || (Array.isArray(resumePanel.workHistory) && resumePanel.workHistory.some((item) => normalizeString(item)))
    || (Array.isArray(resumePanel.education) && resumePanel.education.some((item) => normalizeString(item)))
  );
}

function evaluateRecommendFilters(filters, resumePanel) {
  if (!filters || typeof filters !== 'object') {
    return { definitiveMismatch: false, reasons: [], unsupportedFilters: [] };
  }

  const reasons = [];
  const unsupportedFilters = [];
  const profile = buildFilterProfileEvidence(resumePanel);

  if (!profile) {
    return { definitiveMismatch: false, reasons, unsupportedFilters };
  }

  const genderFilter = normalizeString(filters.gender);
  if (genderFilter && profile.gender && profile.gender !== genderFilter) {
    reasons.push('gender_mismatch');
  }

  const age = parseAge(profile.age);
  const ageMin = Number(filters.ageMin);
  const ageMax = Number(filters.ageMax);
  if (Number.isFinite(age) && Number.isFinite(ageMin) && ageMin > 16 && age < ageMin) {
    reasons.push('age_min_mismatch');
  }
  if (Number.isFinite(age) && Number.isFinite(ageMax) && ageMax < 99 && age > ageMax) {
    reasons.push('age_max_mismatch');
  }

  const degreeFilters = normalizeFilterArray(filters.degree);
  if (degreeFilters.length > 0 && profile.degree && !matchesDegreeFilters(profile.degree, degreeFilters)) {
    reasons.push('degree_mismatch');
  }

  const activityFilter = normalizeString(filters.activity);
  if (activityFilter && profile.activeTime && !matchesActivityFilter(profile.activeTime, activityFilter)) {
    reasons.push('activity_mismatch');
  }

  const salaryFilter = normalizeString(filters.salary);
  if (salaryFilter && profile.expect && !matchesSalaryFilter(profile.expect, salaryFilter)) {
    reasons.push('salary_mismatch');
  }

  // 期望工作地硬排除 —— 与寻源列表初筛(source-loop-list-prefilter)语义对齐:白名单
  // 展开成 "市本身 + 该市下辖区/县级市",候选人期望城市任一命中即算匹配(多城期望
  // "杭州 & 北京" 愿去其一即放行),全不命中才 mismatch,复聊/消红点据此点"不合适"。
  // profile.city 为空 → fail-open(不因卡片缺字段误杀,交后续 C/D + LLM 兜底)。
  // 城市来自沟通页 .position-item.expect 期望行。
  const cityWhitelist = normalizeFilterArray(filters.expectCityWhitelist);
  if (cityWhitelist.length > 0 && profile.city && !cityHitsWhitelist(profile.city, cityWhitelist)) {
    reasons.push('city_mismatch');
  }

  for (const key of FOLLOWUP_UNSUPPORTED_FILTER_KEYS) {
    if (hasMeaningfulFilterValue(filters[key])) {
      unsupportedFilters.push(key);
    }
  }

  return {
    definitiveMismatch: reasons.length > 0,
    reasons,
    unsupportedFilters
  };
}

function normalizeFilterArray(value) {
  return Array.isArray(value)
    ? value.map(normalizeString).filter(Boolean).filter((item) => item !== '不限')
    : [];
}

function hasMeaningfulFilterValue(value) {
  if (Array.isArray(value)) {
    return value.some((item) => normalizeString(item) && normalizeString(item) !== '不限');
  }

  return Boolean(normalizeString(value) && normalizeString(value) !== '不限');
}

function normalizeString(value) {
  return String(value || '').trim();
}

function matchesDegreeFilters(actualDegree, degreeFilters) {
  return degreeFilters.some((filterValue) => matchesDegreeFilter(actualDegree, filterValue));
}

function matchesDegreeFilter(actualDegree, filterValue) {
  const actual = normalizeString(actualDegree);
  const filter = normalizeString(filterValue);
  if (!actual || !filter || filter === '不限') {
    return true;
  }
  if (actual === filter) {
    return true;
  }

  if (filter === '中专/中技') {
    return actual === '中专' || actual === '中技' || actual === '中专/中技';
  }
  if (filter === '初中及以下') {
    return ['初中及以下', '初中', '小学', '大专以下'].includes(actual);
  }

  return filter.split(/[、/]/).map(normalizeString).filter(Boolean).includes(actual);
}

function parseAge(text) {
  const match = normalizeString(text).match(/(\d{2})岁/);
  return match ? Number(match[1]) : Number.NaN;
}

function matchesActivityFilter(activeTime, filterValue) {
  const actualRank = ACTIVITY_RANKS.get(normalizeString(activeTime));
  const filterRank = ACTIVITY_RANKS.get(normalizeString(filterValue));
  if (!actualRank || !filterRank) {
    return true;
  }
  return actualRank <= filterRank;
}

function matchesSalaryFilter(expectText, filterValue) {
  const actual = parseSalaryRange(expectText);
  const filter = parseSalaryRange(filterValue);
  if (!actual || !filter) {
    return true;
  }

  return actual.min <= filter.max && actual.max >= filter.min;
}

function parseSalaryRange(text) {
  const normalized = normalizeString(text).toUpperCase();
  if (!normalized) {
    return null;
  }

  const rangeMatch = normalized.match(SALARY_RANGE_PATTERN);
  if (rangeMatch) {
    const [, min, max] = rangeMatch;
    return { min: Number(min), max: Number(max) };
  }

  const belowMatch = normalized.match(SALARY_BELOW_PATTERN);
  if (belowMatch) {
    const [, max] = belowMatch;
    return { min: 0, max: Number(max) };
  }

  const aboveMatch = normalized.match(SALARY_ABOVE_PATTERN);
  if (aboveMatch) {
    const [, min] = aboveMatch;
    return { min: Number(min), max: Number.MAX_SAFE_INTEGER };
  }

  return null;
}

function extractExpectedCity(expectText) {
  const normalized = normalizeString(expectText);
  if (!normalized) {
    return '';
  }

  // 期望行实测形如 "北京 · AI产品经理 30-50K",城市是首段。按空白或 · 切,兼容
  // "北京·xxx"(无空格)写法 —— city 现在参与硬排除,误切=误杀,切法要稳。
  return normalized.split(/[\s·•]+/)[0] || '';
}

// 解析岗位配置的自动发图触发条件(sourcing_customization.followupImageSendTriggers)。
// SQLite 读回是 JSON 字符串;未配置(undefined/null/解析失败)沿用历史默认 phone/wechat;
// 显式空数组表示用户关闭了所有触发条件。
function resolveFollowupImageSendTriggers(jobContext) {
  let customization = jobContext?.sourcing_customization ?? jobContext?.sourcingCustomization ?? null;
  if (typeof customization === 'string') {
    try {
      customization = JSON.parse(customization);
    } catch (_) {
      customization = null;
    }
  }
  const triggers = customization?.followupImageSendTriggers;
  if (!Array.isArray(triggers)) return ['phone', 'wechat'];
  return triggers.filter((t) => t === 'resume' || t === 'phone' || t === 'wechat');
}

function localDateKey(referenceDate = new Date()) {
  const yyyy = referenceDate.getFullYear();
  const mm = String(referenceDate.getMonth() + 1).padStart(2, '0');
  const dd = String(referenceDate.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function extractSchoolName(educationItems) {
  const items = Array.isArray(educationItems) ? educationItems : [];
  for (const item of items) {
    const normalized = normalizeString(item);
    if (!normalized) {
      continue;
    }

    const tokens = normalized.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (/\d{4}-\d{4}|\d{4}-至今|\d{4}/.test(token)) {
        continue;
      }
      if (['博士', '硕士', '本科', '大专', '高中', '中专', '中技', '初中'].includes(token)) {
        continue;
      }
      return token;
    }
  }

  return '';
}

function deepMergeObjects(...values) {
  const result = {};

  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      continue;
    }

    for (const [key, fieldValue] of Object.entries(value)) {
      if (Array.isArray(fieldValue)) {
        result[key] = fieldValue.slice();
        continue;
      }

      if (fieldValue && typeof fieldValue === 'object') {
        result[key] = deepMergeObjects(result[key], fieldValue);
        continue;
      }

      result[key] = fieldValue;
    }
  }

  return result;
}

// 解析 LLM 返回。新流程下只关心 replyText / reason / requirementEvidence;
// 老 fixture(含 action 字段)仍能被解析,action 字段保留但在新主路径里被忽略 ——
// 仅 #decideRechatReply 仍可能产生 action 形式的输出。
function parseChatDecision(raw) {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    const decision = JSON.parse(cleaned);
    const action = String(decision.action || '').toLowerCase();
    const replyText = String(decision.replyText || '');
    return {
      action: ['reply', 'request_resume', 'skip'].includes(action) ? action : 'reply',
      replyText,
      reason: String(decision.reason || ''),
      requirementEvidence: normalizeRequirementEvidence(decision.requirementEvidence),
      // 回复规则判定的「无需回复」标签:为 true 时调用方直接跳过该候选人。
      noReplyNeeded: decision.noReplyNeeded === true
    };
  } catch (error) {
    return { action: 'reply', replyText: '', reason: `parse_failed:${error.message}`, requirementEvidence: [], noReplyNeeded: false };
  }
}

function normalizeRequirementEvidence(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => normalizeString(item))
    .filter(Boolean)
    .slice(0, 3);
}

function parseLastTimeDaysAgo(lastTimeText) {
  const text = normalizeString(lastTimeText);
  if (!text) return -1;

  // Time like "21:26" or "12:03" = today
  if (/^\d{1,2}:\d{2}$/.test(text)) return 0;

  // "昨天" = yesterday
  if (text === '昨天') return 1;

  // "MM月DD日" format like "04月13日"
  const dateMatch = text.match(/^(\d{1,2})月(\d{1,2})日$/);
  if (dateMatch) {
    const month = parseInt(dateMatch[1], 10);
    const day = parseInt(dateMatch[2], 10);
    const now = new Date();
    const year = now.getFullYear();
    const targetDate = new Date(year, month - 1, day);
    const today = new Date(year, now.getMonth(), now.getDate());
    const diffMs = today.getTime() - targetDate.getTime();
    const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
    // Handle year boundary: if target date is in the future, it was last year
    return diffDays >= 0 ? diffDays : diffDays + 365;
  }

  return -1;
}

function hasConsecutiveUnrepliedMessages(messages, threshold = 3) {
  if (!Array.isArray(messages) || messages.length === 0) return false;

  let consecutiveOutbound = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === 'me') {
      consecutiveOutbound += 1;
    } else {
      break;
    }
  }

  return consecutiveOutbound >= threshold;
}

function buildLlmEvaluationMessage({ action, candidateName, reason, requirementEvidence }) {
  const evidence = Array.isArray(requirementEvidence) ? requirementEvidence.filter(Boolean) : [];
  const basisText = evidence.length > 0 ? ` 依据: ${evidence.join('；')}` : '';
  return `LLM ${action}: ${candidateName} ${reason}${basisText}`.trim();
}

function countConsecutiveOutbound(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === 'me') {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

function hasCandidateInboundMessage(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const from = normalizeString(message?.from);
    if (!from || from === 'me') return false;
    return !['system', '系统', 'boss'].includes(from.toLowerCase());
  });
}

function findLastOutboundMessage(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === 'me') return messages[i];
  }
  return null;
}

function isWithinActiveMinutes(startMinute, endMinute) {
  const now = new Date();
  const minuteOfDay = now.getHours() * 60 + now.getMinutes();
  return minuteOfDay >= startMinute && minuteOfDay < endMinute;
}

function formatMinuteRange(startMinute, endMinute) {
  const fmt = (m) => {
    const h = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    return `${h}:${mm}`;
  };
  return `${fmt(startMinute)}-${fmt(endMinute)}`;
}

function isRequiredInfoCollected(collectedInfo, requiredInfo, logic) {
  if (!Array.isArray(requiredInfo) || requiredInfo.length === 0) return false;
  if (logic === 'all') {
    return requiredInfo.every((key) => Boolean(collectedInfo[key]));
  }
  return requiredInfo.some((key) => Boolean(collectedInfo[key]));
}

function getMissingRequiredInfo(collectedInfo, requiredInfo) {
  if (!Array.isArray(requiredInfo)) return [];
  return requiredInfo.filter((key) => !collectedInfo[key]);
}

// 把 interactionTypes 映射成对应的"线索 key",用于 rechat 判定"配置要追的
// 线索是否都已收齐"。返回去重后的 [resume?, phone?, wechat?] 子集。
function interactionTypesToRequiredInfo(interactionTypes) {
  const map = {
    request_resume: 'resume',
    exchange_phone: 'phone',
    exchange_wechat: 'wechat'
  };
  const seen = new Set();
  const result = [];
  for (const t of Array.isArray(interactionTypes) ? interactionTypes : []) {
    const key = map[t];
    if (key && !seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  return result;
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
