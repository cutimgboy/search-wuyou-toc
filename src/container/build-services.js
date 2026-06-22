const { DashboardService } = require('../services/dashboard-service');
const { JobService } = require('../services/job-service');
const { CandidateService } = require('../services/candidate-service');
const { AgentService } = require('../services/agent-service');
const { AuthService } = require('../services/auth-service');
const { SchedulerService } = require('../services/scheduler-service');
const { PlanService } = require('../services/plan-service');
const { TaskLock } = require('../services/task-lock');
const { BossCliRunner } = require('../services/boss-cli-runner');
const { BossContextStore } = require('../services/boss-context-store');
const { RunOrchestrator } = require('../services/run-orchestrator');
const { DeterministicContextService } = require('../services/deterministic-context-service');
const { SourceLoopService } = require('../services/source-loop-service');
const { FollowupLoopService } = require('../services/followup-loop-service');
const { BrowserInstanceManager } = require('../services/browser-instance-manager');
const { ComputeUsePushService } = require('../services/compute-use-push-service');
const { PortalIngestPushService } = require('../services/portal-ingest-push-service');
const { BossAuthStateService } = require('../services/boss-auth-state-service');
const { RuntimeStateService } = require('../services/runtime-state-service');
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
  fallbackRunner: bossCliRunner
});
const bossContextStore = config.bossCliEnabled
  ? new BossContextStore({ contextDir: config.bossCliSessionDir })
  : null;

const agentService = new AgentService({ pool, bossCliRunner, bossContextStore, browserInstanceManager });
agentService.deterministicContextService = new DeterministicContextService({
  bossCliRunner,
  bossContextStore,
  getJobContext: (jobKey) => agentService._getJobNanobotContext(jobKey),
  recordRunEvent: (payload) => agentService.recordRunEvent(payload)
});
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

const bossAuthStateService = new BossAuthStateService({ pool });
const followupImageService = new FollowupImageService({ pool, rootDir: config.followupImageRoot });

const sourceLoopService = (config.sourceLoopEnabled && bossCliRunner)
  ? new SourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: llmEvaluatorProxy,
    computeUsePushService,
    portalIngestPushService,
    bossAuthStateService,
    targetCount: config.sourceLoopTargetCount,
    maxSkips: config.sourceLoopMaxSkips,
    consecutiveSkipsLimit: config.sourceLoopConsecutiveSkipsLimit,
    candidateDelayMin: config.sourceCandidateDelayMin,
    candidateDelayMax: config.sourceCandidateDelayMax,
    humanizeJitterEnabled: config.humanizeJitterEnabled,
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
    followupImageService,
    maxThreads: config.followupLoopMaxThreads,
    threadDelayMin: config.loopDelayMin,
    threadDelayMax: config.loopDelayMax,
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
const dashboardService = new DashboardService({ pool, bossCliRunner, browserInstanceManager });
const runtimeStateService = new RuntimeStateService({ pool });
const schedulerService = new SchedulerService({ pool });
const jobService = new JobService({ pool, agentService });
agentService.jobService = jobService;
const tocBrowserReadinessService = new TocBrowserReadinessService({ pool, config, fetchCdp: cdpFetch });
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
  // 调度层 LLM 硬门槛:未配 AI 评分时 tick 整体跳过,避免裸跑空转浪费 BOSS 权益。
  llmConfigChecker: () => hasTocLlmConfig({ pool, config, settingsCodec }),
  // 反风控节奏:slot 起跑 warm-up 偏移 + 周期消红点随机 due,抹平整点/固定周期机器特征。
  periodicInboxDrainIntervalMs: config.periodicInboxDrainIntervalMs,
  periodicInboxDrainMaxIntervalMs: config.periodicInboxDrainMaxIntervalMs,
  // 跨盒子同构打散:warm-up/日目标/跳过日的确定性种子加这份安装级熵。
  deviceEntropy: config.deviceEntropy,
  slotWarmup: {
    firstMinMinutes: config.tocSlotWarmupFirstMinMinutes,
    firstMaxMinutes: config.tocSlotWarmupFirstMaxMinutes,
    subsequentMaxMinutes: config.tocSlotWarmupSubsequentMaxMinutes
  },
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
  runTimeoutMs: config.tocRunTimeoutMs
});

const services = {
    auth: new AuthService({ pool }),
    dashboard: dashboardService,
    jobs: jobService,
    candidates: new CandidateService({ pool }),
    agent: agentService,
    scheduler: schedulerService,
    plan: planService,
    taskLock,
    bossAuthState: bossAuthStateService,
    bossCliRunner,
    browserReadiness: tocBrowserReadinessService,
    runtimeState: runtimeStateService,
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
