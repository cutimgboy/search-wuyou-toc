const test = require('node:test');
const assert = require('node:assert/strict');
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

async function createTocApp() {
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
      loginSecurity: { ipRateLimitDisabled: true }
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
