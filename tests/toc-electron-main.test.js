const test = require('node:test');
const assert = require('node:assert/strict');

const { createTocElectronMain, resolveStartPage, ensureTocChromeReady, isElectronEntrypoint, configureLoginItem } = require('../src/toc-app/electron-main');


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

test('Electron main creates a secure BrowserWindow and loads local TOC URL after backend starts', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { calls.push(['once', event]); if (event === 'ready-to-show') handler(); },
    show() { calls.push(['show']); },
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
    BrowserWindow: FakeBrowserWindow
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
  assert.equal(browserCall[1].width, 1180);
  assert.equal(browserCall[1].height, 740);
  assert.equal(browserCall[1].webPreferences.nodeIntegration, false);
  assert.equal(browserCall[1].webPreferences.contextIsolation, true);
  assert.equal(browserCall[1].webPreferences.sandbox, true);
  assert.equal(spawned[0].options.env.DATABASE_URL, 'sqlite:/tmp/toc-user-data/data/search-boss-toc.sqlite');
  assert.equal(spawned[0].options.env.BOSS_CLI_SESSION_DIR, '/tmp/toc-user-data/data/boss-cli-sessions');
  assert.equal(spawned[0].options.env.DIAGNOSTIC_ROOT, '/tmp/toc-user-data/data/diag');
  assert.deepEqual(calls.filter((entry) => entry[0] === 'loadURL')[0], ['loadURL', 'http://127.0.0.1:45678/toc-app/pages/home.html']);
  assert.ok(calls.some((entry) => entry[0] === 'show'));
  const ensureChromeIndex = calls.findIndex((entry) => entry[0] === 'ensureChrome');
  const spawnIndex = calls.findIndex((entry) => entry[0] === 'waitForBackend');
  assert.ok(ensureChromeIndex >= 0, 'Chrome should be ensured before backend starts');
  assert.ok(ensureChromeIndex < spawnIndex, 'Chrome should be ready before waiting on backend');
  assert.equal(calls[ensureChromeIndex][1].paths.chromeUserDataDir, '/tmp/toc-user-data/chrome-profile');
  assert.equal(calls[ensureChromeIndex][1].bossCdpEndpoint, 'http://127.0.0.1:9223');
});

test('Electron main wires tray, notification and optional login-item autostart', async () => {
  const calls = [];
  const fakeWindow = {
    loadURL: async (url) => calls.push(['loadURL', url]),
    once(event, handler) { if (event === 'ready-to-show') handler(); },
    show() { calls.push(['show']); },
    focus() { calls.push(['focus']); },
    hide() { calls.push(['hide']); },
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

test('Electron main resolves first-launch onboarding from local TOC status', async () => {
  const page = await resolveStartPage({
    port: 45680,
    fetchJson: async (url) => {
      assert.equal(url, 'http://127.0.0.1:45680/api/toc/status');
      return {
        bossAccount: { auth_state: 'login_required' },
        counts: { jobs: 0 }
      };
    }
  });

  assert.equal(page, 'onboarding');
});

test('Electron main keeps returning TOC users on home when BOSS login needs recovery', async () => {
  const page = await resolveStartPage({
    port: 45680,
    fetchJson: async () => ({
      bossAccount: { auth_state: 'verifying' },
      counts: { jobs: 3 }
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
    const sealed = await fs.readFile(path.join(tmp, 'data', 'settings-key.safe'));
    assert.match(sealed.toString('utf8'), /^sealed:/);
    assert.ok(sealed.toString('utf8').includes(secret));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
