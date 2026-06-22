const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const http = require('node:http');

const {
  UpdateService,
  assertSafeVersion,
  compareVersions,
  parseUpdateManifest,
  buildUpdateEnvironment
} = require('../src/services/update-service');

async function waitForJobStatus(service, expectedStatus, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let status = await service.getJobStatus();
  while (status?.status !== expectedStatus && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    status = await service.getJobStatus();
  }
  return status;
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}
 

test('assertSafeVersion rejects latest and unsafe version strings', () => {
  assert.equal(assertSafeVersion('1.2.3'), '1.2.3');
  assert.throws(() => assertSafeVersion('latest'), /明确版本号/);
  assert.throws(() => assertSafeVersion('1.2.3;rm -rf /'), /明确版本号/);
});

test('compareVersions detects newer semantic versions', () => {
  assert.equal(compareVersions('1.1.0', '1.0.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
});

test('parseUpdateManifest accepts common update server payload shapes', () => {
  assert.deepEqual(parseUpdateManifest({ app_version: '1.2.0', releaseNotes: 'fixes', digest: 'sha256:abc' }), {
    version: '1.2.0',
    channel: undefined,
    changelog: 'fixes',
    checksum: '',
    packageUrl: '',
    image: '',
    imageDigest: 'sha256:abc',
    mandatory: false
  });
  assert.deepEqual(parseUpdateManifest('1.3.0'), { version: '1.3.0' });
  assert.deepEqual(parseUpdateManifest('version: 1.4.0'), { version: '1.4.0' });
});

test('UpdateService checks remote manifest and reports update availability', async () => {
  const calls = [];
  const service = new UpdateService({
    currentVersion: '1.0.0',
    channel: 'stable',
    updateCheckUrl: 'https://updates.example.com/search-boss',
    clientContextProvider: () => ({
      product: 'search-boss',
      licenseValid: true,
      fingerprintVersion: 2,
      licenseProof: 'signed.license'
    }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ version: '1.1.0', changelog: '升级说明' })
      };
    },
    now: () => new Date('2026-04-26T00:00:00.000Z')
  });

  const result = await service.checkForUpdate();

  assert.equal(result.version, '1.1.0');
  assert.equal(result.updateAvailable, true);
  assert.equal(result.checkedAt, '2026-04-26T00:00:00.000Z');
  assert.match(calls[0].url, /channel=stable/);
  assert.match(calls[0].url, /currentVersion=1\.0\.0/);
  assert.doesNotMatch(calls[0].url, /customer=/);
  assert.equal(calls[0].options.headers['X-Search-Boss-License-Proof'], 'signed.license');
  assert.equal(calls[0].options.headers['X-Search-Boss-License-Valid'], 'true');
});


test('buildUpdateEnvironment passes manifest image details to install script', () => {
  assert.deepEqual(buildUpdateEnvironment({
    image: 'registry.example.com/search-boss:1.2.0',
    imageDigest: 'sha256:def'
  }), {
    UPDATE_IMAGE_REF: 'registry.example.com/search-boss:1.2.0',
    UPDATE_IMAGE_DIGEST: 'sha256:def'
  });
});

test('UpdateService delegates packaged Electron updates to the local bridge', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({
      method: req.method,
      url: req.url,
      token: req.headers['x-search-boss-update-token']
    });
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.headers['x-search-boss-update-token'] !== 'bridge-token') {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/status') {
        res.end(JSON.stringify({
          currentVersion: '1.0.0',
          selfUpgradeEnabled: true,
          readiness: { ready: true, blockers: [] },
          job: null
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/check') {
        res.end(JSON.stringify({
          version: '1.1.0',
          updateAvailable: true,
          checkedAt: '2026-06-22T08:00:00.000Z'
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/start') {
        const body = JSON.parse(raw || '{}');
        res.statusCode = 202;
        res.end(JSON.stringify({ id: 'electron-update-1', status: 'running', targetVersion: body.version }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });
  const bridgeUrl = await listen(server);
  const service = new UpdateService({
    currentVersion: '1.0.0',
    electronUpdateBridgeUrl: bridgeUrl,
    electronUpdateBridgeToken: 'bridge-token'
  });

  try {
    const status = await service.getStatus();
    const latest = await service.checkForUpdate();
    const job = await service.startOnlineUpgrade('1.1.0');

    assert.equal(status.selfUpgradeEnabled, true);
    assert.equal(latest.version, '1.1.0');
    assert.equal(job.targetVersion, '1.1.0');
    assert.deepEqual(calls.map((call) => [call.method, call.url, call.token]), [
      ['GET', '/status', 'bridge-token'],
      ['POST', '/check', 'bridge-token'],
      ['POST', '/start', 'bridge-token']
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('UpdateService startOnlineUpgrade is gated and spawns only install update with a safe version', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-update-service-'));
  const installScript = path.join(tmpDir, 'install.sh');
  await fs.writeFile(installScript, '#!/usr/bin/env bash\n');
  await fs.chmod(installScript, 0o755);
  const spawnCalls = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 12345;

  const service = new UpdateService({
    currentVersion: '1.0.0',
    enabled: true,
    updateCheckUrl: 'https://updates.example.com/search-boss',
    workDir: tmpDir,
    installScript,
    logDir: path.join(tmpDir, 'updates'),
    spawnImpl: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      setTimeout(() => {
        child.stdout.emit('data', 'upgrade ok\n');
        child.emit('close', 0);
      }, 5);
      return child;
    },
    now: () => new Date('2026-04-26T00:00:00.000Z')
  });
  service.latest = { version: '1.1.0', updateAvailable: true, image: 'registry.example.com/team/search-boss:1.1.0', imageDigest: 'sha256:abc' };

  const job = await service.startOnlineUpgrade('1.1.0');

  assert.ok(['running', 'succeeded'].includes(job.status));
  assert.equal(job.targetVersion, '1.1.0');
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, 'bash');
  assert.deepEqual(spawnCalls[0].args, [installScript, 'update', '1.1.0']);
  assert.equal(spawnCalls[0].options.env.UPDATE_IMAGE_REF, 'registry.example.com/team/search-boss:1.1.0');
  assert.equal(spawnCalls[0].options.env.UPDATE_IMAGE_DIGEST, 'sha256:abc');

  const status = await waitForJobStatus(service, 'succeeded');
  assert.equal(status.status, 'succeeded');
  const logs = await service.getLogs();
  assert.match(logs.logs, /upgrade ok/);
});


test('UpdateService refuses page online upgrade when manifest lacks an image', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-update-service-'));
  const installScript = path.join(tmpDir, 'install.sh');
  await fs.writeFile(installScript, '#!/usr/bin/env bash\n');
  await fs.chmod(installScript, 0o755);
  const service = new UpdateService({
    currentVersion: '1.0.0',
    enabled: true,
    updateCheckUrl: 'https://updates.example.com/search-boss',
    workDir: tmpDir,
    installScript,
    logDir: path.join(tmpDir, 'updates')
  });
  service.latest = { version: '1.1.0', updateAvailable: true };

  await assert.rejects(
    () => service.startOnlineUpgrade('1.1.0'),
    /缺少镜像地址 image/
  );
});

test('UpdateService refuses start when upgrader prerequisites are missing', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-update-service-'));
  const service = new UpdateService({
    currentVersion: '1.0.0',
    enabled: true,
    updateCheckUrl: 'https://updates.example.com/search-boss',
    workDir: tmpDir,
    installScript: path.join(tmpDir, 'missing-install.sh'),
    logDir: path.join(tmpDir, 'updates')
  });
  service.latest = { version: '1.1.0', updateAvailable: true, image: 'registry.example.com/search-boss:1.1.0' };

  const status = await service.getStatus();
  assert.equal(status.readiness.ready, false);
  assert.ok(status.readiness.blockers.includes('install_script_unavailable'));
  await assert.rejects(
    () => service.startOnlineUpgrade('1.1.0'),
    /升级器未就绪/
  );
});

test('UpdateService requires explicit version matching the last checked update', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-update-service-'));
  const installScript = path.join(tmpDir, 'install.sh');
  await fs.writeFile(installScript, '#!/usr/bin/env bash\n');
  await fs.chmod(installScript, 0o755);
  const service = new UpdateService({
    currentVersion: '1.0.0',
    enabled: true,
    updateCheckUrl: 'https://updates.example.com/search-boss',
    workDir: tmpDir,
    installScript,
    logDir: path.join(tmpDir, 'updates')
  });
  service.latest = { version: '1.1.0', updateAvailable: true, image: 'registry.example.com/search-boss:1.1.0' };

  await assert.rejects(
    () => service.startOnlineUpgrade('1.2.0'),
    /最近一次检查结果一致/
  );
});

test('UpdateService marks stale running metadata failed and releases lock', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-update-service-'));
  const logDir = path.join(tmpDir, 'updates');
  await fs.mkdir(logDir, { recursive: true });
  const metadataPath = path.join(logDir, 'latest.json');
  const lockPath = path.join(logDir, 'upgrade.lock');
  await fs.writeFile(metadataPath, JSON.stringify({
    id: 'update-stale',
    status: 'running',
    targetVersion: '1.1.0',
    startedAt: '2026-04-26T00:00:00.000Z',
    logPath: path.join(logDir, 'update-stale.log')
  }));
  await fs.writeFile(lockPath, '{}');
  const service = new UpdateService({
    currentVersion: '1.0.0',
    logDir,
    metadataPath,
    lockPath,
    staleAfterMs: 1000,
    now: () => new Date('2026-04-26T03:00:00.000Z')
  });

  const status = await service.getJobStatus();

  assert.equal(status.status, 'failed');
  assert.equal(status.error, 'upgrade job marked stale after process restart or timeout');
  await assert.rejects(() => fs.stat(lockPath), /ENOENT/);
});

test('UpdateService rejects concurrent start when a running lock exists', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-update-service-'));
  const logDir = path.join(tmpDir, 'updates');
  await fs.mkdir(logDir, { recursive: true });
  const installScript = path.join(tmpDir, 'install.sh');
  await fs.writeFile(installScript, '#!/usr/bin/env bash\n');
  await fs.chmod(installScript, 0o755);
  await fs.writeFile(path.join(logDir, 'latest.json'), JSON.stringify({
    id: 'update-running',
    status: 'running',
    targetVersion: '1.1.0',
    startedAt: '2026-04-26T00:00:00.000Z'
  }));
  await fs.writeFile(path.join(logDir, 'upgrade.lock'), '{}');
  const service = new UpdateService({
    currentVersion: '1.0.0',
    enabled: true,
    updateCheckUrl: 'https://updates.example.com/search-boss',
    workDir: tmpDir,
    installScript,
    logDir,
    staleAfterMs: 60 * 60 * 1000,
    now: () => new Date('2026-04-26T00:10:00.000Z')
  });
  service.latest = { version: '1.1.0', updateAvailable: true, image: 'registry.example.com/search-boss:1.1.0' };

  await assert.rejects(
    () => service.startOnlineUpgrade('1.1.0'),
    /已有升级任务正在执行/
  );
});
