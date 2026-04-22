if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = require('ws');
}

const { createApp } = require('./app');
const { config } = require('./config');
const { pool } = require('./db/pool');
const { DashboardService } = require('./services/dashboard-service');
const { JobService } = require('./services/job-service');
const { CandidateService } = require('./services/candidate-service');
const { AgentService } = require('./services/agent-service');
const { AuthService } = require('./services/auth-service');
const { SchedulerService } = require('./services/scheduler-service');
const { TaskLock } = require('./services/task-lock');
const { NanobotRunner } = require('./services/nanobot-runner');
const { BossCliRunner } = require('./services/boss-cli-runner');
const { BossContextStore } = require('./services/boss-context-store');
const { RunOrchestrator } = require('./services/run-orchestrator');
const { DeterministicContextService } = require('./services/deterministic-context-service');
const { SourceLoopService } = require('./services/source-loop-service');
const { FollowupLoopService } = require('./services/followup-loop-service');
const { LlmEvaluator } = require('./services/llm-evaluator');
const { BrowserInstanceManager } = require('./services/browser-instance-manager');
const { ChromeLauncher } = require('./services/chrome-launcher');
const { ComputeUsePushService } = require('./services/compute-use-push-service');
const { TunnelService } = require('./services/tunnel-service');

const nanobotRunner = config.nanobotConfigPath
  ? new NanobotRunner({ configPath: config.nanobotConfigPath })
  : null;

const bossCliRunner = config.bossCliEnabled
  ? new BossCliRunner()
  : null;

const browserInstanceManager = new BrowserInstanceManager({
  pool,
  fallbackRunner: bossCliRunner
});
const bossContextStore = config.bossCliEnabled
  ? new BossContextStore({ contextDir: config.bossCliSessionDir })
  : null;

const agentService = new AgentService({ pool, nanobotRunner, bossCliRunner, bossContextStore, browserInstanceManager });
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
    return result.rows[0]?.value || null;
  } catch { return null; }
}

let _llmEvaluator = config.llmApiKey
  ? new LlmEvaluator({
    apiBase: config.llmApiBase,
    apiKey: config.llmApiKey,
    model: config.llmModel
  })
  : null;

async function getLlmEvaluator() {
  if (_llmEvaluator) return _llmEvaluator;
  const apiKey = await getDbConfig('llm_api_key');
  if (!apiKey) return null;
  const apiBase = (await getDbConfig('llm_api_base')) || 'https://www.openclaudecode.cn/v1';
  const model = (await getDbConfig('llm_model')) || 'gpt-5.4';
  _llmEvaluator = new LlmEvaluator({ apiBase, apiKey, model });
  return _llmEvaluator;
}

function resetLlmEvaluator() { _llmEvaluator = null; }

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

const sourceLoopService = (config.sourceLoopEnabled && bossCliRunner)
  ? new SourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: llmEvaluatorProxy,
    computeUsePushService,
    targetCount: config.sourceLoopTargetCount,
    candidateDelayMin: config.loopDelayMin,
    candidateDelayMax: config.loopDelayMax
  })
  : null;

const followupLoopService = (config.sourceLoopEnabled && bossCliRunner)
  ? new FollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: llmEvaluatorProxy,
    computeUsePushService,
    maxThreads: config.followupLoopMaxThreads,
    threadDelayMin: config.loopDelayMin,
    threadDelayMax: config.loopDelayMax
  })
  : null;

const taskLock = new TaskLock();
const tunnelService = new TunnelService({ pool });
const schedulerService = new SchedulerService({
  pool,
  agentService,
  sourceLoopService,
  followupLoopService,
  taskLock,
  browserInstanceManager,
  tunnelService
});
const jobService = new JobService({ pool, agentService });
agentService.jobService = jobService;

const app = createApp({
  services: {
    auth: new AuthService({ pool }),
    dashboard: new DashboardService({ pool, bossCliRunner, browserInstanceManager }),
    jobs: jobService,
    candidates: new CandidateService({ pool }),
    agent: agentService,
    scheduler: schedulerService,
    taskLock,
    tunnel: tunnelService
  },
  config,
  pool
});

const port = config.port;

async function buildProxyPacUrl(instanceId) {
  try {
    const t = await tunnelService.getTunnelForBrowserInstance(instanceId);
    if (!t || !t.localPort) return null;
    return `http://127.0.0.1:${config.port}/tunnel/pac/browser-${instanceId}.pac`;
  } catch { return null; }
}

// Expose to the rest of the app (admin restart endpoint needs this so it can
// relaunch Chrome with the correct --proxy-pac-url).
global.__buildProxyPacUrl = buildProxyPacUrl;

// Remember the PAC URL each Chrome was launched with. When the PAC URL
// changes (binding/unbinding a tunnel, enabling/disabling it), the running
// Chrome is still using the old --proxy-pac-url from its command line, so
// we must restart it to pick up the new routing. Otherwise the browser
// silently keeps using the previous state — either no proxy (IP leak) or
// a stale proxy.
const launchedPacUrls = new Map();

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

  if (instances.length === 0) {
    console.log('[startup] No browser instances configured in database, using global config fallback');
    const launcher = new ChromeLauncher({
      cdpEndpoint: config.bossCdpEndpoint,
      chromePath: config.chromePath,
      userDataDir: config.chromeUserDataDir,
      downloadDir: config.chromeDownloadDir
    });
    try {
      await launcher.ensureRunning();
    } catch (err) {
      console.error(`[startup] Chrome auto-start failed: ${err.message}`);
    }
    return;
  }

  console.log(`[startup] Checking ${instances.length} browser instance(s) from database`);

  for (const instance of instances) {
    const label = instance.instance_name || `instance#${instance.id}`;
    const proxyPacUrl = await buildProxyPacUrl(instance.id);
    if (proxyPacUrl) {
      console.log(`[startup] ${label}: using user tunnel PAC ${proxyPacUrl}`);
    }
    const launcher = new ChromeLauncher({
      cdpEndpoint: instance.cdp_endpoint,
      chromePath: config.chromePath,
      userDataDir: instance.user_data_dir,
      downloadDir: instance.download_dir,
      proxyPacUrl
    });

    try {
      const { alreadyRunning } = await launcher.ensureRunning();
      // If Chrome was already running from a previous process, its command-line
      // --proxy-pac-url may be stale. Force a restart when it disagrees with
      // what we want now.
      if (alreadyRunning && (launchedPacUrls.get(instance.id) || null) !== (proxyPacUrl || null)) {
        console.log(`[startup] ${label}: PAC changed (was ${launchedPacUrls.get(instance.id) || 'none'} -> ${proxyPacUrl || 'none'}), restarting Chrome`);
        await launcher.restart();
      }
      launchedPacUrls.set(instance.id, proxyPacUrl || null);
      await pool.query(
        "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
        [instance.id]
      );
      console.log(`[startup] ${label} (${instance.cdp_endpoint}): ${alreadyRunning ? 'already running' : 'started'}`);
    } catch (err) {
      await pool.query(
        "update browser_instances set status = 'offline', updated_at = now() where id = $1",
        [instance.id]
      );
      console.error(`[startup] ${label} (${instance.cdp_endpoint}): failed - ${err.message}`);
    }
  }
}

const HEALTH_CHECK_INTERVAL_MS = 15_000;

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
      const proxyPacUrl = await buildProxyPacUrl(instance.id);
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir,
        proxyPacUrl
      });

      const running = await launcher.isRunning();
      if (running) {
        // Detect PAC-URL drift: the running Chrome was started with one
        // --proxy-pac-url (or none) but admin configuration has since
        // changed. We must relaunch to apply the new routing.
        const expected = proxyPacUrl || null;
        const lastLaunched = launchedPacUrls.get(instance.id) || null;
        if (expected !== lastLaunched && instance.status !== 'busy') {
          console.warn(`[health] ${label}: PAC URL drift detected (running with ${lastLaunched || 'none'}, should be ${expected || 'none'}), restarting Chrome`);
          try {
            await launcher.restart();
            launchedPacUrls.set(instance.id, expected);
            await pool.query(
              "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
              [instance.id]
            );
            console.log(`[health] ${label}: restarted to apply new PAC (${expected || 'none'})`);
          } catch (err) {
            console.error(`[health] ${label}: restart for PAC change failed - ${err.message}`);
          }
          continue;
        }
        if (instance.status === 'offline') {
          console.log(`[health] ${label}: back online`);
        }
        await pool.query(
          "update browser_instances set status = case when status = 'busy' then 'busy' else 'idle' end, last_seen_at = now(), updated_at = now() where id = $1",
          [instance.id]
        );
      } else {
        console.warn(`[health] ${label} (${instance.cdp_endpoint}): offline, restarting...`);
        try {
          await launcher.ensureRunning();
          launchedPacUrls.set(instance.id, proxyPacUrl || null);
          await pool.query(
            "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
            [instance.id]
          );
          console.log(`[health] ${label}: restarted`);
        } catch (err) {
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
  try {
    await tunnelService.reconcile();
  } catch (err) {
    console.log(`[startup] tunnel reconcile skipped: ${err.message}`);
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
    schedulerService.startTicker();
    setInterval(() => checkBrowserInstancesHealth(), HEALTH_CHECK_INTERVAL_MS);
    console.log(`[health] Browser health check every ${HEALTH_CHECK_INTERVAL_MS / 1000}s`);
  });

  tunnelService.attachTo(httpServer, { path: '/tunnel/ws' });
  console.log(`[tunnel] ws upgrade endpoint ready at /tunnel/ws`);
}

start();
