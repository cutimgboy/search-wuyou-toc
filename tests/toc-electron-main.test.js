const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTocElectronMain,
  resolveStartPage,
  ensureTocChromeReady,
  isElectronEntrypoint,
  configureLoginItem,
  configurePowerSaveBlocker,
  wirePowerMonitorDiagnostics,
  wireAppLifecycle
} = require('../src/toc-app/electron-main');


test('Electron before-quit waits for native cleanup before allowing process exit', async () => {
  const handlers = {};
  let resolveCleanup;
  let quitCalls = 0;
  let prevented = false;
  const app = {
    on(event, handler) { handlers[event] = handler; },
    quit() { quitCalls += 1; }
  };
  wireAppLifecycle({
    app,
    getWindow: () => null,
    stopBackend: () => new Promise((resolve) => { resolveCleanup = resolve; })
  });

  handlers['before-quit']({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(quitCalls, 0);
  resolveCleanup();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quitCalls, 1);
});

test('Electron main starts when launched by the electron binary with this file as argv[1]', () => {
  assert.equal(isElectronEntrypoint({
    mainModule: { filename: 'electron' },
    currentModule: { filename: 'not-main' },
    argv: ['electron', require.resolve('../src/toc-app/electron-main')],
    versions: { electron: '42.3.1' }
  }), true);

  assert.equal(isElectronEntrypoint({
    mainModule: { filename: 'electron' },
    currentModule: { filename: 'not-main' },
    argv: ['electron', '/tmp/other-main.js'],
    versions: { electron: '42.3.1' }
  }), false);
});

test('Electron main pins userData to legacy search-boss directory before deriving SQLite path', async () => {
  const calls = [];
  let pinnedUserData = '';
  const fakeWindow = {
    loadURL: async () => {},
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() {},
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      getPath: (name) => {
        if (name === 'appData') return '/tmp/toc-appdata';
        if (name === 'userData') return pinnedUserData || '/tmp/toc-appdata/search-boss-toc';
        return '/tmp/toc-appdata';
      },
      setPath: (name, value) => {
        calls.push(['setPath', name, value]);
        if (name === 'userData') pinnedUserData = value;
      },
      whenReady: async () => calls.push(['whenReady']),
      on: () => {},
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: () => {} }
  };
  const spawned = [];
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45682,
    ensureChrome: async () => {},
    spawnBackend: async (spawnOptions) => { spawned.push(spawnOptions); return { kill() {} }; },
    waitForBackend: async () => {}
  });

  await main.start();

  assert.deepEqual(calls[0], ['setPath', 'userData', '/tmp/toc-appdata/search-boss']);
  assert.equal(spawned[0].options.env.DATABASE_URL, 'sqlite:/tmp/toc-appdata/search-boss/data/search-boss-toc.sqlite');
});

test('Electron main creates a secure BrowserWindow and loads local TOC URL after backend starts', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { calls.push(['once', event]); if (event === 'ready-to-show') handler(); },
    show() { calls.push(['show']); },
    setMenu(value) { calls.push(['setMenu', value]); },
    setAutoHideMenuBar(value) { calls.push(['setAutoHideMenuBar', value]); },
    on(event) { calls.push(['window.on', event]); }
  };
  class FakeBrowserWindow {
    constructor(options) { calls.push(['BrowserWindow', options]); return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => calls.push(['whenReady']),
      on: (event) => calls.push(['app.on', event]),
      quit: () => calls.push(['quit'])
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: {
      setApplicationMenu: (menu) => calls.push(['applicationMenu', menu])
    }
  };
  const spawned = [];
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45678,
    ensureChrome: async (payload) => calls.push(['ensureChrome', payload]),
    spawnBackend: async (spawnOptions) => { spawned.push(spawnOptions); return { kill: () => calls.push(['kill']) }; },
    waitForBackend: async (url) => calls.push(['waitForBackend', url])
  });

  await main.start();

  const browserCall = calls.find((entry) => entry[0] === 'BrowserWindow');
  assert.ok(browserCall);
  assert.equal(browserCall[1].width, 1440);
  assert.equal(browserCall[1].height, 860);
  assert.equal(browserCall[1].minWidth, 1180);
  assert.equal(browserCall[1].minHeight, 640);
  assert.equal(browserCall[1].autoHideMenuBar, true);
  assert.equal(browserCall[1].webPreferences.nodeIntegration, false);
  assert.equal(browserCall[1].webPreferences.contextIsolation, true);
  assert.equal(browserCall[1].webPreferences.sandbox, true);
  assert.equal(spawned[0].options.env.DATABASE_URL, 'sqlite:/tmp/toc-user-data/data/search-boss-toc.sqlite');
  assert.equal(spawned[0].options.env.BOSS_CLI_SESSION_DIR, '/tmp/toc-user-data/data/boss-cli-sessions');
  assert.equal(spawned[0].options.env.DIAGNOSTIC_ROOT, '/tmp/toc-user-data/data/diag');
  assert.deepEqual(calls.filter((entry) => entry[0] === 'loadURL')[0], ['loadURL', 'http://127.0.0.1:45678/toc-app/pages/home.html']);
  assert.ok(calls.some((entry) => entry[0] === 'show'));
  assert.deepEqual(calls.find((entry) => entry[0] === 'applicationMenu'), ['applicationMenu', null]);
  assert.deepEqual(calls.find((entry) => entry[0] === 'setMenu'), ['setMenu', null]);
  assert.deepEqual(calls.find((entry) => entry[0] === 'setAutoHideMenuBar'), ['setAutoHideMenuBar', true]);
  const ensureChromeCall = calls.find((entry) => entry[0] === 'ensureChrome');
  assert.ok(ensureChromeCall, 'Chrome readiness should start in the background');
  assert.equal(ensureChromeCall[1].paths.chromeUserDataDir, '/tmp/toc-user-data/chrome-profile');
  assert.equal(ensureChromeCall[1].bossCdpEndpoint, 'http://127.0.0.1:9223');
});

test('Electron main exposes an authenticated updater bridge to the backend when a feed is configured', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() {},
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      isPackaged: true,
      getVersion: () => '1.2.3',
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => {},
      on: (event) => calls.push(['app.on', event]),
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: () => {} }
  };
  const spawned = [];
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45683,
    updateFeedUrl: 'https://updates.example.com/toc/stable/mac/arm64',
    updateChannel: 'stable',
    createUpdaterBridgeServer: async (options) => {
      calls.push(['createUpdaterBridgeServer', options.feedUrl, options.channel, options.currentVersion]);
      return {
        enabled: true,
        url: 'http://127.0.0.1:54321',
        token: 'bridge-token',
        close: async () => calls.push(['bridge.close'])
      };
    },
    ensureChrome: async () => {},
    spawnBackend: async (spawnOptions) => { spawned.push(spawnOptions); return { kill: () => calls.push(['kill']) }; },
    waitForBackend: async () => {}
  });

  await main.start();
  await main.stopBackend();

  assert.deepEqual(calls.find((entry) => entry[0] === 'createUpdaterBridgeServer'), [
    'createUpdaterBridgeServer',
    'https://updates.example.com/toc/stable/mac/arm64',
    'stable',
    '1.2.3'
  ]);
  assert.equal(spawned[0].options.env.SELF_UPGRADE_ENABLED, 'true');
  assert.equal(spawned[0].options.env.APP_VERSION, '1.2.3');
  assert.equal(spawned[0].options.env.UPDATE_CHECK_URL, 'https://updates.example.com/toc/stable/mac/arm64');
  assert.equal(spawned[0].options.env.TOC_ELECTRON_UPDATE_BRIDGE_URL, 'http://127.0.0.1:54321');
  assert.equal(spawned[0].options.env.TOC_ELECTRON_UPDATE_BRIDGE_TOKEN, 'bridge-token');
  assert.ok(calls.some((entry) => entry[0] === 'bridge.close'));
});

test('Electron main exposes the authenticated native automation bridge to backend and closes it on shutdown', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async () => {},
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() {},
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => {},
      on: () => {},
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: () => {} },
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer() {} }
  };
  const spawned = [];
  let backendExit;
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45686,
    createNativeAutomationBridgeServer: async (options) => {
      calls.push(['createNativeAutomationBridgeServer', options.clipboard, options.nativeImage]);
      return {
        enabled: true,
        url: 'http://127.0.0.1:54323',
        token: 'native-token',
        close: async () => calls.push(['nativeBridge.close'])
      };
    },
    ensureChrome: async () => {},
    spawnBackend: async (spawnOptions) => {
      spawned.push(spawnOptions);
      return {
        once(event, handler) { if (event === 'exit') backendExit = handler; },
        kill() { calls.push(['backend.kill']); }
      };
    },
    waitForBackend: async () => {}
  });

  await main.start();
  const stopping = main.stopBackend();
  await Promise.resolve();
  assert.equal(calls.some((entry) => entry[0] === 'nativeBridge.close'), false);
  backendExit();
  await stopping;

  assert.deepEqual(calls.find((entry) => entry[0] === 'createNativeAutomationBridgeServer'), [
    'createNativeAutomationBridgeServer',
    fakeElectron.clipboard,
    fakeElectron.nativeImage
  ]);
  assert.equal(spawned[0].options.env.TOC_NATIVE_AUTOMATION_BRIDGE_URL, 'http://127.0.0.1:54323');
  assert.equal(spawned[0].options.env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN, 'native-token');
  assert.ok(calls.some((entry) => entry[0] === 'nativeBridge.close'));
  assert.ok(
    calls.findIndex((entry) => entry[0] === 'backend.kill')
      < calls.findIndex((entry) => entry[0] === 'nativeBridge.close'),
    'native bridge must remain alive until backend SIGTERM cleanup exits'
  );
});

test('Electron main uses the baked OSS update feed for normally launched packaged apps', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async () => {},
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() {},
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      isPackaged: true,
      getVersion: () => '1.2.3',
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => {},
      on: () => {},
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: () => {} }
  };
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45684,
    createUpdaterBridgeServer: async (options) => {
      calls.push(['createUpdaterBridgeServer', options.feedUrl]);
      return {
        enabled: true,
        url: 'http://127.0.0.1:54321',
        token: 'bridge-token',
        close() {}
      };
    },
    resolveUpdateSigningConfig: () => ({ enabled: false }),
    ensureChrome: async () => {},
    spawnBackend: async () => ({ kill() {} }),
    waitForBackend: async () => {}
  });

  await main.start();

  assert.deepEqual(calls.find((entry) => entry[0] === 'createUpdaterBridgeServer'), [
    'createUpdaterBridgeServer',
    'https://aihr-storage-br.oss-cn-beijing.aliyuncs.com/search-boss-toc/stable'
  ]);
});

test('Electron main can feed updater through a local signed OSS proxy', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async () => {},
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() {},
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      isPackaged: true,
      getVersion: () => '1.2.3',
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => {},
      on: () => {},
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: () => {} }
  };

  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45685,
    resolveUpdateSigningConfig: () => ({
      enabled: true,
      prefix: 'search-boss-toc/stable'
    }),
    createOssUpdateFeedServer: async (options) => {
      calls.push(['createOssUpdateFeedServer', options.prefix]);
      return {
        url: 'http://127.0.0.1:54322/feed-token',
        close: async () => calls.push(['signed-feed.close'])
      };
    },
    createUpdaterBridgeServer: async (options) => {
      calls.push(['createUpdaterBridgeServer', options.feedUrl]);
      return {
        enabled: true,
        url: 'http://127.0.0.1:54321',
        token: 'bridge-token',
        close: async () => calls.push(['bridge.close'])
      };
    },
    ensureChrome: async () => {},
    spawnBackend: async () => ({ kill() {} }),
    waitForBackend: async () => {}
  });

  await main.start();
  await main.stopBackend();

  assert.deepEqual(calls.find((entry) => entry[0] === 'createOssUpdateFeedServer'), [
    'createOssUpdateFeedServer',
    'search-boss-toc/stable'
  ]);
  assert.deepEqual(calls.find((entry) => entry[0] === 'createUpdaterBridgeServer'), [
    'createUpdaterBridgeServer',
    'http://127.0.0.1:54322/feed-token'
  ]);
  assert.ok(calls.some((entry) => entry[0] === 'signed-feed.close'));
});

test('Electron main does not block the app window on Chrome startup', async () => {
  const calls = [];
  let finishChrome;
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() { calls.push(['show']); },
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => {},
      on: () => {},
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu: () => {} }
  };
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45682,
    ensureChrome: async () => {
      calls.push(['ensureChrome:start']);
      await new Promise((resolve) => { finishChrome = resolve; });
      calls.push(['ensureChrome:end']);
      return { started: true };
    },
    spawnBackend: async () => ({ kill() {} }),
    waitForBackend: async () => calls.push(['waitForBackend'])
  });

  const result = await main.start();

  assert.ok(calls.some((entry) => entry[0] === 'loadURL'), 'window should load after backend health without waiting for Chrome');
  assert.ok(calls.some((entry) => entry[0] === 'show'));
  assert.ok(!calls.some((entry) => entry[0] === 'ensureChrome:end'));
  finishChrome();
  assert.deepEqual(await result.chromeReady, { started: true });
});


test('Electron main wires tray, notification and optional login-item autostart', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() { calls.push(['show']); },
    focus() { calls.push(['focus']); },
    hide() { calls.push(['hide']); },
    setMenu() {},
    setAutoHideMenuBar() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  class FakeTray {
    constructor(icon) { calls.push(['tray', icon]); }
    setToolTip(value) { calls.push(['tooltip', value]); }
    setContextMenu(menu) { calls.push(['contextMenu', menu.length]); }
    on(event, handler) { calls.push(['tray.on', event]); if (event === 'click') handler(); }
  }
  class FakeNotification {
    constructor(options) { calls.push(['notification', options]); }
    show() { calls.push(['notification.show']); }
    static isSupported() { return true; }
  }
  const fakeElectron = {
    app: {
      getPath: () => '/tmp/toc-user-data',
      whenReady: async () => calls.push(['whenReady']),
      on: (event) => calls.push(['app.on', event]),
      quit: () => calls.push(['quit']),
      setLoginItemSettings: (settings) => calls.push(['loginItem', settings])
    },
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    Menu: {
      buildFromTemplate(template) {
        calls.push(['menuTemplate', template.map((item) => item.label)]);
        return template;
      }
    },
    Notification: FakeNotification,
    nativeImage: {
      createEmpty: () => 'empty-icon'
    }
  };
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45679,
    autoStart: true,
    ensureChrome: async () => calls.push(['ensureChrome']),
    spawnBackend: async () => ({ kill: () => calls.push(['kill']) }),
    waitForBackend: async () => calls.push(['waitForBackend'])
  });

  await main.start();

  assert.ok(calls.some((entry) => entry[0] === 'tray'));
  assert.ok(calls.some((entry) => entry[0] === 'notification.show'));
  assert.deepEqual(calls.find((entry) => entry[0] === 'loginItem'), ['loginItem', { openAtLogin: true }]);
  assert.ok(calls.some((entry) => entry[0] === 'menuTemplate' && entry[1].includes('显示寻源助手')));
  assert.ok(calls.some((entry) => entry[0] === 'focus'));
});

test('Electron main lands on home on first launch when no active BOSS account exists', async () => {
  const page = await resolveStartPage({
    port: 45680,
    fetchJson: async (url) => {
      assert.equal(url, 'http://127.0.0.1:45680/api/toc/accounts');
      return { ok: true, accounts: [] };
    }
  });

  assert.equal(page, 'home');
});

test('Electron main keeps returning TOC users on home when an active BOSS account exists', async () => {
  const page = await resolveStartPage({
    port: 45680,
    fetchJson: async () => ({
      ok: true,
      accounts: [{ id: 1, status: 'active', authState: 'verifying', jobCount: 0 }]
    })
  });

  assert.equal(page, 'home');
});

test('Electron main respects explicit start page override', async () => {
  const page = await resolveStartPage({
    port: 45680,
    explicitStartPage: 'logs',
    fetchJson: async () => {
      throw new Error('should_not_fetch_status_when_explicit');
    }
  });

  assert.equal(page, 'logs');
});

test('Electron Chrome readiness uses the TOC profile and configured CDP endpoint', async () => {
  const calls = [];
  const result = await ensureTocChromeReady({
    paths: {
      chromeUserDataDir: '/tmp/toc-user-data/chrome-profile',
      downloadDir: '/tmp/toc-user-data/downloads'
    },
    bossCdpEndpoint: 'http://127.0.0.1:9333',
    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    launcherFactory: (options) => {
      calls.push(['launcher', options]);
      return {
        ensureRunning: async () => {
          calls.push(['ensureRunning']);
          return { alreadyRunning: true };
        }
      };
    }
  });

  assert.deepEqual(result, { alreadyRunning: true });
  assert.deepEqual(calls[0], ['launcher', {
    cdpEndpoint: 'http://127.0.0.1:9333',
    chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    userDataDir: '/tmp/toc-user-data/chrome-profile',
    downloadDir: '/tmp/toc-user-data/downloads'
  }]);
  assert.deepEqual(calls[1], ['ensureRunning']);
});


test('Electron main does not touch macOS login item unless autostart is enabled', () => {
  const calls = [];
  const app = { setLoginItemSettings: (settings) => calls.push(settings) };

  assert.equal(configureLoginItem({ app, autoStart: false }), false);
  assert.deepEqual(calls, []);

  assert.equal(configureLoginItem({ app, autoStart: true }), true);
  assert.deepEqual(calls, [{ openAtLogin: true }]);
});

test('Electron main starts and stops a sleep blocker for sourcing stability', () => {
  const calls = [];
  const activeIds = new Set();
  const guard = configurePowerSaveBlocker({
    powerSaveBlocker: {
      start(type) {
        calls.push(['start', type]);
        activeIds.add(7);
        return 7;
      },
      stop(id) {
        calls.push(['stop', id]);
        activeIds.delete(id);
      },
      isStarted(id) {
        return activeIds.has(id);
      }
    }
  });

  assert.equal(guard.type, 'prevent-display-sleep');
  assert.equal(guard.id, 7);
  assert.equal(guard.isActive(), true);
  assert.deepEqual(calls, [['start', 'prevent-display-sleep']]);

  guard.start();
  assert.deepEqual(calls, [['start', 'prevent-display-sleep']], 'repeated start should not duplicate blocker');

  assert.equal(guard.stop(), true);
  assert.deepEqual(calls, [['start', 'prevent-display-sleep'], ['stop', 7]]);
  assert.equal(guard.isActive(), false);
});

test('Electron main reasserts power blocker after OS resume and unlock', () => {
  const calls = [];
  const handlers = new Map();
  const cleanup = wirePowerMonitorDiagnostics({
    powerMonitor: {
      on(event, handler) {
        calls.push(['on', event]);
        handlers.set(event, handler);
      },
      off(event, handler) {
        calls.push(['off', event, handlers.get(event) === handler]);
      }
    },
    powerSaveGuard: {
      start() { calls.push(['guard.start']); }
    }
  });

  assert.equal(typeof cleanup, 'function');
  handlers.get('resume')();
  handlers.get('unlock-screen')();
  cleanup();

  assert.ok(calls.some((entry) => entry[0] === 'guard.start'));
  assert.ok(calls.filter((entry) => entry[0] === 'guard.start').length >= 2);
  assert.ok(calls.some((entry) => entry[0] === 'off' && entry[1] === 'resume' && entry[2] === true));
});

test('Electron main tolerates login item permission errors', () => {
  const oldWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(message);
  try {
    const app = { setLoginItemSettings: () => { throw new Error('Operation not permitted'); } };
    assert.equal(configureLoginItem({ app, autoStart: true }), false);
    assert.match(warnings[0], /unable to set login item/);
  } finally {
    console.warn = oldWarn;
  }
});

test('Electron main protects and passes a TOC settings encryption key with safeStorage', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'toc-safe-storage-'));
  const calls = [];
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() {},
    on() {}
  };
  class FakeBrowserWindow {
    constructor() { return fakeWindow; }
  }
  const fakeElectron = {
    app: {
      getPath: () => tmp,
      whenReady: async () => {},
      on: () => {},
      quit: () => {}
    },
    BrowserWindow: FakeBrowserWindow,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`sealed:${plain}`, 'utf8'),
      decryptString: (buffer) => String(buffer).replace(/^sealed:/, '')
    }
  };
  const spawned = [];
  const main = createTocElectronMain({
    electron: fakeElectron,
    repoRoot: '/repo/search-boss',
    port: 45681,
    ensureChrome: async () => {},
    spawnBackend: async (spawnOptions) => { spawned.push(spawnOptions); return { kill() {} }; },
    waitForBackend: async () => {}
  });

  try {
    await main.start();
    const secret = spawned[0].options.env.TOC_SETTINGS_ENCRYPTION_KEY;
    assert.match(secret, /^[A-Za-z0-9+/=]{32,}$/);
    // 密钥改为稳定文件 settings.key(随 userData 保留、不依赖签名身份 → 重装/更新不丢配置;
    // 不再用 safeStorage 密封 settings-key.safe),并带 v1 版本前缀防截断/污染。
    const keyFile = await fs.readFile(path.join(tmp, 'data', 'settings.key'), 'utf8');
    assert.equal(keyFile.trim(), `toc-settings-key:v1:${secret}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
