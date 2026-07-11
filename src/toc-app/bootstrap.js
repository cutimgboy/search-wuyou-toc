const path = require('node:path');

const DEFAULT_BACKEND_HOST = '127.0.0.1';
const DEFAULT_BACKEND_PORT = 45871;
const DEFAULT_BOSS_CDP_ENDPOINT = 'http://127.0.0.1:9223';

function buildTocAppPaths({ userDataPath, repoRoot = path.resolve(__dirname, '..', '..') } = {}) {
  if (!userDataPath) {
    throw new Error('userDataPath is required');
  }
  const dataDir = path.join(userDataPath, 'data');
  return {
    userDataPath,
    repoRoot,
    dataDir,
    sqlitePath: path.join(dataDir, 'search-boss-toc.sqlite'),
    bossCliSessionDir: path.join(dataDir, 'boss-cli-sessions'),
    diagnosticRoot: path.join(dataDir, 'diag'),
    logDir: path.join(dataDir, 'diag', 'logs'),
    electronLogPath: path.join(dataDir, 'diag', 'logs', 'toc-electron.log'),
    backendLogPath: path.join(dataDir, 'diag', 'logs', 'toc-backend.log'),
    chromeUserDataDir: path.join(userDataPath, 'chrome-profile'),
    downloadDir: path.join(userDataPath, 'downloads'),
    followupImageRoot: path.join(userDataPath, 'followup-images'),
    resumesRoot: path.join(userDataPath, 'resumes'),
    backendEntry: path.join(repoRoot, 'src', 'server.js'),
    tocHomePath: path.join(repoRoot, 'public', 'toc-app', 'pages', 'home.html')
  };
}

function buildBackendEnv({
  baseEnv = process.env,
  paths,
  port = DEFAULT_BACKEND_PORT,
  bossCdpEndpoint = DEFAULT_BOSS_CDP_ENDPOINT,
  appVersion = '',
  updateCheckUrl = '',
  updateBridge = null,
  nativeAutomationBridge = null
} = {}) {
  if (!paths) throw new Error('paths is required');
  const env = {
    ...scrubBackendBaseEnv(baseEnv),
    PORT: String(port),
    HOST: '127.0.0.1',
    DATABASE_URL: `sqlite:${paths.sqlitePath}`,
    BOSS_CLI_ENABLED: 'true',
    SOURCE_LOOP_ENABLED: 'true',
    CHROME_AUTO_START: 'true',
    BOSS_CDP_ENDPOINT: bossCdpEndpoint,
    BOSS_CLI_SESSION_DIR: paths.bossCliSessionDir,
    DIAGNOSTIC_ROOT: paths.diagnosticRoot,
    TOC_LOG_DIR: paths.logDir,
    TOC_BACKEND_LOG_PATH: paths.backendLogPath,
    CHROME_USER_DATA_DIR: paths.chromeUserDataDir,
    CHROME_DOWNLOAD_DIR: paths.downloadDir,
    FOLLOWUP_IMAGE_ROOT: paths.followupImageRoot,
    RESUMES_ROOT: paths.resumesRoot,
    ENABLE_TUNNEL_SUBSYSTEM: 'false',
    SELF_UPGRADE_ENABLED: updateBridge?.enabled ? 'true' : 'false'
  };
  if (appVersion) env.APP_VERSION = String(appVersion);
  if (updateCheckUrl) env.UPDATE_CHECK_URL = String(updateCheckUrl);
  if (updateBridge?.url && updateBridge?.token) {
    env.TOC_ELECTRON_UPDATE_BRIDGE_URL = updateBridge.url;
    env.TOC_ELECTRON_UPDATE_BRIDGE_TOKEN = updateBridge.token;
  }
  if (nativeAutomationBridge?.url && nativeAutomationBridge?.token) {
    env.TOC_NATIVE_AUTOMATION_BRIDGE_URL = nativeAutomationBridge.url;
    env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN = nativeAutomationBridge.token;
  }
  return env;
}

function scrubBackendBaseEnv(baseEnv = {}) {
  const env = { ...baseEnv };
  [
    'OSS_ACCESS_KEY_ID',
    'OSS_ACCESS_KEY_SECRET',
    'OSS_SESSION_TOKEN',
    'ALIYUN_OSS_ACCESS_KEY_ID',
    'ALIYUN_OSS_ACCESS_KEY_SECRET',
    'ALIYUN_OSS_SESSION_TOKEN',
    'ALIBABA_CLOUD_ACCESS_KEY_ID',
    'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
    'ALIBABA_CLOUD_SECURITY_TOKEN'
  ].forEach((key) => {
    delete env[key];
  });
  return env;
}

function buildBackendSpawnOptions({ paths, env } = {}) {
  if (!paths) throw new Error('paths is required');
  return {
    command: process.execPath,
    args: [paths.backendEntry],
    options: {
      cwd: resolveBackendCwd(paths.repoRoot),
      env: {
        ...env,
        // In a packaged Electron app, process.execPath points at the Electron
        // binary, not a standalone node binary. This flag makes the child run
        // src/server.js as a Node process instead of trying to launch another
        // Electron app instance.
        ELECTRON_RUN_AS_NODE: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    },
    backendLogPath: paths.backendLogPath,
    mirrorStdio: true
  };
}

function resolveBackendCwd(repoRoot) {
  const asarIndex = String(repoRoot || '').indexOf('.asar');
  if (asarIndex >= 0) {
    return path.dirname(repoRoot.slice(0, asarIndex + '.asar'.length));
  }
  return repoRoot;
}

function buildTocAppUrl({ port = DEFAULT_BACKEND_PORT, page = 'home' } = {}) {
  const safePage = /^[a-z0-9-]+$/i.test(page) ? page : 'home';
  return `http://${DEFAULT_BACKEND_HOST}:${Number(port) || DEFAULT_BACKEND_PORT}/toc-app/pages/${safePage}.html`;
}

module.exports = {
  DEFAULT_BACKEND_HOST,
  DEFAULT_BACKEND_PORT,
  DEFAULT_BOSS_CDP_ENDPOINT,
  buildTocAppPaths,
  buildBackendEnv,
  buildBackendSpawnOptions,
  buildTocAppUrl,
  resolveBackendCwd
};
