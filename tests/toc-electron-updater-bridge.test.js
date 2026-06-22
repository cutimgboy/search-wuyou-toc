const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createElectronUpdaterBridge,
  startElectronUpdaterBridgeServer
} = require('../src/toc-app/electron-updater-bridge');

async function waitForStatus(bridge, expectedStatus, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await bridge.getStatus();
    if (status.job?.status === expectedStatus) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${expectedStatus}`);
}

test('Electron updater bridge checks, downloads, and installs a matching update', async () => {
  const calls = [];
  class FakeUpdater extends EventEmitter {
    constructor() {
      super();
      this.autoDownload = true;
    }

    setFeedURL(options) {
      calls.push(['setFeedURL', options]);
    }

    async checkForUpdates() {
      this.emit('checking-for-update');
      const updateInfo = {
        version: '1.2.0',
        releaseNotes: '修复更新流程',
        files: [{ url: '寻源助手-1.2.0-mac-arm64.zip' }]
      };
      this.emit('update-available', updateInfo);
      return { updateInfo };
    }

    async downloadUpdate() {
      calls.push(['downloadUpdate']);
      this.emit('download-progress', { percent: 42.5, transferred: 425, total: 1000 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      this.emit('update-downloaded', { version: '1.2.0' });
      return ['/tmp/update.zip'];
    }

    quitAndInstall(isSilent, isForceRunAfter) {
      calls.push(['quitAndInstall', isSilent, isForceRunAfter]);
    }
  }

  const bridge = createElectronUpdaterBridge({
    autoUpdater: new FakeUpdater(),
    feedUrl: 'https://updates.example.com/toc/stable/mac/arm64',
    channel: 'stable',
    currentVersion: '1.0.0',
    enabled: true,
    isPackaged: true,
    now: () => new Date('2026-06-22T08:00:00.000Z')
  });

  const initial = await bridge.getStatus();
  assert.equal(initial.selfUpgradeEnabled, true);
  assert.equal(initial.readiness.ready, true);
  assert.equal(initial.updateCheckUrlConfigured, true);

  const latest = await bridge.checkForUpdate();
  assert.equal(latest.version, '1.2.0');
  assert.equal(latest.updateAvailable, true);
  assert.equal(latest.changelog, '修复更新流程');
  assert.deepEqual(calls[0], ['setFeedURL', {
    provider: 'generic',
    url: 'https://updates.example.com/toc/stable/mac/arm64'
  }]);

  const job = await bridge.startOnlineUpgrade('1.2.0');
  assert.equal(job.status, 'running');
  assert.equal(job.targetVersion, '1.2.0');

  const installing = await waitForStatus(bridge, 'installing');
  assert.equal(installing.job.progress.percent, 100);
  assert.ok(calls.some((entry) => entry[0] === 'downloadUpdate'));
  assert.ok(calls.some((entry) => entry[0] === 'quitAndInstall'));
});

test('Electron updater bridge refuses to install when downloaded version mismatches the checked target', async () => {
  const calls = [];
  class FakeUpdater extends EventEmitter {
    setFeedURL() {}
    async checkForUpdates() {
      const updateInfo = { version: '1.2.0', releaseNotes: 'fix' };
      this.emit('update-available', updateInfo);
      return { updateInfo };
    }
    async downloadUpdate() {
      this.emit('update-downloaded', { version: '9.9.9' });
      return ['/tmp/wrong.zip'];
    }
    quitAndInstall() {
      calls.push('quitAndInstall');
    }
  }
  const bridge = createElectronUpdaterBridge({
    autoUpdater: new FakeUpdater(),
    feedUrl: 'https://updates.example.com/toc/stable/mac/arm64',
    currentVersion: '1.0.0',
    enabled: true,
    isPackaged: true
  });

  await bridge.checkForUpdate();
  await bridge.startOnlineUpgrade('1.2.0');
  const failed = await waitForStatus(bridge, 'failed');

  assert.match(failed.job.error, /does not match/);
  assert.deepEqual(calls, []);
});

test('Electron updater bridge server rejects unauthenticated local calls', async () => {
  const bridge = {
    getStatus: async () => ({ ok: true, currentVersion: '1.0.0' }),
    checkForUpdate: async () => ({ version: '1.1.0', updateAvailable: true }),
    startOnlineUpgrade: async (version) => ({ id: 'job-1', status: 'running', targetVersion: version })
  };

  const server = await startElectronUpdaterBridgeServer({ bridge, token: 'bridge-secret' });
  try {
    const rejected = await fetch(`${server.url}/status`);
    assert.equal(rejected.status, 401);

    const accepted = await fetch(`${server.url}/status`, {
      headers: { 'x-search-boss-update-token': 'bridge-secret' }
    });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).currentVersion, '1.0.0');
  } finally {
    await server.close();
  }
});
