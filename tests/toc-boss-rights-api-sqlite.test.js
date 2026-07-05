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

function makeRightsClient() {
  const client = {
    calls: 0,
    lastEvaluate: null,
    async resolveBossTarget() { return { id: 'tab-1', url: 'https://www.zhipin.com/web/chat/index' }; },
    async evaluate(options) {
      client.calls += 1;
      client.lastEvaluate = options;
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
                  { desc: '每日沟通总量', count: 50, unit: '个' }
                ] }
              }],
              currentPrivilegeUsed: { privileges: [
                { name: '今日查看权益消耗', used: '8个', limit: '共100个' },
                { name: '今日沟通权益消耗', used: '5个', limit: '共50个' }
              ] }
            }
          }
        })
      };
    }
  };
  return client;
}

async function createRightsApp() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  const repository = new TocAutomationRepository({ pool });
  const candidates = new CandidateService({ pool, planService: plan, repository });
  const homeReport = new HomeReportService({ pool, planService: plan, runtimeStateService: runtimeState, repository, cdpFetch: async () => ({ json: async () => ({}) }) });
  const client = makeRightsClient();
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

test('POST /api/toc/boss-rights/sync updates existing plan daily limit and allocations from official rights', async () => {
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
    assert.equal(first.body.planSync.allocationTotal, 50);
    assert.equal(client.calls, 1);

    let loaded = await plan.getPlanByBossAccountId(1);
    let slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimit, 50);
    assert.equal(slot.metadata.dailyLimitSource, 'boss');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [33, 17]);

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
    assert.equal(client.calls, 1, 'fresh cache should update the plan without hitting BOSS again');

    loaded = await plan.getPlanByBossAccountId(1);
    slot = loaded.slots.find((item) => item.slot_type === 'greeting');
    assert.equal(slot.metadata.dailyLimit, 50);
    assert.equal(slot.metadata.dailyLimitSource, 'boss');
    assert.deepEqual(slot.jobs.map((job) => Number(job.allocation)), [17, 33]);
  } finally {
    await pool.end();
  }
});
