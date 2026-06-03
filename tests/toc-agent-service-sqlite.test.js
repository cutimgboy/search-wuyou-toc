const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { AgentService } = require('../src/services/agent-service');
const { JobService } = require('../src/services/job-service');
const { CandidateService } = require('../src/services/candidate-service');

async function withServices(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobService = new JobService({ pool });
  const agentService = new AgentService({ pool, jobService });
  const candidateService = new CandidateService({ pool });

  await jobService.upsertJobsBatch({
    jobs: [
      {
        bossEncryptJobId: 'job-a',
        jobKey: 'boss:job-a',
        jobName: 'Node.js 工程师',
        city: '上海'
      }
    ]
  });

  try {
    await callback({ pool, jobService, agentService, candidateService });
  } finally {
    await pool.end();
  }
}

test('AgentService SQLite persists the boss-cli callback write chain', async () => {
  await withServices(async ({ agentService, candidateService }) => {
    const run = await agentService.createRun({
      runKey: 'source:boss:job-a:1',
      jobKey: 'boss:job-a',
      mode: 'source'
    });

    assert.equal(run.status, 'pending');

    const candidateWrite = await agentService.upsertCandidate({
      runId: run.id,
      eventId: 'candidate:1',
      occurredAt: '2026-06-02T09:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      name: '张三',
      city: '上海',
      education: '本科',
      experience: '5年',
      school: '复旦大学',
      status: 'discovered',
      metadata: { age: 29, expectCity: '上海' }
    });

    assert.ok(candidateWrite.candidateId);

    const action = await agentService.recordAction({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      eventId: 'action:greet',
      occurredAt: '2026-06-02T09:01:00.000Z',
      actionType: 'greet_sent',
      dedupeKey: 'greet:geek-1',
      payload: { text: '你好' }
    });
    assert.equal(action.duplicated, false);

    const message = await agentService.recordMessage({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      eventId: 'message:inbound',
      occurredAt: '2026-06-02T09:02:00.000Z',
      bossMessageId: 'm-1',
      direction: 'inbound',
      contentText: '可以聊聊'
    });
    assert.equal(message.duplicated, false);

    const attachment = await agentService.recordAttachment({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      eventId: 'attachment:resume',
      occurredAt: '2026-06-02T09:03:00.000Z',
      bossAttachmentId: 'att-1',
      fileName: 'zhangsan.pdf',
      mimeType: 'application/pdf',
      fileSize: 1024,
      sha256: 'sha-1',
      storedPath: '/tmp/zhangsan.pdf',
      status: 'downloaded'
    });
    assert.equal(attachment.alreadyProcessed, false);

    await agentService.completeRun({
      runId: run.id,
      eventId: 'run:complete',
      occurredAt: '2026-06-02T09:04:00.000Z',
      payload: { greeted: 1 }
    });

    assert.equal(await agentService.getRunStatus(run.id), 'completed');

    const detail = await candidateService.getCandidateDetail(candidateWrite.candidateId);
    assert.equal(detail.lifecycle_status, 'resume_downloaded');
    assert.equal(detail.resume_state, 'downloaded');
    assert.equal(detail.resume_path, '/tmp/zhangsan.pdf');
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.actions.length, 1);
    assert.equal(detail.attachments.length, 1);
  });
});

test('AgentService SQLite keeps callback writes idempotent', async () => {
  await withServices(async ({ agentService }) => {
    const run = await agentService.createRun({
      runKey: 'source:boss:job-a:1',
      jobKey: 'boss:job-a',
      mode: 'source'
    });

    const candidateWrite = await agentService.upsertCandidate({
      runId: run.id,
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      name: '张三'
    });

    await agentService.recordMessage({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      bossMessageId: 'm-1',
      direction: 'inbound',
      contentText: '第一条'
    });
    const duplicate = await agentService.recordMessage({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      bossMessageId: 'm-1',
      direction: 'inbound',
      contentText: '第一条'
    });

    assert.equal(duplicate.duplicated, true);
  });
});

test('AgentService SQLite builds deterministic BOSS job context without toB HR tables', async () => {
  await withServices(async ({ agentService }) => {
    const context = await agentService._getJobNanobotContext('boss:job-a');
    assert.equal(context.jobKey, 'boss:job-a');
    assert.equal(context.bossEncryptJobId, 'job-a');
    assert.equal(context.hrAccountId, null);
    assert.equal(context.hrAccountName, '我的 BOSS 账号');
  });
});

test('Express /api/agent callbacks persist to SQLite services', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobService = new JobService({ pool });
  const agentService = new AgentService({ pool, jobService });
  const candidateService = new CandidateService({ pool });
  const app = createApp({
    pool,
    config: {
      agentToken: 'toc-token',
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      jobs: jobService,
      agent: agentService,
      candidates: candidateService,
      licenseService: {
        validate: () => ({ valid: true }),
        getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
        getLicenseProof: () => 'test-proof'
      }
    }
  });

  try {
    await request(app)
      .post('/api/agent/jobs/batch?token=toc-token')
      .send({
        jobs: [
          {
            bossEncryptJobId: 'job-a',
            jobKey: 'boss:job-a',
            jobName: 'Node.js 工程师'
          }
        ]
      })
      .expect(200);

    const runResponse = await request(app)
      .post('/api/agent/runs?token=toc-token')
      .send({
        runKey: 'source:boss:job-a:api',
        jobKey: 'boss:job-a',
        mode: 'source'
      })
      .expect(200);

    const runId = runResponse.body.id;
    assert.ok(runId);

    const candidateResponse = await request(app)
      .post(`/api/agent/runs/${runId}/candidates?token=toc-token`)
      .send({
        jobKey: 'boss:job-a',
        bossEncryptGeekId: 'geek-1',
        name: '张三',
        status: 'discovered',
        metadata: { age: 29 }
      })
      .expect(200);

    await request(app)
      .post(`/api/agent/runs/${runId}/messages?token=toc-token`)
      .send({
        candidateId: candidateResponse.body.candidateId,
        bossMessageId: 'm-1',
        direction: 'inbound',
        contentText: '可以聊聊'
      })
      .expect(200);

    await request(app)
      .post(`/api/agent/runs/${runId}/complete?token=toc-token`)
      .send({ eventId: 'run:complete' })
      .expect(200);

    const detail = await candidateService.getCandidateDetail(candidateResponse.body.candidateId);
    assert.equal(detail.name, '张三');
    assert.equal(detail.lifecycle_status, 'responded');
    assert.equal(await agentService.getRunStatus(runId), 'completed');
  } finally {
    await pool.end();
  }
});

test('AgentService SQLite lists runs and run events for logs page', async () => {
  await withServices(async ({ agentService }) => {
    const run = await agentService.createRun({
      runKey: 'source:boss:job-a:logs',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    await agentService.recordRunEvent({
      runId: run.id,
      eventId: 'event:1',
      eventType: 'source_started',
      stage: 'source',
      message: '开始寻源',
      payload: { jobKey: 'boss:job-a' },
      occurredAt: '2026-06-02T09:00:00.000Z'
    });
    await agentService.completeRun({
      runId: run.id,
      eventId: 'event:complete',
      occurredAt: '2026-06-02T09:01:00.000Z'
    });

    const runs = await agentService.listRuns({ status: 'completed', page: 1, pageSize: 10 });
    assert.equal(runs.pagination.total, 1);
    assert.equal(runs.items[0].job_key, 'boss:job-a');
    assert.equal(runs.items[0].event_count, 2);

    const detail = await agentService.getRun(run.id);
    assert.equal(detail.runKey, 'source:boss:job-a:logs');
    assert.equal(detail.status, 'completed');

    const events = await agentService.listRunEvents(run.id, { afterId: 0, limit: 10 });
    assert.equal(events.items.length, 2);
    assert.equal(events.items[0].eventType, 'source_started');
    assert.deepEqual(JSON.parse(events.items[0].payload), { jobKey: 'boss:job-a' });
  });
});
