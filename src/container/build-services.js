const { DashboardService } = require('../services/dashboard-service');
const { QuotaService } = require('../services/quota-service');
const { JobService } = require('../services/job-service');
const { CandidateService } = require('../services/candidate-service');
const { AgentService } = require('../services/agent-service');
const { AuthService } = require('../services/auth-service');
const { SchedulerService } = require('../services/scheduler-service');
const { PlanService } = require('../services/plan-service');
const { PlanDispatcherService } = require('../services/plan-dispatcher-service');
const { TaskLock } = require('../services/task-lock');
const { BossCliRunner } = require('../services/boss-cli-runner');
const { BossContextStore } = require('../services/boss-context-store');
const { RunOrchestrator } = require('../services/run-orchestrator');
const { DeterministicContextService } = require('../services/deterministic-context-service');
const { SourceLoopService } = require('../services/source-loop-service');
const { FollowupLoopService } = require('../services/followup-loop-service');
const { ReconcileLoopService } = require('../services/reconcile-loop-service');
const { BrowserInstanceManager } = require('../services/browser-instance-manager');
const { ComputeUsePushService } = require('../services/compute-use-push-service');
const { PortalIngestPushService } = require('../services/portal-ingest-push-service');
const { DiagnosticsService } = require('../services/diagnostics-service');
const { BossAuthStateService } = require('../services/boss-auth-state-service');
const { RuntimeStateService } = require('../services/runtime-state-service');
const { FollowupImageService } = require('../services/followup-image-service');
const { TocAutomationService } = require('../services/toc-automation-service');
const { createSecureSettingsCodec } = require('../services/secure-settings-codec');
const { createLlmEvaluatorProvider } = require('../services/llm-evaluator-provider');
const { TocBrowserReadinessService } = require('../services/toc-browser-readiness-service');
const { cdpFetch } = require('../services/cdp-fetch');
const { isSqlitePool } = require('../db/sqlite-pool');
const { hasTocLlmConfig } = require('../services/llm-config');
const { reloadTocPushSettings: applyTocPushSettings } = require('../services/cloud-push/toc-push-config-resolver');

// 组合根:实例化全部服务并返回 services + boot/start 所需引用(P6 从 server.js 抽出)。
// 服务实例化顺序敏感(agentService 先于 jobService 回注、dashboard 先于 quota、dispatcher 注入等),逐字保持。
function buildServices({ config, pool }) {
// Tunnel subsystem is lazy-required only when explicitly enabled, so the
// module can be safely stripped from customer delivery images.
function loadTunnelService() {
  try {
    return require('./services/tunnel-service').TunnelService;
  } catch (err) {
    console.log(`[startup] tunnel subsystem module not available: ${err.message}`);
    return null;
  }
}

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

// 末段查漏补缺：BossCliRunner 在,就实例化。Plan dispatcher 末段补打完成后驱动这个
// service 把当日新交换的简历/手机/微信回填数据库。空依赖时 dispatcher 自动退回
// 直接 markSlotRunCompleted —— 不会因此 break 已有 plan v3 流程。
const reconcileLoopService = bossCliRunner
  ? new ReconcileLoopService({
    bossCliRunner,
    agentService,
    pool,
    resumesRoot: config.resumesRoot
  })
  : null;

const taskLock = new TaskLock();

let tunnelService = null;
if (config.enableTunnelSubsystem) {
  const TunnelServiceCtor = loadTunnelService();
  if (TunnelServiceCtor) {
    tunnelService = new TunnelServiceCtor({ pool });
    console.log('[startup] tunnel subsystem enabled (ENABLE_TUNNEL_SUBSYSTEM=true)');
  }
} else {
  console.log('[startup] tunnel subsystem disabled (default)');
}

const planService = new PlanService({ pool });
// dashboardService 先于 planDispatcher 实例化，让 quotaService 能注入。
// quotaService 包装 dashboardService.syncRecruitData 并加 retry-then-skip。
const dashboardService = new DashboardService({ pool, bossCliRunner, browserInstanceManager });
const quotaService = new QuotaService({ pool, dashboardService });
// PIP 三态 / read-only PIP 查看的运行态。dispatcher 注入 → tickForHr 在 paused
// 或 pip_upserting 时直接 return false。
const runtimeStateService = new RuntimeStateService({ pool });
const planDispatcher = new PlanDispatcherService({
  pool,
  planService,
  agentService,
  sourceLoopService,
  followupLoopService,
  reconcileLoopService,
  taskLock,
  quotaService,
  runtimeStateService,
  hrConcurrency: config.planDispatcherHrConcurrency,
  periodicInboxDrainIntervalMs: config.periodicInboxDrainIntervalMs,
  periodicInboxDrainIntervalJitterMs: config.periodicInboxDrainIntervalJitterMs
});
const schedulerService = new SchedulerService({
  pool,
  agentService,
  sourceLoopService,
  followupLoopService,
  taskLock,
  browserInstanceManager,
  tunnelService,
  bossAuthStateService,
  planService,
  planDispatcher,
  tickIntervalMs: config.schedulerTickIntervalMs,
  tickJitterMs: config.schedulerTickJitterMs
});
const jobService = new JobService({ pool, agentService });
agentService.jobService = jobService;
const tocBrowserReadinessService = isSqlitePool(pool)
  ? new TocBrowserReadinessService({ pool, config, fetchCdp: cdpFetch })
  : null;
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
    quota: quotaService,
    jobs: jobService,
    candidates: new CandidateService({ pool }),
    agent: agentService,
    scheduler: schedulerService,
    plan: planService,
    taskLock,
    tunnel: tunnelService,
    diagnostics: new DiagnosticsService({ pool }),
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
    tunnelService,
    tocAutomationService,
    sourceLoopService,
    schedulerService,
    settingsCodec,
    reloadTocPushSettings
  };
}

module.exports = { buildServices };
