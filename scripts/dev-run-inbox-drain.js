#!/usr/bin/env node
// 开发期手动触发 inbox_drain (消红点),不走 plan-dispatcher 排班路径,直接拼好
// inboxDrainContext 跑一轮 followup-loop。专门用来验证本次重构的核心路径:
//   - 寻源定制 per-job interactionTypes 透传(sourcingByJobKey)
//   - #processOneThread 新流程:B 层 unfit + missing 驱动 + LLM 改 prompt
//
// 用法:
//   BOSS_CDP_ENDPOINT=http://127.0.0.1:9223 \
//     node scripts/dev-run-inbox-drain.js --hr-account-id 6 [--max-threads 5] [--dry-run]
//
// 该脚本会:
// 1. 选定 hrAccountId,装配跟 server.js 同款的 FollowupLoopService(含 LLM)
// 2. 拉 HR 名下所有 active job + 各自 jobContext + sourcing_customization,
//    复刻 plan-dispatcher #runInboxDrain 的 inboxDrainContext 三件套
// 3. 创建 mode='inbox_drain' 的 sourcing_run(run_key 带 dev: 前缀)
// 4. 直接调 followupLoopService.run({ mode: 'inbox_drain', inboxDrainContext, ... })
// 5. 打印 stats + 按事件类型分类的 events(高亮本次新事件)
//
// 与 dev-run-reconcile.js 的关系:reconcile 是末段补打查漏补缺,跑 ReconcileLoopService;
// 本脚本是消红点,跑 FollowupLoopService.#processOneThread —— 才是本次重构的主路径。
//
// 不会改 plan_slot_runs,不会影响正常的排班 tick;失败也不影响 plan 状态机。
// **会** 触发 BOSS 真实 UI 操作(发消息 / 点求简历 / 换电话 / 换微信 / 点不合适),
// 用 --dry-run 跳过 BOSS 副作用(只看 missing 计算和 LLM 决策,不真发不真点)。

const { pool } = require('../src/db/pool');
const { config } = require('../src/config');
const { AgentService } = require('../src/services/agent-service');
const { BossCliRunner } = require('../src/services/boss-cli-runner');
const { BossContextStore } = require('../src/services/boss-context-store');
const { BrowserInstanceManager } = require('../src/services/browser-instance-manager');
const { FollowupLoopService } = require('../src/services/followup-loop-service');
const { LlmEvaluator } = require('../src/services/llm-evaluator');
const { PortalIngestPushService } = require('../src/services/portal-ingest-push-service');

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--hr-account-id' && next) { args.hrAccountId = Number(next); i++; }
    else if (key === '--max-threads' && next) { args.maxThreads = Number(next); i++; }
    else if (key === '--dry-run') { args.dryRun = true; }
    else if (key === '--help' || key === '-h') { args.help = true; }
  }
  return args;
}

// 本次重构新加的事件,跑完高亮一下
const NEW_EVENTS = new Set([
  'followup_filter_unfit',
  'followup_skipped_no_engagement',
  'followup_skipped_nothing_to_do',
  'followup_request_resume_blocked',
  'portal_ingest_push_succeeded',
  'followup_loop_warning',
  'candidate_evaluated' // action 字段值是新的 reply_with_actions / closing_reply
]);

async function loadLlmEvaluator() {
  // 复刻 server.js 的两段式装载:先 env,再 system_config DB 行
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
    console.warn('[dev-drain] WARN LLM 未配置 (env+system_config 都空) —— #generateReplyForActions 会抛错,只能看到匹配度 gate / missing 计算 / 跳过路径');
    return null;
  }
  return new LlmEvaluator({ apiBase: llmApiBase, apiKey: llmApiKey, model: llmModel });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.hrAccountId) {
    console.log('Usage: BOSS_CDP_ENDPOINT=http://127.0.0.1:9223 node scripts/dev-run-inbox-drain.js --hr-account-id <id> [--max-threads 5] [--dry-run]');
    process.exit(args.help ? 0 : 1);
  }
  const { hrAccountId, dryRun } = args;
  const maxThreads = args.maxThreads || 5;

  // ── 1. 前置校验
  const hrRes = await pool.query('select id, status, name from hr_accounts where id = $1 limit 1', [hrAccountId]);
  if (!hrRes.rows[0]) throw new Error(`hr_account ${hrAccountId} not found`);
  console.log(`[dev-drain] HR: ${hrRes.rows[0].name} (id=${hrAccountId}, status=${hrRes.rows[0].status})`);

  const bossRes = await pool.query(
    `select id from boss_accounts where hr_account_id = $1 and status = 'active' order by id asc limit 1`,
    [hrAccountId]
  );
  if (!bossRes.rows[0]) throw new Error(`no active boss_account bound to hr_account ${hrAccountId}`);
  console.log(`[dev-drain] BOSS account: ${bossRes.rows[0].id}`);

  // ── 2. 拉 HR 名下所有 active job(复刻 plan-dispatcher #listHrActiveJobs)
  const jobsRes = await pool.query(
    `select id, job_key, job_name, boss_encrypt_job_id, sourcing_customization
       from jobs where hr_account_id = $1 and status = 'open' order by id asc`,
    [hrAccountId]
  );
  const hrJobs = jobsRes.rows;
  if (hrJobs.length === 0) throw new Error(`no open job under hr_account ${hrAccountId}`);
  console.log(`[dev-drain] active jobs (${hrJobs.length}):`);
  for (const j of hrJobs) {
    const src = j.sourcing_customization;
    const srcLabel = src ? `interactionTypes=${JSON.stringify(src.interactionTypes || ['(default)'])}` : 'sourcing_customization=NULL → 默认 ["request_resume"]';
    console.log(`  - ${j.job_name} (id=${j.id}, encryptJobId=${j.boss_encrypt_job_id?.slice(0, 16) || '?'}...) ${srcLabel}`);
  }

  // ── 3. 装配 FollowupLoopService(同 server.js 那套)
  let bossCliRunner = new BossCliRunner();
  if (dryRun) {
    bossCliRunner = wrapDryRun(bossCliRunner);
  }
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
  console.log(`[dev-drain] Portal ingest push: ${portalIngestPushService.isEnabled() ? 'enabled' : 'disabled'}${dryRun ? ' (dry-run)' : ''}`);
  const followupLoopService = new FollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    portalIngestPushService,
    maxThreads,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  // ── 4. 构建 inboxDrainContext 三件套(复刻 #runInboxDrain 1009-1028)
  const jobsByEncryptId = new Map();
  const jobContextByJobKey = new Map();
  const sourcingByJobKey = new Map();
  for (const j of hrJobs) {
    if (j.boss_encrypt_job_id) jobsByEncryptId.set(j.boss_encrypt_job_id, j);
    try {
      const ctx = await agentService.getJobAutomationContext(j.job_key);
      jobContextByJobKey.set(j.job_key, ctx);
    } catch (e) {
      console.warn(`[dev-drain] WARN jobContext for ${j.job_key} unavailable: ${e.message}`);
    }
    if (j.sourcing_customization && typeof j.sourcing_customization === 'object') {
      sourcingByJobKey.set(j.job_key, j.sourcing_customization);
    }
  }
  console.log(`[dev-drain] inboxDrainContext: jobs=${jobsByEncryptId.size}, jobContexts=${jobContextByJobKey.size}, sourcingConfigs=${sourcingByJobKey.size}`);

  // ── 5. 创建 dev sourcing_run + 解析 per-HR runner
  const ownerJobKey = hrJobs[0].job_key;
  const run = await agentService.createRun({
    runKey: `dev:inbox_drain:${hrAccountId}:${Date.now()}`,
    jobKey: ownerJobKey,
    mode: 'inbox_drain',
    hrAccountId,
    planSlotRunId: null
  });
  console.log(`[dev-drain] sourcing_run created: id=${run.id} run_key=${run.runKey}`);
  await agentService.markRunStarted({ runId: run.id });

  let perInstanceRunner = null;
  let perInstanceId = null;
  try {
    const resolved = await agentService._resolveRunnerForRun(run.id);
    perInstanceRunner = resolved?.runner || null;
    perInstanceId = resolved?.instanceId || null;
    if (perInstanceId) console.log(`[dev-drain] acquired browser_instance ${perInstanceId}`);
    if (dryRun && perInstanceRunner) perInstanceRunner = wrapDryRun(perInstanceRunner);
  } catch (err) {
    console.warn(`[dev-drain] acquireRunner failed: ${err.message},退回 default bossCliRunner`);
  }

  // ── 6. 真正跑
  console.log(`[dev-drain] ${dryRun ? '【DRY RUN】' : ''}calling followupLoopService.run(mode=inbox_drain, maxThreads=${maxThreads})...`);
  const t0 = Date.now();
  let result;
  try {
    result = await followupLoopService.run({
      runId: run.id,
      jobKey: ownerJobKey,
      mode: 'inbox_drain',
      maxThreads,
      bossCliRunner: perInstanceRunner,
      inboxDrainContext: { jobsByEncryptId, jobContextByJobKey, sourcingByJobKey }
    });
    const elapsedMs = Date.now() - t0;
    console.log(`[dev-drain] finished in ${elapsedMs}ms:`);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('[dev-drain] threw:', err);
    try { await agentService.failRun({ runId: run.id, message: err.message }); } catch (_) {}
    process.exitCode = 1;
  } finally {
    if (perInstanceId) {
      try { await browserInstanceManager.releaseInstance(perInstanceId); } catch (_) {}
    }
  }

  // ── 7. 事件回放
  const evRes = await pool.query(
    `select occurred_at, event_type, message, payload
       from sourcing_run_events where run_id = $1 order by id asc`,
    [run.id]
  );
  console.log(`\n[dev-drain] events (${evRes.rows.length}):`);
  const counts = {};
  for (const ev of evRes.rows) {
    counts[ev.event_type] = (counts[ev.event_type] || 0) + 1;
    const isNew = NEW_EVENTS.has(ev.event_type);
    const tag = isNew ? '★' : ' ';
    const action = ev.payload?.action ? ` action=${ev.payload.action}` : '';
    const missing = ev.payload?.missing ? ` missing=${JSON.stringify(ev.payload.missing)}` : '';
    const collected = ev.payload?.collected ? ` collected=${JSON.stringify(ev.payload.collected)}` : '';
    console.log(`  ${tag} ${ev.occurred_at.toISOString()} [${ev.event_type}] ${ev.message || ''}${action}${missing}${collected}`);
  }
  console.log('\n[dev-drain] event_type counts:');
  for (const [t, c] of Object.entries(counts).sort((a, b) => b[1] - a[1])) {
    const star = NEW_EVENTS.has(t) ? ' ★' : '';
    console.log(`  ${c.toString().padStart(3)} ${t}${star}`);
  }

  await pool.end();
}

// 把 runner 上所有"会修改 BOSS 状态"的方法(sendChatMessage / clickRequestResume /
// clickExchangeAction / markCandidateUnfit / resumeDownload 等)换成 no-op,
// 保留 inspect* / peek* / click row 等只读或仅切换 UI 视图的方法。
function wrapDryRun(runner) {
  const writeMethods = new Set([
    'sendChatMessage',
    'clickRequestResume',
    'clickExchangeAction',
    'markCandidateUnfit',
    'resumeDownload',
    'acceptResumeConsent',
    'acceptContactRequestConsent'
  ]);
  const wrapped = Object.create(runner);
  for (const m of writeMethods) {
    if (typeof runner[m] === 'function') {
      wrapped[m] = async (...args) => {
        console.log(`[dev-drain DRY] ${m} called with`, JSON.stringify(args[0] || {}, null, 0).slice(0, 200));
        // 返回各方法的"成功"形态,让 followup-loop 把它当成功继续推进
        if (m === 'sendChatMessage') return { ok: true, sent: true, verified: true };
        if (m === 'clickRequestResume') return { ok: true, confirmed: true };
        if (m === 'clickExchangeAction') return { ok: true, requested: true, confirmed: true };
        if (m === 'markCandidateUnfit') return { ok: true, clicked: true, context: args[0]?.context };
        if (m === 'resumeDownload') return { ok: true, fileName: 'dry-run.pdf', sha256: null };
        if (m === 'acceptResumeConsent') return { ok: true, accepted: true };
        if (m === 'acceptContactRequestConsent') return { ok: true, accepted: true, contactType: null, exchangeCollected: false };
        return { ok: true };
      };
    }
  }
  return wrapped;
}

main().catch((err) => {
  console.error('[dev-drain] fatal:', err);
  pool.end().catch(() => {});
  process.exit(1);
});
