'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { RuntimeStateService, DEFAULT_STATE } = require('../src/services/runtime-state-service');

// ToC 单机:boss_accounts 只允许 id=1(schema check (id = 1)),运行态内联在主表。
// 这些用例此前用 fake-PG pool + 多租户 id 跑已删除的 boss_account_runtime_state 方言;
// 现统一跑真 SqlitePool 单租户 id=1,断言语义保持不变。
const ACCOUNT_ID = 1;

async function withService(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const service = new RuntimeStateService({ pool });
  try {
    await callback(service);
  } finally {
    await pool.end();
  }
}

test('getState 默认(seed 行)→ running / normal', async () => {
  await withService(async (service) => {
    const state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.pause_state, DEFAULT_STATE.pause_state);
    assert.equal(state.view_mode, DEFAULT_STATE.view_mode);
    assert.equal(state.pause_started_at, null);
  });
});

test('getState 拒绝非法 boss_account_id', async () => {
  await withService(async (service) => {
    await assert.rejects(() => service.getState({ bossAccountId: 0 }), /boss_account_id_required/);
    await assert.rejects(() => service.getState({}), /boss_account_id_required/);
  });
});

test('pause + resume round-trip:resume 返回 paused_duration_ms 与起点', async () => {
  await withService(async (service) => {
    await service.pause({ bossAccountId: ACCOUNT_ID, reason: 'lunch' });
    const paused = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(paused.pause_state, 'paused');
    assert.equal(paused.pause_reason, 'lunch');
    assert.ok(paused.pause_started_at);

    await new Promise((r) => setTimeout(r, 10));
    const result = await service.resume({ bossAccountId: ACCOUNT_ID });
    assert.equal(result.state.pause_state, 'running');
    assert.equal(result.state.pause_started_at, null);
    assert.ok(result.paused_duration_ms >= 0);
    assert.equal(result.paused_started_at, paused.pause_started_at);
    assert.equal(result.pending_inbox_hint, true);
  });
});

test('pause 已经 paused 时再次 pause:reason 可改,pause_started_at 不变', async () => {
  await withService(async (service) => {
    await service.pause({ bossAccountId: ACCOUNT_ID, reason: 'lunch' });
    const first = await service.getState({ bossAccountId: ACCOUNT_ID });
    await new Promise((r) => setTimeout(r, 5));
    await service.pause({ bossAccountId: ACCOUNT_ID, reason: 'meeting' });
    const second = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(second.pause_state, 'paused');
    assert.equal(second.pause_reason, 'meeting');
    assert.equal(second.pause_started_at, first.pause_started_at, 'pause_started_at 应保持不变(幂等)');
  });
});

test('setViewMode round-trip', async () => {
  await withService(async (service) => {
    await service.setViewMode({ bossAccountId: ACCOUNT_ID, mode: 'read_only' });
    let state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.view_mode, 'read_only');
    assert.equal(state.pause_state, 'running', 'view_mode 切换不应影响 pause_state');

    await service.setViewMode({ bossAccountId: ACCOUNT_ID, mode: 'normal' });
    state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.view_mode, 'normal');
  });
});

test('setViewMode 拒绝非法 mode', async () => {
  await withService(async (service) => {
    await assert.rejects(
      () => service.setViewMode({ bossAccountId: ACCOUNT_ID, mode: 'foo' }),
      /invalid_view_mode/
    );
  });
});

test('startPipUpserting → finishPipUpserting:进出 pip_upserting 后回到 running', async () => {
  await withService(async (service) => {
    await service.startPipUpserting({ bossAccountId: ACCOUNT_ID });
    let state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.pause_state, 'pip_upserting');
    assert.ok(state.pip_upserting_started_at);

    await new Promise((r) => setTimeout(r, 5));
    const finishResult = await service.finishPipUpserting({ bossAccountId: ACCOUNT_ID });
    assert.equal(finishResult.state.pause_state, 'running');
    assert.equal(finishResult.state.pip_upserting_started_at, null);
    assert.ok(finishResult.pip_upserting_duration_ms >= 0);

    state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.pause_state, 'running');
  });
});

test('startPipUpserting 幂等:第二次不刷新 pip_upserting_started_at', async () => {
  await withService(async (service) => {
    await service.startPipUpserting({ bossAccountId: ACCOUNT_ID });
    const first = await service.getState({ bossAccountId: ACCOUNT_ID });
    await new Promise((r) => setTimeout(r, 5));
    await service.startPipUpserting({ bossAccountId: ACCOUNT_ID });
    const second = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(second.pause_state, 'pip_upserting');
    assert.equal(second.pip_upserting_started_at, first.pip_upserting_started_at);
  });
});

test('状态正交:view_mode=read_only 与 pause_state=paused 可同时存在', async () => {
  await withService(async (service) => {
    // HR 先暂停,再开 read-only PIP 看
    await service.pause({ bossAccountId: ACCOUNT_ID, reason: 'check' });
    await service.setViewMode({ bossAccountId: ACCOUNT_ID, mode: 'read_only' });
    let state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.pause_state, 'paused');
    assert.equal(state.view_mode, 'read_only');

    // 反向也应可:先 resume + read-only,再 pause。
    await service.resume({ bossAccountId: ACCOUNT_ID });
    await service.setViewMode({ bossAccountId: ACCOUNT_ID, mode: 'read_only' });
    await service.pause({ bossAccountId: ACCOUNT_ID, reason: 'after-view' });
    state = await service.getState({ bossAccountId: ACCOUNT_ID });
    assert.equal(state.pause_state, 'paused');
    assert.equal(state.view_mode, 'read_only');
  });
});

test('resume 没有 pause_started_at 时 paused_duration_ms 为 0,pending_inbox_hint=false', async () => {
  await withService(async (service) => {
    // 未暂停(seed 默认 running)就 resume:应该是 0
    const result = await service.resume({ bossAccountId: ACCOUNT_ID });
    assert.equal(result.paused_duration_ms, 0);
    assert.equal(result.paused_started_at, null);
    assert.equal(result.pending_inbox_hint, false);
  });
});

test('resume 把 pause_started_at 清空,下次 resume 不再返回 duration', async () => {
  await withService(async (service) => {
    await service.pause({ bossAccountId: ACCOUNT_ID });
    const first = await service.resume({ bossAccountId: ACCOUNT_ID });
    assert.ok(first.paused_started_at);
    const second = await service.resume({ bossAccountId: ACCOUNT_ID });
    assert.equal(second.paused_started_at, null);
    assert.equal(second.paused_duration_ms, 0);
  });
});
