const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AccountSafetyService } = require('../src/services/account-safety-service');
const { AgentService } = require('../src/services/agent-service');
const { TocAutomationService } = require('../src/services/toc-automation-service');

function tocConfig(overrides = {}) {
  return {
    bossCdpEndpoint: 'http://127.0.0.1:9223',
    selfUpgradeEnabled: false,
    loginSecurity: { ipRateLimitDisabled: true },
    llmApiBase: 'https://llm.example.com/v1',
    llmApiKey: 'test-key',
    llmModel: 'test-model',
    ...overrides
  };
}

test('POST /api/toc/source/run-once uses seeded default LLM config when env config is empty', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  let sourceStarted = false;
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    sourceLoopService: {
      async run() {
        sourceStarted = true;
        return { ok: true };
      }
    },
    nowProvider: () => new Date('2026-06-02T09:30:00+08:00')
  });
  const app = createApp({
    pool,
    config: tocConfig({ llmApiBase: '', llmApiKey: '', llmModel: '' }),
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const response = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 3 })
      .expect(200);

    assert.equal(response.body.ok, true);
    assert.equal(sourceStarted, true);
  } finally {
    await pool.end();
  }
});


test('POST /api/toc/source/run-once returns actionable error when BOSS login is required', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: tocConfig(),
    services: {
      tocAutomation: {
        async startSourceOnce() { throw new Error('boss_login_required'); }
      },
    }
  });

  try {
    const response = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 3 })
      .expect(409);

    assert.equal(response.body.error, 'boss_login_required');
    assert.match(response.body.message, /BOSS/);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/source/run-once maps BOSS API auth expiry to login-required response', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: tocConfig(),
    services: {
      tocAutomation: {
        async startSourceOnce() { throw new Error('boss_api_auth_expired'); }
      },
    }
  });

  try {
    const response = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 3 })
      .expect(409);

    assert.equal(response.body.error, 'boss_login_required');
    assert.match(response.body.message, /BOSS/);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/source/run-once rejects when another TOC run is active', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  let sourceStarted = false;
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    sourceLoopService: {
      async run() {
        sourceStarted = true;
        return { ok: true };
      }
    },
    nowProvider: () => new Date('2026-06-02T09:30:00+08:00')
  });
  const app = createApp({
    pool,
    config: tocConfig(),
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const active = await agent.createRun({
      runKey: 'source:already-active',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    await agent.markRunStarted({ runId: active.id, occurredAt: '2026-06-02T09:00:00.000Z' });

    const response = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 3 })
      .expect(409);

    assert.equal(response.body.error, 'run_already_active');
    assert.equal(response.body.runId, active.id);
    assert.equal(sourceStarted, false);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/source/run-once triggers the real AgentService source run path in SQLite mode', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  const sourceCalls = [];
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    sourceLoopService: {
      async run(payload) {
        sourceCalls.push(payload);
        return { ok: true, stats: { greeted: payload.targetCount || 1 } };
      }
    },
    nowProvider: () => new Date('2026-06-02T09:30:00+08:00')
  });
  const app = createApp({
    pool,
    config: tocConfig(),
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const response = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 3 })
      .expect(200);

    assert.equal(response.body.ok, true);
    assert.equal(response.body.jobKey, 'boss:job-a');
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].runId, response.body.runId);
    assert.equal(sourceCalls[0].targetCount, 3);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/source/run-once preserves targetCount=0 for safe real-browser smoke', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  const sourceCalls = [];
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    sourceLoopService: {
      async run(payload) {
        sourceCalls.push(payload);
        return { ok: true, stats: { greeted: 0 } };
      }
    },
    nowProvider: () => new Date('2026-06-02T09:30:00+08:00')
  });
  const app = createApp({
    pool,
    config: tocConfig(),
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const response = await request(app)
      .post('/api/toc/source/run-once')
      .send({ targetCount: 0 })
      .expect(200);

    assert.equal(response.body.ok, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 0);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/jobs/sync returns 409 when authBlock gate blocks job sync', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  let receivedManual = null;
  const app = createApp({
    pool,
    config: tocConfig(),
    services: {
      tocAutomation: {
        async startJobSync(payload) {
          receivedManual = payload.manual;
          const error = new Error('boss_auth_blocked');
          error.code = 'boss_auth_blocked';
          error.reason = 'boss_risk_verify_blocked';
          error.blockedUntil = '2026-06-03T00:00:00+08:00';
          throw error;
        }
      },
    }
  });

  try {
    const response = await request(app)
      .post('/api/toc/jobs/sync')
      .send({})
      .expect(409);

    assert.equal(receivedManual, true);
    assert.equal(response.body.error, 'boss_auth_blocked');
    assert.equal(response.body.reason, 'boss_risk_verify_blocked');
    assert.equal(response.body.blockedUntil, '2026-06-03T00:00:00+08:00');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/jobs/sync returns 409 while auto-run is enabled', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: tocConfig(),
    services: {
      tocAutomation: {
        async startJobSync() {
          const error = new Error('job_sync_requires_source_paused');
          error.code = 'job_sync_requires_source_paused';
          error.pauseState = 'running';
          throw error;
        }
      }
    }
  });

  try {
    const response = await request(app)
      .post('/api/toc/jobs/sync')
      .send({})
      .expect(409);

    assert.equal(response.body.error, 'job_sync_requires_source_paused');
    assert.equal(response.body.pauseState, 'running');
    assert.match(response.body.message, /关闭自动寻源/);
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/jobs/sync allows manual sync while auto-run is paused', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("update boss_accounts set pause_state = 'paused', auth_state = 'active', risk_level = 'normal', view_mode = 'normal' where id = 1");
  const accountSafety = new AccountSafetyService({ pool });
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent, accountSafetyService: accountSafety });
  agent.jobService = jobs;
  agent.runJobSync = async ({ runId }) => {
    await agent.recordRunEvent({
      runId,
      eventType: 'jobs_batch_synced',
      stage: 'sync',
      message: 'stubbed sync completed',
      payload: { syncedCount: 0 }
    });
    return { ok: true, jobs: [] };
  };
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    accountSafetyService: accountSafety,
    browserReadiness: { ensureReady: async () => ({ ok: true }) }
  });
  const app = createApp({
    pool,
    config: tocConfig(),
    services: { agent, jobs, tocAutomation: automation, accountSafety }
  });

  try {
    const response = await request(app)
      .post('/api/toc/jobs/sync')
      .send({})
      .expect(200);

    assert.equal(response.body.ok, true);
    assert.equal(response.body.status, 'running');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/jobs/sync starts a SQLite sync run without Postgres now() after auto-run is paused', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("update boss_accounts set pause_state = 'paused' where id = 1");
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  agent.runJobSync = async ({ runId }) => {
    await agent.recordRunEvent({
      runId,
      eventType: 'jobs_batch_synced',
      stage: 'sync',
      message: 'stubbed sync completed',
      payload: { syncedCount: 0 }
    });
    return { ok: true, jobs: [] };
  };
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs
  });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    const response = await request(app)
      .post('/api/toc/jobs/sync')
      .send({})
      .expect(200);

    assert.equal(response.body.ok, true);
    assert.equal(response.body.status, 'running');
    const runId = response.body.runId;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const run = await pool.query('select status, started_at from sourcing_runs where id = $1', [runId]);
    assert.equal(run.rows[0].status, 'completed');
    assert.ok(run.rows[0].started_at);
  } finally {
    await pool.end();
  }
});

test('POST /api/runs/:runId/stop stops a SQLite TOC run without Postgres HR scope', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    sourceLoopService: { async run() { return { ok: true }; } }
  });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: { agent, jobs, tocAutomation: automation }
  });

  try {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-stop', jobKey: 'boss:job-stop', jobName: '停止测试职位' }]
    });
    const run = await agent.createRun({ runKey: 'source:test-stop', jobKey: 'boss:job-stop', mode: 'source' });
    await agent.markRunStarted({ runId: run.id, occurredAt: '2026-06-02T09:30:00.000Z' });

    const response = await request(app)
      .post(`/api/runs/${run.id}/stop`)
      .send({})
      .expect(200);

    assert.equal(response.body.ok, true);
    const row = await pool.query('select status, completed_at from sourcing_runs where id = $1', [run.id]);
    assert.equal(row.rows[0].status, 'stopped');
    assert.ok(row.rows[0].completed_at);
  } finally {
    await pool.end();
  }
});
