const path = require('node:path');
const express = require('express');
const { createErrorHandler } = require('./middleware/error-handler');
const { createTocAccessGate } = require('./middleware/toc-access-gate');
const createHealthRouter = require('./routes/health.routes');
const createRuntimeStateRouter = require('./routes/runtime-state.routes');
const createPlansRouter = require('./routes/plans.routes');
const createResumePreviewRouter = require('./routes/resume-preview.routes');
const createRunsRouter = require('./routes/runs.routes');
const createCandidatesRouter = require('./routes/candidates.routes');
const createAgentRouter = require('./routes/agent.routes');
const createJobsRouter = require('./routes/jobs.routes');
const createLicenseRouter = require('./routes/license.routes');
const createTocRouter = require('./routes/toc.routes');
const createSetupRouter = require('./routes/setup.routes');
const { getTocBusinessCounts } = require('./routes/_shared/toc-stats');
const {
  LicenseService
} = require('./services/license-service');
const { UpdateService } = require('./services/update-service');
const { JobFollowupImageStore } = require('./services/job-followup-image-store');
const { createSecureSettingsCodec } = require('./services/secure-settings-codec');
const { cdpFetch } = require('./services/cdp-fetch');
const { TocBrowserReadinessService, readBossLoginStatus: readTocBrowserLoginStatus } = require('./services/toc-browser-readiness-service');
const packageJson = require('../package.json');

const REPO_ROOT = path.resolve(__dirname, '..');
const TOC_DEFAULT_BOSS_CDP_ENDPOINT = 'http://127.0.0.1:9223';

async function readTocBossLoginStatus(endpoint, fetchCdp = cdpFetch) {
  const targetEndpoint = endpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
  return readTocBrowserLoginStatus(targetEndpoint, fetchCdp);
}


function shouldAutoEnsureTocBrowser(config = {}) {
  return config.chromeAutoStart === true
    || Boolean(config.chromeUserDataDir)
    || Boolean(config.chromeDownloadDir)
    || Boolean(config.chromePath);
}

function createBrowserReadinessService({ services = {}, config = {}, pool = null } = {}) {
  if (services.browserReadiness) return services.browserReadiness;
  if (!shouldAutoEnsureTocBrowser(config)) return null;
  return new TocBrowserReadinessService({
    pool,
    config
  });
}

async function checkTocChromeLive({ services = {}, config = {}, pool = null, ensure = false, endpoint = null, instance = null } = {}) {
  // 多账号:设置页/标题栏检测必须命中当前招聘号绑定的浏览器实例,不能退回全局 9223。
  const targetEndpoint = endpoint || instance?.cdp_endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
  const readiness = createBrowserReadinessService({ services, config, pool });
  if (ensure && readiness?.ensureReady) {
    return readiness.ensureReady({ endpoint: targetEndpoint, instance: instance || undefined, reason: 'settings_check_chrome' });
  }
  if (readiness?.check) {
    return readiness.check({ endpoint: targetEndpoint, instance: instance || undefined });
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const resp = await (services.cdpFetch || cdpFetch)(`${targetEndpoint}/json/version`, { signal: controller.signal });
    clearTimeout(timeout);
    const data = await resp.json();
    const loginStatus = await readTocBrowserLoginStatus(targetEndpoint, services.cdpFetch || cdpFetch);
    return { ok: true, running: true, browser: data.Browser || 'unknown', endpoint: targetEndpoint, status: 'idle', loginStatus };
  } catch (error) {
    return { ok: false, running: false, message: `无法连接 Chrome (${targetEndpoint})`, endpoint: targetEndpoint, status: 'offline', error: error?.message };
  }
}

async function ensureTocChromeReadyForAction({ services = {}, config = {}, pool = null, reason = 'manual', endpoint = null, instance = null } = {}) {
  // 多账号:优先用账号自己的实例端点/profile(login 隔离根本),缺省回退全局 config。
  const targetEndpoint = endpoint || instance?.cdp_endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
  const readiness = createBrowserReadinessService({ services, config, pool });
  if (!readiness?.ensureReady) return null;
  return readiness.ensureReady({ endpoint: targetEndpoint, instance: instance || undefined, reason, requireBossLogin: false });
}


function buildUpdateClientContext(licenseService) {
  const license = licenseService.validate();
  const fingerprintInfo = licenseService.getFingerprintInfo();
  return {
    product: 'search-boss',
    licenseValid: license.valid === true,
    licenseError: license.error || '',
    fingerprintVersion: fingerprintInfo.fingerprintVersion,
    licenseProof: typeof licenseService.getLicenseProof === 'function'
      ? licenseService.getLicenseProof()
      : ''
  };
}

function createApp({ services = {}, config = {}, pool = null } = {}) {
  const app = express();
  const settingsCodec = services.settingsCodec || createSecureSettingsCodec();
  const licenseService = services.licenseService || new LicenseService({
    licensePath: config.licenseFile,
    publicKey: config.licensePublicKey,
    machineIdProvider: config.searchBossMachineId
      ? () => config.searchBossMachineId
      : undefined
  });
  const updateService = services.updateService || new UpdateService({
    currentVersion: config.productVersion || packageJson.version,
    channel: config.updateChannel || 'stable',
    updateCheckUrl: config.updateCheckUrl,
    enabled: config.selfUpgradeEnabled === true,
    electronUpdateBridgeUrl: config.electronUpdateBridgeUrl,
    electronUpdateBridgeToken: config.electronUpdateBridgeToken,
    clientContextProvider: () => buildUpdateClientContext(licenseService)
  });
  const followupImageStore = services.followupImageStore || new JobFollowupImageStore({
    rootDir: config.followupImageRoot || process.env.FOLLOWUP_IMAGE_ROOT || path.join(REPO_ROOT, 'tmp', 'followup-images')
  });
  const followupImageRawParser = express.raw({
    type: ['image/png', 'image/jpeg'],
    limit: config.followupImageMaxBytes || '8mb'
  });


  app.use(express.json());

  app.use('/api/license', createLicenseRouter({ services, pool, config, licenseService }));

  // 旧 Web 管理台(public/index.html SPA + setup/login 重定向门控)已移除;
  // ToC 由 Electron 直接加载 /toc-app/pages/*,无需 Web 入口门控。

  app.use(express.static(path.join(REPO_ROOT, 'public'), { maxAge: 0, etag: false }));

  // --- Setup routes (first-run wizard, no auth required) ---
  if (pool) {
    app.use('/api/setup', createSetupRouter({ services, pool, config, settingsCodec, checkTocChromeLive, ensureTocChromeReadyForAction, readTocBossLoginStatus, getTocBusinessCounts, cdpFetch, TOC_DEFAULT_BOSS_CDP_ENDPOINT }));

  }

  const routerDeps = { services, pool, config };
  app.use('/health', createHealthRouter());

  // --- Local API access gate (PIN/desktop boundary handled outside Express routes) ---
  if (pool) {
    app.use('/api', createTocAccessGate(pool));
  }

  // --- TOC local app status/settings (single-user SQLite mode) ---
  app.use('/api/toc', createTocRouter({ ...routerDeps, settingsCodec, updateService }));

  app.use('/api/jobs', createJobsRouter({ services, pool, config, followupImageStore, followupImageRawParser }));

  app.use('/api/agent', createAgentRouter({ services, config }));

  app.use('/api/runs', createRunsRouter(routerDeps));

  app.use('/api/candidates', createCandidatesRouter(routerDeps));

  // 更新候选人风险标记（guard_status）。普通 HR 仅能改自己负责的候选人，
  // 部门管理员仅能改本部门的候选人，系统管理员可以改任何人。
  app.use('/api/resume-preview', createResumePreviewRouter(routerDeps));

  // --- Recruitment Plan v3 (灵活化编排) ---
  app.use('/api/plans', createPlansRouter(routerDeps));

  // --- PIP 三态：runtime-state（PRD §6.6.3）---
  app.use('/api/runtime-state', createRuntimeStateRouter(routerDeps));

  app.use(createErrorHandler());

  return app;
}


module.exports = {
  createApp
};
