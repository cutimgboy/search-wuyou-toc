const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { AgentService } = require('../src/services/agent-service');
const { JobService } = require('../src/services/job-service');

test('AgentService does not report success when browser input isolation cannot be released', async () => {
  const agent = new AgentService({ pool: {} });
  await assert.rejects(
    () => agent._withBrowserWindowIsolation({
      runId: 42,
      runner: {
        async acquireBrowserWindowIsolation() {
          return { async release() { throw new Error('cdp_unignore_failed'); } };
        }
      },
      action: async ({ onTargetBound }) => {
        await onTargetBound();
        return { ok: true };
      }
    }),
    /cdp_unignore_failed/
  );
});

test('AgentService serializes concurrent onTargetBound calls into a single isolation lease', async () => {
  const agent = new AgentService({ pool: {} });
  let acquires = 0;
  let releases = 0;
  await agent._withBrowserWindowIsolation({
    runId: 7,
    runner: {
      async acquireBrowserWindowIsolation() {
        acquires += 1;
        await new Promise((resolve) => setImmediate(resolve));
        return { async release() { releases += 1; } };
      }
    },
    action: async ({ onTargetBound }) => {
      // 并发触发 onTargetBound(如换页后重绑与命令预热竞速)不得各拿一个 lease:
      // 先到的 lease 会被覆盖、永远不被 release,浏览器长期滞留冻结/禁手态。
      await Promise.all([onTargetBound(), onTargetBound()]);
      return { ok: true };
    }
  });
  assert.equal(acquires, 1, 'concurrent onTargetBound must not double-acquire');
  assert.equal(releases, 1, 'the single lease is released exactly once');
});

test('AgentService retries isolation acquisition on a later onTargetBound after a failure', async () => {
  const agent = new AgentService({ pool: {} });
  let attempts = 0;
  let releases = 0;
  await agent._withBrowserWindowIsolation({
    runId: 8,
    runner: {
      async acquireBrowserWindowIsolation() {
        attempts += 1;
        if (attempts === 1) throw new Error('isolation_first_attempt_failed');
        return { async release() { releases += 1; } };
      }
    },
    action: async ({ onTargetBound }) => {
      await assert.rejects(() => onTargetBound(), /isolation_first_attempt_failed/);
      await onTargetBound();
      return { ok: true };
    }
  });
  assert.equal(attempts, 2, 'a failed acquisition must stay retryable');
  assert.equal(releases, 1);
});

test('AgentService records a run event when the input guard dropped during the run', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  try {
    const run = await agent.createRun({ runKey: 'guard-drop-event', mode: 'sync_jobs' });
    await agent._withBrowserWindowIsolation({
      runId: run.id,
      runner: {
        async acquireBrowserWindowIsolation() {
          return { async release() {} };
        },
        drainInputGuardDrops() {
          return [{
            targetId: 'boss-1',
            phase: 'lower',
            error: 'guard_lower_socket_dead',
            droppedAt: '2026-07-15T00:00:00.000Z'
          }];
        }
      },
      action: async ({ onTargetBound }) => {
        await onTargetBound();
        return { ok: true };
      }
    });

    const events = await pool.query(
      "select payload from sourcing_run_events where run_id = $1 and event_type = 'input_guard_dropped'",
      [run.id]
    );
    assert.equal(events.rows.length, 1, 'guard drop must land in run events, not only console.warn');
    const payload = JSON.parse(events.rows[0].payload);
    assert.equal(payload.drops.length, 1);
    assert.equal(payload.drops[0].phase, 'lower');
    assert.equal(payload.drops[0].error, 'guard_lower_socket_dead');
  } finally {
    await pool.end();
  }
});

test('AgentService orphan recovery resolves the account runner without acquiring a busy instance', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const agent = new AgentService({
    pool,
    browserInstanceManager: {
      async resolveRunnerForAccount(bossAccountId) {
        calls.push(bossAccountId);
        return {
          async recoverBrowserWindowInteraction({ runId }) {
            return { ok: true, runId };
          }
        };
      },
      async acquireRunner() {
        throw new Error('busy instance must not be acquired during orphan recovery');
      }
    }
  });
  try {
    const run = await agent.createRun({ runKey: 'orphan-recovery-runner', mode: 'sync_jobs' });
    const result = await agent.recoverBrowserWindowInteraction({ runId: run.id });
    assert.deepEqual(calls, [1]);
    assert.deepEqual(result, { ok: true, runId: run.id });
  } finally {
    await pool.end();
  }
});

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

test('AgentService resume recovery uses durable fair backoff without an age cutoff', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });

  try {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:recovery-a', bossEncryptJobId: 'job-recovery-a', jobName: '账号一岗位' }]
    });
    await jobs.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ jobKey: 'boss:recovery-b', bossEncryptJobId: 'job-recovery-b', jobName: '账号二岗位' }]
    });
    const run = await agent.createRun({ runKey: 'recovery:a1', jobKey: 'boss:recovery-a', mode: 'inbox_drain' });
    const now = new Date('2026-07-14T08:00:00.000Z');

    const seedPending = async ({ geek, receivedAt, accountId = 1, jobKey = 'boss:recovery-a', fileName = `${geek}.pdf` }) => {
      await pool.query(
        'insert into people (boss_account_id, boss_encrypt_geek_id, name) values ($1, $2, $3)',
        [accountId, geek, geek]
      );
      const candidate = await pool.query(
        `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state, resume_received_at)
         select j.id, p.id, 'resume_received', 'received', $4
           from jobs j, people p
          where j.job_key = $1 and j.boss_account_id = $3
            and p.boss_encrypt_geek_id = $2 and p.boss_account_id = $3
         returning id`,
        [jobKey, geek, accountId, receivedAt]
      );
      const attachment = await pool.query(
        `insert into candidate_attachments (job_candidate_id, file_name, status, created_at)
         values ($1, $2, 'discovered', $3)
         returning id`,
        [candidate.rows[0].id, fileName, receivedAt]
      );
      return { candidateId: candidate.rows[0].id, attachmentId: attachment.rows[0].id };
    };

    const first = await seedPending({ geek: 'old-a', receivedAt: '2026-06-01T00:00:00.000Z' });
    const second = await seedPending({ geek: 'old-b', receivedAt: '2026-06-02T00:00:00.000Z' });
    const third = await seedPending({ geek: 'new-c', receivedAt: '2026-07-13T00:00:00.000Z' });
    await seedPending({ geek: 'other-account', receivedAt: '2026-07-13T00:00:00.000Z', accountId: 2, jobKey: 'boss:recovery-b' });

    const initial = await agent.listResumeRecoveryCandidates({ runId: run.id, limit: 2, now });
    assert.deepEqual(initial.map((row) => row.encryptUid), ['old-a', 'old-b'], '历史待办不能因年龄被永久排除');
    assert.equal(initial[0].pendingAttachments[0].id, first.attachmentId);
    assert.equal(initial[0].pendingAttachments[0].fileName, 'old-a.pdf');

    const loadedOnly = await agent.listResumeRecoveryCandidates({
      runId: run.id,
      limit: 2,
      now,
      loadedEncryptUids: ['new-c']
    });
    assert.deepEqual(
      loadedOnly.map((row) => row.encryptUid),
      ['new-c'],
      'BOSS 当前未加载的历史会话不能挡住可定位候选人'
    );
    const noneLoaded = await agent.listResumeRecoveryCandidates({
      runId: run.id,
      limit: 2,
      now,
      loadedEncryptUids: []
    });
    assert.deepEqual(noneLoaded, [], 'BOSS 全部会话当前没有待补 UID 时不应发起盲点行');

    await agent.beginResumeRecoveryAttempt({ runId: run.id, candidateId: first.candidateId, occurredAt: now.toISOString() });
    await agent.beginResumeRecoveryAttempt({ runId: run.id, candidateId: second.candidateId, occurredAt: now.toISOString() });

    const afterBackoff = await agent.listResumeRecoveryCandidates({ runId: run.id, limit: 2, now });
    assert.deepEqual(afterBackoff.map((row) => row.encryptUid), ['new-c'], '退避中的队首不能饿死后续可下载项');
    assert.ok(afterBackoff.every((row) => row.encryptUid !== 'other-account'), '待办必须按 run 账号隔离');
    await agent.beginResumeRecoveryAttempt({ runId: run.id, candidateId: third.candidateId, occurredAt: now.toISOString() });

    const retryNow = new Date(now.getTime() + 16 * 60_000);
    await seedPending({ geek: 'new-d', receivedAt: new Date(now.getTime() + 15.5 * 60_000).toISOString() });
    const fairRetry = await agent.listResumeRecoveryCandidates({ runId: run.id, limit: 1, now: retryNow });
    assert.equal(fairRetry[0].encryptUid, 'old-a', '持续新增待办时,已到期重试不能被新项无限饿死');

    // 模拟进程在 attachment 已置 downloaded、离场消息同步前崩溃:恢复状态仍是 backoff。
    await pool.query("update candidate_attachments set status='downloaded', downloaded_at=$2 where id=$1", [first.attachmentId, now.toISOString()]);
    await pool.query("update job_candidates set resume_state='downloaded', lifecycle_status='resume_downloaded' where id=$1", [first.candidateId]);
    const syncOnly = await agent.listResumeRecoveryCandidates({ runId: run.id, limit: 10, now: retryNow });
    const syncOnlyRow = syncOnly.find((row) => row.encryptUid === 'old-a');
    assert.equal(syncOnlyRow.downloadedAlready, 1, '下载后崩溃必须进入只补离场同步的恢复态');
    assert.deepEqual(syncOnlyRow.pendingAttachments, []);

    await agent.finishResumeRecoveryAttempt({ runId: run.id, candidateId: first.candidateId, status: 'completed' });
    const afterComplete = await agent.listResumeRecoveryCandidates({ runId: run.id, limit: 10, now: retryNow });
    assert.equal(afterComplete.some((row) => row.encryptUid === 'old-a'), false, '离场同步完成后才可终结补偿');
  } finally {
    await pool.end();
  }
});

test('AgentService recordAttachment updates the exact recovered attachment row', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:recovery-exact', bossEncryptJobId: 'job-recovery-exact', jobName: '精确附件岗位' }]
    });
    const run = await agent.createRun({ runKey: 'recovery:exact', jobKey: 'boss:recovery-exact', mode: 'inbox_drain' });
    await pool.query("insert into people (boss_account_id, boss_encrypt_geek_id, name) values (1, 'exact-geek', '候选人')");
    const candidate = await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state, resume_received_at, last_inbound_at)
       select j.id, p.id, 'resume_received', 'received', null, '2026-07-01T01:00:00.000Z'
         from jobs j, people p
        where j.job_key = 'boss:recovery-exact' and p.boss_encrypt_geek_id = 'exact-geek'
       returning id`
    );
    const first = await pool.query(
      "insert into candidate_attachments (job_candidate_id, file_name, status) values ($1, 'A.pdf', 'discovered') returning id",
      [candidate.rows[0].id]
    );
    const second = await pool.query(
      "insert into candidate_attachments (job_candidate_id, file_name, status) values ($1, 'B.pdf', 'discovered') returning id",
      [candidate.rows[0].id]
    );

    await agent.recordAttachment({
      runId: run.id,
      candidateId: candidate.rows[0].id,
      attachmentId: second.rows[0].id,
      eventId: 'recover-exact-b',
      occurredAt: '2026-07-14T02:00:00.000Z',
      jobKey: 'boss:recovery-exact',
      bossEncryptGeekId: 'exact-geek',
      fileName: 'B.pdf',
      sha256: 'sha-b',
      storedPath: 'resumes/B.pdf',
      status: 'downloaded',
      preserveLastInboundAt: true
    });

    const rows = await pool.query('select id, status, sha256 from candidate_attachments order by id');
    assert.deepEqual(rows.rows, [
      { id: first.rows[0].id, status: 'discovered', sha256: null },
      { id: second.rows[0].id, status: 'downloaded', sha256: 'sha-b' }
    ]);
    const candidateState = await pool.query(
      'select resume_received_at, resume_downloaded_at, last_inbound_at from job_candidates where id = $1',
      [candidate.rows[0].id]
    );
    assert.equal(candidateState.rows[0].resume_received_at, '2026-07-14T02:00:00.000Z',
      '直达 downloaded 写入也必须冻结收到时间');
    assert.equal(candidateState.rows[0].last_inbound_at, '2026-07-01T01:00:00.000Z',
      '延迟补下载不能伪造候选人今天有新消息');
  } finally {
    await pool.end();
  }
});

test('AgentService downloaded attachment atomically repairs candidate projection before later writes can fail', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:projection-atomic', bossEncryptJobId: 'job-projection-atomic', jobName: '原子投影岗位' }]
    });
    const run = await agent.createRun({ runKey: 'recovery:projection-atomic', jobKey: 'boss:projection-atomic', mode: 'inbox_drain' });
    await pool.query("insert into people (boss_account_id, boss_encrypt_geek_id, name) values (1, 'projection-geek', '投影候选人')");
    const candidate = await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state)
       select j.id, p.id, 'resume_received', 'received'
         from jobs j, people p
        where j.job_key = 'boss:projection-atomic' and p.boss_encrypt_geek_id = 'projection-geek'
       returning id`
    );
    const attachment = await pool.query(
      `insert into candidate_attachments (job_candidate_id, file_name, status, created_at)
       values ($1, '历史简历.pdf', 'discovered', '2026-07-04T03:00:00.000Z')
       returning id`,
      [candidate.rows[0].id]
    );
    await pool.exec(`
      create trigger force_post_attachment_projection_failure
      before update of last_inbound_at on job_candidates
      begin
        select raise(abort, 'forced_projection_failure');
      end;
    `);

    await assert.rejects(
      agent.recordAttachment({
        runId: run.id,
        candidateId: candidate.rows[0].id,
        attachmentId: attachment.rows[0].id,
        eventId: 'projection-fault',
        occurredAt: '2026-07-14T04:00:00.000Z',
        jobKey: 'boss:projection-atomic',
        bossEncryptGeekId: 'projection-geek',
        fileName: '历史简历.pdf',
        sha256: 'projection-sha',
        storedPath: 'resumes/projection.pdf',
        status: 'downloaded'
      }),
      /forced_projection_failure/
    );

    const attachmentState = await pool.query(
      'select status, downloaded_at, stored_path from candidate_attachments where id = $1',
      [attachment.rows[0].id]
    );
    assert.deepEqual(attachmentState.rows[0], {
      status: 'downloaded',
      downloaded_at: '2026-07-14T04:00:00.000Z',
      stored_path: 'resumes/projection.pdf'
    });
    const candidateState = await pool.query(
      `select lifecycle_status, resume_state, resume_received_at, resume_downloaded_at, resume_path
         from job_candidates where id = $1`,
      [candidate.rows[0].id]
    );
    assert.deepEqual(candidateState.rows[0], {
      lifecycle_status: 'resume_downloaded',
      resume_state: 'downloaded',
      resume_received_at: '2026-07-04T03:00:00.000Z',
      resume_downloaded_at: '2026-07-14T04:00:00.000Z',
      resume_path: 'resumes/projection.pdf'
    });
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
    // 排除:已下载 / C-D 淘汰 / 防御性存在 downloaded 附件行 / 其它账号
    // 注意:年龄不再硬砍(改由 resume_download_recoveries 退避限流),历史收到未下载仍可补。
    await seed({ geek: 'skip-downloaded', resumeState: 'downloaded', receivedAt: hoursAgo(3) });
    await seed({ geek: 'hit-stale-still-recoverable', receivedAt: hoursAgo(24 * 10), attachment: { status: 'discovered' } });
    await seed({ geek: 'skip-unsuitable', guard: 'unsuitable', receivedAt: hoursAgo(3) });
    await seed({ geek: 'skip-att-downloaded', receivedAt: hoursAgo(3), attachment: { status: 'downloaded' } });
    await seed({ geek: 'skip-account2', accountId: 2, jobKey: 'boss:rec-b', receivedAt: hoursAgo(3) });

    const rows = await agent.listResumeRecoveryCandidates({ runId: run.id, windowDays: 3, limit: 10 });
    assert.deepEqual(
      rows.map((r) => r.encryptUid).sort(),
      ['hit-new', 'hit-old', 'hit-stale-still-recoverable'],
      '只命中本账号收到未下载候选(含历史待办)'
    );
    const oldRow = rows.find((r) => r.encryptUid === 'hit-old');
    assert.equal(oldRow.jobKey, 'boss:rec-a');
    assert.equal(oldRow.knownBossAttachmentId, 'att-known-old', '回传既有未下载附件行 id 供幂等更新');
    assert.ok(oldRow.candidateId > 0);

    // limit 生效且按收到时间升序(先补最老的,含历史待办)
    const limited = await agent.listResumeRecoveryCandidates({ runId: run.id, windowDays: 3, limit: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0].encryptUid, 'hit-stale-still-recoverable');
  } finally {
    await pool.end();
  }
});


test('AgentService listContactRecoveryCandidates 回访已交换未落库的电话/微信', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:contact-rec', bossEncryptJobId: 'enc-contact-rec', jobName: '联系方式补采' }]
    });
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await jobs.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ jobKey: 'boss:contact-rec-2', bossEncryptJobId: 'enc-contact-rec-2', jobName: '账号二联系方式补采' }]
    });
    const run = await agent.createRun({ runKey: 'contact-recover:list', jobKey: 'boss:contact-rec', mode: 'inbox_drain' });
    const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();

    const seed = async ({ geek, phone = null, wechat = null, phoneSent = false, wechatSent = false, guard = 'active', sentAt = hoursAgo(2) }) => {
      await pool.query(
        'insert into people (boss_account_id, boss_encrypt_geek_id, name, phone, wechat) values (1, $1, $1, $2, $3)',
        [geek, phone, wechat]
      );
      await pool.query(
        `insert into job_candidates (job_id, person_id, lifecycle_status, guard_status)
         select j.id, p.id, 'responded', $2
         from jobs j, people p
         where j.job_key = 'boss:contact-rec' and p.boss_encrypt_geek_id = $1`,
        [geek, guard]
      );
      const jc = await pool.query(
        `select jc.id from job_candidates jc join people p on p.id = jc.person_id
          where p.boss_encrypt_geek_id = $1`,
        [geek]
      );
      const jcId = jc.rows[0].id;
      if (phoneSent) {
        await pool.query(
          `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, created_at, payload)
           values ($1, 'exchange_phone_sent', $2, $3, '{}')`,
          [jcId, `phone-sent:${geek}`, sentAt]
        );
      }
      if (wechatSent) {
        await pool.query(
          `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, created_at, payload)
           values ($1, 'exchange_wechat_sent', $2, $3, '{}')`,
          [jcId, `wechat-sent:${geek}`, sentAt]
        );
      }
      return jcId;
    };

    await seed({ geek: 'need-phone', phoneSent: true });
    await seed({ geek: 'need-wechat', wechatSent: true });
    await seed({ geek: 'already-phone', phone: '13800000000', phoneSent: true });
    await seed({ geek: 'no-send' });
    await seed({ geek: 'unsuitable', phoneSent: true, guard: 'unsuitable' });
    const staleCandidateId = await seed({ geek: 'stale', phoneSent: true, sentAt: hoursAgo(24 * 10) });
    await pool.query(
      "insert into people (boss_account_id, boss_encrypt_geek_id, name) values (2, 'account-2-contact', '账号二候选人')"
    );
    const account2Candidate = await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status, guard_status)
       select j.id, p.id, 'responded', 'active'
         from jobs j, people p
        where j.job_key = 'boss:contact-rec-2' and j.boss_account_id = 2
          and p.boss_encrypt_geek_id = 'account-2-contact' and p.boss_account_id = 2
       returning id`
    );
    await pool.query(
      `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
       values ($1, 'exchange_phone_sent', 'phone-sent:account-2-contact', '{}', $2)`,
      [account2Candidate.rows[0].id, hoursAgo(1)]
    );

    const now = new Date();
    const rows = await agent.listContactRecoveryCandidates({ runId: run.id, windowDays: 3, limit: 10, now });
    assert.deepEqual(
      rows.map((r) => r.encryptUid).sort(),
      ['already-phone', 'need-phone', 'need-wechat', 'stale'],
      '全局 people 已有值但岗位 action 缺失、以及历史待办都必须进入补偿'
    );
    const phoneRow = rows.find((r) => r.encryptUid === 'need-phone');
    assert.equal(phoneRow.needPhone, true);
    assert.equal(phoneRow.needWechat, false);
    const storedPhoneRow = rows.find((r) => r.encryptUid === 'already-phone');
    assert.equal(storedPhoneRow.storedPhone, '13800000000');
    const wechatRow = rows.find((r) => r.encryptUid === 'need-wechat');
    assert.equal(wechatRow.needPhone, false);
    assert.equal(wechatRow.needWechat, true);
    assert.equal(rows.some((row) => row.encryptUid === 'account-2-contact'), false, '账号一 run 不能看到账号二补偿项');

    const account2Run = await agent.createRun({
      runKey: 'contact-recover:list:account-2',
      jobKey: 'boss:contact-rec-2',
      mode: 'inbox_drain',
      bossAccountId: 2
    });
    const account2Rows = await agent.listContactRecoveryCandidates({ runId: account2Run.id, limit: 10, now });
    assert.deepEqual(account2Rows.map((row) => row.encryptUid), ['account-2-contact']);

    await agent.beginContactRecoveryAttempts({
      runId: run.id,
      candidateId: staleCandidateId,
      contactTypes: ['phone'],
      occurredAt: now.toISOString()
    });
    const duringBackoff = await agent.listContactRecoveryCandidates({ runId: run.id, limit: 10, now });
    assert.equal(duringBackoff.some((row) => row.encryptUid === 'stale'), false);

    const due = await agent.listContactRecoveryCandidates({
      runId: run.id,
      limit: 10,
      now: new Date(now.getTime() + 16 * 60_000)
    });
    assert.equal(due.some((row) => row.encryptUid === 'stale'), true);

    await agent.finishContactRecoveryAttempt({
      runId: run.id,
      candidateId: staleCandidateId,
      contactType: 'phone',
      status: 'completed'
    });
    const completedWithoutAction = await agent.listContactRecoveryCandidates({
      runId: run.id,
      limit: 10,
      now: new Date(now.getTime() + 16 * 60_000)
    });
    assert.equal(
      completedWithoutAction.some((row) => row.encryptUid === 'stale'),
      true,
      '队列状态不能越过岗位级 collected action 这个业务真源'
    );

    await agent.recordAction({
      runId: run.id,
      candidateId: staleCandidateId,
      eventId: 'contact-collected-redacted-event',
      actionType: 'exchange_phone_collected',
      dedupeKey: 'contact-collected-redacted-event',
      payload: { value: '13800007777', source: 'contact_recovery' }
    });
    const redactedEvent = await pool.query(
      "select payload from sourcing_run_events where event_id = 'contact-collected-redacted-event'"
    );
    const eventPayload = JSON.parse(redactedEvent.rows[0].payload);
    assert.equal(eventPayload.value, undefined, '运行日志不得复制联系方式明文');
    assert.equal(eventPayload.hasValue, true);
    const completedWithAction = await agent.listContactRecoveryCandidates({
      runId: run.id,
      limit: 10,
      now: new Date(now.getTime() + 16 * 60_000)
    });
    assert.equal(completedWithAction.some((row) => row.encryptUid === 'stale'), false);
  } finally {
    await pool.end();
  }
});

test('AgentService recordAction 用真值修复既有空 payload 的联系方式动作(打破补采死循环)', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:repair', bossEncryptJobId: 'enc-repair', jobName: '空值修复岗位' }]
    });
    const run = await agent.createRun({ runKey: 'repair:1', jobKey: 'boss:repair', mode: 'inbox_drain' });
    await pool.query("insert into people (boss_account_id, boss_encrypt_geek_id, name) values (1, 'geek-repair', '修复候选')");
    const jc = await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status)
       select j.id, p.id, 'responded' from jobs j, people p
       where j.job_key = 'boss:repair' and p.boss_encrypt_geek_id = 'geek-repair' returning id`
    );
    const candidateId = jc.rows[0].id;
    const dedupeKey = 'exchange_phone_collected:geek-repair';

    // 第一次:采到空值(页面没返回真号),落一个 payload.value 为空的 collected action。
    const first = await agent.recordAction({
      runId: run.id, candidateId,
      eventId: 'collect-empty', actionType: 'exchange_phone_collected',
      dedupeKey, bossEncryptGeekId: 'geek-repair',
      payload: { value: '', source: 'contact_recovery' }
    });
    assert.equal(first.duplicated, false, '首写非重复');

    // 第二次:同 dedupeKey 补到真值。旧实现 do nothing → 空值永远修不好、每轮重入队;
    // 现在应 do update 覆盖 payload。
    const repair = await agent.recordAction({
      runId: run.id, candidateId,
      eventId: 'collect-real', actionType: 'exchange_phone_collected',
      dedupeKey, bossEncryptGeekId: 'geek-repair',
      payload: { value: '13800001111', source: 'contact_recovery' }
    });
    assert.equal(repair.duplicated, false, '修复空值应返回行(视为已写入,不再当重复吞掉)');

    const stored = await pool.query(
      "select json_extract(payload, '$.value') as value from candidate_actions where job_candidate_id = $1 and dedupe_key = $2",
      [candidateId, dedupeKey]
    );
    assert.equal(stored.rows.length, 1, '仍是同一行,没有插入重复');
    assert.equal(stored.rows[0].value, '13800001111', '空 payload 已被真值修复');

    // 第三次:既有已是真值,再来一次(不同真值)不得覆盖 → 走 do nothing。
    const dup = await agent.recordAction({
      runId: run.id, candidateId,
      eventId: 'collect-again', actionType: 'exchange_phone_collected',
      dedupeKey, bossEncryptGeekId: 'geek-repair',
      payload: { value: '13900002222', source: 'contact_recovery' }
    });
    assert.equal(dup.duplicated, true, '既有非空值的真重复走 do nothing');
    const after = await pool.query(
      "select json_extract(payload, '$.value') as value from candidate_actions where job_candidate_id = $1 and dedupe_key = $2",
      [candidateId, dedupeKey]
    );
    assert.equal(after.rows[0].value, '13800001111', '既有真值不被后续覆盖');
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

test('AgentService 补下载历史简历时 received_at 回退到最早附件日,不跨日漂移到下载日', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  try {
    await jobs.upsertJobsBatch({
      jobs: [{ jobKey: 'boss:backfill', bossEncryptJobId: 'enc-backfill', jobName: '补下载岗位' }]
    });
    const run = await agent.createRun({ runKey: 'backfill:dl', jobKey: 'boss:backfill', mode: 'inbox_drain' });
    await pool.query("insert into people (boss_account_id, boss_encrypt_geek_id, name) values (1, 'geek-backfill', '历史候选')");
    const candidate = await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state, resume_received_at)
       select j.id, p.id, 'resume_received', 'received', null from jobs j, people p
       where j.job_key = 'boss:backfill' and p.boss_encrypt_geek_id = 'geek-backfill'
       returning id`
    );
    // 历史 discovered 附件:收到于 07-10(created_at 显式置早)。
    await pool.query(
      "insert into candidate_attachments (job_candidate_id, file_name, status, created_at) values ($1, '历史.pdf', 'discovered', '2026-07-10T03:00:00.000Z')",
      [candidate.rows[0].id]
    );

    // 五天后(07-15)才补下载。received_at 必须仍归到 07-10,而非搬到 07-15。
    await agent.recordAttachment({
      runId: run.id,
      candidateId: candidate.rows[0].id,
      eventId: 'backfill-dl-1',
      occurredAt: '2026-07-15T09:00:00.000Z',
      jobKey: 'boss:backfill',
      bossEncryptGeekId: 'geek-backfill',
      bossAttachmentId: 'att-backfill',
      fileName: '历史.pdf',
      status: 'downloaded'
    });

    const jc = await pool.query('select resume_state, resume_received_at, resume_downloaded_at from job_candidates where id = $1', [candidate.rows[0].id]);
    assert.equal(jc.rows[0].resume_state, 'downloaded');
    assert.equal(jc.rows[0].resume_received_at, '2026-07-10T03:00:00.000Z', 'received 归到最早附件日,不跨日漂移');
    assert.equal(jc.rows[0].resume_downloaded_at, '2026-07-15T09:00:00.000Z', 'downloaded 仍记补下载当日');
  } finally {
    await pool.end();
  }
});
