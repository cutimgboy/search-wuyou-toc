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
const { buildChatCompletionsRequestBody } = require('./services/llm-evaluator');
const { buildZipArchive } = require('./services/zip-builder');
const { JobFollowupImageStore } = require('./services/job-followup-image-store');
const {
  createSecureSettingsCodec,
  isSensitiveSettingKey
} = require('./services/secure-settings-codec');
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

function canAccessRun(user, runScope) {
  if (!user || !runScope) {
    return Boolean(runScope?.tocSqlite);
  }

  if (runScope.tocSqlite) {
    return true;
  }

  if (isSystemAdmin(user)) {
    return true;
  }

  if (isAdminRole(user)) {
    return String(user.department_id) === String(runScope.departmentId);
  }

  return String(user.hr_account_id) === String(runScope.hrAccountId);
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

function decodeAppSettings(rows = []) {
  const settings = {};
  for (const row of rows) {
    if (!row || !row.key) continue;
    try {
      settings[row.key] = row.value == null ? null : JSON.parse(row.value);
    } catch (_error) {
      settings[row.key] = row.value;
    }
  }
  return settings;
}

function isHiddenAppSettingKey(key) {
  const value = String(key || '');
  return isSensitiveSettingKey(value)
    || value.startsWith('compute_use_push_')
    || value.startsWith('portal_ingest_push_');
}

function decodePublicAppSettings(rows = []) {
  return Object.fromEntries(
    Object.entries(decodeAppSettings(rows))
      .filter(([key]) => !isHiddenAppSettingKey(key))
  );
}

function normalizeInboxDrainLimit(value, fallback = 3) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(30, Math.max(1, Math.round(n)));
}

function normalizePin(value) {
  const pin = typeof value === 'string' ? value.trim() : '';
  return /^\d{6}$/.test(pin) ? pin : null;
}

function createPinHash(pin, { salt = crypto.randomBytes(16).toString('hex'), iterations = 120000 } = {}) {
  const hash = crypto.pbkdf2Sync(pin, salt, iterations, 32, 'sha256').toString('hex');
  return { hash, salt, iterations };
}

function decodeSettingValue(key, value, settingsCodec) {
  let decoded = value;
  try {
    decoded = value == null ? null : JSON.parse(value);
  } catch (_error) {
    decoded = value;
  }
  if (settingsCodec && typeof settingsCodec.decrypt === 'function') {
    return settingsCodec.decrypt(key, decoded);
  }
  return decoded;
}

function encodeSettingValue(key, value, settingsCodec) {
  const stored = settingsCodec && typeof settingsCodec.encrypt === 'function'
    ? settingsCodec.encrypt(key, value)
    : value;
  return JSON.stringify(stored);
}

function decodeRuntimeConfigValue(key, value, settingsCodec) {
  if (settingsCodec && typeof settingsCodec.decrypt === 'function') {
    return settingsCodec.decrypt(key, value);
  }
  return value;
}

function encodeRuntimeConfigValue(key, value, settingsCodec) {
  const normalized = value == null ? '' : String(value);
  if (settingsCodec && typeof settingsCodec.encrypt === 'function') {
    return settingsCodec.encrypt(key, normalized);
  }
  return normalized;
}

async function getAppSetting(pool, key, settingsCodec = null) {
  const result = await pool.query('select value from app_settings where key = $1 limit 1', [key]);
  if (!result.rows[0]) return null;
  return decodeSettingValue(key, result.rows[0].value, settingsCodec);
}

async function setAppSetting(pool, key, value, settingsCodec = null) {
  await pool.query(
    `insert into app_settings (key, value, updated_at)
     values ($1, $2, current_timestamp)
     on conflict (key) do update
       set value = excluded.value,
           updated_at = current_timestamp`,
    [key, encodeSettingValue(key, value, settingsCodec)]
  );
}

function mapTocRuntimeSetting(key, value) {
  const runtimeKeyMap = {
    llm_base_url: 'llm_api_base',
    llm_api_base: 'llm_api_base',
    llm_api_key: 'llm_api_key',
    llm_model: 'llm_model',
    compute_use_push_authorization: 'compute_use_push_authorization',
    portal_ingest_push_authorization: 'portal_ingest_push_authorization'
  };
  const runtimeKey = runtimeKeyMap[key];
  if (!runtimeKey) return null;
  const normalizedValue = typeof value === 'string' ? value.trim() : value;
  return { key: runtimeKey, value: normalizedValue };
}

async function setRuntimeConfig(pool, key, value, settingsCodec = null) {
  await pool.query(
    `insert into system_config (key, value, updated_at)
     values ($1, $2, current_timestamp)
     on conflict (key) do update
       set value = excluded.value,
           updated_at = current_timestamp`,
    [key, encodeRuntimeConfigValue(key, value, settingsCodec)]
  );
}

function createPublicError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function normalizeNonEmptyString(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

function hasCompleteLlmConfig(values = {}) {
  return Boolean(
    normalizeNonEmptyString(values.apiBase)
    && normalizeNonEmptyString(values.apiKey)
    && normalizeNonEmptyString(values.model)
  );
}

async function hasTocLlmConfig({ pool, config = {}, settingsCodec = createSecureSettingsCodec() } = {}) {
  if (hasCompleteLlmConfig({
    apiBase: config.llmApiBase,
    apiKey: config.llmApiKey,
    model: config.llmModel
  })) {
    return true;
  }

  if (!pool?.query) return false;

  try {
    const result = await pool.query(
      "select key, value from system_config where key in ('llm_api_base','llm_api_key','llm_model')"
    );
    const runtimeConfig = Object.fromEntries(result.rows.map((row) => [
      row.key,
      decodeRuntimeConfigValue(row.key, row.value, settingsCodec)
    ]));
    if (hasCompleteLlmConfig({
      apiBase: runtimeConfig.llm_api_base,
      apiKey: runtimeConfig.llm_api_key,
      model: runtimeConfig.llm_model
    })) {
      return true;
    }
  } catch (_error) {}

  try {
    const [savedBase, savedKey, savedModel] = await Promise.all([
      getAppSetting(pool, 'llm_base_url', settingsCodec),
      getAppSetting(pool, 'llm_api_key', settingsCodec),
      getAppSetting(pool, 'llm_model', settingsCodec)
    ]);
    return hasCompleteLlmConfig({
      apiBase: savedBase,
      apiKey: savedKey,
      model: savedModel
    });
  } catch (_error) {
    return false;
  }
}

function buildOpenAiCompatibleChatCompletionsUrl(apiBase) {
  const url = new URL(apiBase);
  const pathName = url.pathname.replace(/\/+$/, '');
  if (!/\/chat\/completions$/i.test(pathName)) {
    url.pathname = `${pathName || ''}/chat/completions`;
  }
  url.search = '';
  return url.toString();
}

async function testOpenAiCompatibleLlmConnection({ apiBase, apiKey, model, fetchImpl = global.fetch }) {
  if (!fetchImpl) {
    throw createPublicError('llm_fetch_unavailable', '当前运行时不支持 fetch，无法测试 LLM 连通性。', 500);
  }

  let url;
  try {
    url = buildOpenAiCompatibleChatCompletionsUrl(apiBase);
  } catch (_error) {
    throw createPublicError('invalid_llm_api_base', 'LLM 接口地址格式不正确。', 400);
  }

  const started = Date.now();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(buildChatCompletionsRequestBody({
        apiBase,
        model,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
        temperature: 0
      })),
      signal: controller?.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw createPublicError('llm_test_timeout', 'LLM 连通性测试超时。', 504);
    }
    throw createPublicError('llm_test_failed', `LLM 连通性测试失败：${error.message}`, 502);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) {
    let text = '';
    try { text = await response.text(); } catch {}
    throw createPublicError('llm_test_failed', `LLM 连通性测试失败：${response.status}${text ? ` ${text.slice(0, 200)}` : ''}`, 502);
  }

  let payload = {};
  try { payload = await response.json(); } catch {}
  return {
    ok: true,
    model: payload.model || model,
    latencyMs: Date.now() - started,
    endpoint: url
  };
}

async function getLocalPinRecord(pool) {
  const [hash, salt, iterations] = await Promise.all([
    getAppSetting(pool, 'local_pin_hash'),
    getAppSetting(pool, 'local_pin_salt'),
    getAppSetting(pool, 'local_pin_iterations')
  ]);
  if (!hash || !salt) return null;
  return {
    hash: String(hash),
    salt: String(salt),
    iterations: Number(iterations) || 120000
  };
}

function verifyLocalPin(pin, record) {
  if (!record?.hash || !record?.salt) return false;
  const expected = Buffer.from(record.hash, 'hex');
  const actual = Buffer.from(createPinHash(pin, {
    salt: record.salt,
    iterations: record.iterations
  }).hash, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function buildTocSqliteBackupFiles(pool) {
  const tableResult = await pool.query(`
    select name
    from sqlite_master
    where type = 'table'
      and name not like 'sqlite_%'
    order by name asc
  `);
  const tableNames = tableResult.rows.map((row) => row.name).filter(Boolean);
  const files = [];

  for (const tableName of tableNames) {
    const quotedName = `"${String(tableName).replace(/"/g, '""')}"`;
    const result = await pool.query(`select * from ${quotedName}`);
    const rows = tableName === 'app_settings'
      ? Object.entries(decodePublicAppSettings(result.rows))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({ key, value }))
      : result.rows;
    files.push({
      name: `tables/${tableName}.json`,
      data: JSON.stringify(rows, null, 2)
    });
  }

  files.unshift({
    name: 'manifest.json',
    data: JSON.stringify({
      product: 'search-boss',
      mode: 'toc-sqlite',
      generatedAt: new Date().toISOString(),
      tables: tableNames
    }, null, 2)
  });

  return files;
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

const TOC_WIPE_TABLES = [
  'followup_image_sends',
  'candidate_attachments',
  'candidate_actions',
  'candidate_messages',
  'job_candidates',
  'people',
  'sourcing_run_events',
  'sourcing_runs',
  'daily_job_stats',
  'boss_recruit_snapshots',
  'plan_slot_jobs',
  'plan_slot_runs',
  'plan_slots',
  'recruitment_plans',
  'jobs'
];

async function wipeTocBusinessData(pool) {
  await pool.exec('begin immediate');
  try {
    for (const tableName of TOC_WIPE_TABLES) {
      await pool.query(`delete from ${tableName}`);
    }
    await pool.query(
      `update browser_instances
          set current_run_id = null,
              status = 'idle',
              updated_at = current_timestamp
        where id = 1`
    );
    await pool.query(
      `update boss_accounts
          set pause_state = 'running',
              pause_started_at = null,
              pause_reason = null,
              pip_upserting_started_at = null,
              view_mode = 'normal',
              updated_at = current_timestamp
        where id = 1`
    );
    await pool.exec('commit');
  } catch (error) {
    await pool.exec('rollback').catch(() => {});
    throw error;
  }
}

function resolveTocDataDirectory(pool, config = {}) {
  if (config.tocDataDir) {
    return path.resolve(config.tocDataDir);
  }
  if (pool?.databasePath && pool.databasePath !== ':memory:') {
    return path.dirname(path.resolve(pool.databasePath));
  }
  return path.resolve(process.cwd(), 'data');
}

function resolveTocExportDirectory(pool, config = {}) {
  if (config.tocExportDir) {
    return path.resolve(config.tocExportDir);
  }
  const homeDir = os.homedir && os.homedir();
  if (homeDir) {
    return path.join(homeDir, 'Downloads');
  }
  return path.join(resolveTocDataDirectory(pool, config), 'exports');
}

async function resolveUniqueFilePath(directory, fileName) {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  let candidatePath = path.join(directory, fileName);
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    try {
      await fs.access(candidatePath);
      candidatePath = path.join(directory, `${base}_${suffix}${ext}`);
    } catch (error) {
      if (error && error.code === 'ENOENT') return candidatePath;
      throw error;
    }
  }
  return path.join(directory, `${base}_${Date.now()}${ext}`);
}

async function removeMacQuarantine(filePath) {
  if (process.platform !== 'darwin') return false;
  return new Promise((resolve) => {
    const child = spawn('xattr', ['-d', 'com.apple.quarantine', filePath], { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

async function openLocalPath(targetPath) {
  const resolvedPath = path.resolve(targetPath);
  const [command, args] = process.platform === 'darwin'
    ? ['open', [resolvedPath]]
    : process.platform === 'win32'
      ? ['explorer', [resolvedPath]]
      : ['xdg-open', [resolvedPath]];

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true, command });
    });
  });
}

function normalizeScheduleUpsertInput(body = {}) {
  const taskType = body.taskType;
  return {
    jobKey: body.jobKey,
    taskType,
    cronExpression: body.cronExpression || '',
    enabled: body.enabled !== false,
    payload: sanitizePayloadByTaskType(taskType, body.payload || {}),
    priority: Number(body.priority) || 5,
    cooldownMinutes: Number(body.cooldownMinutes) || 60,
    dailyMaxRuns: Number.isFinite(Number(body.dailyMaxRuns)) ? Number(body.dailyMaxRuns) : 0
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

  async function getRunScope(runId) {
    if (!pool) {
      return null;
    }
    if (isSqlitePool(pool)) {
      const result = await pool.query(
        'select id from sourcing_runs where id = $1 limit 1',
        [Number(runId)]
      );
      if (!result.rows[0]) return null;
      return { hrAccountId: null, departmentId: null, tocSqlite: true };
    }

    const result = await pool.query(
      `select sr.hr_account_id, ha.department_id
       from sourcing_runs sr
       left join hr_accounts ha on ha.id = sr.hr_account_id
       where sr.id = $1
       limit 1`,
      [Number(runId)]
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      hrAccountId: row.hr_account_id,
      departmentId: row.department_id
    };
  }

  async function getScheduleScope(scheduleId) {
    if (!pool) {
      return null;
    }

    const result = await pool.query(
      `select sj.hr_account_id, ha.department_id
       from scheduled_jobs sj
       left join hr_accounts ha on ha.id = sj.hr_account_id
       where sj.id = $1
       limit 1`,
      [Number(scheduleId)]
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      hrAccountId: row.hr_account_id,
      departmentId: row.department_id
    };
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

  app.get('/api/license', (_req, res) => {
    const result = licenseService.validate();
    res.json(result);
  });

  app.get('/api/license/fingerprint', async (req, res) => {
    if (!(await canManageLicense(req, res))) return;
    res.json(licenseService.getFingerprintInfo());
  });

  app.post('/api/license/reload', async (req, res) => {
    if (!(await canManageLicense(req, res))) return;
    const result = licenseService.reload();
    res.json(result);
  });

  app.post('/api/license/activate', async (req, res) => {
    if (!(await canManageLicense(req, res))) return;

    const activationCode = req.body?.activationCode
      || req.body?.license
      || req.body?.licenseKey
      || req.body?.code;

    if (isSignedLicenseInput(activationCode)) {
      const result = licenseService.installActivationCode(activationCode);
      return res.status(result.valid ? 200 : 400).json({
        ...result,
        activationMode: 'offline'
      });
    }

    const activationServerUrl = req.body?.activationServerUrl
      || req.body?.activationUrl
      || req.body?.serverUrl
      || config.licenseActivationServerUrl;
    const activationClient = services.licenseActivationClient || new LicenseActivationClient({
      serverUrl: activationServerUrl,
      requestImpl: services.licenseActivationFetch,
      productVersion: config.productVersion || packageJson.version
    });

    const fingerprintInfo = licenseService.getFingerprintInfo();
    const activationResult = await activationClient.activate({
      activationCode,
      fingerprint: fingerprintInfo.fingerprint,
      fingerprintVersion: fingerprintInfo.fingerprintVersion,
      machineHints: fingerprintInfo.machineHints,
      productVersion: config.productVersion || packageJson.version,
      metadata: req.body?.metadata
    });

    if (!activationResult.ok) {
      const status = activationResult.status && activationResult.status >= 400 && activationResult.status < 500
        ? activationResult.status
        : 400;
      return res.status(status).json({
        valid: false,
        ...activationResult
      });
    }

    const result = licenseService.installActivationCode(activationResult.license);
    return res.status(result.valid ? 200 : 400).json({
      ...result,
      activationMode: 'online',
      activation: activationResult.activation
    });
  });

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
  app.get('/api/auth/captcha', (req, res) => {
    const code = randomCaptchaCode(4);
    if (req.session) {
      req.session.captchaCode = code;
      req.session.captchaExpiresAt = Date.now() + captchaTtlMs;
    }
    res.type('image/svg+xml');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.send(renderCaptchaSvg(code));
  });

  app.get('/api/auth/login-status', (req, res) => {
    const email = typeof req.query.email === 'string' ? req.query.email : '';
    const status = loginAttemptTracker.getStatus(email);
    const sessionFailCount = Number(req.session?.loginFailCount) || 0;
    const needCaptcha = captchaFailThreshold > 0
      && (sessionFailCount >= captchaFailThreshold || status.attempts >= captchaFailThreshold);
    res.json({
      needCaptcha,
      locked: status.locked === true,
      lockedUntil: status.lockedUntil || null
    });
  });

  app.post('/api/auth/login', loginRateLimit, async (req, res, next) => {
    try {
      if (!services.auth) {
        return res.status(501).json({ error: 'auth_not_configured' });
      }

      const body = req.body || {};
      const email = body.email;
      const password = body.password;
      const submittedCaptcha = body.captcha;

      const accountStatus = loginAttemptTracker.getStatus(email);
      if (accountStatus.locked) {
        return res.status(423).json({
          error: 'account_locked',
          message: '账号因多次登录失败已被临时锁定，请稍后再试',
          lockedUntil: accountStatus.lockedUntil || null,
          needCaptcha: captchaFailThreshold > 0
        });
      }

      const sessionFailCount = Number(req.session?.loginFailCount) || 0;
      const captchaRequired = captchaFailThreshold > 0
        && (sessionFailCount >= captchaFailThreshold
          || accountStatus.attempts >= captchaFailThreshold);

      if (captchaRequired) {
        const storedCode = req.session?.captchaCode;
        const expiresAt = Number(req.session?.captchaExpiresAt) || 0;
        if (req.session) {
          req.session.captchaCode = null;
          req.session.captchaExpiresAt = 0;
        }
        const captchaOk = storedCode
          && Date.now() <= expiresAt
          && submittedCaptcha
          && normalizeCaptchaInput(submittedCaptcha) === String(storedCode).toUpperCase();
        if (!captchaOk) {
          return res.status(400).json({
            error: 'invalid_captcha',
            message: '验证码错误或已过期，请刷新后重试',
            needCaptcha: true
          });
        }
      }

      const result = await services.auth.login({ email, password });
      if (!result.ok) {
        let tracked = { attempts: accountStatus.attempts || 0, attemptsLeft: undefined, locked: false, lockedUntil: null };
        if (result.error === 'invalid_credentials') {
          tracked = loginAttemptTracker.recordFailure(email);
        }
        if (req.session) {
          req.session.loginFailCount = sessionFailCount + 1;
        }
        const needCaptcha = captchaFailThreshold > 0
          && ((sessionFailCount + 1) >= captchaFailThreshold
            || (tracked.attempts || 0) >= captchaFailThreshold);
        const statusCode = tracked.locked ? 423 : 401;
        const payload = {
          error: tracked.locked ? 'account_locked' : result.error,
          needCaptcha
        };
        if (tracked.locked) {
          payload.message = '账号因多次登录失败已被临时锁定，请稍后再试';
          payload.lockedUntil = tracked.lockedUntil || null;
        } else if (typeof tracked.attemptsLeft === 'number') {
          payload.attemptsLeft = tracked.attemptsLeft;
        }
        return res.status(statusCode).json(payload);
      }

      loginAttemptTracker.recordSuccess(email);
      if (req.session) {
        req.session.userId = result.user.id;
        req.session.loginFailCount = 0;
        req.session.captchaCode = null;
        req.session.captchaExpiresAt = 0;
      }

      res.json({ ok: true, user: result.user });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    if (req.session) {
      req.session.destroy(() => {
        res.json({ ok: true });
      });
    } else {
      res.json({ ok: true });
    }
  });

  app.get('/api/auth/me', async (req, res, next) => {
    try {
      if (!services.auth) {
        return res.status(501).json({ error: 'auth_not_configured' });
      }

      const userId = req.session?.userId;
      if (!userId) {
        return res.status(401).json({ error: 'unauthorized' });
      }

      const user = await services.auth.getMe(userId);
      if (!user) {
        return res.status(401).json({ error: 'user_not_found' });
      }

      res.json({ user });
    } catch (error) {
      next(error);
    }
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // --- Require login for non-exempt API routes ---
  if (pool) {
    app.use('/api', (req, res, next) => {
      if (req.path.startsWith('/auth/') || req.path.startsWith('/agent/')) {
        return next();
      }
      if (isSqlitePool(pool)) {
        return next();
      }
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      next();
    });
  }

  // --- TOC local app status/settings (single-user SQLite mode) ---
  app.get('/api/toc/pin/status', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      const record = await getLocalPinRecord(pool);
      res.json({ ok: true, enabled: Boolean(record) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/pin/set', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const pin = normalizePin(req.body?.pin);
      if (!pin) {
        return res.status(400).json({ error: 'invalid_pin_shape' });
      }

      const existing = await getLocalPinRecord(pool);
      if (existing) {
        const oldPin = normalizePin(req.body?.oldPin);
        if (!oldPin) {
          return res.status(400).json({ error: 'old_pin_required' });
        }
        if (!verifyLocalPin(oldPin, existing)) {
          return res.status(401).json({ error: 'invalid_old_pin' });
        }
      }

      const nextPin = createPinHash(pin);
      await Promise.all([
        setAppSetting(pool, 'local_pin_hash', nextPin.hash),
        setAppSetting(pool, 'local_pin_salt', nextPin.salt),
        setAppSetting(pool, 'local_pin_iterations', nextPin.iterations)
      ]);
      res.json({ ok: true, enabled: true });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/pin/verify', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const record = await getLocalPinRecord(pool);
      if (!record) {
        return res.json({ ok: true, unlocked: true });
      }

      const pin = normalizePin(req.body?.pin);
      if (!pin || !verifyLocalPin(pin, record)) {
        return res.status(401).json({ error: 'invalid_pin' });
      }

      res.json({ ok: true, unlocked: true });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/toc/status', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const [
        bossAccount,
        browserInstance,
        settings,
        jobCount,
        candidateCount,
        planSlotCount,
        runCount
      ] = await Promise.all([
        pool.query('select * from boss_accounts where id = 1 limit 1'),
        pool.query('select * from browser_instances where id = 1 limit 1'),
        pool.query('select key, value from app_settings order by key asc'),
        pool.query('select count(*) as count from jobs'),
        pool.query('select count(*) as count from job_candidates'),
        pool.query('select count(*) as count from plan_slots'),
        pool.query('select count(*) as count from sourcing_runs')
      ]);

      const runtime = services.runtimeState?.getState
        ? await services.runtimeState.getState({ bossAccountId: 1 })
        : {
            boss_account_id: 1,
            pause_state: bossAccount.rows[0]?.pause_state || 'running',
            view_mode: bossAccount.rows[0]?.view_mode || 'normal'
          };

      res.json({
        mode: 'toc-sqlite',
        bossAccount: bossAccount.rows[0] || null,
        browserInstance: browserInstance.rows[0] || null,
        runtime,
        settings: decodePublicAppSettings(settings.rows),
        counts: {
          jobs: Number(jobCount.rows[0]?.count || 0),
          candidates: Number(candidateCount.rows[0]?.count || 0),
          planSlots: Number(planSlotCount.rows[0]?.count || 0),
          runs: Number(runCount.rows[0]?.count || 0)
        }
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/toc/report-stats', async (req, res, next) => {
    try {
      if (!services.candidates?.getDailyReportStats) {
        return res.status(501).json({ error: 'report_stats_unavailable' });
      }
      const scope = resolveHrScope(req) || {};
      const stats = await services.candidates.getDailyReportStats({
        date: req.query.date,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });
      res.json({ stats });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/toc/update/status', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const status = await updateService.getStatus();
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/update/check', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const update = await updateService.checkForUpdate();
      res.json(update);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/update/start', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const version = req.body?.version || req.body?.targetVersion;
      if (!version) {
        return res.status(400).json({
          error: 'target_version_required',
          message: '请先检查更新并指定明确目标版本。'
        });
      }

      const job = await updateService.startOnlineUpgrade(version);
      res.status(202).json(job);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/llm/test', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const [savedBase, savedKey, savedModel] = await Promise.all([
        getAppSetting(pool, 'llm_base_url', settingsCodec),
        getAppSetting(pool, 'llm_api_key', settingsCodec),
        getAppSetting(pool, 'llm_model', settingsCodec)
      ]);
      const apiBase = normalizeNonEmptyString(body.apiBase) || normalizeNonEmptyString(savedBase);
      const apiKey = normalizeNonEmptyString(body.apiKey) || normalizeNonEmptyString(savedKey);
      const model = normalizeNonEmptyString(body.model) || normalizeNonEmptyString(savedModel);

      if (!apiBase || !apiKey || !model) {
        return res.status(400).json({
          error: 'llm_config_required',
          message: '请填写 LLM 接口地址、模型名称和 API Key 后再测试。'
        });
      }

      const tester = services.llmConnectivityTester?.testConnection
        ? services.llmConnectivityTester
        : { testConnection: testOpenAiCompatibleLlmConnection };
      const result = await tester.testConnection({ apiBase, apiKey, model });
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/toc/settings', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const entries = Object.entries(body)
        .filter(([key]) => /^[a-zA-Z0-9_.:-]{1,80}$/.test(key) && !String(key).startsWith('local_pin_'));
      let llmRuntimeChanged = false;
      for (const [key, value] of entries) {
        await setAppSetting(pool, key, value, settingsCodec);
        const runtimeSetting = mapTocRuntimeSetting(key, value);
        if (runtimeSetting) {
          await setRuntimeConfig(pool, runtimeSetting.key, runtimeSetting.value, settingsCodec);
          llmRuntimeChanged = true;
        }
      }
      if (llmRuntimeChanged && typeof services.onLlmSettingsChanged === 'function') {
        services.onLlmSettingsChanged();
      }
      if (typeof services.onTocSettingsChanged === 'function') {
        await services.onTocSettingsChanged();
      }
      const settings = await pool.query('select key, value from app_settings order by key asc');
      res.json({ ok: true, settings: decodePublicAppSettings(settings.rows) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/data/backup', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const files = await buildTocSqliteBackupFiles(pool);
      const archive = buildZipArchive(files);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
      const fileName = `search-boss-toc-backup-${stamp}.zip`;

      res.type('application/zip');
      res.set('Content-Length', String(archive.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'search-boss-toc-backup.zip'));
      res.send(archive);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/data/export-xlsx', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.candidates?.listCandidatesForExport) {
        return res.status(503).json({ error: 'candidate_service_unavailable' });
      }

      const idResult = await pool.query(
        `select jc.id
           from job_candidates jc
          order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
          limit 5001`
      );
      const candidateIds = idResult.rows.map((row) => Number(row.id)).filter(Boolean);

      if (candidateIds.length > 5000) {
        return res.status(400).json({
          error: 'candidate_export_too_many',
          message: '单次最多支持导出 5000 条候选人，请先清理或筛选后再导出。'
        });
      }

      const records = await services.candidates.listCandidatesForExport({ candidateIds });
      const buffer = await buildCandidateExportWorkbook({
        records,
        includeHrName: false,
        timezone: 'Asia/Shanghai'
      });
      const fileName = buildCandidateExportFileName();

      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Length', String(buffer.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'candidate-list.xlsx'));
      res.set('X-Candidate-Export-Count', String(records.length));
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/candidates/export-xlsx/save', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.candidates?.listCandidatesForExport) {
        return res.status(503).json({ error: 'candidate_service_unavailable' });
      }

      let candidateIds;
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'ids')) {
        candidateIds = normalizeCandidateIds(req.body?.ids);
        if (!candidateIds.length) {
          return res.status(400).json({
            error: 'candidate_ids_required',
            message: '请先选择需要导出的候选人。'
          });
        }
      } else {
        const idResult = await pool.query(
          `select jc.id
             from job_candidates jc
            order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
            limit 5001`
        );
        candidateIds = idResult.rows.map((row) => Number(row.id)).filter(Boolean);
      }

      if (candidateIds.length > 5000) {
        return res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持导出 5000 条候选人，请收紧筛选条件后重试。'
        });
      }

      const records = await services.candidates.listCandidatesForExport({ candidateIds });
      const buffer = await buildCandidateExportWorkbook({
        records,
        includeHrName: false,
        timezone: 'Asia/Shanghai'
      });
      const exportDir = resolveTocExportDirectory(pool, config);
      await fs.mkdir(exportDir, { recursive: true });
      const fileName = buildCandidateExportFileName();
      const filePath = await resolveUniqueFilePath(exportDir, fileName);
      await fs.writeFile(filePath, buffer);
      const quarantineRemoved = await removeMacQuarantine(filePath);

      res.json({
        ok: true,
        path: filePath,
        fileName: path.basename(filePath),
        count: records.length,
        quarantineRemoved
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/data/reveal', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const dataDir = resolveTocDataDirectory(pool, config);
      await fs.mkdir(dataDir, { recursive: true });
      const opener = services.localFileOpener?.openPath
        ? services.localFileOpener
        : { openPath: openLocalPath };
      const openResult = await opener.openPath(dataDir);
      res.json({
        ok: true,
        path: dataDir,
        opened: openResult?.ok !== false
      });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/data/wipe', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      if (req.body?.confirmation !== '清空数据' || req.body?.acknowledged !== true) {
        return res.status(400).json({
          error: 'wipe_confirmation_required',
          message: '清空本地数据需要输入确认文本并勾选不可撤销确认。'
        });
      }

      const counts = await getTocBusinessCounts(pool);
      await wipeTocBusinessData(pool);
      res.json({ ok: true, counts });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/toc/jobs/sync', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.tocAutomation?.startJobSync) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      const result = await services.tocAutomation.startJobSync();
      res.json(result);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      next(error);
    }
  });

  app.post('/api/toc/source/run-once', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.tocAutomation?.startSourceOnce) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      if (!await hasTocLlmConfig({ pool, config })) {
        return res.status(400).json({
          error: 'llm_config_required',
          message: '请先在设置中完成 LLM 接口地址、模型名称和 API Key 配置并测试保存，再发起寻源。'
        });
      }
      const result = await services.tocAutomation.startSourceOnce({
        jobKey: req.body?.jobKey || null,
        targetCount: Number.isFinite(Number(req.body?.targetCount)) ? Number(req.body.targetCount) : null,
        reason: 'manual'
      });
      const { finished: _finished, ...payload } = result;
      res.json(payload);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (error.message === 'job_not_found') {
        return res.status(404).json({ error: 'job_not_found', message: '请先同步 BOSS 职位。' });
      }
      if (error.message === 'run_already_active') {
        return res.status(409).json({
          error: 'run_already_active',
          runId: error.runId || null,
          message: '当前已有寻源/跟进任务在执行，请等待完成后再发起新的手动寻源。'
        });
      }
      if (error.message === 'source_loop_not_configured') {
        return res.status(503).json({ error: 'source_loop_not_configured', message: 'BOSS 自动化未启用。' });
      }
      next(error);
    }
  });

  app.post('/api/toc/inbox-drain/run-once', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.tocAutomation?.startInboxDrainOnce) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      const bodyMax = req.body && Object.prototype.hasOwnProperty.call(req.body, 'maxThreads')
        ? req.body.maxThreads
        : null;
      const savedMax = bodyMax == null
        ? await getAppSetting(pool, 'manual_inbox_drain_limit')
        : null;
      const maxThreads = normalizeInboxDrainLimit(bodyMax == null ? savedMax : bodyMax, 3);
      const result = await services.tocAutomation.startInboxDrainOnce({
        maxThreads,
        reason: 'manual'
      });
      const { finished: _finished, ...payload } = result;
      res.json({ ...payload, maxThreads });
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (error.message === 'run_already_active') {
        return res.status(409).json({
          error: 'run_already_active',
          runId: error.runId || null,
          message: '当前已有寻源/跟进任务在执行，请等待完成后再处理新回复。'
        });
      }
      if (error.message === 'job_not_found') {
        return res.status(404).json({ error: 'job_not_found', message: '请先同步 BOSS 职位。' });
      }
      if (error.message === 'followup_loop_not_configured') {
        return res.status(503).json({ error: 'followup_loop_not_configured', message: 'BOSS 消息处理未启用。' });
      }
      next(error);
    }
  });

  app.get('/api/dashboard/summary', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const summary = await services.dashboard.getSummary({ hrAccountId: scope.hrAccountId, departmentId: scope.departmentId });
      res.json(summary);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/system/upgrade/status', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      const status = await updateService.getStatus();
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/system/upgrade/check', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      const update = await updateService.checkForUpdate();
      res.json(update);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/system/upgrade/start', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      if (!requireUpgradeStartGuard(req, res)) return;
      const version = req.body?.version || req.body?.targetVersion;
      if (!version) {
        return res.status(400).json({
          error: 'target_version_required',
          message: '请先检查更新并指定明确目标版本。'
        });
      }
      const job = await updateService.startOnlineUpgrade(version);
      res.status(202).json(job);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/system/upgrade/logs', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      const result = await updateService.getLogs(Number(req.query.limit) || undefined);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/dashboard/sync-recruit-data', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id || req.body?.hrAccountId;
      const result = await services.dashboard.syncRecruitData({ ...req.body, hrAccountId });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // PRD V3 §6.5：配额状态机（自动 sync retry-then-skip + 手动兜底）
  // /api/quota/state：HR 拉当前 quota 快照（含 manual fallback active flag）
  // /api/quota/manual-total：HR 在 UI 输入今日总配额，激活本地扣减模式
  app.get('/api/quota/state', async (req, res, next) => {
    try {
      if (!services.quota) return res.status(503).json({ error: 'quota_service_unavailable' });
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) return res.status(400).json({ error: 'hr_account_id_required' });
      const state = await services.quota.getQuotaState({ hrAccountId });
      res.json(state);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/quota/manual-total', async (req, res, next) => {
    try {
      if (!services.quota) return res.status(503).json({ error: 'quota_service_unavailable' });
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) return res.status(400).json({ error: 'hr_account_id_required' });
      const total = Number(req.body?.total);
      const result = await services.quota.setManualTotal({ hrAccountId, total });
      res.json(result);
    } catch (error) {
      if (error?.message === 'invalid_total') {
        return res.status(400).json({ error: 'invalid_total', message: 'total 必须是正整数' });
      }
      next(error);
    }
  });

  app.get('/api/admin/dashboard/hr-overview', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const departmentId = isSystemAdmin(req.user) ? undefined : req.user.department_id;
      const items = await services.dashboard.getHrOverview({ departmentId });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  // 失败诊断：列出 followup_loop_failed / source_loop_failed 等 *_failed 事件，
  // 带 HR / 部门 / 错误类型聚合，前端在 admin-diagnostics 视图消费。
  app.get('/api/admin/diagnostics/failed-runs', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!services.diagnostics) {
        return res.status(503).json({ error: 'diagnostics_unavailable' });
      }
      const departmentId = isSystemAdmin(req.user) ? null : (req.user.department_id || null);
      const since = req.query.since || null;
      const errorType = req.query.errorType || null;
      const requestedHrId = req.query.hrAccountId ? Number(req.query.hrAccountId) : null;
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50));
      const offset = (page - 1) * pageSize;

      // dept_admin 不能跨部门查 HR
      if (departmentId && requestedHrId) {
        const check = await pool?.query(
          'select id from hr_accounts where id = $1 and department_id = $2 limit 1',
          [requestedHrId, departmentId]
        );
        if (!check?.rows?.length) {
          return res.status(403).json({ error: 'forbidden_hr_account', message: '无权查看该 HR 的诊断数据' });
        }
      }

      const [items, filteredTotal, aggregate] = await Promise.all([
        services.diagnostics.listFailedRuns({
          since,
          hrAccountId: requestedHrId,
          errorType,
          departmentId,
          limit: pageSize,
          offset
        }),
        services.diagnostics.countFailedRuns({
          since,
          hrAccountId: requestedHrId,
          errorType,
          departmentId
        }),
        services.diagnostics.aggregateFailures({ since, departmentId })
      ]);

      res.json({
        items,
        page,
        pageSize,
        // filteredTotal: 当前 since/errorType/hrAccountId 过滤下的命中总数，
        //                用于分页器；total 仍然给到 aggregate 总数以保持回退兼容。
        filteredTotal,
        total: aggregate.total,
        aggregate
      });
    } catch (error) {
      next(error);
    }
  });

  // 截图查看：路径必须在诊断目录下，扩展名只接受常见图片格式；
  // dept_admin 还需校验路径属于本部门 HR 的事件，避免直接拼路径越权窥视他部门。
  app.get('/api/admin/diagnostics/screenshot', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const requestedPath = req.query.path;
      if (!requestedPath || typeof requestedPath !== 'string') {
        return res.status(400).json({ error: 'path_required' });
      }

      const projectRoot = path.resolve(__dirname, '..');
      const diagDir = path.resolve(config.diagnosticRoot || path.join(projectRoot, 'tmp', 'diag'));
      const candidate = path.isAbsolute(requestedPath)
        ? path.resolve(requestedPath)
        : path.resolve(projectRoot, requestedPath);

      // 路径越界防护：解析后必须严格在 diagDir 下
      if (candidate !== diagDir && !candidate.startsWith(diagDir + path.sep)) {
        return res.status(403).json({ error: 'path_out_of_scope' });
      }
      const ext = path.extname(candidate).toLowerCase();
      if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
        return res.status(400).json({ error: 'invalid_extension' });
      }

      // 部门权限：非 system_admin 必须在该部门可见的事件里查得到这条 path
      if (!isSystemAdmin(req.user) && req.user.department_id) {
        const owns = await pool?.query(
          `select 1
             from sourcing_run_events e
             join sourcing_runs r on r.id = e.run_id
             join hr_accounts ha on ha.id = r.hr_account_id
            where e.payload->>'screenshotPath' = $1
              and ha.department_id = $2
            limit 1`,
          [requestedPath, req.user.department_id]
        );
        if (!owns?.rows?.length) {
          return res.status(403).json({ error: 'forbidden_screenshot' });
        }
      }

      try {
        await fs.access(candidate);
      } catch {
        return res.status(404).json({ error: 'screenshot_not_found' });
      }

      const contentType = ext === '.png' ? 'image/png' : 'image/jpeg';
      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=300'
      });
      createReadStream(candidate).pipe(res);
    } catch (error) {
      next(error);
    }
  });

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

  app.get('/api/browser/screenshot', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      try {
        const includeViewport = req.query.viewport === '1';
        const result = await client.captureAnyScreenshot({ format: 'jpeg', quality: 60, includeViewport });
        const buffer = Buffer.from(result.data, 'base64');
        const headers = {
          'Content-Type': 'image/jpeg',
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
          'X-Page-Url': encodeURIComponent(result.url || ''),
          'X-Page-Title': encodeURIComponent(result.title || '')
        };
        if (result.viewport) {
          headers['X-Viewport-Width'] = String(result.viewport.width || 0);
          headers['X-Viewport-Height'] = String(result.viewport.height || 0);
        }
        res.set(headers);
        res.send(buffer);
      } catch (err) {
        res.status(502).json({ error: 'screenshot_failed', message: err.message });
      }
    } catch (error) { next(error); }
  });

  app.post('/api/browser/click', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { x, y } = req.body;
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.clickOnAnyPage({ x, y });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/browser/type', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { text } = req.body || {};
      if (typeof text !== 'string' || text.length === 0) {
        return res.status(400).json({ error: 'missing_text', message: '请输入要发送到浏览器的文字' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.typeTextOnAnyPage({ text });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/browser/key', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const keyPayload = resolveLiveViewManualKey(req.body?.key);
      if (!keyPayload) {
        return res.status(400).json({ error: 'unsupported_key', message: '当前仅支持 Enter、Tab、Escape、Backspace、Delete' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.pressKeyOnAnyPage(keyPayload);
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/browser/scroll', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { x, y, deltaX, deltaY } = req.body || {};
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates', message: '滚动操作需要目标坐标' });
      }
      if ((Number(deltaX) || 0) === 0 && (Number(deltaY) || 0) === 0) {
        return res.status(400).json({ error: 'missing_wheel_delta', message: '滚动操作需要 deltaX 或 deltaY' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.scrollOnAnyPage({ x, y, deltaX, deltaY });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.get('/api/jobs', async (req, res, next) => {
    try {
      const admin = req.user && isAdminRole(req.user);
      const scope = resolveHrScope(req) || {};
      const items = await services.jobs.listJobs({ hrAccountId: scope.hrAccountId, departmentId: scope.departmentId, includeHrName: admin });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/jobs/:bossEncryptJobId', async (req, res, next) => {
    try {
      const item = await services.jobs.getJobDetail(req.params.bossEncryptJobId);
      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }
      if (pool && !canAccessJob(req.user, item)) {
        res.status(403).json({
          error: 'forbidden',
          message: '无权访问该职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/jobs/:bossEncryptJobId/followup-image', async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      res.json({ image: publicImageMetadata(job.followup_image) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/jobs/:bossEncryptJobId/followup-image', followupImageRawParser, async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;

      const metadata = await followupImageStore.writeImage({
        bossEncryptJobId: req.params.bossEncryptJobId,
        buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        contentType: req.get('content-type'),
        originalName: decodeHeaderFileName(req.get('x-file-name') || req.query?.fileName || '')
      });
      const updated = await services.jobs.setFollowupImage(req.params.bossEncryptJobId, metadata);
      if (!updated) {
        await followupImageStore.deleteImage(metadata).catch(() => false);
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      await followupImageStore.deleteImage(job.followup_image).catch(() => false);
      res.json({ image: publicImageMetadata(updated.followup_image) });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/jobs/:bossEncryptJobId/followup-image/file', async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      if (!job.followup_image?.storedPath) {
        res.status(404).json({ error: 'followup_image_not_found', message: '未配置跟进图片。' });
        return;
      }
      const { absolutePath, stat } = await followupImageStore.statImage(job.followup_image);
      res.type(job.followup_image.mimeType);
      res.set('Content-Length', String(stat.size));
      res.set('Cache-Control', 'private, max-age=60');
      res.set('X-Content-Type-Options', 'nosniff');
      createReadStream(absolutePath).on('error', next).pipe(res);
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.status(404).json({ error: 'followup_image_file_missing', message: '跟进图片文件不存在。' });
        return;
      }
      next(error);
    }
  });

  app.delete('/api/jobs/:bossEncryptJobId/followup-image', async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      const updated = await services.jobs.clearFollowupImage(req.params.bossEncryptJobId);
      if (!updated) {
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      await followupImageStore.deleteImage(job.followup_image).catch(() => false);
      res.json({ image: null });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/jobs/sync', async (req, res, next) => {
    try {
      const result = await services.jobs.triggerSync({ hrAccountId: req.user?.hr_account_id });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/jobs/:bossEncryptJobId/custom-requirement', async (req, res, next) => {
    try {
      const item = await services.jobs.updateJobCustomRequirement(
        req.params.bossEncryptJobId,
        req.body?.customRequirement
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/jobs/:bossEncryptJobId/enterprise-knowledge', async (req, res, next) => {
    try {
      const item = await services.jobs.updateJobEnterpriseKnowledge(
        req.params.bossEncryptJobId,
        req.body?.enterpriseKnowledge
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/jobs/:bossEncryptJobId/reply-rule-prompt', async (req, res, next) => {
    try {
      const item = await services.jobs.updateJobReplyRulePrompt(
        req.params.bossEncryptJobId,
        req.body?.replyRulePrompt
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/jobs/:bossEncryptJobId/sourcing-customization', async (req, res, next) => {
    try {
      const item = await services.jobs.updateJobSourcingCustomization(
        req.params.bossEncryptJobId,
        req.body?.sourcingCustomization
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/jobs/:bossEncryptJobId/recommend-filters', async (req, res, next) => {
    try {
      const item = await services.jobs.updateJobRecommendFilters(
        req.params.bossEncryptJobId,
        req.body?.recommendFilters
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/jobs/batch', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.jobs.upsertJobsBatch(req.body);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/runs', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));

      const result = await services.agent.listRuns({
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        status: req.query.status || '',
        mode: req.query.mode || '',
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        page,
        pageSize
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/runs/:runId/events', async (req, res, next) => {
    try {
      const runScope = await getRunScope(req.params.runId);
      if (runScope && !canAccessRun(req.user, runScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权查看该任务执行记录。' });
      }

      const result = await services.agent.listRunEvents(req.params.runId, {
        afterId: Number(req.query.afterId || 0)
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/runs/:runId', async (req, res, next) => {
    try {
      const runScope = await getRunScope(req.params.runId);
      if (runScope && !canAccessRun(req.user, runScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权查看该任务执行详情。' });
      }

      const item = await services.agent.getRun(req.params.runId);
      if (!item) {
        res.status(404).json({
          error: 'run_not_found',
          message: '未找到对应执行任务。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/candidates', async (req, res, next) => {
    try {
      const admin = req.user && isAdminRole(req.user);
      const scope = resolveHrScope(req) || {};
      const result = await services.candidates.listCandidates({
        jobKey: req.query.jobKey,
        status: req.query.status,
        resumeState: req.query.resumeState,
        phoneState: req.query.phoneState,
        wechatState: req.query.wechatState,
        keyword: req.query.keyword,
        dateField: req.query.dateField,
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        page: req.query.page ? Number(req.query.page) : undefined,
        pageSize: req.query.pageSize ? Number(req.query.pageSize) : undefined,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        includeHrName: admin
      });

      if (Array.isArray(result)) {
        res.json({
          items: result,
          pagination: {
            page: 1,
            pageSize: result.length,
            total: result.length,
            totalPages: result.length ? 1 : 0
          }
        });
        return;
      }

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/candidates/ids', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const result = await services.candidates.listCandidateIds({
        jobKey: req.query.jobKey,
        status: req.query.status,
        resumeState: req.query.resumeState,
        phoneState: req.query.phoneState,
        wechatState: req.query.wechatState,
        keyword: req.query.keyword,
        dateField: req.query.dateField,
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });
      res.json(result || { ids: [], total: 0 });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/candidates/:candidateId', async (req, res, next) => {
    try {
      const item = await services.candidates.getCandidateDetail(req.params.candidateId);
      if (!item) {
        res.status(404).json({
          error: 'candidate_not_found',
          message: '未找到对应候选人。'
        });
        return;
      }

      if (req.user && !isSystemAdmin(req.user)) {
        const candidateHrId = item.hr_account_id;
        if (req.user.role === 'hr') {
          if (!candidateHrId || String(candidateHrId) !== String(req.user.hr_account_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权查看该候选人。' });
          }
        } else if (req.user.role === 'dept_admin') {
          // 与 PATCH guard-status 路径保持一致：candidate.hr_account_id 为空时
          // 通过 job 反查部门，反查失败一律拒绝。
          let resolvedDeptId = null;
          if (candidateHrId) {
            const hrDept = await pool?.query('select department_id from hr_accounts where id = $1', [candidateHrId]);
            resolvedDeptId = hrDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId) {
            const jobDept = await pool?.query(
              `select ha.department_id
               from job_candidates jc
               join jobs j on j.id = jc.job_id
               left join hr_accounts ha on ha.id = j.hr_account_id
               where jc.id = $1`,
              [req.params.candidateId]
            );
            resolvedDeptId = jobDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId || String(resolvedDeptId) !== String(req.user.department_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权查看该候选人。' });
          }
        } else {
          return res.status(403).json({ error: 'forbidden' });
        }
      }

      if (services.agent?.getFollowupDecision) {
        item.followupDecision = await services.agent.getFollowupDecision(req.params.candidateId);
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  // 更新候选人风险标记（guard_status）。普通 HR 仅能改自己负责的候选人，
  // 部门管理员仅能改本部门的候选人，系统管理员可以改任何人。
  app.patch('/api/candidates/:candidateId/guard-status', async (req, res, next) => {
    try {
      const validStatuses = ['active', 'manual_hold', 'do_not_contact', 'job_closed'];
      const { guardStatus } = req.body || {};
      if (!validStatuses.includes(guardStatus)) {
        return res.status(400).json({ error: 'invalid_guard_status', message: '风险标记取值不合法' });
      }
      if (!req.user) {
        return res.status(403).json({ error: 'forbidden' });
      }
      // 同时拿候选人挂载的 hr_account_id 与 job_id，用于在 hr_account_id 为空（孤儿数据）时
      // 通过 job 反查部门，避免 dept_admin 因 candidateHrId 短路访问任意孤儿候选人。
      const candidateRow = await pool?.query(
        'select hr_account_id, job_id from job_candidates where id = $1',
        [req.params.candidateId]
      );
      if (!candidateRow?.rows[0]) {
        return res.status(404).json({ error: 'candidate_not_found', message: '未找到对应候选人。' });
      }
      const candidateHrId = candidateRow.rows[0].hr_account_id;
      const candidateJobId = candidateRow.rows[0].job_id;
      if (!isSystemAdmin(req.user)) {
        if (req.user.role === 'hr') {
          if (!candidateHrId || String(candidateHrId) !== String(req.user.hr_account_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权操作该候选人。' });
          }
        } else if (req.user.role === 'dept_admin') {
          // 优先按 candidate.hr_account_id 反查部门；为空则尝试通过 job.hr_account_id 反查；
          // 任一路径都拿不到部门时，对非系统管理员一律拒绝。
          let resolvedDeptId = null;
          if (candidateHrId) {
            const hrDept = await pool?.query('select department_id from hr_accounts where id = $1', [candidateHrId]);
            resolvedDeptId = hrDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId && candidateJobId) {
            const jobDept = await pool?.query(
              'select ha.department_id from jobs j left join hr_accounts ha on ha.id = j.hr_account_id where j.id = $1',
              [candidateJobId]
            );
            resolvedDeptId = jobDept?.rows[0]?.department_id || null;
          }
          if (!resolvedDeptId || String(resolvedDeptId) !== String(req.user.department_id)) {
            return res.status(403).json({ error: 'forbidden', message: '无权操作该候选人。' });
          }
        } else {
          return res.status(403).json({ error: 'forbidden' });
        }
      }
      await pool?.query(
        'update job_candidates set guard_status = $2, updated_at = now() where id = $1',
        [req.params.candidateId, guardStatus]
      );
      res.json({ ok: true, guardStatus });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/candidates/bulk-resume-download', async (req, res, next) => {
    try {
      const candidateIds = normalizeCandidateIds(req.body?.candidateIds);

      if (!candidateIds.length) {
        res.status(400).json({
          error: 'candidate_ids_required',
          message: '请先选择需要下载简历的候选人。'
        });
        return;
      }

      if (candidateIds.length > 200) {
        res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持批量下载 200 份简历。'
        });
        return;
      }

      const scope = resolveHrScope(req) || {};
      const bundleCandidates = await services.candidates.listResumeBundleCandidates({
        candidateIds,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });

      const bundleFiles = [];
      const usedEntryNames = new Set();

      for (const candidate of bundleCandidates) {
        const resumePath = await resolveExistingResumePreviewPath(candidate.resume_path);
        if (!resumePath) {
          continue;
        }

        try {
          const content = await fs.readFile(resumePath);
          bundleFiles.push({
            name: buildResumeBundleEntryName(candidate, resumePath, usedEntryNames),
            data: content,
            mtime: candidate.resume_downloaded_at || null
          });
        } catch (error) {
          if (error.code === 'ENOENT') {
            continue;
          }

          throw error;
        }
      }

      if (!bundleFiles.length) {
        res.status(400).json({
          error: 'resume_bundle_empty',
          message: '所选候选人暂无可下载简历。'
        });
        return;
      }

      const skippedCount = Math.max(candidateIds.length - bundleFiles.length, 0);
      const archive = buildZipArchive(bundleFiles);
      const fileName = buildResumeBundleArchiveName();

      res.type('application/zip');
      res.set('Content-Length', String(archive.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'candidate-resumes.zip'));
      res.set('X-Resume-Bundle-Count', String(bundleFiles.length));
      res.set('X-Resume-Bundle-Skipped', String(skippedCount));
      res.send(archive);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/candidates/export', async (req, res, next) => {
    try {
      const candidateIds = normalizeCandidateIds(req.body?.ids);

      if (!candidateIds.length) {
        res.status(400).json({
          error: 'candidate_ids_required',
          message: '请先选择需要导出的候选人。'
        });
        return;
      }

      if (candidateIds.length > 5000) {
        res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持导出 5000 条候选人，请收紧筛选条件后重试。'
        });
        return;
      }

      const scope = resolveHrScope(req) || {};
      const includeHrName = Boolean(req.user && isAdminRole(req.user));

      const records = await services.candidates.listCandidatesForExport({
        candidateIds,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        includeHrName
      });

      const buffer = await buildCandidateExportWorkbook({
        records,
        includeHrName,
        timezone: 'Asia/Shanghai'
      });

      const fileName = buildCandidateExportFileName();

      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Length', String(buffer.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'candidate-list.xlsx'));
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/resume-preview', async (req, res, next) => {
    try {
      const resumePath = await resolveExistingResumePreviewPath(req.query.path);
      if (!resumePath) {
        res.status(400).json({
          error: 'invalid_resume_path',
          message: '简历路径不合法。'
        });
        return;
      }

      await fs.access(resumePath);
      res.type(path.extname(resumePath));
      res.set('Content-Disposition', 'inline');
      createReadStream(resumePath)
        .on('error', next)
        .pipe(res);
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.status(404).json({
          error: 'resume_not_found',
          message: '未找到对应简历文件。'
        });
        return;
      }

      next(error);
    }
  });

  app.get('/api/task-lock', (_req, res) => {
    const holders = services.taskLock?.getAllHolders?.() || [];
    const holder = holders[0] || null;
    res.json({ busy: holders.length > 0, holder, holders });
  });

  app.get('/api/schedules', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const items = await services.scheduler.listSchedules({
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/schedules', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id;
      if (hrAccountId) {
        let workConfig = await services.scheduler.getWorkConfig(hrAccountId);
        if (!workConfig) {
          workConfig = await services.scheduler.upsertWorkConfig({
            hrAccountId,
            workWindows: [{ start: '09:00', end: '18:00' }],
            queueMode: 'priority',
            enabled: true
          });
        }
      }
      const scheduleInput = normalizeScheduleUpsertInput(req.body);
      const item = await services.scheduler.upsertSchedule({
        ...scheduleInput,
        hrAccountId
      });
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/schedules/:id/trigger', async (req, res, next) => {
    try {
      const scheduleScope = await getScheduleScope(req.params.id);
      if (scheduleScope && !canAccessRun(req.user, scheduleScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权触发该调度任务。' });
      }
      const result = await services.scheduler.triggerSchedule(req.params.id, { manualTrigger: true });
      res.json(result);
    } catch (error) {
      if (error.code === 'plan_active_legacy_disabled' || error.message === 'plan_active_legacy_disabled') {
        return res.status(409).json({
          error: 'plan_active_legacy_disabled',
          message: '已启用 Agent 排班，旧自动化调度任务不可手动触发。请前往 Agent 排班配置时段。'
        });
      }
      next(error);
    }
  });

  app.delete('/api/schedules/:id', async (req, res, next) => {
    try {
      const scheduleScope = await getScheduleScope(req.params.id);
      if (scheduleScope && !canAccessRun(req.user, scheduleScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权删除该调度任务。' });
      }
      const item = await services.scheduler.deleteSchedule(req.params.id);
      res.json({ ok: true, item });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/schedules/:id/toggle', async (req, res, next) => {
    try {
      const scheduleScope = await getScheduleScope(req.params.id);
      if (scheduleScope && !canAccessRun(req.user, scheduleScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权启停该调度任务。' });
      }
      const item = await services.scheduler.toggleSchedule(req.params.id, req.body.enabled);
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  // --- Work config (account-level work windows) ---

  app.get('/api/work-config', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) {
        return res.json({ item: null });
      }
      const item = await services.scheduler.getWorkConfig(hrAccountId);
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/work-config', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { workWindows, queueMode, enabled } = req.body;
      const item = await services.scheduler.upsertWorkConfig({
        hrAccountId,
        workWindows: workWindows || [{ start: '09:00', end: '18:00' }],
        queueMode: queueMode || 'priority',
        enabled
      });
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  // --- Recruitment Plan v3 (灵活化编排) ---
  //
  // 单 HR : 1 BOSS 账号下，Plan 与 boss_account 1:1。HR 角色仅能操作自己的
  // 那个 plan；管理员可以按 hrAccountId 指定。请求里不暴露 plan id —— 一律
  // 通过 hrAccountId 解析对应的 boss_account_id 后再操作 PlanService。

  async function resolveBossAccountForHr(hrAccountId) {
    if (isSqlitePool(pool)) return 1;
    if (!hrAccountId || !pool) return null;
    const result = await pool.query(
      `select id from boss_accounts where hr_account_id = $1 and status = 'active' order by id asc limit 1`,
      [Number(hrAccountId)]
    );
    return result.rows[0]?.id || null;
  }

  function resolvePlanHrAccountId(req, res) {
    if (isSqlitePool(pool)) return 1;
    if (isSystemAdmin(req.user) && req.query.hrAccountId) {
      return Number(req.query.hrAccountId) || null;
    }
    const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId || null;
    if (!hrAccountId) {
      res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      return null;
    }
    return Number(hrAccountId);
  }

  function sendPlanValidationError(res, error) {
    res.status(400).json({
      error: error.code || 'plan_validation_failed',
      message: error.message,
      details: error.details || null
    });
  }

  app.get('/api/plans/me', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.json({ item: null, bossAccountId: null });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      res.json({ item: plan, bossAccountId });
    } catch (error) {
      next(error);
    }
  });

  // 当前正在执行的 Slot + Job（PRD §6.1.3 区块 1 第 3 KPI 数据来源）
  app.get('/api/plans/me/current', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId || !pool) return res.json({ item: null });
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.json({ item: null });
      // 找今日 running 的 plan_slot_run（按 id desc 取最新）
      const runRow = await pool.query(
        `select * from plan_slot_runs
          where plan_id = $1
            and run_date = current_date
            and status = 'running'
          order by id desc limit 1`,
        [plan.id]
      );
      if (!runRow.rows[0]) return res.json({ item: null });
      const slotRun = runRow.rows[0];
      // 在 snapshot.jobs 找 status='running' 的 job；若没有则返回"待机"语义（current_job=null）
      const runningJob = (slotRun.snapshot?.jobs || []).find((j) => j.status === 'running') || null;
      let currentJob = null;
      if (runningJob) {
        const jobLookup = await pool.query(
          `select id, job_key, job_name from jobs where id = $1 limit 1`,
          [runningJob.job_id]
        );
        const jobMeta = jobLookup.rows[0] || {};
        currentJob = {
          job_id: runningJob.job_id,
          job_key: jobMeta.job_key || null,
          job_name: jobMeta.job_name || null,
          allocation_target: runningJob.allocation_target ?? null
        };
      }
      res.json({
        item: {
          slot_run: {
            id: slotRun.id,
            slot_id: slotRun.slot_id,
            slot_type: slotRun.snapshot?.slot_type || null,
            start_minute: slotRun.snapshot?.start_minute,
            end_minute: slotRun.snapshot?.end_minute,
            is_terminal: slotRun.is_terminal,
            started_at: slotRun.started_at
          },
          current_job: currentJob
        }
      });
    } catch (error) {
      next(error);
    }
  });

  // 执行记录（最近 N 条 plan_slot_runs，逆序）
  app.get('/api/plans/me/executions', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId || !pool) return res.json({ items: [] });
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.json({ items: [] });
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      // run_date 用 to_char 在 SQL 层格式化为 'YYYY-MM-DD' 字符串,绕过 node-pg 把
      // DATE 解析成本地午夜 Date 对象再 JSON 序列化成 UTC ISO 的链路 —— 在 UTC+8 时区下
      // 本地 2026-05-13 00:00 = UTC 2026-05-12 16:00,前端 .slice(0,10) 拿到的会变成
      // 前一天,导致 indexTodaysSlotRuns 永远找不到今天的 slot_run,slot 状态永远显示
      // "今天待执行"。
      const rows = await pool.query(
        `select id, slot_id, to_char(run_date, 'YYYY-MM-DD') as run_date,
                status, is_terminal, snapshot,
                started_at, finished_at
           from plan_slot_runs
          where plan_id = $1
          order by started_at desc, id desc
          limit $2`,
        [plan.id, limit]
      );
      // 拼上 job 名（一次 lookup 所有涉及 jobId）避免 N+1
      const jobIds = new Set();
      for (const r of rows.rows) {
        for (const j of (r.snapshot?.jobs || [])) {
          if (j.job_id) jobIds.add(Number(j.job_id));
        }
      }
      let jobNameById = new Map();
      if (jobIds.size > 0) {
        const jobsRows = await pool.query(
          `select id, job_name from jobs where id = any($1::bigint[])`,
          [Array.from(jobIds)]
        );
        for (const j of jobsRows.rows) jobNameById.set(Number(j.id), j.job_name);
      }
      const items = rows.rows.map((r) => ({
        id: r.id,
        slot_id: r.slot_id,
        run_date: r.run_date,
        status: r.status,
        is_terminal: r.is_terminal,
        slot_type: r.snapshot?.slot_type || null,
        start_minute: r.snapshot?.start_minute ?? null,
        end_minute: r.snapshot?.end_minute ?? null,
        started_at: r.started_at,
        finished_at: r.finished_at,
        jobs: (r.snapshot?.jobs || []).map((j) => ({
          job_id: j.job_id,
          job_name: jobNameById.get(Number(j.job_id)) || null,
          allocation_target: j.allocation_target ?? null,
          status: j.status,
          skip_reason: j.skip_reason || null
        })),
        terminal_absorb: r.snapshot?.terminal_absorb || null
      }));
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/plans/me/slots', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.ensurePlan({ bossAccountId, hrAccountId });
      const workConfig = await services.scheduler.getWorkConfig(hrAccountId);
      const workWindowsByDow = workConfig?.work_windows_by_dow || null;
      const slot = await services.plan.upsertSlot({
        planId: plan.id,
        slotType: req.body.slotType,
        startMinute: Number(req.body.startMinute),
        endMinute: Number(req.body.endMinute),
        applicableDays: req.body.applicableDays,
        jobs: req.body.jobs || [],
        workWindowsByDow,
        metadata: req.body.metadata || {}
      });
      res.json({ item: slot });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  app.put('/api/plans/me/slots/:slotId', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.status(404).json({ error: 'plan_not_found' });
      const slotId = Number(req.params.slotId);
      const slotBelongsToPlan = (plan.slots || []).some((s) => Number(s.id) === slotId);
      if (!slotBelongsToPlan) return res.status(404).json({ error: 'slot_not_found' });
      const workConfig = await services.scheduler.getWorkConfig(hrAccountId);
      const workWindowsByDow = workConfig?.work_windows_by_dow || null;
      const slot = await services.plan.upsertSlot({
        planId: plan.id,
        slotId,
        slotType: req.body.slotType,
        startMinute: Number(req.body.startMinute),
        endMinute: Number(req.body.endMinute),
        applicableDays: req.body.applicableDays,
        jobs: req.body.jobs || [],
        workWindowsByDow,
        metadata: req.body.metadata || {}
      });
      res.json({ item: slot });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  app.delete('/api/plans/me/slots/:slotId', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.status(404).json({ error: 'plan_not_found' });
      const slotId = Number(req.params.slotId);
      const slotBelongsToPlan = (plan.slots || []).some((s) => Number(s.id) === slotId);
      if (!slotBelongsToPlan) return res.status(404).json({ error: 'slot_not_found' });
      const item = await services.plan.deleteSlot(slotId);
      res.json({ ok: true, item });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  // 一键应用周模板（PRD §7.4）：仅在空 Plan 状态可用，避免覆盖 HR 现有配置
  app.post('/api/plans/me/apply-template', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const existingPlan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (existingPlan && (existingPlan.slots || []).length > 0) {
        return res.status(409).json({
          error: 'plan_not_empty',
          message: '当前已有排班时段，请先清空再应用模板'
        });
      }
      // Step 1: 工作时间默认 Mon-Fri 09:00-21:00 + Sat 10:00-18:00（如果当前为空才写入）
      const wcRes = await pool.query(
        `select work_windows_by_dow from hr_account_work_config where hr_account_id = $1 limit 1`,
        [hrAccountId]
      );
      const existingByDow = wcRes.rows[0]?.work_windows_by_dow || {};
      const hasAnyByDow = Object.values(existingByDow).some((arr) => Array.isArray(arr) && arr.length > 0);
      const defaultByDow = {
        '0': [],
        '1': [{ start: '09:00', end: '21:00' }],
        '2': [{ start: '09:00', end: '21:00' }],
        '3': [{ start: '09:00', end: '21:00' }],
        '4': [{ start: '09:00', end: '21:00' }],
        '5': [{ start: '09:00', end: '21:00' }],
        '6': [{ start: '10:00', end: '18:00' }]
      };
      const finalByDow = hasAnyByDow ? existingByDow : defaultByDow;
      const exists = wcRes.rows[0];
      if (exists) {
        await pool.query(
          `update hr_account_work_config set work_windows_by_dow = $2, updated_at = current_timestamp where hr_account_id = $1`,
          [hrAccountId, finalByDow]
        );
      } else {
        await pool.query(
          `insert into hr_account_work_config (hr_account_id, work_windows_by_dow) values ($1, $2)`,
          [hrAccountId, finalByDow]
        );
      }
      // Step 2: 取该 HR 的前 2 个 active jobs 作为示例 slot 的岗位
      const jobsRes = await pool.query(
        `select id, job_name from jobs where hr_account_id = $1 and status = 'open' order by id asc limit 2`,
        [hrAccountId]
      );
      const sampleJobs = jobsRes.rows;
      if (sampleJobs.length === 0) {
        return res.status(400).json({
          error: 'no_open_jobs',
          message: '当前 HR 没有处于上架状态的岗位，无法生成示例 Slot'
        });
      }
      // Step 3: 确保 Plan，写入 2 个示例 Slot（Greeting Mon-Fri 09-11 / Followup Mon-Fri 14-16）
      const plan = await services.plan.ensurePlan({ bossAccountId, hrAccountId });
      const monFri = [false, true, true, true, true, true, false];
      const greetingJobs = sampleJobs.map((j, idx) => ({
        jobId: j.id, allocation: 20 - idx * 5, position: idx
      }));
      const followupJobs = sampleJobs.map((j, idx) => ({
        jobId: j.id, position: idx
      }));
      const greetingSlot = await services.plan.upsertSlot({
        planId: plan.id, slotType: 'greeting',
        startMinute: 9 * 60, endMinute: 11 * 60,
        applicableDays: monFri, jobs: greetingJobs,
        workWindowsByDow: finalByDow,
        metadata: { from_template: 'standard_weekday' }
      });
      const followupSlot = await services.plan.upsertSlot({
        planId: plan.id, slotType: 'followup',
        startMinute: 14 * 60, endMinute: 16 * 60,
        applicableDays: monFri, jobs: followupJobs,
        workWindowsByDow: finalByDow,
        metadata: { from_template: 'standard_weekday' }
      });
      res.json({
        ok: true,
        applied_template: 'standard_weekday',
        slots_created: 2,
        sample_jobs: sampleJobs.map((j) => j.job_name),
        slot_ids: [greetingSlot.id, followupSlot.id]
      });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  app.post('/api/plans/me/discard', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.json({ ok: true });
      await services.plan.discardPlan(plan.id, { reason: req.body?.reason || null });
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  // 7 天 work_windows_by_dow 读写：作为 hr_account_work_config 的扩展字段。
  // 旧的 /api/work-config 仍然保留，新的 by-dow 字段独立路径，避免影响旧 UI。
  app.get('/api/work-config/by-dow', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId;
      if (!hrAccountId) return res.json({ item: null });
      const result = await pool.query(
        `select work_windows, work_windows_by_dow, enabled from hr_account_work_config where hr_account_id = $1 limit 1`,
        [Number(hrAccountId)]
      );
      res.json({ item: result.rows[0] || null });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/work-config/by-dow', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const byDow = req.body?.workWindowsByDow || {};
      // 形态：{ "0": [], "1": [{"start":"09:00","end":"21:00"}], ... }
      // 简单形状校验：key 是 "0".."6"，value 是数组
      for (const [k, v] of Object.entries(byDow)) {
        if (!/^[0-6]$/.test(k)) {
          return res.status(400).json({ error: 'invalid_dow_key', message: `非法 dow 键 ${k}` });
        }
        if (!Array.isArray(v)) {
          return res.status(400).json({ error: 'invalid_windows_array' });
        }
      }
      // upsert：保留旧 work_windows 不动（兼容回落）
      const existing = await pool.query(
        `select id from hr_account_work_config where hr_account_id = $1 limit 1`,
        [Number(hrAccountId)]
      );
      if (existing.rows[0]) {
        await pool.query(
          `update hr_account_work_config
              set work_windows_by_dow = $2, updated_at = current_timestamp
            where hr_account_id = $1`,
          [Number(hrAccountId), byDow]
        );
      } else {
        await pool.query(
          `insert into hr_account_work_config (hr_account_id, work_windows_by_dow)
           values ($1, $2)`,
          [Number(hrAccountId), byDow]
        );
      }
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  // ── PIP 三态：runtime-state（PRD §6.6.3）─────────────────────────────────
  // pause_state（running/paused/pip_upserting）+ view_mode（normal/read_only）
  // 都挂在 boss_account 上，本组路由是 HR scoped：拿当前用户绑定的 BOSS 账号。
  function ensureRuntimeStateService(res) {
    if (!services.runtimeState) {
      res.status(503).json({ error: 'runtime_state_unavailable', message: 'runtime-state 服务未启用' });
      return false;
    }
    return true;
  }

  async function resolveRuntimeStateBossAccount(req, res) {
    if (isSqlitePool(pool)) {
      return { hrAccountId: null, bossAccountId: 1 };
    }
    const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId;
    if (!hrAccountId) {
      res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      return null;
    }
    const bossAccountId = await resolveBossAccountForHr(hrAccountId);
    if (!bossAccountId) {
      res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      return null;
    }
    return { hrAccountId: Number(hrAccountId), bossAccountId };
  }

  app.get('/api/runtime-state/me', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const item = await services.runtimeState.getState({ bossAccountId: ctx.bossAccountId });
      res.json({ item, bossAccountId: ctx.bossAccountId });
    } catch (error) { next(error); }
  });

  app.post('/api/runtime-state/pause', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const item = await services.runtimeState.pause({
        bossAccountId: ctx.bossAccountId,
        reason: req.body?.reason || null
      });
      res.json({ ok: true, item });
    } catch (error) { next(error); }
  });

  app.post('/api/runtime-state/resume', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const result = await services.runtimeState.resume({ bossAccountId: ctx.bossAccountId });
      // PRD §6.6.3 候选人来信：Resume 时一次性走 selectChatUnreadFilter 清积压。
      // 本期不主动触发——followup-loop 已支持 unread 模式，下次 dispatcher tick
      // 进入 followup slot 时自然会走到。这里仅记 audit 标记。
      if (result.pending_inbox_hint) {
        result.runtime_state_resumed_with_pending_inbox = true;
      }
      res.json({
        ok: true,
        item: result.state,
        paused_duration_ms: result.paused_duration_ms,
        paused_started_at: result.paused_started_at,
        runtime_state_resumed_with_pending_inbox: !!result.runtime_state_resumed_with_pending_inbox
      });
    } catch (error) { next(error); }
  });

  app.post('/api/runtime-state/view-mode', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const mode = String(req.body?.mode || '').trim();
      if (mode !== 'normal' && mode !== 'read_only') {
        return res.status(400).json({ error: 'invalid_view_mode', message: 'mode 必须是 normal 或 read_only' });
      }
      const item = await services.runtimeState.setViewMode({ bossAccountId: ctx.bossAccountId, mode });
      res.json({ ok: true, item });
    } catch (error) { next(error); }
  });

  // PIP 上下架（PRD §6.6.3）：从岗位详情进入 → 自动 Pause + 跳 BOSS 职位管理 TAB。
  // jobKey 用 boss_encrypt_job_id（与既有 /api/jobs/:bossEncryptJobId/* 保持一致）。
  // 权限：当前 HR 必须拥有这个 job（hr_account_id 匹配；或 system_admin）。
  async function loadJobForPipUpsert(req, res) {
    const job = await services.jobs?.getJobDetail?.(req.params.jobKey);
    if (!job) {
      res.status(404).json({ error: 'job_not_found', message: '未找到对应职位' });
      return null;
    }
    return job;
  }

  app.post('/api/jobs/:jobKey/pip-upsert/start', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const job = await loadJobForPipUpsert(req, res);
      if (!job) return;
      // HR 仅能 PIP 自己名下的岗位；system_admin 不限。
      if (!isSystemAdmin(req.user) && job.hr_account_id && Number(job.hr_account_id) !== ctx.hrAccountId) {
        return res.status(403).json({ error: 'forbidden', message: '无权操作该岗位' });
      }
      const item = await services.runtimeState.startPipUpserting({ bossAccountId: ctx.bossAccountId });
      res.json({
        ok: true,
        item,
        pipUrl: 'https://www.zhipin.com/web/boss/job/list'
      });
    } catch (error) { next(error); }
  });

  app.post('/api/jobs/:jobKey/pip-upsert/finish', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const job = await loadJobForPipUpsert(req, res);
      if (!job) return;
      if (!isSystemAdmin(req.user) && job.hr_account_id && Number(job.hr_account_id) !== ctx.hrAccountId) {
        return res.status(403).json({ error: 'forbidden', message: '无权操作该岗位' });
      }
      const finishResult = await services.runtimeState.finishPipUpserting({ bossAccountId: ctx.bossAccountId });
      // HR 在 PIP 内可能动了岗位上下架 → 立刻刷新本地岗位列表。
      // sync 失败不阻塞 finish（HR 体感是"我已经回来了"），错误信息回写到响应。
      let syncTriggered = false;
      let syncError = null;
      if (services.jobs?.triggerSync) {
        try {
          await services.jobs.triggerSync({ hrAccountId: ctx.hrAccountId });
          syncTriggered = true;
        } catch (err) {
          syncError = err.message || String(err);
        }
      }
      res.json({
        ok: true,
        item: finishResult.state,
        pip_upserting_duration_ms: finishResult.pip_upserting_duration_ms,
        syncTriggered,
        syncError
      });
    } catch (error) { next(error); }
  });

  app.post('/api/runs/:runId/stop', async (req, res, next) => {
    try {
      const runId = Number(req.params.runId);
      const runScope = await getRunScope(runId);
      if (!runScope) {
        return res.status(404).json({ error: 'run_not_found', message: '未找到对应执行任务' });
      }

      if (!canAccessRun(req.user, runScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权停止该任务' });
      }

      const result = isSqlitePool(pool) && services.tocAutomation?.stopRun
        ? await services.tocAutomation.stopRun(runId)
        : await services.scheduler.stopRun(runId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/jobs/:bossEncryptJobId/tasks/:taskType/trigger', async (req, res, next) => {
    try {
      const result = await services.scheduler.triggerJobTask(
        req.params.bossEncryptJobId,
        req.params.taskType,
        { hrAccountId: req.user?.hr_account_id }
      );
      res.json(result);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (error.message === 'job_not_found') {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }
      if (error.code === 'plan_active_legacy_disabled' || error.message === 'plan_active_legacy_disabled') {
        return res.status(409).json({
          error: 'plan_active_legacy_disabled',
          message: '已启用 Agent 排班，旧自动化调度任务不可手动触发。请前往 Agent 排班配置时段。'
        });
      }
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/actions', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.agent.recordAction({
        runId: req.params.runId,
        ...req.body
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.agent.createRun(req.body);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/events', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const payload = normalizeRunEventPayload(req.body, req.params.runId);
      const result = await services.agent.recordRunEvent({
        runId: req.params.runId,
        ...payload
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/candidates', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.agent.upsertCandidate({
        runId: req.params.runId,
        ...req.body
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/import-events', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const importPayload = normalizeImportEventsPayload(req.body, req.params.runId);

      const result = await services.agent.importRunEvents(importPayload);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/complete', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const result = await services.agent.completeRun({
        runId: req.params.runId,
        ...normalizeTerminalPayload(req.body)
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/fail', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const result = await services.agent.failRun({
        runId: req.params.runId,
        ...normalizeTerminalPayload(req.body)
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/agent/candidates/:candidateId/followup-decision', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.agent.getFollowupDecision(req.params.candidateId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/messages', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.agent.recordMessage({
        runId: req.params.runId,
        ...req.body
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/agent/runs/:runId/attachments', async (req, res, next) => {
    try {
      if (req.query.token !== config.agentToken) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }

      const result = await services.agent.recordAttachment({
        runId: req.params.runId,
        ...req.body
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // --- Admin routes (require auth + admin role) ---
  app.get('/api/admin/departments', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      let result;
      if (isSystemAdmin(req.user)) {
        result = await pool?.query('select * from departments order by id');
      } else {
        result = await pool?.query('select * from departments where id = $1 order by id', [req.user.department_id]);
      }
      result ||= { rows: [] };
      res.json({ items: result.rows });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/departments', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const name = (req.body?.name || '').trim();
      if (!name) {
        return res.status(400).json({ error: 'name_required', message: '部门名称不能为空' });
      }
      const exists = await pool?.query('select id from departments where name = $1 limit 1', [name]);
      if (exists?.rows[0]) {
        return res.status(409).json({ error: 'department_name_exists', message: '部门名称已存在' });
      }
      const result = await pool?.query(
        'insert into departments (name) values ($1) returning *',
        [name]
      );
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/departments/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { name, status } = req.body;
      const trimmedName = typeof name === 'string' ? name.trim() : name;
      if (typeof trimmedName === 'string' && trimmedName.length > 0) {
        const exists = await pool?.query(
          'select id from departments where name = $1 and id <> $2 limit 1',
          [trimmedName, req.params.id]
        );
        if (exists?.rows[0]) {
          return res.status(409).json({ error: 'department_name_exists', message: '部门名称已存在' });
        }
      }
      if (status === 'inactive' || status === 'disabled') {
        const hasUsers = await pool?.query(
          'select count(*) from users where department_id = $1', [req.params.id]
        );
        if (parseInt(hasUsers.rows[0].count) > 0) {
          return res.status(400).json({ error: 'department_has_users', message: '该部门下还有用户，无法禁用，请先移除或转移该部门下的所有用户' });
        }
        const hasHr = await pool?.query(
          'select count(*) from hr_accounts where department_id = $1', [req.params.id]
        );
        if (parseInt(hasHr.rows[0].count) > 0) {
          return res.status(400).json({ error: 'department_has_hr_accounts', message: '该部门下还有HR账号，无法禁用，请先移除或转移该部门下的HR账号' });
        }
      }
      const result = await pool?.query(`
        update departments
        set name = coalesce($2, name),
            status = coalesce($3, status),
            updated_at = now()
        where id = $1
        returning *
      `, [req.params.id, trimmedName || null, status]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'department_not_found' });
      }
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/admin/departments/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasUsers = await pool?.query(
        'select count(*) from users where department_id = $1', [req.params.id]
      );
      if (parseInt(hasUsers.rows[0].count) > 0) {
        return res.status(400).json({ error: 'department_has_users', message: '该部门下还有用户，无法删除，请先移除或转移该部门下的所有用户' });
      }
      const hasHr = await pool?.query(
        'select count(*) from hr_accounts where department_id = $1', [req.params.id]
      );
      if (parseInt(hasHr.rows[0].count) > 0) {
        return res.status(400).json({ error: 'department_has_hr_accounts', message: '该部门下还有HR账号，无法删除，请先移除或转移该部门下的HR账号' });
      }
      await pool?.query('delete from departments where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/users', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      let query = `
        select u.id, u.name, u.email, u.phone, u.role, u.department_id,
               u.status, u.expires_at, u.max_hr_accounts,
               d.name as department_name
        from users u
        left join departments d on d.id = u.department_id
      `;
      const values = [];
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ` where u.department_id = $1`;
      }
      query += ' order by u.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/users', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      assertSupportedUserRole(req.body.role);
      if (!isSystemAdmin(req.user)) {
        // 部门管理员只能创建本部门下的普通 HR 用户，不能创建另一个 dept_admin 或 system_admin
        if (req.body.role && req.body.role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能创建 HR 角色的用户' });
        }
        if (!req.body.role) {
          req.body.role = 'hr';
        }
        if (req.body.departmentId && String(req.body.departmentId) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能在自己的部门下创建用户' });
        }
        if (!req.body.departmentId) {
          req.body.departmentId = req.user.department_id;
        }
      }
      const user = await services.auth.createUser(req.body);
      res.json({ item: user });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/users/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const normalize = (v) => (typeof v === 'string' && v.trim() === '' ? null : v);
      const name = normalize(req.body.name);
      const email = normalize(req.body.email);
      const phone = normalize(req.body.phone);
      const role = normalize(req.body.role);
      const departmentId = normalize(req.body.departmentId);
      const status = normalize(req.body.status);
      assertSupportedUserRole(role);
      if (!isSystemAdmin(req.user)) {
        const target = await pool?.query('select department_id, role from users where id = $1', [req.params.id]);
        if (!target?.rows[0] || String(target.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能编辑自己部门的用户' });
        }
        // 部门管理员只能编辑本部门的普通 HR；不能编辑同部门的其他 dept_admin/system_admin
        if (target.rows[0].role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能编辑本部门的 HR 用户' });
        }
        // 不允许把目标角色改为 hr 以外，避免提权
        if (role && role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员不能修改用户角色' });
        }
      }
      if (email) {
        const dup = await pool?.query('select id from users where email = $1 and id <> $2 limit 1', [email, req.params.id]);
        if (dup?.rows[0]) {
          return res.status(409).json({ error: 'email_already_exists', message: '该邮箱已被注册' });
        }
      }
      const fields = ['name', 'email', 'phone', 'role', 'department_id', 'status'];
      const vals = [name, email, phone, role, departmentId, status];
      const setClauses = fields.map((f, i) => `${f} = coalesce($${i + 2}, ${f})`).join(', ');
      const result = await pool?.query(`
        update users
        set ${setClauses}, updated_at = now()
        where id = $1
        returning id, name, email, phone, role, department_id, status, expires_at, max_hr_accounts
      `, [req.params.id, ...vals]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'user_not_found' });
      }
      res.json({ item: result.rows[0] });
    } catch (error) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'email_already_exists', message: '该邮箱已被注册' });
      }
      next(error);
    }
  });

  app.patch('/api/admin/users/:id/limits', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { expiresAt, maxHrAccounts } = req.body;
      const normalizedExpiresAt = normalizeExpiresAt(expiresAt);
      const result = await pool?.query(`
        update users
        set expires_at = $2,
            max_hr_accounts = coalesce($3, max_hr_accounts),
            updated_at = now()
        where id = $1
        returning id, name, email, role, department_id, status, expires_at, max_hr_accounts
      `, [req.params.id, normalizedExpiresAt, maxHrAccounts]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'user_not_found' });
      }
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/users/:id/reset-password', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!isSystemAdmin(req.user)) {
        const target = await pool?.query('select department_id, role from users where id = $1', [req.params.id]);
        if (!target?.rows[0] || String(target.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能重置本部门用户的密码' });
        }
        if (target.rows[0].role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能重置本部门 HR 用户的密码' });
        }
      }
      const { password } = req.body;
      if (!password || password.length < 6) {
        return res.status(400).json({ error: 'password_too_short', message: '密码不能少于6位' });
      }
      const bcrypt = require('bcryptjs');
      const hash = await bcrypt.hash(password, 10);
      await pool?.query('update users set password_hash = $2, updated_at = now() where id = $1', [req.params.id, hash]);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/admin/users/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (String(req.params.id) === String(req.user.id)) {
        return res.status(400).json({ error: 'cannot_delete_self', message: '不能删除自己的账号' });
      }
      if (!isSystemAdmin(req.user)) {
        const target = await pool?.query('select department_id, role from users where id = $1', [req.params.id]);
        if (!target?.rows[0] || String(target.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能删除本部门用户' });
        }
        if (target.rows[0].role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能删除本部门 HR 用户' });
        }
      }
      const hasHr = await pool?.query(
        'select count(*) from hr_accounts where user_id = $1', [req.params.id]
      );
      if (parseInt(hasHr.rows[0].count) > 0) {
        return res.status(400).json({ error: 'user_has_hr_account', message: '该用户关联了HR账号，请先解除关联' });
      }
      const isManager = await pool?.query(
        'select count(*) from hr_accounts where manager_user_id = $1', [req.params.id]
      );
      if (parseInt(isManager.rows[0].count) > 0) {
        return res.status(400).json({ error: 'user_is_hr_manager', message: '该用户是其他HR账号的管理者，请先变更管理者' });
      }
      await pool?.query('delete from users where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/hr-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      let query = `
        select ha.id, ha.name, ha.status, ha.notes,
               ha.user_id, ha.department_id, ha.manager_user_id,
               u.name as user_name, u.email as user_email,
               d.name as department_name
        from hr_accounts ha
        join users u on u.id = ha.user_id
        left join departments d on d.id = ha.department_id
      `;
      const values = [];
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ` where ha.department_id = $1`;
      }
      query += ' order by ha.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/hr-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { userId, departmentId, managerUserId, name, notes } = req.body;
      if (!isSystemAdmin(req.user)) {
        const deptId = departmentId || req.user.department_id;
        if (String(deptId) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能在自己的部门下创建HR账号' });
        }
        // 同 PATCH 路径：被关联的用户必须属于本部门
        const ids = [userId, managerUserId].filter(Boolean);
        if (ids.length > 0) {
          const targetUsers = await pool?.query(
            'select id, department_id, status from users where id = any($1::int[])',
            [ids]
          );
          if ((targetUsers?.rows?.length || 0) !== ids.length) {
            return res.status(400).json({ error: 'user_not_found', message: '关联的用户不存在' });
          }
          for (const u of targetUsers.rows) {
            if (String(u.department_id) !== String(req.user.department_id)) {
              return res.status(403).json({ error: 'forbidden', message: '关联的用户必须属于本部门' });
            }
            if (u.status !== 'active') {
              return res.status(400).json({ error: 'invalid_user_status', message: '关联的用户必须是启用状态' });
            }
          }
        }
        if (req.user.max_hr_accounts > 0) {
          const countResult = await pool?.query(
            'select count(*) from hr_accounts where department_id = $1',
            [req.user.department_id]
          );
          if (parseInt(countResult.rows[0].count) >= req.user.max_hr_accounts) {
            return res.status(400).json({
              error: 'hr_account_limit_reached',
              message: `HR账号数量已达上限（${req.user.max_hr_accounts}个），请联系系统管理员`
            });
          }
        }
      }
      const licenseStatus = await getHrAccountLicenseStatus({
        pool,
        license: req.license
      });
      if (!licenseStatus.allowed) {
        return res.status(400).json({
          error: licenseStatus.error,
          message: licenseStatus.message,
          limit: licenseStatus.limit,
          activeCount: licenseStatus.activeCount
        });
      }
      const result = await pool?.query(`
        insert into hr_accounts (user_id, department_id, manager_user_id, name, notes)
        values ($1, $2, $3, $4, $5)
        returning *
      `, [userId, departmentId || null, managerUserId || null, name, notes || null]);
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/admin/hr-accounts/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!isSystemAdmin(req.user)) {
        const ha = await pool?.query('select department_id from hr_accounts where id = $1', [req.params.id]);
        if (!ha?.rows[0] || String(ha.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能编辑自己部门的HR账号' });
        }
        if (req.body.departmentId && String(req.body.departmentId) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '不能将HR账号迁出本部门' });
        }
      }
      const normalizeStr = (v) => (typeof v === 'string' && v.trim() === '' ? null : v);
      const name = normalizeStr(req.body.name);
      const status = normalizeStr(req.body.status);
      const notes = req.body.notes === undefined ? null : req.body.notes; // 允许清空备注
      const managerUserId = normalizeStr(req.body.managerUserId);
      const userId = normalizeStr(req.body.userId);
      const departmentId = normalizeStr(req.body.departmentId);

      // 安全校验：dept_admin 改 user_id / manager_user_id 时，被关联的用户必须属于本部门，
      // 否则会通过把外部门用户绑到本部门 HR 账号、再让其登录的方式跨部门访问数据。
      // system_admin 不受此限制（可以做跨部门重新分配）。
      if (!isSystemAdmin(req.user) && (userId || managerUserId)) {
        const ids = [userId, managerUserId].filter(Boolean);
        const targetUsers = await pool?.query(
          'select id, department_id, status, role from users where id = any($1::int[])',
          [ids]
        );
        const targetDeptId = String(req.user.department_id);
        for (const u of targetUsers?.rows || []) {
          if (String(u.department_id) !== targetDeptId) {
            return res.status(403).json({
              error: 'forbidden',
              message: '关联的用户必须属于本部门'
            });
          }
          if (u.status !== 'active') {
            return res.status(400).json({
              error: 'invalid_user_status',
              message: '关联的用户必须是启用状态'
            });
          }
        }
        if ((targetUsers?.rows?.length || 0) !== ids.length) {
          return res.status(400).json({
            error: 'user_not_found',
            message: '关联的用户不存在'
          });
        }
      }
      // notes 用 coalesce 不允许清空，这里走 case 判断：传 null 时不动，传字符串时覆盖
      const result = await pool?.query(`
        update hr_accounts
        set name = coalesce($2, name),
            status = coalesce($3, status),
            notes = case when $4::text is null then notes else $4 end,
            manager_user_id = coalesce($5, manager_user_id),
            user_id = coalesce($6, user_id),
            department_id = coalesce($7, department_id),
            updated_at = now()
        where id = $1
        returning *
      `, [req.params.id, name, status, notes, managerUserId, userId, departmentId]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'hr_account_not_found' });
      }

      // 级联停用：HR 停用时，关联的 BOSS 账号和浏览器实例也应停用
      if (status === 'inactive') {
        const bossIds = await pool?.query(
          "select id from boss_accounts where hr_account_id = $1 and status = 'active'",
          [req.params.id]
        );
        if (bossIds.rows.length > 0) {
          await pool?.query(
            "update boss_accounts set status = 'inactive', updated_at = now() where hr_account_id = $1 and status = 'active'",
            [req.params.id]
          );
          const ids = bossIds.rows.map(r => r.id);
          await pool?.query(
            `update browser_instances set status = 'disabled', current_run_id = null, updated_at = now()
             where boss_account_id = any($1) and status != 'disabled'`,
            [ids]
          );
        }
        // 停用关联的调度任务
        await pool?.query(
          "update scheduled_jobs set enabled = false, updated_at = now() where hr_account_id = $1 and enabled = true",
          [req.params.id]
        );
      }

      // 级联启用：HR 重新启用时，恢复关联的 BOSS 账号和浏览器实例
      if (status === 'active') {
        await pool?.query(
          "update boss_accounts set status = 'active', updated_at = now() where hr_account_id = $1 and status = 'inactive'",
          [req.params.id]
        );
        const bossIds = await pool?.query(
          "select id from boss_accounts where hr_account_id = $1",
          [req.params.id]
        );
        if (bossIds.rows.length > 0) {
          const ids = bossIds.rows.map(r => r.id);
          await pool?.query(
            `update browser_instances set status = 'idle', updated_at = now()
             where boss_account_id = any($1) and status = 'disabled'`,
            [ids]
          );
        }
      }

      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  app.delete('/api/admin/hr-accounts/:id', async (req, res, next) => {
    let transactionStarted = false;
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasBoss = await pool?.query(
        'select count(*) from boss_accounts where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasBoss.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_boss_accounts', message: '该HR账号下还有BOSS账号，请先删除关联的BOSS账号' });
      }
      const hasJobs = await pool?.query(
        'select count(*) from jobs where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasJobs.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_jobs', message: '该HR账号下还有职位数据，无法删除' });
      }
      const hasRuns = await pool?.query(
        'select count(*) from sourcing_runs where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasRuns.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_runs', message: '该HR账号下还有执行记录，无法删除' });
      }
      const hasCandidates = await pool?.query(
        'select count(*) from job_candidates where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasCandidates.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_candidates', message: '该HR账号下还有候选人数据，无法删除' });
      }
      const hasSchedules = await pool?.query(
        'select count(*) from scheduled_jobs where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasSchedules.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_schedules', message: '该HR账号下还有调度任务，无法删除' });
      }
      await pool?.query('begin');
      transactionStarted = true;
      await pool?.query('delete from hr_account_work_config where hr_account_id = $1', [req.params.id]);
      await pool?.query('delete from hr_accounts where id = $1', [req.params.id]);
      await pool?.query('commit');
      transactionStarted = false;
      res.json({ ok: true });
    } catch (error) {
      if (transactionStarted) {
        await pool?.query('rollback').catch(() => {});
      }
      next(error);
    }
  });

  // --- BOSS accounts ---
  app.get('/api/admin/boss-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const values = [];
      let query = `
        select ba.*, ha.name as hr_account_name
        from boss_accounts ba
        left join hr_accounts ha on ha.id = ba.hr_account_id
      `;
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ' where ha.department_id = $1';
      }
      query += ' order by ba.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/boss-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { hrAccountId, bossLoginName, displayName } = req.body;
      const result = await pool?.query(`
        insert into boss_accounts (hr_account_id, boss_login_name, display_name)
        values ($1, $2, $3) returning *
      `, [hrAccountId, bossLoginName || null, displayName || null]);
      res.json({ item: result.rows[0] });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/boss-accounts/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { bossLoginName, displayName, status } = req.body;
      const result = await pool?.query(`
        update boss_accounts
        set boss_login_name = coalesce($2, boss_login_name),
            display_name = coalesce($3, display_name),
            status = coalesce($4, status),
            updated_at = now()
        where id = $1 returning *
      `, [req.params.id, bossLoginName, displayName, status]);
      if (!result.rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ item: result.rows[0] });
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/boss-accounts/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasBi = await pool?.query('select count(*) from browser_instances where boss_account_id = $1', [req.params.id]);
      if (parseInt(hasBi.rows[0].count) > 0) {
        return res.status(400).json({ error: 'has_browser_instances', message: '该BOSS账号下还有浏览器实例，请先删除' });
      }
      await pool?.query('delete from boss_accounts where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  // --- Browser instances ---
  app.get('/api/admin/browser-instances', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const values = [];
      let query = `
        select bi.*, ba.boss_login_name, ba.display_name as boss_display_name,
               ba.hr_account_id, ha.name as hr_account_name,
               t.name as tunnel_name, t.enabled as tunnel_enabled, t.status as tunnel_status,
               s.state as boss_auth_state, s.reason as boss_auth_reason,
               s.evidence as boss_auth_evidence, s.changed_at as boss_auth_changed_at
        from browser_instances bi
        left join boss_accounts ba on ba.id = bi.boss_account_id
        left join hr_accounts ha on ha.id = ba.hr_account_id
        left join tunnels t on t.id = bi.tunnel_id
        left join boss_account_auth_state s on s.boss_account_id = ba.id
      `;
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ' where ha.department_id = $1';
      }
      query += ' order by bi.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows, bindingHost: browserBindingHost });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { bossAccountId, instanceName, tunnelId } = req.body;
      if (!bossAccountId) {
        return res.status(400).json({ error: 'missing_fields', message: 'bossAccountId 必填' });
      }
      try {
        const accountResult = await pool?.query(
          'select id, boss_login_name, display_name from boss_accounts where id = $1',
          [Number(bossAccountId)]
        );
        const account = accountResult?.rows?.[0];
        if (!account) {
          return res.status(404).json({ error: 'boss_account_not_found', message: '未找到关联的 BOSS 账号' });
        }
        const binding = buildGeneratedBrowserBinding(account, await getNextBrowserDebugPort(pool), browserBindingHost);
        const result = await pool?.query(`
          insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, user_data_dir, download_dir, debug_port, host, tunnel_id)
          values ($1, $2, $3, $4, $5, $6, $7, $8) returning *
        `, [
          Number(bossAccountId),
          instanceName || null,
          binding.cdpEndpoint,
          binding.userDataDir,
          binding.downloadDir,
          binding.debugPort,
          binding.host,
          tunnelId || null
        ]);
        res.json({ item: result.rows[0] });
      } catch (err) {
        if (err && err.code === '23505') {
          return res.status(409).json({
            error: 'duplicate_instance',
            message: '端口或 profile 目录已被其它浏览器实例占用，无法新增'
          });
        }
        throw err;
      }
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/browser-instances/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { instanceName, status, tunnelId } = req.body;
      const tunnelIdParam = tunnelId === undefined ? undefined : (tunnelId === null || tunnelId === '' ? null : Number(tunnelId));
      try {
        const result = await pool?.query(`
          update browser_instances
          set instance_name = coalesce($2, instance_name),
              status = coalesce($3, status),
              tunnel_id = case when $5::boolean then $4::bigint else tunnel_id end,
              updated_at = now()
          where id = $1 returning *
        `, [req.params.id, instanceName, status, tunnelIdParam ?? null, tunnelIdParam !== undefined]);
        if (!result.rows[0]) return res.status(404).json({ error: 'not_found' });
        res.json({ item: result.rows[0] });
      } catch (err) {
        if (err && err.code === '23505') {
          return res.status(409).json({
            error: 'duplicate_instance',
            message: '端口或 profile 目录已被其它浏览器实例占用，无法修改'
          });
        }
        throw err;
      }
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/browser-instances/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasRuns = await pool?.query(
        'select count(*) from sourcing_runs where browser_instance_id = $1', [req.params.id]
      );
      if (parseInt(hasRuns.rows[0].count) > 0) {
        return res.status(400).json({ error: 'browser_instance_has_runs', message: '该浏览器实例还有关联的执行记录，无法删除' });
      }
      await pool?.query('delete from browser_instances where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  // --- BOSS 账号停摆状态（登录失效 / 风控验证）---
  app.get('/api/admin/boss-auth-state', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!services.bossAuthState) return res.json({ items: [] });
      const departmentId = isSystemAdmin(req.user) ? null : (req.user.department_id || null);
      const items = await services.bossAuthState.listPaused({ departmentId });
      res.json({ items });
    } catch (error) { next(error); }
  });

  // 管理员手动恢复：HR 已经在 Chrome 里重新登录 / 完成验证后调用，
  // 解除停摆状态并触发一次 catch-up tick 重新派任务。
  app.post('/api/admin/boss-accounts/:id/auth-state/clear', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!services.bossAuthState) return res.status(503).json({ error: 'service_unavailable' });
      const bossAccountId = Number(req.params.id);
      if (!Number.isFinite(bossAccountId) || bossAccountId <= 0) {
        return res.status(400).json({ error: 'invalid_id' });
      }
      // dept_admin 只能清自己部门的账号
      if (!isSystemAdmin(req.user)) {
        const r = await pool?.query(
          `select ha.department_id
           from boss_accounts ba
           left join hr_accounts ha on ha.id = ba.hr_account_id
           where ba.id = $1`,
          [bossAccountId]
        );
        const deptId = r?.rows?.[0]?.department_id;
        if (!deptId || Number(deptId) !== Number(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden' });
        }
      }
      const cleared = await services.bossAuthState.clearByBossAccount(bossAccountId);
      res.json({ ok: cleared });
    } catch (error) { next(error); }
  });

  app.get('/api/admin/browser-instances/:id/screenshot', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      try {
        const includeViewport = req.query.viewport === '1';
        const result = await client.captureAnyScreenshot({ format: 'jpeg', quality: 60, includeViewport });
        const buffer = Buffer.from(result.data, 'base64');
        const headers = {
          'Content-Type': 'image/jpeg',
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
          'X-Page-Url': encodeURIComponent(result.url || ''),
          'X-Page-Title': encodeURIComponent(result.title || '')
        };
        if (result.viewport) {
          headers['X-Viewport-Width'] = String(result.viewport.width || 0);
          headers['X-Viewport-Height'] = String(result.viewport.height || 0);
        }
        res.set(headers);
        res.send(buffer);
      } catch (err) {
        res.status(502).json({ error: 'screenshot_failed', message: err.message });
      }
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances/:id/click', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { x, y } = req.body;
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.clickOnAnyPage({ x, y });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances/:id/type', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { text } = req.body || {};
      if (typeof text !== 'string' || text.length === 0) {
        return res.status(400).json({ error: 'missing_text', message: '请输入要发送到浏览器的文字' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.typeTextOnAnyPage({ text });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances/:id/key', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const keyPayload = resolveLiveViewManualKey(req.body?.key);
      if (!keyPayload) {
        return res.status(400).json({ error: 'unsupported_key', message: '当前仅支持 Enter、Tab、Escape、Backspace、Delete' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.pressKeyOnAnyPage(keyPayload);
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances/:id/scroll', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { x, y, deltaX, deltaY } = req.body || {};
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates', message: '滚动操作需要目标坐标' });
      }
      if ((Number(deltaX) || 0) === 0 && (Number(deltaY) || 0) === 0) {
        return res.status(400).json({ error: 'missing_wheel_delta', message: '滚动操作需要 deltaX 或 deltaY' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.scrollOnAnyPage({ x, y, deltaX, deltaY });
      res.json(result);
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances/:id/check', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const bi = await pool?.query('select * from browser_instances where id = $1', [req.params.id]);
      if (!bi.rows[0]) return res.status(404).json({ error: 'not_found' });
      const endpoint = bi.rows[0].cdp_endpoint;
      try {
        const resp = await cdpFetch(`${endpoint}/json/version`);
        const data = await resp.json();
        // Also report the Chrome process's actual command line (Linux only)
        // so admin can visually confirm --proxy-server is present. This is
        // the one thing that catches "restart looked fine but was a no-op".
        let chromeCmdline = null;
        try {
          const os = require('node:os');
          if (os.platform() === 'linux') {
            const { execFileSync } = require('node:child_process');
            const url = new URL(endpoint);
            const port = url.port || '9222';
            const out = execFileSync('sh', ['-c',
              `for pid in $(lsof -t -iTCP:${port} -sTCP:LISTEN 2>/dev/null); do tr '\\0' ' ' < /proc/$pid/cmdline 2>/dev/null && echo; done`
            ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim();
            if (out) chromeCmdline = out.split('\n')[0];
          }
        } catch {}
        // Expected proxy for comparison
        let expectedProxy = null;
        try {
          if (typeof global.__buildProxyConfig === 'function') {
            expectedProxy = await global.__buildProxyConfig(Number(req.params.id));
          }
        } catch {}
        await pool?.query('update browser_instances set last_seen_at = now(), status = $2 where id = $1', [req.params.id, 'idle']);
        res.json({
          ok: true,
          browser: data.Browser || 'unknown',
          status: 'online',
          chromeCmdline,
          expectedProxy,
          proxyApplied: chromeCmdline && expectedProxy
            ? chromeCmdline.includes(`--proxy-server=${expectedProxy.server}`)
            : null
        });
      } catch {
        await pool?.query("update browser_instances set status = 'offline' where id = $1", [req.params.id]);
        res.json({ ok: false, status: 'offline', message: '无法连接到浏览器 CDP: ' + endpoint });
      }
    } catch (error) { next(error); }
  });

  app.post('/api/admin/browser-instances/:id/restart', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const bi = await pool?.query('select * from browser_instances where id = $1', [req.params.id]);
      if (!bi.rows[0]) return res.status(404).json({ error: 'not_found' });
      const instance = bi.rows[0];
      if (instance.status === 'busy') {
        return res.status(409).json({ error: 'instance_busy', message: '浏览器实例正在执行任务，请等待任务完成后再重启' });
      }
      await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
      const { ChromeLauncher } = require('./services/chrome-launcher');
      // Must pass proxyServer on restart — otherwise Chrome comes back up
      // without any proxy config and silently bypasses the tunnel.
      let proxyConfig = null;
      try {
        if (typeof global.__buildProxyConfig === 'function') {
          proxyConfig = await global.__buildProxyConfig(instance.id);
        } else if (services?.tunnel?.getProxyConfigForBrowserInstance) {
          proxyConfig = await services.tunnel.getProxyConfigForBrowserInstance(instance.id);
        }
      } catch { proxyConfig = null; }
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir,
        proxyServer: proxyConfig?.server || null,
        proxyBypassList: proxyConfig?.bypass || null
      });
      try {
        if (isExternallyManagedBrowser(config)) {
          const result = await reconnectExternallyManagedBrowser({
            launcher,
            pool,
            instanceId: instance.id,
            endpoint: instance.cdp_endpoint,
            clearHealthBackoff: true
          });
          return res.status(result.status).json({ ...result.payload, proxy: proxyConfig });
        }

        await launcher.restart();
        if (typeof global.__clearHealthBackoff === 'function') {
          global.__clearHealthBackoff(instance.id);
        }
        await pool?.query("update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1", [instance.id]);
        res.json({ ok: true, message: '浏览器已重启', proxy: proxyConfig });
      } catch (err) {
        await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
        res.status(502).json({ error: 'restart_failed', message: '重启失败: ' + err.message });
      }
    } catch (error) { next(error); }
  });

  app.post('/api/browser/restart', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const bi = await pool?.query(`
        select bi.id, bi.cdp_endpoint, bi.user_data_dir, bi.download_dir, bi.status
        from browser_instances bi
        join boss_accounts ba on ba.id = bi.boss_account_id
        where ba.hr_account_id = $1
          and ba.status = 'active'
        order by bi.last_seen_at desc nulls last
        limit 1
      `, [hrAccountId]);
      if (!bi.rows[0]) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      const instance = bi.rows[0];
      if (instance.status === 'busy') {
        return res.status(409).json({ error: 'instance_busy', message: '浏览器正在执行任务，请等待任务完成后再重启' });
      }
      await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
      const { ChromeLauncher } = require('./services/chrome-launcher');
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir
      });
      try {
        if (isExternallyManagedBrowser(config)) {
          const result = await reconnectExternallyManagedBrowser({
            launcher,
            pool,
            instanceId: instance.id,
            endpoint: instance.cdp_endpoint
          });
          return res.status(result.status).json(result.payload);
        }

        await launcher.restart();
        await pool?.query("update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1", [instance.id]);
        res.json({ ok: true, message: '浏览器已重启' });
      } catch (err) {
        await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
        res.status(502).json({ error: 'restart_failed', message: '重启失败: ' + err.message });
      }
    } catch (error) { next(error); }
  });

  // --- Shared enterprise network tunnel ---
  // The entire subsystem is gated behind `services.tunnel`. When the server
  // is started with ENABLE_TUNNEL_SUBSYSTEM=false (the default, and the only
  // supported state for customer delivery), none of these routes register
  // and no tunnel-related file I/O is attempted.
  if (services.tunnel) {
  // Resolve a tunnel record for admin operations (department-scoped).
  async function findTunnelForAdmin(tunnelId, user) {
    if (!pool || !services.tunnel) return null;
    const tunnel = await services.tunnel.getTunnel(Number(tunnelId));
    if (!tunnel) return null;
    if (!isSystemAdmin(user)) {
      if (String(tunnel.departmentId) !== String(user.department_id)) return null;
    }
    return tunnel;
  }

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
  app.get('/api/admin/tunnels', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const filter = isSystemAdmin(req.user) ? {} : { departmentId: req.user.department_id };
      const items = await services.tunnel.listTunnels(filter);
      res.json({ items });
    } catch (error) { next(error); }
  });

  app.get('/api/admin/tunnels/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      res.json({ item: tunnel });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/tunnels', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const { name, bypassHosts } = req.body || {};
      let { departmentId } = req.body || {};
      if (!isSystemAdmin(req.user)) {
        departmentId = req.user.department_id;
      }
      if (!name || !String(name).trim()) {
        return res.status(400).json({ error: 'name_required' });
      }
      const tunnel = await services.tunnel.createTunnel({
        departmentId: departmentId || null,
        name: String(name).trim(),
        bypassHosts
      });
      res.json({ item: tunnel });
    } catch (error) { next(error); }
  });

  app.patch('/api/admin/tunnels/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const payload = {};
      if (req.body?.name !== undefined) payload.name = String(req.body.name).trim() || tunnel.name;
      if (req.body?.bypassHosts !== undefined) payload.bypassHosts = req.body.bypassHosts;
      if (isSystemAdmin(req.user) && req.body?.departmentId !== undefined) {
        payload.departmentId = req.body.departmentId || null;
      }
      const updated = await services.tunnel.updateTunnel(Number(req.params.id), payload);
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  app.delete('/api/admin/tunnels/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      await services.tunnel.deleteTunnel(Number(req.params.id));
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/tunnels/:id/enable', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const updated = await services.tunnel.enableTunnel(Number(req.params.id));
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/tunnels/:id/disable', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const updated = await services.tunnel.disableTunnel(Number(req.params.id));
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  app.post('/api/admin/tunnels/:id/rotate-token', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const updated = await services.tunnel.regenerateToken(Number(req.params.id));
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  app.put('/api/admin/tunnels/:id/bypass-hosts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const hosts = await services.tunnel.setBypassHosts(Number(req.params.id), req.body?.hosts);
      res.json({ hosts });
    } catch (error) { next(error); }
  });
  } // end of `if (services.tunnel)` — tunnel subsystem gate

  app.use((error, _req, res, _next) => {
    if (error.message === 'boss_encrypt_geek_id_missing') {
      res.status(400).json({
        error: 'boss_encrypt_geek_id_missing',
        message: '候选人写入缺少 bossEncryptGeekId。'
      });
      return;
    }

    if (error.message === 'candidate_identifier_missing') {
      res.status(400).json({
        error: 'candidate_identifier_missing',
        message: '候选人写入缺少 candidateId 或 bossEncryptGeekId。'
      });
      return;
    }

    if (error.message === 'job_key_required_for_geek_lookup') {
      res.status(400).json({
        error: 'job_key_required_for_geek_lookup',
        message: '按 bossEncryptGeekId 写入消息、动作或附件时必须同时提供 jobKey。'
      });
      return;
    }

    if (error.message === 'nanobot_daily_limit_reached') {
      res.status(503).json({
        error: 'nanobot_daily_limit_reached',
        message: '小聘AGENT 当日额度已用尽，未实际触发职位同步。'
      });
      return;
    }

    if (error.message === 'nanobot_provider_error') {
      res.status(502).json({
        error: 'nanobot_provider_error',
        message: '小聘AGENT 调用上游模型失败，未实际触发职位同步。'
      });
      return;
    }

    if (error.message === 'task_already_running') {
      res.status(409).json({
        error: 'task_already_running',
        message: '当前已有任务在执行，请等待完成后再试。',
        holder: error.holder || null
      });
      return;
    }

    if (error.message === 'invalid_role') {
      res.status(400).json({
        error: 'invalid_role',
        message: '不支持 legacy enterprise_admin 角色，请改用 dept_admin、system_admin 或 hr。'
      });
      return;
    }

    if (error.message === 'schedule_not_found') {
      res.status(404).json({
        error: 'schedule_not_found',
        message: '未找到对应的自动化任务配置。'
      });
      return;
    }

    if (error.message === 'source_schedule_blocked') {
      // 文案按权益类型区分:detail 页查看/下载墙(view/resume)沿用"沟通"会误导用户。
      // reason 由 scheduler 从 sourceScheduleBlock.reason 透传(boss_chat/view/resume_quota_exhausted)。
      const quotaLabel = error.reason === 'boss_view_quota_exhausted'
        ? '查看候选人'
        : error.reason === 'boss_resume_quota_exhausted'
          ? '简历下载'
          : '沟通';
      res.status(409).json({
        error: 'source_schedule_blocked',
        reason: error.reason || 'boss_chat_quota_exhausted',
        blockedUntil: error.blockedUntil || null,
        message: `今日${quotaLabel}权益已达上限，source 寻源已暂停至次日，请勿重复手动触发。`
      });
      return;
    }

    if (error.message === 'boss_auth_paused') {
      const stateLabel = error.authState === 'login_required'
        ? '该 BOSS 账号当前需重新登录'
        : (error.authState === 'verifying' ? '该 BOSS 账号当前需完成安全验证' : '该 BOSS 账号当前已暂停');
      res.status(409).json({
        error: 'boss_auth_paused',
        authState: error.authState || null,
        authReason: error.authReason || null,
        bossAccountId: error.bossAccountId || null,
        hrAccountId: error.hrAccountId || null,
        message: `${stateLabel}。请 HR 在 Chrome 中重新登录 / 完成验证后，由管理员到"资源管理 → 浏览器实例"点击"标记已恢复"再触发任务。`
      });
      return;
    }

    if (error.code && error.status) {
      res.status(error.status).json({
        error: error.code,
        message: error.message
      });
      return;
    }

    if (error.statusCode && error.publicMessage) {
      res.status(error.statusCode).json({
        error: error.message,
        message: error.publicMessage
      });
      return;
    }

    res.status(500).json({
      error: error.message
    });
  });

  return app;
}


function normalizeImportEventsPayload(body, fallbackRunId) {
  if (Array.isArray(body)) {
    return {
      runId: fallbackRunId,
      events: body
    };
  }

  const payload = body && typeof body === 'object' ? body : {};
  if (Array.isArray(payload.events)) {
    return {
      runId: fallbackRunId,
      ...payload,
      events: payload.events
    };
  }

  if (payload.eventId && Array.isArray(payload.jobs)) {
    return {
      runId: fallbackRunId,
      attemptId: payload.attemptId,
      sourceFile: payload.sourceFile,
      events: [
        {
          eventId: payload.eventId,
          eventType: payload.eventType || 'jobs_batch_synced',
          sequence: payload.sequence,
          occurredAt: payload.occurredAt,
          payload
        }
      ]
    };
  }

  return {
    runId: fallbackRunId,
    ...payload,
    events: []
  };
}

function normalizeRunEventPayload(body, fallbackRunId) {
  const payload = body && typeof body === 'object' ? body : {};

  if (payload.eventId || payload.eventType) {
    return payload;
  }

  if (payload.type !== 'bootstrap') {
    return payload;
  }

  const occurredAt = payload.occurredAt || payload.timestamp || new Date().toISOString();
  const runId = payload.runId || fallbackRunId;

  return {
    attemptId: payload.attemptId || null,
    eventId: `bootstrap:${runId}:${occurredAt}`,
    sequence: payload.sequence || null,
    occurredAt,
    eventType: 'agent_bootstrap',
    stage: 'bootstrap',
    message: payload.message || 'agent bootstrap',
    payload: {
      type: payload.type,
      stage: payload.stage || null,
      mode: payload.mode || null,
      timestamp: payload.timestamp || null
    }
  };
}

function normalizeTerminalPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }

  if (body.payload !== undefined) {
    return body;
  }

  const {
    eventId,
    attemptId,
    sequence,
    occurredAt,
    message,
    ...legacyPayload
  } = body;

  if (Object.keys(legacyPayload).length === 0) {
    return body;
  }

  return {
    eventId,
    attemptId,
    sequence,
    occurredAt,
    message,
    payload: legacyPayload
  };
}

function getResumesRoot() {
  return process.env.RESUMES_ROOT
    ? path.resolve(process.env.RESUMES_ROOT)
    : DEFAULT_RESUMES_ROOT;
}

function resolveResumePreviewPaths(value) {
  if (typeof value !== 'string') {
    return [];
  }

  const normalizedValue = value.trim().replace(/\\/g, '/');
  if (!normalizedValue || !normalizedValue.startsWith('resumes/')) {
    return [];
  }

  const relativeResumePath = normalizedValue.slice('resumes/'.length);
  const roots = [...new Set([getResumesRoot(), LEGACY_REPO_RESUMES_ROOT].filter(Boolean))];
  const resolvedPaths = [];
  for (const root of roots) {
    const resolvedPath = path.resolve(root, relativeResumePath);
    const relativeToRoot = path.relative(root, resolvedPath);
    if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
      return [];
    }
    resolvedPaths.push(resolvedPath);
  }

  return resolvedPaths;
}

function resolveResumePreviewPath(value) {
  return resolveResumePreviewPaths(value)[0] || '';
}

async function resolveExistingResumePreviewPath(value) {
  const candidates = resolveResumePreviewPaths(value);
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch (error) {
      if (error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
  }

  return candidates[0] || '';
}

function normalizeCandidateIds(value) {
  return [...new Set(
    (Array.isArray(value) ? value : [])
      .map((item) => Number(item))
      .filter((item) => Number.isInteger(item) && item > 0)
  )];
}

function sanitizeFileNameSegment(value, fallback) {
  const normalizedValue = String(value || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ');

  return normalizedValue || fallback;
}

function buildResumeBundleEntryName(candidate, resumePath, usedEntryNames) {
  const extension = path.extname(resumePath) || '.pdf';
  const jobName = sanitizeFileNameSegment(candidate.job_key || candidate.job_name, '岗位');
  const candidateName = sanitizeFileNameSegment(candidate.name, `candidate-${candidate.id}`);
  const geekId = sanitizeFileNameSegment(candidate.boss_encrypt_geek_id, String(candidate.id || 'resume'));
  const baseEntryName = `${jobName}/${candidateName}_${geekId}${extension}`;
  let entryName = baseEntryName;
  let suffix = 2;

  while (usedEntryNames.has(entryName)) {
    entryName = `${jobName}/${candidateName}_${geekId}_${suffix}${extension}`;
    suffix += 1;
  }

  usedEntryNames.add(entryName);
  return entryName;
}

function buildCandidateExportFileName(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  // Use Asia/Shanghai locale-derived parts; in test environments TZ may differ
  // but the filename is informational, not semantically time-stamped.
  const y = now.getFullYear();
  const m = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  const hh = pad(now.getHours());
  const mm = pad(now.getMinutes());
  return `候选人列表_${y}${m}${d}-${hh}${mm}.xlsx`;
}

function buildResumeBundleArchiveName(now = new Date()) {
  const stamp = now.toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '')
    .replace('T', '-');

  return `candidate-resumes-${stamp}.zip`;
}

function buildAttachmentDisposition(fileName, fallbackName) {
  const asciiFallback = sanitizeFileNameSegment(fallbackName || 'download.zip', 'download.zip');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

module.exports = {
  createApp,
  hasTocLlmConfig
};
