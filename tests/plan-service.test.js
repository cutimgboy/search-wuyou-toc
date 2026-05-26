const test = require('node:test');
const assert = require('node:assert/strict');

const { PlanService, PlanValidationError, parseHHMM } = require('../src/services/plan-service');

// 一个最小可用的 fake pool：根据 SQL 字符串前缀路由到预设响应。
// 这里不上 pg-mem，因为 service 的核心逻辑（重叠/work_hours 校验、分组）
// 都在 JS 层，SQL 仅用于读写。
function makePool({ slotsBy = new Map(), jobsBySlot = new Map(), planRow = null, runningSlot = false } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
      const trimmed = sql.replace(/\s+/g, ' ').trim();

      if (/^select 1 from recruitment_plans/i.test(trimmed)) {
        return { rows: planRow ? [{ '?column?': 1 }] : [] };
      }
      if (/^select id, boss_account_id, hr_account_id/i.test(trimmed)) {
        return { rows: planRow ? [planRow] : [] };
      }
      if (/^select id, plan_id, slot_type/i.test(trimmed)) {
        const planId = params[0];
        return { rows: slotsBy.get(planId) || [] };
      }
      if (/^select id, slot_id, job_id/i.test(trimmed) && /any\(\$1::bigint\[\]\)/i.test(trimmed)) {
        const slotIds = params[0] || [];
        const rows = [];
        for (const id of slotIds) for (const j of jobsBySlot.get(id) || []) rows.push(j);
        return { rows };
      }
      if (/^select id, start_minute, end_minute, applicable_days/i.test(trimmed)) {
        const planId = params[0];
        return { rows: slotsBy.get(planId) || [] };
      }
      if (/^select 1 from plan_slot_runs/i.test(trimmed)) {
        return { rows: runningSlot ? [{ '?column?': 1 }] : [] };
      }
      if (/^delete from plan_slots/i.test(trimmed)) {
        return { rows: [{ id: params[0] }] };
      }
      throw new Error(`Unexpected SQL in test: ${trimmed}`);
    },
    async connect() {
      // upsertSlot 的 BEGIN/COMMIT 路径；测试不打这里
      throw new Error('connect() not stubbed in this test');
    }
  };
}

test('parseHHMM 正确解析合法/非法输入', () => {
  assert.equal(parseHHMM('09:00'), 540);
  assert.equal(parseHHMM('21:30'), 21 * 60 + 30);
  assert.equal(parseHHMM('24:00'), 24 * 60);
  assert.equal(parseHHMM('25:00'), null);
  assert.equal(parseHHMM('9:00'), 540);
  assert.equal(parseHHMM('bad'), null);
  assert.equal(parseHHMM(null), null);
});

test('groupSlotsByApplicableDays 按 applicable_days 签名分组', () => {
  const planService = new PlanService({ pool: makePool() });
  const slots = [
    { id: 1, start_minute: 540, end_minute: 660, applicable_days: [false, true, true, true, true, true, false] },
    { id: 2, start_minute: 660, end_minute: 720, applicable_days: [false, true, true, true, true, true, false] },
    { id: 3, start_minute: 600, end_minute: 780, applicable_days: [false, false, false, false, false, false, true] }
  ];
  const groups = planService.groupSlotsByApplicableDays(slots);
  assert.equal(groups.length, 2);
  // 第一组应该是 Mon-Fri，包含 slot 1 和 2，按 start_minute 排序
  const monFriGroup = groups.find((g) => g.slots.some((s) => s.id === 1));
  assert.deepEqual(monFriGroup.slots.map((s) => s.id), [1, 2]);
  const satGroup = groups.find((g) => g.slots.some((s) => s.id === 3));
  assert.deepEqual(satGroup.slots.map((s) => s.id), [3]);
});

test('listEffectiveSlotsForToday 过滤 dow 并按 start_minute 排序', async () => {
  // dow=3 (周三)，期望只返回 applicable_days[3]=true 的 slot
  const slotsBy = new Map();
  slotsBy.set(1, [
    { id: 10, plan_id: 1, slot_type: 'greeting', start_minute: 660, end_minute: 720, applicable_days: [false, true, true, true, true, true, false] },
    { id: 11, plan_id: 1, slot_type: 'followup', start_minute: 540, end_minute: 600, applicable_days: [false, true, true, true, true, true, false] },
    { id: 12, plan_id: 1, slot_type: 'greeting', start_minute: 600, end_minute: 780, applicable_days: [false, false, false, false, false, false, true] }
  ]);
  const planService = new PlanService({ pool: makePool({ slotsBy }) });
  const today = await planService.listEffectiveSlotsForToday(1, { dow: 3 });
  assert.deepEqual(today.map((s) => s.id), [11, 10]);
  const greetingOnly = await planService.listEffectiveSlotsForToday(1, { dow: 3, slotType: 'greeting' });
  assert.deepEqual(greetingOnly.map((s) => s.id), [10]);
});

test('hasActivePlan 返回 false 当 plan 不存在', async () => {
  const planService = new PlanService({ pool: makePool() });
  const ok = await planService.hasActivePlan(123);
  assert.equal(ok, false);
});

// ── 校验：upsertSlot 的同步校验路径（不打 connect()） ──

test('upsertSlot 拒绝 applicable_days 为空', async () => {
  const planService = new PlanService({ pool: makePool() });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 540,
      endMinute: 600,
      applicableDays: [false, false, false, false, false, false, false],
      jobs: [{ jobId: 1, allocation: 5 }]
    }),
    (err) => err instanceof PlanValidationError && err.code === 'applicable_days_empty'
  );
});

test('upsertSlot 拒绝跨夜 / 起止颠倒', async () => {
  const planService = new PlanService({ pool: makePool() });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 800,
      endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId: 1, allocation: 5 }]
    }),
    (err) => err instanceof PlanValidationError && err.code === 'invalid_time_range'
  );
});

test('upsertSlot 拒绝 greeting 缺 allocation', async () => {
  const planService = new PlanService({ pool: makePool() });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 540,
      endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId: 1 }]
    }),
    (err) => err instanceof PlanValidationError && err.code === 'invalid_allocation'
  );
});

test('upsertSlot 检测重叠：applicable_days 有交集且时间区间相交', async () => {
  const slotsBy = new Map();
  slotsBy.set(1, [
    { id: 100, start_minute: 540, end_minute: 660, applicable_days: [false, true, true, true, true, true, false] }
  ]);
  const planService = new PlanService({ pool: makePool({ slotsBy }) });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 600,
      endMinute: 720,
      // 周三与已有 slot 的 Mon-Fri 有交集
      applicableDays: [false, false, false, true, false, false, false],
      jobs: [{ jobId: 1, allocation: 5 }]
    }),
    (err) => err instanceof PlanValidationError && err.code === 'slot_overlap'
  );
});

test('upsertSlot 不重叠：applicable_days 无交集即使时间区间相交也允许', async () => {
  const slotsBy = new Map();
  slotsBy.set(1, [
    { id: 100, start_minute: 540, end_minute: 660, applicable_days: [false, true, true, true, true, true, false] }
  ]);
  const pool = makePool({ slotsBy });
  // 测试单独关注校验：拦截 connect() 之前的所有同步检查应通过；
  // 通过捕获 connect 抛出来确认到达了写库阶段。
  const planService = new PlanService({ pool });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 600,
      endMinute: 720,
      // 周六，与现有 Mon-Fri 无交集
      applicableDays: [false, false, false, false, false, false, true],
      jobs: [{ jobId: 1, allocation: 5 }]
    }),
    (err) => err.message === 'connect() not stubbed in this test'
  );
});

test('upsertSlot 拒绝修改正在执行中的 slot', async () => {
  const planService = new PlanService({ pool: makePool({ runningSlot: true }) });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotId: 123,
      slotType: 'greeting',
      startMinute: 540,
      endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId: 1, allocation: 5 }]
    }),
    (err) => err instanceof PlanValidationError && err.code === 'slot_running'
  );
});

test('upsertSlot 拒绝时段超出工作时间', async () => {
  const planService = new PlanService({ pool: makePool() });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 480, // 08:00
      endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId: 1, allocation: 5 }],
      workWindowsByDow: {
        '1': [{ start: '09:00', end: '21:00' }]
      }
    }),
    (err) => err instanceof PlanValidationError && err.code === 'slot_outside_work_hours'
  );
});

test('upsertSlot 拒绝在未上班的日子', async () => {
  const planService = new PlanService({ pool: makePool() });
  await assert.rejects(
    () => planService.upsertSlot({
      planId: 1,
      slotType: 'greeting',
      startMinute: 540,
      endMinute: 600,
      applicableDays: [true, false, false, false, false, false, false], // 周日
      jobs: [{ jobId: 1, allocation: 5 }],
      workWindowsByDow: {
        '0': [],
        '1': [{ start: '09:00', end: '21:00' }]
      }
    }),
    (err) => err instanceof PlanValidationError && err.code === 'day_not_working'
  );
});

test('deleteSlot 在 slot 正在执行时拒绝', async () => {
  const planService = new PlanService({ pool: makePool({ runningSlot: true }) });
  await assert.rejects(
    () => planService.deleteSlot(123),
    (err) => err instanceof PlanValidationError && err.code === 'slot_running'
  );
});

test('deleteSlot 正常删除', async () => {
  const planService = new PlanService({ pool: makePool({ runningSlot: false }) });
  const result = await planService.deleteSlot(123);
  assert.deepEqual(result, { id: 123 });
});
