const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { CandidateService } = require('../src/services/candidate-service');

function licenseService() {
  return {
    validate: () => ({ valid: true }),
    getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
    getLicenseProof: () => 'test-proof'
  };
}

async function createTocApp({ exportDir } = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  const candidates = new CandidateService({ pool });
  await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-export', jobKey: 'boss:job-export', jobName: '后端工程师' }] });
  const run = await agent.createRun({ runKey: 'source:boss:job-export:1', jobKey: 'boss:job-export', mode: 'source' });
  await agent.upsertCandidate({
    runId: run.id,
    jobKey: 'boss:job-export',
    bossEncryptGeekId: 'geek-export',
    name: '赵六',
    city: '上海',
    phone: '13900000000'
  });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true },
      tocExportDir: exportDir
    },
    services: { agent, jobs, candidates, licenseService: licenseService() }
  });
  return { app, pool };
}

test('POST /api/toc/data/export-xlsx downloads all local candidates as xlsx', async () => {
  const { app, pool } = await createTocApp();
  try {
    const res = await request(app)
      .post('/api/toc/data/export-xlsx')
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);

    assert.match(res.headers['content-type'], /spreadsheetml\.sheet/);
    assert.match(res.headers['content-disposition'], /candidate-list|候选人列表/);
    assert.equal(res.headers['x-candidate-export-count'], '1');
    assert.equal(res.body.subarray(0, 4).toString('binary'), 'PK\u0003\u0004');
    assert.ok(res.body.length > 1024);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/candidates/export-xlsx/save writes a local xlsx without quarantine', async () => {
  const exportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'toc-candidate-export-'));
  const { app, pool } = await createTocApp({ exportDir });
  try {
    const res = await request(app)
      .post('/api/toc/candidates/export-xlsx/save')
      .send({ ids: [1] })
      .expect(200);

    assert.equal(res.body.ok, true);
    assert.equal(res.body.count, 1);
    assert.match(path.basename(res.body.path), /^候选人列表_\d{8}-\d{4}\.xlsx$/);
    assert.equal(path.dirname(res.body.path), exportDir);

    const buffer = await fs.readFile(res.body.path);
    assert.equal(buffer.subarray(0, 4).toString('binary'), 'PK\u0003\u0004');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    assert.equal(workbook.worksheets[0].getRow(2).getCell(1).value, '赵六');

    const attrs = await fs.lstat(res.body.path);
    assert.ok(attrs.size > 1024);
  } finally {
    await pool.end();
    await fs.rm(exportDir, { recursive: true, force: true });
  }
});

test('本地导出(无 ids 全量)按 X-Boss-Account-Id 隔离,不导出他账号候选人', async () => {
  const exportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'toc-export-iso-'));
  const { app, pool } = await createTocApp({ exportDir });
  try {
    // 账号2 + 一名候选人(账号1 已由 harness 灌入「赵六」)
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await pool.query("insert into jobs (id, boss_account_id, job_key, boss_encrypt_job_id, job_name) values (70,2,'boss:jb2','jb2','岗位B')");
    await pool.query("insert into people (id, boss_account_id, boss_encrypt_geek_id, name) values (70,2,'geek-b2','账号二候选人')");
    await pool.query("insert into job_candidates (job_id, person_id, lifecycle_status) values (70,70,'greeted')");

    // 带账号2头、无 ids 的全量导出 → 只含账号2候选人
    const res2 = await request(app)
      .post('/api/toc/candidates/export-xlsx/save')
      .set('X-Boss-Account-Id', '2')
      .send({})
      .expect(200);
    assert.equal(res2.body.count, 1);
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load(await fs.readFile(res2.body.path));
    assert.equal(wb2.worksheets[0].getRow(2).getCell(1).value, '账号二候选人');

    // 默认账号1(无头)无 ids → 只含账号1的赵六(绝不串到账号2)
    const res1 = await request(app)
      .post('/api/toc/candidates/export-xlsx/save')
      .send({})
      .expect(200);
    assert.equal(res1.body.count, 1);
    const wb1 = new ExcelJS.Workbook();
    await wb1.xlsx.load(await fs.readFile(res1.body.path));
    assert.equal(wb1.worksheets[0].getRow(2).getCell(1).value, '赵六');
  } finally {
    await pool.end();
    await fs.rm(exportDir, { recursive: true, force: true });
  }
});

test('运行详情/事件按账号隔离:凭他账号 runId 访问返回 403', async () => {
  const { app, pool } = await createTocApp();
  try {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await pool.query("insert into jobs (id, boss_account_id, job_key, boss_encrypt_job_id, job_name) values (60,2,'boss:jb','jb','岗位B')");
    await pool.query("insert into sourcing_runs (id, run_key, boss_account_id, job_id, mode, status) values (900,'rk-acc2',2,60,'source','completed')");

    // 账号1(默认/无头)访问账号2的 run 详情/事件 → 403
    await request(app).get('/api/runs/900').expect(403);
    await request(app).get('/api/runs/900/events').expect(403);

    // 账号2自己访问 → 放行
    await request(app).get('/api/runs/900').set('X-Boss-Account-Id', '2').expect(200);
    await request(app).get('/api/runs/900/events').set('X-Boss-Account-Id', '2').expect(200);
  } finally {
    await pool.end();
  }
});
