#!/usr/bin/env node
// 开发期手动触发寻源打招呼(source-loop),不走 plan-dispatcher 排班路径,直接跑一轮。
// 跟 dev-run-inbox-drain.js 对称,但寻源是 per-job 跑的(逐岗位扫推荐池),不像 drain 跨 job。
//
// 用法:
//   BOSS_CDP_ENDPOINT=http://127.0.0.1:9223 \
//     node scripts/dev-run-source-loop.js --hr-account-id 6 --job-key '<job_key>' \
//     [--target-count 5] [--dry-run]
//
// 该脚本会:
// 1. 校验 hrAccountId + jobKey 存在且属于该 HR
// 2. 装配跟 server.js 同款的 SourceLoopService(含 LLM + AiFilterEvaluator)
// 3. 创建 mode='source' 的 sourcing_run(run_key 带 dev: 前缀)
// 4. 直接调 sourceLoopService.run({ runId, jobKey, targetCount })
// 5. 打印 stats + 按事件类型分类的 events(高亮关键事件)
//
// --dry-run 把会发 BOSS 副作用的方法 no-op 化:
//   - clickRecommendGreet      ← 主副作用:打招呼
//   - markCandidateUnfit       ← C/D 层命中点不合适
//   其余 inspect/scroll/applyRecommendFilters 保留 —— 后两个不算"对外副作用",
//   applyRecommendFilters 必跑(否则推荐池不对,看不到代码决策的真实行为)。
//
// 不会改 plan_slot_runs,不会影响排班 tick;失败也不影响 plan 状态机。

const { pool } = require('../src/db/pool');
const { config } = require('../src/config');
const { AgentService } = require('../src/services/agent-service');
const { BossCliRunner } = require('../src/services/boss-cli-runner');
const { BossContextStore } = require('../src/services/boss-context-store');
const { BrowserInstanceManager } = require('../src/services/browser-instance-manager');
const { SourceLoopService } = require('../src/services/source-loop-service');
const { LlmEvaluator } = require('../src/services/llm-evaluator');
const { PortalIngestPushService } = require('../src/services/portal-ingest-push-service');

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--hr-account-id' && next) { args.hrAccountId = Number(next); i++; }
    else if (key === '--job-key' && next) { args.jobKey = next; i++; }
    else if (key === '--target-count' && next) { args.targetCount = Number(next); i++; }
    else if (key === '--recommend-tab' && next) { args.recommendTab = next; i++; }
    else if (key === '--dry-run') { args.dryRun = true; }
    else if (key === '--help' || key === '-h') { args.help = true; }
  }
  return args;
}

// 跟踪关注的事件,跑完高亮一下(★ = 副作用 / 决策点;◇ = 状态变化)
const HIGHLIGHT_EVENTS = new Map([
  ['greet_sent', '★'],
  ['greet_failed', '★'],
  ['greet_confirmed_by_state', '★'],
  ['portal_ingest_push_succeeded', '★'],
  ['source_loop_warning', '★'],
  ['candidate_evaluated', '★'],
  ['candidate_resume_stage_skipped', '★'],
  ['candidate_list_prefilter_skipped', '★'],
  ['tag_filter_skipped', '★'],
  ['source_unfit_click_failed', '★'],
  ['recommend_filters_applied', '◇'],
  ['source_loop_started', '◇'],
  ['source_loop_completed', '◇'],
  ['source_loop_blocked', '◇'],
  ['source_loop_inbox_preempted', '◇']
]);

async function loadLlmEvaluator() {
  let { llmApiBase, llmApiKey, llmModel } = {
    llmApiBase: config.llmApiBase,
    llmApiKey: config.llmApiKey,
    llmModel: config.llmModel
  };
  if (!llmApiBase || !llmApiKey || !llmModel) {
    try {
      const res = await pool.query("select key, value from system_config where key in ('llm_api_base','llm_api_key','llm_model')");
      const map = Object.fromEntries(res.rows.map(r => [r.key, r.value]));
      llmApiBase = llmApiBase || map.llm_api_base;
      llmApiKey = llmApiKey || map.llm_api_key;
      llmModel = llmModel || map.llm_model;
    } catch (_) { /* ignore */ }
  }
  if (!llmApiBase || !llmApiKey || !llmModel) {
    console.warn('[dev-source] WARN LLM 未配置 —— source-loop 跑到 LLM 评估会抛错');
    return null;
  }
  return new LlmEvaluator({ apiBase: llmApiBase, apiKey: llmApiKey, model: llmModel });
}

function wrapDryRun(runner) {
  const writeMethods = new Set([
    'clickRecommendGreet',
    'markCandidateUnfit'
  ]);
  const wrapped = Object.create(runner);
  for (const m of writeMethods) {
    if (typeof runner[m] === 'function') {
      wrapped[m] = async (...args) => {
        console.log(`[dev-source DRY] ${m} called with`, JSON.stringify(args[0] || {}, null, 0).slice(0, 200));
        if (m === 'clickRecommendGreet') return { ok: true, greeted: true, confirmed: true };
        if (m === 'markCandidateUnfit') return { ok: true, clicked: true, context: args[0]?.context || 'recommend_detail' };
        return { ok: true };
      };
    }
  }
  return wrapped;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.hrAccountId || !args.jobKey) {
    console.log('Usage: BOSS_CDP_ENDPOINT=http://127.0.0.1:9223 node scripts/dev-run-source-loop.js --hr-account-id <id> --job-key <key> [--target-count 5] [--recommend-tab default] [--dry-run]');
    process.exit(args.help ? 0 : 1);
  }
  const { hrAccountId, jobKey, dryRun, recommendTab } = args;
  const targetCount = args.targetCount || 5;

  // 1. 校验 HR + BOSS 账号
  const hrRes = await pool.query('select id, status, name from hr_accounts where id = $1', [hrAccountId]);
  if (!hrRes.rows[0]) throw new Error(`hr_account ${hrAccountId} not found`);
  console.log(`[dev-source] HR: ${hrRes.rows[0].name} (id=${hrAccountId}, status=${hrRes.rows[0].status})`);

  const bossRes = await pool.query(
    `select id from boss_accounts where hr_account_id = $1 and status = 'active' order by id asc limit 1`,
    [hrAccountId]
  );
  if (!bossRes.rows[0]) throw new Error(`no active boss_account bound to hr_account ${hrAccountId}`);
  console.log(`[dev-source] BOSS account: ${bossRes.rows[0].id}`);

  // 2. 校验 jobKey 存在 + 属于该 HR
  const jobRes = await pool.query(
    `select id, job_key, job_name, status, boss_encrypt_job_id, recommend_filters, sourcing_customization
       from jobs where job_key = $1 and hr_account_id = $2 limit 1`,
    [jobKey, hrAccountId]
  );
  if (!jobRes.rows[0]) {
    throw new Error(`job_key='${jobKey}' not found under hr_account ${hrAccountId}`);
  }
  const job = jobRes.rows[0];
  if (job.status !== 'open') {
    console.warn(`[dev-source] WARN job status=${job.status} (期望 open;非 open 时 BOSS 推荐池可能为空)`);
  }
  console.log(`[dev-source] Job: ${job.job_name} (id=${job.id}, encryptJobId=${(job.boss_encrypt_job_id || '').slice(0, 16)}...)`);
  console.log(`[dev-source]   recommend_filters: ${job.recommend_filters ? JSON.stringify(job.recommend_filters).slice(0, 200) : 'null'}`);
  console.log(`[dev-source]   sourcing_customization: ${job.sourcing_customization ? JSON.stringify(job.sourcing_customization) : 'null'}`);

  // 3. 装配 SourceLoopService(同 server.js)
  let bossCliRunner = new BossCliRunner();
  if (dryRun) bossCliRunner = wrapDryRun(bossCliRunner);
  const browserInstanceManager = new BrowserInstanceManager({ pool, fallbackRunner: bossCliRunner });
  const bossContextStore = config.bossCliEnabled
    ? new BossContextStore({ contextDir: config.bossCliSessionDir })
    : null;
  const agentService = new AgentService({
    pool,
    bossCliRunner,
    bossContextStore,
    browserInstanceManager
  });
  const llmEvaluator = await loadLlmEvaluator();
  const portalIngestPushService = new PortalIngestPushService({
    enabled: !dryRun && config.portalIngestPushEnabled,
    apiBase: config.portalIngestPushApiBase,
    eventsPath: config.portalIngestPushEventsPath,
    authorization: config.portalIngestPushAuthorization,
    tenantCode: config.portalIngestPushTenantCode,
    host: config.portalIngestPushHost,
    timeoutMs: config.portalIngestPushTimeoutMs
  });
  console.log(`[dev-source] Portal ingest push: ${portalIngestPushService.isEnabled() ? 'enabled' : 'disabled'}${dryRun ? ' (dry-run)' : ''}`);
  const sourceLoopService = new SourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    portalIngestPushService,
    targetCount,
    candidateDelayMin: 500,
    candidateDelayMax: 1_500
  });

  // 4. 创建 dev sourcing_run + 解析 per-HR runner
  const run = await agentService.createRun({
    runKey: `dev:source:${hrAccountId}:${job.id}:${Date.now()}`,
    jobKey: job.job_key,
    mode: 'source',
    hrAccountId,
    planSlotRunId: null
  });
  console.log(`[dev-source] sourcing_run created: id=${run.id} run_key=${run.runKey}`);
  await agentService.markRunStarted({ runId: run.id });

  let perInstanceRunner = null;
  let perInstanceId = null;
  try {
    const resolved = await agentService._resolveRunnerForRun(run.id);
    perInstanceRunner = resolved?.runner || null;
    perInstanceId = resolved?.instanceId || null;
    if (perInstanceId) console.log(`[dev-source] acquired browser_instance ${perInstanceId}`);
    if (dryRun && perInstanceRunner) perInstanceRunner = wrapDryRun(perInstanceRunner);
  } catch (err) {
    console.warn(`[dev-source] acquireRunner failed: ${err.message},退回 default bossCliRunner`);
  }

  // 5. 跑
  console.log(`[dev-source] ${dryRun ? '【DRY RUN】' : ''}calling sourceLoopService.run(jobKey=${jobKey}, targetCount=${targetCount})...`);
  const t0 = Date.now();
  let result;
  try {
    result = await sourceLoopService.run({
      runId: run.id,
      jobKey: job.job_key,
      targetCount,
      recommendTab,
      bossCliRunner: perInstanceRunner
    });
    const elapsedMs = Date.now() - t0;
    console.log(`[dev-source] finished in ${elapsedMs}ms:`);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('[dev-source] threw:', err);
    try { await agentService.failRun({ runId: run.id, message: err.message }); } catch (_) {}
    process.exitCode = 1;
  } finally {
    if (perInstanceId) {
      try { await browserInstanceManager.releaseInstance(perInstanceId); } catch (_) {}
    }
  }

  // 6. 事件回放
  const evRes = await pool.query(
    `select occurred_at, event_type, message, payload
       from sourcing_run_events where run_id = $1 order by id asc`,
    [run.id]
  );
  console.log(`\n[dev-source] events (${evRes.rows.length}):`);
  const counts = {};
  for (const ev of evRes.rows) {
    counts[ev.event_type] = (counts[ev.event_type] || 0) + 1;
    const tag = HIGHLIGHT_EVENTS.get(ev.event_type) || ' ';
    const action = ev.payload?.action ? ` action=${ev.payload.action}` : '';
    const reason = ev.payload?.reason ? ` reason=${ev.payload.reason}` : '';
    console.log(`  ${tag} ${ev.occurred_at.toISOString()} [${ev.event_type}] ${ev.message || ''}${action}${reason}`);
  }
  console.log('\n[dev-source] event_type counts:');
  for (const [t, c] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    const star = HIGHLIGHT_EVENTS.get(t) || '';
    console.log(`  ${c.toString().padStart(3)} ${t}${star ? ' ' + star : ''}`);
  }

  await pool.end();
}

main().catch((err) => {
  console.error('[dev-source] fatal:', err);
  pool.end().catch(() => {});
  process.exit(1);
});
