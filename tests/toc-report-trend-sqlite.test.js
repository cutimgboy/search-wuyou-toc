// 首页近14天趋势条带端点(对抗评审裁决 A7)+ report-stats 历史日字段收敛
//   GET /api/toc/report-trend?days=N(钳制 1..14;rows 含零行;earliestDate=最早流水日)
// 一致性红线(本产品最大信任伤疤=「数对不上」的防复发闸):
//   任意日 trend.rows[D].usedLedger/greeted/leads/replies === 该日 report-stats 同名口径字段;
// 历史日收敛:date≠服务端今天 → target 只读 plan_slot_runs.snapshot 冻结值;waiting/redDot 系=null。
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

const DAY = '2026-07-04';        // 「今天」;fixture 时间戳 UTC 存储,+8h 后落上海日
const D_1 = '2026-07-03';        // 昨天(近7窗内)
const D_13 = '2026-06-21';       // 窗口首日(前7窗内)
const D_20 = '2026-06-14';       // 窗口外最早流水 → earliestDate
const NOON = () => new Date(`${DAY}T12:00:00`);

async function createTrendApp() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  const candidates = new CandidateService({ pool, planService: plan, clock: NOON });
  const repository = new TocAutomationRepository({ pool });
  const homeReport = new HomeReportService({
    pool,
    planService: plan,
    repository,
    runtimeStateService: runtimeState,
    cdpFetch: async () => ({ json: async () => ({}) }),
    clock: NOON
  });
  const app = createApp({
    pool,
    config: { selfUpgradeEnabled: false },
    services: { candidates, plan, runtimeState, homeReport }
  });
  return { app, pool };
}

async function seedJob(pool, { account = 1, key, name }) {
  const r = await pool.query(
    `insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name)
     values ($1, $2, $3, $4) returning id`,
    [account, `boss:${key}`, key, name]
  );
  return Number(r.rows[0].id);
}

async function seedPerson(pool, { account = 1, geek, phone = null, phoneAt = null }) {
  const r = await pool.query(
    `insert into people (boss_account_id, boss_encrypt_geek_id, name, phone, phone_collected_at)
     values ($1, $2, $2, $3, $4) returning id`,
    [account, geek, phone, phoneAt]
  );
  return Number(r.rows[0].id);
}

async function seedJc(pool, { jobId, personId, createdAt }) {
  const r = await pool.query(
    `insert into job_candidates (job_id, person_id, lifecycle_status, created_at, updated_at)
     values ($1, $2, 'greeted', $3, $3) returning id`,
    [jobId, personId, createdAt]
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

async function seedInbound(pool, { jcId, messageId, sentAt }) {
  await pool.query(
    `insert into candidate_messages (job_candidate_id, boss_message_id, direction, message_type, content_text, sent_at)
     values ($1, $2, 'inbound', 'text', 'msg', $3)`,
    [jcId, messageId, sentAt]
  );
}

// fixture:
//   DAY:  greet ×3(2 high + 1 low)→ usedLedger=3 / greeted=2
//   D_1:  greet ×1(high;该 jc 于 DAY 收到 inbound → cohort replied)+ p2 电话 → leads[D_1]=1
//   D_13: greet ×1(前7窗)
//   D_20: greet ×1(窗口外)→ earliestDate=D_20
//   replies[DAY]=1(D_1 那位候选人的 inbound 到达日=DAY)
//   账号 2:DAY greet ×1(隔离对照)
async function seedTrendFixture(pool) {
  const jobA = await seedJob(pool, { key: 'job-a', name: '销售总监' });
  const p1 = await seedPerson(pool, { geek: 't-g1' });
  const p2 = await seedPerson(pool, { geek: 't-g2', phone: '13800000000', phoneAt: `${D_1} 03:00:00` });
  const p3 = await seedPerson(pool, { geek: 't-g3' });
  const p4 = await seedPerson(pool, { geek: 't-g4' });
  const p5 = await seedPerson(pool, { geek: 't-g5' });
  const p6 = await seedPerson(pool, { geek: 't-g6' });

  const jc1 = await seedJc(pool, { jobId: jobA, personId: p1, createdAt: `${DAY} 01:00:00` });
  const jc2 = await seedJc(pool, { jobId: jobA, personId: p2, createdAt: `${D_1} 01:00:00` });
  const jc3 = await seedJc(pool, { jobId: jobA, personId: p3, createdAt: `${DAY} 01:10:00` });
  const jc4 = await seedJc(pool, { jobId: jobA, personId: p4, createdAt: `${DAY} 01:20:00` });
  const jc5 = await seedJc(pool, { jobId: jobA, personId: p5, createdAt: `${D_13} 01:00:00` });
  const jc6 = await seedJc(pool, { jobId: jobA, personId: p6, createdAt: `${D_20} 01:00:00` });

  await seedGreet(pool, { jcId: jc1, dedupe: 't:1', createdAt: `${DAY} 02:00:00` });
  await seedGreet(pool, { jcId: jc3, dedupe: 't:3', createdAt: `${DAY} 02:10:00`, confidence: 'high' });
  await seedGreet(pool, { jcId: jc4, dedupe: 't:4', createdAt: `${DAY} 02:20:00`, confidence: 'low' });
  await seedGreet(pool, { jcId: jc2, dedupe: 't:2', createdAt: `${D_1} 02:00:00` });
  await seedGreet(pool, { jcId: jc5, dedupe: 't:5', createdAt: `${D_13} 02:00:00` });
  await seedGreet(pool, { jcId: jc6, dedupe: 't:6', createdAt: `${D_20} 02:00:00` });

  // D_1 被打招呼的 jc2 于 DAY 回复(到达日口径归 DAY;cohort 口径归 D_1 的打招呼窗)
  await seedInbound(pool, { jcId: jc2, messageId: 'trend-in-1', sentAt: `${DAY} 05:00:00` });

  // 账号 2 隔离对照
  await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");
  const jobZ = await seedJob(pool, { account: 2, key: 'job-z', name: '账号2岗位' });
  const pz = await seedPerson(pool, { account: 2, geek: 't-gz' });
  const jcZ = await seedJc(pool, { jobId: jobZ, personId: pz, createdAt: `${DAY} 01:00:00` });
  await seedGreet(pool, { jcId: jcZ, dedupe: 't:z', createdAt: `${DAY} 02:00:00` });
}

test('GET /api/toc/report-trend:14 行含零行/双口径/leads/replies/earliestDate/summary', async () => {
  const { app, pool } = await createTrendApp();
  try {
    await seedTrendFixture(pool);
    const res = await request(app).get('/api/toc/report-trend').expect(200);
    const body = res.body;

    assert.equal(body.endDate, DAY);
    assert.equal(body.days, 14);
    assert.equal(body.rows.length, 14);
    assert.equal(body.rows[0].date, D_13);
    assert.equal(body.rows[13].date, DAY);
    assert.equal(body.earliestDate, D_20, 'earliestDate=窗口外最早流水的上海日');
    assert.equal(body.targetByDow.length, 7);

    const byDate = new Map(body.rows.map((r) => [r.date, r]));
    // 双口径:usedLedger 含低置信,greeted 剔除
    assert.equal(byDate.get(DAY).usedLedger, 3);
    assert.equal(byDate.get(DAY).greeted, 2);
    assert.equal(byDate.get(D_1).usedLedger, 1);
    assert.equal(byDate.get(D_13).usedLedger, 1);
    // 零行存在且为 0(如 2026-07-01)
    assert.equal(byDate.get('2026-07-01').usedLedger, 0);
    assert.equal(byDate.get('2026-07-01').leads, 0);
    // leads / replies 落对日
    assert.equal(byDate.get(D_1).leads, 1, 'p2 电话收集日');
    assert.equal(byDate.get(DAY).replies, 1, '到达日口径');
    assert.equal(byDate.get(D_1).replies, 0);

    // summary:近7(6/28-7/4)contacted=4(DAY 3 + D_1 1),replied=1(jc2)→ 25%
    assert.equal(body.summary.last7.contacted, 4);
    assert.equal(body.summary.last7.replied, 1);
    assert.equal(body.summary.last7.convRate, 25);
    assert.equal(body.summary.last7.leads, 1);
    // 前7(6/21-6/27)contacted=1(D_13),无回复
    assert.equal(body.summary.prev7.contacted, 1);
    assert.equal(body.summary.prev7.convRate, 0);
    // earliestDate(6/14)≤ 窗口首日(6/21)→ sufficient
    assert.equal(body.summary.sufficient, true);
  } finally {
    await pool.end();
  }
});

test('report-trend 一致性红线:任意日 trend 行 === 该日 report-stats 同名口径', async () => {
  const { app, pool } = await createTrendApp();
  try {
    await seedTrendFixture(pool);
    const trend = (await request(app).get('/api/toc/report-trend').expect(200)).body;
    const byDate = new Map(trend.rows.map((r) => [r.date, r]));

    for (const date of [DAY, D_1, D_13, '2026-07-01']) {
      const stats = (await request(app).get(`/api/toc/report-stats?date=${date}`).expect(200)).body.stats;
      const row = byDate.get(date);
      assert.equal(row.usedLedger, stats.usedLedger, `${date} usedLedger`);
      assert.equal(row.greeted, stats.greeted, `${date} greeted`);
      assert.equal(row.leads, stats.dedupPeople, `${date} leads===dedupPeople(同一 CTE)`);
      assert.equal(row.replies, stats.responded, `${date} replies===responded(同一 SQL)`);
    }
  } finally {
    await pool.end();
  }
});

test('report-trend days 钳制 1..28 + 按 X-Boss-Account-Id 隔离', async () => {
  const { app, pool } = await createTrendApp();
  try {
    await seedTrendFixture(pool);

    const big = (await request(app).get('/api/toc/report-trend?days=99').expect(200)).body;
    assert.equal(big.days, 28, '分析页四周窗:上限 28');
    const three = (await request(app).get('/api/toc/report-trend?days=3').expect(200)).body;
    assert.equal(three.days, 3);
    assert.equal(three.rows.length, 3);
    assert.equal(three.rows[2].date, DAY);
    // days<14 → 对比窗不完整,sufficient 必为 false(前端降级文案)
    assert.equal(three.summary.sufficient, false);
    const bad = (await request(app).get('/api/toc/report-trend?days=abc').expect(200)).body;
    assert.equal(bad.days, 14);

    // 账号隔离:账号 1 的 DAY 柱不含账号 2 的 greet;账号 2 只见自己
    const a1 = (await request(app).get('/api/toc/report-trend').expect(200)).body;
    assert.equal(a1.rows[13].usedLedger, 3);
    const a2 = (await request(app).get('/api/toc/report-trend').set('X-Boss-Account-Id', '2').expect(200)).body;
    assert.equal(a2.rows[13].usedLedger, 1);
    assert.equal(a2.earliestDate, DAY, '账号 2 最早流水=DAY');
  } finally {
    await pool.end();
  }
});

test('report-trend days=28:窗口左延含零行,summary 恒取尾部14天(与 days=14 逐字段一致)', async () => {
  const { app, pool } = await createTrendApp();
  try {
    await seedTrendFixture(pool);
    const t14 = (await request(app).get('/api/toc/report-trend?days=14').expect(200)).body;
    const t28 = (await request(app).get('/api/toc/report-trend?days=28').expect(200)).body;

    assert.equal(t28.days, 28);
    assert.equal(t28.rows.length, 28);
    assert.equal(t28.rows[27].date, DAY);
    assert.equal(t28.earliestDate, D_20);
    // earliestDate(6/14)之前的行存在且全零(窗口从 6/7 起)
    const preEarliest = t28.rows.filter((r) => r.date < D_20);
    assert.ok(preEarliest.length > 0);
    assert.ok(preEarliest.every((r) => r.usedLedger === 0 && r.leads === 0 && r.replies === 0));
    // 锚死契约:扩窗不改变周对周语义——summary 恒为窗口尾部 14 天的近7 vs 前7
    assert.deepEqual(t28.summary, t14.summary);
    assert.equal(t28.summary.sufficient, true, 'earliest(6/14) ≤ 尾部第14天(6/21) → 对比成立');
    // 尾部 14 行与 days=14 逐行一致(同一份日事实)
    assert.deepEqual(t28.rows.slice(-14), t14.rows);
  } finally {
    await pool.end();
  }
});

test('GET /api/toc/report-byjob-range:账本守恒/cohort 转化/钳制/隔离/只读', async () => {
  const { app, pool } = await createTrendApp();
  try {
    await seedTrendFixture(pool);
    // 追加第二岗位:D_13 一条 greet + 无回复(验证分组与 convRate=0)
    const jobB = await seedJob(pool, { key: 'job-b', name: '大客户经理' });
    const pB = await seedPerson(pool, { geek: 't-gb' });
    const jcB = await seedJc(pool, { jobId: jobB, personId: pB, createdAt: `${D_13} 01:30:00` });
    await seedGreet(pool, { jcId: jcB, dedupe: 't:b1', createdAt: `${D_13} 02:30:00` });

    const body = (await request(app).get('/api/toc/report-byjob-range?days=28').expect(200)).body;
    assert.equal(body.days, 28);
    assert.equal(body.endDate, DAY);
    assert.ok(Array.isArray(body.jobs));
    assert.equal(body.jobs.length, 2);
    // greets 降序:jobA(销售总监)6 条(3+1+1+1) > jobB 1 条
    assert.equal(body.jobs[0].jobName, '销售总监');
    assert.equal(body.jobs[0].greets, 6);
    assert.equal(body.jobs[1].jobName, '大客户经理');
    assert.equal(body.jobs[1].greets, 1);
    // 守恒不变量:Σ岗位账本量 === 同窗 trend 日柱之和(同一账本口径两条聚合路径)
    const trend = (await request(app).get('/api/toc/report-trend?days=28').expect(200)).body;
    const trendSum = trend.rows.reduce((s, r) => s + r.usedLedger, 0);
    assert.equal(body.jobs.reduce((s, j) => s + j.greets, 0), trendSum);
    // cohort:jobA 窗内被打招呼去重 jc=6,其中 jc2 有后续 inbound → replied=1;jobB contacted=1 无回复
    assert.equal(body.jobs[0].contacted, 6);
    assert.equal(body.jobs[0].replied, 1);
    assert.equal(body.jobs[0].convRate, 17);
    assert.equal(body.jobs[1].contacted, 1);
    assert.equal(body.jobs[1].replied, 0);
    assert.equal(body.jobs[1].convRate, 0);

    // days 钳制 + 缺省 28
    assert.equal((await request(app).get('/api/toc/report-byjob-range?days=99').expect(200)).body.days, 28);
    assert.equal((await request(app).get('/api/toc/report-byjob-range').expect(200)).body.days, 28);
    // 账号隔离:账号 2 只见自己的岗位
    const a2 = (await request(app).get('/api/toc/report-byjob-range').set('X-Boss-Account-Id', '2').expect(200)).body;
    assert.equal(a2.jobs.length, 1);
    assert.equal(a2.jobs[0].jobName, '账号2岗位');
    // 只读守卫:连拍两次 payload 一致且流水行数不变(进页零副作用红线)
    const before = Number((await pool.query("select count(*) as n from candidate_actions")).rows[0].n);
    const again = (await request(app).get('/api/toc/report-byjob-range?days=28').expect(200)).body;
    assert.deepEqual(again.jobs, body.jobs);
    const after = Number((await pool.query("select count(*) as n from candidate_actions")).rows[0].n);
    assert.equal(after, before);
  } finally {
    await pool.end();
  }
});

test('report-stats 历史日字段收敛:target 读冻结 slot 快照,waiting/redDot 系=null,今天路径不变', async () => {
  const { app, pool } = await createTrendApp();
  try {
    await seedTrendFixture(pool);

    // 无 slot_run 快照的历史日:不拿当前计划现编分母。
    const noSnapshot = (await request(app).get(`/api/toc/report-stats?date=${D_13}`).expect(200)).body.stats;
    assert.equal(noSnapshot.target, null);
    assert.equal(noSnapshot.targetSource, null);

    // 有 slot_run 快照的历史日:用当日冻结 targetCount,同一 slot 多行只取最新,多 slot 求和。
    const planRow = (await pool.query(
      "insert into recruitment_plans (boss_account_id, status) values (1, 'active') returning id"
    )).rows[0];
    const slotA = (await pool.query(
      `insert into plan_slots (plan_id, slot_type, start_minute, end_minute, applicable_days)
       values ($1, 'greeting', 540, 600, $2) returning id`,
      [planRow.id, JSON.stringify([true, true, true, true, true, true, true])]
    )).rows[0];
    const slotB = (await pool.query(
      `insert into plan_slots (plan_id, slot_type, start_minute, end_minute, applicable_days)
       values ($1, 'greeting', 660, 720, $2) returning id`,
      [planRow.id, JSON.stringify([true, true, true, true, true, true, true])]
    )).rows[0];
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at)
       values ($1, $2, $3, 'completed', $4, $5)`,
      [slotA.id, planRow.id, D_1, JSON.stringify({ jobs: [{ targetCount: 99 }] }), `${D_1} 01:00:00`]
    );
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at)
       values ($1, $2, $3, 'completed', $4, $5)`,
      [slotA.id, planRow.id, D_1, JSON.stringify({ jobs: [{ targetCount: 3 }, { targetCount: 4 }] }), `${D_1} 02:00:00`]
    );
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at)
       values ($1, $2, $3, 'completed', $4, $5)`,
      [slotB.id, planRow.id, D_1, JSON.stringify({ targetCount: 5 }), `${D_1} 03:00:00`]
    );
    await pool.query(
      `insert into boss_recruit_snapshots (boss_account_id, snapshot_date, metrics, quotas, scraped_at)
       values (1, $1, $2, $3, $4)`,
      [D_1, { source: 'test' }, { view: { total: 100, used: 17 } }, `${D_1} 04:00:00`]
    );

    const hist = (await request(app).get(`/api/toc/report-stats?date=${D_1}`).expect(200)).body.stats;
    assert.equal(hist.target, 12);
    assert.equal(hist.targetSource, 'snapshot');
    assert.equal(hist.viewTarget, 100);
    assert.equal(hist.viewTargetSource, 'boss_snapshot');
    assert.equal(hist.waiting, null);
    assert.equal(hist.redDot, null);
    assert.equal(hist.redDotMine, null);
    assert.equal(hist.redDotCand, null);
    // 流水口径字段照常返回
    assert.equal(hist.usedLedger, 1);
    assert.equal(hist.greeted, 1);
    assert.equal(hist.dedupPeople, 1);

    // 今天路径:形状零变化(数字非 null)
    const today = (await request(app).get(`/api/toc/report-stats?date=${DAY}`).expect(200)).body.stats;
    assert.equal(typeof today.target, 'number');
    assert.equal(today.targetSource, 'plan');
    assert.equal(typeof today.waiting, 'number');
    assert.equal(typeof today.redDot, 'number');
  } finally {
    await pool.end();
  }
});
