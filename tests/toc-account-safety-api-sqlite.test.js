const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { AccountSafetyService } = require('../src/services/account-safety-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');

async function createAccountSafetyApp() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const accountSafety = new AccountSafetyService({ pool, nowProvider: () => new Date('2026-07-07T10:00:00.000Z') });
  const runtimeState = new RuntimeStateService({ pool });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      accountSafety,
      runtimeState,
      tocAutomation: {
        async startSourceOnce({ bossAccountId }) {
          await accountSafety.assertEligible({ bossAccountId });
          return { ok: true, runId: 99 };
        }
      }
    }
  });
  return { app, pool, accountSafety };
}

test('TOC account safety API opens a manual hard gate, blocks automation, and requires explicit recovery', async () => {
  const { app, pool } = await createAccountSafetyApp();
  try {
    const opened = await request(app)
      .post('/api/toc/account-safety/hard-gate')
      .send({
        signalClass: 'manual_hard_gate',
        message: '人工发现账号异常',
        recoveryHint: '确认后恢复',
        diagnostics: { phone: '13800000000', url: 'https://www.zhipin.com/web/boss' }
      })
      .expect(200);

    assert.equal(opened.body.accountSafety.status, 'hard_risk_gate');
    assert.equal(opened.body.accountSafety.automationEligible, false);
    assert.equal(opened.body.evidence.diagnostics.phone, '[redacted]');

    const status = await request(app).get('/api/toc/account-safety/status').expect(200);
    assert.equal(status.body.item.status, 'hard_risk_gate');

    const blocked = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 1 })
      .expect(409);
    assert.equal(blocked.body.error, 'account_automation_ineligible');
    assert.equal(blocked.body.accountSafety.status, 'hard_risk_gate');

    await request(app)
      .post('/api/toc/account-safety/recover')
      .send({ confirmation: 'wrong', acknowledged: true })
      .expect(400);

    const recovered = await request(app)
      .post('/api/toc/account-safety/recover')
      .send({ confirmation: '恢复自动化', acknowledged: true })
      .expect(200);
    assert.equal(recovered.body.accountSafety.status, 'normal');
    assert.equal(recovered.body.accountSafety.automationEligible, true);
  } finally {
    await pool.end();
  }
});

test('TOC status and account list expose Account Safety Status vocabulary', async () => {
  const { app, pool, accountSafety } = await createAccountSafetyApp();
  try {
    await accountSafety.openHardGate({ bossAccountId: 1, signalClass: 'boss_risk_verify_blocked', source: 'browser_health' });

    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.accountSafety.status, 'verification_required');
    assert.equal(status.body.accountSafety.affectedScope, 'boss_account');

    const accounts = await request(app).get('/api/toc/accounts?probe=0').expect(200);
    assert.equal(accounts.body.accounts[0].accountSafety.status, 'verification_required');
    assert.equal(accounts.body.accounts[0].authBlocked, false, 'verification_required is distinct from generic authBlock');
  } finally {
    await pool.end();
  }
});
