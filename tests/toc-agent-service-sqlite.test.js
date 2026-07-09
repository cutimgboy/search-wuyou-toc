const test = require('node:test');
const assert = require('node:assert/strict');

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
    assert.equal(detail.candidate_source_type, 'search');
    assert.equal(detail.candidate_source_basis, 'source_run');
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.actions.length, 1);
    assert.equal(detail.attachments.length, 1);
  });
});

test('AgentService SQLite maintains candidate source cache without list-time event scans', async () => {
  await withServices(async ({ agentService, candidateService }) => {
    const sourceRun = await agentService.createRun({
      runKey: 'source:boss:job-a:cache',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const candidateWrite = await agentService.upsertCandidate({
      runId: sourceRun.id,
      eventId: 'candidate:cache:source',
      occurredAt: '2026-06-02T09:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-cache-1',
      name: '缓存候选人',
      status: 'discovered'
    });

    let detail = await candidateService.getCandidateDetail(candidateWrite.candidateId);
    assert.equal(detail.candidate_source_type, 'search');
    assert.equal(detail.candidate_source_basis, 'source_run');

    const followRun = await agentService.createRun({
      runKey: 'followup:boss:job-a:cache',
      jobKey: 'boss:job-a',
      mode: 'followup'
    });
    await agentService.recordMessage({
      runId: followRun.id,
      candidateId: candidateWrite.candidateId,
      eventId: 'message:cache:followup',
      occurredAt: '2026-06-02T09:05:00.000Z',
      bossMessageId: 'cache-m-1',
      direction: 'inbound',
      contentText: '我主动投递后又回复了',
      rawPayload: { source: 'followup_visible_thread_sync' }
    });

    detail = await candidateService.getCandidateDetail(candidateWrite.candidateId);
    assert.equal(detail.candidate_source_type, 'both');
    assert.equal(detail.candidate_source_basis, 'source_and_conversation');
  });
});

test('AgentService SQLite updates latest activity for outbound replies', async () => {
  await withServices(async ({ pool, agentService, candidateService }) => {
    const run = await agentService.createRun({
      runKey: 'inbox-activity-reply',
      jobKey: 'boss:job-a',
      mode: 'inbox_drain'
    });
    const candidateWrite = await agentService.upsertCandidate({
      runId: run.id,
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-activity-reply',
      name: '回复候选人'
    });

    await agentService.recordMessage({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      bossMessageId: 'activity-inbound-1',
      direction: 'inbound',
      occurredAt: '2026-06-01T09:00:00.000Z',
      contentText: '我有兴趣'
    });
    await agentService.recordMessage({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      bossMessageId: 'activity-outbound-1',
      direction: 'outbound',
      occurredAt: '2026-06-02T09:10:00.000Z',
      contentText: '您好，方便发我一份简历吗？'
    });

    const state = await pool.query(
      'select last_inbound_at, last_outbound_at from job_candidates where id = $1',
      [candidateWrite.candidateId]
    );
    assert.equal(state.rows[0].last_inbound_at, '2026-06-01T09:00:00.000Z');
    assert.equal(state.rows[0].last_outbound_at, '2026-06-02T09:10:00.000Z');

    const list = await candidateService.listCandidates({ keyword: '回复候选人', page: 1, pageSize: 10 });
    assert.equal(list.items[0].last_activity_at, '2026-06-02T09:10:00.000Z');
    const filtered = await candidateService.listCandidates({ keyword: '回复候选人', dateFrom: '2026-06-02', page: 1, pageSize: 10 });
    assert.equal(filtered.pagination.total, 1);
  });
});

test('AgentService SQLite updates latest activity for BOSS exchange interactions', async () => {
  await withServices(async ({ pool, agentService, candidateService }) => {
    const run = await agentService.createRun({
      runKey: 'inbox-activity-exchange',
      jobKey: 'boss:job-a',
      mode: 'inbox_drain'
    });
    const candidateWrite = await agentService.upsertCandidate({
      runId: run.id,
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-activity-exchange',
      name: '交互候选人'
    });

    await agentService.recordMessage({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      bossMessageId: 'exchange-inbound-1',
      direction: 'inbound',
      occurredAt: '2026-06-02T09:00:00.000Z',
      contentText: '可以'
    });
    // 发起换微信协议在生产里 record 为 exchange_wechat_sent(归 outbound 活跃)。
    await agentService.recordAction({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      actionType: 'exchange_wechat_sent',
      dedupeKey: 'exchange-wechat-sent:activity',
      occurredAt: '2026-06-02T09:10:00.000Z',
      payload: { source: 'deterministic_loop' }
    });
    const stateAfterExchangeSent = await pool.query(
      'select last_inbound_at, last_outbound_at from job_candidates where id = $1',
      [candidateWrite.candidateId]
    );
    assert.equal(stateAfterExchangeSent.rows[0].last_inbound_at, '2026-06-02T09:00:00.000Z');
    assert.equal(stateAfterExchangeSent.rows[0].last_outbound_at, '2026-06-02T09:10:00.000Z');

    // 采集到微信在生产里 record 为 exchange_wechat_collected(归 inbound 活跃)。
    await agentService.recordAction({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      actionType: 'exchange_wechat_collected',
      dedupeKey: 'exchange-wechat:activity',
      occurredAt: '2026-06-02T09:20:00.000Z',
      payload: { source: 'deterministic_loop' }
    });
    // 发引导图(followup_image_sent)归 outbound 活跃。
    await agentService.recordAction({
      runId: run.id,
      candidateId: candidateWrite.candidateId,
      actionType: 'followup_image_sent',
      dedupeKey: 'followup-image:activity',
      occurredAt: '2026-06-02T09:30:00.000Z',
      payload: { source: 'deterministic_loop' }
    });

    const state = await pool.query(
      'select last_inbound_at, last_outbound_at from job_candidates where id = $1',
      [candidateWrite.candidateId]
    );
    assert.equal(state.rows[0].last_inbound_at, '2026-06-02T09:20:00.000Z');
    assert.equal(state.rows[0].last_outbound_at, '2026-06-02T09:30:00.000Z');

    const list = await candidateService.listCandidates({ keyword: '交互候选人', page: 1, pageSize: 10 });
    assert.equal(list.items[0].last_activity_at, '2026-06-02T09:30:00.000Z');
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

test('AgentService SQLite builds deterministic BOSS job context without legacy HR tables', async () => {
  await withServices(async ({ agentService }) => {
    const context = await agentService.getJobAutomationContext('boss:job-a');
    assert.equal(context.jobKey, 'boss:job-a');
    assert.equal(context.bossEncryptJobId, 'job-a');
    assert.equal(context.hrAccountId, null);
    assert.equal(context.hrAccountName, '我的 BOSS 账号');
  });
});

test('AgentService SQLite parses job filter JSON before building source loop context', async () => {
  await withServices(async ({ pool, jobService, agentService }) => {
    await jobService.updateJobRecommendFilters('job-a', {
      degree: ['本科'],
      experience: ['3-5年'],
      ageMin: 24,
      ageMax: 35,
      expectCityWhitelist: ['上海']
    });
    await pool.query(
      `
        update jobs
        set tag_filters = $2,
            resume_keyword_filters = $3,
            ai_filter_config = $4
        where boss_encrypt_job_id = $1
      `,
      [
        'job-a',
        { exclude_age_above: 40 },
        { exclude_resume_text_keywords: ['应届生'] },
        { enabled: true, criteria: '淘汰转行候选人' }
      ]
    );

    const context = await agentService.getJobAutomationContext('boss:job-a');

    assert.deepEqual(context.recommendFilters, {
      degree: ['本科'],
      experience: ['3-5年'],
      ageMin: 24,
      ageMax: 35,
      expectCityWhitelist: ['上海']
    });
    assert.deepEqual(context.tagFilters, { exclude_age_above: 40 });
    assert.deepEqual(context.resumeKeywordFilters, { exclude_resume_text_keywords: ['应届生'] });
    assert.deepEqual(context.aiFilterConfig, { enabled: true, criteria: '淘汰转行候选人' });
  });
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

test('AgentService SQLite listRuns filters by Shanghai natural day', async () => {
  await withServices(async ({ pool, agentService }) => {
    const previousLocalDay = await agentService.createRun({
      runKey: 'source:boss:job-a:previous-local-day',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const earlyToday = await agentService.createRun({
      runKey: 'source:boss:job-a:early-today',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const daytimeToday = await agentService.createRun({
      runKey: 'source:boss:job-a:daytime-today',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const nextLocalDay = await agentService.createRun({
      runKey: 'source:boss:job-a:next-local-day',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    await pool.query('update sourcing_runs set created_at = $1, updated_at = $1 where id = $2', ['2026-06-08 15:50:00', previousLocalDay.id]); // 上海 6/8 23:50
    await pool.query('update sourcing_runs set created_at = $1, updated_at = $1 where id = $2', ['2026-06-08 17:10:00', earlyToday.id]); // 上海 6/9 01:10
    await pool.query('update sourcing_runs set created_at = $1, updated_at = $1 where id = $2', ['2026-06-09 09:00:00', daytimeToday.id]); // 上海 6/9 17:00
    await pool.query('update sourcing_runs set created_at = $1, updated_at = $1 where id = $2', ['2026-06-09 16:10:00', nextLocalDay.id]); // 上海 6/10 00:10

    const runs = await agentService.listRuns({ dateFrom: '2026-06-09', dateTo: '2026-06-09', page: 1, pageSize: 10 });

    assert.equal(runs.pagination.total, 2);
    assert.deepEqual(runs.items.map((item) => item.run_key), [
      'source:boss:job-a:daytime-today',
      'source:boss:job-a:early-today'
    ]);
  });
});

test('CandidateService SQLite daily report stats exclude yesterday activity', async () => {
  await withServices(async ({ pool, agentService, candidateService }) => {
    const yesterdayRun = await agentService.createRun({
      runKey: 'source:boss:job-a:daily-yesterday',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const todayRun = await agentService.createRun({
      runKey: 'source:boss:job-a:daily-today',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const yesterdayCandidate = await agentService.upsertCandidate({
      runId: yesterdayRun.id,
      eventId: 'candidate:yesterday',
      occurredAt: '2026-06-08T09:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-yesterday',
      name: '昨天候选人',
      status: 'discovered'
    });
    const todayCandidate = await agentService.upsertCandidate({
      runId: todayRun.id,
      eventId: 'candidate:today',
      occurredAt: '2026-06-09T09:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-today',
      name: '今天候选人',
      status: 'discovered'
    });
    await pool.query('update job_candidates set created_at = $1, updated_at = $1 where id = $2', ['2026-06-08 09:00:00', yesterdayCandidate.candidateId]);
    await pool.query('update job_candidates set created_at = $1, updated_at = $1 where id = $2', ['2026-06-09 09:00:00', todayCandidate.candidateId]);
    await agentService.recordAction({
      runId: yesterdayRun.id,
      candidateId: yesterdayCandidate.candidateId,
      eventId: 'greet:yesterday',
      occurredAt: '2026-06-08T09:01:00.000Z',
      actionType: 'greet_sent',
      dedupeKey: 'daily:greet:yesterday',
      payload: {}
    });
    await agentService.recordAction({
      runId: todayRun.id,
      candidateId: todayCandidate.candidateId,
      eventId: 'greet:today',
      occurredAt: '2026-06-09T09:01:00.000Z',
      actionType: 'greet_sent',
      dedupeKey: 'daily:greet:today',
      payload: {}
    });
    await pool.query('update candidate_actions set created_at = $1 where dedupe_key = $2', ['2026-06-08 09:01:00', 'daily:greet:yesterday']);
    await pool.query('update candidate_actions set created_at = $1 where dedupe_key = $2', ['2026-06-09 09:01:00', 'daily:greet:today']);
    await agentService.recordAttachment({
      runId: yesterdayRun.id,
      candidateId: yesterdayCandidate.candidateId,
      eventId: 'attachment:yesterday',
      occurredAt: '2026-06-08T09:02:00.000Z',
      bossAttachmentId: 'daily-att-yesterday',
      fileName: 'yesterday.pdf',
      status: 'downloaded'
    });
    await agentService.recordAttachment({
      runId: todayRun.id,
      candidateId: todayCandidate.candidateId,
      eventId: 'attachment:today',
      occurredAt: '2026-06-09T09:02:00.000Z',
      bossAttachmentId: 'daily-att-today',
      fileName: 'today.pdf',
      status: 'downloaded'
    });

    const stats = await candidateService.getDailyReportStats({ date: '2026-06-09' });

    assert.equal(stats.greeted, 1);
    assert.equal(stats.resumes, 1);
    assert.equal(stats.newCandidates, 1);
  });
});

test('AgentService SQLite recordPersonContact stores exchanged phone and wechat', async () => {
  await withServices(async ({ pool, agentService }) => {
    const run = await agentService.createRun({
      runKey: 'inbox_drain:auto:1',
      jobKey: 'boss:job-a',
      mode: 'inbox_drain'
    });
    const candidateWrite = await agentService.upsertCandidate({
      runId: run.id,
      eventId: 'candidate:contact',
      occurredAt: '2026-06-12T14:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-yu',
      name: '于先生',
      status: 'discovered'
    });
    assert.ok(candidateWrite.candidateId);

    // 真实回归:C 端 followup-loop 拿到候选人手机号后落库(此前 PG-only SQL 抛
    // unrecognized token ":",电话静默丢失,只留 followup_loop_warning)。
    const saved = await agentService.recordPersonContact({
      bossEncryptGeekId: 'geek-yu',
      phone: '13800001111',
      occurredAt: '2026-06-12T14:15:00.000Z'
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.phone, '13800001111');
    assert.equal(saved.phoneCollectedAt, '2026-06-12T14:15:00.000Z');

    // 已有电话不被空值覆盖;补充微信时 phone_collected_at 保持首采时间
    const savedWechat = await agentService.recordPersonContact({
      bossEncryptGeekId: 'geek-yu',
      wechat: 'yu-wechat-1',
      occurredAt: '2026-06-12T14:20:00.000Z'
    });
    assert.equal(savedWechat.ok, true);
    assert.equal(savedWechat.phone, '13800001111');
    assert.equal(savedWechat.wechat, 'yu-wechat-1');
    assert.equal(savedWechat.phoneCollectedAt, '2026-06-12T14:15:00.000Z');
    assert.equal(savedWechat.wechatCollectedAt, '2026-06-12T14:20:00.000Z');

    const row = await pool.query('select phone, wechat from people where boss_encrypt_geek_id = $1', ['geek-yu']);
    assert.equal(row.rows[0].phone, '13800001111');
    assert.equal(row.rows[0].wechat, 'yu-wechat-1');

    const existingContact = await agentService.findPersonContactByGeekId({ bossEncryptGeekId: 'geek-yu', runId: run.id });
    assert.equal(existingContact.phone, '13800001111');
    assert.equal(existingContact.wechat, 'yu-wechat-1');

    const missing = await agentService.recordPersonContact({
      bossEncryptGeekId: 'geek-none',
      phone: '139'
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'person_not_found');
  });
});

test('AgentService SQLite finds contact only from the scoped job candidate action ledger', async () => {
  await withServices(async ({ pool, jobService, agentService }) => {
    await jobService.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '前端工程师' }]
    });

    const runA = await agentService.createRun({ runKey: 'contact-scope-a', jobKey: 'boss:job-a', mode: 'inbox_drain' });
    const cA = await agentService.upsertCandidate({
      runId: runA.id,
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-contact-scope',
      name: '同人多岗'
    });
    await agentService.recordAction({
      runId: runA.id,
      candidateId: cA.candidateId,
      actionType: 'exchange_phone_collected',
      dedupeKey: 'phone-a',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-contact-scope',
      payload: { value: '13800001111' }
    });

    const runB = await agentService.createRun({ runKey: 'contact-scope-b', jobKey: 'boss:job-b', mode: 'inbox_drain' });
    const cB = await agentService.upsertCandidate({
      runId: runB.id,
      jobKey: 'boss:job-b',
      bossEncryptGeekId: 'geek-contact-scope',
      name: '同人多岗'
    });
    await agentService.recordPersonContact({
      bossEncryptGeekId: 'geek-contact-scope',
      phone: '13800001111',
      runId: runB.id
    });

    const contactA = await agentService.findJobCandidateContact({ candidateId: cA.candidateId, runId: runA.id });
    const contactB = await agentService.findJobCandidateContact({ candidateId: cB.candidateId, runId: runB.id });
    assert.equal(contactA.phone, '13800001111');
    assert.equal(contactB.phone, null);

    const peopleRow = await pool.query('select phone from people where boss_encrypt_geek_id = $1', ['geek-contact-scope']);
    assert.equal(peopleRow.rows[0].phone, '13800001111');
  });
});

test('AgentService SQLite markGuardUnsuitable flips guard status without PG-only SQL', async () => {
  await withServices(async ({ pool, agentService }) => {
    const run = await agentService.createRun({
      runKey: 'source:boss:job-a:guard',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const candidateWrite = await agentService.upsertCandidate({
      runId: run.id,
      eventId: 'candidate:guard',
      occurredAt: '2026-06-12T14:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-guard',
      name: '李四',
      status: 'discovered'
    });

    const marked = await agentService.markGuardUnsuitable({
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-guard',
      reason: 'resume_stage_unfit',
      runId: run.id,
      eventId: 'guard:1'
    });
    assert.equal(marked.ok, true);
    assert.equal(marked.updated, 1);

    const row = await pool.query(
      'select guard_status, notes from job_candidates where id = $1',
      [candidateWrite.candidateId]
    );
    assert.equal(row.rows[0].guard_status, 'unsuitable');
    assert.equal(row.rows[0].notes, 'resume_stage_unfit');
  });
});

test('AgentService SQLite pauseSourceSchedulesForDay no-ops without scheduled_jobs table', async () => {
  await withServices(async ({ agentService }) => {
    const result = await agentService.pauseSourceSchedulesForDay({
      hrAccountId: null,
      reason: 'boss_chat_quota_exhausted'
    });
    assert.equal(result.ok, true);
    assert.equal(result.updatedCount, 0);
    assert.ok(result.blockedUntil);
  });
});

test('AgentService rejects reused run_key across boss accounts', async () => {
  await withServices(async ({ pool, jobService, agentService }) => {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号2')");
    await pool.query("insert into browser_instances (boss_account_id, instance_name, cdp_endpoint) values (2, '账号2 Chrome', 'http://127.0.0.1:9224')");
    await jobService.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ bossEncryptJobId: 'job-a-2', jobKey: 'boss:job-a', jobName: '账号2 岗位' }]
    });

    await agentService.createRun({ runKey: 'same-run-key', jobKey: 'boss:job-a', mode: 'source', bossAccountId: 1 });
    await assert.rejects(
      () => agentService.createRun({ runKey: 'same-run-key', jobKey: 'boss:job-a', mode: 'source', bossAccountId: 2 }),
      /run_key_account_conflict/
    );
  });
});

test('AgentService does not fallback to owner job when callback jobKey belongs to another account', async () => {
  await withServices(async ({ pool, jobService, agentService }) => {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号2')");
    await pool.query("insert into browser_instances (boss_account_id, instance_name, cdp_endpoint) values (2, '账号2 Chrome', 'http://127.0.0.1:9224')");
    await jobService.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ bossEncryptJobId: 'job-b-2', jobKey: 'boss:job-b', jobName: '账号2 岗位' }]
    });

    const run = await agentService.createRun({
      runKey: 'acc2-run',
      jobKey: 'boss:job-b',
      mode: 'inbox_drain',
      bossAccountId: 2
    });

    await assert.rejects(
      () => agentService.upsertCandidate({
        runId: run.id,
        jobKey: 'boss:job-a',
        bossEncryptGeekId: 'geek-cross',
        name: '串账号候选人'
      }),
      /job_not_found/
    );

    const candidates = await pool.query(
      `select jc.id
         from job_candidates jc
         join people p on p.id = jc.person_id
        where p.boss_encrypt_geek_id = 'geek-cross'`
    );
    assert.equal(candidates.rows.length, 0);
  });
});

test('AgentService scopes geek/job lookup and attachment sha to boss account candidate', async () => {
  await withServices(async ({ pool, jobService, agentService }) => {
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号2')");
    await pool.query("insert into browser_instances (boss_account_id, instance_name, cdp_endpoint) values (2, '账号2 Chrome', 'http://127.0.0.1:9224')");
    await jobService.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ bossEncryptJobId: 'job-shared-2', jobKey: 'boss:job-a', jobName: '账号2 同 key 岗位' }]
    });

    const run1 = await agentService.createRun({ runKey: 'acc1-shared', jobKey: 'boss:job-a', mode: 'source', bossAccountId: 1 });
    const c1 = await agentService.upsertCandidate({ runId: run1.id, jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-same', name: '同候选人' });
    await agentService.recordAttachment({
      runId: run1.id,
      candidateId: c1.candidateId,
      bossEncryptGeekId: 'geek-same',
      jobKey: 'boss:job-a',
      fileName: 'resume.pdf',
      sha256: 'same-sha',
      storedPath: 'resumes/acc1/resume.pdf',
      status: 'downloaded'
    });

    const run2 = await agentService.createRun({ runKey: 'acc2-shared', jobKey: 'boss:job-a', mode: 'source', bossAccountId: 2 });
    const c2 = await agentService.upsertCandidate({ runId: run2.id, jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-same', name: '同候选人' });
    const action1 = await agentService.recordAction({
      runId: run1.id,
      candidateId: c1.candidateId,
      actionType: 'greet_sent',
      dedupeKey: 'same-action-key',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-same'
    });
    assert.equal(action1.duplicated, false);

    const message = await agentService.recordMessage({
      runId: run2.id,
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-same',
      bossMessageId: 'm-acc2',
      direction: 'inbound',
      contentText: '账号2消息'
    });
    assert.equal(message.duplicated, false);

    const action2 = await agentService.recordAction({
      runId: run2.id,
      candidateId: c2.candidateId,
      actionType: 'greet_sent',
      dedupeKey: 'same-action-key',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-same'
    });
    assert.equal(action2.duplicated, false);

    const attachment2 = await agentService.recordAttachment({
      runId: run2.id,
      candidateId: c2.candidateId,
      bossEncryptGeekId: 'geek-same',
      jobKey: 'boss:job-a',
      fileName: 'resume.pdf',
      sha256: 'same-sha',
      storedPath: 'resumes/acc2/resume.pdf',
      status: 'downloaded'
    });
    assert.equal(attachment2.alreadyProcessed, false);

    const messageRows = await pool.query('select job_candidate_id from candidate_messages where boss_message_id = $1', ['m-acc2']);
    assert.equal(Number(messageRows.rows[0].job_candidate_id), Number(c2.candidateId));

    const attachments = await pool.query(
      `select ca.job_candidate_id, ca.sha256
         from candidate_attachments ca
        where ca.sha256 = 'same-sha'
        order by ca.job_candidate_id`
    );
    assert.deepEqual(attachments.rows.map((r) => Number(r.job_candidate_id)), [Number(c1.candidateId), Number(c2.candidateId)].sort((a, b) => a - b));
  });
});

test('AgentService fails closed when a write run cannot resolve boss account', async () => {
  await withServices(async ({ pool, agentService }) => {
    const run = await agentService.createRun({
      runKey: 'valid-run-for-fail-closed',
      jobKey: 'boss:job-a',
      mode: 'source',
      bossAccountId: 1
    });
    await agentService.upsertCandidate({
      runId: run.id,
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-fail-closed',
      name: '隔离测试'
    });

    await assert.rejects(
      () => agentService.recordMessage({
        runId: 999999,
        jobKey: 'boss:job-a',
        bossEncryptGeekId: 'geek-fail-closed',
        bossMessageId: 'm-should-not-write',
        direction: 'inbound',
        contentText: '不应无账号写入'
      }),
      /run_account_not_found/
    );

    const messages = await pool.query('select id from candidate_messages where boss_message_id = $1', ['m-should-not-write']);
    assert.equal(messages.rows.length, 0);
  });
});

test('AgentService SQLite recordAction stamps created_at from occurredAt instead of insert time', async () => {
  // 跨午夜补写/导入回归:动作发生在昨天、进程今天才落库时,统计与配额账本都按
  // created_at 上海日切——若 created_at 用写库时间,昨天的招呼会被算进今天。
  await withServices(async ({ pool, agentService }) => {
    const run = await agentService.createRun({
      runKey: 'source:boss:job-a:backfill',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const candidate = await agentService.upsertCandidate({
      runId: run.id,
      eventId: 'candidate:backfill',
      occurredAt: '2026-06-08T15:00:00.000Z',
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-backfill',
      name: '补写候选人',
      status: 'discovered'
    });

    await agentService.recordAction({
      runId: run.id,
      candidateId: candidate.candidateId,
      eventId: 'greet:backfill',
      occurredAt: '2026-06-08T15:01:00.000Z',
      actionType: 'greet_sent',
      dedupeKey: 'backfill:greet',
      payload: {}
    });

    const row = await pool.query(
      'select created_at from candidate_actions where dedupe_key = $1',
      ['backfill:greet']
    );
    // 归一化为与 current_timestamp 相同的 'YYYY-MM-DD HH:MM:SS'(UTC)格式。
    assert.equal(row.rows[0].created_at, '2026-06-08 15:01:00');
  });
});

test('CandidateService SQLite daily report greeted counts per-job greets and excludes low-confidence greets', async () => {
  // 对齐 BOSS 沟通权益口径:BOSS 按(岗位,牛人)各扣一次权益(客户实测同一牛人跨两
  // 岗位扣 2 次),故同一牛人挂两个岗位计两次、不做人级去重;仅凭"弹窗消失"推断成功的
  // 低置信招呼(payload.confidence='low')不计入"已替你打招呼";存量行(无 confidence
  // 字段)视为 high 照常统计。
  await withServices(async ({ pool, jobService, agentService, candidateService }) => {
    await jobService.upsertJobsBatch({
      jobs: [
        {
          bossEncryptJobId: 'job-b',
          jobKey: 'boss:job-b',
          jobName: 'Java 工程师',
          city: '上海'
        }
      ]
    });
    const runA = await agentService.createRun({
      runKey: 'source:boss:job-a:parity',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    const runB = await agentService.createRun({
      runKey: 'source:boss:job-b:parity',
      jobKey: 'boss:job-b',
      mode: 'source'
    });

    const seed = async ({ runId, jobKey, geekId, name, dedupeKey, payload }) => {
      const candidate = await agentService.upsertCandidate({
        runId,
        eventId: `candidate:${dedupeKey}`,
        occurredAt: '2026-06-09T01:00:00.000Z',
        jobKey,
        bossEncryptGeekId: geekId,
        name,
        status: 'discovered'
      });
      await agentService.recordAction({
        runId,
        candidateId: candidate.candidateId,
        eventId: `greet:${dedupeKey}`,
        occurredAt: '2026-06-09T02:00:00.000Z',
        actionType: 'greet_sent',
        dedupeKey,
        payload
      });
    };

    // 同一牛人在 job-a / job-b 各打过一次招呼(两行流水,BOSS 扣两次权益,计两次)。
    await seed({ runId: runA.id, jobKey: 'boss:job-a', geekId: 'geek-dup', name: '重复牛人', dedupeKey: 'parity:dup:a', payload: {} });
    await seed({ runId: runB.id, jobKey: 'boss:job-b', geekId: 'geek-dup', name: '重复牛人', dedupeKey: 'parity:dup:b', payload: {} });
    // 高置信招呼:计入。
    await seed({ runId: runA.id, jobKey: 'boss:job-a', geekId: 'geek-high', name: '高置信', dedupeKey: 'parity:high', payload: { confidence: 'high', evidence: 'button_flip' } });
    // 低置信招呼(只看到弹窗消失):不计入"真实打招呼"。
    await seed({ runId: runA.id, jobKey: 'boss:job-a', geekId: 'geek-low', name: '低置信', dedupeKey: 'parity:low', payload: { confidence: 'low', evidence: 'detail_closed' } });

    const total = await pool.query(
      `select count(*) as n from candidate_actions where action_type = 'greet_sent'`
    );
    assert.equal(Number(total.rows[0].n), 4);

    const stats = await candidateService.getDailyReportStats({ date: '2026-06-09' });
    // 4 行流水 → 3 次:重复牛人跨两岗位计 2(BOSS 各扣一次),高置信 1,低置信被剔除。
    assert.equal(stats.greeted, 3);
  });
});
