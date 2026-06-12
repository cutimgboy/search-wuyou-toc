const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { AgentService } = require('../src/services/agent-service');
const { JobService } = require('../src/services/job-service');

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

    const context = await agent._getJobNanobotContext('boss:ai-pm');

    assert.equal(context.bossLoginName, '');
    assert.equal(context.bossDisplayName, '胡佩延');
    assert.equal(context.externalAccountLogin, '胡佩延');
    assert.equal(context.bossEncryptJobId, 'job-ai-pm');
  } finally {
    await pool.end();
  }
});
