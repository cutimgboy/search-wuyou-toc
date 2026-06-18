if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = require('ws');
}

const { createApp } = require('./app');
const { hasTocLlmConfig } = require('./services/llm-config');
const { config } = require('./config');
const { pool } = require('./db/pool');
const { ensureDatabaseSchema } = require('./db/init');
const { isSqlitePool } = require('./db/sqlite-pool');
const { DashboardService } = require('./services/dashboard-service');
const { QuotaService } = require('./services/quota-service');
const { JobService } = require('./services/job-service');
const { CandidateService } = require('./services/candidate-service');
const { AgentService } = require('./services/agent-service');
const { AuthService } = require('./services/auth-service');
const { SchedulerService, computeNextTickDelayMs } = require('./services/scheduler-service');
const { PlanService } = require('./services/plan-service');
const { PlanDispatcherService } = require('./services/plan-dispatcher-service');
const { TaskLock } = require('./services/task-lock');
const { BossCliRunner } = require('./services/boss-cli-runner');
const { BossContextStore } = require('./services/boss-context-store');
const { RunOrchestrator } = require('./services/run-orchestrator');
const { DeterministicContextService } = require('./services/deterministic-context-service');
const { SourceLoopService } = require('./services/source-loop-service');
const { FollowupLoopService } = require('./services/followup-loop-service');
const { ReconcileLoopService } = require('./services/reconcile-loop-service');
const { LlmEvaluator } = require('./services/llm-evaluator');
const { BrowserInstanceManager } = require('./services/browser-instance-manager');
const { BrowserHealthTracker } = require('./services/browser-health-tracker');
const { ChromeLauncher } = require('./services/chrome-launcher');
const { cdpFetch } = require('./services/cdp-fetch');
const { TocBrowserReadinessService } = require('./services/toc-browser-readiness-service');
const { buildBrowserStartupTargets } = require('./services/browser-startup-plan');
const { ComputeUsePushService } = require('./services/compute-use-push-service');
const { PortalIngestPushService } = require('./services/portal-ingest-push-service');
const { DiagnosticsService } = require('./services/diagnostics-service');
const { BossAuthStateService } = require('./services/boss-auth-state-service');
const { RuntimeStateService } = require('./services/runtime-state-service');
const { FollowupImageService } = require('./services/followup-image-service');
const { TocAutomationService } = require('./services/toc-automation-service');
const { createSecureSettingsCodec } = require('./services/secure-settings-codec');
const { upsertTocPushSettingsFromConfig } = require('./services/toc-push-settings-store');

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

async function getDbConfig(key) {
  try {
    const result = await pool.query('select value from system_config where key = $1', [key]);
    const value = result.rows[0]?.value || null;
    return settingsCodec && typeof settingsCodec.decrypt === 'function'
      ? settingsCodec.decrypt(key, value)
      : value;
  } catch { return null; }
}

function createLlmEvaluator({ apiBase, apiKey, model }) {
  if (!apiBase || !apiKey || !model) {
    return null;
  }

  return new LlmEvaluator({ apiBase, apiKey, model });
}

let _llmEvaluator = createLlmEvaluator({
  apiBase: config.llmApiBase,
  apiKey: config.llmApiKey,
  model: config.llmModel
});

async function getLlmEvaluator() {
  if (_llmEvaluator) return _llmEvaluator;
  const apiBase = await getDbConfig('llm_api_base');
  const apiKey = await getDbConfig('llm_api_key');
  const model = await getDbConfig('llm_model');
  _llmEvaluator = createLlmEvaluator({ apiBase, apiKey, model });
  return _llmEvaluator;
}

function resetLlmEvaluator() { _llmEvaluator = null; }

function parseStoredSettingValue(key, value) {
  let decoded = value;
  try {
    decoded = value == null ? null : JSON.parse(value);
  } catch (_error) {
    decoded = value;
  }
  return settingsCodec && typeof settingsCodec.decrypt === 'function'
    ? settingsCodec.decrypt(key, decoded)
    : decoded;
}

function normalizeDbBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function normalizeDbNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

async function getTocPushSettings() {
  if (!isSqlitePool(pool)) return {};
  const keys = [
    'data_upload_enabled',
    'compute_use_push_enabled',
    'compute_use_push_api_base',
    'compute_use_push_path',
    'compute_use_push_authorization',
    'compute_use_push_tenant_uid',
    'compute_use_push_member_uid',
    'compute_use_push_user_uid',
    'compute_use_push_member_data_scope',
    'compute_use_push_timeout_ms',
    'portal_ingest_push_enabled',
    'portal_ingest_push_api_base',
    'portal_ingest_push_host',
    'portal_ingest_push_events_path',
    'portal_ingest_push_authorization',
    'portal_ingest_push_tenant_code',
    'portal_ingest_push_timeout_ms'
  ];
  const result = await pool.query(
    `select key, value from app_settings where key in (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    keys
  );
  return Object.fromEntries(result.rows.map((row) => [row.key, parseStoredSettingValue(row.key, row.value)]));
}

async function reloadTocPushSettings() {
  if (!isSqlitePool(pool)) return;
  const saved = await getTocPushSettings();
  const uploadEnabled = normalizeDbBoolean(
    saved.data_upload_enabled,
    false
  );
  computeUsePushService.configure({
    enabled: uploadEnabled && normalizeDbBoolean(saved.compute_use_push_enabled, config.computeUsePushEnabled),
    apiBase: saved.compute_use_push_api_base || config.computeUsePushApiBase,
    path: saved.compute_use_push_path || config.computeUsePushPath,
    authorization: saved.compute_use_push_authorization || config.computeUsePushAuthorization,
    tenantUid: saved.compute_use_push_tenant_uid || config.computeUsePushTenantUid,
    memberUid: saved.compute_use_push_member_uid || config.computeUsePushMemberUid,
    userUid: saved.compute_use_push_user_uid || config.computeUsePushUserUid,
    memberDataScope: saved.compute_use_push_member_data_scope || config.computeUsePushMemberDataScope,
    timeoutMs: normalizeDbNumber(saved.compute_use_push_timeout_ms, config.computeUsePushTimeoutMs)
  });
  portalIngestPushService.configure({
    enabled: uploadEnabled && normalizeDbBoolean(saved.portal_ingest_push_enabled, config.portalIngestPushEnabled),
    apiBase: saved.portal_ingest_push_api_base || config.portalIngestPushApiBase,
    eventsPath: saved.portal_ingest_push_events_path || config.portalIngestPushEventsPath,
    authorization: saved.portal_ingest_push_authorization || config.portalIngestPushAuthorization,
    tenantCode: saved.portal_ingest_push_tenant_code || config.portalIngestPushTenantCode,
    host: saved.portal_ingest_push_host || config.portalIngestPushHost,
    timeoutMs: normalizeDbNumber(saved.portal_ingest_push_timeout_ms, config.portalIngestPushTimeoutMs)
  });
}

const llmEvaluatorProxy = {
  async evaluateCandidate(...args) {
    const evaluator = await getLlmEvaluator();
    if (!evaluator) throw new Error('LLM 未配置，请在系统设置中配置 LLM 接口');
    return evaluator.evaluateCandidate(...args);
  },
  async chat(...args) {
    const evaluator = await getLlmEvaluator();
    if (!evaluator) throw new Error('LLM 未配置');
    return evaluator.chat(...args);
  }
};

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

const app = createApp({
  services: {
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
  },
  config,
  pool
});

const port = config.port;

// Build the Chrome proxy configuration for a specific browser instance.
// We use a fixed SOCKS5 proxy (fail-closed) rather than PAC (fail-open) —
// Chrome's implicit PAC fallback to DIRECT would otherwise leak the cloud
// server's IP to Boss when the tunnel is down.
async function buildProxyConfig(instanceId) {
  if (!tunnelService) return null;
  try {
    return await tunnelService.getProxyConfigForBrowserInstance(instanceId);
  } catch { return null; }
}

// Expose for admin restart endpoint.
global.__buildProxyConfig = buildProxyConfig;

// Track health-check backoff per instance so a single mis-configured instance
// (e.g. debug_port points at a Chrome holding a different profile) can't
// flood the log every 15s. The admin restart endpoint clears the state to
// give a fresh start after manual intervention.
const healthTracker = new BrowserHealthTracker();
global.__clearHealthBackoff = (id) => healthTracker.reset(id);

// Remember the proxy config signature each Chrome was launched with. When it
// drifts (bind/unbind tunnel, enable/disable tunnel), the running Chrome is
// still using its old --proxy-server from its command line, so we must
// restart it to pick up the new routing.
const launchedProxySignatures = new Map();
function proxySignature(cfg) {
  if (!cfg) return 'direct';
  return `${cfg.server}|${cfg.bypass || ''}`;
}

async function ensureBrowserInstances() {
  let instances = [];
  try {
    const result = await pool.query(`
      select bi.id, bi.cdp_endpoint, bi.user_data_dir, bi.download_dir,
             bi.debug_port, bi.host, bi.instance_name
      from browser_instances bi
      join boss_accounts ba on ba.id = bi.boss_account_id
      where ba.status = 'active'
      order by bi.id
    `);
    instances = result.rows;
  } catch (err) {
    console.log(`[startup] browser_instances query failed (table may not exist yet): ${err.message}`);
  }

  const targets = buildBrowserStartupTargets({
    globalTarget: {
      cdpEndpoint: config.bossCdpEndpoint,
      userDataDir: config.chromeUserDataDir,
      downloadDir: config.chromeDownloadDir
    },
    instances
  });

  if (instances.length === 0) {
    console.log('[startup] No browser instances configured in database, using global config fallback');
  } else {
    console.log(`[startup] Checking ${instances.length} browser instance(s) from database`);
  }

  for (const instance of targets) {
    const isGlobal = instance.kind === 'global';
    const label = isGlobal ? 'global config fallback' : (instance.instance_name || `instance#${instance.id}`);
    const proxyConfig = isGlobal ? null : await buildProxyConfig(instance.id);
    if (proxyConfig) {
      console.log(`[startup] ${label}: routing via tunnel ${proxyConfig.server} (bypass=${proxyConfig.bypass})`);
    }
    const launcher = new ChromeLauncher({
      cdpEndpoint: instance.cdp_endpoint,
      chromePath: config.chromePath,
      userDataDir: instance.user_data_dir,
      downloadDir: instance.download_dir,
      proxyServer: proxyConfig?.server || null,
      proxyBypassList: proxyConfig?.bypass || null
    });

    try {
      const { alreadyRunning } = await launcher.ensureRunning();
      if (!isGlobal) {
        const wantSig = proxySignature(proxyConfig);
        const haveSig = launchedProxySignatures.get(instance.id) || 'direct';
        // If Chrome was already running from a previous process, its command-line
        // --proxy-server may be stale. Force a restart when it disagrees.
        if (alreadyRunning && wantSig !== haveSig) {
          console.log(`[startup] ${label}: proxy changed (was ${haveSig} -> ${wantSig}), restarting Chrome`);
          await launcher.restart();
        }
        launchedProxySignatures.set(instance.id, wantSig);
        await pool.query(
          "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
          [instance.id]
        );
      }
      console.log(`[startup] ${label} (${instance.cdp_endpoint}): ${alreadyRunning ? 'already running' : 'started'}`);
    } catch (err) {
      if (!isGlobal) {
        await pool.query(
          "update browser_instances set status = 'offline', updated_at = now() where id = $1",
          [instance.id]
        );
      }
      console.error(`[startup] ${label} (${instance.cdp_endpoint}): failed - ${err.message}`);
    }
  }
}

const HEALTH_CHECK_INTERVAL_MS = 15_000;
let tocPlanTicker = null;

function startTocPlanTicker() {
  if (tocPlanTicker || !tocAutomationService || !sourceLoopService) return;
  // 反 BOSS 风控:用 setTimeout 自递归 + jitter 取代固定 setInterval。
  // setInterval 的相位被进程启动时刻锁死(进程在 :17 秒起,tick 永远落在每分钟 :17),
  // 会让 slot 起跑吸附到固定的秒;base±jitter 抖动后每拍触发时刻随机散开。
  const baseMs = Math.max(5_000, Number(config.tocPlanTickIntervalMs) || 60_000);
  const jitterMs = Math.max(0, Number(config.tocPlanTickJitterMs) || 0);
  const tick = () => {
    tocAutomationService.tick(new Date()).catch((err) => {
      console.error(`[toc-plan] tick failed: ${err.message}`);
    });
  };
  const scheduleNext = () => {
    const delay = computeNextTickDelayMs({ baseMs, jitterMs });
    tocPlanTicker = setTimeout(() => {
      tick();
      scheduleNext();
    }, delay);
  };
  tick();
  scheduleNext();
  console.log(`[toc-plan] SQLite plan ticker ~${baseMs / 1000}s ±${jitterMs / 1000}s`);
}

async function checkBrowserInstancesHealth() {
  try {
    const result = await pool.query(`
      select bi.id, bi.cdp_endpoint, bi.user_data_dir, bi.download_dir,
             bi.instance_name, bi.status
      from browser_instances bi
      join boss_accounts ba on ba.id = bi.boss_account_id
      where ba.status = 'active'
      order by bi.id
    `);

    for (const instance of result.rows) {
      const label = instance.instance_name || `instance#${instance.id}`;
      const proxyConfig = await buildProxyConfig(instance.id);
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir,
        proxyServer: proxyConfig?.server || null,
        proxyBypassList: proxyConfig?.bypass || null
      });

      const running = await launcher.isRunning();
      const wantSig = proxySignature(proxyConfig);
      const haveSig = launchedProxySignatures.get(instance.id) || 'direct';
      if (running) {
        if (wantSig !== haveSig && instance.status !== 'busy') {
          if (config.chromeAutoStart) {
            console.warn(`[health] ${label}: proxy drift detected (running with ${haveSig}, should be ${wantSig}), restarting Chrome`);
            try {
              await launcher.restart();
              launchedProxySignatures.set(instance.id, wantSig);
              await pool.query(
                "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
                [instance.id]
              );
              console.log(`[health] ${label}: restarted to apply new proxy (${wantSig})`);
            } catch (err) {
              console.error(`[health] ${label}: restart for proxy change failed - ${err.message}`);
            }
            continue;
          }

          console.warn(`[health] ${label}: proxy drift detected (running with ${haveSig}, should be ${wantSig}), but CHROME_AUTO_START=false; external browser restart skipped`);
        }
        if (healthTracker.recordSuccess(instance.id)) {
          console.log(`[health] ${label}: back online`);
        } else if (instance.status === 'offline' || instance.status === 'permanently_offline') {
          console.log(`[health] ${label}: back online`);
        }
        await pool.query(
          "update browser_instances set status = case when status = 'busy' then 'busy' else 'idle' end, last_seen_at = now(), updated_at = now() where id = $1",
          [instance.id]
        );
      } else {
        if (!healthTracker.shouldAttempt(instance.id)) {
          if (healthTracker.consumePermanentNotification(instance.id)) {
            const reason = healthTracker.getReason(instance.id) || 'unknown';
            console.error(`[health] ${label}: paused auto-restart after repeated failures (last error: ${reason}). Use the admin page to clear the state once the config is fixed.`);
            await pool.query(
              "update browser_instances set status = 'permanently_offline', updated_at = now() where id = $1",
              [instance.id]
            );
          }
          continue;
        }

        if (!config.chromeAutoStart) {
          const reason = `external browser offline at ${instance.cdp_endpoint}; CHROME_AUTO_START=false so container auto-restart is disabled`;
          healthTracker.recordFailure(instance.id, reason);
          await pool.query(
            "update browser_instances set status = 'offline', updated_at = now() where id = $1",
            [instance.id]
          );
          console.warn(`[health] ${label} (${instance.cdp_endpoint}): offline; external browser mode, skip container restart`);
          continue;
        }

        console.warn(`[health] ${label} (${instance.cdp_endpoint}): offline, restarting...`);
        try {
          await launcher.ensureRunning();
          launchedProxySignatures.set(instance.id, wantSig);
          healthTracker.recordSuccess(instance.id);
          await pool.query(
            "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
            [instance.id]
          );
          console.log(`[health] ${label}: restarted`);
        } catch (err) {
          healthTracker.recordFailure(instance.id, err.message);
          await pool.query(
            "update browser_instances set status = 'offline', updated_at = now() where id = $1",
            [instance.id]
          );
          console.error(`[health] ${label}: restart failed - ${err.message}`);
        }
      }
    }
  } catch (err) {
    console.error(`[health] browser health check failed: ${err.message}`);
  }
}

async function start() {
  await ensureDatabaseSchema(pool);
  await upsertTocPushSettingsFromConfig({ pool, config, settingsCodec });
  await reloadTocPushSettings();

  if (tunnelService) {
    try {
      await tunnelService.reconcile();
    } catch (err) {
      console.log(`[startup] tunnel reconcile skipped: ${err.message}`);
    }
  }

  if (config.chromeAutoStart) {
    try {
      await ensureBrowserInstances();
    } catch (err) {
      console.error(`[startup] Browser instances check failed: ${err.message}`);
    }
  }

  const httpServer = app.listen(port, () => {
    console.log(`search-boss listening on ${port}`);
    if (isSqlitePool(pool)) {
      console.log('[startup] TOC SQLite mode: legacy scheduler/browser health ticker disabled');
      startTocPlanTicker();
    } else {
      schedulerService.startTicker();
      setInterval(() => checkBrowserInstancesHealth(), HEALTH_CHECK_INTERVAL_MS);
      console.log(`[health] Browser health check every ${HEALTH_CHECK_INTERVAL_MS / 1000}s`);
    }
  });

  if (tunnelService) {
    tunnelService.attachTo(httpServer, { path: '/tunnel/ws' });
    console.log(`[tunnel] ws upgrade endpoint ready at /tunnel/ws`);
  }
}

start();
