const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const session = require('express-session');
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
// 打包后 REPO_ROOT 落在 app.asar 内只读,Electron 侧通过 RESUMES_ROOT 注入 userData 下的可写目录。
const DEFAULT_RESUMES_ROOT = process.env.RESUMES_ROOT
  ? path.resolve(process.env.RESUMES_ROOT)
  : path.join(REPO_ROOT, 'resumes');
const LEGACY_REPO_RESUMES_ROOT = path.join(REPO_ROOT, 'resumes');
const BROWSER_PORT_START = 9222;
const TOC_DEFAULT_BOSS_CDP_ENDPOINT = 'http://127.0.0.1:9223';

// 浏览器实例 cdp_endpoint 的默认 host 必须跟 BOSS_CDP_ENDPOINT 对齐:
// server-amd64-prod = 容器内 Chrome,默认 127.0.0.1;local-arm-dev = 走宿主 Chrome,
// 默认 host.docker.internal。写死 127.0.0.1 会让 local-arm-dev 永远 offline。
function deriveBrowserBindingHost(bossCdpEndpoint) {
  try {
    return new URL(bossCdpEndpoint || 'http://127.0.0.1:9222').hostname;
  } catch {
    return '127.0.0.1';
  }
}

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

async function checkTocChromeLive({ services = {}, config = {}, pool = null, ensure = false } = {}) {
  const endpoint = config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
  const readiness = createBrowserReadinessService({ services, config, pool });
  if (ensure && readiness?.ensureReady) {
    return readiness.ensureReady({ endpoint, reason: 'settings_check_chrome' });
  }
  if (readiness?.check) {
    return readiness.check({ endpoint });
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const resp = await (services.cdpFetch || cdpFetch)(`${endpoint}/json/version`, { signal: controller.signal });
    clearTimeout(timeout);
    const data = await resp.json();
    const loginStatus = await readTocBrowserLoginStatus(endpoint, services.cdpFetch || cdpFetch);
    return { ok: true, running: true, browser: data.Browser || 'unknown', endpoint, status: 'idle', loginStatus };
  } catch (error) {
    return { ok: false, running: false, message: `无法连接 Chrome (${endpoint})`, endpoint, status: 'offline', error: error?.message };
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
  const browserBindingHost = deriveBrowserBindingHost(config.bossCdpEndpoint);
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

  if (pool) {
    app.use(session({
      store: undefined,
      secret: process.env.SESSION_SECRET || 'search-boss-dev-secret',
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: process.env.COOKIE_SECURE === 'true',
        sameSite: 'strict',
        maxAge: 24 * 60 * 60 * 1000
      }
    }));
  }


  if (pool) {
    app.use(async (req, _res, next) => {
      const userId = req.session?.userId;
      if (userId) {
        try {
          const result = await pool.query(`
            select u.id, u.role, u.department_id, u.name, u.email,
                   u.expires_at, u.max_hr_accounts,
                   ha.id as hr_account_id
            from users u
            left join hr_accounts ha on ha.user_id = u.id and ha.status = 'active'
            where u.id = $1 and u.status = 'active'
          `, [userId]);
          const user = result.rows[0];
          if (user) {
            if (user.expires_at && new Date(user.expires_at) < new Date()) {
              req.session.destroy(() => {});
            } else {
              req.user = user;
            }
          }
        } catch (_) {}
      }
      next();
    });
  }

  // --- Setup first-run detection (must be before static middleware) ---
  let _setupComplete = null;
  const setSetupComplete = (value) => { _setupComplete = value; };

  async function isSetupComplete() {
    if (!pool) return true;
    if (_setupComplete === true) return true;
    try {
      const result = await pool.query("select count(*) from users where role in ('system_admin', 'dept_admin')");
      _setupComplete = Number(result.rows[0].count) > 0;
      return _setupComplete;
    } catch {
      return false;
    }
  }


  app.use('/api/license', createLicenseRouter({ services, pool, config, licenseService, isSetupComplete }));

  // 旧 toB web 管理台(public/index.html SPA + setup/login 重定向门控)已移除;
  // toC 由 Electron 直接加载 /toc-app/pages/*,无需 web 入口门控。

  app.use(express.static(path.join(REPO_ROOT, 'public'), { maxAge: 0, etag: false }));

  // --- Setup routes (first-run wizard, no auth required) ---
  if (pool) {
    app.use('/api/setup', createSetupRouter({ services, pool, config, settingsCodec, isSetupComplete, setSetupComplete, checkTocChromeLive, ensureTocChromeReadyForAction, readTocBossLoginStatus, getTocBusinessCounts, cdpFetch, TOC_DEFAULT_BOSS_CDP_ENDPOINT }));

  }

  const routerDeps = { services, pool, config };
  app.use('/health', createHealthRouter());

  // --- Require login for non-exempt API routes ---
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
