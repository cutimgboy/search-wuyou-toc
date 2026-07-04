const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');

test('POST /api/jobs/sync maps authBlock gate to blocked response', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: { selfUpgradeEnabled: false },
    services: {
      tocAutomation: {
        async startJobSync() {
          const error = new Error('boss_auth_blocked');
          error.code = 'boss_auth_blocked';
          error.reason = 'boss_risk_verify_blocked';
          error.blockedUntil = '2026-06-03T00:00:00+08:00';
          throw error;
        }
      },
      jobs: {
        async triggerSync() {
          return { ok: true, runId: 1 };
        }
      }
    }
  });

  try {
    const response = await request(app)
      .post('/api/jobs/sync')
      .send({})
      .expect(409);

    assert.equal(response.body.error, 'boss_auth_blocked');
    assert.equal(response.body.reason, 'boss_risk_verify_blocked');
    assert.equal(response.body.blockedUntil, '2026-06-03T00:00:00+08:00');
  } finally {
    await pool.end();
  }
});

test('POST /api/jobs/:bossEncryptJobId/shelf maps BOSS auth expiry to login-required response', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: { selfUpgradeEnabled: false },
    services: {
      jobs: {
        async updateJobShelfState() {
          throw new Error('boss_api_auth_expired');
        }
      }
    }
  });

  try {
    const response = await request(app)
      .post('/api/jobs/job-a/shelf')
      .send({ action: 'open' })
      .expect(409);

    assert.equal(response.body.error, 'boss_login_required');
    assert.match(response.body.message, /BOSS/);
  } finally {
    await pool.end();
  }
});
