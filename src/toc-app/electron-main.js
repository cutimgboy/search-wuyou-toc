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
  buildTocAppUrl
} = require('./bootstrap');
const { ChromeLauncher } = require('../services/chrome-launcher');
const { startElectronUpdaterBridgeServer } = require('./electron-updater-bridge');
const { startNativeAutomationBridgeServer } = require('./native-automation-bridge');
const { installProcessLogTee, pipeChildProcessLogs } = require('./process-log');
const { resolveOssUpdateFeedConfig, startOssUpdateFeedServer } = require('./oss-update-feed');

const DEFAULT_UPDATE_FEED_URL = 'https://aihr-storage-br.oss-cn-beijing.aliyuncs.com/search-boss-toc/stable';
const LEGACY_USER_DATA_DIR_NAME = 'search-boss';

function createTocElectronMain({
  electron,
  repoRoot = path.resolve(__dirname, '..', '..'),
  port = Number(process.env.TOC_APP_PORT || DEFAULT_BACKEND_PORT),
  bossCdpEndpoint = process.env.BOSS_CDP_ENDPOINT || DEFAULT_BOSS_CDP_ENDPOINT,
  autoStart = /^(1|true|yes|on)$/i.test(process.env.TOC_AUTO_START || ''),
  explicitStartPage = process.env.TOC_APP_START_PAGE || '',
  chromePath = process.env.CHROME_PATH || '',
  updateFeedUrl = process.env.TOC_UPDATE_FEED_URL || process.env.UPDATE_CHECK_URL || '',
  updateChannel = process.env.UPDATE_CHANNEL || 'stable',
  createUpdaterBridgeServer = startElectronUpdaterBridgeServer,
  createNativeAutomationBridgeServer = startNativeAutomationBridgeServer,
  resolveUpdateSigningConfig = resolveOssUpdateFeedConfig,
  createOssUpdateFeedServer = startOssUpdateFeedServer,
  ensureChrome = ensureTocChromeReady,
  spawnBackend = spawnBackendProcess,
  waitForBackend = waitForHttpOk,
  fetchJson = fetchJsonDefault,
  powerSaveBlockerEnabled = readBooleanEnvDefaultTrue(process.env.TOC_POWER_SAVE_BLOCKER_ENABLED),
  powerSaveBlockerType = process.env.TOC_POWER_SAVE_BLOCKER_TYPE || 'prevent-display-sleep',
  fileLoggingEnabled = Boolean(process.versions?.electron) && process.env.TOC_FILE_LOGGING !== '0',
  installMainLogTee = installProcessLogTee
} = {}) {
  if (!electron || !electron.app || !electron.BrowserWindow) {
    throw new Error('Electron app and BrowserWindow are required');
  }

  let backendProcess = null;
  let mainWindow = null;
  let tray = null;
  let chromeReady = null;
  let updateBridge = null;
  let nativeAutomationBridge = null;
  let updateFeedProxy = null;
  let powerSaveGuard = null;
  let removePowerMonitorDiagnostics = null;
  let mainLogTee = null;
  let shutdownPromise = null;

  async function start() {
    configureStableUserDataPath(electron);
    await electron.app.whenReady();
    const paths = buildTocAppPaths({ userDataPath: electron.app.getPath('userData'), repoRoot });
    await ensureTocAppDirectories(paths);
    mainLogTee = installMainLogTee({
      logPath: paths.electronLogPath,
      title: 'toc electron main',
      enabled: fileLoggingEnabled
    });
    if (fileLoggingEnabled) {
      console.log(`[toc-app] file logs enabled: electron=${paths.electronLogPath} backend=${paths.backendLogPath}`);
    }
    powerSaveGuard = configurePowerSaveBlocker({
      powerSaveBlocker: electron.powerSaveBlocker,
      enabled: powerSaveBlockerEnabled,
      type: powerSaveBlockerType
    });
    removePowerMonitorDiagnostics = wirePowerMonitorDiagnostics({
      powerMonitor: electron.powerMonitor,
      powerSaveGuard
    });
    configureNativeMenus(electron);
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
    if (electron.clipboard?.writeImage && electron.nativeImage?.createFromBuffer && typeof createNativeAutomationBridgeServer === 'function') {
      nativeAutomationBridge = await createNativeAutomationBridgeServer({
        clipboard: electron.clipboard,
        nativeImage: electron.nativeImage
      });
    }
    const env = buildBackendEnv({
      baseEnv: process.env,
      paths,
      port,
      bossCdpEndpoint,
      appVersion,
      updateCheckUrl: resolvedUpdateFeedUrl,
      updateBridge,
      nativeAutomationBridge
    });
    if (settingsEncryptionKey) {
      env.TOC_SETTINGS_ENCRYPTION_KEY = settingsEncryptionKey;
    }
    const spawnOptions = buildBackendSpawnOptions({ paths, env });
    backendProcess = await spawnBackend(spawnOptions);
    await waitForBackend(`http://127.0.0.1:${port}/health`);
    const startPage = await resolveStartPage({ port, explicitStartPage, fetchJson });
    const url = buildTocAppUrl({ port, page: startPage });
    mainWindow = createWindow({ BrowserWindow: electron.BrowserWindow, url, screen: electron.screen });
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
    if (shutdownPromise) return shutdownPromise;
    const pendingCleanup = [];
    let backendStopped = Promise.resolve();
    if (backendProcess && typeof backendProcess.kill === 'function') {
      const processToStop = backendProcess;
      backendProcess = null;
      if (typeof processToStop.once === 'function') {
        backendStopped = new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, 16_000);
          timer.unref?.();
          try {
            processToStop.once('exit', finish);
            processToStop.once('error', finish);
            processToStop.kill();
          } catch (_) {
            finish();
          }
        });
        pendingCleanup.push(backendStopped);
      } else {
        processToStop.kill();
      }
    }
    if (removePowerMonitorDiagnostics) {
      removePowerMonitorDiagnostics();
      removePowerMonitorDiagnostics = null;
    }
    if (powerSaveGuard && typeof powerSaveGuard.stop === 'function') {
      powerSaveGuard.stop();
      powerSaveGuard = null;
    }
    if (updateBridge && typeof updateBridge.close === 'function') {
      try {
        pendingCleanup.push(Promise.resolve(updateBridge.close()).catch((error) => {
          console.warn(`[toc-app] unable to close update bridge: ${error.message}`);
        }));
      } catch (error) {
        console.warn(`[toc-app] unable to close update bridge: ${error.message}`);
      }
      updateBridge = null;
    }
    if (nativeAutomationBridge && typeof nativeAutomationBridge.close === 'function') {
      try {
        // Backend SIGTERM first drains CDP/native leases. Keep the bridge alive until that child exits;
        // closing both concurrently can make a successful native release look failed and hard-gate the account.
        const bridgeToClose = nativeAutomationBridge;
        pendingCleanup.push(backendStopped.then(() => bridgeToClose.close()).catch((error) => {
          console.warn(`[toc-app] unable to close native automation bridge: ${error.message}`);
        }));
      } catch (error) {
        console.warn(`[toc-app] unable to close native automation bridge: ${error.message}`);
      }
      nativeAutomationBridge = null;
    }
    if (updateFeedProxy && typeof updateFeedProxy.close === 'function') {
      try {
        pendingCleanup.push(Promise.resolve(updateFeedProxy.close()).catch((error) => {
          console.warn(`[toc-app] unable to close signed update feed: ${error.message}`);
        }));
      } catch (error) {
        console.warn(`[toc-app] unable to close signed update feed: ${error.message}`);
      }
      updateFeedProxy = null;
    }
    if (mainLogTee && typeof mainLogTee.close === 'function') {
      mainLogTee.close();
      mainLogTee = null;
    }
    shutdownPromise = Promise.allSettled(pendingCleanup);
    return shutdownPromise;
  }

  return { start, stopBackend };
}

function configureStableUserDataPath(electron) {
  if (!electron?.app || typeof electron.app.getPath !== 'function' || typeof electron.app.setPath !== 'function') {
    return '';
  }
  const appDataPath = electron.app.getPath('appData');
  const userDataPath = path.join(appDataPath, LEGACY_USER_DATA_DIR_NAME);
  electron.app.setPath('userData', userDataPath);
  return userDataPath;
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

function readBooleanEnvDefaultTrue(value) {
  if (typeof value !== 'string' || value.trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(value.trim());
}

function normalizePowerSaveBlockerType(type) {
  return type === 'prevent-app-suspension' ? type : 'prevent-display-sleep';
}

function configurePowerSaveBlocker({
  powerSaveBlocker,
  enabled = true,
  type = 'prevent-display-sleep'
} = {}) {
  const normalizedType = normalizePowerSaveBlockerType(type);
  let blockerId = null;

  const isActive = () => {
    if (blockerId === null || blockerId === undefined) return false;
    if (typeof powerSaveBlocker?.isStarted !== 'function') return true;
    try {
      return powerSaveBlocker.isStarted(blockerId);
    } catch (_) {
      return false;
    }
  };

  const start = () => {
    if (!enabled) return { ok: false, skipped: 'disabled', type: normalizedType };
    if (!powerSaveBlocker || typeof powerSaveBlocker.start !== 'function') {
      return { ok: false, skipped: 'power_save_blocker_unavailable', type: normalizedType };
    }
    if (isActive()) return { ok: true, alreadyStarted: true, id: blockerId, type: normalizedType };
    try {
      blockerId = powerSaveBlocker.start(normalizedType);
      console.log(`[toc-app] power save blocker started (${normalizedType}, id=${blockerId})`);
      return { ok: true, id: blockerId, type: normalizedType };
    } catch (error) {
      console.warn(`[toc-app] unable to start power save blocker: ${error.message}`);
      blockerId = null;
      return { ok: false, error: error.message, type: normalizedType };
    }
  };

  const stop = () => {
    if (blockerId === null || blockerId === undefined) return false;
    const id = blockerId;
    blockerId = null;
    if (typeof powerSaveBlocker?.stop !== 'function') return false;
    try {
      if (typeof powerSaveBlocker.isStarted !== 'function' || powerSaveBlocker.isStarted(id)) {
        powerSaveBlocker.stop(id);
      }
      console.log(`[toc-app] power save blocker stopped (id=${id})`);
      return true;
    } catch (error) {
      console.warn(`[toc-app] unable to stop power save blocker: ${error.message}`);
      return false;
    }
  };

  start();
  return {
    enabled: Boolean(enabled),
    type: normalizedType,
    get id() { return blockerId; },
    start,
    stop,
    isActive
  };
}

function wirePowerMonitorDiagnostics({ powerMonitor, powerSaveGuard } = {}) {
  if (!powerMonitor || typeof powerMonitor.on !== 'function') return null;
  const bindings = [];
  const add = (event, handler) => {
    powerMonitor.on(event, handler);
    bindings.push([event, handler]);
  };

  add('suspend', () => {
    console.warn('[toc-app] system suspend detected; active automation may be interrupted');
  });
  add('resume', () => {
    console.warn('[toc-app] system resume detected; reasserting power save blocker');
    powerSaveGuard?.start?.();
  });
  add('lock-screen', () => {
    console.log('[toc-app] screen locked; power save blocker remains active');
  });
  add('unlock-screen', () => {
    console.log('[toc-app] screen unlocked; reasserting power save blocker');
    powerSaveGuard?.start?.();
  });

  return () => {
    for (const [event, handler] of bindings) {
      if (typeof powerMonitor.off === 'function') powerMonitor.off(event, handler);
      else if (typeof powerMonitor.removeListener === 'function') powerMonitor.removeListener(event, handler);
    }
  };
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

function createWindow({ BrowserWindow, url, screen }) {
  // 首页工作台形态需要宽画布(契约 D8):默认 1440×860,minWidth 1180(minHeight 640 不动);不引入 zoomFactor。
  const window = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 1180,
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
  window.once('ready-to-show', () => {
    // 小屏(工作区宽 <1500)直接最大化,保证 1180 断点以上的工作台布局有足够画布。
    try {
      const workAreaWidth = screen?.getPrimaryDisplay?.()?.workAreaSize?.width;
      if (Number.isFinite(workAreaWidth) && workAreaWidth < 1500 && typeof window.maximize === 'function') {
        window.maximize();
      }
    } catch (error) {
      console.warn(`[toc-app] unable to inspect work area for maximize heuristic: ${error.message}`);
    }
    window.show();
  });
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
    // 多账号启动页判定:onboarding 整页已删除,首屏一律落 home。无 active 账号时也进 home,
    // 由 home 页侧栏的「新增 BOSS 账号」入口(runBossAccountAddFlow)引导用户加账号/重登。
    // 返场用户即便 auth_state=verifying/login_required(重登 BOSS 中)也落 home,由设置/执行页
    // 展示恢复 CTA。这里仍探一次 accounts 接口以保持后端预热与潜在的诊断日志。
    await fetchJson(`http://127.0.0.1:${Number(port) || DEFAULT_BACKEND_PORT}/api/toc/accounts`);
  } catch (_error) {
    return 'home';
  }
  return 'home';
}

function wireAppLifecycle({ app, getWindow, stopBackend }) {
  let cleanupComplete = false;
  let cleanupPromise = null;
  app.on('window-all-closed', () => {
    stopBackend();
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => {
    // The current skeleton keeps a single window; a future packaging pass can recreate it here.
    getWindow();
  });
  app.on('before-quit', (event) => {
    if (cleanupComplete) return;
    event?.preventDefault?.();
    if (!cleanupPromise) {
      cleanupPromise = Promise.resolve(stopBackend()).catch((error) => {
        console.warn(`[toc-app] shutdown cleanup failed: ${error.message}`);
      }).finally(() => {
        cleanupComplete = true;
        app.quit();
      });
    }
  });
}

async function ensureTocAppDirectories(paths) {
  await Promise.all([
    fs.mkdir(paths.dataDir, { recursive: true }),
    fs.mkdir(paths.bossCliSessionDir, { recursive: true }),
    fs.mkdir(paths.diagnosticRoot, { recursive: true }),
    fs.mkdir(paths.logDir, { recursive: true }),
    fs.mkdir(paths.chromeUserDataDir, { recursive: true }),
    fs.mkdir(paths.downloadDir, { recursive: true }),
    fs.mkdir(paths.followupImageRoot, { recursive: true })
  ]);
}

// 密钥文件格式:带版本前缀,便于校验完整性——文件被截断/污染时不会被误当成有效密钥
// (否则会让所有旧密文解不开、表现为"配置丢失")。
const SETTINGS_KEY_FILE_PREFIX = 'toc-settings-key:v1:';
const SETTINGS_KEY_VALUE_RE = /^[A-Za-z0-9+/]{32,}={0,2}$/;

// 解析密钥文件内容:v1 前缀格式优先;无前缀但是合法 base64 视作旧版(我方上一版无前缀写入,
// 需迁移);其余(空/截断/乱码)返回 null → 触发恢复分支。
function parseSettingsKeyFileContent(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith(SETTINGS_KEY_FILE_PREFIX)) {
    const secret = text.slice(SETTINGS_KEY_FILE_PREFIX.length).trim();
    return SETTINGS_KEY_VALUE_RE.test(secret) ? { secret, legacy: false } : null;
  }
  // 无前缀:可能是上一版写入的裸 base64 密钥;合法才接受(并标记需补写前缀)。
  return SETTINGS_KEY_VALUE_RE.test(text) ? { secret: text, legacy: true } : null;
}

async function ensureSettingsEncryptionKey({
  safeStorage,
  dataDir,
  fileName = 'settings-key.safe',
  plainFileName = 'settings.key'
} = {}) {
  const plainPath = path.join(dataDir, plainFileName);
  const writeKeyFile = async (secret) => {
    try {
      await fs.writeFile(plainPath, `${SETTINGS_KEY_FILE_PREFIX}${secret}`, { mode: 0o600 });
    } catch (error) {
      console.warn(`[toc-app] 写入本地密钥失败(本次运行内仍可用): ${error.message}`);
    }
  };

  // 1) 稳定密钥文件 = 唯一真相源:随 userData 跨重装/更新保留,且【不依赖 safeStorage/代码签名身份】,
  //    因此不会因为重新打包/重签名而轮换 → 不会再丢用户已加密的 LLM Key。
  //    (本机单用户场景:密钥与它保护的 SQLite 同处 userData,加密的意义是"不裸明文"而非防本机攻击;
  //     待 App 正式签名+公证后,可改回 safeStorage 取得 Keychain 级保护。)
  try {
    const parsed = parseSettingsKeyFileContent(await fs.readFile(plainPath, 'utf8'));
    if (parsed) {
      if (parsed.legacy) await writeKeyFile(parsed.secret); // 旧裸格式 → 补写 v1 前缀
      return parsed.secret;
    }
    // 文件存在但内容非法(截断/污染):不当作有效密钥,落入下面的恢复分支(迁移或新建)。
    console.warn('[toc-app] 本地密钥文件内容无效(可能被截断/污染),进入恢复分支');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[toc-app] 读取本地密钥失败: ${error.message}`);
    }
  }

  // 2) 迁移老安装:此前用 safeStorage 密封过一把随机密钥(settings-key.safe)。趁它还能解开时
  //    迁移到稳定密钥文件,保住存量已加密的 LLM Key;解不开则只能新建(旧 LLM Key 需重填一次,
  //    后端已降级不崩)。
  let migrated = null;
  if (safeStorage
    && typeof safeStorage.decryptString === 'function'
    && (typeof safeStorage.isEncryptionAvailable !== 'function' || safeStorage.isEncryptionAvailable())) {
    try {
      const sealed = await fs.readFile(path.join(dataDir, fileName));
      const value = safeStorage.decryptString(sealed);
      if (typeof value === 'string' && value.trim()) migrated = value.trim();
    } catch (_error) {
      // 旧密钥不存在或解不开:走新建。
    }
  }

  const secret = migrated || crypto.randomBytes(32).toString('base64');
  await writeKeyFile(secret);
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
  pipeChildProcessLogs({
    child,
    logPath: spawnOptions.backendLogPath,
    title: 'toc backend',
    mirrorStdout: spawnOptions.mirrorStdio !== false,
    mirrorStderr: spawnOptions.mirrorStdio !== false
  });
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
  configureStableUserDataPath,
  configureNativeMenus,
  startChromeReadiness,
  configureLoginItem,
  configurePowerSaveBlocker,
  wirePowerMonitorDiagnostics,
  wireAppLifecycle,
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
