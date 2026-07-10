const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { TocAutomationService } = require('../src/services/toc-automation-service');
const { TocAutomationRepository } = require('../src/services/toc-automation/repository');
const { DeterministicJobSyncService } = require('../src/services/deterministic-job-sync-service');

// 职位状态对齐 BOSS(开放中/待开放/审核未通过/已关闭)后的寻源闸门:
// 选岗查询只认「开放中」,消息归属/展示不受影响。桶映射见 scripts/boss-cli.js 头注释。

function tocConfig(overrides = {}) {
  return {
    bossCdpEndpoint: 'http://127.0.0.1:9223',
    selfUpgradeEnabled: false,
    loginSecurity: { ipRateLimitDisabled: true },
    llmApiBase: 'https://llm.example.com/v1',
    llmApiKey: 'test-key',
    llmModel: 'test-model',
    ...overrides
  };
}

async function withRepo(cb) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const repo = new TocAutomationRepository({ pool });
  try {
    await cb({ pool, repo });
  } finally {
    await pool.end();
  }
}

async function insertJob(pool, key, name, status) {
  const r = await pool.query(
    'insert into jobs (job_key, boss_encrypt_job_id, job_name, status) values ($1, $2, $3, $4) returning id',
    [key, `enc-${key}`, name, status]
  );
  return r.rows[0].id;
}

test('寻源选岗查询只认 BOSS「开放中」职位(待开放/审核未通过/已关闭/已下线全部排除)', async () => {
  await withRepo(async ({ pool, repo }) => {
    const openId = await insertJob(pool, 'boss:open', '开放中岗', 'open');
    const pendingId = await insertJob(pool, 'boss:pending', '待开放岗', 'pending_open');
    await insertJob(pool, 'boss:audit', '审核未通过岗', 'audit_failed');
    await insertJob(pool, 'boss:closed', '已关闭岗', 'closed');
    await insertJob(pool, 'boss:offline', '已下线岗', 'offline');

    const first = await repo.findFirstOpenJob(null);
    assert.equal(first.job_key, 'boss:open');

    assert.equal((await repo.findJobByKey('boss:open', null)).id, openId);
    for (const key of ['boss:pending', 'boss:audit', 'boss:closed', 'boss:offline']) {
      assert.equal(await repo.findJobByKey(key, null), null, `${key} 不应被寻源选中`);
    }

    assert.ok(await repo.findJobById(openId), '开放中岗按 id 可选');
    assert.equal(await repo.findJobById(pendingId), null, '待开放岗按 id 不可选(计划 tick 跳过)');
  });
});

test('升级期存量库的 online/active 状态仍视为开放中(首次重新同步前不断寻源)', async () => {
  await withRepo(async ({ pool, repo }) => {
    await insertJob(pool, 'boss:legacy-online', '旧版在招岗', 'online');
    await insertJob(pool, 'boss:legacy-active', '旧版活跃岗', 'active');
    assert.ok(await repo.findJobByKey('boss:legacy-online', null));
    assert.ok(await repo.findJobByKey('boss:legacy-active', null));
  });
});

test('hasAnyJob 区分「没同步过职位」与「有职位但都不开放」', async () => {
  await withRepo(async ({ pool, repo }) => {
    assert.equal(await repo.hasAnyJob(null), false);
    await insertJob(pool, 'boss:closed-only', '已关闭岗', 'closed');
    assert.equal(await repo.hasAnyJob(null), true);
    assert.equal(await repo.findFirstOpenJob(null), null);
  });
});

test('findAnyJobByKey 不分状态命中,仅供 job_not_open/job_not_found 判别用', async () => {
  await withRepo(async ({ pool, repo }) => {
    await insertJob(pool, 'boss:pending', '待开放岗', 'pending_open');
    const hit = await repo.findAnyJobByKey('boss:pending', null);
    assert.equal(hit.status, 'pending_open');
    assert.equal(await repo.findAnyJobByKey('boss:missing', null), null, '本地不存在的 key 必须返 null');
  });
});

test('listActiveJobsForDrain 保留非开放中职位(消息归属不受寻源闸门影响),开放中排最前', async () => {
  await withRepo(async ({ pool, repo }) => {
    await insertJob(pool, 'boss:closed', '已关闭岗', 'closed');
    await insertJob(pool, 'boss:pending', '待开放岗', 'pending_open');
    await insertJob(pool, 'boss:open', '开放中岗', 'open');

    const rows = await repo.listActiveJobsForDrain(null);
    assert.equal(rows.length, 3, '已关闭/待开放岗仍可能收到候选人消息,不能从归属缓存剔除');
    assert.equal(rows[0].job_key, 'boss:open');
  });
});

test('POST /api/toc/source/run-once:无职位报 404,有职位但没有开放中报 409 job_not_open', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  let sourceStarted = false;
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    sourceLoopService: {
      async run() {
        sourceStarted = true;
        return { ok: true };
      }
    },
    nowProvider: () => new Date('2026-07-10T09:30:00+08:00')
  });
  const app = createApp({
    pool,
    config: tocConfig(),
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    const empty = await request(app).post('/api/toc/source/run-once').send({}).expect(404);
    assert.equal(empty.body.error, 'job_not_found');

    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-closed', jobKey: 'boss:job-closed', jobName: '美容顾问', status: 'closed' },
        { bossEncryptJobId: 'job-pending', jobKey: 'boss:job-pending', jobName: '待开放岗', status: 'pending_open' }
      ]
    });

    // 不指定 jobKey:findFirstOpenJob 落空,但账号下有职位 → job_not_open
    const auto = await request(app).post('/api/toc/source/run-once').send({}).expect(409);
    assert.equal(auto.body.error, 'job_not_open');

    // 显式指定非开放职位同样被拦
    const explicit = await request(app)
      .post('/api/toc/source/run-once')
      .send({ jobKey: 'boss:job-pending' })
      .expect(409);
    assert.equal(explicit.body.error, 'job_not_open');

    // 显式指定本地不存在的 key(残留/换账号):即使账号下有其它职位也必须报
    // job_not_found,不能误导用户去 BOSS 开放一个本地根本没有的职位。
    const stale = await request(app)
      .post('/api/toc/source/run-once')
      .send({ jobKey: 'boss:job-missing' })
      .expect(404);
    assert.equal(stale.body.error, 'job_not_found');

    assert.equal(sourceStarted, false, '非开放职位绝不能启动寻源 run');
  } finally {
    await pool.end();
  }
});

test('DeterministicJobSyncService 透传状态桶状态(online→open,其余原样落库)', async () => {
  const syncedPayloads = [];
  const service = new DeterministicJobSyncService({
    bossCliRunner: {
      async bindTarget() {
        return { ok: true, session: { targetId: 'boss-1' } };
      },
      async listJobs() {
        return {
          jobs: [
            { encryptJobId: 'enc-open', jobName: '开放中岗', status: 'online', statusLabel: '开放中', jobListType: 5 },
            { encryptJobId: 'enc-pending', jobName: '待开放岗', status: 'pending_open', statusLabel: '待开放', jobListType: 6 },
            { encryptJobId: 'enc-audit', jobName: '审核岗', status: 'audit_failed', statusLabel: '审核未通过', jobListType: 7 },
            { encryptJobId: 'enc-closed', jobName: '已关闭岗', status: 'closed', statusLabel: '已关闭', jobListType: 8 }
          ]
        };
      }
    },
    upsertJobsBatch: async (payload) => {
      syncedPayloads.push(payload);
      return { ok: true, syncedCount: payload.jobs.length };
    },
    recordRunEvent: async () => ({ ok: true })
  });

  const result = await service.run({ runId: 901 });

  assert.equal(result.ok, true);
  const byId = Object.fromEntries(syncedPayloads[0].jobs.map((j) => [j.encryptJobId, j]));
  assert.equal(byId['enc-open'].status, 'open');
  assert.equal(byId['enc-pending'].status, 'pending_open');
  assert.equal(byId['enc-audit'].status, 'audit_failed');
  assert.equal(byId['enc-closed'].status, 'closed');
  assert.equal(byId['enc-pending'].metadata.bossStatusLabel, '待开放');
  assert.equal(byId['enc-pending'].metadata.bossJobListType, 6);
});
