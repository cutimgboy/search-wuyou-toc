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
    async resolveBossTarget() { return { id: 'tab-1', url: 'https://www.zhipin.com/web/chat/index' }; },
    async evaluate() {
      client.calls += 1;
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
  return { app, pool, client };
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

    const second = await request(app)
      .post('/api/toc/boss-rights/sync')
      .send({ maxAgeHours: 24 })
      .expect(200);
    assert.equal(second.body.cached, true);
    assert.equal(second.body.rights.quotas.chat.total, 50);
    assert.equal(client.calls, 1, 'fresh cache should not hit BOSS again');
  } finally {
    await pool.end();
  }
});
