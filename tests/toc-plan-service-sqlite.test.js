const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { PlanService } = require('../src/services/plan-service');
const { SchedulerService } = require('../src/services/scheduler-service');

async function withPlan(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'Node.js 工程师' }
    ]
  });
  const jobRows = await pool.query('select id from jobs where boss_encrypt_job_id = $1', ['job-a']);

  try {
    await callback({ pool, plans, jobId: jobRows.rows[0].id });
  } finally {
    await pool.end();
  }
}

test('PlanService SQLite creates and reads a single-account plan with slots', async () => {
  await withPlan(async ({ plans, jobId }) => {
    const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: null });
    assert.equal(plan.id, 1);
    assert.equal(plan.boss_account_id, 1);
    assert.equal(plan.status, 'active');

    const slot = await plans.upsertSlot({
      planId: plan.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 18 * 60,
      applicableDays: [false, true, true, true, true, true, false],
      jobs: [{ jobId, allocation: 30, position: 0 }]
    });

    assert.equal(slot.slot_type, 'greeting');
    assert.equal(slot.jobs.length, 1);
    assert.equal(slot.jobs[0].allocation, 30);

    const loaded = await plans.getPlanByBossAccountId(1);
    assert.equal(loaded.slots.length, 1);
    assert.deepEqual(loaded.slots[0].applicable_days, [false, true, true, true, true, true, false]);
    assert.equal(loaded.slots[0].jobs[0].job_id, jobId);
  });
});

test('PlanService SQLite 勾选周六/周日也能保存(不被后台默认工作时间拦截)', async () => {
  await withPlan(async ({ plans, jobId }) => {
    const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: null });
    // C 端没有 per-dow 工作时间配置 UI,后台默认周日窗口为空;勾选周末曾被
    // day_not_working 拒绝 —— 这里模拟端点传入默认 workWindowsByDow 的真实场景。
    const slot = await plans.upsertSlot({
      planId: plan.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 18 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId, allocation: 10 }],
      workWindowsByDow: {
        '0': [],
        '1': [{ start: '09:00', end: '18:00' }],
        '6': [{ start: '10:00', end: '12:00' }]
      }
    });
    assert.deepEqual(slot.applicable_days, [true, true, true, true, true, true, true]);

    // 显式只勾周末(非 all-true 路径)同样不能被拦
    const weekendSlot = await plans.upsertSlot({
      planId: plan.id,
      slotType: 'greeting',
      startMinute: 19 * 60,
      endMinute: 20 * 60,
      applicableDays: [true, false, false, false, false, false, true],
      jobs: [{ jobId, allocation: 5 }],
      workWindowsByDow: { '0': [], '6': [] }
    });
    assert.deepEqual(weekendSlot.applicable_days, [true, false, false, false, false, false, true]);
  });
});

test('PlanService SQLite hasActivePlan uses the single toC account', async () => {
  await withPlan(async ({ plans, jobId }) => {
    assert.equal(await plans.hasActivePlan(null), false);
    const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: null });
    await plans.upsertSlot({
      planId: plan.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 10 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId, allocation: 5 }]
    });
    assert.equal(await plans.hasActivePlan(null), true);
  });
});

test('Express plan routes use single account in SQLite toC mode', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-route', jobKey: 'boss:job-route', jobName: '前端工程师' }
    ]
  });
  const jobRows = await pool.query('select id from jobs where boss_encrypt_job_id = $1', ['job-route']);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      job: jobs,
      plan: plans,
      scheduler: {
        getWorkConfig: async () => ({
          work_windows_by_dow: {
            '0': [],
            '1': [{ start: '09:00', end: '18:00' }],
            '2': [{ start: '09:00', end: '18:00' }],
            '3': [{ start: '09:00', end: '18:00' }],
            '4': [{ start: '09:00', end: '18:00' }],
            '5': [{ start: '09:00', end: '18:00' }],
            '6': []
          }
        })
      },
    }
  });

  try {
    const empty = await request(app).get('/api/plans/me').expect(200);
    assert.equal(empty.body.bossAccountId, 1);
    assert.equal(empty.body.item, null);

    const created = await request(app)
      .post('/api/plans/me/slots')
      .send({
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 10 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: [{ jobId: jobRows.rows[0].id, allocation: 8 }]
      })
      .expect(200);
    assert.equal(created.body.item.jobs[0].allocation, 8);

    const loaded = await request(app).get('/api/plans/me').expect(200);
    assert.equal(loaded.body.item.id, 1);
    assert.equal(loaded.body.item.slots.length, 1);
    assert.deepEqual(loaded.body.item.slots[0].applicable_days, [false, true, true, true, true, true, false]);
  } finally {
    await pool.end();
  }
});

test('Express plan slot update in SQLite can change greeting allocation with work config table present', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  const scheduler = new SchedulerService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-plan-a', jobKey: 'boss:job-plan-a', jobName: '前端工程师' },
      { bossEncryptJobId: 'job-plan-b', jobKey: 'boss:job-plan-b', jobName: '后端工程师' }
    ]
  });
  const jobRows = await pool.query('select id from jobs order by id asc');
  await pool.query(
    `insert into hr_account_work_config (hr_account_id, work_windows_by_dow)
     values ($1, $2)`,
    [1, {
      '0': [],
      '1': [{ start: '09:00', end: '18:00' }],
      '2': [{ start: '09:00', end: '18:00' }],
      '3': [{ start: '09:00', end: '18:00' }],
      '4': [{ start: '09:00', end: '18:00' }],
      '5': [{ start: '09:00', end: '18:00' }],
      '6': []
    }]
  );
  const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
  const slot = await plans.upsertSlot({
    planId: plan.id,
    slotType: 'greeting',
    startMinute: 9 * 60,
    endMinute: 18 * 60,
    applicableDays: [false, true, true, true, true, true, false],
    jobs: [
      { jobId: jobRows.rows[0].id, allocation: 20, position: 0 },
      { jobId: jobRows.rows[1].id, allocation: 10, position: 1 }
    ]
  });
  await pool.query("update boss_accounts set pause_state = 'paused' where id = 1");
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      job: jobs,
      plan: plans,
      scheduler,
    }
  });

  try {
    const updated = await request(app)
      .put(`/api/plans/me/slots/${slot.id}`)
      .send({
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: [
          { jobId: jobRows.rows[0].id, allocation: 18, position: 0 },
          { jobId: jobRows.rows[1].id, allocation: 17, position: 1 }
        ],
        metadata: { source: 'toc-plan-page', dailyLimit: 35 }
      })
      .expect(200);

    assert.deepEqual(
      updated.body.item.jobs.map((job) => job.allocation),
      [18, 17]
    );
  } finally {
    await pool.end();
  }
});

test('Express plan slot update in SQLite is blocked while automatic sourcing is enabled', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  const scheduler = new SchedulerService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-running-a', jobKey: 'boss:job-running-a', jobName: '前端工程师' },
      { bossEncryptJobId: 'job-running-b', jobKey: 'boss:job-running-b', jobName: '后端工程师' }
    ]
  });
  const jobRows = await pool.query('select id from jobs order by id asc');
  const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
  const slot = await plans.upsertSlot({
    planId: plan.id,
    slotType: 'greeting',
    startMinute: 9 * 60,
    endMinute: 18 * 60,
    applicableDays: [false, true, true, true, true, true, false],
    jobs: [
      { jobId: jobRows.rows[0].id, allocation: 20, position: 0 },
      { jobId: jobRows.rows[1].id, allocation: 10, position: 1 }
    ]
  });
  await pool.query(
    `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot)
     values ($1, $2, date('now'), 'running', $3)`,
    [slot.id, plan.id, {
      slot_type: 'greeting',
      start_minute: slot.start_minute,
      end_minute: slot.end_minute,
      applicable_days: slot.applicable_days,
      jobs: [
        { job_id: Number(jobRows.rows[0].id), allocation_original: 20, allocation_target: 20, position: 0, status: 'running' },
        { job_id: Number(jobRows.rows[1].id), allocation_original: 10, allocation_target: 10, position: 1, status: 'pending' }
      ]
    }]
  );
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      job: jobs,
      plan: plans,
      scheduler,
    }
  });

  try {
    const blocked = await request(app)
      .put(`/api/plans/me/slots/${slot.id}`)
      .send({
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: [
          { jobId: jobRows.rows[0].id, allocation: 30, position: 0 },
          { jobId: jobRows.rows[1].id, allocation: 25, position: 1 }
        ],
        metadata: { source: 'toc-plan-page', dailyLimit: 55 }
      })
      .expect(409);

    assert.equal(blocked.body.error, 'plan_edit_locked_while_sourcing_enabled');
    const loaded = await plans.getPlanByBossAccountId(1);
    assert.deepEqual(
      loaded.slots[0].jobs.map((job) => job.allocation),
      [20, 10]
    );
    const runRows = await pool.query('select snapshot from plan_slot_runs where slot_id = $1', [slot.id]);
    const snapshot = typeof runRows.rows[0].snapshot === 'string'
      ? JSON.parse(runRows.rows[0].snapshot)
      : runRows.rows[0].snapshot;
    assert.deepEqual(
      snapshot.jobs.map((job) => job.allocation_original),
      [20, 10],
      'active run snapshot keeps the already-started run isolated from edited future plan config'
    );
  } finally {
    await pool.end();
  }
});

// 当天改计划当天生效:暂停自动寻源后,即使当天的 plan_slot_run 还停在 running(它只是
// 当天进度载体),编辑也应放行 —— 恢复寻源时 tick 按最新配置重建岗位清单并合并进度。
// (改前行为:active_slot_run 409,导致当天任何时段都改不了计划,只能等次日。)
test('Express plan slot update in SQLite allows editing a paused plan between source runs (same-day effect)', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  const scheduler = new SchedulerService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-slot-running-a', jobKey: 'boss:job-slot-running-a', jobName: '销售顾问' },
      { bossEncryptJobId: 'job-slot-running-b', jobKey: 'boss:job-slot-running-b', jobName: '店长' }
    ]
  });
  const jobRows = await pool.query('select id from jobs order by id asc');
  const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
  const slot = await plans.upsertSlot({
    planId: plan.id,
    slotType: 'greeting',
    startMinute: 9 * 60,
    endMinute: 18 * 60,
    applicableDays: [false, true, true, true, true, true, false],
    jobs: [
      { jobId: jobRows.rows[0].id, allocation: 150, position: 0 },
      { jobId: jobRows.rows[1].id, allocation: 25, position: 1 }
    ],
    metadata: { source: 'toc-plan-page', dailyLimit: 200 }
  });
  await pool.query("update boss_accounts set pause_state = 'paused' where id = 1");
  await pool.query(
    `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot)
     values ($1, $2, date('now'), 'running', $3)`,
    [slot.id, plan.id, {
      source: 'toc-plan-runner',
      jobs: [
        { job_id: Number(jobRows.rows[0].id), allocation: 150, targetCount: 140, status: 'running', cumulativeGreeted: 49, remainingTarget: 91 },
        { job_id: Number(jobRows.rows[1].id), allocation: 25, targetCount: 22, status: 'pending' }
      ]
    }]
  );
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      job: jobs,
      plan: plans,
      scheduler,
    }
  });

  try {
    const updated = await request(app)
      .put(`/api/plans/me/slots/${slot.id}`)
      .send({
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: [
          { jobId: jobRows.rows[0].id, allocation: 20, position: 0 },
          { jobId: jobRows.rows[1].id, allocation: 15, position: 1 }
        ],
        metadata: { source: 'toc-plan-page', dailyLimit: 50 }
      })
      .expect(200);

    assert.deepEqual(
      updated.body.item.jobs.map((job) => job.allocation),
      [20, 15]
    );
    const loaded = await plans.getPlanByBossAccountId(1);
    assert.deepEqual(
      loaded.slots[0].jobs.map((job) => job.allocation),
      [20, 15]
    );
    // 当天的 slot_run 保持原样(进度载体不被编辑动作改写),由下一次 tick 的 resume 合并。
    const runRows = await pool.query('select status from plan_slot_runs where slot_id = $1', [slot.id]);
    assert.equal(runRows.rows[0].status, 'running');
  } finally {
    await pool.end();
  }
});

test('Express plan slot update in SQLite ignores active runs outside the edited plan', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  const scheduler = new SchedulerService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-plan', jobKey: 'boss:job-plan', jobName: '计划岗位' },
      { bossEncryptJobId: 'job-other', jobKey: 'boss:job-other', jobName: '其它岗位' }
    ]
  });
  const jobRows = await pool.query('select id, boss_encrypt_job_id from jobs order by id asc');
  const planJobId = jobRows.rows.find((row) => row.boss_encrypt_job_id === 'job-plan').id;
  const otherJobId = jobRows.rows.find((row) => row.boss_encrypt_job_id === 'job-other').id;
  const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
  const slot = await plans.upsertSlot({
    planId: plan.id,
    slotType: 'greeting',
    startMinute: 9 * 60,
    endMinute: 18 * 60,
    applicableDays: [false, true, true, true, true, true, false],
    jobs: [
      { jobId: planJobId, allocation: 20, position: 0 }
    ]
  });
  await pool.query("update boss_accounts set pause_state = 'paused' where id = 1");
  await pool.query(
    `insert into sourcing_runs (run_key, job_id, mode, status)
     values ('unrelated-active-run', $1, 'source', 'running')`,
    [otherJobId]
  );
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      job: jobs,
      plan: plans,
      scheduler,
    }
  });

  try {
    const updated = await request(app)
      .put(`/api/plans/me/slots/${slot.id}`)
      .send({
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: [
          { jobId: planJobId, allocation: 30, position: 0 }
        ],
        metadata: { source: 'toc-plan-page', dailyLimit: 30 }
      })
      .expect(200);

    assert.deepEqual(
      updated.body.item.jobs.map((job) => job.allocation),
      [30]
    );
  } finally {
    await pool.end();
  }
});

test('Express plan slot update in SQLite blocks active runs tied to the edited plan', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const plans = new PlanService({ pool });
  const scheduler = new SchedulerService({ pool });
  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-plan-active', jobKey: 'boss:job-plan-active', jobName: '计划内岗位' }
    ]
  });
  const jobRows = await pool.query('select id from jobs order by id asc');
  const planJobId = jobRows.rows[0].id;
  const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
  const slot = await plans.upsertSlot({
    planId: plan.id,
    slotType: 'greeting',
    startMinute: 9 * 60,
    endMinute: 18 * 60,
    applicableDays: [false, true, true, true, true, true, false],
    jobs: [
      { jobId: planJobId, allocation: 20, position: 0 }
    ]
  });
  await pool.query("update boss_accounts set pause_state = 'paused' where id = 1");
  await pool.query(
    `insert into sourcing_runs (run_key, job_id, mode, status)
     values ('plan-active-run', $1, 'source', 'running')`,
    [planJobId]
  );
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      job: jobs,
      plan: plans,
      scheduler,
    }
  });

  try {
    const blocked = await request(app)
      .put(`/api/plans/me/slots/${slot.id}`)
      .send({
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: [
          { jobId: planJobId, allocation: 30, position: 0 }
        ],
        metadata: { source: 'toc-plan-page', dailyLimit: 30 }
      })
      .expect(409);

    assert.equal(blocked.body.error, 'plan_edit_locked_while_running');
  } finally {
    await pool.end();
  }
});

test('PlanService SQLite 岗位级打招呼计划:greetPlan 落库回读,allocation 以时段合计权威覆盖', async () => {
  await withPlan(async ({ plans, jobId }) => {
    const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: null });
    const slot = await plans.upsertSlot({
      planId: plan.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 18 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId,
        allocation: 999, // 前端只读镜像不可信,服务端以 Σcount 覆盖
        position: 0,
        metadata: {
          greetPlan: {
            mode: 'custom',
            slots: [
              { start: '21:30', end: '23:30', count: 3 },
              { start: '18:00', end: '21:00', count: 5 }
            ]
          }
        }
      }]
    });
    assert.equal(slot.jobs[0].allocation, 8);
    // 归一后按开始时间排序
    assert.deepEqual(slot.jobs[0].metadata.greetPlan.slots.map((s) => s.start), ['18:00', '21:30']);

    const loaded = await plans.getPlanByBossAccountId(1);
    assert.deepEqual(loaded.slots[0].jobs[0].metadata.greetPlan, {
      mode: 'custom',
      slots: [
        { start: '18:00', end: '21:00', count: 5 },
        { start: '21:30', end: '23:30', count: 3 }
      ]
    });
  });
});

test('PlanService SQLite 岗位级打招呼计划:system/缺省不落键,跨日与重叠被拒', async () => {
  await withPlan(async ({ plans, jobId }) => {
    const plan = await plans.ensurePlan({ bossAccountId: 1, hrAccountId: null });
    const slot = await plans.upsertSlot({
      planId: plan.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 18 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId, allocation: 10, position: 0, metadata: { greetPlan: { mode: 'system' } } }]
    });
    assert.equal(slot.jobs[0].allocation, 10);
    assert.equal('greetPlan' in slot.jobs[0].metadata, false);

    await assert.rejects(
      plans.upsertSlot({
        planId: plan.id,
        slotId: slot.id,
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [true, true, true, true, true, true, true],
        jobs: [{
          jobId,
          allocation: 5,
          position: 0,
          metadata: { greetPlan: { mode: 'custom', slots: [{ start: '22:00', end: '01:00', count: 5 }] } }
        }]
      }),
      (e) => e.code === 'greet_plan_invalid_time_range'
    );

    await assert.rejects(
      plans.upsertSlot({
        planId: plan.id,
        slotId: slot.id,
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 18 * 60,
        applicableDays: [true, true, true, true, true, true, true],
        jobs: [{
          jobId,
          allocation: 5,
          position: 0,
          metadata: {
            greetPlan: {
              mode: 'custom',
              slots: [
                { start: '18:00', end: '20:00', count: 3 },
                { start: '19:00', end: '21:00', count: 2 }
              ]
            }
          }
        }]
      }),
      (e) => e.code === 'greet_plan_overlap'
    );

    // 校验失败不落库:原 slot 配置保持不变
    const loaded = await plans.getPlanByBossAccountId(1);
    assert.equal(loaded.slots[0].jobs[0].allocation, 10);
  });
});
