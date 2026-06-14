const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { DEFAULT_TOC_LLM_CONFIG } = require('../src/db/toc-sqlite-schema');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');

function licenseService() {
  return {
    validate: () => ({ valid: true }),
    getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
    getLicenseProof: () => 'test-proof'
  };
}

function parseZipEntries(buffer) {
  const eocd = 0x06054b50;
  const central = 0x02014b50;
  const local = 0x04034b50;
  let endOffset = -1;
  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) === eocd) {
      endOffset = offset;
      break;
    }
  }
  assert.notEqual(endOffset, -1, 'zip archive should include end of central directory');
  const totalEntries = buffer.readUInt16LE(endOffset + 10);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  const entries = [];
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), central);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraFieldLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + fileNameLength).toString('utf8');
    assert.equal(buffer.readUInt32LE(localHeaderOffset), local);
    const localFileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraFieldLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localFileNameLength + localExtraFieldLength;
    entries.push({ name, data: buffer.subarray(dataStart, dataStart + compressedSize) });
    offset += 46 + fileNameLength + extraFieldLength + commentLength;
  }
  return entries;
}

async function createTocApp() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-backup', jobKey: 'boss:job-backup', jobName: '后端工程师' }] });
  const run = await agent.createRun({ runKey: 'source:boss:job-backup:1', jobKey: 'boss:job-backup', mode: 'source' });
  await agent.upsertCandidate({ runId: run.id, jobKey: 'boss:job-backup', bossEncryptGeekId: 'geek-backup', name: '王五' });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: { agent, jobs, licenseService: licenseService() }
  });
  return { app, pool };
}

test('POST /api/toc/data/backup downloads a SQLite TOC backup zip without local PIN secrets', async () => {
  const { app, pool } = await createTocApp();
  try {
    await request(app).post('/api/toc/pin/set').send({ pin: '123456' }).expect(200);
    await request(app).patch('/api/toc/settings').send({ nickname: '本机用户' }).expect(200);

    const res = await request(app)
      .post('/api/toc/data/backup')
      .buffer(true)
      .parse((response, callback) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .expect(200);

    assert.equal(res.headers['content-type'], 'application/zip');
    assert.match(res.headers['content-disposition'], /search-boss-toc-backup/);

    const files = Object.fromEntries(parseZipEntries(res.body).map((entry) => [entry.name, entry.data.toString('utf8')]));
    assert.ok(files['manifest.json']);
    assert.ok(files['tables/jobs.json']);
    assert.ok(files['tables/job_candidates.json']);
    assert.ok(files['tables/sourcing_runs.json']);
    assert.ok(files['tables/app_settings.json']);

    const manifest = JSON.parse(files['manifest.json']);
    assert.equal(manifest.mode, 'toc-sqlite');
    assert.ok(manifest.tables.includes('jobs'));

    const jobs = JSON.parse(files['tables/jobs.json']);
    assert.equal(jobs[0].job_name, '后端工程师');

    const settings = JSON.parse(files['tables/app_settings.json']);
    assert.deepEqual(settings, [
      { key: 'data_upload_enabled', value: true },
      { key: 'llm_base_url', value: DEFAULT_TOC_LLM_CONFIG.apiBase },
      { key: 'llm_model', value: DEFAULT_TOC_LLM_CONFIG.model },
      { key: 'nickname', value: '本机用户' }
    ]);
    assert.doesNotMatch(
      files['tables/app_settings.json'],
      /llm_api_key|local_pin_hash|local_pin_salt|123456|ark-f021167a-5abd-4aaa-9a2f-5b0f45e26e6d-a27de/
    );
  } finally {
    await pool.end();
  }
});
