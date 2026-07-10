const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { CandidateService } = require('../src/services/candidate-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');
const { HomeReportService } = require('../src/services/home-report-service');
const { TocAutomationRepository } = require('../src/services/toc-automation/repository');
const { getLatestBossChatQuotaTotal } = require('../src/services/boss-rights-service');

function makeRightsClient({ chatTotal = 50, chatUsed = '5个', failFetch = false } = {}) {
  const client = {
    calls: 0,
    lastEvaluate: null,
    async resolveBossTarget() { return { id: 'tab-1', url: 'https://www.zhipin.com/web/chat/index' }; },
    async evaluate(options) {
      client.calls += 1;
      client.lastEvaluate = options;
      if (failFetch) throw new Error('cdp_evaluate_failed');
      return {
        value: JSON.stringify({
          ok: true,
          status: 200,
          data: {
            code: 0,
            zpData: {
              title: '我的权益',
              accountPrivilege: [{
                subTitle: '新VIP账号 (全国)',
                dailyPrivilege: { privileges: [
                  { desc: '每日主动查看', count: 100, unit: '人' },
                  { desc: '每日沟通总量', count: chatTotal, unit: '个' }
                ] }
              }],
              currentPrivilegeUsed: { privileges: [
                { name: '今日查看权益消耗', used: '8个', limit: '共100个' },
                { name: '今日沟通权益消耗', used: chatUsed, limit: `共${chatTotal}个` }
              ] }
            }
          }
        })
      };
    }
  };
  return client;
}

async function createRightsApp(clientOptions = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  const repository = new TocAutomationRepository({ pool });
  const candidates = new CandidateService({ pool, planService: plan, repository });
  const homeReport = new HomeReportService({ pool, planService: plan, runtimeStateService: runtimeState, repository, cdpFetch: async () => ({ json: async () => ({}) }) });
  const client = makeRightsClient(clientOptions);
  const app = createApp({
    pool,
    config: { selfUpgradeEnabled: false },
    services: {
      candidates,
      plan,
      runtimeState,
      homeReport,
      createBossCdpClient: () => client
    }
  });
  return { app, pool, client, plan };
}

async function seedGreetingPlan(pool, plan, { dailyLimit = 30, allocations = [20, 10] } = {}) {
  const jobIds = [];
  for (let i = 0; i < allocations.length; i += 1) {
    const row = await pool.query(
      `insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name)
       values (1, $1, $2, $3)
       returning id`,
      [`rights_job_${i + 1}`, `enc_rights_job_${i + 1}`, `权益测试岗位${i + 1}`]
    );
    jobIds.push(Number(row.rows[0].id));
  }
  const planRow = await plan.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
  await plan.upsertSlot({
    planId: planRow.id,
    slotType: 'greeting',
    startMinute: 540,
    endMinute: 1080,
    applicableDays: [true, true, true, true, true, true, true],
    jobs: jobIds.map((jobId, index) => ({ jobId, allocation: allocations[index], position: index })),
    metadata: { source: 'toc-plan-page', dailyLimit, dailyLimitSource: 'plan' }
  });
  return planRow;
}

test('POST /api/toc/boss-rights/sync stores BOSS official chat total and serves cache', async () => {
  const { app, pool, client } = await createRightsApp();
  try {
    const first = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);
    assert.equal(first.body.cached, false);
    assert.equal(first.body.rights.quotas.chat.total, 50);
    assert.equal(first.body.rights.quotas.chat.used, 5);
    assert.equal(first.body.rights.quotas.view.total, 100);
    assert.equal(first.body.rights.quotas.view.used, 8);
    assert.equal(client.calls, 1);
    assert.equal(client.lastEvaluate.retries, 0);
    assert.equal(client.lastEvaluate.timeoutMs, 6000);
    assert.match(client.lastEvaluate.expression, /AbortController/);

    const second = await request(app)
      .post('/api/toc/boss-rights/sync?maxAgeHours=0')
      .send({ maxAgeHours: 0 })
      .expect(200);
    assert.equal(second.body.cached, true);
    assert.equal(second.body.rights.quotas.chat.total, 50);
    assert.equal(client.calls, 1, 'fresh cache should not hit BOSS even when query/body tries to lower maxAgeHours');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/boss-rights/sync updates the daily ceiling without inflating job allocations', async () => {
  const { app, pool, client, plan } = await createRightsApp();
  try {
    await seedGreetingPlan(pool, plan, { dailyLimit: 30, allocations: [20, 10] });

    const first = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);
    assert.equal(first.body.cached, false);
    assert.equal(first.body.planSync.synced, true);
    assert.equal(first.body.planSync.dailyLimit, 50);
    assert.equal(first.body.planSync.allocationTotal, 30);
    assert.equal(client.calls, 1);

    let loaded = await plan.getPlanByBossAccountId(1);
    let slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimit, 50);
    assert.equal(slot.metadata.dailyLimitSource, 'boss');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [20, 10]);

    await plan.upsertSlot({
      planId: loaded.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: slot.start_minute,
      endMinute: slot.end_minute,
      applicableDays: slot.applicable_days,
      jobs: slot.jobs.map((job, index) => ({ jobId: job.job_id, allocation: index === 0 ? 10 : 20, position: index })),
      metadata: { source: 'toc-plan-page', dailyLimit: 30, dailyLimitSource: 'plan' }
    });

    const second = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);
    assert.equal(second.body.cached, true);
    assert.equal(second.body.planSync.synced, true, 'cache hit must still apply the official ceiling to the plan');
    assert.equal(second.body.planSync.dailyLimit, 50);
    assert.equal(second.body.planSync.allocationTotal, 30);
    assert.equal(client.calls, 1, 'fresh cache should sync the plan without hitting BOSS again');

    // 缓存命中只纠正官方上限与来源,不得把用户分配的 10 + 20 强行补成 50。
    loaded = await plan.getPlanByBossAccountId(1);
    slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimit, 50, 'cache hit must restore official daily limit');
    assert.equal(slot.metadata.dailyLimitSource, 'boss');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [10, 20]);
  } finally {
    await pool.end();
  }
});

test('official daily ceiling preserves an already under-cap allocation total', async () => {
  const { app, pool, plan } = await createRightsApp();
  try {
    await seedGreetingPlan(pool, plan, { dailyLimit: 50, allocations: [18] });

    const response = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);

    assert.equal(response.body.planSync.synced, false);
    assert.equal(response.body.planSync.reason, 'unchanged');
    assert.equal(response.body.planSync.dailyLimit, 50);
    assert.equal(response.body.planSync.allocationTotal, 18);

    const loaded = await plan.getPlanByBossAccountId(1);
    const slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [18]);
  } finally {
    await pool.end();
  }
});

test('official daily ceiling shrinks allocations that exceed it', async () => {
  const { app, pool, plan } = await createRightsApp({ chatTotal: 20 });
  try {
    await seedGreetingPlan(pool, plan, { dailyLimit: 50, allocations: [30, 20] });

    const response = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);

    assert.equal(response.body.planSync.synced, true);
    assert.equal(response.body.planSync.dailyLimit, 20);
    assert.equal(response.body.planSync.allocationTotal, 20);

    const loaded = await plan.getPlanByBossAccountId(1);
    const slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimit, 20);
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [12, 8]);
  } finally {
    await pool.end();
  }
});

test('official daily ceiling ignores allocations belonging to non-open jobs', async () => {
  const { app, pool, plan } = await createRightsApp({ chatTotal: 30 });
  try {
    await seedGreetingPlan(pool, plan, { dailyLimit: 50, allocations: [18, 32] });
    let loaded = await plan.getPlanByBossAccountId(1);
    let slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    await pool.query("update jobs set status = 'closed' where id = $1", [slot.jobs[1].job_id]);

    const response = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);

    assert.equal(response.body.planSync.synced, true);
    assert.equal(response.body.planSync.dailyLimit, 30);
    assert.equal(response.body.planSync.allocationTotal, 18);

    loaded = await plan.getPlanByBossAccountId(1);
    slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [18, 32]);
  } finally {
    await pool.end();
  }
});

test('re-sync with unchanged official total never rewrites allocations (no drift)', async () => {
  const { app, pool, client, plan } = await createRightsApp();
  try {
    await seedGreetingPlan(pool, plan, { dailyLimit: 50, allocations: [49, 1] });

    const first = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);
    assert.equal(first.body.planSync.synced, false);
    assert.equal(first.body.planSync.reason, 'unchanged');

    let loaded = await plan.getPlanByBossAccountId(1);
    let slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimitSource, 'boss', 'source flag still flips to boss');
    assert.deepEqual(
      slot.jobs.map((job) => Number(job.allocation)),
      [49, 1],
      'aligned allocations must not be redistributed (splitIntegerByWeight is not identity)'
    );

    const forced = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ force: true })
      .expect(200);
    assert.equal(forced.body.planSync.reason, 'unchanged');
    assert.equal(client.calls, 2);

    loaded = await plan.getPlanByBossAccountId(1);
    slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [49, 1], 'repeat sync must not drift allocations');
  } finally {
    await pool.end();
  }
});

test('implausibly small official total stores the snapshot but never touches the plan', async () => {
  const { app, pool, client, plan } = await createRightsApp({ chatTotal: 2, chatUsed: '1个' });
  try {
    await seedGreetingPlan(pool, plan, { dailyLimit: 30, allocations: [20, 10] });

    const res = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);
    assert.equal(res.body.rights.quotas.chat.total, 2, 'snapshot itself is stored for observability');
    assert.equal(res.body.planSync, null, 'suspicious total must not reach plan sync');
    assert.equal(client.calls, 1);

    const loaded = await plan.getPlanByBossAccountId(1);
    const slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimit, 30);
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [20, 10]);

    assert.equal(await getLatestBossChatQuotaTotal(pool, 1), null, 'bogus total must not become targetSource=boss');
  } finally {
    await pool.end();
  }
});

test('fetch failure enters cooldown instead of re-hitting BOSS on every page open', async () => {
  const { app, pool, client } = await createRightsApp({ failFetch: true });
  try {
    const first = await request(app).post('/api/toc/boss-rights/sync').send({});
    assert.ok(first.status >= 500, `first sync should surface the fetch error, got ${first.status}`);
    assert.equal(client.calls, 1);

    const second = await request(app).post('/api/toc/boss-rights/sync').send({}).expect(200);
    assert.equal(second.body.skipped, 'failure_cooldown');
    assert.equal(client.calls, 1, 'cooldown must swallow the repeat attempt');

    const forced = await request(app).post('/api/toc/boss-rights/sync').send({ force: true });
    assert.ok(forced.status >= 500);
    assert.equal(client.calls, 2, 'explicit force bypasses the cooldown');
  } finally {
    await pool.end();
  }
});

test('active auth block skips the real BOSS rights request (force bypasses)', async () => {
  const { app, pool, client, plan } = await createRightsApp();
  try {
    const planRow = await plan.ensurePlan({ bossAccountId: 1, hrAccountId: 1 });
    const blockedUntil = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await pool.query(
      'update recruitment_plans set metadata = $2 where id = $1',
      [planRow.id, JSON.stringify({ authBlock: { reason: 'boss_risk_verify_blocked', blockedUntil } })]
    );

    const skipped = await request(app).post('/api/toc/boss-rights/sync').send({}).expect(200);
    assert.equal(skipped.body.skipped, 'auth_blocked');
    assert.equal(client.calls, 0, 'risk-blocked account must not fire rights requests');

    const forced = await request(app).post('/api/toc/boss-rights/sync').send({ force: true }).expect(200);
    assert.equal(forced.body.cached, false);
    assert.equal(client.calls, 1);
  } finally {
    await pool.end();
  }
});
