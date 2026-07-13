const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { AccountSafetyService } = require('../src/services/account-safety-service');

async function createService() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  return { pool, service: new AccountSafetyService({ pool, nowProvider: () => new Date('2026-07-07T10:00:00.000Z') }) };
}

test('AccountSafetyService opens manual hard gate with sanitized evidence and blocks eligibility until explicit recovery', async () => {
  const { pool, service } = await createService();
  try {
    const evidence = await service.openHardGate({
      bossAccountId: 1,
      signalClass: 'manual_hard_gate',
      source: 'operator',
      hrMessage: '人工发现账号异常',
      recoveryHint: '人工检查后恢复',
      diagnostics: {
        url: 'https://www.zhipin.com/web/boss',
        phone: '13800000000',
        candidateName: '张三',
        nested: { messageText: '微信 wx_zhangsan' }
      }
    });

    assert.equal(evidence.signalClass, 'manual_hard_gate');
    assert.equal(evidence.diagnostics.url, 'https://www.zhipin.com/web/boss');
    assert.equal(evidence.diagnostics.phone, '[redacted]');
    assert.equal(evidence.diagnostics.candidateName, '[redacted]');
    assert.equal(evidence.diagnostics.nested.messageText, '[redacted]');

    const blocked = await service.getStatus({ bossAccountId: 1 });
    assert.equal(blocked.status, 'hard_risk_gate');
    assert.equal(blocked.automationEligible, false);
    await assert.rejects(() => service.assertEligible({ bossAccountId: 1 }), { code: 'account_automation_ineligible' });

    const recovered = await service.recoverHardGate({ bossAccountId: 1, source: 'hr_confirmed' });
    assert.equal(recovered.status, 'normal');
    assert.equal(recovered.automationEligible, true);
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService can allow manual read actions while auto-run is paused', async () => {
  const { pool, service } = await createService();
  try {
    await pool.query("update boss_accounts set pause_state = 'paused', auth_state = 'active', risk_level = 'normal', view_mode = 'normal' where id = 1");

    await assert.rejects(() => service.assertEligible({ bossAccountId: 1 }), { code: 'account_automation_ineligible' });
    const allowed = await service.assertEligible({ bossAccountId: 1, allowPaused: true });
    assert.equal(allowed.pauseBypassed, true);
    assert.equal(allowed.automationEligible, true);
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService blocks multi-account automation until BOSS userId is bound', async () => {
  const { pool, service } = await createService();
  try {
    await pool.query("insert into boss_accounts (id, display_name, status, auth_state, pause_state, risk_level) values (2, '王超', 'active', 'active', 'running', 'normal')");

    const blocked = await service.getStatus({ bossAccountId: 2 });
    assert.equal(blocked.status, 'identity_unbound');
    assert.equal(blocked.identityBindingMissing, true);
    assert.equal(blocked.automationEligible, false);
    await assert.rejects(() => service.assertEligible({ bossAccountId: 2, allowPaused: true }), { code: 'account_automation_ineligible' });

    await pool.query("update boss_accounts set bound_boss_user_id = '1640025' where id = 2");
    const eligible = await service.getStatus({ bossAccountId: 2 });
    assert.equal(eligible.status, 'normal');
    assert.equal(eligible.identityBound, true);
    assert.equal(eligible.automationEligible, true);
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService does not allow paused bypass when login is expired', async () => {
  const { pool, service } = await createService();
  try {
    await pool.query("update boss_accounts set pause_state = 'paused', auth_state = 'login_required', risk_level = 'normal', view_mode = 'normal' where id = 1");

    await assert.rejects(() => service.assertEligible({ bossAccountId: 1, allowPaused: true }), { code: 'account_automation_ineligible' });
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService treats unknown auth state as login-required instead of eligible', async () => {
  const { pool, service } = await createService();
  try {
    await pool.query("update boss_accounts set auth_state = 'unknown', risk_level = 'normal' where id = 1");
    const status = await service.getStatus({ bossAccountId: 1 });
    assert.equal(status.status, 'login_required');
    assert.equal(status.automationEligible, false);
    assert.equal(status.nextAction, 'login_boss');
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService keeps automation_uncertain as hard risk gate without rewriting auth state', async () => {
  const { pool, service } = await createService();
  try {
    await service.openHardGate({ bossAccountId: 1, signalClass: 'automation_uncertain', source: 'source_loop_suspicious' });
    const status = await service.getStatus({ bossAccountId: 1 });
    assert.equal(status.status, 'hard_risk_gate');
    assert.equal(status.authState, 'active');
    assert.equal(status.recentEvidence.signalClass, 'automation_uncertain');
    assert.equal(status.automationEligible, false);
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService deduplicates repeated hard gates until manual recovery', async () => {
  const { pool, service } = await createService();
  try {
    const first = await service.openHardGate({ bossAccountId: 1, signalClass: 'boss_risk_verify_blocked', source: 'inbox_watcher' });
    const duplicate = await service.openHardGate({ bossAccountId: 1, signalClass: 'verification_required', source: 'browser_health' });
    assert.equal(duplicate.id, first.id);

    let count = (await pool.query('select count(*) as n from account_risk_evidence')).rows[0].n;
    assert.equal(Number(count), 1);

    await service.recoverHardGate({ bossAccountId: 1, source: 'manual_recovery' });
    const second = await service.openHardGate({ bossAccountId: 1, signalClass: 'boss_risk_verify_blocked', source: 'inbox_watcher' });
    assert.notEqual(second.id, first.id);

    count = (await pool.query('select count(*) as n from account_risk_evidence')).rows[0].n;
    assert.equal(Number(count), 3);
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService keeps third-party tool warning as recoverable hard risk without changing auth state', async () => {
  const { pool, service } = await createService();
  try {
    await service.openHardGate({
      bossAccountId: 1,
      signalClass: 'boss_third_party_tool_warning',
      source: 'followup_loop'
    });

    const blocked = await service.getStatus({ bossAccountId: 1 });
    assert.equal(blocked.status, 'hard_risk_gate');
    assert.equal(blocked.authState, 'active');
    assert.equal(blocked.riskLevel, 'hard_gate');
    assert.match(blocked.message, /第三方.*工具/);

    const recovered = await service.recoverHardGate({ bossAccountId: 1, source: 'manual_recovery' });
    assert.equal(recovered.status, 'normal');
    assert.equal(recovered.authState, 'active');
    assert.equal(recovered.automationEligible, true);
  } finally {
    await pool.end();
  }
});

test('AccountSafetyService maps auth and verification hard gates to distinct status output', async () => {
  const { pool, service } = await createService();
  try {
    await service.openHardGate({ bossAccountId: 1, signalClass: 'boss_login_required', source: 'browser_health' });
    const loginBlocked = await service.getStatus({ bossAccountId: 1 });
    assert.equal(loginBlocked.status, 'login_required');
    assert.equal(loginBlocked.authState, 'login_required');

    await pool.query("update boss_accounts set auth_state = 'active', risk_level = 'normal' where id = 1");
    await service.openHardGate({ bossAccountId: 1, signalClass: 'boss_risk_verify_blocked', source: 'browser_health' });
    const verifyBlocked = await service.getStatus({ bossAccountId: 1 });
    assert.equal(verifyBlocked.status, 'verification_required');
    assert.equal(verifyBlocked.authState, 'verifying');
  } finally {
    await pool.end();
  }
});
