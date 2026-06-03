const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { RuntimeStateService } = require('../src/services/runtime-state-service');

async function withRuntimeState(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const service = new RuntimeStateService({ pool });

  try {
    await callback({ pool, service });
  } finally {
    await pool.end();
  }
}

test('RuntimeStateService SQLite reads default single BOSS account state', async () => {
  await withRuntimeState(async ({ service }) => {
    const state = await service.getState({ bossAccountId: 1 });
    assert.equal(state.boss_account_id, 1);
    assert.equal(state.pause_state, 'running');
    assert.equal(state.view_mode, 'normal');
  });
});

test('RuntimeStateService SQLite pause/resume is idempotent', async () => {
  await withRuntimeState(async ({ service }) => {
    const paused = await service.pause({ bossAccountId: 1, reason: 'user_pause' });
    assert.equal(paused.pause_state, 'paused');
    assert.equal(paused.pause_reason, 'user_pause');
    assert.ok(paused.pause_started_at);

    const second = await service.pause({ bossAccountId: 1, reason: 'meeting' });
    assert.equal(second.pause_state, 'paused');
    assert.equal(second.pause_reason, 'meeting');
    assert.equal(second.pause_started_at, paused.pause_started_at);

    const resumed = await service.resume({ bossAccountId: 1 });
    assert.equal(resumed.state.pause_state, 'running');
    assert.equal(resumed.state.pause_started_at, null);
    assert.equal(resumed.paused_started_at, paused.pause_started_at);
  });
});

test('RuntimeStateService SQLite keeps pause_state and view_mode orthogonal', async () => {
  await withRuntimeState(async ({ service }) => {
    await service.setViewMode({ bossAccountId: 1, mode: 'read_only' });
    await service.pause({ bossAccountId: 1, reason: 'inspect' });
    let state = await service.getState({ bossAccountId: 1 });
    assert.equal(state.pause_state, 'paused');
    assert.equal(state.view_mode, 'read_only');

    await service.resume({ bossAccountId: 1 });
    state = await service.getState({ bossAccountId: 1 });
    assert.equal(state.pause_state, 'running');
    assert.equal(state.view_mode, 'read_only');
  });
});

test('Express runtime-state routes use single boss account in SQLite toC mode', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const runtimeState = new RuntimeStateService({ pool });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      runtimeState,
      licenseService: {
        validate: () => ({ valid: true }),
        getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
        getLicenseProof: () => 'test-proof'
      }
    }
  });

  try {
    const before = await request(app).get('/api/runtime-state/me').expect(200);
    assert.equal(before.body.bossAccountId, 1);
    assert.equal(before.body.item.pause_state, 'running');

    await request(app)
      .post('/api/runtime-state/pause')
      .send({ reason: 'home-toggle' })
      .expect(200);

    const after = await request(app).get('/api/runtime-state/me').expect(200);
    assert.equal(after.body.item.pause_state, 'paused');
    assert.equal(after.body.item.pause_reason, 'home-toggle');
  } finally {
    await pool.end();
  }
});
