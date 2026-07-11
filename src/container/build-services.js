const { JobService } = require('../services/job-service');
const { CandidateService } = require('../services/candidate-service');
const { AgentService } = require('../services/agent-service');
const { SchedulerService } = require('../services/scheduler-service');
const { PlanService } = require('../services/plan-service');
const { TaskLock } = require('../services/task-lock');
const { BossCliRunner } = require('../services/boss-cli-runner');
const { RunOrchestrator } = require('../services/run-orchestrator');
const { SourceLoopService } = require('../services/source-loop-service');
const { FollowupLoopService } = require('../services/followup-loop-service');
const { BrowserInstanceManager } = require('../services/browser-instance-manager');
const { ComputeUsePushService } = require('../services/compute-use-push-service');
const { PortalIngestPushService } = require('../services/portal-ingest-push-service');
const { BossAuthStateService } = require('../services/boss-auth-state-service');
const { AccountSafetyService } = require('../services/account-safety-service');
const { RuntimeStateService } = require('../services/runtime-state-service');
const { HomeReportService } = require('../services/home-report-service');
const { FollowupImageService } = require('../services/followup-image-service');
const { TocAutomationService } = require('../services/toc-automation-service');
const { createSecureSettingsCodec } = require('../services/secure-settings-codec');
const { createLlmEvaluatorProvider } = require('../services/llm-evaluator-provider');
const { TocBrowserReadinessService } = require('../services/toc-browser-readiness-service');
const { cdpFetch } = require('../services/cdp-fetch');
const { hasTocLlmConfig } = require('../services/llm-config');
const { reloadTocPushSettings: applyTocPushSettings } = require('../services/cloud-push/toc-push-config-resolver');

// 组合根:实例化全部服务并返回 services + boot/start 所需引用(P6 从 server.js 抽出)。
// 服务实例化顺序敏感(agentService 先于 jobService 回注、dashboard 先于 quota、dispatcher 注入等),逐字保持。
function buildServices({ config, pool }) {

const bossCliRunner = config.bossCliEnabled
  ? new BossCliRunner()
  : null;
const settingsCodec = createSecureSettingsCodec();

const browserInstanceManager = new BrowserInstanceManager({
  pool,
  // 仅用于默认账号 #1 的 browser_instances 行尚未初始化的冷启动兜底;其它账号无实例直接抛 no_idle。
  fallbackRunner: bossCliRunner,
  // 各账号独立 CLI 会话目录根:BOSS_CLI_SESSION_DIR=<root>/<accountId>,两账号 CLI 会话不串。
  sessionDirRoot: config.bossCliSessionDir
});
const agentService = new AgentService({ pool, bossCliRunner, browserInstanceManager });
agentService.runOrchestrator = new RunOrchestrator({ agentService });

const { resetLlmEvaluator, llmEvaluatorProxy } = createLlmEvaluatorProvider({ pool, config, settingsCodec });

function reloadTocPushSettings() {
  return applyTocPushSettings({
    pool,
    config,
    settingsCodec,
    computeUsePushService,
    portalIngestPushService
  });
}

const computeUsePushService = new ComputeUsePushService({
  enabled: config.computeUsePushEnabled,
  apiBase: config.computeUsePushApiBase,
  path: config.computeUsePushPath,
  authorization: config.computeUsePushAuthorization,
  tenantUid: config.computeUsePushTenantUid,
  memberUid: config.computeUsePushMemberUid,
  userUid: config.computeUsePushUserUid,
  memberDataScope: config.computeUsePushMemberDataScope,
  timeoutMs: config.computeUsePushTimeoutMs
});

const portalIngestPushService = new PortalIngestPushService({
  enabled: config.portalIngestPushEnabled,
  apiBase: config.portalIngestPushApiBase,
  eventsPath: config.portalIngestPushEventsPath,
  authorization: config.portalIngestPushAuthorization,
  tenantCode: config.portalIngestPushTenantCode,
  host: config.portalIngestPushHost,
  timeoutMs: config.portalIngestPushTimeoutMs
});

const bossAuthStateService = new BossAuthStateService();
const accountSafetyService = new AccountSafetyService({ pool });
const followupImageService = new FollowupImageService({ pool, rootDir: config.followupImageRoot });

const sourceLoopService = (config.sourceLoopEnabled && bossCliRunner)
  ? new SourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: llmEvaluatorProxy,
    computeUsePushService,
    portalIngestPushService,
    bossAuthStateService,
    accountSafetyService,
    targetCount: config.sourceLoopTargetCount,
    maxSkips: config.sourceLoopMaxSkips,
    consecutiveSkipsLimit: config.sourceLoopConsecutiveSkipsLimit,
    candidateDelayMin: config.sourceCandidateDelayMin,
    candidateDelayMax: config.sourceCandidateDelayMax,
    humanizeJitterEnabled: config.humanizeJitterEnabled,
    fatigueBreakEnabled: config.sourceFatigueBreakEnabled,
    diagnosticRoot: config.diagnosticRoot
  })
  : null;

const followupLoopService = (config.sourceLoopEnabled && bossCliRunner)
  ? new FollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: llmEvaluatorProxy,
    computeUsePushService,
    portalIngestPushService,
    bossAuthStateService,
    accountSafetyService,
    followupImageService,
    maxThreads: config.followupLoopMaxThreads,
    threadDelayMin: config.loopDelayMin,
    threadDelayMax: config.loopDelayMax,
    resumeRequestAttachmentPollIntervalMs: config.followupResumeRequestAttachmentPollIntervalMs,
    resumeRequestAttachmentPollAttempts: config.followupResumeRequestAttachmentPollAttempts,
    resumeRequestAttachmentProbeAttempts: config.followupResumeRequestAttachmentProbeAttempts,
    activeThreadLeaveSweepSettleMs: config.followupActiveThreadLeaveSweepSettleMs,
    humanizeJitterEnabled: config.humanizeJitterEnabled,
    deviceEntropy: config.deviceEntropy,
    rechatMaxPerDay: config.rechatMaxPerDay,
    rechatMaxPerDayJitterRatio: config.rechatMaxPerDayJitterRatio,
    resumesRoot: config.resumesRoot,
    diagnosticRoot: config.diagnosticRoot
  })
  : null;

const taskLock = new TaskLock();

const planService = new PlanService({ pool });
const runtimeStateService = new RuntimeStateService({ pool });
const schedulerService = new SchedulerService({ pool });
const jobService = new JobService({ pool, agentService, taskLock, accountSafetyService });
agentService.jobService = jobService;
const tocBrowserReadinessService = new TocBrowserReadinessService({
  pool,
  config,
  fetchCdp: cdpFetch,
  accountSafetyService,
  taskLock
});
const tocAutomationService = new TocAutomationService({
  pool,
  agentService,
  jobService,
  planService,
  runtimeStateService,
  taskLock,
  sourceLoopService,
  followupLoopService,
  bossCliRunner,
  browserReadiness: tocBrowserReadinessService,
  accountSafetyService,
  // 调度层 LLM 硬门槛:未配 AI 评分时 tick 整体跳过,避免裸跑空转浪费 BOSS 权益。
  llmConfigChecker: () => hasTocLlmConfig({ pool, config, settingsCodec }),
  // 反风控节奏:slot 起跑 warm-up 偏移 + 周期消红点随机 due,抹平整点/固定周期机器特征。
  periodicInboxDrainIntervalMs: config.periodicInboxDrainIntervalMs,
  periodicInboxDrainMaxIntervalMs: config.periodicInboxDrainMaxIntervalMs,
  periodicInboxDrainFailsafeIntervalMs: config.periodicInboxDrainFailsafeIntervalMs,
  // 反风控(对标网招精灵):红点 watcher 发现红点后按 idle+时段决定秒回还是插几十秒罚站。
  inboxReplyHumanizeEnabled: config.tocInboxReplyHumanizeEnabled,
  // 消红点后短时间内不让 watcher 继续抢回沟通页,给 source tick 一个回到候选列表的窗口。
  sourceProtectionAfterDrainMs: config.tocSourceProtectionAfterDrainMs,
  // 跨盒子同构打散:warm-up/日目标/跳过日的确定性种子加这份安装级熵。
  deviceEntropy: config.deviceEntropy,
  slotWarmup: {
    firstMinMinutes: config.tocSlotWarmupFirstMinMinutes,
    firstMaxMinutes: config.tocSlotWarmupFirstMaxMinutes,
    subsequentMaxMinutes: config.tocSlotWarmupSubsequentMaxMinutes
  },
  sourceBatchHardCap: config.tocSourceBatchHardCap,
  dailyTargetJitter: {
    pullbackRatio: config.tocDailyTargetPullbackRatio,
    minRatio: config.tocDailyTargetMinRatio,
    weekendRatio: config.tocDailyTargetWeekendRatio,
    weekendSkipRatio: config.tocDailyTargetWeekendSkipRatio
  },
  inboxPreemptGreetIntervalMin: config.tocInboxPreemptGreetIntervalMin,
  inboxPreemptGreetIntervalMax: config.tocInboxPreemptGreetIntervalMax,
  autoInboxDrainLimit: config.tocAutoInboxDrainLimit,
  activeRunStaleMs: config.tocActiveRunStaleMs,
  runTimeoutMs: config.tocRunTimeoutMs,
  runNoProgressTimeoutMs: config.tocRunNoProgressTimeoutMs,
  singleStepDispatch: config.tocSingleStepDispatch
});

// 首页工作台只读聚合(report-timeline/byjob/agent-status + 45s 探活缓存);
// 共享 planService/runtimeStateService 实例,cdpFetch 与 accounts 探活同源。
const homeReportService = new HomeReportService({
  pool,
  planService,
  runtimeStateService,
  cdpFetch
});

const services = {
    jobs: jobService,
    candidates: new CandidateService({ pool, planService }),
    agent: agentService,
    scheduler: schedulerService,
    plan: planService,
    taskLock,
    bossAuthState: bossAuthStateService,
    accountSafety: accountSafetyService,
    bossCliRunner,
    browserReadiness: tocBrowserReadinessService,
    runtimeState: runtimeStateService,
    homeReport: homeReportService,
    followupImageService,
    tocAutomation: tocAutomationService,
    settingsCodec,
    onLlmSettingsChanged: resetLlmEvaluator,
    onTocSettingsChanged: reloadTocPushSettings
};

  return {
    services,
    tocAutomationService,
    sourceLoopService,
    settingsCodec,
    reloadTocPushSettings
  };
}

module.exports = { buildServices };
