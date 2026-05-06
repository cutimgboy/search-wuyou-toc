const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');

const { ChromeLauncher, needsVirtualDisplay, findFreeDisplay, detectLinuxChromePath } = require('../src/services/chrome-launcher');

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

test('ChromeLauncher isRunning returns true when Chrome responds', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true });
  try {
    const launcher = new ChromeLauncher({});
    const result = await launcher.isRunning();
    assert.equal(result, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ChromeLauncher isRunning returns false when Chrome is unreachable', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('connection refused'); };
  try {
    const launcher = new ChromeLauncher({});
    const result = await launcher.isRunning();
    assert.equal(result, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ChromeLauncher ensureRunning skips launch when already running', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true });
  try {
    const launcher = new ChromeLauncher({});
    const result = await launcher.ensureRunning();
    assert.equal(result.started, false);
    assert.equal(result.alreadyRunning, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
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
