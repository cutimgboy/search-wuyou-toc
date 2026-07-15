const path = require('node:path');
const os = require('node:os');
const { resolveRuntimeEnv } = require('./runtime-env');
const { resolveRiskProfile, BATCH_HARD_CAP_CEIL } = require('./services/risk-profile');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BOSS_CLI_SESSION_DIR = path.join(REPO_ROOT, 'tmp');

function buildConfig(env = process.env) {
  const missing = [];
  const databaseUrl = readRequiredEnv(env, 'DATABASE_URL', missing);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  // 成组风控档位:默认 legacy。legacy 保持间隔/批量/日回撤与现网一致,但非周期疲劳微休息
  // 默认开(本特性目标=默认发货,故 legacy 行为并非与上线前字节级等价)。RiskPacer 恒运行,
  // 档位只调参数不作开关;显式 SOURCE_CANDIDATE_DELAY_* / SOURCE_FATIGUE_BREAK_ENABLED 仍可逐项覆盖。
  const riskProfile = resolveRiskProfile(
    readOptionalEnv(env, 'BOSS_RISK_PROFILE') || readOptionalEnv(env, 'TOC_RISK_PROFILE') || 'legacy'
  );
  // 日目标回撤:先解析出实际 pullback。minRatio 未显式配时默认取 (1 - pullback)——否则
  // minRatio=1 会在 computeDailyTargetCount 的 max(minRatio, 1 - unit*pullback) 里把 pullback 吃干净
  // (空转)。legacy pullback=0 → minRatio=1 与现网一致;standard/conservative 才真正压日目标。
  const dailyTargetPullbackRatio = readNumberEnv(env, 'TOC_DAILY_TARGET_PULLBACK_RATIO', riskProfile.tocDailyTargetPullbackRatio);
  // 批量硬上限:env 覆盖也 clamp 到 [1,8](与档位 custom 同边界),杜绝误配 env 越过"宁可欠配"上限。
  const batchHardCapRaw = Number(readOptionalEnv(env, 'TOC_SOURCE_BATCH_HARD_CAP') || riskProfile.sourceBatchHardCap);
  const sourceBatchHardCap = Number.isFinite(batchHardCapRaw) && batchHardCapRaw > 0
    ? Math.min(BATCH_HARD_CAP_CEIL, Math.floor(batchHardCapRaw))
    : riskProfile.sourceBatchHardCap;

  return {
    riskProfile: riskProfile.riskProfile,
    port: Number(env.PORT || 3000),
    host: readOptionalEnv(env, 'HOST') || '127.0.0.1',
    databaseUrl,
    tocDeviceId: readOptionalEnv(env, 'TOC_DEVICE_ID'),
    // 跨账号同构打散用的"安装级稳定熵":优先用显式 TOC_DEVICE_ID,回落主机名。
    // 喂给 warm-up/日目标/跳过日/复聊上限的确定性种子,让多盒子不再同分钟起跑。
    deviceEntropy: readOptionalEnv(env, 'TOC_DEVICE_ID') || os.hostname() || '',
    productVersion: readOptionalEnv(env, 'APP_VERSION'),
    updateChannel: readOptionalEnv(env, 'UPDATE_CHANNEL') || 'stable',
    updateCheckUrl: readOptionalEnv(env, 'UPDATE_CHECK_URL'),
    selfUpgradeEnabled: readBooleanEnv(env, 'SELF_UPGRADE_ENABLED', false),
    electronUpdateBridgeUrl: readOptionalEnv(env, 'TOC_ELECTRON_UPDATE_BRIDGE_URL'),
    electronUpdateBridgeToken: readOptionalEnv(env, 'TOC_ELECTRON_UPDATE_BRIDGE_TOKEN'),
    nativeAutomationBridgeUrl: readOptionalEnv(env, 'TOC_NATIVE_AUTOMATION_BRIDGE_URL'),
    nativeAutomationBridgeToken: readOptionalEnv(env, 'TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN'),
    bossCdpEndpoint: readOptionalEnv(env, 'BOSS_CDP_ENDPOINT') || 'http://127.0.0.1:9222',
    bossInputGuard: readBooleanEnv(env, 'BOSS_INPUT_GUARD', true),
    bossCdpTargetUrlPrefix:
      readOptionalEnv(env, 'BOSS_CDP_TARGET_URL_PREFIX') || 'https://www.zhipin.com/',
    bossCliSessionDir: readOptionalEnv(env, 'BOSS_CLI_SESSION_DIR') || DEFAULT_BOSS_CLI_SESSION_DIR,
    bossCliEnabled: readBooleanEnv(env, 'BOSS_CLI_ENABLED', false),
    chromeAutoStart: readBooleanEnv(env, 'CHROME_AUTO_START', false),
    chromePath: readOptionalEnv(env, 'CHROME_PATH'),
    chromeUserDataDir: readOptionalEnv(env, 'CHROME_USER_DATA_DIR'),
    chromeDownloadDir: readOptionalEnv(env, 'CHROME_DOWNLOAD_DIR'),
    sourceLoopEnabled: readBooleanEnv(env, 'SOURCE_LOOP_ENABLED', false),
    sourceLoopTargetCount: Number(readOptionalEnv(env, 'SOURCE_LOOP_TARGET_COUNT') || 3),
    sourceLoopMaxSkips: Number(readOptionalEnv(env, 'SOURCE_LOOP_MAX_SKIPS') || 200),
    sourceLoopConsecutiveSkipsLimit: Number(readOptionalEnv(env, 'SOURCE_LOOP_CONSECUTIVE_SKIPS_LIMIT') || 25),
    tocPlanTickIntervalMs: readNumberEnv(env, 'TOC_PLAN_TICK_INTERVAL_MS', 60_000),
    // 反 BOSS 风控:toC plan ticker 节拍抖动,消除 setInterval 固定相位(否则起跑吸附每分钟固定秒)。
    tocPlanTickJitterMs: readNumberEnv(env, 'TOC_PLAN_TICK_JITTER_MS', 20_000),
    // BOSS 职位列表自动同步:默认关闭,避免后台固定周期触达 BOSS;显式配置 >0 后启用。
    tocJobSyncIntervalMs: readNumberEnv(env, 'TOC_JOB_SYNC_INTERVAL_MS', 0),
    // 轻量红点 watcher:工作窗口内空闲时只读 .menu-chat-badge,发现红点后按人类节奏 drain。
    // 检测回到秒级(5-12s)以支撑“上班时段秒回”;是否秒回由下方 humanize 模型按 idle+时段决定。
    tocInboxWatcherEnabled: readBooleanEnv(env, 'TOC_INBOX_WATCHER_ENABLED', true),
    tocInboxWatcherIntervalMinMs: readNumberEnv(env, 'TOC_INBOX_WATCHER_INTERVAL_MIN_MS', 5_000),
    tocInboxWatcherIntervalMaxMs: readNumberEnv(env, 'TOC_INBOX_WATCHER_INTERVAL_MAX_MS', 12_000),
    // 反 BOSS 风控(对标网招精灵):发现红点后按 idle+时段决定秒回还是插几十秒罚站,模拟
    // “上班盯屏秒回、下班/午休慢半拍”。档位写死对标竞品,此处仅总开关(关=发现即回)。
    tocInboxReplyHumanizeEnabled: readBooleanEnv(env, 'TOC_INBOX_REPLY_HUMANIZE_ENABLED', true),
    // 消红点后给寻源一个保护窗口:自动 drain 完成后,watcher 在该窗口内不再立刻抢回沟通页,
    // 让 plan tick 有机会回到候选人列表并至少推进一段 source。0 = 关闭。
    tocSourceProtectionAfterDrainMs: readNumberEnv(env, 'TOC_SOURCE_PROTECTION_AFTER_DRAIN_MS', 2 * 60_000),
    // C端自动化保险:active run 超过该时长无更新则回收；单个 loop 超过该时长则超时失败并释放浏览器。
    tocActiveRunStaleMs: readNumberEnv(env, 'TOC_ACTIVE_RUN_STALE_MS', 30 * 60_000),
    tocRunTimeoutMs: readNumberEnv(env, 'TOC_RUN_TIMEOUT_MS', 30 * 60_000),
    // C端自动化保险:run 仍在但长时间没有 loop heartbeat/progress 时,主动 abort 并释放浏览器。
    // 区别于总运行超时:这是“卡住/被拦截/页面不推进”的 no-progress watchdog。0 = 关闭。
    tocRunNoProgressTimeoutMs: readNumberEnv(env, 'TOC_RUN_NO_PROGRESS_TIMEOUT_MS', 10 * 60_000),
    // 单步 dispatcher:每 tick 至多起一条有界 source run 并 await,职位严格按 position 串行轮转
    // (消除旧未 await 长循环的职位横跳)。默认开;显式 TOC_SINGLE_STEP_DISPATCH=0/false 一键回退旧路径。
    tocSingleStepDispatch: readBooleanEnv(env, 'TOC_SINGLE_STEP_DISPATCH', true),
    // slot 起跑 warm-up 偏移(分钟):当天首个 slot 在 [first_min, first_max] 内随机延后(模拟上班
    // 热身),后续 slot 在 [0, subsequent_max] 内延后。偏移按 (slotId, 当天) 确定性派生,跨天散开。
    tocSlotWarmupFirstMinMinutes: readNumberEnv(env, 'TOC_SLOT_WARMUP_FIRST_MIN_MINUTES', 5),
    tocSlotWarmupFirstMaxMinutes: readNumberEnv(env, 'TOC_SLOT_WARMUP_FIRST_MAX_MINUTES', 25),
    tocSlotWarmupSubsequentMaxMinutes: readNumberEnv(env, 'TOC_SLOT_WARMUP_SUBSEQUENT_MAX_MINUTES', 8),
    // 每日目标量:默认不随机缩减,周末与工作日同配额;如需降频,可通过 env 显式配置。
    // 日目标回撤 + 单 run 批量硬上限:默认走档位(legacy=0/8=现网不变),显式 env 仍可覆盖。
    tocDailyTargetPullbackRatio: dailyTargetPullbackRatio,
    tocSourceBatchHardCap: sourceBatchHardCap,
    tocDailyTargetMinRatio: readNumberEnv(env, 'TOC_DAILY_TARGET_MIN_RATIO', Math.max(0, 1 - dailyTargetPullbackRatio)),
    tocDailyTargetWeekendRatio: readNumberEnv(env, 'TOC_DAILY_TARGET_WEEKEND_RATIO', 1),
    tocDailyTargetWeekendSkipRatio: readNumberEnv(env, 'TOC_DAILY_TARGET_WEEKEND_SKIP_RATIO', 0),
    // C端 source run 内的红点让位检查:每成功打 [min,max] 个招呼后随机检查一次未读红点。
    tocInboxPreemptGreetIntervalMin: readNumberEnv(env, 'TOC_INBOX_PREEMPT_GREET_INTERVAL_MIN', 1),
    tocInboxPreemptGreetIntervalMax: readNumberEnv(env, 'TOC_INBOX_PREEMPT_GREET_INTERVAL_MAX', 3),
    // C端自动消红点安全批量:避免 100+ 红点时集中高频清理触发 BOSS 风控；手动消红点仍按用户传入值。
    tocAutoInboxDrainLimit: readNumberEnv(env, 'TOC_AUTO_INBOX_DRAIN_LIMIT', 8),
    followupLoopMaxThreads: Number(readOptionalEnv(env, 'FOLLOWUP_LOOP_MAX_THREADS') || 3),
    periodicInboxDrainIntervalMs: resolvePeriodicInboxDrainIntervalMs(env),
    // 反 BOSS 风控节奏抖动：scheduler tick 默认 60s±20s，drain 间隔默认 60-120s。
    // 抖动只散开节拍，不放慢业务速度（下限仍是基础 interval）。
    schedulerTickIntervalMs: readNumberEnv(env, 'SCHEDULER_TICK_INTERVAL_MS', 60_000),
    schedulerTickJitterMs: readNumberEnv(env, 'SCHEDULER_TICK_JITTER_MS', 20_000),
    periodicInboxDrainIntervalJitterMs: readNumberEnv(env, 'PERIODIC_INBOX_DRAIN_INTERVAL_JITTER_MS', 60_000),
    // C 端周期消红点上界:due 随机落在 [interval, maxInterval],默认 1-15 分钟。jitter 仅 B 端 dispatcher 使用。
    periodicInboxDrainMaxIntervalMs: resolvePeriodicInboxDrainMaxIntervalMs(env),
    // 周期消红点盲跑失效保护:peek 干净读到 0 时跳过 drain,但距上次真起 drain 超过此间隔
    // 仍盲跑一次(防 badge 选择器烂掉式持续假阴性)。默认 1h;0 = 每次 due 都盲跑(旧行为)。
    periodicInboxDrainFailsafeIntervalMs: readNumberEnv(env, 'PERIODIC_INBOX_DRAIN_FAILSAFE_INTERVAL_MS', 60 * 60_000),
    followupImageRoot: readOptionalEnv(env, 'FOLLOWUP_IMAGE_ROOT'),
    diagnosticRoot: readOptionalEnv(env, 'DIAGNOSTIC_ROOT'),
    // Electron 打包后 repo 根在 app.asar 内只读,简历必须落到 userData 注入的可写目录。
    resumesRoot: readOptionalEnv(env, 'RESUMES_ROOT'),
    followupImageMaxBytes: readOptionalEnv(env, 'FOLLOWUP_IMAGE_MAX_BYTES') || '8mb',
    loopDelayMin: Number(readOptionalEnv(env, 'LOOP_DELAY_MIN') || 4000),
    loopDelayMax: Number(readOptionalEnv(env, 'LOOP_DELAY_MAX') || 10000),
    // 求简历后附件快速出现的短轮询:与 thread 间拟人停顿解耦,避免调小 LOOP_DELAY_* 时
    // 静默改变简历复查语义。成功点求简历后的无信号轻探测默认 1 次;已有附件/consent 信号时最多轮询 8 次。
    followupResumeRequestAttachmentPollIntervalMs: readNumberEnv(env, 'FOLLOWUP_RESUME_REQUEST_ATTACHMENT_POLL_INTERVAL_MS', 750),
    followupResumeRequestAttachmentPollAttempts: readNumberEnv(env, 'FOLLOWUP_RESUME_REQUEST_ATTACHMENT_POLL_ATTEMPTS', 8),
    followupResumeRequestAttachmentProbeAttempts: readNumberEnv(env, 'FOLLOWUP_RESUME_REQUEST_ATTACHMENT_PROBE_ATTEMPTS', 1),
    followupActiveThreadLeaveSweepSettleMs: readNumberEnv(env, 'FOLLOWUP_ACTIVE_THREAD_LEAVE_SWEEP_SETTLE_MS', 750),
    // 拟人停顿/落点微抖总开关,与延迟配置【解耦】。默认 ON。原先耦合到 max(delay)>=2000ms
    // 阈值,导致运营调小延迟提速时会【静默】关闭全部人性化停顿——单个 env 即可引爆的高危
    // 脆性。现独立成显式开关:HUMANIZE_JITTER_ENABLED=0 才关闭,且降级可见。
    humanizeJitterEnabled: readBooleanEnv(env, 'HUMANIZE_JITTER_ENABLED', true),
    // 会话级疲劳微休息总开关(对标对方项目 microBreak,但改成非周期、概率驱动)。
    // 默认开:长会话不隔一会儿"离开一下"本身也是机器特征,提供运营 kill-switch。
    sourceFatigueBreakEnabled: readBooleanEnv(env, 'SOURCE_FATIGUE_BREAK_ENABLED', riskProfile.fatigueBreakEnabled),
    // 复聊日上限 + 个体确定性抖动:实际上限 = base*(1 - unit*ratio),unit 按 (deviceEntropy,
    // 日期) 派生,消除"全站每天精确停在整数 50"的横向指纹(打招呼侧已有 ±15% 回撤)。
    rechatMaxPerDay: readNumberEnv(env, 'RECHAT_MAX_PER_DAY', 50),
    rechatMaxPerDayJitterRatio: readNumberEnv(env, 'RECHAT_MAX_PER_DAY_JITTER_RATIO', 0.15),
    // source 寻源专用节奏；显著低于 followup 是因为详情读全文已经天然产生 1-3s/段的滚动节奏，
    // 不需要再叠 4-10s 候选间停顿。要做平台兼容时回落到 LOOP_DELAY_*。
    sourceCandidateDelayMin: Number(readOptionalEnv(env, 'SOURCE_CANDIDATE_DELAY_MIN') || riskProfile.candidateDelayMin),
    sourceCandidateDelayMax: Number(readOptionalEnv(env, 'SOURCE_CANDIDATE_DELAY_MAX') || riskProfile.candidateDelayMax),
    workHoursStart: readNumberEnv(env, 'WORK_HOURS_START'),
    workHoursEnd: readNumberEnv(env, 'WORK_HOURS_END'),
    llmApiBase: readOptionalEnv(env, 'LLM_API_BASE'),
    llmApiKey: readOptionalEnv(env, 'LLM_API_KEY'),
    llmModel: readOptionalEnv(env, 'LLM_MODEL'),
    computeUsePushEnabled: readBooleanEnv(env, 'COMPUTE_USE_PUSH_ENABLED', false),
    computeUsePushApiBase: readOptionalEnv(env, 'COMPUTE_USE_PUSH_API_BASE'),
    computeUsePushPath: readOptionalEnv(env, 'COMPUTE_USE_PUSH_PATH') || '/api/boss/capture/compute_use',
    computeUsePushAuthorization: readOptionalEnv(env, 'COMPUTE_USE_PUSH_AUTHORIZATION'),
    computeUsePushTenantUid: readOptionalEnv(env, 'COMPUTE_USE_PUSH_TENANT_UID'),
    computeUsePushMemberUid: readOptionalEnv(env, 'COMPUTE_USE_PUSH_MEMBER_UID'),
    computeUsePushUserUid: readOptionalEnv(env, 'COMPUTE_USE_PUSH_USER_UID'),
    computeUsePushMemberDataScope: readOptionalEnv(env, 'COMPUTE_USE_PUSH_MEMBER_DATA_SCOPE'),
    computeUsePushTimeoutMs: readNumberEnv(env, 'COMPUTE_USE_PUSH_TIMEOUT_MS', 10_000),
    // Portal ingest 推送(/open/sourcing-events 单 endpoint),与智聊 compute_use 并行可独立开关。
    // greet_sent/contact_collected/resume_downloaded 都走 sourcing-events;portal 收到
    // contact_collected + 含联系方式时自动 fanout 到 intake 建档,不需要单独推 /open/applications。
    portalIngestPushEnabled: readBooleanEnv(env, 'PORTAL_INGEST_PUSH_ENABLED', false),
    portalIngestPushApiBase: readOptionalEnv(env, 'PORTAL_INGEST_PUSH_API_BASE'),
    portalIngestPushEventsPath:
      readOptionalEnv(env, 'PORTAL_INGEST_PUSH_EVENTS_PATH') || '/open/sourcing-events',
    portalIngestPushAuthorization: readOptionalEnv(env, 'PORTAL_INGEST_PUSH_AUTHORIZATION'),
    portalIngestPushTenantCode: readOptionalEnv(env, 'PORTAL_INGEST_PUSH_TENANT_CODE'),
    // IP 直连网关时透传的 HTTP Host 头(虚拟主机路由用),如 baicai.resultscloud.com。
    portalIngestPushHost: readOptionalEnv(env, 'PORTAL_INGEST_PUSH_HOST'),
    portalIngestPushTimeoutMs: readNumberEnv(env, 'PORTAL_INGEST_PUSH_TIMEOUT_MS', 10_000)
  };
}

function resolvePeriodicInboxDrainIntervalMs(env) {
  const explicitMs = readNumberEnv(env, 'PERIODIC_INBOX_DRAIN_INTERVAL_MS');
  if (Number.isFinite(explicitMs)) {
    return Math.max(0, explicitMs);
  }

  const minutes = readNumberEnv(env, 'PERIODIC_INBOX_DRAIN_INTERVAL_MINUTES', 1);
  return Math.max(0, minutes * 60_000);
}

function resolvePeriodicInboxDrainMaxIntervalMs(env) {
  const explicitMs = readNumberEnv(env, 'PERIODIC_INBOX_DRAIN_MAX_INTERVAL_MS');
  if (Number.isFinite(explicitMs)) {
    return Math.max(0, explicitMs);
  }

  const minutes = readNumberEnv(env, 'PERIODIC_INBOX_DRAIN_MAX_INTERVAL_MINUTES', 15);
  return Math.max(0, minutes * 60_000);
}

function readRequiredEnv(env, key, missing) {
  const value = readOptionalEnv(env, key);

  if (!value) {
    missing.push(key);
  }

  return value;
}

function readOptionalEnv(env, key) {
  const value = env[key];

  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function readBooleanEnv(env, key, defaultValue) {
  const value = readOptionalEnv(env, key);

  if (value === null) {
    return defaultValue;
  }

  return /^(1|true|yes|on)$/i.test(value);
}

function readNumberEnv(env, key, defaultValue = null) {
  const value = readOptionalEnv(env, key);

  if (value === null) {
    return defaultValue;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function loadConfig({ env = process.env, envFilePath } = {}) {
  return buildConfig(resolveRuntimeEnv({ env, envFilePath }));
}

let _cachedConfig = null;

function getCachedConfig() {
  if (!_cachedConfig) {
    _cachedConfig = loadConfig();
  }
  return _cachedConfig;
}

function reloadConfig() {
  _cachedConfig = loadConfig();
  return _cachedConfig;
}

const config = new Proxy(
  {},
  {
    get(_target, property) {
      return getCachedConfig()[property];
    },
    ownKeys() {
      return Reflect.ownKeys(getCachedConfig());
    },
    getOwnPropertyDescriptor() {
      return {
        enumerable: true,
        configurable: true
      };
    }
  }
);

module.exports = {
  buildConfig,
  loadConfig,
  reloadConfig,
  config
};
