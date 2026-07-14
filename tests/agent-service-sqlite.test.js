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

test('AgentService records inbox candidate sightings idempotently before thread clicks', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:sales', bossEncryptJobId: 'enc-job-1', jobName: '销售专员' }]
    });
    const run = await agent.createRun({ runKey: 'inbox:sighting:test', jobKey: 'boss:sales', mode: 'followup' });

    const first = await agent.recordCandidateSighting({
      runId: run.id,
      bossEncryptGeekId: 'enc-geek-1',
      bossEncryptJobId: 'enc-job-1',
      uid: 505590661,
      friendId: 505590661,
      friendSource: 0,
      uniqueId: '505590661-0',
      candidateName: '朱俊',
      communicatedJobName: '销售专员',
      lastText: '朱俊的手机号：*****',
      lastMsgId: 359709731644936,
      lastTs: 1782958958702,
      formateTime: '昨天',
      unreadCount: 1,
      unreadMidArr: [359709731644936],
      relationLabelList: [2, 4, 5, 9],
      sourceLabel: '全部',
      routeStatus: 'pending',
      snapshotPayload: { source: 'dataSources' }
    });
    const second = await agent.recordCandidateSighting({
      runId: run.id,
      bossEncryptGeekId: 'enc-geek-1',
      bossEncryptJobId: 'enc-job-1',
      lastMsgId: 359709731644936,
      routeStatus: 'thread_open_failed',
      snapshotPayload: { retry: true }
    });

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.sightingId, second.sightingId);

    const result = await pool.query('select * from candidate_sightings');
    assert.equal(result.rows.length, 1);
    const row = result.rows[0];
    assert.equal(row.boss_account_id, 1);
    assert.equal(row.boss_encrypt_geek_id, 'enc-geek-1');
    assert.equal(row.boss_encrypt_job_id, 'enc-job-1');
    assert.equal(row.uid, '505590661');
    assert.equal(row.friend_source, '0');
    assert.equal(row.candidate_name, '朱俊');
    assert.equal(row.communicated_job_name, '销售专员');
    assert.equal(row.last_text, '朱俊的手机号：*****');
    assert.equal(row.last_msg_id, '359709731644936');
    assert.equal(row.route_status, 'thread_open_failed');
    assert.deepEqual(JSON.parse(row.unread_mid_arr), [359709731644936]);
    assert.deepEqual(JSON.parse(row.relation_label_list), [2, 4, 5, 9]);
    assert.deepEqual(JSON.parse(row.snapshot_payload), { retry: true });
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

test('AgentService listResumeRecoveryCandidates 只回本账号窗口内「收到未下载」候选', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:rec-a', bossEncryptJobId: 'enc-rec-a', jobName: '账号1岗位' }]
    });
    await jobs.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ jobKey: 'boss:rec-b', bossEncryptJobId: 'enc-rec-b', jobName: '账号2岗位' }]
    });
    const run = await agent.createRun({ runKey: 'recover:list:a1', jobKey: 'boss:rec-a', mode: 'inbox_drain' });

    const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
    const seed = async ({ geek, accountId = 1, jobKey = 'boss:rec-a', resumeState = 'received', guard = 'active', receivedAt, attachment = null }) => {
      await pool.query(
        'insert into people (boss_account_id, boss_encrypt_geek_id, name) values ($1, $2, $3)',
        [accountId, geek, geek]
      );
      await pool.query(
        `insert into job_candidates (job_id, person_id, lifecycle_status, guard_status, resume_state, resume_received_at)
         select j.id, p.id, 'resume_received', $3, $4, $5
         from jobs j, people p
         where j.job_key = $1 and j.boss_account_id = $6
           and p.boss_encrypt_geek_id = $2 and p.boss_account_id = $6`,
        [jobKey, geek, guard, resumeState, receivedAt, accountId]
      );
      if (attachment) {
        await pool.query(
          `insert into candidate_attachments (job_candidate_id, boss_attachment_id, status)
           select jc.id, $2, $3 from job_candidates jc
           join people p on p.id = jc.person_id
           where p.boss_encrypt_geek_id = $1 and p.boss_account_id = $4`,
          [geek, attachment.bossAttachmentId || `att-${geek}`, attachment.status, accountId]
        );
      }
    };

    // 命中:窗口内、received、active、无 downloaded 附件(带既有 discovered 行 id)
    await seed({ geek: 'hit-old', receivedAt: hoursAgo(30), attachment: { status: 'discovered', bossAttachmentId: 'att-known-old' } });
    await seed({ geek: 'hit-new', receivedAt: hoursAgo(2), attachment: { status: 'discovered' } });
    // 排除:已下载 / 窗口外 / C-D 淘汰 / 防御性存在 downloaded 附件行 / 其它账号
    await seed({ geek: 'skip-downloaded', resumeState: 'downloaded', receivedAt: hoursAgo(3) });
    await seed({ geek: 'skip-stale', receivedAt: hoursAgo(24 * 10) });
    await seed({ geek: 'skip-unsuitable', guard: 'unsuitable', receivedAt: hoursAgo(3) });
    await seed({ geek: 'skip-att-downloaded', receivedAt: hoursAgo(3), attachment: { status: 'downloaded' } });
    await seed({ geek: 'skip-account2', accountId: 2, jobKey: 'boss:rec-b', receivedAt: hoursAgo(3) });

    const rows = await agent.listResumeRecoveryCandidates({ runId: run.id, windowDays: 3, limit: 10 });
    assert.deepEqual(rows.map((r) => r.encryptUid).sort(), ['hit-new', 'hit-old'], '只命中窗口内收到未下载的本账号候选');
    const oldRow = rows.find((r) => r.encryptUid === 'hit-old');
    assert.equal(oldRow.jobKey, 'boss:rec-a');
    assert.equal(oldRow.knownBossAttachmentId, 'att-known-old', '回传既有未下载附件行 id 供幂等更新');
    assert.ok(oldRow.candidateId > 0);

    // limit 生效且按收到时间升序(先补最老的)
    const limited = await agent.listResumeRecoveryCandidates({ runId: run.id, windowDays: 3, limit: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0].encryptUid, 'hit-old');
  } finally {
    await pool.end();
  }
});

test('AgentService recordAttachment(downloaded) 直达路径也冻结 resume_received_at', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:direct', bossEncryptJobId: 'enc-direct', jobName: '直达岗位' }]
    });
    const run = await agent.createRun({ runKey: 'direct:dl', jobKey: 'boss:direct', mode: 'inbox_drain' });
    await pool.query("insert into people (boss_account_id, boss_encrypt_geek_id, name) values (1, 'geek-direct', '直达候选')");
    await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state)
       select j.id, p.id, 'responded', 'not_requested' from jobs j, people p
       where j.job_key = 'boss:direct' and p.boss_encrypt_geek_id = 'geek-direct'`
    );

    const downloadedAt = '2026-07-14T05:40:00.000Z';
    await agent.recordAttachment({
      runId: run.id,
      eventId: 'direct-dl-1',
      occurredAt: downloadedAt,
      jobKey: 'boss:direct',
      bossEncryptGeekId: 'geek-direct',
      bossAttachmentId: 'att-direct',
      fileName: '直达.pdf',
      status: 'downloaded'
    });
    const jc = await pool.query('select resume_state, resume_received_at, resume_downloaded_at from job_candidates');
    assert.equal(jc.rows[0].resume_state, 'downloaded');
    assert.equal(jc.rows[0].resume_received_at, downloadedAt, '无 discovered 前置时按下载时刻冻结收到时间');

    // 再补一次 discovered(乱序事件)不得回改已冻结的 received_at
    await agent.recordAttachment({
      runId: run.id,
      eventId: 'direct-dl-2',
      occurredAt: '2026-07-14T06:00:00.000Z',
      jobKey: 'boss:direct',
      bossEncryptGeekId: 'geek-direct',
      bossAttachmentId: 'att-direct',
      status: 'discovered'
    });
    const after = await pool.query('select resume_state, resume_received_at from job_candidates');
    assert.equal(after.rows[0].resume_state, 'downloaded', 'discovered 乱序到达不得降级状态');
    assert.equal(after.rows[0].resume_received_at, downloadedAt, 'received_at 首写冻结');
  } finally {
    await pool.end();
  }
});
