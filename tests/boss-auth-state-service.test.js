'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classify, BossAuthStateService } = require('../src/services/boss-auth-state-service');

test('classify returns null when no signal present', () => {
  assert.equal(classify({}), null);
  assert.equal(classify({ filterDetails: null }), null);
  assert.equal(classify({ filterDetails: { onLogin: false, onSafe: false, href: 'https://www.zhipin.com/web/chat/index' } }), null);
});

test('classify detects login_required from onLogin flag', () => {
  const r = classify({ filterDetails: { onLogin: true, href: 'https://www.zhipin.com/web/chat/index' } });
  assert.equal(r.state, 'login_required');
});

test('classify detects login_required from URL bticket pattern', () => {
  const r = classify({ filterDetails: { onLogin: false, href: 'https://www.zhipin.com/web/user/?ka=bticket' } });
  assert.equal(r.state, 'login_required');
});

test('classify detects verifying from onSafe flag', () => {
  const r = classify({ filterDetails: { onSafe: true, href: 'https://www.zhipin.com/web/chat/index' } });
  assert.equal(r.state, 'verifying');
});

test('classify detects verifying from URL safe path', () => {
  const r = classify({ filterDetails: { href: 'https://www.zhipin.com/safe/verify' } });
  assert.equal(r.state, 'verifying');
});

test('classify detects verifying from onSafeModal flag (URL stays on chat)', () => {
  const r = classify({ filterDetails: { onSafeModal: true, href: 'https://www.zhipin.com/web/chat/index' } });
  assert.equal(r.state, 'verifying');
});

test('classify prefers login_required over verifying when both signal types present', () => {
  // 登录页 + 风控页同时命中：登录恢复优先（因为没登录就谈不上验证）
  const r = classify({ filterDetails: { onLogin: true, onSafe: true, href: '' } });
  assert.equal(r.state, 'login_required');
});

test('markIfDetected returns null and does not write when no signal', async () => {
  const service = new BossAuthStateService({
    pool: { query: async () => { throw new Error('pool should not be touched'); } }
  });
  const r = await service.markIfDetected({ hrAccountId: 1, runId: 1, filterDetails: {} });
  assert.equal(r, null);
});

test('markIfDetected returns decision even when boss_account cannot be resolved', async () => {
  const service = new BossAuthStateService({
    pool: { query: async () => ({ rows: [] }) }
  });
  const r = await service.markIfDetected({
    hrAccountId: 999,
    runId: 1,
    filterDetails: { onLogin: true, href: '' }
  });
  assert.equal(r.state, 'login_required');
});

test('markIfDetected upserts boss_account_auth_state and emits paused', async () => {
  const queries = [];
  const service = new BossAuthStateService({
    pool: {
      query: async (sql, params) => {
        queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        if (/from boss_accounts/i.test(sql)) {
          return { rows: [{ id: 42 }] };
        }
        return { rows: [] };
      }
    }
  });
  let pausedEvent = null;
  service.on('paused', (e) => { pausedEvent = e; });

  const r = await service.markIfDetected({
    hrAccountId: 1,
    runId: 7,
    filterDetails: { onSafe: true, href: 'https://www.zhipin.com/web/chat/index' },
    screenshotPath: '/tmp/x.jpg'
  });

  assert.equal(r.state, 'verifying');
  assert.equal(pausedEvent && pausedEvent.bossAccountId, 42);
  assert.equal(pausedEvent.state, 'verifying');
  // 第二条语句必须是 upsert
  const upsert = queries.find((q) => q.sql.startsWith('insert into boss_account_auth_state'));
  assert.ok(upsert, 'expected upsert query');
  assert.equal(upsert.params[0], 42);
  assert.equal(upsert.params[1], 'verifying');
  // 回归网:upsert SQL 不得含 SQLite 不认的 now()(PG 移除遗漏,真实执行会 no such function: now)
  assert.ok(!/\bnow\(\)/.test(upsert.sql), 'upsert 不应使用 PG 的 now(),须用 current_timestamp');
});

test('clearByBossAccount emits recovered', async () => {
  let calls = 0;
  const service = new BossAuthStateService({
    pool: {
      query: async (sql) => {
        calls += 1;
        if (/delete from boss_account_auth_state/i.test(sql)) {
          return { rows: [{ boss_account_id: 42 }] };
        }
        if (/from boss_accounts/i.test(sql)) {
          return { rows: [{ hr_account_id: 7 }] };
        }
        return { rows: [] };
      }
    }
  });
  let recovered = null;
  service.on('recovered', (e) => { recovered = e; });
  const ok = await service.clearByBossAccount(42);
  assert.equal(ok, true);
  assert.equal(recovered.hrAccountId, 7);
  assert.equal(recovered.bossAccountId, 42);
  assert.ok(calls >= 2);
});

test('clearByBossAccount returns false and does not emit when row absent', async () => {
  const service = new BossAuthStateService({
    pool: { query: async () => ({ rows: [] }) }
  });
  let recovered = false;
  service.on('recovered', () => { recovered = true; });
  const ok = await service.clearByBossAccount(999);
  assert.equal(ok, false);
  assert.equal(recovered, false);
});
