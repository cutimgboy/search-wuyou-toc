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

async function createTocApp() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: { licenseService: licenseService() }
  });
  return { app, pool };
}

test('TOC PIN API reports unset, sets first PIN, verifies it, then changes with old PIN', async () => {
  const { app, pool } = await createTocApp();
  try {
    const initial = await request(app).get('/api/toc/pin/status').expect(200);
    assert.deepEqual(initial.body, { ok: true, enabled: false });

    await request(app)
      .post('/api/toc/pin/set')
      .send({ pin: '135790' })
      .expect(200)
      .expect((res) => assert.deepEqual(res.body, { ok: true, enabled: true }));

    await request(app)
      .post('/api/toc/pin/verify')
      .send({ pin: '000000' })
      .expect(401)
      .expect((res) => assert.equal(res.body.error, 'invalid_pin'));

    await request(app)
      .post('/api/toc/pin/verify')
      .send({ pin: '135790' })
      .expect(200)
      .expect((res) => assert.deepEqual(res.body, { ok: true, unlocked: true }));

    await request(app)
      .post('/api/toc/pin/set')
      .send({ oldPin: '135790', pin: '246801' })
      .expect(200)
      .expect((res) => assert.deepEqual(res.body, { ok: true, enabled: true }));

    await request(app).post('/api/toc/pin/verify').send({ pin: '135790' }).expect(401);
    await request(app).post('/api/toc/pin/verify').send({ pin: '246801' }).expect(200);

    const rows = await pool.query("select key, value from app_settings where key like 'local_pin_%' order by key");
    const stored = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));
    assert.ok(stored.local_pin_hash, 'hash is stored');
    assert.ok(stored.local_pin_salt, 'salt is stored');
    assert.notEqual(stored.local_pin_hash, '246801');

    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.settings.local_pin_hash, undefined);
    assert.equal(status.body.settings.local_pin_salt, undefined);
  } finally {
    await pool.end();
  }
});

test('TOC PIN API validates pin shape and requires old PIN when changing an existing PIN', async () => {
  const { app, pool } = await createTocApp();
  try {
    await request(app).post('/api/toc/pin/set').send({ pin: 'abc123' }).expect(400);
    await request(app).post('/api/toc/pin/set').send({ pin: '12345' }).expect(400);
    await request(app).post('/api/toc/pin/set').send({ pin: '123456' }).expect(200);

    await request(app)
      .post('/api/toc/pin/set')
      .send({ pin: '654321' })
      .expect(400)
      .expect((res) => assert.equal(res.body.error, 'old_pin_required'));

    await request(app)
      .post('/api/toc/pin/set')
      .send({ oldPin: '111111', pin: '654321' })
      .expect(401)
      .expect((res) => assert.equal(res.body.error, 'invalid_old_pin'));
  } finally {
    await pool.end();
  }
});
