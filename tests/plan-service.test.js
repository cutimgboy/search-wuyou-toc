const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { PlanService, PlanValidationError, parseHHMM } = require('../src/services/plan-service');

// ToC 单机:统一跑真 SqlitePool(单租户 boss_account_id=1)。此前用 fake-PG pool
// 按 SQL 前缀路由跑已删除的 PG 方言;现 seed 真实 plan/slots/jobs,断言语义不变。
async function withPlan(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '测试岗' }]
  });
  const jobRow = await pool.query('select id from jobs where boss_encrypt_job_id = $1', ['job-a']);
  const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: null });
  try {
    await callback({ pool, plans, planId: plan.id, jobId: jobRow.rows[0].id });
  } finally {
    await pool.end();
  }
}

// 直接 seed 一条 running 的 plan_slot_run(running 检测用)。
async function seedRunningSlotRun(pool, { slotId, planId }) {
  await pool.query(
    `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot)
     values ($1, $2, current_date, 'running', '{}')`,
    [slotId, planId]
  );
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

test('groupSlotsByApplicableDays 按 applicable_days 签名分组', async () => {
  await withPlan(async ({ plans }) => {
    const slots = [
      { id: 1, start_minute: 540, end_minute: 660, applicable_days: [false, true, true, true, true, true, false] },
      { id: 2, start_minute: 660, end_minute: 720, applicable_days: [false, true, true, true, true, true, false] },
      { id: 3, start_minute: 600, end_minute: 780, applicable_days: [false, false, false, false, false, false, true] }
    ];
    const groups = plans.groupSlotsByApplicableDays(slots);
    assert.equal(groups.length, 2);
    const monFriGroup = groups.find((g) => g.slots.some((s) => s.id === 1));
    assert.deepEqual(monFriGroup.slots.map((s) => s.id), [1, 2]);
    const satGroup = groups.find((g) => g.slots.some((s) => s.id === 3));
    assert.deepEqual(satGroup.slots.map((s) => s.id), [3]);
  });
});

test('listEffectiveSlotsForToday 过滤 dow 并按 start_minute 排序', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    // dow=3(周三):期望只返回 applicable_days[3]=true 的 slot,按 start_minute 升序
    const greetMonFri = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 660, endMinute: 720,
      applicableDays: [false, true, true, true, true, true, false],
      jobs: [{ jobId, allocation: 5 }]
    });
    const followMonFri = await plans.upsertSlot({
      planId, slotType: 'followup', startMinute: 540, endMinute: 600,
      applicableDays: [false, true, true, true, true, true, false],
      jobs: [{ jobId }]
    });
    await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 600, endMinute: 780,
      applicableDays: [false, false, false, false, false, false, true],
      jobs: [{ jobId, allocation: 5 }]
    });

    const today = await plans.listEffectiveSlotsForToday(planId, { dow: 3 });
    assert.deepEqual(today.map((s) => s.id), [followMonFri.id, greetMonFri.id], '周三只剩 Mon-Fri 两个,按 start_minute 升序');
    const greetingOnly = await plans.listEffectiveSlotsForToday(planId, { dow: 3, slotType: 'greeting' });
    assert.deepEqual(greetingOnly.map((s) => s.id), [greetMonFri.id]);
  });
});

test('hasActivePlan 返回 false 当 plan 不存在', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    const plans = new PlanService({ pool });
    // 未 ensurePlan:无 active plan
    const ok = await plans.hasActivePlan(123);
    assert.equal(ok, false);
  } finally {
    await pool.end();
  }
});

test('upsertSlot 拒绝 applicable_days 为空', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    await assert.rejects(
      () => plans.upsertSlot({
        planId, slotType: 'greeting', startMinute: 540, endMinute: 600,
        applicableDays: [false, false, false, false, false, false, false],
        jobs: [{ jobId, allocation: 5 }]
      }),
      (err) => err instanceof PlanValidationError && err.code === 'applicable_days_empty'
    );
  });
});

test('upsertSlot 拒绝跨夜 / 起止颠倒', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    await assert.rejects(
      () => plans.upsertSlot({
        planId, slotType: 'greeting', startMinute: 800, endMinute: 600,
        applicableDays: [false, true, false, false, false, false, false],
        jobs: [{ jobId, allocation: 5 }]
      }),
      (err) => err instanceof PlanValidationError && err.code === 'invalid_time_range'
    );
  });
});

test('upsertSlot 拒绝 greeting 缺 allocation', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    await assert.rejects(
      () => plans.upsertSlot({
        planId, slotType: 'greeting', startMinute: 540, endMinute: 600,
        applicableDays: [false, true, false, false, false, false, false],
        jobs: [{ jobId }]
      }),
      (err) => err instanceof PlanValidationError && err.code === 'invalid_allocation'
    );
  });
});

test('upsertSlot 检测重叠:applicable_days 有交集且时间区间相交', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 540, endMinute: 660,
      applicableDays: [false, true, true, true, true, true, false],
      jobs: [{ jobId, allocation: 5 }]
    });
    await assert.rejects(
      () => plans.upsertSlot({
        planId, slotType: 'greeting', startMinute: 600, endMinute: 720,
        applicableDays: [false, false, false, true, false, false, false], // 周三与 Mon-Fri 有交集
        jobs: [{ jobId, allocation: 5 }]
      }),
      (err) => err instanceof PlanValidationError && err.code === 'slot_overlap'
    );
  });
});

test('upsertSlot 不重叠:applicable_days 无交集即使时间区间相交也允许', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 540, endMinute: 660,
      applicableDays: [false, true, true, true, true, true, false],
      jobs: [{ jobId, allocation: 5 }]
    });
    // 周六,与现有 Mon-Fri 无交集 → 写入成功(SQLite 直写,无 PG connect 事务)
    const slot = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 600, endMinute: 720,
      applicableDays: [false, false, false, false, false, false, true],
      jobs: [{ jobId, allocation: 5 }]
    });
    assert.equal(slot.slot_type, 'greeting');
    assert.deepEqual(slot.applicable_days, [false, false, false, false, false, false, true]);
  });
});

// ToC SQLite 行为:upsertSlot 不再用 running run 拦截保存,允许运行中调整打招呼数量
// (源码注释:否则运行中改数量会被拒并表现为通用"保存失败")。这是相对 PG 的有意差异。
test('upsertSlot 运行中的 slot 仍可保存(SQLite 不用 running run 拦截)', async () => {
  await withPlan(async ({ pool, plans, planId, jobId }) => {
    const slot = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 540, endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId, allocation: 5 }]
    });
    await seedRunningSlotRun(pool, { slotId: slot.id, planId });
    const updated = await plans.upsertSlot({
      planId, slotId: slot.id, slotType: 'greeting', startMinute: 540, endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId, allocation: 9 }]
    });
    assert.equal(updated.id, slot.id);
    assert.equal(updated.jobs[0].allocation, 9, '运行中也能改 allocation');
  });
});

// ToC SQLite 行为:plan 页的「工作时段 + 生效星期」是唯一真相源,不按后台默认
// work_windows_by_dow 做严格 work-hours / day 校验(C 端无 per-dow 配置 UI;执行侧只看
// applicable_days)。这是相对 PG 的有意差异 —— 此前会 slot_outside_work_hours / day_not_working。
test('upsertSlot 不按 work_windows 拦截时段(SQLite C 端行为)', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    const early = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 480, endMinute: 600, // 08:00,早于默认 09:00
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId, allocation: 5 }],
      workWindowsByDow: { '1': [{ start: '09:00', end: '21:00' }] }
    });
    assert.equal(early.start_minute, 480, '超出后台工作时间也能保存');
  });
});

test('upsertSlot 不按 work_windows 拦截未上班日(SQLite C 端行为)', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    const sunday = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 540, endMinute: 600,
      applicableDays: [true, false, false, false, false, false, false], // 周日
      jobs: [{ jobId, allocation: 5 }],
      workWindowsByDow: { '0': [], '1': [{ start: '09:00', end: '21:00' }] }
    });
    assert.deepEqual(sunday.applicable_days, [true, false, false, false, false, false, false], '周日(后台默认不上班)也能保存');
  });
});

test('deleteSlot 在 slot 正在执行时拒绝', async () => {
  await withPlan(async ({ pool, plans, planId, jobId }) => {
    const slot = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 540, endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId, allocation: 5 }]
    });
    await seedRunningSlotRun(pool, { slotId: slot.id, planId });
    await assert.rejects(
      () => plans.deleteSlot(slot.id),
      (err) => err instanceof PlanValidationError && err.code === 'slot_running'
    );
  });
});

test('deleteSlot 正常删除', async () => {
  await withPlan(async ({ plans, planId, jobId }) => {
    const slot = await plans.upsertSlot({
      planId, slotType: 'greeting', startMinute: 540, endMinute: 600,
      applicableDays: [false, true, false, false, false, false, false],
      jobs: [{ jobId, allocation: 5 }]
    });
    const result = await plans.deleteSlot(slot.id);
    assert.equal(result.id, slot.id);
  });
});
