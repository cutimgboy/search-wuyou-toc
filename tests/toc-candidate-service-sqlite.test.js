const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { CandidateService } = require('../src/services/candidate-service');
const { JobService } = require('../src/services/job-service');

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
    assert.equal(result.items[0].lifecycle_status, 'resume_received');
    assert.deepEqual(JSON.parse(result.items[0].profile_metadata), { age: 29 });
    assert.deepEqual(JSON.parse(result.items[0].workflow_metadata), { ai: { tier: 'A' } });
  });
});

test('CandidateService SQLite returns detail timeline data', async () => {
  await withSeededCandidates(async ({ candidates, candidateId }) => {
    const detail = await candidates.getCandidateDetail(candidateId);

    assert.equal(detail.name, '张三');
    assert.equal(detail.job_key, 'boss:job-a');
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.messages[0].content_text, '你好，我有兴趣');
    assert.equal(detail.actions.length, 1);
    assert.equal(detail.attachments.length, 1);
    assert.equal(detail.attachments[0].file_name, 'zhangsan.pdf');
  });
});

test('CandidateService SQLite lists candidates for Excel export', async () => {
  await withSeededCandidates(async ({ candidates }) => {
    const ids = await candidates.listCandidateIds({ page: 1, pageSize: 20 });
    const records = await candidates.listCandidatesForExport({ candidateIds: ids.ids });

    assert.equal(records.length, 2);
    assert.equal(records[0].name, '张三');
    assert.equal(records[0].job_name, 'Node.js 工程师');
    assert.equal(records[0].age, 29);
    assert.equal(records[0].resume_state, 'downloaded');
    assert.equal(records[1].name, '李四');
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
