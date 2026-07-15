const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { PlanService } = require('../src/services/plan-service');

async function createSeededTocApp() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  const plan = new PlanService({ pool });

  await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-wipe', jobKey: 'boss:job-wipe', jobName: '后端工程师' }] });
  const run = await agent.createRun({ runKey: 'source:boss:job-wipe:1', jobKey: 'boss:job-wipe', mode: 'source' });
  await agent.upsertCandidate({ runId: run.id, jobKey: 'boss:job-wipe', bossEncryptGeekId: 'geek-wipe', name: '赵六' });
  await pool.query(
    `insert into candidate_sightings (
       sighting_key, run_id, boss_account_id, boss_encrypt_geek_id, candidate_name, last_text, snapshot_payload
     ) values ($1, $2, $3, $4, $5, $6, $7)`,
    ['sighting-wipe', run.id, 1, 'geek-wipe', '赵六', '手机号 13800000000', { message: '微信 wx_sensitive' }]
  );
  await pool.query(
    `insert into account_risk_evidence (
       boss_account_id, signal_class, severity, source, hr_message, recovery_hint, diagnostics
     ) values ($1, $2, $3, $4, $5, $6, $7)`,
    [1, 'manual_hard_gate', 'hard', 'test_seed', '风险证据', '测试恢复', { phone: '13800000000' }]
  );
  await agent.recordRunEvent({ runId: run.id, eventType: 'checkpoint', eventId: 'event-wipe', message: 'seed' });
  const planRow = await plan.ensurePlan({ bossAccountId: 1, hrAccountId: null });
  const jobRows = await pool.query('select id from jobs limit 1');
  await plan.upsertSlot({
    planId: planRow.id,
    slotType: 'greeting',
    startMinute: 9 * 60,
    endMinute: 10 * 60,
    applicableDays: [true, true, true, true, true, true, true],
    jobs: [{ jobId: jobRows.rows[0].id, allocation: 5 }]
  });

  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: { agent, jobs, plan }
  });
  return { app, pool };
}

async function countTable(pool, table) {
  const result = await pool.query(`select count(*) as count from ${table}`);
  return Number(result.rows[0].count || 0);
}

async function countTableForAccount(pool, table, bossAccountId) {
  const result = await pool.query(
    `select count(*) as count from ${table} where boss_account_id = $1`,
    [bossAccountId]
  );
  return Number(result.rows[0].count || 0);
}

async function seedResumeFile(pool, resumesRoot, logicalPath) {
  const candidate = (await pool.query('select id from job_candidates limit 1')).rows[0];
  const relativePath = logicalPath.replace(/^resumes\//, '');
  const absolutePath = path.join(resumesRoot, relativePath);
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });
  await fs.writeFile(absolutePath, 'candidate sensitive resume');
  await pool.query('update job_candidates set resume_path = $2 where id = $1', [candidate.id, logicalPath]);
  await pool.query(
    `insert into candidate_attachments (job_candidate_id, file_name, stored_path, status, downloaded_at)
     values ($1, $2, $3, 'downloaded', current_timestamp)`,
    [candidate.id, path.basename(logicalPath), logicalPath]
  );
  return absolutePath;
}

test('POST /api/toc/data/wipe requires explicit confirmation before deleting local data', async () => {
  const { app, pool } = await createSeededTocApp();
  try {
    await request(app)
      .post('/api/toc/data/wipe')
      .send({ confirmation: 'delete', acknowledged: true })
      .expect(400)
      .expect((res) => assert.equal(res.body.error, 'wipe_confirmation_required'));

    assert.equal(await countTable(pool, 'jobs'), 1);
    assert.equal(await countTable(pool, 'job_candidates'), 1);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/data/wipe clears business data but preserves local settings and browser binding', async () => {
  const { app, pool } = await createSeededTocApp();
  try {
    await request(app).patch('/api/toc/settings').send({ nickname: '本机用户' }).expect(200);

    const res = await request(app)
      .post('/api/toc/data/wipe')
      .send({ confirmation: '清空数据', acknowledged: true })
      .expect(200);

    assert.equal(res.body.ok, true);
    assert.equal(res.body.counts.jobs, 1);
    assert.equal(res.body.counts.candidates, 1);
    assert.equal(res.body.counts.runs, 1);
    assert.equal(res.body.counts.planSlots, 1);
    assert.equal(res.body.counts.sightings, 1);

    for (const table of [
      'account_risk_evidence',
      'candidate_attachments',
      'candidate_actions',
      'candidate_messages',
      'candidate_sightings',
      'resume_download_recoveries',
      'contact_recoveries',
      'job_candidates',
      'people',
      'sourcing_run_events',
      'sourcing_runs',
      'daily_job_stats',
      'boss_recruit_snapshots',
      'plan_slot_jobs',
      'plan_slot_runs',
      'plan_slots',
      'recruitment_plans',
      'followup_image_sends',
      'jobs'
    ]) {
      assert.equal(await countTable(pool, table), 0, `${table} should be empty`);
    }

    assert.equal(await countTable(pool, 'boss_accounts'), 1);
    assert.equal(await countTable(pool, 'browser_instances'), 1);

    const settings = await request(app).get('/api/toc/status').expect(200);
    assert.deepEqual(settings.body.counts, { jobs: 0, candidates: 0, planSlots: 0, runs: 0 });
    assert.equal(settings.body.settings.nickname, '本机用户');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/data/wipe deletes local resume files and is idempotent', async () => {
  const previousRoot = process.env.RESUMES_ROOT;
  const resumesRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'toc-wipe-resumes-'));
  process.env.RESUMES_ROOT = resumesRoot;
  const { app, pool } = await createSeededTocApp();
  try {
    const logicalPath = 'resumes/2026-07-07/boss_job-wipe/resume.pdf';
    const absolutePath = await seedResumeFile(pool, resumesRoot, logicalPath);

    const res = await request(app)
      .post('/api/toc/data/wipe')
      .send({ confirmation: '清空数据', acknowledged: true })
      .expect(200);

    assert.equal(res.body.ok, true);
    assert.equal(res.body.counts.attachments, 1);
    assert.equal(res.body.counts.resumeFiles.references, 1);
    assert.equal(res.body.counts.resumeFiles.deleted, 1);
    assert.equal(res.body.counts.resumeFiles.failed, 0);
    await assert.rejects(fs.access(absolutePath), { code: 'ENOENT' });

    const again = await request(app)
      .post('/api/toc/data/wipe')
      .send({ confirmation: '清空数据', acknowledged: true })
      .expect(200);
    assert.equal(again.body.counts.resumeFiles.references, 0);
    assert.equal(again.body.counts.resumeFiles.deleted, 0);
  } finally {
    await pool.end();
    if (previousRoot === undefined) delete process.env.RESUMES_ROOT;
    else process.env.RESUMES_ROOT = previousRoot;
    await fs.rm(resumesRoot, { recursive: true, force: true });
  }
});

test('POST /api/toc/data/wipe only clears the current boss account, leaving other accounts intact', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    // 账号2 已存在
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");

    // 两账号各存自己的 job/候选/run(同 job_key/同 geek 各一份)
    for (const accountId of [1, 2]) {
      await jobs.upsertJobsBatch({
        bossAccountId: accountId,
        jobs: [{ bossEncryptJobId: 'job-shared', jobKey: 'boss:job-shared', jobName: `账号${accountId}岗位` }]
      });
      const run = await agent.createRun({
        runKey: `source:boss:job-shared:${accountId}`,
        jobKey: 'boss:job-shared',
        mode: 'source',
        bossAccountId: accountId
      });
      await agent.upsertCandidate({
        runId: run.id,
        jobKey: 'boss:job-shared',
        bossEncryptGeekId: 'geek-shared',
        name: `账号${accountId}候选`
      });
      await pool.query(
        `insert into candidate_sightings (
           sighting_key, run_id, boss_account_id, boss_encrypt_geek_id, candidate_name, last_text
         ) values ($1, $2, $3, $4, $5, $6)`,
        [`sighting-shared-${accountId}`, run.id, accountId, 'geek-shared', `账号${accountId}候选`, '敏感消息']
      );
      await pool.query(
        `insert into account_risk_evidence (
           boss_account_id, signal_class, severity, source, hr_message, recovery_hint
         ) values ($1, $2, $3, $4, $5, $6)`,
        [accountId, 'manual_hard_gate', 'hard', 'test_seed', `账号${accountId}风险证据`, '测试恢复']
      );
    }

    assert.equal(await countTableForAccount(pool, 'jobs', 1), 1);
    assert.equal(await countTableForAccount(pool, 'jobs', 2), 1);
    assert.equal(await countTableForAccount(pool, 'sourcing_runs', 1), 1);
    assert.equal(await countTableForAccount(pool, 'sourcing_runs', 2), 1);
    assert.equal(await countTable(pool, 'people'), 2);
    assert.equal(await countTable(pool, 'job_candidates'), 2);
    assert.equal(await countTableForAccount(pool, 'candidate_sightings', 1), 1);
    assert.equal(await countTableForAccount(pool, 'candidate_sightings', 2), 1);
    assert.equal(await countTableForAccount(pool, 'account_risk_evidence', 1), 1);
    assert.equal(await countTableForAccount(pool, 'account_risk_evidence', 2), 1);

    const app = createApp({
      pool,
      config: {
        bossCdpEndpoint: 'http://127.0.0.1:9223',
        selfUpgradeEnabled: false,
        loginSecurity: { ipRateLimitDisabled: true }
      },
      services: { agent, jobs }
    });

    // 当前账号 = 1(头注入),只清账号1
    const res = await request(app)
      .post('/api/toc/data/wipe')
      .set('X-Boss-Account-Id', '1')
      .send({ confirmation: '清空数据', acknowledged: true })
      .expect(200);
    assert.equal(res.body.ok, true);

    // 账号1 业务数据清空(含级联子表)
    assert.equal(await countTableForAccount(pool, 'jobs', 1), 0);
    assert.equal(await countTableForAccount(pool, 'sourcing_runs', 1), 0);
    assert.equal(await countTableForAccount(pool, 'people', 1), 0);
    assert.equal(await countTableForAccount(pool, 'candidate_sightings', 1), 0);
    assert.equal(await countTableForAccount(pool, 'account_risk_evidence', 1), 0);

    // 账号2 数据完好无损,未被波及
    assert.equal(await countTableForAccount(pool, 'jobs', 2), 1);
    assert.equal(await countTableForAccount(pool, 'sourcing_runs', 2), 1);
    assert.equal(await countTableForAccount(pool, 'people', 2), 1);
    assert.equal(await countTableForAccount(pool, 'candidate_sightings', 2), 1);
    assert.equal(await countTableForAccount(pool, 'account_risk_evidence', 2), 1);
    const remaining = await pool.query(
      "select name from job_candidates jc join people p on p.id = jc.person_id"
    );
    assert.equal(remaining.rows.length, 1);
    assert.equal(remaining.rows[0].name, '账号2候选');

    // 两账号行均保留(wipe 不删账号)
    assert.equal(await countTable(pool, 'boss_accounts'), 2);
  } finally {
    await pool.end();
  }
});
