#!/usr/bin/env node
// 开发期手动触发末段查漏补缺 (reconcile),不走 plan-dispatcher 排班路径,直接跑一轮。
//
// 用法:
//   node scripts/dev-run-reconcile.js --hr-account-id <id>
//
// 该脚本会:
// 1. 选定 hrAccountId 对应的 active boss_account / browser_instance
// 2. 创建一个 mode='reconcile' 的 sourcing_run(run_key 带 dev: 前缀,容易识别)
// 3. 直接调用 reconcileLoopService.run({ runId, hrAccountId })
// 4. 打印 stats 与 events,完事退出
//
// 前置条件:
// - 本地 SQLite 可连 (DATABASE_URL)
// - Chrome devtools 可达 (BOSS_CDP_ENDPOINT,默认 127.0.0.1:9222 —— 客户端实例时
//   改成对应端口,例如本地直接连 9223 时设置 BOSS_CDP_ENDPOINT=http://127.0.0.1:9223)
// - BOSS 沟通页处于已登录状态(扫码登录过)
//
// 不会改 plan_slot_runs,不会影响正常的排班 tick;失败也不会改变 plan 状态机。

const { pool } = require('../src/db/pool');
const { config } = require('../src/config');
const { AgentService } = require('../src/services/agent-service');
const { BossCliRunner } = require('../src/services/boss-cli-runner');
const { BossContextStore } = require('../src/services/boss-context-store');
const { BrowserInstanceManager } = require('../src/services/browser-instance-manager');
const { ReconcileLoopService } = require('../src/services/reconcile-loop-service');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--hr-account-id' && next) { args.hrAccountId = Number(next); i++; }
    else if (key === '--help' || key === '-h') { args.help = true; }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.hrAccountId) {
    console.log('Usage: node scripts/dev-run-reconcile.js --hr-account-id <id>');
    process.exit(args.help ? 0 : 1);
  }

  const hrAccountId = args.hrAccountId;

  // 校验 hr_account 存在 + active
  const hrRes = await pool.query(
    'select id, status, name from hr_accounts where id = $1 limit 1',
    [hrAccountId]
  );
  if (!hrRes.rows[0]) throw new Error(`hr_account ${hrAccountId} not found`);
  if (hrRes.rows[0].status !== 'active') {
    console.warn(`[dev-reconcile] WARN hr_account ${hrAccountId} status=${hrRes.rows[0].status} (期望 active)`);
  }
  console.log(`[dev-reconcile] HR: ${hrRes.rows[0].name} (id=${hrAccountId})`);

  // 校验有 active boss_account 绑定
  const bossRes = await pool.query(
    `select id from boss_accounts where hr_account_id = $1 and status = 'active' order by id asc limit 1`,
    [hrAccountId]
  );
  if (!bossRes.rows[0]) {
    throw new Error(`no active boss_account bound to hr_account ${hrAccountId}`);
  }
  console.log(`[dev-reconcile] BOSS account: ${bossRes.rows[0].id}`);

  // 选 active job 占位 (createRun 要求 jobKey 才能落 sourcing_runs.job_id)
  const jobRes = await pool.query(
    `select id, job_key, job_name from jobs where hr_account_id = $1 and status = 'open' order by id asc limit 1`,
    [hrAccountId]
  );
  if (!jobRes.rows[0]) {
    throw new Error(`no open job under hr_account ${hrAccountId} (reconcile 至少需要一个 active job 当 run owner)`);
  }
  const ownerJobKey = jobRes.rows[0].job_key;
  console.log(`[dev-reconcile] Owner job: ${jobRes.rows[0].job_name} (key=${ownerJobKey})`);

  // 装配最小服务集 —— 跟 server.js 同款依赖,但只取 reconcile 用到的那几个。
  const bossCliRunner = new BossCliRunner();
  const browserInstanceManager = new BrowserInstanceManager({
    pool,
    fallbackRunner: bossCliRunner
  });
  const bossContextStore = config.bossCliEnabled
    ? new BossContextStore({ contextDir: config.bossCliSessionDir })
    : null;
  const agentService = new AgentService({
    pool,
    bossCliRunner,
    bossContextStore,
    browserInstanceManager
  });
  const reconcileLoopService = new ReconcileLoopService({
    bossCliRunner,
    agentService,
    pool
  });

  const run = await agentService.createRun({
    runKey: `dev:reconcile:${hrAccountId}:${Date.now()}`,
    jobKey: ownerJobKey,
    mode: 'reconcile',
    hrAccountId,
    planSlotRunId: null
  });
  console.log(`[dev-reconcile] sourcing_run created: id=${run.id} run_key=${run.runKey}`);

  await agentService.markRunStarted({ runId: run.id });

  // 解析 per-HR 浏览器实例(同 plan-dispatcher 走的路径),保证 reconcile 跑在正确
  // 的 Chrome 上(多账号场景);失败就退回 default bossCliRunner。
  let perInstanceRunner = null;
  let perInstanceId = null;
  try {
    const resolved = await agentService._resolveRunnerForRun(run.id);
    perInstanceRunner = resolved?.runner || null;
    perInstanceId = resolved?.instanceId || null;
    if (perInstanceId) console.log(`[dev-reconcile] acquired browser_instance ${perInstanceId}`);
  } catch (err) {
    console.warn(`[dev-reconcile] acquireRunner failed: ${err.message},退回 default bossCliRunner`);
  }

  const t0 = Date.now();
  try {
    const result = await reconcileLoopService.run({
      runId: run.id,
      hrAccountId,
      bossCliRunner: perInstanceRunner
    });
    const elapsedMs = Date.now() - t0;
    console.log('[dev-reconcile] reconcile finished:', JSON.stringify(result, null, 2));
    console.log(`[dev-reconcile] elapsed=${elapsedMs}ms`);
  } catch (err) {
    console.error('[dev-reconcile] reconcile threw:', err);
    try {
      await agentService.failRun({ runId: run.id, message: err.message });
    } catch (_) { /* ignore */ }
    process.exitCode = 1;
  } finally {
    if (perInstanceId) {
      try { await browserInstanceManager.releaseInstance(perInstanceId); } catch (_) { /* idempotent */ }
    }
  }

  // 打印本次 run 的 events 摘要(stage='reconcile_loop' / 'plan_dispatcher')。
  const evRes = await pool.query(
    `select occurred_at, event_type, message
       from sourcing_run_events
      where run_id = $1
      order by occurred_at asc, id asc`,
    [run.id]
  );
  console.log(`[dev-reconcile] events (${evRes.rows.length}):`);
  for (const ev of evRes.rows) {
    console.log(`  ${ev.occurred_at.toISOString()} [${ev.event_type}] ${ev.message || ''}`);
  }

  await pool.end();
}

main().catch((err) => {
  console.error('[dev-reconcile] fatal:', err);
  pool.end().catch(() => {});
  process.exit(1);
});
