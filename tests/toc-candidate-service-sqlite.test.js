const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { CandidateService } = require('../src/services/candidate-service');
const { JobService } = require('../src/services/job-service');
const { backfillCandidateSourceCache } = require('../src/services/candidate-source-cache');

async function withSeededCandidates(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const candidates = new CandidateService({ pool });

  await jobs.upsertJobsBatch({
    jobs: [
      { bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'Node.js 工程师', city: '上海' },
      { bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '前端工程师', city: '北京' }
    ]
  });
  await pool.query(
    `
      insert into people (
        boss_encrypt_geek_id,
        name,
        city,
        phone,
        phone_collected_at,
        education,
        experience,
        school,
        profile_metadata
      )
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `,
    ['geek-1', '张三', '上海', '13800000000', '2026-06-02T08:00:00.000Z', '本科', '5年', '复旦大学', { age: 29 }]
  );
  await pool.query(
    `
      insert into people (
        boss_encrypt_geek_id,
        name,
        city,
        education,
        experience,
        school,
        profile_metadata
      )
      values ($1, $2, $3, $4, $5, $6, $7)
    `,
    ['geek-2', '李四', '北京', '硕士', '3年', '北京大学', { age: 27 }]
  );
  await pool.query(
    `
      insert into job_candidates (
        job_id,
        person_id,
        lifecycle_status,
        resume_state,
        last_inbound_at,
        workflow_metadata
      )
      select j.id, p.id, $3, $4, $5, $6
      from jobs j, people p
      where j.boss_encrypt_job_id = $1 and p.boss_encrypt_geek_id = $2
    `,
    ['job-a', 'geek-1', 'resume_received', 'downloaded', '2026-06-02T09:00:00.000Z', { ai: { tier: 'A' } }]
  );
  await pool.query(
    `
      insert into job_candidates (
        job_id,
        person_id,
        lifecycle_status,
        resume_state,
        last_outbound_at,
        workflow_metadata
      )
      select j.id, p.id, $3, $4, $5, $6
      from jobs j, people p
      where j.boss_encrypt_job_id = $1 and p.boss_encrypt_geek_id = $2
    `,
    ['job-b', 'geek-2', 'greeted', 'not_requested', '2026-06-01T09:00:00.000Z', {}]
  );

  const first = await pool.query('select id from job_candidates order by id limit 1');
  const candidateId = first.rows[0].id;
  await pool.query(
    'insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at) values ($1, $2, $3, $4, $5)',
    [candidateId, 'exchange_phone_collected', 'phone-geek-1-job-a', { value: '13800000000' }, '2026-06-02T08:00:00.000Z']
  );
  await pool.query(
    'insert into candidate_messages (job_candidate_id, boss_message_id, direction, content_text, sent_at) values ($1, $2, $3, $4, $5)',
    [candidateId, 'm-1', 'inbound', '你好，我有兴趣', '2026-06-02T09:01:00.000Z']
  );
  await pool.query(
    'insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload) values ($1, $2, $3, $4)',
    [candidateId, 'resume_downloaded', 'act-1', { source: 'boss-cli' }]
  );
  await pool.query(
    'insert into candidate_attachments (job_candidate_id, file_name, status, stored_path) values ($1, $2, $3, $4)',
    [candidateId, 'zhangsan.pdf', 'downloaded', '/tmp/zhangsan.pdf']
  );

  try {
    await callback({ pool, candidates, candidateId });
  } finally {
    await pool.end();
  }
}

test('CandidateService SQLite lists candidates with filters and pagination', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    const result = await candidates.listCandidates({
      keyword: '张',
      phoneState: 'collected',
      page: 1,
      pageSize: 10
    });

    assert.equal(result.pagination.total, 1);
    assert.equal(result.items[0].name, '张三');
    assert.equal(result.items[0].age, 29);
    assert.equal(result.items[0].lifecycle_status, 'resume_downloaded');
    assert.deepEqual(JSON.parse(result.items[0].profile_metadata), { age: 29 });
    assert.deepEqual(JSON.parse(result.items[0].workflow_metadata), { ai: { tier: 'A' } });
  });
});

test('CandidateService SQLite derives candidate source type as 主搜/主投/双向/未识别', async () => {
  await withSeededCandidates(async ({ pool, candidates }) => {
    const job = await pool.query("select id from jobs where job_key = 'boss:job-a'");
    const jobId = job.rows[0].id;
    await pool.query(
      "insert into sourcing_runs (id, run_key, job_id, mode, status) values (101, 'run-source', $1, 'source', 'completed')",
      [jobId]
    );
    await pool.query(
      "insert into sourcing_runs (id, run_key, job_id, mode, status) values (102, 'run-inbox', $1, 'inbox_drain', 'completed')",
      [jobId]
    );

    await pool.query("update job_candidates set source_run_id = 101 where id = $1", [1]);
    await pool.query("update job_candidates set source_run_id = 102, workflow_metadata = $2 where id = $1", [2, { source: 'deterministic_followup_loop' }]);

    await pool.query(
      "insert into people (boss_encrypt_geek_id, name, city, profile_metadata) values ('geek-3', '王五', '杭州', '{}')"
    );
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, source_run_id, workflow_metadata)
        select j.id, p.id, 'skipped', 101, '{}'
        from jobs j, people p
        where j.boss_encrypt_job_id = 'job-a' and p.boss_encrypt_geek_id = 'geek-3'
      `
    );
    const both = await pool.query("select id from job_candidates where person_id = (select id from people where boss_encrypt_geek_id = 'geek-3')");
    await pool.query(
      'insert into candidate_messages (job_candidate_id, boss_message_id, direction, content_text, sent_at, raw_payload) values ($1, $2, $3, $4, $5, $6)',
      [both.rows[0].id, 'm-both-1', 'inbound', '我主动投过来了', '2026-06-03T09:01:00.000Z', { source: 'followup_visible_thread_sync' }]
    );
    await pool.query(
      "insert into people (boss_encrypt_geek_id, name, city, profile_metadata) values ('geek-6', '孙八', '苏州', '{}')"
    );
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, source_run_id, workflow_metadata)
        select j.id, p.id, 'greeted', 101, '{}'
        from jobs j, people p
        where j.boss_encrypt_job_id = 'job-a' and p.boss_encrypt_geek_id = 'geek-6'
      `
    );
    const searchGreeted = await pool.query("select id from job_candidates where person_id = (select id from people where boss_encrypt_geek_id = 'geek-6')");
    await pool.query(
      'insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload) values ($1, $2, $3, $4)',
      [searchGreeted.rows[0].id, 'greet_sent', 'greet-geek-6', { source: 'source_loop' }]
    );
    await pool.query(
      'insert into candidate_messages (job_candidate_id, boss_message_id, direction, content_text, sent_at, raw_payload) values ($1, $2, $3, $4, $5, $6)',
      [searchGreeted.rows[0].id, 'm-greeted-1', 'inbound', '收到', '2026-06-05T09:01:00.000Z', { source: 'followup_visible_thread_sync' }]
    );

    await pool.query(
      "insert into people (boss_encrypt_geek_id, name, city, profile_metadata) values ('geek-4', '赵六', '深圳', '{}')"
    );
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, workflow_metadata)
        select j.id, p.id, 'discovered', '{}'
        from jobs j, people p
        where j.boss_encrypt_job_id = 'job-a' and p.boss_encrypt_geek_id = 'geek-4'
      `
    );
    await pool.query(
      "insert into people (boss_encrypt_geek_id, name, city, profile_metadata) values ('geek-5', '钱七', '广州', '{}')"
    );
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, workflow_metadata)
        select j.id, p.id, 'responded', '{}'
        from jobs j, people p
        where j.boss_encrypt_job_id = 'job-a' and p.boss_encrypt_geek_id = 'geek-5'
      `
    );
    const conversationOnlyTouch = await pool.query("select id from job_candidates where person_id = (select id from people where boss_encrypt_geek_id = 'geek-5')");
    await pool.query(
      'insert into candidate_messages (job_candidate_id, boss_message_id, direction, content_text, sent_at, raw_payload) values ($1, $2, $3, $4, $5, $6)',
      [conversationOnlyTouch.rows[0].id, 'm-touch-1', 'inbound', '沟通页同步到的历史消息', '2026-06-04T09:01:00.000Z', { source: 'followup_visible_thread_sync' }]
    );

    await backfillCandidateSourceCache(pool, { force: true });

    const result = await candidates.listCandidates({ page: 1, pageSize: 10 });
    const byName = new Map(result.items.map((item) => [item.name, item]));

    assert.equal(byName.get('张三').candidate_source_type, 'search');
    assert.equal(byName.get('张三').candidate_source_basis, 'source_run');
    assert.equal(byName.get('李四').candidate_source_type, 'inbound');
    assert.equal(byName.get('李四').candidate_source_basis, 'conversation_created');
    assert.equal(byName.get('王五').candidate_source_type, 'both');
    assert.equal(byName.get('王五').candidate_source_basis, 'source_and_conversation');
    assert.equal(byName.get('孙八').candidate_source_type, 'search');
    assert.equal(byName.get('孙八').candidate_source_basis, 'source_run');
    assert.equal(byName.get('赵六').candidate_source_type, 'unknown');
    assert.equal(byName.get('赵六').candidate_source_basis, 'no_source_signal');
    assert.equal(byName.get('钱七').candidate_source_type, 'unknown');
    assert.equal(byName.get('钱七').candidate_source_basis, 'no_source_signal');
  });
});

test('CandidateService SQLite returns detail timeline data', async () => {
  await withSeededCandidates(async ({ candidates, candidateId }) => {
    const detail = await candidates.getCandidateDetail(candidateId);

    assert.equal(detail.name, '张三');
    assert.equal(detail.job_key, 'boss:job-a');
    assert.equal(detail.candidate_source_type, 'unknown');
    assert.equal(detail.candidate_source_basis, 'no_source_signal');
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.messages[0].content_text, '你好，我有兴趣');
    assert.equal(detail.actions.length, 2);
    assert.ok(detail.actions.some((action) => action.action_type === 'resume_downloaded'));
    assert.ok(detail.actions.some((action) => action.action_type === 'exchange_phone_collected'));
    assert.equal(detail.attachments.length, 1);
    assert.equal(detail.attachments[0].file_name, 'zhangsan.pdf');
  });
});

test('CandidateService SQLite lists candidates for Excel export', async () => {
  await withSeededCandidates(async ({ pool, candidates, candidateId }) => {
    await pool.query(
      'insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at) values ($1, $2, $3, $4, $5)',
      [candidateId, 'exchange_wechat_collected', 'wechat-geek-1-job-a', { value: 'zhangsan01' }, '2026-06-02T08:30:00.000Z']
    );

    const ids = await candidates.listCandidateIds({ page: 1, pageSize: 20 });
    const records = await candidates.listCandidatesForExport({ candidateIds: ids.ids });

    assert.equal(records.length, 2);
    assert.equal(records[0].name, '张三');
    assert.equal(records[0].job_name, 'Node.js 工程师');
    assert.equal(records[0].age, 29);
    assert.equal(records[0].phone_collected_at, '2026-06-02T08:00:00.000Z');
    assert.equal(records[0].wechat_collected_at, '2026-06-02T08:30:00.000Z');
    assert.equal(records[0].resume_state, 'downloaded');
    assert.equal(records[0].candidate_source_type, 'unknown');
    assert.equal(records[0].candidate_source_basis, 'no_source_signal');
    assert.equal(records[1].name, '李四');

    const reversed = await candidates.listCandidatesForExport({ candidateIds: ids.ids.slice().reverse() });
    assert.deepEqual(reversed.map((row) => row.name), ['李四', '张三']);
  });
});

test('CandidateService SQLite scopes collected contact to the communicated job candidate', async () => {
  await withSeededCandidates(async ({ pool, candidates }) => {
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, workflow_metadata)
        select j.id, p.id, 'discovered', '{}'
        from jobs j, people p
        where j.boss_encrypt_job_id = 'job-b' and p.boss_encrypt_geek_id = 'geek-1'
      `
    );

    const result = await candidates.listCandidates({ keyword: '张', page: 1, pageSize: 10 });
    assert.equal(result.pagination.total, 2);
    const byJob = new Map(result.items.map((row) => [row.job_name, row]));
    assert.equal(byJob.get('Node.js 工程师').phone, '13800000000');
    assert.equal(byJob.get('前端工程师').phone, null);

    const collected = await candidates.listCandidates({ keyword: '张', phoneState: 'collected', page: 1, pageSize: 10 });
    assert.equal(collected.pagination.total, 1);
    assert.equal(collected.items[0].job_name, 'Node.js 工程师');

    const notCollected = await candidates.listCandidates({ keyword: '张', phoneState: 'not_collected', page: 1, pageSize: 10 });
    assert.equal(notCollected.pagination.total, 1);
    assert.equal(notCollected.items[0].job_name, '前端工程师');
  });
});

test('CandidateService SQLite lists resume bundle candidates from downloaded attachments', async () => {
  await withSeededCandidates(async ({ candidates, candidateId }) => {
    const records = await candidates.listResumeBundleCandidates({ candidateIds: [candidateId] });

    assert.equal(records.length, 1);
    assert.equal(records[0].id, candidateId);
    assert.equal(records[0].name, '张三');
    assert.equal(records[0].job_name, 'Node.js 工程师');
    assert.equal(records[0].resume_path, '/tmp/zhangsan.pdf');
  });
});

test('CandidateService SQLite resume bundle 排除 guard_status=unsuitable 的候选人', async () => {
  await withSeededCandidates(async ({ pool, candidates, candidateId }) => {
    const before = await candidates.listResumeBundleCandidates({ candidateIds: [candidateId] });
    assert.equal(before.length, 1);

    await pool.query('update job_candidates set guard_status = $2 where id = $1', [candidateId, 'unsuitable']);
    const after = await candidates.listResumeBundleCandidates({ candidateIds: [candidateId] });
    assert.equal(after.length, 0, '不合适候选人不进入 HR 批量简历下载');
  });
});

// ── 以下行为用例承接 auth.test 已删除的 CandidateService PG-SQL 形状断言 ──
// (此前断言 PG 片段如 profile_metadata->>'age'、nullif(btrim(p.phone)..) 、any($1::int[]);
//  PG 移除后改为对真 SqlitePool 断言过滤「结果」,语义等价且保真度更高。)

test('CandidateService SQLite 按 wechat 采集状态过滤', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    // 两位候选人都没有 wechat
    const notCollected = await candidates.listCandidates({ wechatState: 'not_collected', page: 1, pageSize: 10 });
    assert.equal(notCollected.pagination.total, 2);
    const collected = await candidates.listCandidates({ wechatState: 'collected', page: 1, pageSize: 10 });
    assert.equal(collected.pagination.total, 0);
  });
});

test('CandidateService SQLite phone+wechat 联合采集状态过滤', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    // 张三:phone 已采集、wechat 未采集 → 命中;李四:phone 未采集 → 不命中
    const result = await candidates.listCandidates({
      phoneState: 'collected', wechatState: 'not_collected', page: 1, pageSize: 10
    });
    assert.equal(result.pagination.total, 1);
    assert.equal(result.items[0].name, '张三');
  });
});

test('CandidateService SQLite listCandidateIds 仅返回 id 列表且与 listCandidates 过滤一致', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    const full = await candidates.listCandidates({ phoneState: 'collected', page: 1, pageSize: 50 });
    const idOnly = await candidates.listCandidateIds({ phoneState: 'collected' });
    assert.equal(idOnly.total, full.pagination.total);
    assert.deepEqual(idOnly.ids, full.items.map((r) => Number(r.id)));
    assert.ok(idOnly.ids.every((id) => Number.isInteger(id)), '仅 id 整数列表');
  });
});

test('CandidateService SQLite listCandidatesForExport 空 ID 列表直接返回 [] 不查库', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    const rows = await candidates.listCandidatesForExport({ candidateIds: [] });
    assert.deepEqual(rows, []);
  });
});

test('CandidateService SQLite 按活动时间 dateFrom 过滤', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    // 张三 last_inbound_at = 2026-06-02
    const incl = await candidates.listCandidates({ dateFrom: '2026-06-02', page: 1, pageSize: 50 });
    assert.ok(incl.items.some((r) => r.name === '张三'), '06-02 起应含张三');
    const excl = await candidates.listCandidates({ dateFrom: '2026-06-03', page: 1, pageSize: 50 });
    assert.ok(!excl.items.some((r) => r.name === '张三'), '06-03 起应不含张三');
  });
});

test('CandidateService SQLite 入库日期筛选和日报按上海自然日统计', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const candidates = new CandidateService({ pool });
  try {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-tz', jobKey: 'boss:job-tz', jobName: '时区岗位' }]
    });
    await pool.query(
      "insert into people (boss_encrypt_geek_id, name, profile_metadata) values ('geek-tz', '时区候选人', '{}')"
    );
    await pool.query(
      `insert into job_candidates (job_id, person_id, lifecycle_status, created_at, updated_at)
       select j.id, p.id, 'greeted', '2026-06-09 16:30:00', '2026-06-09 16:30:00'
       from jobs j, people p
       where j.boss_encrypt_job_id = 'job-tz' and p.boss_encrypt_geek_id = 'geek-tz'`
    );
    // needsFollowup 口径修正(home-workbench 契约 A1):按「今日 greet_sent 且未进回复态」计,
    // 不再按建档日计 —— 补一条同样跨 UTC/上海日界的 greet_sent 流水,保住本测试的时区断言意图。
    await pool.query(
      `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
       select jc.id, 'greet_sent', 'tz:greet', '{}', '2026-06-09 16:31:00'
       from job_candidates jc`
    );

    const localDay = await candidates.listCandidates({ dateField: 'created_at', dateFrom: '2026-06-10', dateTo: '2026-06-10' });
    assert.equal(localDay.pagination.total, 1);
    const utcDay = await candidates.listCandidates({ dateField: 'created_at', dateFrom: '2026-06-09', dateTo: '2026-06-09' });
    assert.equal(utcDay.pagination.total, 0);

    const report = await candidates.getDailyReportStats({ date: '2026-06-10' });
    assert.equal(report.newCandidates, 1);
    assert.equal(report.needsFollowup, 1);
    // UTC 日(2026-06-09)不应见到该 greet(上海日界),同时账本口径分子同源可见
    const reportUtcDay = await candidates.getDailyReportStats({ date: '2026-06-09' });
    assert.equal(reportUtcDay.needsFollowup, 0);
    assert.equal(report.usedLedger, 1);
  } finally {
    await pool.end();
  }
});

test('CandidateService SQLite isolates candidates per boss account (same geek stored twice)', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const candidates = new CandidateService({ pool });
  try {
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");

    // 两账号各存一份同 job_key、同 geek 的候选
    await jobs.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [{ bossEncryptJobId: 'job-shared', jobKey: 'boss:job-shared', jobName: '账号1岗位', city: '上海' }]
    });
    await jobs.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ bossEncryptJobId: 'job-shared', jobKey: 'boss:job-shared', jobName: '账号2岗位', city: '北京' }]
    });

    // people 复合唯一 (boss_account_id, boss_encrypt_geek_id):同 geek 两账号各存一份
    await pool.query(
      'insert into people (boss_account_id, boss_encrypt_geek_id, name, city) values ($1,$2,$3,$4)',
      [1, 'geek-shared', '账号1看到的张三', '上海']
    );
    await pool.query(
      'insert into people (boss_account_id, boss_encrypt_geek_id, name, city) values ($1,$2,$3,$4)',
      [2, 'geek-shared', '账号2看到的张三', '北京']
    );

    for (const accountId of [1, 2]) {
      await pool.query(
        `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state)
         select j.id, p.id, 'greeted', 'not_requested'
         from jobs j, people p
         where j.boss_encrypt_job_id = 'job-shared' and j.boss_account_id = $1
           and p.boss_encrypt_geek_id = 'geek-shared' and p.boss_account_id = $1`,
        [accountId]
      );
    }

    // 两行 people、两行 job_candidates 各自独立
    const peopleCount = await pool.query('select count(*) as c from people');
    const jcCount = await pool.query('select count(*) as c from job_candidates');
    assert.equal(Number(peopleCount.rows[0].c), 2);
    assert.equal(Number(jcCount.rows[0].c), 2);

    // listCandidates 按账号隔离:各只见自己那份
    const list1 = await candidates.listCandidates({ bossAccountId: 1, page: 1, pageSize: 50 });
    const list2 = await candidates.listCandidates({ bossAccountId: 2, page: 1, pageSize: 50 });
    assert.equal(list1.pagination.total, 1);
    assert.equal(list2.pagination.total, 1);
    assert.equal(list1.items[0].name, '账号1看到的张三');
    assert.equal(list2.items[0].name, '账号2看到的张三');
  } finally {
    await pool.end();
  }
});

test('job_candidates guard_status 更新对 SQLite 合法(candidates.routes current_timestamp 方言回归网)', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await pool.query("insert into people (boss_encrypt_geek_id, name) values ('g1', '候选人甲')");
    await pool.query("insert into jobs (job_key, boss_encrypt_job_id, job_name) values ('boss:j1', 'enc-j1', '岗位')");
    await pool.query('insert into job_candidates (id, job_id, person_id) values (1, 1, 1)');

    // 与 candidates.routes 一致的 guard 更新 SQL —— 原 now() 在 SQLite 会 no such function: now
    const r = await pool.query(
      'update job_candidates set guard_status = $2, updated_at = current_timestamp where id = $1',
      [1, 'unfit']
    );
    assert.equal(r.rowCount, 1);
    const row = await pool.query('select guard_status, updated_at from job_candidates where id = 1');
    assert.equal(row.rows[0].guard_status, 'unfit');
    assert.ok(row.rows[0].updated_at, 'updated_at 应由 current_timestamp 落值');
  } finally {
    await pool.end();
  }
});

test('CandidateService SQLite 日报「获取简历」按收到口径统计:下载失败/跨日补下不漏计不重计', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  const candidates = new CandidateService({ pool });
  try {
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-r', jobKey: 'boss:job-r', jobName: '简历岗位' }]
    });
    await jobs.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ bossEncryptJobId: 'job-r2', jobKey: 'boss:job-r2', jobName: '账号2岗位' }]
    });

    const seed = async ({ geek, name, accountId = 1, encJob = 'job-r', resumeState, receivedAt, attachment }) => {
      await pool.query(
        'insert into people (boss_account_id, boss_encrypt_geek_id, name) values ($1, $2, $3)',
        [accountId, geek, name]
      );
      await pool.query(
        `insert into job_candidates (job_id, person_id, lifecycle_status, resume_state, resume_received_at)
         select j.id, p.id, $3, $4, $5
         from jobs j, people p
         where j.boss_encrypt_job_id = $1 and j.boss_account_id = $6
           and p.boss_encrypt_geek_id = $2 and p.boss_account_id = $6`,
        [encJob, geek, resumeState === 'downloaded' ? 'resume_downloaded' : 'resume_received', resumeState, receivedAt, accountId]
      );
      if (attachment) {
        await pool.query(
          `insert into candidate_attachments (job_candidate_id, boss_attachment_id, status, downloaded_at, created_at)
           select jc.id, $2, $3, $4, $5
           from job_candidates jc join people p on p.id = jc.person_id
           where p.boss_encrypt_geek_id = $1 and p.boss_account_id = $6`,
          [geek, `att-${geek}`, attachment.status, attachment.downloadedAt || null, attachment.createdAt || receivedAt, accountId]
        );
      }
    };

    // 2026-07-14(上海):3 份收到当天即下载成功(其一压上海日界:UTC 07-13 18:30 = 上海 07-14 02:30)
    await seed({ geek: 'g-ok1', name: '田越胜', resumeState: 'downloaded', receivedAt: '2026-07-14T03:10:00.000Z',
      attachment: { status: 'downloaded', downloadedAt: '2026-07-14T03:11:00.000Z' } });
    await seed({ geek: 'g-ok2', name: '陈思帆', resumeState: 'downloaded', receivedAt: '2026-07-14T04:20:00.000Z',
      attachment: { status: 'downloaded', downloadedAt: '2026-07-14T04:21:00.000Z' } });
    await seed({ geek: 'g-ok3', name: '罗洪志', resumeState: 'downloaded', receivedAt: '2026-07-13T18:30:00.000Z',
      attachment: { status: 'downloaded', downloadedAt: '2026-07-13T18:31:00.000Z' } });
    // 张小军:附件已出现(discovered、resume_received_at 已冻结)但 PDF 下载被打断
    await seed({ geek: 'g-zxj', name: '张小军', resumeState: 'received', receivedAt: '2026-07-14T05:32:00.000Z',
      attachment: { status: 'discovered' } });
    // 跨日补下:07-12 收到,07-15 才补下载成功 → 归属收到日 07-12,不混入 07-14/07-15
    await seed({ geek: 'g-late', name: '跨日补下', resumeState: 'downloaded', receivedAt: '2026-07-12T04:00:00.000Z',
      attachment: { status: 'downloaded', downloadedAt: '2026-07-15T04:00:00.000Z' } });
    // 同一候选人同日有两条 downloaded 附件时,落地口径仍按候选人数统计。
    await pool.query(
      `insert into candidate_attachments (job_candidate_id, boss_attachment_id, status, downloaded_at, created_at)
       select jc.id, 'att-g-ok1-v2', 'downloaded', '2026-07-14T07:00:00.000Z', '2026-07-14T07:00:00.000Z'
         from job_candidates jc join people p on p.id = jc.person_id
        where p.boss_encrypt_geek_id = 'g-ok1' and p.boss_account_id = 1`
    );
    // 账号隔离:账号2 当天也收到 1 份
    await seed({ geek: 'g-a2', name: '账号2候选', accountId: 2, encJob: 'job-r2', resumeState: 'received',
      receivedAt: '2026-07-14T06:00:00.000Z', attachment: { status: 'discovered' } });

    const day14 = await candidates.getDailyReportStats({ date: '2026-07-14' });
    assert.equal(day14.resumes, 4, '07-14 收到 4 份(含下载失败的张小军),补下何时成功不影响归日');
    assert.equal(day14.resumesDownloaded, 3, '07-14 实际落地 PDF 3 份(真实下载口径,不伪装 downloaded)');

    const day12 = await candidates.getDailyReportStats({ date: '2026-07-12' });
    assert.equal(day12.resumes, 1, '跨日补下归属收到日 07-12');
    const day15 = await candidates.getDailyReportStats({ date: '2026-07-15' });
    assert.equal(day15.resumes, 0, '07-15 无新收到,补下成功不得重计');
    assert.equal(day15.resumesDownloaded, 1, '07-15 落地口径如实记录当天真实下载动作');

    const day14Acc2 = await candidates.getDailyReportStats({ date: '2026-07-14', bossAccountId: 2 });
    assert.equal(day14Acc2.resumes, 1, '账号隔离:账号2 只见自己 1 份');
  } finally {
    await pool.end();
  }
});
