// 首页工作台 P1 只读端点(契约 docs/plans/home-workbench-impl-contract.md §A/§C-B1)
//   /api/toc/report-stats(扩字段) /report-timeline /report-byjob /agent-status
//   /api/toc/accounts?probe=0     /api/plans/me(job_name)
// 口径硬断言:greeted(排除低置信)与 usedLedger(账本全量)有意分叉;
// byJob 三不变量 Σ=真源;三桶互斥 Σ=dedupPeople;redDot 两侧和≤总数;账号隔离;
// agent-status 五态优先级 + done 用账本口径 + nextRunAt 三分支 + 45s 探活缓存。
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { CandidateService } = require('../src/services/candidate-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');
const { HomeReportService } = require('../src/services/home-report-service');
const { TocAutomationRepository } = require('../src/services/toc-automation/repository');

const DAY = '2026-07-04'; // 周六;fixture 时间戳一律 UTC 存储,+8h 后落在该上海日
const NOON = () => new Date(`${DAY}T12:00:00`); // 注入时钟:本地 12:00,日期部分与机器时区无关

function makeCdpStub({ ok = true } = {}) {
  const stub = async () => {
    stub.calls += 1;
    if (!ok) throw new Error('cdp_offline');
    return { json: async () => ({ Browser: 'stub/1.0' }) };
  };
  stub.calls = 0;
  return stub;
}

async function createHomeApp({ cdpOk = true, clock = NOON } = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  // clock 同注入:全文件把 DAY 当「今天」;不注入则真实机器日≠DAY,
  // report-stats 走历史日字段收敛(target 仅快照可用、waiting/redDot→null)使既有断言破
  const candidates = new CandidateService({ pool, planService: plan, clock });
  const repository = new TocAutomationRepository({ pool });
  const cdpFetch = makeCdpStub({ ok: cdpOk });
  const homeReport = new HomeReportService({
    pool,
    planService: plan,
    repository,
    runtimeStateService: runtimeState,
    cdpFetch,
    clock
  });
  const app = createApp({
    pool,
    config: { selfUpgradeEnabled: false },
    services: { candidates, plan, runtimeState, homeReport, cdpFetch }
  });
  return { app, pool, plan, runtimeState, repository, cdpFetch, homeReport };
}

// ── 造数原语(全部裸 SQL,时间戳可控) ──────────────────────────────────────

async function seedJob(pool, { account = 1, key, name }) {
  const r = await pool.query(
    `insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name)
     values ($1, $2, $3, $4) returning id`,
    [account, `boss:${key}`, key, name]
  );
  return Number(r.rows[0].id);
}

async function seedPerson(pool, { account = 1, geek, name = null, phone = null, phoneAt = null, wechat = null, wechatAt = null }) {
  const r = await pool.query(
    `insert into people (boss_account_id, boss_encrypt_geek_id, name, phone, phone_collected_at, wechat, wechat_collected_at)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [account, geek, name, phone, phoneAt, wechat, wechatAt]
  );
  return Number(r.rows[0].id);
}

async function seedJc(pool, { jobId, personId, lifecycle = 'discovered', sourceType = 'unknown', createdAt = `${DAY} 01:00:00` }) {
  const r = await pool.query(
    `insert into job_candidates (job_id, person_id, lifecycle_status, candidate_source_type, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $5) returning id`,
    [jobId, personId, lifecycle, sourceType, createdAt]
  );
  return Number(r.rows[0].id);
}

async function seedGreet(pool, { jcId, dedupe, createdAt, confidence = null }) {
  await pool.query(
    `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
     values ($1, 'greet_sent', $2, $3, $4)`,
    [jcId, dedupe, confidence ? JSON.stringify({ confidence }) : '{}', createdAt]
  );
}

async function seedMessage(pool, { jcId, messageId, direction, sentAt }) {
  await pool.query(
    `insert into candidate_messages (job_candidate_id, boss_message_id, direction, message_type, content_text, sent_at)
     values ($1, $2, $3, 'text', 'msg', $4)`,
    [jcId, messageId, direction, sentAt]
  );
}

async function seedAttachment(pool, { jcId, downloadedAt }) {
  await pool.query(
    `insert into candidate_attachments (job_candidate_id, file_name, status, downloaded_at, created_at)
     values ($1, 'resume.pdf', 'downloaded', $2, $2)`,
    [jcId, downloadedAt]
  );
  await pool.query(
    `update job_candidates
        set lifecycle_status = 'resume_downloaded', resume_state = 'downloaded',
            resume_received_at = coalesce(resume_received_at, $2), resume_downloaded_at = $2
      where id = $1`,
    [jcId, downloadedAt]
  );
  // 写路径不变量(agent-service recordAttachment):附件 downloaded 时同步冻结
  // jc.resume_state / resume_received_at / resume_downloaded_at ——
  // report-stats.resumes 按 resume_received_at 归日,fixture 必须与真实写路径一致。
  await pool.query(
    `update job_candidates
        set resume_state = 'downloaded',
            resume_received_at = coalesce(resume_received_at, $2),
            resume_downloaded_at = $2
      where id = $1`,
    [jcId, downloadedAt]
  );
}

async function seedRun(pool, { account = 1, key, status = 'completed', mode = 'source' }) {
  const r = await pool.query(
    `insert into sourcing_runs (run_key, boss_account_id, mode, status)
     values ($1, $2, $3, $4) returning id`,
    [key, account, mode, status]
  );
  return Number(r.rows[0].id);
}

async function seedEvent(pool, { runId, eventId, type, occurredAt, payload = {} }) {
  await pool.query(
    `insert into sourcing_run_events (run_id, event_id, event_type, payload, occurred_at)
     values ($1, $2, $3, $4, $5)`,
    [runId, eventId, type, JSON.stringify(payload), occurredAt]
  );
}

async function seedSighting(pool, { account = 1, key, geek, routeStatus = 'message_synced', unread = 0, updatedAt }) {
  await pool.query(
    `insert into candidate_sightings (sighting_key, boss_account_id, boss_encrypt_geek_id, route_status, unread_count, updated_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [key, account, geek, routeStatus, unread, updatedAt]
  );
}

async function seedAccount2(pool) {
  await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");
}

// ── 主 fixture:账号 1 满配数据 + 账号 2 少量数据(隔离对照) ────────────────────
//
// 账号 1 期望值(date=DAY):
//   greets 流水 4 行(jc1A high / jc2A low / jc3B high / jc5B high)
//     → usedLedger=4,greeted=3(低置信剔除)
//   byJob greets:A=2,B=2
//   detail 事件 5:g1→A 1,g5→B 2(多岗归属:g5 今日 greet 在 B),无 geek 1 + 陌生 geek 1 → null 2
//   card_read 1(cardsRead=1,detailRead=5)
//   leads:p2(电话→A,今日 greet 岗),p3(简历→B),p4(微信→B,无 greet 取最小 jc)
//     → 三桶 1/1/1,dedupPeople=3;byJob leads A=1,B=2
//   responded=1(jc3 建档 07-01,今日 inbound —— 口径修正:不限建档日)
//   needsFollowup=3(今日被 greet 的 jc1A/jc2A/jc5B 未进回复态;jc3B 已 responded 剔除)
//   phones=1,wechats=2,resumes=1,newCandidates=5
//   redDot=4(g2/g3/g5/gx),mine=1(g2:search),cand=1(g3:inbound);g5 多岗口径冲突、gx 无人 → 只计总数
//   rechatSent=1(mode='rechat' 的 auto:%:outbound:%;followup/caption/人工 outbound 不计)
//   waiting=1(g3 最新快照 unread=3;g6w 最新快照 unread=0 不算)
//   timeline hours:9(card 1)/10(detail 1+greet 3)/12(detail 4+greet 1)/13(inbound 1)/14(reply 1+rechat 1)
async function seedReportFixture(pool) {
  const jobA = await seedJob(pool, { key: 'job-a', name: '销售总监' });
  const jobB = await seedJob(pool, { key: 'job-b', name: '大客户经理' });

  const p1 = await seedPerson(pool, { geek: 'g1', name: 'P1' });
  const p2 = await seedPerson(pool, { geek: 'g2', name: 'P2', phone: '13800000000', phoneAt: `${DAY} 03:00:00` });
  const p3 = await seedPerson(pool, { geek: 'g3', name: 'P3', wechat: 'wx-3', wechatAt: `${DAY} 03:10:00` });
  const p4 = await seedPerson(pool, { geek: 'g4', name: 'P4', wechat: 'wx-4', wechatAt: `${DAY} 03:20:00` });
  const p5 = await seedPerson(pool, { geek: 'g5', name: 'P5' });

  const jc1A = await seedJc(pool, { jobId: jobA, personId: p1 });
  const jc2A = await seedJc(pool, { jobId: jobA, personId: p2, lifecycle: 'greeted', sourceType: 'search' });
  const jc3B = await seedJc(pool, { jobId: jobB, personId: p3, lifecycle: 'responded', sourceType: 'inbound', createdAt: '2026-07-01 02:00:00' });
  const jc4B = await seedJc(pool, { jobId: jobB, personId: p4 });
  const jc5A = await seedJc(pool, { jobId: jobA, personId: p5, sourceType: 'search' });
  const jc5B = await seedJc(pool, { jobId: jobB, personId: p5, sourceType: 'both' });

  await seedGreet(pool, { jcId: jc1A, dedupe: 'g:1a', createdAt: `${DAY} 02:00:00` });
  await seedGreet(pool, { jcId: jc2A, dedupe: 'g:2a', createdAt: `${DAY} 02:05:00`, confidence: 'low' });
  await seedGreet(pool, { jcId: jc3B, dedupe: 'g:3b', createdAt: `${DAY} 02:10:00`, confidence: 'high' });
  await seedGreet(pool, { jcId: jc5B, dedupe: 'g:5b', createdAt: `${DAY} 04:00:00` });
  // 昨天的 greet 不入今日任何口径
  await seedGreet(pool, { jcId: jc4B, dedupe: 'g:4b-yesterday', createdAt: '2026-07-03 02:00:00' });

  await seedAttachment(pool, { jcId: jc3B, downloadedAt: `${DAY} 03:30:00` });

  const run1 = await seedRun(pool, { key: 'run-1' });
  await seedEvent(pool, { runId: run1, eventId: 'e-card-1', type: 'candidate_card_read', occurredAt: `${DAY} 01:00:00`, payload: { bossEncryptGeekId: 'g1' } });
  await seedEvent(pool, { runId: run1, eventId: 'e-det-1', type: 'resume_detail_read', occurredAt: `${DAY} 02:00:00`, payload: { bossEncryptGeekId: 'g1' } });
  await seedEvent(pool, { runId: run1, eventId: 'e-det-2', type: 'resume_detail_read', occurredAt: `${DAY} 04:00:00`, payload: { bossEncryptGeekId: 'g5' } });
  await seedEvent(pool, { runId: run1, eventId: 'e-det-3', type: 'resume_detail_read', occurredAt: `${DAY} 04:10:00`, payload: { bossEncryptGeekId: 'g5' } });
  await seedEvent(pool, { runId: run1, eventId: 'e-det-4', type: 'resume_detail_read', occurredAt: `${DAY} 04:20:00`, payload: {} });
  await seedEvent(pool, { runId: run1, eventId: 'e-det-5', type: 'resume_detail_read', occurredAt: `${DAY} 04:30:00`, payload: { bossEncryptGeekId: 'g-stranger' } });

  const followupRun = await seedRun(pool, { key: 'run-followup', mode: 'inbox_drain' });
  const rechatRun = await seedRun(pool, { key: 'run-rechat', mode: 'rechat' });
  await seedMessage(pool, { jcId: jc3B, messageId: 'in-1', direction: 'inbound', sentAt: `${DAY} 05:00:00` });
  await seedMessage(pool, { jcId: jc2A, messageId: `auto:${followupRun}:outbound:2026-07-04T14:00:00`, direction: 'outbound', sentAt: `${DAY} 06:00:00` });
  await seedMessage(pool, { jcId: jc2A, messageId: `auto:${followupRun}:caption:2026-07-04T14:00:01`, direction: 'outbound', sentAt: `${DAY} 06:00:01` });
  await seedMessage(pool, { jcId: jc1A, messageId: `auto:${rechatRun}:outbound:2026-07-04T14:10:00`, direction: 'outbound', sentAt: `${DAY} 06:10:00` });
  await seedMessage(pool, { jcId: jc1A, messageId: 'manual-out-1', direction: 'outbound', sentAt: `${DAY} 06:30:00` });

  await seedSighting(pool, { key: 's-g2', geek: 'g2', routeStatus: 'message_synced', updatedAt: `${DAY} 02:30:00` });
  await seedSighting(pool, { key: 's-g3', geek: 'g3', routeStatus: 'contact_synced', unread: 3, updatedAt: `${DAY} 03:00:00` });
  await seedSighting(pool, { key: 's-g5', geek: 'g5', routeStatus: 'message_synced', updatedAt: `${DAY} 03:10:00` });
  await seedSighting(pool, { key: 's-gx', geek: 'g-x', routeStatus: 'message_synced', updatedAt: `${DAY} 03:20:00` });
  await seedSighting(pool, { key: 's-g4-pending', geek: 'g4', routeStatus: 'pending', updatedAt: `${DAY} 03:30:00` });
  await seedSighting(pool, { key: 's-g1-old', geek: 'g1', routeStatus: 'message_synced', updatedAt: '2026-07-03 02:00:00' });
  // waiting 的「最新快照」语义:g6w 旧快照 unread=2,最新快照 unread=0 → 不算排队
  await seedSighting(pool, { key: 's-g6w-old', geek: 'g6w', routeStatus: 'pending', unread: 2, updatedAt: `${DAY} 01:00:00` });
  await seedSighting(pool, { key: 's-g6w-new', geek: 'g6w', routeStatus: 'pending', unread: 0, updatedAt: `${DAY} 02:00:00` });

  // 账号 2:同名 geek g1 独立数据(隔离对照)
  await seedAccount2(pool);
  const jobZ = await seedJob(pool, { account: 2, key: 'job-z', name: '账号2岗位' });
  const pz = await seedPerson(pool, { account: 2, geek: 'g1', name: 'PZ', phone: '13900000000', phoneAt: `${DAY} 03:00:00` });
  const jcZ = await seedJc(pool, { jobId: jobZ, personId: pz });
  await seedGreet(pool, { jcId: jcZ, dedupe: 'g:z', createdAt: `${DAY} 02:00:00` });
  const run2 = await seedRun(pool, { account: 2, key: 'run-2' });
  await seedEvent(pool, { runId: run2, eventId: 'e-z-1', type: 'resume_detail_read', occurredAt: `${DAY} 02:00:00`, payload: { bossEncryptGeekId: 'g1' } });
  await seedSighting(pool, { account: 2, key: 's-z', geek: 'g1', routeStatus: 'message_synced', updatedAt: `${DAY} 02:30:00` });

  return { jobA, jobB, jobZ };
}

// ── report-stats ────────────────────────────────────────────────────────────

test('GET /api/toc/report-stats counts received resumes even when one local download failed', async () => {
  const { app, pool } = await createHomeApp();
  try {
    const job = await seedJob(pool, { key: 'resume-reconciliation', name: '简历对账岗位' });
    for (let i = 1; i <= 4; i += 1) {
      const person = await seedPerson(pool, { geek: `resume-geek-${i}`, name: `候选人${i}` });
      const jc = await seedJc(pool, { jobId: job, personId: person, lifecycle: i === 4 ? 'resume_received' : 'resume_downloaded' });
      await pool.query(
        `update job_candidates
            set resume_state = $2, resume_received_at = $3,
                resume_downloaded_at = case when $2 = 'downloaded' then $3 else null end
          where id = $1`,
        [jc, i === 4 ? 'received' : 'downloaded', `${DAY} 03:0${i}:00`]
      );
      await pool.query(
        `insert into candidate_attachments (job_candidate_id, file_name, status, downloaded_at, created_at)
         values ($1, $2, $3, $4, $5)`,
        [
          jc,
          `候选人${i}.pdf`,
          i === 4 ? 'discovered' : 'downloaded',
          i === 4 ? null : `${DAY} 03:0${i}:00`,
          `${DAY} 03:0${i}:00`
        ]
      );
    }

    // 上海日界外两条不能串入 7/4:15:59:59Z 是上海 7/3,16:00Z 是上海 7/5。
    for (const [suffix, occurredAt] of [
      ['previous-day', '2026-07-03T15:59:59.000Z'],
      ['next-day', '2026-07-04T16:00:00.000Z']
    ]) {
      const person = await seedPerson(pool, { geek: `resume-${suffix}` });
      const jc = await seedJc(pool, { jobId: job, personId: person, lifecycle: 'resume_received' });
      await pool.query(
        `update job_candidates set resume_state = 'received', resume_received_at = $2 where id = $1`,
        [jc, occurredAt]
      );
      await pool.query(
        `insert into candidate_attachments (job_candidate_id, status, created_at)
         values ($1, 'discovered', $2)`,
        [jc, occurredAt]
      );
    }

    // 同日另一 BOSS Account 的 received 事实必须隔离。
    await seedAccount2(pool);
    const otherJob = await seedJob(pool, { account: 2, key: 'resume-other-account', name: '其他账号岗位' });
    const otherPerson = await seedPerson(pool, { account: 2, geek: 'resume-other-account' });
    const otherJc = await seedJc(pool, { jobId: otherJob, personId: otherPerson, lifecycle: 'resume_received' });
    await pool.query(
      `update job_candidates set resume_state = 'received', resume_received_at = $2 where id = $1`,
      [otherJc, `${DAY} 04:00:00`]
    );
    await pool.query(
      `insert into candidate_attachments (job_candidate_id, status, created_at)
       values ($1, 'discovered', $2)`,
      [otherJc, `${DAY} 04:00:00`]
    );

    const stats = (await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200)).body.stats;
    assert.equal(stats.resumes, 4, 'BOSS 已收到 4 份时不能因一份本地下载失败只报 3');
    assert.equal(stats.resumesDownloaded, 3, '本地下载数必须保留真实的 3 份');
    assert.equal(stats.resumeBucket, 3, '有效结果环只统计文件已经到手的人');
    assert.equal(stats.dedupPeople, 3);

    const otherStats = (await request(app)
      .get(`/api/toc/report-stats?date=${DAY}`)
      .set('X-Boss-Account-Id', '2')
      .expect(200)).body.stats;
    assert.equal(otherStats.resumes, 1, 'received resume must remain scoped to its BOSS Account');

    const attachmentTruth = await pool.query(
      `select status, downloaded_at from candidate_attachments
        where job_candidate_id in (
          select jc.id from job_candidates jc join jobs j on j.id = jc.job_id
           where j.job_key = 'boss:resume-reconciliation'
        )
        order by id`
    );
    assert.equal(attachmentTruth.rows.filter((row) => row.status === 'downloaded').length, 3);
    assert.equal(attachmentTruth.rows.filter((row) => row.status === 'discovered').length, 3);
    assert.ok(attachmentTruth.rows.filter((row) => row.status === 'discovered').every((row) => row.downloaded_at == null),
      'reporting must not disguise received-only rows as downloaded');
  } finally {
    await pool.end();
  }
});

test('GET /api/toc/report-stats keeps legacy received dates stable across later downloads', async () => {
  const { app, pool } = await createHomeApp();
  try {
    const job = await seedJob(pool, { key: 'resume-legacy-fallback', name: '历史简历岗位' });

    const attachmentPerson = await seedPerson(pool, { geek: 'legacy-attachment-date' });
    const attachmentJc = await seedJc(pool, { jobId: job, personId: attachmentPerson, lifecycle: 'resume_downloaded' });
    await pool.query(
      `update job_candidates
          set resume_state = 'downloaded', resume_received_at = null,
              resume_downloaded_at = '2026-07-05T02:00:00.000Z'
        where id = $1`,
      [attachmentJc]
    );
    await pool.query(
      `insert into candidate_attachments (job_candidate_id, file_name, status, created_at)
       values ($1, 'legacy.pdf', 'discovered', '2026-07-04T03:00:00.000Z')`,
      [attachmentJc]
    );

    const downloadedOnlyPerson = await seedPerson(pool, { geek: 'legacy-downloaded-only' });
    const downloadedOnlyJc = await seedJc(pool, { jobId: job, personId: downloadedOnlyPerson, lifecycle: 'resume_downloaded' });
    await pool.query(
      `update job_candidates
          set resume_state = 'downloaded', resume_received_at = null,
              resume_downloaded_at = '2026-07-04T04:00:00.000Z'
        where id = $1`,
      [downloadedOnlyJc]
    );

    const dayStats = (await request(app).get('/api/toc/report-stats?date=2026-07-04').expect(200)).body.stats;
    assert.equal(dayStats.resumes, 2, '附件首见时间优先于稍后的下载时间,无附件时才回退 downloaded_at');
    const nextDayStats = (await request(app).get('/api/toc/report-stats?date=2026-07-05').expect(200)).body.stats;
    assert.equal(nextDayStats.resumes, 0, '后续补下载不能把历史收到数搬到下载日');
  } finally {
    await pool.end();
  }
});

test('GET /api/toc/report-stats 扩字段:低置信分叉/互斥三桶/redDot/waiting/口径修正', async () => {
  const { app, pool } = await createHomeApp();
  try {
    await seedReportFixture(pool);
    const res = await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200);
    const s = res.body.stats;

    // 口径分叉:N=4 行含 1 条低置信 → greeted=N-1,usedLedger=N(账本全量)
    assert.equal(s.greeted, 3);
    assert.equal(s.usedLedger, 4);
    assert.equal(s.target, 0, '无 plan → target=0');

    // 既有 5 字段形状不破坏
    assert.equal(s.date, DAY);
    assert.equal(s.resumes, 1);
    assert.equal(s.newCandidates, 5);

    // 口径修正:responded 不限建档日;needsFollowup=今日被 greet 且未进回复态
    assert.equal(s.responded, 1);
    assert.equal(s.needsFollowup, 3);

    assert.equal(s.phones, 1);
    assert.equal(s.wechats, 2);

    // 有效结果环:服务端互斥分桶,Σ三桶 === dedupPeople
    assert.equal(s.resumeBucket, 1);
    assert.equal(s.phoneBucket, 1);
    assert.equal(s.wechatBucket, 1);
    assert.equal(s.dedupPeople, 3);
    assert.equal(s.resumeBucket + s.phoneBucket + s.wechatBucket, s.dedupPeople);

    assert.equal(s.cardsRead, 1);
    assert.equal(s.detailRead, 5);

    // redDot 拆解:两侧和 ≤ 总数(both/unknown/无 jc/多岗冲突只计总数)
    assert.equal(s.redDot, 4);
    assert.equal(s.redDotMine, 1);
    assert.equal(s.redDotCand, 1);
    assert.ok(s.redDotMine + s.redDotCand <= s.redDot);

    assert.equal(s.rechatSent, 1, 'followup/caption/人工 outbound 不计入 rechat');
    assert.equal(s.waiting, 1, '每 geek 只看最新快照');
    assert.ok(typeof s.generatedAt === 'string' && s.generatedAt.includes('T'));
  } finally {
    await pool.end();
  }
});

// ── report-byjob ────────────────────────────────────────────────────────────

test('GET /api/toc/report-byjob 三不变量:Σgreets=usedLedger、Σdetails=detailRead、Σleads=dedupPeople(含 null 行)', async () => {
  const { app, pool } = await createHomeApp();
  try {
    const { jobA, jobB } = await seedReportFixture(pool);
    const statsRes = await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200);
    const s = statsRes.body.stats;
    const res = await request(app).get(`/api/toc/report-byjob?date=${DAY}`).expect(200);
    const body = res.body;

    assert.equal(body.date, DAY);
    // Σ 不变量对真源(不是对 totals 自证)
    const sum = (field) => body.jobs.reduce((acc, row) => acc + row[field], 0);
    assert.equal(sum('greets'), s.usedLedger);
    assert.equal(sum('details'), s.detailRead);
    assert.equal(sum('leads'), s.dedupPeople);
    // totals 与逐行求和一致(仅供测试断言,前端环心禁读)
    assert.deepEqual(body.totals, { greets: sum('greets'), details: sum('details'), leads: sum('leads') });

    const rowA = body.jobs.find((r) => r.jobId === jobA);
    const rowB = body.jobs.find((r) => r.jobId === jobB);
    const rowNull = body.jobs.find((r) => r.jobId === null);
    // 归属:g5 多岗 → 今日最近 greet 在 B;p4 无 greet → 最小 jc(B);无 geek/陌生 geek → null 行
    assert.deepEqual(rowA, { jobId: jobA, jobName: '销售总监', greets: 2, details: 1, leads: 1 });
    assert.deepEqual(rowB, { jobId: jobB, jobName: '大客户经理', greets: 2, details: 2, leads: 2 });
    assert.deepEqual(rowNull, { jobId: null, jobName: null, greets: 0, details: 2, leads: 0 });
    // 排序:greets desc(平手按 details desc),null 行恒垫底
    assert.deepEqual(body.jobs.map((r) => r.jobId), [jobB, jobA, null]);
    assert.ok(typeof body.generatedAt === 'string');
  } finally {
    await pool.end();
  }
});

// ── report-timeline ─────────────────────────────────────────────────────────

test('GET /api/toc/report-timeline 稀疏小时桶:三源 union,greet 含低置信,reply/rechat 分流', async () => {
  const { app, pool } = await createHomeApp();
  try {
    await seedReportFixture(pool);
    const res = await request(app).get(`/api/toc/report-timeline?date=${DAY}`).expect(200);
    const body = res.body;

    assert.equal(body.date, DAY);
    assert.deepEqual(body.hours.map((h) => h.hour), [9, 10, 12, 13, 14], '只含有事件的小时,升序');
    const byHour = new Map(body.hours.map((h) => [h.hour, h.counts]));
    assert.deepEqual(byHour.get(9), { card_read: 1, detail_read: 0, greet: 0, inbound: 0, reply: 0, rechat: 0 });
    // 10 点(UTC 02:xx):detail 1 + greet 3(含低置信 —— 时间线是动作流,与 usedLedger 同口径)
    assert.deepEqual(byHour.get(10), { card_read: 0, detail_read: 1, greet: 3, inbound: 0, reply: 0, rechat: 0 });
    assert.deepEqual(byHour.get(12), { card_read: 0, detail_read: 4, greet: 1, inbound: 0, reply: 0, rechat: 0 });
    assert.deepEqual(byHour.get(13), { card_read: 0, detail_read: 0, greet: 0, inbound: 1, reply: 0, rechat: 0 });
    // 14 点拆成 1 条自动回复(inbox_drain) + 1 条真正 rechat;caption(auto:%:caption:%)与人工 outbound 均不计
    assert.deepEqual(byHour.get(14), { card_read: 0, detail_read: 0, greet: 0, inbound: 0, reply: 1, rechat: 1 });
    assert.ok(typeof body.generatedAt === 'string');
  } finally {
    await pool.end();
  }
});

test('GET /api/toc/report-timeline 自动 outbound 只用本账号 run.mode 判定 rechat', async () => {
  const { app, pool } = await createHomeApp();
  try {
    const job = await seedJob(pool, { key: 'job-a', name: '销售总监' });
    const person = await seedPerson(pool, { geek: 'g1', name: 'P1' });
    const jc = await seedJc(pool, { jobId: job, personId: person });
    await seedAccount2(pool);
    const otherAccountRechatRun = await seedRun(pool, { account: 2, key: 'run-other-rechat', mode: 'rechat' });
    await seedMessage(pool, {
      jcId: jc,
      messageId: `auto:${otherAccountRechatRun}:outbound:2026-07-04T14:00:00`,
      direction: 'outbound',
      sentAt: `${DAY} 06:00:00`
    });

    const body = (await request(app).get(`/api/toc/report-timeline?date=${DAY}`).expect(200)).body;
    assert.deepEqual(body.hours, [
      { hour: 14, counts: { card_read: 0, detail_read: 0, greet: 0, inbound: 0, reply: 1, rechat: 0 } }
    ]);
  } finally {
    await pool.end();
  }
});

// ── 双账号隔离 ───────────────────────────────────────────────────────────────

test('report-stats/timeline/byjob/agent-status 按 X-Boss-Account-Id 隔离', async () => {
  const { app, pool } = await createHomeApp();
  try {
    const { jobZ } = await seedReportFixture(pool);

    const stats2 = (await request(app)
      .get(`/api/toc/report-stats?date=${DAY}`)
      .set('X-Boss-Account-Id', '2')
      .expect(200)).body.stats;
    assert.equal(stats2.usedLedger, 1, '账号 2 只见己方账本');
    assert.equal(stats2.greeted, 1);
    assert.equal(stats2.detailRead, 1);
    assert.equal(stats2.phones, 1);
    assert.equal(stats2.redDot, 1);
    assert.equal(stats2.dedupPeople, 1);

    const byjob2 = (await request(app)
      .get(`/api/toc/report-byjob?date=${DAY}`)
      .set('X-Boss-Account-Id', '2')
      .expect(200)).body;
    assert.deepEqual(byjob2.jobs.map((r) => r.jobId), [jobZ], '账号 2 只见己方岗位');
    assert.deepEqual(byjob2.totals, { greets: 1, details: 1, leads: 1 });

    const timeline2 = (await request(app)
      .get(`/api/toc/report-timeline?date=${DAY}`)
      .set('X-Boss-Account-Id', '2')
      .expect(200)).body;
    assert.deepEqual(timeline2.hours, [
      { hour: 10, counts: { card_read: 0, detail_read: 1, greet: 1, inbound: 0, reply: 0, rechat: 0 } }
    ]);

    const status1 = (await request(app).get('/api/toc/agent-status').set('X-Boss-Account-Id', '1').expect(200)).body;
    const status2 = (await request(app).get('/api/toc/agent-status').set('X-Boss-Account-Id', '2').expect(200)).body;
    assert.equal(status1.quota.usedLedger, 4);
    assert.equal(status2.quota.usedLedger, 1);
  } finally {
    await pool.end();
  }
});

// ── accounts?probe=0 ────────────────────────────────────────────────────────

test('GET /api/toc/accounts?probe=0 跳过 CDP 探活(0 次调用,browserOnline=null);缺省仍探活', async () => {
  const { app, pool, cdpFetch } = await createHomeApp();
  try {
    const light = await request(app).get('/api/toc/accounts?probe=0').expect(200);
    assert.equal(cdpFetch.calls, 0, 'probe=0 必须 0 次 CDP 调用');
    assert.ok(light.body.accounts.length >= 1);
    assert.ok(light.body.accounts.every((a) => a.browserOnline === null));
    // 其余字段形状与完整版逐字段一致(抽查关键字段存在)
    const acc = light.body.accounts[0];
    for (const key of ['id', 'displayName', 'status', 'authState', 'pauseState', 'jobCount', 'running', 'authBlocked']) {
      assert.ok(key in acc, `accounts 轻量变体缺字段 ${key}`);
    }

    const full = await request(app).get('/api/toc/accounts').expect(200);
    assert.ok(cdpFetch.calls >= 1, '缺省仍探活');
    assert.equal(full.body.accounts[0].browserOnline, true);
  } finally {
    await pool.end();
  }
});

// ── agent-status 五态 ───────────────────────────────────────────────────────

test('agent-status:无 plan → resting/no_active_plan;browserOnline 走探活', async () => {
  const { app, pool } = await createHomeApp();
  try {
    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'resting');
    assert.equal(body.reason, 'no_active_plan');
    assert.equal(body.nextRunAt, null);
    assert.equal(body.withinWindow, false);
    assert.equal(body.currentSlotId, null);
    assert.equal(body.autoRun, true);
    assert.deepEqual(body.quota, { usedLedger: 0, target: 0 });
    assert.equal(body.browserOnline, true);
    assert.ok(typeof body.browserProbedAt === 'string');
    assert.equal(body.authBlock, null);
    assert.equal(body.sourceQuotaBlock, null);
    assert.equal(body.runId, null);
  } finally {
    await pool.end();
  }
});

async function seedBossRights(pool, { account = 1, chatTotal = 50, chatUsed = 0, scrapedAt = `${DAY} 02:00:00` } = {}) {
  await pool.query(
    `insert into boss_recruit_snapshots (boss_account_id, snapshot_date, metrics, quotas, scraped_at)
     values ($1, $2, $3, $4, $5)`,
    [account, DAY, { source: 'test' }, { chat: { total: chatTotal, used: chatUsed }, view: { total: 100, used: 0 } }, scrapedAt]
  );
}

async function seedPlanWithGreetingSlot(pool, plan, { startMinute, endMinute, allocation, jobKey = 'job-p' }) {
  const jobId = await seedJob(pool, { key: jobKey, name: '计划岗位' });
  const planRow = await plan.ensurePlan({ bossAccountId: 1, hrAccountId: null });
  const slot = await plan.upsertSlot({
    planId: planRow.id,
    slotType: 'greeting',
    startMinute,
    endMinute,
    applicableDays: [true, true, true, true, true, true, true],
    jobs: [{ jobId, allocation }]
  });
  return { planRow, slot, jobId };
}

test('agent-status:窗口内 → working/within_window,nextRunAt=null;target 同真源', async () => {
  const { app, pool, plan } = await createHomeApp();
  try {
    const { slot } = await seedPlanWithGreetingSlot(pool, plan, { startMinute: 0, endMinute: 1440, allocation: 5 });
    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'working');
    assert.equal(body.reason, 'within_window');
    assert.equal(body.nextRunAt, null, '窗口内不给下一轮时间');
    assert.equal(body.withinWindow, true);
    assert.equal(body.currentSlotId, slot.id);
    assert.deepEqual(body.quota, { usedLedger: 0, target: 5 });

    // report-stats.target 与 agent-status.quota.target 同真源
    const stats = (await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200)).body.stats;
    assert.equal(stats.target, 5);
  } finally {
    await pool.end();
  }
});

test('report-stats/agent-status target 优先使用 BOSS 官方每日沟通总量,used 仍用本地账本', async () => {
  const { app, pool, plan } = await createHomeApp();
  try {
    const { jobId } = await seedPlanWithGreetingSlot(pool, plan, { startMinute: 0, endMinute: 1440, allocation: 5 });
    const personId = await seedPerson(pool, { geek: 'boss-quota-geek' });
    const jcId = await seedJc(pool, { jobId, personId });
    await seedGreet(pool, { jcId, dedupe: 'boss-quota-greet', createdAt: `${DAY} 03:00:00` });
    await seedBossRights(pool, { chatTotal: 50, chatUsed: 7 });

    const stats = (await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200)).body.stats;
    assert.equal(stats.usedLedger, 1);
    assert.equal(stats.target, 50);
    assert.equal(stats.targetSource, 'boss');

    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.deepEqual(body.quota, { usedLedger: 1, target: 50 });
  } finally {
    await pool.end();
  }
});

test('agent-status:今日窗口未到 → resting/outside_window,nextRunAt=今日下个窗口 start', async () => {
  const { app, pool, plan } = await createHomeApp(); // 注入时钟 12:00
  try {
    await seedPlanWithGreetingSlot(pool, plan, { startMinute: 15 * 60, endMinute: 16 * 60, allocation: 3 });
    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'resting');
    assert.equal(body.reason, 'outside_window');
    assert.equal(body.withinWindow, false);
    assert.equal(body.nextRunAt, new Date(2026, 6, 4, 15, 0, 0, 0).toISOString());
  } finally {
    await pool.end();
  }
});

test('agent-status:今日窗口全过 → nextRunAt=明日首窗 start', async () => {
  const { app, pool, plan } = await createHomeApp(); // 12:00 > 10:00
  try {
    await seedPlanWithGreetingSlot(pool, plan, { startMinute: 9 * 60, endMinute: 10 * 60, allocation: 3 });
    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'resting');
    assert.equal(body.reason, 'outside_window');
    assert.equal(body.nextRunAt, new Date(2026, 6, 5, 9, 0, 0, 0).toISOString());
  } finally {
    await pool.end();
  }
});

test('agent-status:done 用账本口径(低置信也计入)且 nextRunAt 跳到明日首窗', async () => {
  const { app, pool, plan } = await createHomeApp();
  try {
    const { jobId } = await seedPlanWithGreetingSlot(pool, plan, { startMinute: 9 * 60, endMinute: 10 * 60, allocation: 2 });
    const person = await seedPerson(pool, { geek: 'g-done', name: 'D' });
    const jc = await seedJc(pool, { jobId, personId: person });
    await seedGreet(pool, { jcId: jc, dedupe: 'd:1', createdAt: `${DAY} 02:00:00` });
    const person2 = await seedPerson(pool, { geek: 'g-done-2', name: 'D2' });
    const jc2 = await seedJc(pool, { jobId, personId: person2 });
    await seedGreet(pool, { jcId: jc2, dedupe: 'd:2', createdAt: `${DAY} 02:01:00`, confidence: 'low' });

    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    // greeted 口径只有 1(低置信剔除),不足 target;账本口径 2>=2 → done。
    // 若这里失败在 state=resting,多半是有人把 done 判定改回了 greeted —— 禁止(契约 D9)。
    assert.equal(body.state, 'done');
    assert.equal(body.reason, 'quota_reached');
    assert.deepEqual(body.quota, { usedLedger: 2, target: 2 });
    assert.equal(body.nextRunAt, new Date(2026, 6, 5, 9, 0, 0, 0).toISOString(), 'done 跳过今日剩余窗口');

    const stats = (await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200)).body.stats;
    assert.equal(stats.greeted, 1, '展示口径与判定口径有意分叉的对照');
  } finally {
    await pool.end();
  }
});

test('agent-status:活跃 run → working/run_active 带 runId(优先于 within_window)', async () => {
  const { app, pool, plan } = await createHomeApp();
  try {
    await seedPlanWithGreetingSlot(pool, plan, { startMinute: 0, endMinute: 1440, allocation: 9 });
    const runId = await seedRun(pool, { key: 'run-active', status: 'running' });
    const body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'working');
    assert.equal(body.reason, 'run_active');
    assert.equal(body.runId, runId);
  } finally {
    await pool.end();
  }
});

test('agent-status:暂停 → paused/user_paused,autoRun=false;attention 压过 paused', async () => {
  const { app, pool, runtimeState } = await createHomeApp();
  try {
    await runtimeState.pause({ bossAccountId: 1, reason: 'user' });
    let body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'paused');
    assert.equal(body.reason, 'user_paused');
    assert.equal(body.autoRun, false);

    // 登录失效 + 暂停并存 → attention 优先(优先级 attention > paused)
    await pool.query("update boss_accounts set auth_state = 'login_required' where id = 1");
    body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'attention');
    assert.equal(body.reason, 'boss_login_required');

    // 身份漂移不能被首页泛化成“登录过期”,否则会误导用户继续用错号。
    await pool.query("update boss_accounts set auth_state = 'login_required', auth_reason = 'boss_identity_changed' where id = 1");
    body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'attention');
    assert.equal(body.reason, 'boss_identity_changed');
  } finally {
    await pool.end();
  }
});

test('agent-status:authBlock / sourceQuotaBlock 未过期 → attention;过期自动放行', async () => {
  const { app, pool, plan, repository } = await createHomeApp();
  try {
    const { planRow } = await seedPlanWithGreetingSlot(pool, plan, { startMinute: 0, endMinute: 1440, allocation: 9 });

    await repository.setAuthBlock(planRow.id, { blockedUntil: '2027-01-01T00:00:00+08:00', reason: 'boss_risk_verify_blocked' });
    let body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'attention');
    assert.equal(body.reason, 'boss_auth_blocked');
    assert.equal(body.authBlock.reason, 'boss_risk_verify_blocked');
    assert.equal(body.authBlock.blockedUntil, '2027-01-01T00:00:00+08:00');

    // 换成已过期的 authBlock → 放行回 working;再压 sourceQuotaBlock → attention
    await repository.setAuthBlock(planRow.id, { blockedUntil: '2020-01-01T00:00:00+08:00', reason: 'boss_risk_verify_blocked' });
    body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'working');
    assert.equal(body.authBlock, null);

    await repository.setSourceQuotaBlock(planRow.id, { blockedUntil: '2027-01-01T00:00:00+08:00', reason: 'boss_chat_quota_exhausted' });
    body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'attention');
    assert.equal(body.reason, 'source_quota_blocked');
    assert.equal(body.sourceQuotaBlock.reason, 'boss_chat_quota_exhausted');
  } finally {
    await pool.end();
  }
});

test('agent-status:浏览器离线且 autoRun → attention/browser_offline;暂停时不因离线转 attention', async () => {
  const { app, pool, runtimeState } = await createHomeApp({ cdpOk: false });
  try {
    let body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'attention');
    assert.equal(body.reason, 'browser_offline');
    assert.equal(body.browserOnline, false);

    // 用户主动暂停时,离线不算 attention(探活缓存 45s 内直接复用,判定仍正确)
    await runtimeState.pause({ bossAccountId: 1 });
    body = (await request(app).get('/api/toc/agent-status').expect(200)).body;
    assert.equal(body.state, 'paused');
    assert.equal(body.reason, 'user_paused');
  } finally {
    await pool.end();
  }
});

test('agent-status:探活缓存 45s TTL —— 连续两拍只探活一次(可安全 5s 轮询)', async () => {
  const { app, pool, cdpFetch } = await createHomeApp();
  try {
    await request(app).get('/api/toc/agent-status').expect(200);
    await request(app).get('/api/toc/agent-status').expect(200);
    assert.equal(cdpFetch.calls, 1, 'TTL 内第二拍必须命中缓存');
  } finally {
    await pool.end();
  }
});

// ── plans/me job_name ───────────────────────────────────────────────────────

test('GET /api/plans/me slot.jobs[] 直出 job_name(后端 join,其余形状不动)', async () => {
  const { app, pool, plan } = await createHomeApp();
  try {
    const { jobId } = await seedPlanWithGreetingSlot(pool, plan, { startMinute: 540, endMinute: 600, allocation: 7, jobKey: 'job-name-check' });
    const res = await request(app).get('/api/plans/me').expect(200);
    const jobs = res.body.item.slots[0].jobs;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].job_id, jobId);
    assert.equal(jobs[0].job_name, '计划岗位');
    assert.equal(jobs[0].allocation, 7);
    assert.equal(typeof jobs[0].position, 'number');
    assert.deepEqual(jobs[0].metadata, {});
  } finally {
    await pool.end();
  }
});
