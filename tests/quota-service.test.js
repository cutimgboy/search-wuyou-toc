// QuotaService — Recruitment Plan v3 §6.5 配额同步状态机单测
//
// 设计：
//  - QuotaService 包装 dashboardService.syncRecruitData，加 retry-then-skip。
//  - 失败计数、手动兜底状态都写在 boss_recruit_snapshots.quotas JSONB 字段。
//  - 测试用 fast backoffMs（[10,20,30] ms）让 setTimeout 不拖时间。

const test = require('node:test');
const assert = require('node:assert/strict');

const { QuotaService } = require('../src/services/quota-service');

// 简化的 in-memory pool：只支持 quota-service 用到的 SQL pattern。
//  - select quotas / scraped_at from boss_recruit_snapshots（按 hr_account_id + current_date）
//  - update boss_recruit_snapshots set quotas = ... where ...（同上 key）
function makeFakePool({ initialQuotas = null, scrapedAt = null } = {}) {
  // 用 hr_account_id -> { quotas, scraped_at } 模拟 boss_recruit_snapshots
  // 仅 current_date 行（quota service 永远只读今天）
  const today = { quotas: initialQuotas, scraped_at: scrapedAt };
  const calls = [];
  return {
    state: today,
    calls,
    async query(sql, params = []) {
      const trimmed = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: trimmed, params });
      if (/^select quotas, scraped_at from boss_recruit_snapshots/i.test(trimmed)) {
        if (today.quotas == null) return { rows: [] };
        return { rows: [{ quotas: today.quotas, scraped_at: today.scraped_at }] };
      }
      if (/^update boss_recruit_snapshots set quotas/i.test(trimmed)) {
        // params: [quotas, hrAccountId]
        today.quotas = params[0];
        return { rows: [], rowCount: 1 };
      }
      // upsert（QuotaService 在没有今天 row 时初始化一行）
      if (/^insert into boss_recruit_snapshots/i.test(trimmed)) {
        // params: [quotas, hrAccountId]
        today.quotas = params[0];
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in test: ${trimmed}`);
    }
  };
}

// 一个 dashboardService stub，按预设序列轮流抛/返回成功
function makeDashboardStub(plan) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async syncRecruitData(payload) {
      calls.push(payload);
      const step = plan[i] ?? plan[plan.length - 1];
      i += 1;
      if (step instanceof Error) throw step;
      if (typeof step === 'function') return step(payload);
      return step;
    }
  };
}

const fastBackoff = [10, 20, 30];

// ── syncWithRetry 路径 ────────────────────────────────────────────────────

test('syncWithRetry: 第一次成功 → ok=true, attempts=1, 清空 chat_manual_*', async () => {
  const pool = makeFakePool({
    initialQuotas: {
      view: { used: 1, total: 100 },
      chat: { used: 5, total: 50 },
      chat_sync_failures: 2,
      chat_manual_total: 30,
      chat_manual_used: 4,
      chat_manual_started_at: '2026-05-09T08:00:00.000Z'
    }
  });
  const dashboard = makeDashboardStub([
    { ok: true, snapshotId: 1, snapshotDate: '2026-05-09' }
  ]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  assert.equal(dashboard.calls.length, 1);
  assert.equal(dashboard.calls[0].hrAccountId, 42);
  // 清空 chat_manual_*、failures 重置 0
  const after = pool.state.quotas;
  assert.equal(after.chat_sync_failures, 0);
  assert.equal(after.chat_manual_total, null);
  assert.equal(after.chat_manual_used, 0);
  assert.equal(after.chat_manual_started_at, null);
});

test('syncWithRetry: 第一次失败、第二次成功 → ok=true, attempts=2, failures 重置 0', async () => {
  const pool = makeFakePool({
    initialQuotas: { chat: { used: 0, total: 50 }, chat_sync_failures: 0 }
  });
  const dashboard = makeDashboardStub([
    new Error('boss_recruit_data_missing'),
    { ok: true, snapshotId: 2, snapshotDate: '2026-05-09' }
  ]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const t0 = Date.now();
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  const elapsed = Date.now() - t0;
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(dashboard.calls.length, 2);
  assert.ok(elapsed >= 10, '至少等过一次 backoff(10ms)');
  // failures 必须被重置 0（即使中途失败过）
  assert.equal(pool.state.quotas.chat_sync_failures, 0);
});

test('syncWithRetry: 三次都失败 → ok=false, attempts=3, error 含 reason, failures=1', async () => {
  // I2: 一次完整 syncWithRetry call = 一次 sync 失败（即使内部 retry 了 3 次）。
  const pool = makeFakePool({
    initialQuotas: { chat: { used: 0, total: 50 }, chat_sync_failures: 0 }
  });
  const dashboard = makeDashboardStub([
    new Error('net_timeout'),
    new Error('net_timeout'),
    new Error('boss_session_expired')
  ]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.ok(result.error, 'error 应该被返回');
  assert.match(result.error, /boss_session_expired/);
  assert.equal(pool.state.quotas.chat_sync_failures, 1);
});

test('syncWithRetry: 失败累加 — 之前 chat_sync_failures=2 再失败一次 → failures=3', async () => {
  // I2: 每次 syncWithRetry 失败累加 1。从 2 → 3 正好达到 MANUAL_FALLBACK_THRESHOLD。
  const pool = makeFakePool({
    initialQuotas: { chat: { used: 0, total: 50 }, chat_sync_failures: 2 }
  });
  const dashboard = makeDashboardStub([
    new Error('e1'), new Error('e2'), new Error('e3')
  ]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(result.ok, false);
  assert.equal(pool.state.quotas.chat_sync_failures, 3);
});

test('syncWithRetry: 连续 3 次完整失败 → failures=3 (PRD §6.5.5 manual fallback gate)', async () => {
  // I2 + 配合 manual fallback：每次 syncWithRetry 视为一次 sync，3 次完整失败累加到 3。
  const pool = makeFakePool({
    initialQuotas: { chat: { used: 0, total: 50 }, chat_sync_failures: 0 }
  });
  const failingDashboard = {
    async syncRecruitData() { throw new Error('boss_session_expired'); }
  };
  const quotaService = new QuotaService({ pool, dashboardService: failingDashboard, backoffMs: fastBackoff });
  const r1 = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(r1.ok, false);
  assert.equal(pool.state.quotas.chat_sync_failures, 1);
  const r2 = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(r2.ok, false);
  assert.equal(pool.state.quotas.chat_sync_failures, 2);
  const r3 = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(r3.ok, false);
  assert.equal(pool.state.quotas.chat_sync_failures, 3);
  // failures=3 + manual_total 还没设置 → 还不算 manual active（gate by setManualTotal）
  assert.equal(await quotaService.isManualFallbackActive({ hrAccountId: 42 }), false);
  // 一旦 HR 设置 manual_total → 进入 manual fallback
  await quotaService.setManualTotal({ hrAccountId: 42, total: 30 });
  assert.equal(await quotaService.isManualFallbackActive({ hrAccountId: 42 }), true);
});

test('syncWithRetry: dashboard 返回 kept=true（复用旧 snapshot）应当视为失败、走 retry，三次都 kept → failures+=1，不清 manual 字段', async () => {
  // C1: dashboardService._fetchAndSync 在 BOSS scrape 失败但今天已存在 snapshot
  // 时返回 { ok: true, kept: true } 复用旧数据。这种"假成功"必须被 quotaService
  // 视为失败，否则 PRD §6.5.5 "连续 3 次 auto sync 失败 → 激活手动兜底" 永远进不去。
  const pool = makeFakePool({
    initialQuotas: {
      chat: { used: 0, total: 50 },
      chat_sync_failures: 2,
      // 假装已有手动配置 —— 不应被假成功清空
      chat_manual_total: 30,
      chat_manual_used: 5,
      chat_manual_started_at: '2026-05-09T08:00:00.000Z'
    }
  });
  const dashboard = makeDashboardStub([
    { ok: true, kept: true, snapshotId: 1, snapshotDate: '2026-05-09' },
    { ok: true, kept: true, snapshotId: 1, snapshotDate: '2026-05-09' },
    { ok: true, kept: true, snapshotId: 1, snapshotDate: '2026-05-09' }
  ]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  // 三次都 kept → 必须返回 ok=false（如果走成功分支会 ok=true 把 manual 清空）
  assert.equal(result.ok, false, 'kept=true 不算成功');
  assert.equal(result.attempts, 3, '三次都 kept 应当全部 retry 完');
  assert.equal(dashboard.calls.length, 3);
  assert.match(result.error || '', /boss_recruit_scrape_kept_stale/);
  // failures 累加 1（不是 3）—— I2 的契约
  assert.equal(pool.state.quotas.chat_sync_failures, 3);
  // manual fields 必须不动：因为没成功过
  assert.equal(pool.state.quotas.chat_manual_total, 30);
  assert.equal(pool.state.quotas.chat_manual_used, 5);
  assert.equal(pool.state.quotas.chat_manual_started_at, '2026-05-09T08:00:00.000Z');
});

test('syncWithRetry: dashboard 第一次 kept=true 第二次真成功 → ok=true，attempts=2，清 manual', async () => {
  // C1 配合：kept 走 retry，下一次拿到真 snapshot 算成功。
  const pool = makeFakePool({
    initialQuotas: {
      chat: { used: 0, total: 50 },
      chat_sync_failures: 2,
      chat_manual_total: 30,
      chat_manual_used: 0,
      chat_manual_started_at: '2026-05-09T08:00:00.000Z'
    }
  });
  const dashboard = makeDashboardStub([
    { ok: true, kept: true },
    { ok: true, snapshotId: 5, snapshotDate: '2026-05-09' }
  ]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(pool.state.quotas.chat_sync_failures, 0);
  assert.equal(pool.state.quotas.chat_manual_total, null);
});

test('M4: 初始无任何 row + dashboard 全失败 3 次 → fallback insert，failures=3', async () => {
  // 验证 #patchQuotas 在 row 不存在时走 insert 路径，且累加 failures=3 到达 manual gate。
  const pool = makeFakePool({ initialQuotas: null });
  const failingDashboard = {
    async syncRecruitData() { throw new Error('boss_session_expired'); }
  };
  const quotaService = new QuotaService({ pool, dashboardService: failingDashboard, backoffMs: fastBackoff });
  await quotaService.syncWithRetry({ hrAccountId: 42 });
  await quotaService.syncWithRetry({ hrAccountId: 42 });
  await quotaService.syncWithRetry({ hrAccountId: 42 });
  // 至少有一次 insert
  const insertCalls = pool.calls.filter((c) => /^insert into boss_recruit_snapshots/i.test(c.sql));
  assert.ok(insertCalls.length >= 1, '初始无 row 时应走 insert 分支');
  // M2: insert 用 epoch sentinel 时间戳，避免 dashboard summary 把这条占位行
  // 误当作"今日已 scrape"。
  // pool params: [merged, hrAccountId || null, {}, scrapedAt]
  const firstInsert = insertCalls[0];
  assert.equal(firstInsert.params[3], new Date(0).toISOString(),
    'insert 必须把 scraped_at 设成 epoch sentinel');
  // failures 累加到 3
  assert.equal(pool.state.quotas.chat_sync_failures, 3);
});

test('syncWithRetry: maxAttempts 可覆盖（=1 直接失败一次就返回）', async () => {
  const pool = makeFakePool({ initialQuotas: { chat: { used: 0 }, chat_sync_failures: 0 } });
  const dashboard = makeDashboardStub([new Error('boom')]);
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42, maxAttempts: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 1);
  assert.equal(dashboard.calls.length, 1);
});

// ── 手动兜底 ────────────────────────────────────────────────────────────

test('setManualTotal: 写入 chat_manual_total / chat_manual_used=0 / chat_manual_started_at', async () => {
  const pool = makeFakePool({ initialQuotas: { chat: { used: 0, total: 50 } } });
  const quotaService = new QuotaService({ pool, dashboardService: { async syncRecruitData() {} } });
  const result = await quotaService.setManualTotal({ hrAccountId: 42, total: 30 });
  assert.equal(result.ok, true);
  assert.equal(pool.state.quotas.chat_manual_total, 30);
  assert.equal(pool.state.quotas.chat_manual_used, 0);
  assert.ok(pool.state.quotas.chat_manual_started_at, 'chat_manual_started_at 应被写入');
});

test('setManualTotal: 拒绝非整数 / 负数', async () => {
  const pool = makeFakePool({ initialQuotas: { chat: { used: 0, total: 50 } } });
  const quotaService = new QuotaService({ pool, dashboardService: { async syncRecruitData() {} } });
  await assert.rejects(
    () => quotaService.setManualTotal({ hrAccountId: 42, total: -3 }),
    /invalid_total/
  );
  await assert.rejects(
    () => quotaService.setManualTotal({ hrAccountId: 42, total: 'abc' }),
    /invalid_total/
  );
});

test('consumeManualQuota: 在手动模式下 -1, 剩余值正确', async () => {
  const pool = makeFakePool({
    initialQuotas: {
      chat: { used: 0, total: 50 },
      chat_sync_failures: 3,
      chat_manual_total: 5,
      chat_manual_used: 0,
      chat_manual_started_at: '2026-05-09T08:00:00.000Z'
    }
  });
  const quotaService = new QuotaService({ pool, dashboardService: { async syncRecruitData() {} } });
  const r1 = await quotaService.consumeManualQuota({ hrAccountId: 42 });
  assert.equal(r1.remaining, 4);
  const r2 = await quotaService.consumeManualQuota({ hrAccountId: 42, count: 2 });
  assert.equal(r2.remaining, 2);
  // 持久化
  assert.equal(pool.state.quotas.chat_manual_used, 3);
});

test('consumeManualQuota: 剩余=0 时抛 quota_exhausted', async () => {
  const pool = makeFakePool({
    initialQuotas: {
      chat: { used: 0, total: 50 },
      chat_sync_failures: 3,
      chat_manual_total: 1,
      chat_manual_used: 1,
      chat_manual_started_at: '2026-05-09T08:00:00.000Z'
    }
  });
  const quotaService = new QuotaService({ pool, dashboardService: { async syncRecruitData() {} } });
  await assert.rejects(
    () => quotaService.consumeManualQuota({ hrAccountId: 42 }),
    /quota_exhausted/
  );
});

test('consumeManualQuota: 不在手动模式时抛 not_in_manual_mode', async () => {
  const pool = makeFakePool({
    initialQuotas: {
      chat: { used: 0, total: 50 },
      chat_sync_failures: 0,
      chat_manual_total: null
    }
  });
  const quotaService = new QuotaService({ pool, dashboardService: { async syncRecruitData() {} } });
  await assert.rejects(
    () => quotaService.consumeManualQuota({ hrAccountId: 42 }),
    /not_in_manual_mode/
  );
});

test('isManualFallbackActive: failures>=3 且 chat_manual_total!=null → true', async () => {
  // 失败>=3 且手动 total 已设置：active
  const pool1 = makeFakePool({
    initialQuotas: { chat_sync_failures: 3, chat_manual_total: 10 }
  });
  const qs1 = new QuotaService({ pool: pool1, dashboardService: {} });
  assert.equal(await qs1.isManualFallbackActive({ hrAccountId: 42 }), true);

  // 失败 2 次：not active（即使 manual_total 已设置）
  const pool2 = makeFakePool({
    initialQuotas: { chat_sync_failures: 2, chat_manual_total: 10 }
  });
  const qs2 = new QuotaService({ pool: pool2, dashboardService: {} });
  assert.equal(await qs2.isManualFallbackActive({ hrAccountId: 42 }), false);

  // 失败 5 次但 manual_total 未设置：not active
  const pool3 = makeFakePool({
    initialQuotas: { chat_sync_failures: 5, chat_manual_total: null }
  });
  const qs3 = new QuotaService({ pool: pool3, dashboardService: {} });
  assert.equal(await qs3.isManualFallbackActive({ hrAccountId: 42 }), false);

  // 完全没有 quotas 行：not active
  const pool4 = makeFakePool({ initialQuotas: null });
  const qs4 = new QuotaService({ pool: pool4, dashboardService: {} });
  assert.equal(await qs4.isManualFallbackActive({ hrAccountId: 42 }), false);
});

test('getQuotaState: 返回当前 snapshot（含 manual fallback 字段），无 row 时返回空 manual 字段', async () => {
  const pool = makeFakePool({
    initialQuotas: {
      view: { used: 10, total: 100 },
      chat: { used: 5, total: 50 },
      chat_sync_failures: 1,
      chat_manual_total: null,
      chat_manual_used: 0,
      chat_manual_started_at: null
    },
    scrapedAt: '2026-05-09T08:00:00.000Z'
  });
  const quotaService = new QuotaService({ pool, dashboardService: {} });
  const state = await quotaService.getQuotaState({ hrAccountId: 42 });
  assert.equal(state.view.used, 10);
  assert.equal(state.chat.used, 5);
  assert.equal(state.chat_sync_failures, 1);
  assert.equal(state.chat_manual_total, null);
  assert.equal(state.scraped_at, '2026-05-09T08:00:00.000Z');
  assert.equal(state.manual_fallback_active, false);
});

test('getQuotaState: 无任何 snapshot row 时返回 default 空状态（不抛错）', async () => {
  const pool = makeFakePool({ initialQuotas: null });
  const quotaService = new QuotaService({ pool, dashboardService: {} });
  const state = await quotaService.getQuotaState({ hrAccountId: 42 });
  assert.equal(state.chat_sync_failures, 0);
  assert.equal(state.chat_manual_total, null);
  assert.equal(state.manual_fallback_active, false);
});

test('syncWithRetry: 成功后 view/chat 用最新 dashboard 返回值（如果 dashboard 返回 quotas 字段）', async () => {
  // 注：dashboard.syncRecruitData 自己已经调 _saveSnapshot 写 quotas（覆盖 chat/view）。
  //    QuotaService 在 dashboard 成功后再 select 一次拿最新 quotas，把 chat_manual_* / failures 字段叠加进去 patch 回去。
  const pool = makeFakePool({
    initialQuotas: {
      view: { used: 1, total: 100 },
      chat: { used: 5, total: 50 },
      chat_sync_failures: 2,
      chat_manual_total: 30,
      chat_manual_used: 0,
      chat_manual_started_at: '2026-05-09T08:00:00.000Z'
    }
  });
  // dashboard 成功时模拟 _saveSnapshot 已经把 quotas.view/chat 写新了
  const dashboard = {
    async syncRecruitData() {
      // 模拟 dashboard 真实行为：写入新的 view/chat
      pool.state.quotas = {
        view: { used: 99, total: 100 },
        chat: { used: 47, total: 50 }
      };
      return { ok: true, snapshotId: 1, snapshotDate: '2026-05-09' };
    }
  };
  const quotaService = new QuotaService({ pool, dashboardService: dashboard, backoffMs: fastBackoff });
  const result = await quotaService.syncWithRetry({ hrAccountId: 42 });
  assert.equal(result.ok, true);
  // 自动 sync 成功必须清掉手动模式（即使 dashboard 返回的 quotas 没有这些字段）
  assert.equal(pool.state.quotas.chat_manual_total, null);
  assert.equal(pool.state.quotas.chat_sync_failures, 0);
  // 而新的 view/chat 必须保留
  assert.equal(pool.state.quotas.view.used, 99);
  assert.equal(pool.state.quotas.chat.used, 47);
});
