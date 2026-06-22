const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const {
  DEFAULT_BACKEND_PORT,
  DEFAULT_BOSS_CDP_ENDPOINT,
  buildTocAppPaths,
  buildBackendEnv,
  buildBackendSpawnOptions,
  buildTocAppUrl,
  createAgentToken
} = require('./bootstrap');
const { ChromeLauncher } = require('../services/chrome-launcher');
const { startElectronUpdaterBridgeServer } = require('./electron-updater-bridge');
const { resolveOssUpdateFeedConfig, startOssUpdateFeedServer } = require('./oss-update-feed');

const DEFAULT_UPDATE_FEED_URL = 'https://aihr-storage-br.oss-cn-beijing.aliyuncs.com/search-boss-toc/stable';

function createTocElectronMain({
  electron,
  repoRoot = path.resolve(__dirname, '..', '..'),
  port = Number(process.env.TOC_APP_PORT || DEFAULT_BACKEND_PORT),
  bossCdpEndpoint = process.env.BOSS_CDP_ENDPOINT || DEFAULT_BOSS_CDP_ENDPOINT,
  agentToken = process.env.AGENT_TOKEN || createAgentToken(),
  autoStart = /^(1|true|yes|on)$/i.test(process.env.TOC_AUTO_START || ''),
  explicitStartPage = process.env.TOC_APP_START_PAGE || '',
  chromePath = process.env.CHROME_PATH || '',
  updateFeedUrl = process.env.TOC_UPDATE_FEED_URL || process.env.UPDATE_CHECK_URL || '',
  updateChannel = process.env.UPDATE_CHANNEL || 'stable',
  createUpdaterBridgeServer = startElectronUpdaterBridgeServer,
  resolveUpdateSigningConfig = resolveOssUpdateFeedConfig,
  createOssUpdateFeedServer = startOssUpdateFeedServer,
  ensureChrome = ensureTocChromeReady,
  spawnBackend = spawnBackendProcess,
  waitForBackend = waitForHttpOk,
  fetchJson = fetchJsonDefault
} = {}) {
  if (!electron || !electron.app || !electron.BrowserWindow) {
    throw new Error('Electron app and BrowserWindow are required');
  }

  let backendProcess = null;
  let mainWindow = null;
  let tray = null;
  let chromeReady = null;
  let updateBridge = null;
  let updateFeedProxy = null;

  async function start() {
    await electron.app.whenReady();
    configureNativeMenus(electron);
    const paths = buildTocAppPaths({ userDataPath: electron.app.getPath('userData'), repoRoot });
    await ensureTocAppDirectories(paths);
    const settingsEncryptionKey = await ensureSettingsEncryptionKey({
      safeStorage: electron.safeStorage,
      dataDir: paths.dataDir
    });
    chromeReady = startChromeReadiness({ ensureChrome, paths, bossCdpEndpoint, chromePath });
    const appVersion = typeof electron.app.getVersion === 'function'
      ? electron.app.getVersion()
      : require('../../package.json').version;
    let resolvedUpdateFeedUrl = updateFeedUrl || (electron.app.isPackaged === true ? DEFAULT_UPDATE_FEED_URL : '');
    const signingConfig = resolveUpdateSigningConfig({ env: process.env, repoRoot });
    if (!updateFeedUrl && electron.app.isPackaged === true && signingConfig?.enabled && typeof createOssUpdateFeedServer === 'function') {
      updateFeedProxy = await createOssUpdateFeedServer(signingConfig);
      resolvedUpdateFeedUrl = updateFeedProxy.url;
    }
    if (resolvedUpdateFeedUrl && typeof createUpdaterBridgeServer === 'function' && electron.app.isPackaged !== false) {
      updateBridge = await createUpdaterBridgeServer({
        feedUrl: resolvedUpdateFeedUrl,
        channel: updateChannel,
        currentVersion: appVersion,
        enabled: true,
        isPackaged: electron.app.isPackaged !== false
      });
    }
    const env = buildBackendEnv({
      baseEnv: process.env,
      paths,
      port,
      agentToken,
      bossCdpEndpoint,
      appVersion,
      updateCheckUrl: resolvedUpdateFeedUrl,
      updateBridge
    });
    if (settingsEncryptionKey) {
      env.TOC_SETTINGS_ENCRYPTION_KEY = settingsEncryptionKey;
    }
    const spawnOptions = buildBackendSpawnOptions({ paths, env });
    backendProcess = await spawnBackend(spawnOptions);
    await waitForBackend(`http://127.0.0.1:${port}/health`);
    const startPage = await resolveStartPage({ port, explicitStartPage, fetchJson });
    const url = buildTocAppUrl({ port, page: startPage });
    mainWindow = createWindow({ BrowserWindow: electron.BrowserWindow, url });
    configureLoginItem({ app: electron.app, autoStart });
    tray = createTrayControls({
      electron,
      getWindow: () => mainWindow,
      stopBackend,
      quit: () => electron.app.quit()
    });
    showReadyNotification({ Notification: electron.Notification });
    wireAppLifecycle({ app: electron.app, getWindow: () => mainWindow, stopBackend });
    return { window: mainWindow, backendProcess, url, paths, tray, chromeReady };
  }

  function stopBackend() {
    if (backendProcess && typeof backendProcess.kill === 'function') {
      backendProcess.kill();
      backendProcess = null;
    }
    if (updateBridge && typeof updateBridge.close === 'function') {
      const closeResult = updateBridge.close();
      if (closeResult && typeof closeResult.catch === 'function') {
        closeResult.catch((error) => {
          console.warn(`[toc-app] unable to close update bridge: ${error.message}`);
        });
      }
      updateBridge = null;
    }
    if (updateFeedProxy && typeof updateFeedProxy.close === 'function') {
      const closeResult = updateFeedProxy.close();
      if (closeResult && typeof closeResult.catch === 'function') {
        closeResult.catch((error) => {
          console.warn(`[toc-app] unable to close signed update feed: ${error.message}`);
        });
      }
      updateFeedProxy = null;
    }
  }

  return { start, stopBackend };
}


function configureNativeMenus(electron) {
  try {
    electron?.Menu?.setApplicationMenu?.(null);
    return true;
  } catch (error) {
    console.warn(`[toc-app] unable to remove application menu: ${error.message}`);
    return false;
  }
}

function startChromeReadiness({ ensureChrome, paths, bossCdpEndpoint, chromePath }) {
  return Promise.resolve()
    .then(() => ensureChrome({ paths, bossCdpEndpoint, chromePath }))
    .catch((error) => {
      console.warn(`[toc-app] Chrome readiness failed: ${error.message}`);
      return { error };
    });
}

function configureLoginItem({ app, autoStart }) {
  if (!autoStart || typeof app?.setLoginItemSettings !== 'function') return false;
  try {
    app.setLoginItemSettings({ openAtLogin: true });
    return true;
  } catch (error) {
    console.warn(`[toc-app] unable to set login item: ${error.message}`);
    return false;
  }
}

function createWindow({ BrowserWindow, url }) {
  const window = new BrowserWindow({
    width: 1180,
    height: 740,
    minWidth: 980,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#F7F3EA',
    title: '寻源助手',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  if (typeof window.setMenu === 'function') window.setMenu(null);
  if (typeof window.setAutoHideMenuBar === 'function') window.setAutoHideMenuBar(true);
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {});
  window.loadURL(url);
  return window;
}

function showWindow(window) {
  if (!window) return;
  if (typeof window.show === 'function') window.show();
  if (typeof window.focus === 'function') window.focus();
}

function createTrayControls({ electron, getWindow, stopBackend, quit }) {
  if (!electron.Tray || !electron.Menu) return null;
  const icon = electron.nativeImage?.createFromPath
    ? electron.nativeImage.createFromPath(path.join(__dirname, 'trayTemplate.png'))
    : null;
  const tray = new electron.Tray(icon && !icon.isEmpty?.() ? icon : electron.nativeImage?.createEmpty?.());
  tray.setToolTip?.('寻源助手');
  const menu = electron.Menu.buildFromTemplate([
    {
      label: '显示寻源助手',
      click: () => showWindow(getWindow())
    },
    {
      label: '隐藏窗口',
      click: () => {
        const window = getWindow();
        if (window?.hide) window.hide();
      }
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        stopBackend();
        quit();
      }
    }
  ]);
  tray.setContextMenu?.(menu);
  tray.on?.('click', () => showWindow(getWindow()));
  return tray;
}

function showReadyNotification({ Notification }) {
  if (!Notification || (typeof Notification.isSupported === 'function' && !Notification.isSupported())) {
    return null;
  }
  const notification = new Notification({
    title: '寻源助手已启动',
    body: '本机 SQLite 后端已就绪，BOSS 自动化将按计划运行。'
  });
  notification.show?.();
  return notification;
}

async function fetchJsonDefault(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

async function resolveStartPage({
  port = DEFAULT_BACKEND_PORT,
  explicitStartPage = '',
  fetchJson = fetchJsonDefault
} = {}) {
  if (/^[a-z0-9-]+$/i.test(explicitStartPage)) {
    return explicitStartPage;
  }
  try {
    const status = await fetchJson(`http://127.0.0.1:${Number(port) || DEFAULT_BACKEND_PORT}/api/toc/status`);
    const jobCount = Number(status?.counts?.jobs || 0);
    // Onboarding is only for first setup / no synced jobs. Returning users may
    // have auth_state=verifying/login_required while relogging BOSS, and should
    // land on the main app where settings/execution can show the recovery CTA.
    if (jobCount === 0) {
      return 'onboarding';
    }
  } catch (_error) {
    return 'home';
  }
  return 'home';
}

function wireAppLifecycle({ app, getWindow, stopBackend }) {
  app.on('window-all-closed', () => {
    stopBackend();
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    // The current skeleton keeps a single window; a future packaging pass can recreate it here.
    getWindow();
  });
  app.on('before-quit', stopBackend);
}

async function ensureTocAppDirectories(paths) {
  await Promise.all([
    fs.mkdir(paths.dataDir, { recursive: true }),
    fs.mkdir(paths.bossCliSessionDir, { recursive: true }),
    fs.mkdir(paths.diagnosticRoot, { recursive: true }),
    fs.mkdir(paths.chromeUserDataDir, { recursive: true }),
    fs.mkdir(paths.downloadDir, { recursive: true }),
    fs.mkdir(paths.followupImageRoot, { recursive: true })
  ]);
}

async function ensureSettingsEncryptionKey({
  safeStorage,
  dataDir,
  fileName = 'settings-key.safe'
} = {}) {
  if (!safeStorage || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    return '';
  }
  if (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable()) {
    return '';
  }
  const filePath = path.join(dataDir, fileName);
  let sealed = null;
  try {
    sealed = await fs.readFile(filePath);
  } catch (error) {
    // 文件不存在 = 首次启动,属正常,静默新建即可;其它读错才告警。
    if (error.code !== 'ENOENT') {
      console.warn(`[toc-app] 读取本地加密密钥失败: ${error.message}`);
    }
  }
  if (sealed) {
    try {
      const value = safeStorage.decryptString(sealed);
      if (typeof value === 'string' && value.trim()) return value;
    } catch (error) {
      // 文件存在但【解封失败】:macOS safeStorage 由 Keychain 支撑、与代码签名身份绑定,
      // 重装/更新/重新签名导致身份变化时旧密钥就解不开。此前用旧密钥加密的配置将无法恢复
      // (后端已按"未配置"降级,App 仍能打开、用户可重新填写)。这里【不静默丢弃】:先把
      // 无法解封的旧密钥备份留痕(若将来签名身份恢复可人工找回),再换新密钥以保证配置可继续保存。
      console.warn(`[toc-app] 本地加密密钥无法解封(代码签名身份可能已变),将重置密钥;原加密配置需重新填写: ${error.message}`);
      try {
        await fs.writeFile(`${filePath}.unreadable.bak`, sealed);
      } catch (_backupError) {
        // 备份失败不阻断启动。
      }
    }
  }
  const secret = crypto.randomBytes(32).toString('base64');
  const resealed = safeStorage.encryptString(secret);
  await fs.writeFile(filePath, resealed);
  return secret;
}

async function ensureTocChromeReady({
  paths,
  bossCdpEndpoint = DEFAULT_BOSS_CDP_ENDPOINT,
  chromePath,
  launcherFactory = (options) => new ChromeLauncher(options)
} = {}) {
  if (!paths || !paths.chromeUserDataDir || !paths.downloadDir) {
    throw new Error('TOC Chrome paths are required');
  }
  const launcherOptions = {
    cdpEndpoint: bossCdpEndpoint,
    chromePath,
    userDataDir: paths.chromeUserDataDir,
    downloadDir: paths.downloadDir
  };
  if (!launcherOptions.chromePath) {
    delete launcherOptions.chromePath;
  }
  const launcher = launcherFactory(launcherOptions);
  return launcher.ensureRunning();
}

function spawnBackendProcess(spawnOptions) {
  const child = spawn(spawnOptions.command, spawnOptions.args, spawnOptions.options);
  child.on('exit', (code, signal) => {
    if (code && code !== 0) {
      console.error(`[toc-app] backend exited with code=${code} signal=${signal || ''}`);
    }
  });
  return child;
}

async function waitForHttpOk(url, { timeoutMs = 15_000, intervalMs = 250 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch (_error) {
      // Backend is still booting.
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for backend: ${url}`);
}

function runElectronMain() {
  // Keep require('electron') out of module top-level so tests can import this file without Electron installed.
  const electron = require('electron');
  createTocElectronMain({ electron }).start().catch((error) => {
    console.error('[toc-app] failed to start', error);
    electron.app.quit();
  });
}

function isElectronEntrypoint({
  mainModule = require.main,
  currentModule = module,
  argv = process.argv,
  versions = process.versions
} = {}) {
  if (mainModule === currentModule) return true;
  if (!versions?.electron) return false;
  const entryArg = argv && argv[1];
  if (!entryArg) return false;
  return path.resolve(entryArg) === __filename;
}

if (isElectronEntrypoint()) {
  runElectronMain();
}

module.exports = {
  createTocElectronMain,
  createWindow,
  configureNativeMenus,
  startChromeReadiness,
  configureLoginItem,
  createTrayControls,
  showReadyNotification,
  resolveStartPage,
  ensureTocAppDirectories,
  ensureSettingsEncryptionKey,
  ensureTocChromeReady,
  waitForHttpOk,
  runElectronMain,
  isElectronEntrypoint
};
