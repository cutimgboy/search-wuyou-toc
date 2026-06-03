const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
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

test('POST /api/toc/data/reveal opens the local SQLite data directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toc-data-dir-'));
  const dbPath = path.join(dir, 'search-boss-toc.sqlite');
  const pool = createSqlitePool(`sqlite:${dbPath}`);
  await ensureDatabaseSchema(pool);
  const opened = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: licenseService(),
      localFileOpener: {
        async openPath(targetPath) {
          opened.push(targetPath);
          return { ok: true };
        }
      }
    }
  });

  try {
    const res = await request(app)
      .post('/api/toc/data/reveal')
      .expect(200);

    assert.equal(res.body.ok, true);
    assert.equal(res.body.path, dir);
    assert.deepEqual(opened, [dir]);
    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.mode, 'toc-sqlite');
  } finally {
    await pool.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
