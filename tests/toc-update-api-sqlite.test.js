const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');

function licenseService() {
  return {
    validate: () => ({ valid: true }),
    getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
    getLicenseProof: () => 'test-proof'
  };
}

test('TOC update routes expose local update status, check, and start actions', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const updateService = {
    async getStatus() {
      calls.push('status');
      return {
        currentVersion: '1.0.0',
        latest: { version: '1.1.0', updateAvailable: true },
        readiness: { ready: true },
        updateCheckUrlConfigured: true,
        selfUpgradeEnabled: true
      };
    },
    async checkForUpdate() {
      calls.push('check');
      return {
        version: '1.1.0',
        updateAvailable: true,
        releaseNotes: '修复本机体验',
        image: 'registry.example/search-boss:1.1.0'
      };
    },
    async startOnlineUpgrade(version) {
      calls.push(['start', version]);
      return { id: 'update-1', status: 'running', targetVersion: version };
    }
  };
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: true,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: licenseService(),
      updateService
    }
  });

  try {
    const status = await request(app).get('/api/toc/update/status').expect(200);
    assert.equal(status.body.currentVersion, '1.0.0');
    assert.equal(status.body.latest.version, '1.1.0');

    const check = await request(app).post('/api/toc/update/check').expect(200);
    assert.equal(check.body.updateAvailable, true);
    assert.equal(check.body.version, '1.1.0');

    const start = await request(app)
      .post('/api/toc/update/start')
      .send({ version: '1.1.0' })
      .expect(202);
    assert.equal(start.body.status, 'running');
    assert.equal(start.body.targetVersion, '1.1.0');
    assert.deepEqual(calls, ['status', 'check', ['start', '1.1.0']]);
  } finally {
    await pool.end();
  }
});

test('TOC update start requires an explicit target version', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: true,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: licenseService(),
      updateService: {
        async getStatus() { return {}; },
        async checkForUpdate() { return {}; },
        async startOnlineUpgrade() {
          throw new Error('start should not be called without a version');
        }
      }
    }
  });

  try {
    const res = await request(app)
      .post('/api/toc/update/start')
      .send({})
      .expect(400);

    assert.equal(res.body.error, 'target_version_required');
  } finally {
    await pool.end();
  }
});
