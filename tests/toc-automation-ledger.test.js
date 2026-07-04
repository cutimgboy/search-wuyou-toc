const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { TocAutomationRepository } = require('../src/services/toc-automation/repository');
const { dateOnly } = require('../src/services/toc-automation/helpers');

// P0 配额止血:控量真值从易丢的 snapshot 段累加迁到 candidate_actions 账本。
// 这些用例锁死三个新仓储方法的 SQL(已用客户真实导出 DB 验证:前端=39/美容=13)。
async function withRepo(cb) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const repo = new TocAutomationRepository({ pool });
  try {
    await cb({ pool, repo });
  } finally {
    await pool.end();
  }
}

async function insertJob(pool, key, name) {
  const r = await pool.query(
    'insert into jobs (job_key, boss_encrypt_job_id, job_name) values ($1, $2, $3) returning id',
    [key, `enc-${key}`, name]
  );
  return r.rows[0].id;
}

// 造一笔真实"已打招呼":新候选人(distinct geek)+ job_candidate + greet_sent 流水,created_at 显式落在某天。
async function insertGreet(pool, jobId, geek, dateStr) {
  const person = await pool.query(
    'insert into people (boss_encrypt_geek_id, name) values ($1, $2) returning id',
    [geek, geek]
  );
  const jc = await pool.query(
    'insert into job_candidates (job_id, person_id) values ($1, $2) returning id',
    [jobId, person.rows[0].id]
  );
  await pool.query(
    `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
     values ($1, 'greet_sent', $2, '{}', $3)`,
    [jc.rows[0].id, `greet:${jobId}:${geek}`, `${dateStr} 02:00:00`]
  );
}

test('ledgerGreetCountForJob 按岗位+当日 distinct 计数,排除其它日期与其它岗位', async () => {
  await withRepo(async ({ pool, repo }) => {
    const frontend = await insertJob(pool, 'boss:fe', '前端开发工程师');
    const beauty = await insertJob(pool, 'boss:beauty', '美容顾问');

    // 复刻客户现场:前端当日 39 个不同的人,美容 13 个
    for (let i = 0; i < 39; i += 1) await insertGreet(pool, frontend, `fe-geek-${i}`, '2026-06-23');
    for (let i = 0; i < 13; i += 1) await insertGreet(pool, beauty, `beauty-geek-${i}`, '2026-06-23');
    // 噪声:昨天的招呼不应计入今天
    for (let i = 0; i < 5; i += 1) await insertGreet(pool, frontend, `fe-yesterday-${i}`, '2026-06-22');

    assert.equal(await repo.ledgerGreetCountForJob(frontend, '2026-06-23'), 39);
    assert.equal(await repo.ledgerGreetCountForJob(beauty, '2026-06-23'), 13);
    assert.equal(await repo.ledgerGreetCountForJob(frontend, '2026-06-22'), 5);
    assert.equal(await repo.ledgerGreetCountForJob(frontend, '2026-06-24'), 0);
    // 入参缺失防御
    assert.equal(await repo.ledgerGreetCountForJob(null, '2026-06-23'), 0);
    assert.equal(await repo.ledgerGreetCountForJob(frontend, null), 0);
  });
});

// ── 日界回归(dateOnly UTC 日 bug)────────────────────────────────────────────
// 账本行归日 = date(created_at,'+8 hours') 上海日;闸传参 runDate 必须落同一自然日。
// 旧 dateOnly 用 toISOString() 取 UTC 日,本地 00:00-08:00 落在昨天:凌晨时段闸查
// 「昨天」的计数、新招呼却归「今天」→ used 冻结不涨,日级配额闸失效(超发向);
// 昨天已打满时则反向把凌晨窗口整段误停。

async function insertGreetAt(pool, jobId, geek, createdAtUtc) {
  const person = await pool.query(
    'insert into people (boss_encrypt_geek_id, name) values ($1, $2) returning id',
    [geek, geek]
  );
  const jc = await pool.query(
    'insert into job_candidates (job_id, person_id) values ($1, $2) returning id',
    [jobId, person.rows[0].id]
  );
  await pool.query(
    `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
     values ($1, 'greet_sent', $2, '{}', $3)`,
    [jc.rows[0].id, `greet:${jobId}:${geek}`, createdAtUtc]
  );
}

test('账本归日:上海凌晨的招呼归今天,不落回 UTC 昨天', async () => {
  await withRepo(async ({ pool, repo }) => {
    const job = await insertJob(pool, 'boss:midnight', '跨日界岗位');
    // 上海 06-23 00:10 = UTC 06-22 16:10 —— UTC 日仍是「昨天」,上海日已是「今天」
    await insertGreetAt(pool, job, 'geek-early-today', '2026-06-22 16:10:00');
    // 上海 06-22 12:00 = UTC 06-22 04:00 —— 真·昨天
    await insertGreetAt(pool, job, 'geek-yesterday', '2026-06-22 04:00:00');
    assert.equal(await repo.ledgerGreetCountForJob(job, '2026-06-23'), 1);
    assert.equal(await repo.ledgerGreetCountForJob(job, '2026-06-22'), 1);
  });
});

test('dateOnly 返回本地自然日:凌晨不回落到 UTC 昨天', () => {
  // 本地 2026-06-23 00:10 —— 旧 toISOString 实现在东八区机器返回 2026-06-22,
  // 与账本行归日错位;新实现在任何时区都返回机器本地日。
  assert.equal(dateOnly(new Date(2026, 5, 23, 0, 10)), '2026-06-23');
  assert.equal(dateOnly(new Date(2026, 5, 23, 23, 59)), '2026-06-23');
  // 非法输入回退「今天(本地)」,不抛
  assert.match(dateOnly('not-a-date'), /^\d{4}-\d{2}-\d{2}$/);
});

test('ledgerGreetCountForPlan 聚合本 plan 全部岗位当日招呼,排除不属于该 plan 的岗位', async () => {
  await withRepo(async ({ pool, repo }) => {
    const frontend = await insertJob(pool, 'boss:fe', '前端开发工程师');
    const beauty = await insertJob(pool, 'boss:beauty', '美容顾问');
    const outsider = await insertJob(pool, 'boss:outsider', '与本 plan 无关的岗位');

    const plan = await pool.query(
      "insert into recruitment_plans (boss_account_id, status, metadata) values (1, 'active', '{}') returning id"
    );
    const planId = plan.rows[0].id;
    const slot = await pool.query(
      `insert into plan_slots (plan_id, slot_type, start_minute, end_minute, applicable_days, metadata)
       values ($1, 'greeting', 540, 660, '[false,true,true,true,true,true,false]', '{"dailyLimit":35}') returning id`,
      [planId]
    );
    const slotId = slot.rows[0].id;
    await pool.query('insert into plan_slot_jobs (slot_id, job_id, allocation, position) values ($1, $2, 20, 0)', [slotId, beauty]);
    await pool.query('insert into plan_slot_jobs (slot_id, job_id, allocation, position) values ($1, $2, 15, 1)', [slotId, frontend]);

    for (let i = 0; i < 39; i += 1) await insertGreet(pool, frontend, `fe-${i}`, '2026-06-23');
    for (let i = 0; i < 13; i += 1) await insertGreet(pool, beauty, `beauty-${i}`, '2026-06-23');
    // 不属于本 plan 的岗位招呼必须被排除
    for (let i = 0; i < 7; i += 1) await insertGreet(pool, outsider, `out-${i}`, '2026-06-23');

    assert.equal(await repo.ledgerGreetCountForPlan(planId, '2026-06-23'), 52);
    assert.equal(await repo.ledgerGreetCountForPlan(planId, '2026-06-22'), 0);
    assert.equal(await repo.ledgerGreetCountForPlan(null, '2026-06-23'), 0);
  });
});

test('updateSlotRun writes greeted_count from candidate_actions ledger', async () => {
  await withRepo(async ({ pool, repo }) => {
    const frontend = await insertJob(pool, 'boss:fe', '前端开发工程师');
    const plan = await pool.query(
      "insert into recruitment_plans (boss_account_id, status, metadata) values (1, 'active', '{}') returning id"
    );
    const slot = await pool.query(
      `insert into plan_slots (plan_id, slot_type, start_minute, end_minute, applicable_days, metadata)
       values ($1, 'greeting', 540, 660, '[false,true,true,true,true,true,false]', '{}') returning id`,
      [plan.rows[0].id]
    );
    await pool.query('insert into plan_slot_jobs (slot_id, job_id, allocation, position) values ($1, $2, 20, 0)', [slot.rows[0].id, frontend]);
    const psr = await pool.query(
      "insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, greeted_count) values ($1, $2, '2026-06-23', 'running', '{}', 0) returning id",
      [slot.rows[0].id, plan.rows[0].id]
    );
    for (let i = 0; i < 3; i += 1) await insertGreet(pool, frontend, `fe-${i}`, '2026-06-23');

    await repo.updateSlotRun({ slotRunId: psr.rows[0].id, status: 'completed', snapshot: '{"segments":[{"greeted":1}]}' });

    const row = await pool.query('select greeted_count from plan_slot_runs where id = $1', [psr.rows[0].id]);
    assert.equal(row.rows[0].greeted_count, 3);
  });
});

test('findActiveSourceRunForSlotRun 只认本 psr 活跃的 source run,忽略 completed 与 inbox_drain', async () => {
  await withRepo(async ({ pool, repo }) => {
    const jobId = await insertJob(pool, 'boss:fe', '前端开发工程师');
    const plan = await pool.query(
      "insert into recruitment_plans (boss_account_id, status, metadata) values (1, 'active', '{}') returning id"
    );
    const slot = await pool.query(
      `insert into plan_slots (plan_id, slot_type, start_minute, end_minute, applicable_days, metadata)
       values ($1, 'greeting', 540, 660, '[false,true,true,true,true,true,false]', '{}') returning id`,
      [plan.rows[0].id]
    );
    const psr = await pool.query(
      "insert into plan_slot_runs (slot_id, plan_id, run_date, snapshot) values ($1, $2, '2026-06-23', '{}') returning id",
      [slot.rows[0].id, plan.rows[0].id]
    );
    const psrId = psr.rows[0].id;

    const mkRun = (key, mode, status, psrCol) => pool.query(
      `insert into sourcing_runs (run_key, job_id, mode, status, plan_slot_run_id) values ($1, $2, $3, $4, $5) returning id`,
      [key, jobId, mode, status, psrCol]
    );

    // 无活跃 source run 时返回 null
    assert.equal(await repo.findActiveSourceRunForSlotRun(psrId), null);

    await mkRun('r-completed', 'source', 'completed', psrId);
    await mkRun('r-drain', 'inbox_drain', 'running', psrId);
    // 已完成 + inbox_drain 都不算"活跃 source run"
    assert.equal(await repo.findActiveSourceRunForSlotRun(psrId), null);

    const running = await mkRun('r-running', 'source', 'running', psrId);
    const active = await repo.findActiveSourceRunForSlotRun(psrId);
    assert.ok(active, '应识别到活跃的 source run');
    assert.equal(active.id, running.rows[0].id);

    // 其它 psr 的活跃 run 不串台
    assert.equal(await repo.findActiveSourceRunForSlotRun(psrId + 999), null);
    assert.equal(await repo.findActiveSourceRunForSlotRun(null), null);
  });
});
