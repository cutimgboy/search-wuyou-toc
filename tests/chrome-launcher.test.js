const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');

const { ChromeLauncher, needsVirtualDisplay, findFreeDisplay, getDefaultDisplayRange, detectLinuxChromePath, detectWindowsChromePath, parseWindowsNetstatPids, shouldForceDeviceScaleFactor } = require('../src/services/chrome-launcher');

test('ChromeLauncher constructor parses port from cdpEndpoint', () => {
  const launcher = new ChromeLauncher({ cdpEndpoint: 'http://127.0.0.1:9333' });
  assert.equal(launcher.port, 9333);
  assert.equal(launcher.host, '127.0.0.1');
});

test('ChromeLauncher constructor defaults to port 9222', () => {
  const launcher = new ChromeLauncher({});
  assert.equal(launcher.port, 9222);
  assert.equal(launcher.cdpEndpoint, 'http://127.0.0.1:9222');
});

test('ChromeLauncher _applyFocusEmulation is skipped entirely when BOSS_BROWSER_FOCUS_EMULATION=0', async () => {
  const original = process.env.BOSS_BROWSER_FOCUS_EMULATION;
  try {
    process.env.BOSS_BROWSER_FOCUS_EMULATION = '0';
    let fetched = false;
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      fetchImpl: async () => { fetched = true; return { ok: true, json: async () => [] }; }
    });
    await launcher._applyFocusEmulation();
    assert.equal(fetched, false);
  } finally {
    if (original === undefined) delete process.env.BOSS_BROWSER_FOCUS_EMULATION;
    else process.env.BOSS_BROWSER_FOCUS_EMULATION = original;
  }
});

test('ChromeLauncher _applyFocusEmulation queries page targets when enabled and tolerates an empty target list', async () => {
  const original = process.env.BOSS_BROWSER_FOCUS_EMULATION;
  try {
    delete process.env.BOSS_BROWSER_FOCUS_EMULATION;
    let fetchedUrl = null;
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      fetchImpl: async (url) => { fetchedUrl = url; return { ok: true, json: async () => [] }; }
    });
    await launcher._applyFocusEmulation();
    assert.equal(fetchedUrl, 'http://127.0.0.1:9223/json');
  } finally {
    if (original === undefined) delete process.env.BOSS_BROWSER_FOCUS_EMULATION;
    else process.env.BOSS_BROWSER_FOCUS_EMULATION = original;
  }
});

// 一个最小的 CDP WebSocket 替身:next-tick 触发 open,并对每条 send 按 responder
// 回放一帧 message。用于在没有真实 Chrome 的情况下覆盖 focus emulation 的成功/错误路径。
function makeFakeWs(responder) {
  const listeners = { open: [], error: [], message: [] };
  const emit = (type, event) => { for (const cb of (listeners[type] || []).slice()) cb(event); };
  setTimeout(() => emit('open', {}), 0);
  return {
    addEventListener(type, cb) { (listeners[type] || (listeners[type] = [])).push(cb); },
    removeEventListener() {},
    send(data) {
      const { id, method } = JSON.parse(data);
      const resp = responder({ id, method });
      if (resp) setTimeout(() => emit('message', { data: JSON.stringify(resp) }), 0);
    },
    close() {}
  };
}

test('ChromeLauncher _applyFocusEmulationToTarget returns false when a CDP command errors (no false success)', async () => {
  const launcher = new ChromeLauncher({
    cdpEndpoint: 'http://127.0.0.1:9223',
    cdpWebSocketImpl: () => makeFakeWs(({ id, method }) =>
      method === 'Emulation.setFocusEmulationEnabled'
        ? { id, error: { code: -32601, message: 'method not found' } }
        : { id, result: {} })
  });

  const ok = await launcher._applyFocusEmulationToTarget({
    webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/ABC',
    url: 'https://www.zhipin.com/'
  });

  assert.equal(ok, false);
});

test('ChromeLauncher _applyFocusEmulationToTarget returns true only when both CDP commands succeed', async () => {
  const launcher = new ChromeLauncher({
    cdpEndpoint: 'http://127.0.0.1:9223',
    cdpWebSocketImpl: () => makeFakeWs(({ id }) => ({ id, result: {} }))
  });

  const ok = await launcher._applyFocusEmulationToTarget({
    webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/ABC'
  });

  assert.equal(ok, true);
});


test('ChromeLauncher publishes CDP outside the container when remote debugging address is configured', () => {
  const originalEnv = process.env.CHROME_REMOTE_DEBUGGING_ADDRESS;
  try {
    process.env.CHROME_REMOTE_DEBUGGING_ADDRESS = '0.0.0.0';
    const launcher = new ChromeLauncher({ cdpEndpoint: 'http://127.0.0.1:9223' });
    assert.equal(launcher.remoteDebuggingAddress, '0.0.0.0');
    assert.ok(launcher._buildLaunchArgs().includes('--remote-debugging-address=0.0.0.0'));
  } finally {
    if (originalEnv === undefined) {
      delete process.env.CHROME_REMOTE_DEBUGGING_ADDRESS;
    } else {
      process.env.CHROME_REMOTE_DEBUGGING_ADDRESS = originalEnv;
    }
  }
});

test('ChromeLauncher disables window-occlusion backgrounding on Windows', () => {
  const originalPlatform = os.platform;
  try {
    os.platform = () => 'win32';
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      userDataDir: 'C:\\Users\\me\\AppData\\Roaming\\寻源助手\\chrome-profile'
    });
    const args = launcher._buildLaunchArgs();

    assert.ok(args.includes('--remote-debugging-port=9223'));
    assert.ok(args.includes('--user-data-dir=C:\\Users\\me\\AppData\\Roaming\\寻源助手\\chrome-profile'));
    assert.ok(args.includes('--no-first-run'));
    assert.ok(args.includes('--no-default-browser-check'));
    assert.ok(args.includes('--remote-allow-origins=*'));
    assert.ok(args.includes('--lang=zh-CN'));
    assert.ok(args.includes('--accept-lang=zh-CN,en'));
    assert.ok(args.includes('--start-maximized'));
    assert.equal(args.some((arg) => arg.startsWith('--window-size=')), false);
    assert.ok(args.includes('--force-device-scale-factor=1'));
    // 外接显示器场景：窗口被盖住时 Windows 原生遮挡检测会节流渲染，必须显式禁掉。
    assert.ok(args.includes('--disable-features=CalculateNativeWinOcclusion'));
    assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
    assert.ok(args.includes('--disable-renderer-backgrounding'));
    assert.ok(args.includes('--disable-background-timer-throttling'));
    assert.equal(args.includes('--disable-breakpad'), false);
    assert.equal(args.includes('--disable-crash-reporter'), false);
    assert.equal(args.includes('--no-crash-upload'), false);
    assert.equal(args.includes('--disable-component-update'), false);
    assert.equal(args.includes('--disable-domain-reliability'), false);
    assert.equal(args.includes('--metrics-recording-only'), false);
  } finally {
    os.platform = originalPlatform;
  }
});

test('ChromeLauncher allows disabling Windows forced device scale factor for per-customer A/B', () => {
  const originalPlatform = os.platform;
  const original = process.env.TOC_CHROME_FORCE_DEVICE_SCALE_FACTOR;
  try {
    os.platform = () => 'win32';
    process.env.TOC_CHROME_FORCE_DEVICE_SCALE_FACTOR = '0';
    assert.equal(shouldForceDeviceScaleFactor(), false);
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      chromePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    });
    const args = launcher._buildLaunchArgs();
    assert.equal(args.includes('--force-device-scale-factor=1'), false);
    assert.ok(args.includes('--disable-features=CalculateNativeWinOcclusion'));
  } finally {
    os.platform = originalPlatform;
    if (original === undefined) delete process.env.TOC_CHROME_FORCE_DEVICE_SCALE_FACTOR;
    else process.env.TOC_CHROME_FORCE_DEVICE_SCALE_FACTOR = original;
  }
});

test('ChromeLauncher starts macOS desktop Chrome maximized without fixed window size', () => {
  const originalPlatform = os.platform;
  try {
    os.platform = () => 'darwin';
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    });
    const args = launcher._buildLaunchArgs();

    assert.ok(args.includes('--start-maximized'));
    assert.equal(args.some((arg) => arg.startsWith('--window-size=')), false);
    assert.equal(args.includes('--force-device-scale-factor=1'), false);
  } finally {
    os.platform = originalPlatform;
  }
});

test('ChromeLauncher gives macOS the same anti-backgrounding flags as win/linux (occluded windows keep painting)', () => {
  const originalPlatform = os.platform;
  try {
    os.platform = () => 'darwin';
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    });
    const args = launcher._buildLaunchArgs();

    assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
    assert.ok(args.includes('--disable-renderer-backgrounding'));
    assert.ok(args.includes('--disable-background-timer-throttling'));
    // NWOD 是 Windows 专有,macOS 不应携带该特性开关。
    assert.equal(args.includes('--disable-features=CalculateNativeWinOcclusion'), false);
  } finally {
    os.platform = originalPlatform;
  }
});

test('ChromeLauncher keeps Linux container stability flags', () => {
  const originalPlatform = os.platform;
  try {
    os.platform = () => 'linux';
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      chromePath: '/usr/bin/google-chrome'
    });
    const args = launcher._buildLaunchArgs();

    assert.ok(args.includes('--disable-background-timer-throttling'));
    assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
    assert.ok(args.includes('--disable-renderer-backgrounding'));
    assert.ok(args.includes('--disable-breakpad'));
    assert.ok(args.includes('--disable-crash-reporter'));
    assert.ok(args.includes('--no-crash-upload'));
    assert.ok(args.includes('--disable-component-update'));
    assert.ok(args.includes('--disable-domain-reliability'));
    assert.ok(args.includes('--metrics-recording-only'));
    assert.ok(args.includes('--start-maximized'));
    assert.ok(args.includes('--window-size=1920,1080'));
    assert.ok(args.includes('--no-sandbox'));
    assert.ok(args.includes('--disable-setuid-sandbox'));
  } finally {
    os.platform = originalPlatform;
  }
});

test('detectLinuxChromePath supports ungoogled-chromium path', () => {
  const originalAccessSync = fs.accessSync;
  try {
    fs.accessSync = (target) => {
      if (target === '/usr/bin/ungoogled-chromium') {
        return true;
      }
      throw new Error('not found');
    };
    assert.equal(detectLinuxChromePath(), '/usr/bin/ungoogled-chromium');
  } finally {
    fs.accessSync = originalAccessSync;
  }
});

test('detectWindowsChromePath honors a per-user %LOCALAPPDATA% install', () => {
  const originalAccessSync = fs.accessSync;
  const originalLocal = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = 'C:\\Users\\me\\AppData\\Local';
    const expected = 'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
    fs.accessSync = (target) => {
      if (target === expected) return true;
      throw new Error('not found');
    };
    assert.equal(detectWindowsChromePath(), expected);
  } finally {
    fs.accessSync = originalAccessSync;
    if (originalLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocal;
  }
});

test('detectWindowsChromePath falls back to default Program Files path when nothing is found', () => {
  const originalAccessSync = fs.accessSync;
  try {
    fs.accessSync = () => { throw new Error('not found'); };
    assert.equal(
      detectWindowsChromePath(),
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    );
  } finally {
    fs.accessSync = originalAccessSync;
  }
});

test('parseWindowsNetstatPids extracts LISTENING pids for the target port only', () => {
  const sample = [
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:9223         0.0.0.0:0              LISTENING       4321',
    '  TCP    127.0.0.1:9223         127.0.0.1:55012        ESTABLISHED     4321',
    '  TCP    127.0.0.1:9999         0.0.0.0:0              LISTENING       8888',
    '  TCP    [::1]:9223             [::]:0                 LISTENING       4321',
  ].join('\r\n');
  assert.deepEqual(parseWindowsNetstatPids(sample, 9223), ['4321']);
  assert.deepEqual(parseWindowsNetstatPids(sample, 9999), ['8888']);
  assert.deepEqual(parseWindowsNetstatPids(sample, 7000), []);
});

test('ChromeLauncher isRunning returns true when Chrome responds', async () => {
  const launcher = new ChromeLauncher({ fetchImpl: async () => ({ ok: true }) });
  const result = await launcher.isRunning();
  assert.equal(result, true);
});

test('ChromeLauncher isRunning returns false when Chrome is unreachable', async () => {
  const launcher = new ChromeLauncher({ fetchImpl: async () => { throw new Error('connection refused'); } });
  const result = await launcher.isRunning();
  assert.equal(result, false);
});

test('ChromeLauncher ensureRunning skips launch when already running', async () => {
  const launcher = new ChromeLauncher({ fetchImpl: async () => ({ ok: true }) });
  const result = await launcher.ensureRunning();
  assert.equal(result.started, false);
  assert.equal(result.alreadyRunning, true);
});


test('ChromeLauncher connectExisting attaches to a running browser without launching', async () => {
  const launcher = new ChromeLauncher({});
  const calls = [];

  launcher.isRunning = async () => true;
  launcher._attachToRunning = async () => {
    calls.push('attach');
    return { started: false, alreadyRunning: true };
  };
  launcher._launch = async () => {
    calls.push('launch');
    return { started: true };
  };

  const result = await launcher.connectExisting();

  assert.equal(result.started, false);
  assert.equal(result.alreadyRunning, true);
  assert.deepEqual(calls, ['attach']);
});

test('ChromeLauncher connectExisting fails instead of launching when browser is offline', async () => {
  const launcher = new ChromeLauncher({ cdpEndpoint: 'http://192.168.5.2:9222' });
  let launched = false;

  launcher.isRunning = async () => false;
  launcher._launch = async () => { launched = true; };

  await assert.rejects(
    () => launcher.connectExisting(),
    /Chrome is not running at http:\/\/192\.168\.5\.2:9222/
  );
  assert.equal(launched, false);
});

test('ChromeLauncher ensureRunning injects stealth scripts when already running', async () => {
  const launcher = new ChromeLauncher({});
  const calls = [];

  launcher.isRunning = async () => true;
  launcher._injectStealthScripts = async () => {
    calls.push('inject');
  };
  launcher._ensureBossPage = async () => {
    calls.push('ensureBossPage');
  };

  const result = await launcher.ensureRunning();

  assert.equal(result.started, false);
  assert.equal(result.alreadyRunning, true);
  assert.deepEqual(calls, ['inject', 'ensureBossPage']);
});

test('ChromeLauncher stealth target watcher primes eligible targets before the first interval', async () => {
  const originalEnv = process.env.BOSS_STEALTH_TARGET_WATCH;
  try {
    delete process.env.BOSS_STEALTH_TARGET_WATCH;
    const injected = [];
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ([
          {
            id: 'worker-1',
            type: 'service_worker',
            url: 'https://www.zhipin.com/sw.js',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/worker/worker-1'
          }
        ])
      })
    });

    launcher._lastStealthScript = 'STEALTH';
    launcher._injectStealthIntoTarget = async (target, script) => {
      injected.push({ id: target.id, script });
      launcher._stealthRegisteredTargets.add(target.id);
    };

    await launcher._startStealthTargetWatcher();

    assert.deepEqual(injected, [{ id: 'worker-1', script: 'STEALTH' }]);
    launcher._stopStealthTargetWatcher();
  } finally {
    if (originalEnv === undefined) delete process.env.BOSS_STEALTH_TARGET_WATCH;
    else process.env.BOSS_STEALTH_TARGET_WATCH = originalEnv;
  }
});

test('ChromeLauncher stealth target watcher does not overlap slow ticks for the same target', async () => {
  const originalWatch = process.env.BOSS_STEALTH_TARGET_WATCH;
  const originalInterval = process.env.BOSS_STEALTH_WATCH_INTERVAL_MS;
  let firstTick;
  const blockers = [];
  let injectionCount = 0;
  let observedCount = 0;
  try {
    delete process.env.BOSS_STEALTH_TARGET_WATCH;
    process.env.BOSS_STEALTH_WATCH_INTERVAL_MS = '1';
    const launcher = new ChromeLauncher({
      cdpEndpoint: 'http://127.0.0.1:9223',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ([
          {
            id: 'worker-1',
            type: 'service_worker',
            url: 'https://www.zhipin.com/sw.js',
            webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/worker/worker-1'
          }
        ])
      })
    });

    launcher._lastStealthScript = 'STEALTH';
    launcher._injectStealthIntoTarget = async () => {
      injectionCount += 1;
      await new Promise((resolve) => blockers.push(resolve));
      launcher._stealthRegisteredTargets.add('worker-1');
    };

    firstTick = launcher._startStealthTargetWatcher();
    await new Promise((resolve) => setTimeout(resolve, 20));
    observedCount = injectionCount;
    launcher._stopStealthTargetWatcher();
  } finally {
    while (blockers.length > 0) blockers.shift()();
    if (firstTick) await firstTick;
    if (originalWatch === undefined) delete process.env.BOSS_STEALTH_TARGET_WATCH;
    else process.env.BOSS_STEALTH_TARGET_WATCH = originalWatch;
    if (originalInterval === undefined) delete process.env.BOSS_STEALTH_WATCH_INTERVAL_MS;
    else process.env.BOSS_STEALTH_WATCH_INTERVAL_MS = originalInterval;
  }

  assert.equal(observedCount, 1);
});

test('needsVirtualDisplay returns false on non-linux', () => {
  if (os.platform() !== 'linux') {
    assert.equal(needsVirtualDisplay(), false);
  }
});

test('needsVirtualDisplay returns false when DISPLAY is set on linux', () => {
  const origPlatform = Object.getOwnPropertyDescriptor(os, 'platform');
  const origDisplay = process.env.DISPLAY;
  try {
    os.platform = () => 'linux';
    process.env.DISPLAY = ':0';
    // needsVirtualDisplay checks os.platform() at module level,
    // but the function reads it at call time — so this works
    // only if we also patch at the right level. Since we exported
    // the function, we can test the logic directly.
    // On non-linux CI this will just confirm false.
    if (os.platform() === 'linux') {
      assert.equal(needsVirtualDisplay(), false);
    }
  } finally {
    if (origDisplay === undefined) {
      delete process.env.DISPLAY;
    } else {
      process.env.DISPLAY = origDisplay;
    }
    if (origPlatform) {
      Object.defineProperty(os, 'platform', origPlatform);
    }
  }
});

test('findFreeDisplay returns a number in expected range', () => {
  const display = findFreeDisplay(99, 199);
  // Returns null only if every socket in the range exists AND every number is
  // claimed in-process; on a clean dev box at least :99 is free.
  assert.ok(display === null || (typeof display === 'number' && display >= 99 && display <= 199));
});

test('findFreeDisplay default pool spans :99-:9999 (≫ old 101-slot cap)', () => {
  const origStart = process.env.XVFB_DISPLAY_START;
  const origEnd = process.env.XVFB_DISPLAY_END;
  try {
    delete process.env.XVFB_DISPLAY_START;
    delete process.env.XVFB_DISPLAY_END;
    const range = getDefaultDisplayRange();
    assert.equal(range.start, 99);
    assert.equal(range.end, 9999);
    // 不再被卡在 101 个槽位
    assert.ok(range.end - range.start + 1 > 101);
  } finally {
    if (origStart === undefined) delete process.env.XVFB_DISPLAY_START; else process.env.XVFB_DISPLAY_START = origStart;
    if (origEnd === undefined) delete process.env.XVFB_DISPLAY_END; else process.env.XVFB_DISPLAY_END = origEnd;
  }
});

test('getDefaultDisplayRange honors XVFB_DISPLAY_START / XVFB_DISPLAY_END env overrides', () => {
  const origStart = process.env.XVFB_DISPLAY_START;
  const origEnd = process.env.XVFB_DISPLAY_END;
  try {
    process.env.XVFB_DISPLAY_START = '200';
    process.env.XVFB_DISPLAY_END = '500';
    const range = getDefaultDisplayRange();
    assert.equal(range.start, 200);
    assert.equal(range.end, 500);
  } finally {
    if (origStart === undefined) delete process.env.XVFB_DISPLAY_START; else process.env.XVFB_DISPLAY_START = origStart;
    if (origEnd === undefined) delete process.env.XVFB_DISPLAY_END; else process.env.XVFB_DISPLAY_END = origEnd;
  }
});

test('getDefaultDisplayRange falls back to defaults on garbage / out-of-bound env', () => {
  const origStart = process.env.XVFB_DISPLAY_START;
  const origEnd = process.env.XVFB_DISPLAY_END;
  try {
    // 非整数
    process.env.XVFB_DISPLAY_START = 'abc';
    process.env.XVFB_DISPLAY_END = '7.5';
    let range = getDefaultDisplayRange();
    assert.equal(range.start, 99);
    assert.equal(range.end, 9999);

    // 越界
    process.env.XVFB_DISPLAY_START = '0';
    process.env.XVFB_DISPLAY_END = '99999';
    range = getDefaultDisplayRange();
    assert.equal(range.start, 99);
    assert.equal(range.end, 9999);

    // start > end → 全部回退默认（避免空池）
    process.env.XVFB_DISPLAY_START = '500';
    process.env.XVFB_DISPLAY_END = '100';
    range = getDefaultDisplayRange();
    assert.equal(range.start, 99);
    assert.equal(range.end, 9999);
  } finally {
    if (origStart === undefined) delete process.env.XVFB_DISPLAY_START; else process.env.XVFB_DISPLAY_START = origStart;
    if (origEnd === undefined) delete process.env.XVFB_DISPLAY_END; else process.env.XVFB_DISPLAY_END = origEnd;
  }
});

test('findFreeDisplay uses env-derived defaults when called without args', () => {
  const origStart = process.env.XVFB_DISPLAY_START;
  const origEnd = process.env.XVFB_DISPLAY_END;
  try {
    // 收窄到很小的范围方便断言；既验证 env 生效，又验证默认值取自 env
    process.env.XVFB_DISPLAY_START = '300';
    process.env.XVFB_DISPLAY_END = '310';
    const display = findFreeDisplay();
    assert.ok(display === null || (typeof display === 'number' && display >= 300 && display <= 310));
  } finally {
    if (origStart === undefined) delete process.env.XVFB_DISPLAY_START; else process.env.XVFB_DISPLAY_START = origStart;
    if (origEnd === undefined) delete process.env.XVFB_DISPLAY_END; else process.env.XVFB_DISPLAY_END = origEnd;
  }
});

test('_buildChildEnv overrides DISPLAY only when launcher owns a private one', () => {
  const launcher = new ChromeLauncher({});
  const originalDisplay = process.env.DISPLAY;
  try {
    process.env.DISPLAY = ':0';
    // Without a private display, fall back to whatever process.env has.
    assert.equal(launcher._buildChildEnv().DISPLAY, ':0');

    // With a private display, the child gets the private one and process.env
    // is left untouched (so other launchers in the same node process still
    // see the host's DISPLAY and won't try to share our Xvfb).
    launcher._display = ':137';
    assert.equal(launcher._buildChildEnv().DISPLAY, ':137');
    assert.equal(process.env.DISPLAY, ':0');
  } finally {
    if (originalDisplay === undefined) {
      delete process.env.DISPLAY;
    } else {
      process.env.DISPLAY = originalDisplay;
    }
  }
});

test('_ensureDisplay reuses an already-running private Xvfb on restart', () => {
  const launcher = new ChromeLauncher({});
  // Simulate the post-first-launch state: this launcher already owns a Xvfb.
  launcher._display = ':123';
  launcher._displayNum = 123;
  launcher._xvfbProcess = { pid: 4242 };

  const before = process.env.DISPLAY;
  launcher._ensureDisplay();
  // Reuse path must not spawn a new Xvfb and must not pollute process.env.
  assert.equal(launcher._display, ':123');
  assert.equal(process.env.DISPLAY, before);
});
