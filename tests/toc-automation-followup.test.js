const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');
const { TocAutomationService, buildInboxDrainMaps } = require('../src/services/toc-automation-service');

const immediateSleep = async () => {};

function drainResult(overrides = {}) {
  return {
    ok: true,
    stats: {
      processed: 0,
      replied: 0,
      messagesSynced: 0,
      resumeRequested: 0,
      consentAccepted: 0,
      attachmentFound: 0,
      resumeDownloaded: 0,
      ...overrides
    }
  };
}

// 真 in-memory SQLite + 真 service(验证 SQL 在 SQLite 跑通);只 stub 浏览器侧 loop/runner。
// peekSeq:bossCliRunner.peekChatUnreadCount 的返回序列(每元素 {count} 或 'throw');
//   不传 bossCliRunner 时(peekSeq=null) #peekResidualBadge 立即返回 0、不 retry(测 rechat-only 用)。
async function withFollowupAutomation(callback, { peekSeq = null, llmConfigChecker = null, bossCliRunner: bossCliRunnerOverride = null, followupResults = null, automationOptions = {} } = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });

  const sourceCalls = [];
  const sourceLoopService = {
    async run(payload) {
      sourceCalls.push(payload);
      await agent.recordRunEvent({
        runId: payload.runId, eventType: 'source_loop_stubbed', stage: 'source_loop',
        message: 'stubbed source', payload: {}
      });
      return { ok: true, stats: { greeted: 1 } };
    }
  };

  const followupCalls = [];
  const followupLoopService = {
    async run(payload) {
      const runIndex = followupCalls.length;
      followupCalls.push(payload);
      // 复刻 source stub:loop 跑时浏览器应 busy 于本 run
      const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
      assert.equal(browser.rows[0].status, 'busy');
      assert.equal(Number(browser.rows[0].current_run_id), Number(payload.runId));
      await agent.recordRunEvent({
        runId: payload.runId, eventType: 'followup_loop_stubbed', stage: 'followup_loop',
        message: `stubbed ${payload.mode}`, payload: { mode: payload.mode }
      });
      if (Array.isArray(followupResults) && followupResults.length) {
        const result = followupResults[Math.min(runIndex, followupResults.length - 1)];
        return typeof result === 'function' ? result(payload, runIndex) : result;
      }
      return { ok: true, stats: { mode: payload.mode } };
    }
  };

  let bossCliRunner = bossCliRunnerOverride;
  if (!bossCliRunner && Array.isArray(peekSeq)) {
    let i = 0;
    bossCliRunner = {
      async peekChatUnreadCount() {
        const v = peekSeq[Math.min(i, peekSeq.length - 1)];
        i += 1;
        if (v === 'throw') throw new Error('peek boom');
        return v;
      }
    };
  }

  const automation = new TocAutomationService({
    pool, agentService: agent, jobService: jobs, planService: plan,
    runtimeStateService: runtimeState, sourceLoopService, followupLoopService, bossCliRunner,
    llmConfigChecker,
    nowProvider: () => new Date('2026-06-02T10:15:00+08:00'),
    inboxDrainSleep: immediateSleep,
    ...automationOptions
  });

  try {
    await callback({ pool, agent, jobs, plan, runtimeState, automation, sourceCalls, followupCalls });
  } finally {
    await pool.end();
  }
}

// 建一个 greeting slot + 一个 job,可选设 slot.metadata / slot-job metadata 与 job.sourcing_customization。
async function seedPlan({ pool, jobs, plan }, { metadata = null, slotJobMetadata = null, sourcing = null } = {}) {
  await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }] });
  const planRow = await plan.ensurePlan({ bossAccountId: 1 });
  await plan.upsertSlot({
    planId: planRow.id, slotType: 'greeting', startMinute: 9 * 60, endMinute: 11 * 60,
    applicableDays: [true, true, true, true, true, true, true],
    jobs: [{ jobId: 1, allocation: 7, position: 0, ...(slotJobMetadata ? { metadata: slotJobMetadata } : {}) }]
  });
  if (metadata) await pool.query('update plan_slots set metadata = $1 where plan_id = $2', [JSON.stringify(metadata), planRow.id]);
  if (sourcing) await pool.query('update jobs set sourcing_customization = $1 where id = 1', [JSON.stringify(sourcing)]);
  return planRow;
}

async function insertGreet(pool, jobId, geek, dateStr) {
  const person = await pool.query(
    'insert into people (boss_encrypt_geek_id, name) values ($1, $2) returning id',
    [geek, geek]
  );
  const candidate = await pool.query(
    'insert into job_candidates (job_id, person_id) values ($1, $2) returning id',
    [jobId, person.rows[0].id]
  );
  await pool.query(
    `insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
     values ($1, 'greet_sent', $2, '{}', $3)`,
    [candidate.rows[0].id, `greet:${jobId}:${geek}`, `${dateStr} 02:00:00`]
  );
}

// ── lightweight inbox watcher：空闲工作窗口内只 peek badge，发现红点按人类节奏 drain ──
// humanize 关（发现即回）下验证 badge>0 走通到 inbox_drain（bindTarget/peek/maxThreads）。
test('watchInboxOnceForAccount: badge>0 触发 inbox_drain（humanize 关）', async () => {
  const runnerCalls = [];
  const bossCliRunner = {
    async bindTarget(payload) {
      runnerCalls.push(['bindTarget', payload]);
      return { ok: true, session: { runId: payload.runId, targetId: 'target-1' } };
    },
    async peekChatUnreadCount(payload) {
      runnerCalls.push(['peekChatUnreadCount', payload]);
      return { ok: true, count: 4 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const res = await automation.watchInboxOnceForAccount(1, new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    assert.equal(res.reason, 'inbox_watcher_badge');
    assert.equal(res.badge, 4);
    await res.finished;

    assert.equal(followupCalls.length, 1);
    assert.equal(followupCalls[0].mode, 'inbox_drain');
    assert.equal(followupCalls[0].maxThreads, 8);
    assert.deepEqual(runnerCalls[0], ['bindTarget', { runId: 'inbox-watcher-1', mode: 'inbox_watcher' }]);
    assert.deepEqual(runnerCalls[1], ['peekChatUnreadCount', { runId: 'inbox-watcher-1' }]);
  }, { bossCliRunner, automationOptions: { inboxReplyHumanizeEnabled: false } });
});

test('watchInboxOnceForAccount: 自动消红点后保护 source，不让 watcher 连续抢回沟通页', async () => {
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: peekCalls === 1 ? 4 : 0 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls, sourceCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const t0 = new Date('2026-06-02T10:15:00+08:00');
    const first = await automation.watchInboxOnceForAccount(1, t0);
    assert.equal(first.handled, true);
    assert.equal(first.reason, 'inbox_watcher_badge');
    await first.finished;
    assert.equal(followupCalls.length, 1);

    const protectedResult = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(protectedResult.handled, false);
    assert.equal(protectedResult.reason, 'source_protection_window');
    assert.ok(protectedResult.protectedUntil);
    assert.equal(followupCalls.length, 1, '保护窗口内 watcher 不应连续启动第二个 drain');
    assert.equal(peekCalls, 1, '保护窗口应在 peek badge 前生效,避免继续触达 BOSS 沟通页');

    const tick = await automation.tickForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(tick.handled, true, '保护窗口不阻止 plan tick 回到 source');
    await tick.finished;
    assert.ok(sourceCalls.length >= 1, 'source 至少获得一次执行机会');
  }, {
    bossCliRunner,
    followupResults: [drainResult({ processed: 1 })],
    automationOptions: {
      inboxReplyHumanizeEnabled: false,
      sourceProtectionAfterDrainMs: 120_000,
      singleStepDispatch: true
    }
  });
});

test('watchInboxOnceForAccount: source 保护窗口清理旧 reply-delay fireAt', async () => {
  let currentNow = new Date('2026-06-02T10:00:00+08:00');
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 4 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    automation._lastInboxDrainAtByAccount.set(1, new Date('2026-06-02T09:55:00+08:00').getTime());
    currentNow = new Date('2026-06-02T10:00:00+08:00');
    const pending = await automation.watchInboxOnceForAccount(1, currentNow);
    assert.equal(pending.reason, 'reply_delay_pending');
    assert.equal(followupCalls.length, 0);
    assert.equal(peekCalls, 1);

    currentNow = new Date('2026-06-02T10:00:01+08:00');
    const backgroundDrain = await automation.inboxDrain.launchDrainRun({
      reason: 'periodic_active_window',
      badge: 4,
      now: currentNow,
      bossAccountId: 1
    });
    await backgroundDrain.finished;
    assert.equal(followupCalls.length, 1);

    currentNow = new Date('2026-06-02T10:00:02+08:00');
    const protectedResult = await automation.watchInboxOnceForAccount(1, currentNow);
    assert.equal(protectedResult.reason, 'source_protection_window');
    assert.equal(peekCalls, 1, '保护窗口在 peek 前返回');

    currentNow = new Date('2026-06-02T10:02:02+08:00');
    const afterProtection = await automation.watchInboxOnceForAccount(1, currentNow);
    assert.equal(afterProtection.reason, 'reply_delay_pending', '保护窗口过期后应重新计算 humanize delay,而不是复用旧 fireAt 立即 drain');
    assert.equal(followupCalls.length, 1);
    assert.equal(peekCalls, 2);
  }, {
    bossCliRunner,
    followupResults: [drainResult({ processed: 1 })],
    automationOptions: {
      rng: () => 0.005,
      sourceProtectionAfterDrainMs: 120_000,
      singleStepDispatch: true,
      nowProvider: () => currentNow
    }
  });
});

// 保护窗口只拦截窗口内的 watcher；过期后 watcher 应恢复 drain。
// 这里不跑 source tick,避免 source 收尾 post_run_peek 重新刷新保护窗口。
test('watchInboxOnceForAccount: 保护窗口过期后 watcher 恢复消红点', async () => {
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 4 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const t0 = new Date('2026-06-02T10:15:00+08:00');
    const first = await automation.watchInboxOnceForAccount(1, t0);
    await first.finished;
    assert.equal(followupCalls.length, 1);

    const protectedResult = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(protectedResult.reason, 'source_protection_window');
    assert.equal(followupCalls.length, 1);
    assert.equal(peekCalls, 1);

    const expired = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 121_000));
    assert.equal(expired.handled, true);
    assert.equal(expired.reason, 'inbox_watcher_badge');
    await expired.finished;
    assert.equal(followupCalls.length, 2);
    assert.equal(peekCalls, 2);
  }, {
    bossCliRunner,
    followupResults: [drainResult({ processed: 1 })],
    automationOptions: { inboxReplyHumanizeEnabled: false, sourceProtectionAfterDrainMs: 120_000 }
  });
});

// periodic_peek_failsafe 这类 badge=0 的空跑 drain 不应开启保护窗口；否则之后新红点会被挡住。
test('watchInboxOnceForAccount: 空跑 drain 后新红点不被保护窗口挡住', async () => {
  const peekCounts = [0, 4];
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      const count = peekCounts[Math.min(peekCalls, peekCounts.length - 1)];
      peekCalls += 1;
      return { ok: true, count };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    const t0 = new Date('2026-06-02T10:15:00+08:00');

    const emptyDrain = await automation.inboxDrain.maybePeriodicDrain({ now: t0, bossAccountId: 1 });
    assert.equal(emptyDrain.drained, true);
    await emptyDrain.finished;
    assert.equal(followupCalls.length, 1);

    const next = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(next.handled, true);
    assert.equal(next.reason, 'inbox_watcher_badge');
    await next.finished;
    assert.equal(followupCalls.length, 2, '空 drain 不应设置保护窗口阻止真实新红点');
  }, {
    bossCliRunner,
    automationOptions: { inboxReplyHumanizeEnabled: false, sourceProtectionAfterDrainMs: 120_000 }
  });
});

// 即使 peek badge 曾经 >0, drain 结果为空也不应开启保护窗口；badge 可能是 stale/假阳性。
test('watchInboxOnceForAccount: badge>0 但 drain 空结果不设置 source 保护窗口', async () => {
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 4 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    const t0 = new Date('2026-06-02T10:15:00+08:00');

    const stale = await automation.watchInboxOnceForAccount(1, t0);
    assert.equal(stale.handled, true);
    await stale.finished;
    assert.equal(followupCalls.length, 1);

    const next = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(next.handled, true);
    assert.equal(next.reason, 'inbox_watcher_badge');
    await next.finished;
    assert.equal(followupCalls.length, 2, 'badge 假阳性空结果不应设置保护窗口阻止下一次真实红点');
    assert.equal(peekCalls, 2);
  }, {
    bossCliRunner,
    followupResults: [
      { ok: true, reason: 'no_unread_threads', stats: drainResult().stats },
      drainResult({ processed: 1 })
    ],
    automationOptions: { inboxReplyHumanizeEnabled: false, sourceProtectionAfterDrainMs: 120_000 }
  });
});

// 用户手动消红点是显式动作,不应开启自动 source 保护窗口。
test('watchInboxOnceForAccount: manual inbox_drain 不设置 source 保护窗口', async () => {
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 3 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    const manual = await automation.startInboxDrainOnce({ reason: 'manual', maxThreads: 3, bossAccountId: 1 });
    await manual.finished;
    assert.equal(followupCalls.length, 1);

    const watched = await automation.watchInboxOnceForAccount(1, new Date('2026-06-02T10:15:30+08:00'));
    assert.equal(watched.handled, true);
    assert.equal(watched.reason, 'inbox_watcher_badge');
    await watched.finished;
    assert.equal(followupCalls.length, 2);
    assert.equal(peekCalls, 1);
  }, {
    bossCliRunner,
    automationOptions: { inboxReplyHumanizeEnabled: false, sourceProtectionAfterDrainMs: 120_000 }
  });
});

// slot 时间窗内但今天目标已完成时没有 source 需要保护,watcher 不应被窗口压制。
test('watchInboxOnceForAccount: slot 已完成时不使用 source 保护窗口压制 watcher', async () => {
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 2 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls, pool } = ctx;
    const planRow = await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    const slot = (await pool.query('select id from plan_slots where plan_id = $1 limit 1', [planRow.id])).rows[0];
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at, finished_at)
       values ($1, $2, '2026-06-02', 'completed', $3, $4, $4)`,
      [
        slot.id,
        planRow.id,
        JSON.stringify({
          source: 'test',
          slotType: 'greeting',
          jobId: 1,
          jobKey: 'boss:job-a',
          allocation: 7,
          targetCount: 7,
          jobs: [{
            job_id: 1,
            job_key: 'boss:job-a',
            allocation: 7,
            targetCount: 7,
            status: 'completed',
            remainingTarget: 0,
            cumulativeGreeted: 7
          }]
        }),
        '2026-06-02T09:30:00+08:00'
      ]
    );

    const t0 = new Date('2026-06-02T10:15:00+08:00');
    const first = await automation.watchInboxOnceForAccount(1, t0);
    await first.finished;
    assert.equal(followupCalls.length, 1);

    const second = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(second.handled, true);
    assert.equal(second.reason, 'inbox_watcher_badge');
    await second.finished;
    assert.equal(followupCalls.length, 2, 'slot 已完成时不应因保护窗口跳过 watcher');
    assert.equal(peekCalls, 2);
  }, {
    bossCliRunner,
    followupResults: [drainResult({ processed: 1 })],
    automationOptions: { inboxReplyHumanizeEnabled: false, sourceProtectionAfterDrainMs: 120_000 }
  });
});

// slot_run 还在 running 但账本已触达每日总闸时,source tick 实际不会起 run,保护窗口不能压住真实红点。
test('watchInboxOnceForAccount: source 账本已满时不使用保护窗口压制 watcher', async () => {
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 4 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls, pool } = ctx;
    const planRow = await seedPlan(ctx, {
      slotJobMetadata: { greetPlan: { mode: 'custom', slots: [{ start: '10:00', end: '11:00', count: 7 }] } },
      sourcing: { interactionTypes: ['request_resume'] }
    });
    const slot = (await pool.query('select id from plan_slots where plan_id = $1 limit 1', [planRow.id])).rows[0];
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at)
       values ($1, $2, '2026-06-02', 'running', $3, $4)`,
      [
        slot.id,
        planRow.id,
        JSON.stringify({
          source: 'test',
          slotType: 'greeting',
          jobId: 1,
          jobKey: 'boss:job-a',
          allocation: 7,
          targetCount: 7,
          jobs: [{
            job_id: 1,
            job_key: 'boss:job-a',
            allocation: 7,
            targetCount: 7,
            status: 'pending',
            remainingTarget: 7,
            cumulativeGreeted: 0,
            greetPlan: { mode: 'custom', slots: [{ start: '10:00', end: '11:00', count: 7 }] }
          }]
        }),
        '2026-06-02T10:00:00+08:00'
      ]
    );
    for (let i = 0; i < 7; i += 1) {
      await insertGreet(pool, 1, `geek-full-${i}`, '2026-06-02');
    }

    const t0 = new Date('2026-06-02T10:15:00+08:00');
    const first = await automation.watchInboxOnceForAccount(1, t0);
    await first.finished;
    assert.equal(followupCalls.length, 1);

    const second = await automation.watchInboxOnceForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(second.handled, true);
    assert.equal(second.reason, 'inbox_watcher_badge');
    await second.finished;
    assert.equal(followupCalls.length, 2, 'source 日总闸已满时不应因保护窗口跳过 watcher');
    assert.equal(peekCalls, 2);

    const tick = await automation.tickForAccount(1, new Date(t0.getTime() + 30_000));
    assert.equal(tick.handled, false);
    assert.equal(tick.finished?.dailyTotalCapReached, true, '同一时刻 source tick 实际只会触达每日总闸,不会启动 source');
  }, {
    bossCliRunner,
    followupResults: [drainResult({ processed: 1 })],
    automationOptions: {
      inboxReplyHumanizeEnabled: false,
      sourceProtectionAfterDrainMs: 120_000,
      singleStepDispatch: true
    }
  });
});

// 自定义打招呼窗口也有确定性 warmup；warmup 未到时 source 实际只能 wait,不能用保护窗口压 watcher。
test('watchInboxOnceForAccount: 自定义打招呼窗口 warmup 内不使用 source 保护窗口', async () => {
  let currentNow = new Date('2026-06-02T10:00:00+08:00');
  let peekCalls = 0;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() {
      peekCalls += 1;
      return { ok: true, count: 4 };
    }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, {
      slotJobMetadata: { greetPlan: { mode: 'custom', slots: [{ start: '10:00', end: '11:00', count: 7 }] } },
      sourcing: { interactionTypes: ['request_resume'] }
    });

    currentNow = new Date('2026-06-02T10:00:00+08:00');
    const first = await automation.watchInboxOnceForAccount(1, currentNow);
    await first.finished;
    assert.equal(followupCalls.length, 1);

    currentNow = new Date('2026-06-02T10:00:30+08:00');
    const beforeEffectiveStart = await automation.watchInboxOnceForAccount(1, currentNow);
    assert.equal(beforeEffectiveStart.handled, true);
    assert.equal(beforeEffectiveStart.reason, 'inbox_watcher_badge');
    await beforeEffectiveStart.finished;
    assert.equal(followupCalls.length, 2, 'custom window warmup 未到,source 不可推进,不应保护 watcher');
    assert.equal(peekCalls, 2);

    currentNow = new Date('2026-06-02T10:02:10+08:00');
    const afterEffectiveStart = await automation.watchInboxOnceForAccount(1, currentNow);
    assert.equal(afterEffectiveStart.handled, false);
    assert.equal(afterEffectiveStart.reason, 'source_protection_window');
    assert.equal(followupCalls.length, 2, 'custom window warmup 后才让 watcher 给 source 让位');
    assert.equal(peekCalls, 2, '保护生效时不应先 peek badge');
  }, {
    bossCliRunner,
    followupResults: [drainResult({ processed: 1 }), drainResult({ processed: 1 })],
    automationOptions: {
      inboxReplyHumanizeEnabled: false,
      sourceProtectionAfterDrainMs: 120_000,
      singleStepDispatch: true,
      slotWarmup: { firstMinMinutes: 0, firstMaxMinutes: 0, subsequentMaxMinutes: 10 },
      nowProvider: () => currentNow
    }
  });
});

// ── 反风控(对标网招精灵)：首次红点 idle=0 秒回;随后空闲超门槛→插罚站再 drain ──
// 在工作窗口(9-11 高峰)内，用 n<0.01 档把高峰门槛压到 2min，以便用小间隔复现 idle>l。
test('watchInboxOnceForAccount: 首次 idle=0 秒回，随后 idle>门槛插罚站后才 drain', async () => {
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { return { ok: true, count: 3 }; }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    // 首次发现红点：无 lastDrainAt → idle=0 → 秒回。
    const t0 = new Date('2026-06-02T10:00:00+08:00');
    const first = await automation.watchInboxOnceForAccount(1, t0);
    assert.equal(first.handled, true);
    assert.equal(first.reason, 'inbox_watcher_badge');
    await first.finished;
    assert.equal(followupCalls.length, 1);

    // 5 分钟后又有红点：rng=()=>0.005 → n<0.01 高峰门槛 l=2min，idle 5min>l → 插 g≈10s 罚站。
    const t1 = new Date(t0.getTime() + 5 * 60_000);
    const pending = await automation.watchInboxOnceForAccount(1, t1);
    assert.equal(pending.handled, false);
    assert.equal(pending.reason, 'reply_delay_pending');
    assert.equal(followupCalls.length, 1);

    // 未到点（5s < 10s）仍不 drain，复用同一 fireAt。
    const still = await automation.watchInboxOnceForAccount(1, new Date(t1.getTime() + 5_000));
    assert.equal(still.reason, 'reply_delay_pending');
    assert.equal(still.fireAt, pending.fireAt);
    assert.equal(followupCalls.length, 1);

    // 罚站到点（t1 + 10s）才 drain。
    const fired = await automation.watchInboxOnceForAccount(1, new Date(t1.getTime() + 10_000));
    assert.equal(fired.handled, true);
    assert.equal(fired.reason, 'inbox_watcher_badge');
    await fired.finished;
    assert.equal(followupCalls.length, 2);
  }, { bossCliRunner, automationOptions: { rng: () => 0.005 } });
});

// ── 收口：watcher 成功 drain 后推进 periodic due，旧 periodic 退为纯兜底不再空跑 ──
test('watchInboxOnceForAccount: 成功 drain 后推进 periodic due，periodic 不再紧接空跑', async () => {
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { return { ok: true, count: 2 }; }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    const t0 = new Date('2026-06-02T10:00:00+08:00');

    // periodic 初始 due=0（本来到点）；watcher 先 drain。
    const fired = await automation.watchInboxOnceForAccount(1, t0);
    assert.equal(fired.handled, true);
    await fired.finished;
    assert.equal(followupCalls.length, 1);

    // watcher drain 已推进 periodic due（默认最小 60s）→ 紧接着的 periodic 不再空跑。
    const periodic = await automation.inboxDrain.maybePeriodicDrain({ now: new Date(t0.getTime() + 1_000), bossAccountId: 1 });
    assert.equal(periodic.drained, false);
    assert.equal(periodic.reason, 'not_due');
    assert.equal(followupCalls.length, 1);
  }, { bossCliRunner, automationOptions: { inboxReplyHumanizeEnabled: false } });
});

// ── 周期 drain 预 peek 门控：due 到点先只读 peek，红点真在才起 drain，消掉安静期空跑痕迹 ──
test('maybePeriodicDrain: due 到点先 peek，badge>0 起 drain 且 badge 入启动事件', async () => {
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { return { ok: true, count: 3 }; }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, pool, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const started = await automation.inboxDrain.maybePeriodicDrain({ now: new Date('2026-06-02T10:15:00+08:00'), bossAccountId: 1 });
    assert.equal(started.drained, true);
    await started.finished;

    assert.equal(followupCalls.filter((c) => c.mode === 'inbox_drain').length, 1);
    const ev = await pool.query(
      "select payload from sourcing_run_events where event_type = 'toc_inbox_drain_run_started' order by id desc limit 1"
    );
    const payload = JSON.parse(ev.rows[0].payload);
    assert.equal(payload.reason, 'periodic_active_window');
    assert.equal(payload.badge, 3, 'peek 读到的 badge 透传进启动事件');
  }, { bossCliRunner });
});

test('maybePeriodicDrain: peek 干净 0 → 跳过并推进 due；超 failsafe 间隔才盲跑一次', async () => {
  let badgeNow = 2;
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { return { ok: true, count: badgeNow }; }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, pool, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    const t0 = new Date('2026-06-02T09:10:00+08:00');

    // watcher 先真 drain 一次：记下 failsafe 基准(lastDrainLaunchedAt=t0)，同时推进 periodic due。
    const fired = await automation.watchInboxOnceForAccount(1, t0);
    assert.equal(fired.handled, true);
    await fired.finished;
    assert.equal(followupCalls.length, 1);

    // 16 分钟后(> periodic max due 15min，< failsafe 1h)红点已清：干净 0 → 跳过，不点页面。
    badgeNow = 0;
    const t1 = new Date(t0.getTime() + 16 * 60_000);
    const skipped = await automation.inboxDrain.maybePeriodicDrain({ now: t1, bossAccountId: 1 });
    assert.equal(skipped.drained, false);
    assert.equal(skipped.reason, 'no_unread_badge');
    assert.equal(followupCalls.length, 1, '干净 0 不再空跑 drain');

    // 跳过时已推进 due：紧接着不重复 peek/drain，保持 1-15 分钟节拍。
    const notDue = await automation.inboxDrain.maybePeriodicDrain({ now: new Date(t1.getTime() + 1_000), bossAccountId: 1 });
    assert.equal(notDue.reason, 'not_due');

    // 61 分钟后仍干净 0，但距上次真起 drain 超 failsafe(1h) → 盲跑一次自证消红点管道活着。
    const t2 = new Date(t0.getTime() + 61 * 60_000);
    const failsafe = await automation.inboxDrain.maybePeriodicDrain({ now: t2, bossAccountId: 1 });
    assert.equal(failsafe.drained, true);
    await failsafe.finished;
    assert.equal(followupCalls.length, 2);
    const ev = await pool.query(
      "select payload from sourcing_run_events where event_type = 'toc_inbox_drain_run_started' order by id desc limit 1"
    );
    assert.equal(JSON.parse(ev.rows[0].payload).reason, 'periodic_peek_failsafe');
  }, { bossCliRunner, automationOptions: { inboxReplyHumanizeEnabled: false } });
});

test('maybePeriodicDrain: 启动后首个 due 即使干净 0 也盲跑一次(启动清扫)', async () => {
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { return { ok: true, count: 0 }; }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, pool, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    // 无任何 lastDrainLaunchedAt 记录 → failsafe 视为 due，扫掉进程停摆期间漏掉的红点。
    const started = await automation.inboxDrain.maybePeriodicDrain({ now: new Date('2026-06-02T10:15:00+08:00'), bossAccountId: 1 });
    assert.equal(started.drained, true);
    await started.finished;

    assert.equal(followupCalls.filter((c) => c.mode === 'inbox_drain').length, 1);
    const ev = await pool.query(
      "select payload from sourcing_run_events where event_type = 'toc_inbox_drain_run_started' order by id desc limit 1"
    );
    assert.equal(JSON.parse(ev.rows[0].payload).reason, 'periodic_peek_failsafe');
  }, { bossCliRunner });
});

test('maybePeriodicDrain: peek 报错不可信 → 保留旧盲跑兑底(periodic_active_window)', async () => {
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { throw new Error('cdp gone'); }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, pool, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const started = await automation.inboxDrain.maybePeriodicDrain({ now: new Date('2026-06-02T10:15:00+08:00'), bossAccountId: 1 });
    assert.equal(started.drained, true);
    await started.finished;

    assert.equal(followupCalls.filter((c) => c.mode === 'inbox_drain').length, 1, 'peek 失败时仍到点必消红点');
    const ev = await pool.query(
      "select payload from sourcing_run_events where event_type = 'toc_inbox_drain_run_started' order by id desc limit 1"
    );
    const payload = JSON.parse(ev.rows[0].payload);
    assert.equal(payload.reason, 'periodic_active_window');
    assert.equal(payload.badge, null, 'peek 不可信时 badge 不伪造');
  }, { bossCliRunner });
});

test('watchInboxOnceForAccount: badge=0 不启动 inbox_drain', async () => {
  const bossCliRunner = {
    async bindTarget() { return { ok: true }; },
    async peekChatUnreadCount() { return { ok: true, count: 0 }; }
  };

  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx);

    const res = await automation.watchInboxOnceForAccount(1, new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, false);
    assert.equal(res.reason, 'no_unread_badge');
    assert.equal(followupCalls.length, 0);
  }, { bossCliRunner });
});

// ── T1/T2:tick greeting 收尾后,rechatEnabled=true 触发 rechat,参数取自 sourcing_customization ──
test('tick: greeting 收尾后 rechatEnabled=true 触发 mode=rechat,参数取自 sourcing_customization', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls, followupCalls } = ctx;
    await seedPlan(ctx, {
      metadata: { rechatEnabled: true },
      sourcing: { interactionTypes: ['request_resume', 'exchange_wechat'], rechatMaxScanDays: 14, rechatConsecutiveOutboundLimit: 5 }
    });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    await res.finished;

    assert.equal(sourceCalls.length, 1, 'source 跑了一次');
    assert.equal(followupCalls.length, 1, 'rechat 跑了一次');
    const rechat = followupCalls[0];
    assert.equal(rechat.mode, 'rechat');
    assert.deepEqual(rechat.interactionTypes, ['request_resume', 'exchange_wechat']);
    assert.equal(rechat.rechatMaxScanDays, 14);
    assert.equal(rechat.rechatConsecutiveOutboundLimit, 5);
    // fu-4:rechat 必须带上 slot 的活跃时段窗(startMinute=9*60 / endMinute=11*60),
    // 不再回落到 loop 默认 9:00-21:00。
    assert.equal(rechat.rechatActiveMinutesStart, 9 * 60);
    assert.equal(rechat.rechatActiveMinutesEnd, 11 * 60);
  }, { peekSeq: null });   // bossCliRunner=null → peek 返回 0、不触发 drain、不慢 retry
});

// ── T3:rechatEnabled 缺省 → 不触发 rechat;source 零回归 ──
test('tick: 无 rechatEnabled 不触发 rechat,source 路径零回归', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls, followupCalls } = ctx;
    await seedPlan(ctx, { metadata: null, sourcing: null });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    await res.finished;

    assert.equal(sourceCalls.length, 1);
    assert.equal(followupCalls.length, 0, '无 followup/rechat 调用');
    const slotRun = await ctx.pool.query('select status from plan_slot_runs');
    assert.equal(slotRun.rows[0].status, 'completed');
  }, { peekSeq: null });
});

// ── T6:残留 badge>0 → 新建 inbox_drain run,带安全 maxThreads:8 与三 Map context ──
test('tick: 收尾 peek badge>0 触发 mode=inbox_drain,带 inboxDrainContext', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { metadata: null, sourcing: { interactionTypes: ['request_resume'] } });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await res.finished;

    const drain = followupCalls.find((c) => c.mode === 'inbox_drain');
    assert.ok(drain, '触发了 inbox_drain');
    assert.equal(drain.maxThreads, 8);
    assert.ok(drain.inboxDrainContext, '带 inboxDrainContext');
    assert.ok(drain.inboxDrainContext.jobsByEncryptId.has('job-a'), 'jobsByEncryptId 含 job-a');
    assert.equal(drain.inboxDrainContext.sourcingByJobKey.get('boss:job-a').interactionTypes[0], 'request_resume');
  }, { peekSeq: [{ count: 5 }] });   // 首次 peek=5,立即 break
});



test('manual inbox drain: startInboxDrainOnce 按传入上限启动 inbox_drain', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const res = await automation.startInboxDrainOnce({ maxThreads: 3, reason: 'manual' });
    await res.finished;

    assert.equal(res.drained, true);
    const drain = followupCalls.find((c) => c.mode === 'inbox_drain');
    assert.ok(drain, '触发了 inbox_drain');
    assert.equal(drain.maxThreads, 3);
    assert.ok(drain.inboxDrainContext?.jobsByEncryptId?.has('job-a'), '带 inboxDrainContext');
  }, { peekSeq: null });
});

// ── peek retry:第1次抛错、第2次 count=3 → 仍触发 drain(retry-on-error 生效) ──
test('peek retry: 首次抛错、次回 count>0 → 仍触发 inbox_drain', async () => {
  const sleeps = [];
  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx);

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await res.finished;

    assert.ok(followupCalls.some((c) => c.mode === 'inbox_drain'), 'retry 后触发 drain');
    assert.deepEqual(sleeps, [800], '重试保留 800ms 生产节奏，但允许测试替换真实计时器');
  }, {
    peekSeq: ['throw', { count: 3 }],
    automationOptions: { inboxDrainSleep: async (ms) => { sleeps.push(ms); } }
  });
});

// ── 无 bossCliRunner → peek 返回 0 → 不触发 drain ──
test('无 bossCliRunner: 不触发 inbox_drain', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx);
    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await res.finished;
    assert.equal(followupCalls.filter((c) => c.mode === 'inbox_drain').length, 0);
  }, { peekSeq: null });
});

// ── T7:buildInboxDrainMaps 纯函数 —— key 映射 / JSON 字符串解析 / ctx 抛错不阻塞 ──
test('buildInboxDrainMaps: 三 Map 映射正确,单 job ctx 抛错不阻塞', async () => {
  const rows = [
    { id: 1, job_key: 'k1', boss_encrypt_job_id: 'e1', sourcing_customization: '{"interactionTypes":["exchange_phone"]}' },
    { id: 2, job_key: 'k2', boss_encrypt_job_id: 'e2', sourcing_customization: null },
    { id: 3, job_key: 'k3', boss_encrypt_job_id: '', sourcing_customization: '{"rechatMaxScanDays":7}' }
  ];
  const maps = await buildInboxDrainMaps(rows, {
    resolveJobContext: async (jobKey) => { if (jobKey === 'k2') throw new Error('ctx boom'); return { jobKey }; },
    parseJson: (v, fb) => (typeof v === 'string' ? JSON.parse(v) : (v || fb))
  });
  assert.ok(maps.jobsByEncryptId.has('e1'));
  assert.ok(!maps.jobsByEncryptId.has(''), '空 encryptId 不入 Map');
  assert.equal(maps.jobContextByJobKey.has('k2'), false, 'k2 ctx 抛错被吞,不入 Map');
  assert.ok(maps.jobContextByJobKey.has('k1'));
  assert.deepEqual(maps.sourcingByJobKey.get('k1'), { interactionTypes: ['exchange_phone'] });
  assert.equal(maps.sourcingByJobKey.has('k2'), false, 'null sourcing 不入 Map');
});

// ── T10:startFollowupOnce 直接调用 —— mode/参数透传 + abortController 注册 ──
test('startFollowupOnce: 透传 mode/interactionTypes,注册 abortController,可 stop', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await ctx.jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'x' }] });

    const started = await automation.startFollowupOnce({
      jobKey: 'boss:job-a', mode: 'followup', interactionTypes: ['request_resume', 'exchange_phone'], reason: 'manual'
    });
    assert.equal(started.ok, true);
    await started.finished;

    assert.equal(followupCalls.length, 1);
    assert.equal(followupCalls[0].mode, 'followup');
    assert.deepEqual(followupCalls[0].interactionTypes, ['request_resume', 'exchange_phone']);

    const run = await ctx.pool.query('select status from sourcing_runs where id = $1', [started.runId]);
    assert.equal(run.rows[0].status, 'completed', '#executeLoopRun 终态守卫:run 自动 complete');
  }, { peekSeq: null });
});

// ── T8:runtime pause → tick 不启动任何 run ──
test('tick: runtime 非 running 时不启动', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, runtimeState, sourceCalls, followupCalls } = ctx;
    await seedPlan(ctx, { metadata: { rechatEnabled: true } });
    await runtimeState.pause({ bossAccountId: 1 });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, false);
    assert.equal(sourceCalls.length, 0);
    assert.equal(followupCalls.length, 0);
  }, { peekSeq: null });
});

// ── T9:已有活跃 run → tick run_already_active,不并发 ──
test('tick: 已有活跃 run 时退出 run_already_active', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, agent } = ctx;
    await seedPlan(ctx, { metadata: { rechatEnabled: true } });
    // 制造一个 running run
    const active = await agent.createRun({ runKey: 'manual:active', jobKey: 'boss:job-a', mode: 'source' });
    await agent.markRunStarted({ runId: active.id });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, false);
    assert.equal(res.reason, 'run_already_active');
  }, { peekSeq: null });
});

// 两个 slot(9:00-10:00 / 11:00-12:00)中间留 10:00-11:00 空档,用于 drain-5:
// 空档时刻无 current slot,但整体工作窗 [9:00,12:00) 仍覆盖该时刻。
async function seedPlanWithGap(ctx) {
  const { pool, jobs, plan } = ctx;
  await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }] });
  const planRow = await plan.ensurePlan({ bossAccountId: 1 });
  await plan.upsertSlot({
    planId: planRow.id, slotType: 'greeting', startMinute: 9 * 60, endMinute: 10 * 60,
    applicableDays: [true, true, true, true, true, true, true],
    jobs: [{ jobId: 1, allocation: 7, position: 0 }]
  });
  await plan.upsertSlot({
    planId: planRow.id, slotType: 'greeting', startMinute: 11 * 60, endMinute: 12 * 60,
    applicableDays: [true, true, true, true, true, true, true],
    jobs: [{ jobId: 1, allocation: 7, position: 0 }]
  });
  return planRow;
}

// ── drain-5:空档期(无 current slot 但仍在当日工作窗内)→ 触发 periodic inbox_drain ──
test('tick: 空档期且仍在工作窗内 → 触发 periodic inbox_drain', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls, followupCalls } = ctx;
    await seedPlanWithGap(ctx);

    // 10:30 落在 10:00-11:00 空档:无 current slot,但仍 ∈ [9:00,12:00) 工作窗。
    const res = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(res.handled, true);
    assert.equal(res.reason, 'periodic_inbox_drain');
    await res.finished;

    assert.equal(sourceCalls.length, 0, '空档期不跑 source');
    const drain = followupCalls.find((c) => c.mode === 'inbox_drain');
    assert.ok(drain, '触发了 inbox_drain');
    assert.equal(drain.maxThreads, 8);
    assert.ok(drain.inboxDrainContext, '带 inboxDrainContext');
  }, { peekSeq: null });
});


test('tick: 当前 slot_run 仍 running 时不触发 periodic inbox_drain', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { pool, automation, followupCalls } = ctx;
    await seedPlan(ctx);
    const slot = await pool.query('select id, plan_id from plan_slots limit 1');
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at)
       values ($1, $2, $3, 'running', $4, $5)`,
      [slot.rows[0].id, slot.rows[0].plan_id, '2026-06-02', JSON.stringify({ source: 'test' }), '2026-06-02T10:10:00+08:00']
    );

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));

    assert.equal(res.handled, false);
    assert.equal(res.reason, 'slot_already_handled');
    assert.equal(followupCalls.length, 0);
  }, { peekSeq: null });
});


// ── drain-active-window:当前在 active plan 时间范围内,即使落在已完成 slot 内,只要无 active run 也可消红点 ──
test('tick: active plan 时间范围内且当前 slot 已完成 → 仍触发 periodic inbox_drain', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, pool, sourceCalls, followupCalls } = ctx;
    await seedPlan(ctx);
    const slot = await pool.query('select id, plan_id from plan_slots limit 1');
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at, finished_at)
       values ($1, $2, $3, 'completed', $4, $5, $5)`,
      [slot.rows[0].id, slot.rows[0].plan_id, '2026-06-02', JSON.stringify({ runId: 99 }), '2026-06-02T09:30:00+08:00']
    );

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    assert.equal(res.reason, 'periodic_inbox_drain');
    await res.finished;

    assert.equal(sourceCalls.length, 0, 'slot 已完成时不再跑 source');
    assert.ok(followupCalls.some((c) => c.mode === 'inbox_drain'), 'active window 内无任务即可 drain');
  }, { peekSeq: null });
});

// ── drain-random:下一次 periodic drain due 应随机落在 1-15 分钟之间,且包含秒/毫秒随机性 ──
test('periodic inbox_drain: 下一次 due 随机在 1-15 分钟内且不是整分钟', async () => {
  const originalRandom = Math.random;
  Math.random = () => 0.50123;
  try {
    await withFollowupAutomation(async (ctx) => {
      const { automation } = ctx;
      await seedPlanWithGap(ctx);
      const now = new Date('2026-06-02T10:30:00+08:00');

      const res = await automation.tick(now);
      assert.equal(res.reason, 'periodic_inbox_drain');
      await res.finished;

      const delay = automation.inboxDrain._periodicDrainNextDueAt - now.getTime();
      assert.ok(delay >= 60_000, `delay ${delay} should be at least 1 minute`);
      assert.ok(delay <= 15 * 60_000, `delay ${delay} should be at most 15 minutes`);
      assert.notEqual(delay % 60_000, 0, 'delay should include randomized seconds/milliseconds, not an exact minute');
    }, { peekSeq: null });
  } finally {
    Math.random = originalRandom;
  }
});

// ── drain-5 反例:窗外(早于最早 start_minute)→ 不 drain,返回 no_current_slot ──
test('tick: 窗外(早于最早 slot)→ 不 drain,no_current_slot', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls, followupCalls } = ctx;
    await seedPlanWithGap(ctx);

    // 08:30 早于最早 start_minute(9:00):窗外,不 drain。
    const res = await automation.tick(new Date('2026-06-02T08:30:00+08:00'));
    assert.equal(res.handled, false);
    assert.equal(res.reason, 'no_current_slot');

    assert.equal(sourceCalls.length, 0);
    assert.equal(followupCalls.filter((c) => c.mode === 'inbox_drain').length, 0, '窗外不 drain');
  }, { peekSeq: null });
});

// ── LLM 门槛:未配 AI 评分 → tick 整体跳过,不裸跑寻源(避免只看不打招呼、白费权益) ──
test('tick: 未配 LLM(checker→false)整体跳过,不跑 source', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls, followupCalls } = ctx;
    await seedPlan(ctx, { metadata: { rechatEnabled: true }, sourcing: null });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, false);
    assert.equal(res.reason, 'llm_not_configured');

    assert.equal(sourceCalls.length, 0, '未配 LLM 不启动寻源');
    assert.equal(followupCalls.length, 0, '未配 LLM 不启动复聊/消红点');
    const slotRun = await ctx.pool.query('select count(*) as n from plan_slot_runs');
    assert.equal(Number(slotRun.rows[0].n), 0, '不留 slot_run(在建 run 前就跳过)');
  }, { peekSeq: null, llmConfigChecker: async () => false });
});

// ── LLM 门槛:已配(checker→true)正常跑 source,零回归 ──
test('tick: 已配 LLM(checker→true)正常跑 source,零回归', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls } = ctx;
    await seedPlan(ctx, { metadata: null, sourcing: null });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    await res.finished;
    assert.equal(sourceCalls.length, 1, '已配 LLM 照常寻源');
  }, { peekSeq: null, llmConfigChecker: async () => true });
});

// ── LLM 门槛:checker 抛错 → fail-open,不误停已配置用户 ──
test('tick: llmConfigChecker 抛错 → fail-open 照常跑 source', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, sourceCalls } = ctx;
    await seedPlan(ctx, { metadata: null, sourcing: null });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    await res.finished;
    assert.equal(sourceCalls.length, 1, 'checker 异常时 fail-open,不误停');
  }, { peekSeq: null, llmConfigChecker: async () => { throw new Error('db boom'); } });
});

// ── 寻源后 peek 全失败(runner 在但 5 次都抛错)→ attempted=true、badge=0,周期 due 到点
//    → 兜底起 inbox_drain(post_run_due_fallback)。修复本次诊断发现的设计脆弱点:
//    持续寻源期间消红点只靠 post-run peek,peek 假阴性会把红点漏到当天寻源结束。
test('寻源后 peek 全失败但 due 到 → 兜底触发 inbox_drain(post_run_due_fallback)', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, pool, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await res.finished;

    const drain = followupCalls.find((c) => c.mode === 'inbox_drain');
    assert.ok(drain, 'peek 全失败仍兜底触发了 inbox_drain');
    const ev = await pool.query(
      "select payload from sourcing_run_events where event_type = 'toc_inbox_drain_run_started' order by id desc limit 1"
    );
    assert.equal(JSON.parse(ev.rows[0].payload).reason, 'post_run_due_fallback', '兜底 drain 的启动原因为 post_run_due_fallback');
  }, { peekSeq: ['throw'] });   // 不足 5 个 → 取最后一个,5 次全 throw(runner 在 → attempted=true)
});

// ── 寻源后 peek 全失败但周期 due 未到 → 不兜底(避免每条 source run 后都空跑 drain 过频)。 ──
test('寻源后 peek 全失败但 due 未到 → 不兜底 drain', async () => {
  await withFollowupAutomation(async (ctx) => {
    const { automation, followupCalls } = ctx;
    await seedPlan(ctx, { sourcing: { interactionTypes: ['request_resume'] } });
    // 预先把账号 1 的周期 due 推到 10 分钟后 → 兜底 due 未到
    const base = new Date('2026-06-02T10:15:00+08:00').getTime();
    automation.inboxDrain._periodicDrainNextDueAtByAccount.set(1, base + 10 * 60_000);

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await res.finished;

    assert.equal(followupCalls.filter((c) => c.mode === 'inbox_drain').length, 0, 'due 未到不兜底 drain');
  }, { peekSeq: ['throw'] });
});
