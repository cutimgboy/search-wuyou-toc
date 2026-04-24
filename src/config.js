const path = require('node:path');
const { resolveRuntimeEnv } = require('./runtime-env');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BOSS_CLI_SESSION_DIR = path.join(REPO_ROOT, 'tmp');

function buildConfig(env = process.env) {
  const missing = [];
  const databaseUrl = readRequiredEnv(env, 'DATABASE_URL', missing);
  const agentToken = readRequiredEnv(env, 'AGENT_TOKEN', missing);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  return {
    port: Number(env.PORT || 3000),
    databaseUrl,
    sourceDatabaseUrl: readOptionalEnv(env, 'SOURCE_DATABASE_URL'),
    agentToken,
    licenseFile: readOptionalEnv(env, 'LICENSE_FILE'),
    licenseActivationServerUrl: readOptionalEnv(env, 'LICENSE_ACTIVATION_SERVER_URL'),
    licenseServerEnabled: readBooleanEnv(env, 'LICENSE_SERVER_ENABLED', false),
    licenseServerStoreFile:
      readOptionalEnv(env, 'LICENSE_SERVER_STORE_FILE') || path.join(REPO_ROOT, 'license-server', 'activation-codes.json'),
    licenseServerAdminToken: readOptionalEnv(env, 'LICENSE_SERVER_ADMIN_TOKEN'),
    licenseServerPrivateKeyFile: readOptionalEnv(env, 'LICENSE_SERVER_PRIVATE_KEY_FILE'),
    licenseServerPrivateKey: readOptionalEnv(env, 'LICENSE_SERVER_PRIVATE_KEY'),
    bossCdpEndpoint: readOptionalEnv(env, 'BOSS_CDP_ENDPOINT') || 'http://127.0.0.1:9222',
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
    followupLoopMaxThreads: Number(readOptionalEnv(env, 'FOLLOWUP_LOOP_MAX_THREADS') || 3),
    loopDelayMin: Number(readOptionalEnv(env, 'LOOP_DELAY_MIN') || 4000),
    loopDelayMax: Number(readOptionalEnv(env, 'LOOP_DELAY_MAX') || 10000),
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
    // Tunnel subsystem (reverse SOCKS5 / cloud-browser egress).
    // Not part of first-pass customer delivery; stripped from packaged images.
    // Only set to true in supplier internal testing environments.
    enableTunnelSubsystem: readBooleanEnv(env, 'ENABLE_TUNNEL_SUBSYSTEM', false)
  };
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
