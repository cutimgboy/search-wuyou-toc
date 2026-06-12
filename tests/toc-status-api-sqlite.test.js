const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { DEFAULT_TOC_LLM_CONFIG } = require('../src/db/toc-sqlite-schema');
const { JobService } = require('../src/services/job-service');
const { CandidateService } = require('../src/services/candidate-service');
const { AgentService } = require('../src/services/agent-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');

function licenseService() {
  return {
    validate: () => ({ valid: true }),
    getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
    getLicenseProof: () => 'test-proof'
  };
}

async function createTocApp(extraServices = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  const candidates = new CandidateService({ pool });
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-status', jobKey: 'boss:job-status', jobName: '后端工程师' }] });
  const run = await agent.createRun({ runKey: 'source:boss:job-status:1', jobKey: 'boss:job-status', mode: 'source' });
  await agent.upsertCandidate({ runId: run.id, jobKey: 'boss:job-status', bossEncryptGeekId: 'geek-status', name: '李四' });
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
    services: { agent, jobs, candidates, plan, runtimeState, licenseService: licenseService(), ...extraServices }
  });
  return { app, pool };
}

test('GET /api/toc/status returns single-user SQLite app status', async () => {
  const { app, pool } = await createTocApp();
  try {
    const res = await request(app).get('/api/toc/status').expect(200);
    assert.equal(res.body.mode, 'toc-sqlite');
    assert.equal(res.body.bossAccount.id, 1);
    assert.equal(res.body.browserInstance.id, 1);
    assert.equal(res.body.browserInstance.cdp_endpoint, 'http://127.0.0.1:9223');
    assert.equal(res.body.runtime.pause_state, 'running');
    assert.deepEqual(res.body.counts, { jobs: 1, candidates: 1, planSlots: 1, runs: 1 });
    assert.equal(res.body.settings.llm_base_url, DEFAULT_TOC_LLM_CONFIG.apiBase);
    assert.equal(res.body.settings.llm_model, DEFAULT_TOC_LLM_CONFIG.model);
    assert.equal(res.body.settings.llm_api_key, undefined);
  } finally {
    await pool.end();
  }
});

test('PATCH /api/toc/settings upserts local app_settings values', async () => {
  const { app, pool } = await createTocApp();
  try {
    await request(app)
      .patch('/api/toc/settings')
      .send({ llm_provider: 'openai-compatible', daily_limit: 25, safe_mode: true })
      .expect(200);

    const res = await request(app).get('/api/toc/status').expect(200);
    assert.equal(res.body.settings.llm_provider, 'openai-compatible');
    assert.equal(res.body.settings.daily_limit, 25);
    assert.equal(res.body.settings.safe_mode, true);
    assert.equal(res.body.settings.llm_base_url, DEFAULT_TOC_LLM_CONFIG.apiBase);
    assert.equal(res.body.settings.llm_model, DEFAULT_TOC_LLM_CONFIG.model);
    assert.equal(res.body.settings.llm_api_key, undefined);
  } finally {
    await pool.end();
  }
});


test('PATCH /api/jobs/:bossEncryptJobId/sourcing-customization persists follow-up actions in SQLite', async () => {
  const { app, pool } = await createTocApp();
  try {
    const jobs = await pool.query('select boss_encrypt_job_id from jobs order by id limit 1');
    const bossJobId = jobs.rows[0].boss_encrypt_job_id;

    await request(app)
      .patch(`/api/jobs/${encodeURIComponent(bossJobId)}/sourcing-customization`)
      .send({ sourcingCustomization: { interactionTypes: ['request_resume', 'exchange_phone'] } })
      .expect(200);

    const detail = await request(app)
      .get(`/api/jobs/${encodeURIComponent(bossJobId)}`)
      .expect(200);
    assert.deepEqual(JSON.parse(detail.body.item.sourcing_customization), {
      interactionTypes: ['request_resume', 'exchange_phone']
    });
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/inbox-drain/run-once defaults manual processing to 3 threads', async () => {
  let captured = null;
  const { app, pool } = await createTocApp({
    tocAutomation: {
      async startInboxDrainOnce(payload) {
        captured = payload;
        return { ok: true, runId: 77, status: 'running', finished: Promise.resolve({ ok: true }) };
      }
    }
  });
  try {
    const res = await request(app)
      .post('/api/toc/inbox-drain/run-once')
      .send({})
      .expect(200);

    assert.equal(res.body.runId, 77);
    assert.equal(captured.reason, 'manual');
    assert.equal(captured.maxThreads, 3);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/inbox-drain/run-once reads saved manual processing limit', async () => {
  let captured = null;
  const { app, pool } = await createTocApp({
    tocAutomation: {
      async startInboxDrainOnce(payload) {
        captured = payload;
        return { ok: true, runId: 78, status: 'running', finished: Promise.resolve({ ok: true }) };
      }
    }
  });
  try {
    await request(app)
      .patch('/api/toc/settings')
      .send({ manual_inbox_drain_limit: 9 })
      .expect(200);

    await request(app)
      .post('/api/toc/inbox-drain/run-once')
      .send({})
      .expect(200);

    assert.equal(captured.maxThreads, 9);
  } finally {
    await pool.end();
  }
});

test('TOC upload settings expose only the user upload switch and encrypt hidden push tokens', async () => {
  const { createSecureSettingsCodec, isEncryptedSettingValue } = require('../src/services/secure-settings-codec');
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: licenseService(),
      settingsCodec: createSecureSettingsCodec({ secret: 'local-upload-secret' })
    }
  });

  try {
    const patched = await request(app)
      .patch('/api/toc/settings')
      .send({
        data_upload_enabled: true,
        compute_use_push_api_base: 'https://compute.example.com',
        compute_use_push_authorization: 'compute-token',
        portal_ingest_push_api_base: 'https://portal.example.com',
        portal_ingest_push_authorization: 'portal-token'
      })
      .expect(200);

    assert.equal(patched.body.settings.data_upload_enabled, true);
    assert.equal(patched.body.settings.compute_use_push_api_base, undefined);
    assert.equal(patched.body.settings.compute_use_push_authorization, undefined);
    assert.equal(patched.body.settings.portal_ingest_push_api_base, undefined);
    assert.equal(patched.body.settings.portal_ingest_push_authorization, undefined);

    const rows = await pool.query(
      "select key, value from app_settings where key in ('compute_use_push_authorization','portal_ingest_push_authorization') order by key asc"
    );
    assert.deepEqual(rows.rows.map((row) => row.key), [
      'compute_use_push_authorization',
      'portal_ingest_push_authorization'
    ]);
    assert.equal(isEncryptedSettingValue(JSON.parse(rows.rows[0].value)), true);
    assert.equal(isEncryptedSettingValue(JSON.parse(rows.rows[1].value)), true);
    assert.doesNotMatch(JSON.stringify(rows.rows), /compute-token|portal-token/);
  } finally {
    await pool.end();
  }
});
