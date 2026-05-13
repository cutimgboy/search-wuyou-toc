'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { RuntimeStateService, DEFAULT_STATE } = require('../src/services/runtime-state-service');

// In-memory pool 模拟 boss_account_runtime_state 这一张表的 upsert 语义。
// 用 Map 承载 row by boss_account_id；只解析 service 实际生成的 SQL。
function makeFakePool() {
  const rows = new Map();
  const calls = [];
  function getRow(id) {
    if (!rows.has(id)) return null;
    return { ...rows.get(id) };
  }
  function setRow(id, partial) {
    const next = { boss_account_id: id, ...rows.get(id), ...partial };
    rows.set(id, next);
    return { ...next };
  }
  return {
    rows,
    calls,
    async query(sql, params = []) {
      const trimmed = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: trimmed, params });

      if (/^select boss_account_id, pause_state, view_mode/i.test(trimmed)) {
        const id = Number(params[0]);
        const row = getRow(id);
        return { rows: row ? [row] : [] };
      }

      // pause()
      if (/insert into boss_account_runtime_state/i.test(trimmed) && /'paused'/i.test(trimmed) && /pause_started_at, pause_reason/i.test(trimmed)) {
        const id = Number(params[0]);
        const reason = params[1];
        const existing = getRow(id);
        const wasPaused = existing && existing.pause_state === 'paused';
        const next = setRow(id, {
          pause_state: 'paused',
          pause_started_at: wasPaused && existing.pause_started_at ? existing.pause_started_at : new Date().toISOString(),
          pause_reason: reason,
          view_mode: existing?.view_mode || 'normal',
          pip_upserting_started_at: existing?.pip_upserting_started_at || null,
          updated_at: new Date().toISOString()
        });
        return { rows: [next] };
      }

      // resume() + finishPipUpserting() — 都是 pause_state='running' 路径
      if (/insert into boss_account_runtime_state/i.test(trimmed) && /'running'/i.test(trimmed)) {
        const id = Number(params[0]);
        const existing = getRow(id);
        const next = setRow(id, {
          pause_state: 'running',
          pause_started_at: null,
          pause_reason: null,
          // 区分 resume 与 finishPipUpserting 的 SQL：finishPipUpserting 也清 pip_upserting_started_at
          pip_upserting_started_at: /pip_upserting_started_at = null/i.test(trimmed)
            ? null
            : (existing?.pip_upserting_started_at || null),
          view_mode: existing?.view_mode || 'normal',
          updated_at: new Date().toISOString()
        });
        return { rows: [next] };
      }

      // setViewMode()
      if (/insert into boss_account_runtime_state/i.test(trimmed) && /view_mode = excluded\.view_mode/i.test(trimmed)) {
        const id = Number(params[0]);
        const mode = params[1];
        const existing = getRow(id);
        const next = setRow(id, {
          pause_state: existing?.pause_state || 'running',
          pause_started_at: existing?.pause_started_at || null,
          pause_reason: existing?.pause_reason || null,
          pip_upserting_started_at: existing?.pip_upserting_started_at || null,
          view_mode: mode,
          updated_at: new Date().toISOString()
        });
        return { rows: [next] };
      }

      // startPipUpserting()
      if (/insert into boss_account_runtime_state/i.test(trimmed) && /'pip_upserting'/i.test(trimmed)) {
        const id = Number(params[0]);
        const existing = getRow(id);
        const wasUpserting = existing && existing.pause_state === 'pip_upserting';
        const next = setRow(id, {
          pause_state: 'pip_upserting',
          pip_upserting_started_at: wasUpserting && existing.pip_upserting_started_at
            ? existing.pip_upserting_started_at
            : new Date().toISOString(),
          pause_reason: 'pip_upsert',
          pause_started_at: existing?.pause_started_at || null,
          view_mode: existing?.view_mode || 'normal',
          updated_at: new Date().toISOString()
        });
        return { rows: [next] };
      }

      throw new Error(`Unexpected SQL in fake pool: ${trimmed}`);
    }
  };
}

test('getState 默认（无 row）→ running / normal', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  const state = await service.getState({ bossAccountId: 42 });
  assert.equal(state.pause_state, DEFAULT_STATE.pause_state);
  assert.equal(state.view_mode, DEFAULT_STATE.view_mode);
  assert.equal(state.pause_started_at, null);
});

test('getState 拒绝非法 boss_account_id', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  await assert.rejects(() => service.getState({ bossAccountId: 0 }), /boss_account_id_required/);
  await assert.rejects(() => service.getState({}), /boss_account_id_required/);
});

test('pause + resume round-trip：resume 返回 paused_duration_ms 与起点', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });

  await service.pause({ bossAccountId: 42, reason: 'lunch' });
  const paused = await service.getState({ bossAccountId: 42 });
  assert.equal(paused.pause_state, 'paused');
  assert.equal(paused.pause_reason, 'lunch');
  assert.ok(paused.pause_started_at);

  // 等一点点时间确保 paused_duration_ms > 0
  await new Promise((r) => setTimeout(r, 10));
  const result = await service.resume({ bossAccountId: 42 });
  assert.equal(result.state.pause_state, 'running');
  assert.equal(result.state.pause_started_at, null);
  assert.ok(result.paused_duration_ms >= 0);
  assert.equal(result.paused_started_at, paused.pause_started_at);
  assert.equal(result.pending_inbox_hint, true);
});

test('pause 已经 paused 时再次 pause：reason 可改，pause_started_at 不变', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  await service.pause({ bossAccountId: 42, reason: 'lunch' });
  const first = await service.getState({ bossAccountId: 42 });
  await new Promise((r) => setTimeout(r, 5));
  await service.pause({ bossAccountId: 42, reason: 'meeting' });
  const second = await service.getState({ bossAccountId: 42 });
  assert.equal(second.pause_state, 'paused');
  assert.equal(second.pause_reason, 'meeting');
  assert.equal(second.pause_started_at, first.pause_started_at, 'pause_started_at 应保持不变（幂等）');
});

test('setViewMode round-trip', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  await service.setViewMode({ bossAccountId: 42, mode: 'read_only' });
  let state = await service.getState({ bossAccountId: 42 });
  assert.equal(state.view_mode, 'read_only');
  assert.equal(state.pause_state, 'running', 'view_mode 切换不应影响 pause_state');

  await service.setViewMode({ bossAccountId: 42, mode: 'normal' });
  state = await service.getState({ bossAccountId: 42 });
  assert.equal(state.view_mode, 'normal');
});

test('setViewMode 拒绝非法 mode', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  await assert.rejects(
    () => service.setViewMode({ bossAccountId: 42, mode: 'foo' }),
    /invalid_view_mode/
  );
});

test('startPipUpserting → finishPipUpserting：进出 pip_upserting 后回到 running', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });

  await service.startPipUpserting({ bossAccountId: 42 });
  let state = await service.getState({ bossAccountId: 42 });
  assert.equal(state.pause_state, 'pip_upserting');
  assert.ok(state.pip_upserting_started_at);

  await new Promise((r) => setTimeout(r, 5));
  const finishResult = await service.finishPipUpserting({ bossAccountId: 42 });
  assert.equal(finishResult.state.pause_state, 'running');
  assert.equal(finishResult.state.pip_upserting_started_at, null);
  assert.ok(finishResult.pip_upserting_duration_ms >= 0);

  state = await service.getState({ bossAccountId: 42 });
  assert.equal(state.pause_state, 'running');
});

test('startPipUpserting 幂等：第二次不刷新 pip_upserting_started_at', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  await service.startPipUpserting({ bossAccountId: 42 });
  const first = await service.getState({ bossAccountId: 42 });
  await new Promise((r) => setTimeout(r, 5));
  await service.startPipUpserting({ bossAccountId: 42 });
  const second = await service.getState({ bossAccountId: 42 });
  assert.equal(second.pause_state, 'pip_upserting');
  assert.equal(second.pip_upserting_started_at, first.pip_upserting_started_at);
});

test('状态正交：view_mode=read_only 与 pause_state=paused 可同时存在', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  // HR 先暂停，再开 read-only PIP 看
  await service.pause({ bossAccountId: 42, reason: 'check' });
  await service.setViewMode({ bossAccountId: 42, mode: 'read_only' });
  const state = await service.getState({ bossAccountId: 42 });
  assert.equal(state.pause_state, 'paused');
  assert.equal(state.view_mode, 'read_only');

  // 反向也应可：先 read-only，再 pause。
  await service.resume({ bossAccountId: 43 });
  await service.setViewMode({ bossAccountId: 43, mode: 'read_only' });
  await service.pause({ bossAccountId: 43, reason: 'after-view' });
  const s2 = await service.getState({ bossAccountId: 43 });
  assert.equal(s2.pause_state, 'paused');
  assert.equal(s2.view_mode, 'read_only');
});

test('resume 没有 pause_started_at 时 paused_duration_ms 为 0，pending_inbox_hint=false', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  // 没暂停就 resume：应该是 0
  const result = await service.resume({ bossAccountId: 42 });
  assert.equal(result.paused_duration_ms, 0);
  assert.equal(result.paused_started_at, null);
  assert.equal(result.pending_inbox_hint, false);
});

test('resume 把 pause_started_at 清空，下次 resume 不再返回 duration', async () => {
  const pool = makeFakePool();
  const service = new RuntimeStateService({ pool });
  await service.pause({ bossAccountId: 42 });
  const first = await service.resume({ bossAccountId: 42 });
  assert.ok(first.paused_started_at);
  const second = await service.resume({ bossAccountId: 42 });
  assert.equal(second.paused_started_at, null);
  assert.equal(second.paused_duration_ms, 0);
});
