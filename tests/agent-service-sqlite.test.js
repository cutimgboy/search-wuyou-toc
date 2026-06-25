const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { AgentService } = require('../src/services/agent-service');
const { JobService } = require('../src/services/job-service');

test('AgentService listRuns 按 BOSS 账号隔离运行记录', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  try {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await pool.query("insert into jobs (id, boss_account_id, job_key, boss_encrypt_job_id, job_name) values (10,1,'JK1','EJ1','岗位A')");
    await pool.query("insert into jobs (id, boss_account_id, job_key, boss_encrypt_job_id, job_name) values (20,2,'JK2','EJ2','岗位B')");
    await pool.query("insert into sourcing_runs (run_key, boss_account_id, job_id, mode, status) values ('rk-a1',1,10,'source','completed')");
    await pool.query("insert into sourcing_runs (run_key, boss_account_id, job_id, mode, status) values ('rk-a2',1,10,'followup','completed')");
    await pool.query("insert into sourcing_runs (run_key, boss_account_id, job_id, mode, status) values ('rk-b1',2,20,'source','completed')");

    const a1 = await agent.listRuns({ bossAccountId: 1 });
    assert.equal(a1.pagination.total, 2, '账号1只见自己的 2 条 run');
    assert.ok(a1.items.every((r) => ['rk-a1', 'rk-a2'].includes(r.run_key)));

    const a2 = await agent.listRuns({ bossAccountId: 2 });
    assert.equal(a2.pagination.total, 1, '账号2只见自己的 1 条 run');
    assert.equal(a2.items[0].run_key, 'rk-b1');

    // 不传账号(内部/兜底)→ 全部,向后兼容
    const all = await agent.listRuns({});
    assert.equal(all.pagination.total, 3);
  } finally {
    await pool.end();
  }
});

test('AgentService SQLite marks discovered candidates skipped without PostgreSQL-only syntax', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:ai-pm', bossEncryptJobId: 'job-ai-pm', jobName: 'AI产品经理' }]
    });
    const run = await agent.createRun({ runKey: 'source:boss:ai-pm:test', jobKey: 'boss:ai-pm', mode: 'source' });
    await agent.upsertCandidate({
      runId: run.id,
      jobKey: 'boss:ai-pm',
      bossEncryptGeekId: 'geek-skip-1',
      name: '测试候选人'
    });

    const result = await agent.markCandidateSkipped({
      jobKey: 'boss:ai-pm',
      bossEncryptGeekId: 'geek-skip-1',
      reason: '岗位方向不匹配',
      runId: run.id
    });

    assert.equal(result.ok, true);
    assert.equal(result.updated, 1);
    const rows = await pool.query(
      `select jc.lifecycle_status, jc.workflow_metadata
       from job_candidates jc
       join people p on p.id = jc.person_id
       where p.boss_encrypt_geek_id = $1`,
      ['geek-skip-1']
    );
    assert.equal(rows.rows[0].lifecycle_status, 'skipped');
    const metadata = JSON.parse(rows.rows[0].workflow_metadata);
    assert.equal(metadata.skipped.reason, '岗位方向不匹配');
    assert.equal(metadata.skipped.runId, run.id);
    assert.ok(metadata.skipped.at);
  } finally {
    await pool.end();
  }
});

test('AgentService SQLite uses BOSS display name as upload account fallback', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });

  try {
    await pool.query(
      'update boss_accounts set boss_login_name = $1, display_name = $2 where id = 1',
      ['', '胡佩延']
    );
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:ai-pm', bossEncryptJobId: 'job-ai-pm', jobName: 'AI产品经理' }]
    });

    const context = await agent.getJobAutomationContext('boss:ai-pm');

    assert.equal(context.bossLoginName, '');
    assert.equal(context.bossDisplayName, '胡佩延');
    assert.equal(context.externalAccountLogin, '胡佩延');
    assert.equal(context.bossEncryptJobId, 'job-ai-pm');
  } finally {
    await pool.end();
  }
});
