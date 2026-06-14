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
