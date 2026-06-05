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
