const { createReadStream } = require('node:fs');
const { spawn } = require('node:child_process');
const os = require('node:os');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const { authMiddleware, requireRole, resolveHrScope, isSystemAdmin, isAdminRole } = require('./middleware/auth');
const { buildCandidateExportWorkbook } = require('./services/excel-candidate-export');
const { assertSupportedUserRole } = require('./services/auth-service');
const { createLoginRateLimit } = require('./middleware/login-rate-limit');
const { createErrorHandler } = require('./middleware/error-handler');
const { createTocAccessGate } = require('./middleware/toc-access-gate');
const createHealthRouter = require('./routes/health.routes');
const createTaskLockRouter = require('./routes/task-lock.routes');
const createQuotaRouter = require('./routes/quota.routes');
const createDashboardRouter = require('./routes/dashboard.routes');
const createWorkConfigRouter = require('./routes/work-config.routes');
const createRuntimeStateRouter = require('./routes/runtime-state.routes');
const createPlansRouter = require('./routes/plans.routes');
const { sendPlanValidationError } = require('./routes/_shared/plan-validation');
const createResumePreviewRouter = require('./routes/resume-preview.routes');
const { getResumesRoot, resolveResumePreviewPaths, resolveResumePreviewPath, resolveExistingResumePreviewPath, sanitizeFileNameSegment, buildAttachmentDisposition } = require('./routes/_shared/resume-files');
const { normalizeCandidateIds, buildResumeBundleEntryName, buildCandidateExportFileName, buildResumeBundleArchiveName } = require('./routes/_shared/file-naming');
const createRunsRouter = require('./routes/runs.routes');
const createSchedulesRouter = require('./routes/schedules.routes');
const createCandidatesRouter = require('./routes/candidates.routes');
const createAgentRouter = require('./routes/agent.routes');
const createBrowserRouter = require('./routes/browser.routes');
const createJobsRouter = require('./routes/jobs.routes');
const createAuthRouter = require('./routes/auth.routes');
const createLicenseRouter = require('./routes/license.routes');
const createTocRouter = require('./routes/toc.routes');
const createAdminRouter = require('./routes/admin.routes');
const { createResolveBossAccountForHr } = require('./routes/_shared/resolve-boss-account');
const { createRuntimeStateResolvers } = require('./routes/_shared/runtime-state-resolve');
const { createLoginAttemptTracker } = require('./services/login-attempt-tracker');
const { randomCaptchaCode, renderCaptchaSvg, normalizeCaptchaInput } = require('./services/captcha');
const {
  LicenseService,
  getHrAccountLicenseStatus,
  licenseMiddleware
} = require('./services/license-service');
const {
  LicenseActivationClient,
  isSignedLicenseInput
} = require('./services/license-activation-client');
const { UpdateService } = require('./services/update-service');
const { buildZipArchive } = require('./services/zip-builder');
const { JobFollowupImageStore } = require('./services/job-followup-image-store');
const { createSecureSettingsCodec } = require('./services/secure-settings-codec');
const { normalizeNonEmptyString } = require('./utils/strings');
const {
  decodeAppSettings,
  isHiddenAppSettingKey,
  decodePublicAppSettings,
  decodeSettingValue,
  encodeSettingValue,
  decodeRuntimeConfigValue,
  encodeRuntimeConfigValue,
  getAppSetting,
  setAppSetting,
  mapTocRuntimeSetting,
  setRuntimeConfig
} = require('./services/app-settings-store');
const {
  hasCompleteLlmConfig,
  hasTocLlmConfig,
  testOpenAiCompatibleLlmConnection
} = require('./services/llm-config');
const { sanitizePayloadByTaskType } = require('../public/automation-schedule-ux');
const { cdpFetch } = require('./services/cdp-fetch');
const { TocBrowserReadinessService, readBossLoginStatus: readTocBrowserLoginStatus } = require('./services/toc-browser-readiness-service');
const { isSqlitePool } = require('./db/sqlite-pool');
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

function isExternallyManagedBrowser(config = {}) {
  // local-arm-dev 使用宿主机 Chrome。此时容器只能连接/校验 CDP，不能
  // kill 后再从容器内拉起宿主机上的 Chrome。
  return config.chromeAutoStart === false;
}

function buildExternalBrowserOfflinePayload(endpoint) {
  return {
    error: 'external_browser_offline',
    message: `外部浏览器离线，无法从服务容器内重启宿主机 Chrome。请在客户机安装目录执行 ./install.sh restart，或检查宿主机 Chrome CDP: ${endpoint}`
  };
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

async function ensureTocChromeReadyForAction({ services = {}, config = {}, pool = null, reason = 'manual' } = {}) {
  const endpoint = config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
  const readiness = createBrowserReadinessService({ services, config, pool });
  if (!readiness?.ensureReady) return null;
  return readiness.ensureReady({ endpoint, reason, requireBossLogin: false });
}


function isBossLoginRequiredError(error) {
  return error?.message === 'boss_login_required'
    || String(error?.message || '').includes('boss_login_required');
}

function bossLoginRequiredPayload(error) {
  return {
    error: 'boss_login_required',
    message: '请先在 BOSS 页面完成登录，再执行自动寻源。',
    loginStatus: error?.loginStatus || null
  };
}

async function reconnectExternallyManagedBrowser({ launcher, pool, instanceId, endpoint, clearHealthBackoff }) {
  const running = await launcher.isRunning();
  if (!running) {
    await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instanceId]);
    return {
      ok: false,
      status: 502,
      payload: buildExternalBrowserOfflinePayload(endpoint)
    };
  }

  // 外部浏览器模式只允许连接已有 Chrome；即使检查后瞬间离线也不能回退到 spawn。
  await launcher.connectExisting();
  if (clearHealthBackoff && typeof global.__clearHealthBackoff === 'function') {
    global.__clearHealthBackoff(instanceId);
  }
  await pool?.query("update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1", [instanceId]);
  return {
    ok: true,
    status: 200,
    payload: { ok: true, message: '外部浏览器已重新连接', externalBrowser: true }
  };
}

function normalizeExpiresAt(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(value.getFullYear(), value.getMonth(), value.getDate(), 23, 59, 59, 999);
  }
  const str = String(value).trim();
  if (!str) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(str);
  if (dateOnly) {
    return `${str}T23:59:59.999`;
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return null;
  const hasTimeComponent = /T\d{2}:\d{2}/.test(str) || /\d{2}:\d{2}/.test(str.slice(10));
  if (!hasTimeComponent) {
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 23, 59, 59, 999);
  }
  return parsed;
}

function rejectLegacyRole(res, role) {
  return res.status(400).json(invalidRolePayload(role));
}

async function getTocBusinessCounts(pool) {
  const [jobs, candidates, runs, planSlots] = await Promise.all([
    pool.query('select count(*) as count from jobs'),
    pool.query('select count(*) as count from job_candidates'),
    pool.query('select count(*) as count from sourcing_runs'),
    pool.query('select count(*) as count from plan_slots')
  ]);
  return {
    jobs: Number(jobs.rows[0]?.count || 0),
    candidates: Number(candidates.rows[0]?.count || 0),
    runs: Number(runs.rows[0]?.count || 0),
    planSlots: Number(planSlots.rows[0]?.count || 0)
  };
}

function resolveLiveViewManualKey(rawKey) {
  const normalizedKey = String(rawKey || '').trim().toLowerCase();
  const supportedKeys = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\n' },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9, text: '\t' },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 }
  };

  return supportedKeys[normalizedKey] || null;
}

function sanitizeBrowserAccountKey(account = {}) {
  const raw = String(account.boss_login_name || account.display_name || `account${account.id || ''}`)
    .trim()
    .replace(/^boss_/i, '');
  const safe = raw
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return safe || `account${account.id}`;
}

function parseCdpEndpointPort(endpoint) {
  try {
    const parsed = new URL(endpoint);
    return Number(parsed.port) || null;
  } catch {
    return null;
  }
}

function buildGeneratedBrowserBinding(account, debugPort, host = '127.0.0.1') {
  const accountKey = sanitizeBrowserAccountKey(account);
  return {
    cdpEndpoint: `http://${host}:${debugPort}`,
    userDataDir: `~/.chrome-boss-profiles/${accountKey}`,
    downloadDir: `~/.chrome-boss-downloads/${accountKey}`,
    debugPort,
    host
  };
}

async function getNextBrowserDebugPort(pool) {
  const result = await pool.query(`
    select debug_port, cdp_endpoint
    from browser_instances
    where debug_port is not null or cdp_endpoint is not null
  `);
  const used = new Set();
  for (const row of result.rows || []) {
    if (row.debug_port !== null && row.debug_port !== undefined && Number.isInteger(Number(row.debug_port))) {
      used.add(Number(row.debug_port));
    }
    const cdpPort = parseCdpEndpointPort(row.cdp_endpoint);
    if (cdpPort) {
      used.add(cdpPort);
    }
  }
  let port = BROWSER_PORT_START;
  while (used.has(port)) port += 1;
  return port;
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
    clientContextProvider: () => buildUpdateClientContext(licenseService)
  });
  const followupImageStore = services.followupImageStore || new JobFollowupImageStore({
    rootDir: config.followupImageRoot || process.env.FOLLOWUP_IMAGE_ROOT || path.join(REPO_ROOT, 'tmp', 'followup-images')
  });
  const followupImageRawParser = express.raw({
    type: ['image/png', 'image/jpeg'],
    limit: config.followupImageMaxBytes || '8mb'
  });


  const loginSecurityOptions = config.loginSecurity || {};
  const loginRateLimit = createLoginRateLimit({
    windowMs: loginSecurityOptions.ipWindowMs,
    max: loginSecurityOptions.ipMax || 20,
    disabled: loginSecurityOptions.ipRateLimitDisabled === true
  });
  const loginAttemptTracker = loginSecurityOptions.tracker || createLoginAttemptTracker({
    maxAttempts: loginSecurityOptions.maxAttempts || 5,
    lockoutMs: loginSecurityOptions.lockoutMs,
    attemptWindowMs: loginSecurityOptions.attemptWindowMs
  });
  const captchaFailThreshold = Number.isFinite(loginSecurityOptions.captchaFailThreshold)
    ? loginSecurityOptions.captchaFailThreshold
    : 2;
  const captchaTtlMs = Number(loginSecurityOptions.captchaTtlMs) || 5 * 60 * 1000;

  app.use(express.json());

  if (!isSqlitePool(pool)) {
    app.use(licenseMiddleware(licenseService));
  }

  if (pool) {
    app.use(session({
      store: isSqlitePool(pool) ? undefined : new PgStore({ pool, createTableIfMissing: true }),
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

  function canAccessJob(user, job) {
    if (!job) return false;
    if (isSqlitePool(pool)) return true;
    if (!user) return false;
    if (isSystemAdmin(user)) return true;
    if (user.role === 'dept_admin') {
      if (!job.department_id) return false;
      return String(user.department_id) === String(job.department_id);
    }
    if (user.role === 'hr') {
      if (!job.hr_account_id) return false;
      return String(user.hr_account_id) === String(job.hr_account_id);
    }
    return false;
  }

  function publicImageMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object') return null;
    return {
      mimeType: metadata.mimeType || '',
      originalName: metadata.originalName || '',
      sizeBytes: Number(metadata.sizeBytes) || 0,
      sha256: metadata.sha256 || '',
      uploadedAt: metadata.uploadedAt || '',
      updatedAt: metadata.updatedAt || ''
    };
  }

  function decodeHeaderFileName(value) {
    const raw = String(value || '');
    if (!raw) return '';
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  async function loadFollowupImageJob(req, res) {
    const job = await services.jobs?.getFollowupImage?.(req.params.bossEncryptJobId);
    if (!job) {
      res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
      return null;
    }
    if (!canAccessJob(req.user, job)) {
      res.status(403).json({ error: 'forbidden', message: '无权访问该职位图片。' });
      return null;
    }
    return job;
  }

  function requireSystemAdminUser(req, res) {
    if (!req.user || !isSystemAdmin(req.user)) {
      res.status(403).json({ error: 'forbidden' });
      return false;
    }
    return true;
  }

  function requireUpgradeStartGuard(req, res) {
    const intent = req.get('x-search-boss-upgrade-intent');
    if (intent !== 'confirm-online-upgrade') {
      res.status(403).json({
        error: 'upgrade_confirmation_required',
        message: '升级操作需要确认请求头。'
      });
      return false;
    }

    const source = req.get('origin') || req.get('referer');
    if (source) {
      const expected = `${req.protocol}://${req.get('host')}`;
      try {
        if (new URL(source).origin !== expected) {
          res.status(403).json({
            error: 'upgrade_origin_mismatch',
            message: '升级操作必须来自同源页面。'
          });
          return false;
        }
      } catch {
        res.status(403).json({
          error: 'upgrade_origin_invalid',
          message: '升级操作来源无效。'
        });
        return false;
      }
    }

    return true;
  }


  async function canManageLicense(req, res) {
    if (!pool) {
      if (req.user && !isSystemAdmin(req.user)) {
        res.status(403).json({ error: 'forbidden' });
        return false;
      }
      return true;
    }

    if (!(await isSetupComplete())) {
      return true;
    }

    return requireSystemAdminUser(req, res);
  }

  app.use('/api/license', createLicenseRouter({ services, pool, config, licenseService, isSetupComplete }));

  if (pool) {
    app.use(async (req, _res, next) => {
      if (req.path.startsWith('/api/')
        || req.path.startsWith('/toc-app/')
        || req.path === '/setup.html'
        || req.path === '/health'
        || req.path.endsWith('.css')
        || req.path.endsWith('.js')
        || req.path.endsWith('.png')
        || req.path.endsWith('.ico')) {
        return next();
      }
      if (!(await isSetupComplete())) {
        return _res.redirect('setup.html');
      }
      next();
    });
  }

  if (pool) {
    const gatedEntryPaths = new Set(['/', '/index.html', '/app.js']);
    app.use((req, res, next) => {
      if (!gatedEntryPaths.has(req.path)) return next();
      if (req.user) return next();
      if (req.path === '/app.js') {
        res.status(401).type('application/javascript').send('// unauthorized');
        return;
      }
      res.redirect('login.html');
    });
  }

  app.use(express.static(path.join(REPO_ROOT, 'public'), { maxAge: 0, etag: false }));

  // --- Setup routes (first-run wizard, no auth required) ---
  if (pool) {
    app.get('/api/setup/status', async (req, res) => {
      try {
        let dbReady = false;
        try {
          await pool.query('select 1');
          dbReady = true;
        } catch {}

        const hasAdmin = await isSetupComplete();
        res.json({ dbReady, hasAdmin, setupRequired: !hasAdmin });
      } catch (error) {
        res.json({ dbReady: false, hasAdmin: false, setupRequired: true });
      }
    });

    app.post('/api/setup/create-admin', async (req, res, next) => {
      try {
        if (await isSetupComplete()) {
          return res.status(400).json({ ok: false, message: '管理员已存在，无法重复创建' });
        }

        const { name, email, password } = req.body;
        if (!name || !email || !password || password.length < 6) {
          return res.status(400).json({ ok: false, message: '请填写完整信息，密码至少 6 位' });
        }

        let deptResult = await pool.query("select id from departments limit 1");
        if (deptResult.rows.length === 0) {
          deptResult = await pool.query("insert into departments (name) values ('默认部门') returning id");
        }
        const departmentId = deptResult.rows[0].id;

        const user = await services.auth.createUser({
          name,
          email,
          password,
          role: 'system_admin',
          departmentId
        });

        _setupComplete = true;
        res.json({ ok: true, user });
      } catch (error) {
        if (error.code === '23505') {
          return res.status(400).json({ ok: false, message: '该邮箱已被注册' });
        }
        next(error);
      }
    });

    app.post('/api/setup/save-config', async (req, res, next) => {
      try {
        const { llmApiBase, llmApiKey, llmModel } = req.body;
        if (!llmApiKey) {
          return res.status(400).json({ ok: false, message: '请填写 LLM 接口密钥' });
        }
        if (!llmApiBase || !llmModel) {
          return res.status(400).json({ ok: false, message: '请填写 LLM 接口地址和模型名称' });
        }

        const entries = [
          ['llm_api_base', llmApiBase],
          ['llm_api_key', llmApiKey],
          ['llm_model', llmModel]
        ];

        for (const [key, value] of entries) {
          await setRuntimeConfig(pool, key, value, settingsCodec);
        }

        res.json({ ok: true });
      } catch (error) {
        next(error);
      }
    });

    app.get('/api/setup/check-chrome', async (req, res) => {
      try {
        const status = await checkTocChromeLive({
          services,
          config,
          pool,
          ensure: /^(1|true|yes|on)$/i.test(String(req.query.ensure || ''))
        });
        res.json(status);
      } catch (error) {
        res.status(503).json({
          ok: false,
          running: false,
          status: 'offline',
          endpoint: error.endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT,
          message: error.message || 'browser_not_ready'
        });
      }
    });

    app.post('/api/setup/boss-login/start', async (_req, res, next) => {
      try {
        if (!isSqlitePool(pool)) {
          return res.status(404).json({ error: 'toc_sqlite_only' });
        }
        const endpoint = config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
        await pool.query(
          `update browser_instances
              set cdp_endpoint = $1,
                  status = 'connecting',
                  updated_at = current_timestamp
            where id = 1`,
          [endpoint]
        );
        const result = await pool.query(
          `update boss_accounts
              set auth_state = 'verifying',
                  auth_reason = 'setup_boss_login_started',
                  auth_evidence = $1,
                  updated_at = current_timestamp
            where id = 1
            returning *`,
          [{ endpoint }]
        );
        const browserReady = await ensureTocChromeReadyForAction({
          services,
          config,
          pool,
          reason: 'boss_login_start',
          requireBossLogin: false
        });
        const loginUrl = 'https://www.zhipin.com/web/user/';
        let loginNavigation = browserReady ? { browserReady } : null;
        if (services.bossCliRunner?.bindTarget && services.bossCliRunner?.navigateTo) {
          try {
            await services.bossCliRunner.bindTarget({ runId: 'toc-boss-login', mode: 'login' });
            loginNavigation = await services.bossCliRunner.navigateTo({
              runId: 'toc-boss-login',
              url: loginUrl,
              force: true
            });
            await pool.query(
              `update browser_instances
                  set status = 'idle',
                      last_seen_at = current_timestamp,
                      updated_at = current_timestamp
                where id = 1`
            );
          } catch (error) {
            loginNavigation = { ok: false, error: error.message };
          }
        }
        const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
        res.json({
          ok: true,
          item: result.rows[0],
          browserInstance: browser.rows[0] || null,
          loginUrl,
          loginNavigation
        });
      } catch (error) {
        next(error);
      }
    });

    app.get('/api/setup/boss-login/status', async (_req, res, next) => {
      try {
        if (!isSqlitePool(pool)) {
          return res.status(404).json({ error: 'toc_sqlite_only' });
        }
        const boss = await pool.query('select * from boss_accounts where id = 1 limit 1');
        const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
        const endpoint = browser.rows[0]?.cdp_endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
        const loginStatus = await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
        res.json({
          ok: true,
          item: boss.rows[0] || null,
          browserInstance: browser.rows[0] || null,
          loginStatus
        });
      } catch (error) {
        next(error);
      }
    });

    app.post('/api/setup/boss-login/finish', async (req, res, next) => {
      try {
        if (!isSqlitePool(pool)) {
          return res.status(404).json({ error: 'toc_sqlite_only' });
        }
        const browserBefore = await pool.query('select * from browser_instances where id = 1 limit 1');
        const endpoint = browserBefore.rows[0]?.cdp_endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
        const loginStatus = await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
        if (!loginStatus.loggedIn) {
          await pool.query(
            `update boss_accounts
                set auth_state = 'verifying',
                    auth_reason = 'boss_login_not_verified',
                    auth_evidence = $1,
                    updated_at = current_timestamp
              where id = 1`,
            [loginStatus]
          );
          return res.status(409).json({
            error: 'boss_login_not_verified',
            message: '尚未检测到登录后的 BOSS 页面，请扫码登录完成后再继续。',
            loginStatus
          });
        }

        const result = await pool.query(
          `update boss_accounts
              set boss_login_name = coalesce($1, boss_login_name),
                  display_name = coalesce($2, display_name),
                  auth_state = 'active',
                  auth_reason = null,
                  auth_evidence = $3,
                  last_login_at = current_timestamp,
                  updated_at = current_timestamp
            where id = 1
            returning *`,
          [req.body?.bossLoginName || null, req.body?.displayName || null, loginStatus]
        );
        await pool.query(
          `update browser_instances
              set status = 'idle',
                  last_seen_at = current_timestamp,
                  updated_at = current_timestamp
            where id = 1`
        );
        const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
        res.json({ ok: true, item: result.rows[0], browserInstance: browser.rows[0] || null, loginStatus });
      } catch (error) {
        next(error);
      }
    });

    app.post('/api/setup/boss-login/unbind', async (_req, res, next) => {
      try {
        if (!isSqlitePool(pool)) {
          return res.status(404).json({ error: 'toc_sqlite_only' });
        }

        const counts = await getTocBusinessCounts(pool);
        const result = await pool.query(
          `update boss_accounts
              set boss_login_name = null,
                  display_name = '未绑定 BOSS 账号',
                  auth_state = 'login_required',
                  auth_reason = 'boss_account_unbound',
                  auth_evidence = $1,
                  pause_state = 'running',
                  pause_started_at = null,
                  pause_reason = null,
                  pip_upserting_started_at = null,
                  view_mode = 'normal',
                  last_login_at = null,
                  updated_at = current_timestamp
            where id = 1
            returning *`,
          [{ reason: 'user_unbound', at: new Date().toISOString() }]
        );
        await pool.query(
          `update browser_instances
              set status = 'idle',
                  current_run_id = null,
                  updated_at = current_timestamp
            where id = 1`
        );
        const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
        res.json({
          ok: true,
          item: result.rows[0],
          browserInstance: browser.rows[0] || null,
          counts
        });
      } catch (error) {
        next(error);
      }
    });

    app.post('/api/setup/activate-sourcing', async (_req, res, next) => {
      try {
        if (!isSqlitePool(pool)) {
          return res.status(404).json({ error: 'toc_sqlite_only' });
        }
        if (!services.plan || !services.jobs) {
          return res.status(503).json({ error: 'toc_services_unavailable' });
        }
        const plan = await services.plan.ensurePlan({ bossAccountId: 1, hrAccountId: null });
        const existingPlan = await services.plan.getPlanByBossAccountId(1);
        if (existingPlan?.slots?.length) {
          return res.json({ ok: true, plan: existingPlan, slots: existingPlan.slots, reused: true });
        }
        const jobs = await services.jobs.listJobs();
        if (!jobs.length) {
          return res.status(400).json({ error: 'no_jobs', message: '请先同步 BOSS 职位' });
        }
        const slot = await services.plan.upsertSlot({
          planId: plan.id,
          slotType: 'greeting',
          startMinute: 9 * 60,
          endMinute: 11 * 60,
          applicableDays: [false, true, true, true, true, true, false],
          jobs: jobs.slice(0, 3).map((job, index) => ({
            jobId: job.id,
            allocation: Math.max(5, 20 - index * 5),
            position: index
          })),
          metadata: { from_setup: 'toc_activate_sourcing' }
        });
        res.json({ ok: true, plan, slots: [slot] });
      } catch (error) {
        if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
        next(error);
      }
    });

  }

  // --- Auth routes (no auth required) ---
  app.use('/api/auth', createAuthRouter({ services, loginRateLimit, loginAttemptTracker, captchaFailThreshold, captchaTtlMs, randomCaptchaCode, renderCaptchaSvg, normalizeCaptchaInput }));

  const routerDeps = { services, pool, config };
  app.use('/health', createHealthRouter());

  // --- Require login for non-exempt API routes ---
  if (pool) {
    app.use('/api', createTocAccessGate(pool));
  }

  // --- TOC local app status/settings (single-user SQLite mode) ---
  app.use('/api/toc', createTocRouter({ ...routerDeps, settingsCodec, updateService }));

  app.use('/api/dashboard', createDashboardRouter(routerDeps));

  app.use('/api/admin', createAdminRouter({ ...routerDeps, updateService, isSetupComplete }));

  app.use('/api/quota', createQuotaRouter(routerDeps));

  // 失败诊断：列出 followup_loop_failed / source_loop_failed 等 *_failed 事件，
  // 带 HR / 部门 / 错误类型聚合，前端在 admin-diagnostics 视图消费。
  // 截图查看：路径必须在诊断目录下，扩展名只接受常见图片格式；
  // dept_admin 还需校验路径属于本部门 HR 的事件，避免直接拼路径越权窥视他部门。
  async function findHrBrowserInstance(hrAccountId) {
    const bi = await pool?.query(`
      select bi.id, bi.cdp_endpoint, bi.boss_account_id
      from browser_instances bi
      join boss_accounts ba on ba.id = bi.boss_account_id
      where ba.hr_account_id = $1
        and ba.status = 'active'
        and bi.status in ('idle', 'busy')
      order by bi.last_seen_at desc nulls last
      limit 1
    `, [hrAccountId]);
    return bi?.rows?.[0] || null;
  }

  async function findBrowserInstanceById(instanceId) {
    const bi = await pool?.query('select * from browser_instances where id = $1', [instanceId]);
    return bi?.rows?.[0] || null;
  }

  function createBossCdpClient(endpoint) {
    const { BossCdpClient } = require('./services/boss-cdp-client');
    return new BossCdpClient({ endpoint });
  }

  // PIP 三态（PRD §6.6.3）：read-only PIP 模式下，admin live-view 的 4 个写入
  // endpoint（click / type / key / scroll）必须返回 403。screenshot 路径仍允许，
  // 因为 read-only 的语义就是"看，但不点"。
  // 没注入 runtimeStateService 时 fail-open（保持向后兼容，便于既有单测不改）。
  async function ensureViewModeWritable(req, res, browserInstance) {
    if (!services.runtimeState) return true;
    const bossAccountId = browserInstance?.boss_account_id;
    if (!bossAccountId) return true;
    try {
      const state = await services.runtimeState.getState({ bossAccountId });
      if (state && state.view_mode === 'read_only') {
        res.status(403).json({
          error: 'view_mode_read_only',
          message: 'BOSS 账号当前为只读查看模式，无法操作浏览器'
        });
        return false;
      }
    } catch (err) {
      // 读不到运行态不阻塞 live-view 操作；记 warn。
      console.warn(`[runtime-state] ensureViewModeWritable failed: ${err.message}`);
    }
    return true;
  }

  app.use('/api/browser', createBrowserRouter(routerDeps));

  app.use('/api/jobs', createJobsRouter({ services, pool, config, followupImageStore, followupImageRawParser }));

  app.use('/api/agent', createAgentRouter({ services, config }));

  app.use('/api/runs', createRunsRouter(routerDeps));

  app.use('/api/candidates', createCandidatesRouter(routerDeps));

  // 更新候选人风险标记（guard_status）。普通 HR 仅能改自己负责的候选人，
  // 部门管理员仅能改本部门的候选人，系统管理员可以改任何人。
  app.use('/api/resume-preview', createResumePreviewRouter(routerDeps));

  app.use('/api/task-lock', createTaskLockRouter(routerDeps));

  app.use('/api/schedules', createSchedulesRouter(routerDeps));

  // --- Work config (account-level work windows) ---

  app.use('/api/work-config', createWorkConfigRouter(routerDeps));

  // --- Recruitment Plan v3 (灵活化编排) ---
  //
  // 单 HR : 1 BOSS 账号下，Plan 与 boss_account 1:1。HR 角色仅能操作自己的
  // 那个 plan；管理员可以按 hrAccountId 指定。请求里不暴露 plan id —— 一律
  // 通过 hrAccountId 解析对应的 boss_account_id 后再操作 PlanService。

  const resolveBossAccountForHr = createResolveBossAccountForHr(pool);

  app.use('/api/plans', createPlansRouter(routerDeps));

  // 当前正在执行的 Slot + Job（PRD §6.1.3 区块 1 第 3 KPI 数据来源）
  // 执行记录（最近 N 条 plan_slot_runs，逆序）
  // 一键应用周模板（PRD §7.4）：仅在空 Plan 状态可用，避免覆盖 HR 现有配置
  // 7 天 work_windows_by_dow 读写：作为 hr_account_work_config 的扩展字段。
  // 旧的 /api/work-config 仍然保留，新的 by-dow 字段独立路径，避免影响旧 UI。
  // ── PIP 三态：runtime-state（PRD §6.6.3）─────────────────────────────────
  // pause_state（running/paused/pip_upserting）+ view_mode（normal/read_only）
  // 都挂在 boss_account 上，本组路由是 HR scoped：拿当前用户绑定的 BOSS 账号。
  const { ensureRuntimeStateService, resolveRuntimeStateBossAccount } = createRuntimeStateResolvers({ services, pool, resolveBossAccountForHr });

  app.use('/api/runtime-state', createRuntimeStateRouter(routerDeps));

  // PIP 上下架（PRD §6.6.3）：从岗位详情进入 → 自动 Pause + 跳 BOSS 职位管理 TAB。
  // jobKey 用 boss_encrypt_job_id（与既有 /api/jobs/:bossEncryptJobId/* 保持一致）。
  // 权限：当前 HR 必须拥有这个 job（hr_account_id 匹配；或 system_admin）。
  // --- Admin routes (require auth + admin role) ---
  // --- BOSS accounts ---
  // --- Browser instances ---
  // --- BOSS 账号停摆状态（登录失效 / 风控验证）---
  // 管理员手动恢复：HR 已经在 Chrome 里重新登录 / 完成验证后调用，
  // 解除停摆状态并触发一次 catch-up tick 重新派任务。
  // --- Shared enterprise network tunnel ---
  // The entire subsystem is gated behind `services.tunnel`. When the server
  // is started with ENABLE_TUNNEL_SUBSYSTEM=false (the default, and the only
  // supported state for customer delivery), none of these routes register
  // and no tunnel-related file I/O is attempted.
  if (services.tunnel) {
  // Resolve a tunnel record for admin operations (department-scoped).
  // Public PAC endpoint: Chrome fetches this PAC file on startup.
  // URL encodes the browser instance id so Chrome uses the tunnel bound to that instance.
  app.get('/tunnel/pac/browser-:instanceId.pac', async (req, res) => {
    try {
      if (!services.tunnel) return res.status(404).send('tunnel_disabled');
      const pac = await services.tunnel.getPacForBrowserInstance(Number(req.params.instanceId));
      if (!pac) return res.status(404).send('not_found');
      res.set('Content-Type', 'application/x-ns-proxy-autoconfig');
      res.set('Cache-Control', 'no-store');
      res.send(pac);
    } catch (err) {
      res.status(500).send('pac_error');
    }
  });

  // Public distribution endpoints so the user can run the tunnel client without cloning the repo.
  // These serve source files (no secrets). Token must be supplied separately via env.
  app.get('/tunnel/client.js', async (_req, res) => {
    try {
      const scriptPath = path.join(REPO_ROOT, 'scripts', 'tunnel-client.js');
      const content = await fs.readFile(scriptPath, 'utf8');
      res.set('Content-Type', 'application/javascript; charset=utf-8');
      res.set('Cache-Control', 'no-store');
      res.send(content);
    } catch (err) {
      res.status(500).send('client_unavailable');
    }
  });

  // Public self-serve setup page. Admin shares this URL (with token) with the user.
  app.get('/tunnel/setup', async (req, res) => {
    const token = String(req.query.token || '');
    if (!token) return res.status(400).send('missing token');
    try {
      const filePath = path.join(REPO_ROOT, 'public', 'tunnel-setup.html');
      const content = await fs.readFile(filePath, 'utf8');
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'no-store');
      res.send(content);
    } catch {
      res.status(500).send('setup_unavailable');
    }
  });

  // Status endpoint consumed by the setup page; authenticated by the tunnel token itself.
  app.get('/tunnel/setup-status', async (req, res) => {
    if (!services.tunnel) return res.json({ valid: false });
    const token = String(req.query.token || '');
    const status = await services.tunnel.getStatusByToken(token).catch(() => null);
    if (!status) return res.json({ valid: false });
    res.json({
      valid: status.enabled,
      tunnelId: status.id,
      tunnelName: status.name,
      connected: status.connected,
      egressIp: status.egressIp,
      lastSeenAt: status.lastSeenAt
    });
  });

  app.get('/tunnel/install.sh', async (req, res) => {
    const base = `${req.protocol}://${req.get('host')}`;
    const script = `#!/usr/bin/env bash
set -euo pipefail
# search-boss tunnel installer
# Usage: curl -fsSL ${base}/tunnel/install.sh | bash -s -- <TUNNEL_SERVER_URL>
SERVER_URL="\${1:-\${TUNNEL_SERVER_URL:-}}"
if [ -z "$SERVER_URL" ]; then
  echo "Usage: curl -fsSL ${base}/tunnel/install.sh | bash -s -- 'wss://.../tunnel/ws?token=xxx'" >&2
  exit 2
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[tunnel] Node.js not found. Please install Node.js 18+ first: https://nodejs.org/" >&2
  exit 3
fi
NODE_VER=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_VER" -lt 18 ]; then
  echo "[tunnel] Node.js >= 18 is required, current: $(node -v)" >&2
  exit 3
fi
DIR="\${TUNNEL_HOME:-$HOME/.search-boss-tunnel}"
mkdir -p "$DIR"
cd "$DIR"
echo "[tunnel] installing into $DIR"
curl -fsSL "${base}/tunnel/client.js" -o tunnel-client.js
if [ ! -d node_modules/ws ]; then
  echo '{"name":"search-boss-tunnel","private":true,"dependencies":{"ws":"^8.18.0"}}' > package.json
  if command -v npm >/dev/null 2>&1; then
    npm install --silent --no-audit --no-fund --loglevel=error
  else
    echo "[tunnel] npm not found. Install Node.js with npm bundled." >&2
    exit 4
  fi
fi
echo "[tunnel] starting client against $SERVER_URL"
echo "[tunnel] press Ctrl+C to stop. To run in background: nohup ... > tunnel.log 2>&1 &"
exec node tunnel-client.js --server "$SERVER_URL"
`;
    res.set('Content-Type', 'text/x-sh; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(script);
  });

  // --- Tunnel CRUD (department-scoped; system_admin sees everything) ---
  } // end of `if (services.tunnel)` — tunnel subsystem gate

  app.use(createErrorHandler());

  return app;
}


module.exports = {
  createApp
};
