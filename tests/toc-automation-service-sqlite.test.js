const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');
const { TaskLock } = require('../src/services/task-lock');
const { TocAutomationService } = require('../src/services/toc-automation-service');
const { computeDailyTargetCount } = require('../src/services/toc-automation/helpers');

async function withAutomation(callback, options = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const agent = new AgentService({ pool });
  const jobs = new JobService({ pool, agentService: agent });
  agent.jobService = jobs;
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  const sourceCalls = [];
  const sourceLoopService = options.sourceLoopService || {
    async run(payload) {
      sourceCalls.push(payload);
      const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
      assert.equal(browser.rows[0].status, 'busy');
      assert.equal(browser.rows[0].current_run_id, payload.runId);
      await agent.recordRunEvent({
        runId: payload.runId,
        eventType: 'source_loop_stubbed',
        stage: 'source_loop',
        message: 'stubbed source loop completed',
        payload: { jobKey: payload.jobKey, targetCount: Number.isFinite(Number(payload.targetCount)) ? Number(payload.targetCount) : null }
      });
      return { ok: true, stats: { greeted: Number.isFinite(Number(payload.targetCount)) ? Number(payload.targetCount) : 1 } };
    }
  };
  const followupCalls = [];
  const followupLoopService = options.followupLoopService || null;
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    planService: plan,
    runtimeStateService: runtimeState,
    taskLock: options.taskLock || null,
    browserReadiness: options.browserReadiness || null,
    sourceLoopService,
    followupLoopService,
    nowProvider: () => new Date('2026-06-02T10:15:00+08:00'),
    ...(options.slotWarmup ? { slotWarmup: options.slotWarmup } : {}),
    ...(options.dailyTargetJitter ? { dailyTargetJitter: options.dailyTargetJitter } : {})
  });

  try {
    await callback({ pool, agent, jobs, plan, runtimeState, automation, sourceCalls, followupCalls });
  } finally {
    await pool.end();
  }
}

test('TocAutomationService starts a one-off source run through AgentService and SourceLoopService', async () => {
  await withAutomation(async ({ pool, jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const result = await automation.startSourceOnce({ targetCount: 2 });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'running');
    assert.equal(result.jobKey, 'boss:job-a');
    await result.finished;
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].jobKey, 'boss:job-a');
    assert.equal(sourceCalls[0].targetCount, 2);

    const run = await pool.query('select status, started_at, completed_at from sourcing_runs where id = $1', [result.runId]);
    assert.equal(run.rows[0].status, 'completed');
    assert.ok(run.rows[0].started_at);
    assert.ok(run.rows[0].completed_at);
    const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'idle');
    assert.equal(browser.rows[0].current_run_id, null);
  });
});


test('TocAutomationService ensures browser is ready before starting source loop', async () => {
  const readinessCalls = [];
  await withAutomation(async ({ jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-ready', jobKey: 'boss:job-ready', jobName: '增长运营' }]
    });

    const result = await automation.startSourceOnce({ targetCount: 2 });
    await result.finished;

    assert.equal(readinessCalls.length, 1);
    assert.equal(readinessCalls[0].reason, 'source');
    assert.equal(sourceCalls.length, 1);
  }, {
    browserReadiness: {
      async ensureReady(payload) {
        readinessCalls.push(payload);
        return { ok: true, alreadyRunning: true };
      }
    }
  });
});

test('TocAutomationService does not create source run when browser readiness fails', async () => {
  await withAutomation(async ({ pool, jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-offline', jobKey: 'boss:job-offline', jobName: '增长运营' }]
    });

    await assert.rejects(
      () => automation.startSourceOnce({ targetCount: 2 }),
      /browser_offline/
    );

    const runs = await pool.query('select id from sourcing_runs');
    assert.equal(runs.rows.length, 0);
    assert.equal(sourceCalls.length, 0);
  }, {
    browserReadiness: {
      async ensureReady() { throw new Error('browser_offline'); }
    }
  });
});


test('TocAutomationService requires BOSS login before starting source loop', async () => {
  await withAutomation(async ({ pool, jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-login', jobKey: 'boss:job-login', jobName: '增长运营' }]
    });

    await assert.rejects(
      () => automation.startSourceOnce({ targetCount: 2 }),
      /boss_login_required/
    );

    const runs = await pool.query('select id from sourcing_runs');
    assert.equal(runs.rows.length, 0);
    assert.equal(sourceCalls.length, 0);
  }, {
    browserReadiness: {
      async ensureReady(payload) {
        assert.equal(payload.requireBossLogin, true);
        throw new Error('boss_login_required');
      }
    }
  });
});

test('TocAutomationService manual source run respects the shared task lock', async () => {
  const taskLock = new TaskLock();
  await withAutomation(async ({ pool, jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    assert.equal(taskLock.tryAcquire({ runId: 'existing-run', jobKey: 'boss:other', taskType: 'source' }), true);

    await assert.rejects(
      () => automation.startSourceOnce({ targetCount: 2 }),
      /task_already_running/
    );

    const runs = await pool.query('select id from sourcing_runs');
    assert.equal(runs.rows.length, 0);
    assert.equal(sourceCalls.length, 0);
    taskLock.release('existing-run');
  }, { taskLock });
});

test('TocAutomationService preserves targetCount=0 for safe real-browser smoke runs', async () => {
  await withAutomation(async ({ jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const result = await automation.startSourceOnce({ targetCount: 0, reason: 'real_e2e_smoke' });
    assert.equal(result.ok, true);
    await result.finished;

    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].jobKey, 'boss:job-a');
    assert.equal(sourceCalls[0].targetCount, 0);
  });
});

test('TocAutomationService SQLite plan tick runs the current slot once per day', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 7, position: 0 }]
    });

    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.ok, true);
    assert.equal(first.handled, true);
    assert.equal(first.runId > 0, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 7);
    await first.finished;

    const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(second.handled, false);
    assert.equal(second.reason, 'slot_already_handled');
    assert.equal(sourceCalls.length, 1);

    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(slotRuns.rows.length, 1);
    assert.equal(slotRuns.rows[0].status, 'completed');
    assert.equal(JSON.parse(slotRuns.rows[0].snapshot).jobKey, 'boss:job-a');
  });
});



test('TocAutomationService SQLite plan tick 跨日收尾:昨天遗留 running 的 slot_run 标记 completed', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 7, position: 0 }]
    });

    // 昨天的 run 进程中断后永远停在 running —— 修复前次日计划页一直显示「执行中」
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, is_terminal, status, snapshot, started_at)
       values ($1, $2, '2026-06-01', 0, 'running', '{}', '2026-06-01T09:00:00+08:00')`,
      [slot.id, planRow.id]
    );

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.ok, true);
    if (res.finished) await res.finished;

    const stale = await pool.query(
      `select status, finished_at from plan_slot_runs where run_date = '2026-06-01'`
    );
    assert.equal(stale.rows[0].status, 'completed');
    assert.ok(stale.rows[0].finished_at, '跨日收尾应补 finished_at');

    // 今天的新 slot_run 正常创建,不受影响
    const today = await pool.query(
      `select status from plan_slot_runs where run_date = '2026-06-02'`
    );
    assert.equal(today.rows.length, 1);
  });
});

test('TocAutomationService SQLite plan tick resumes an unfinished slot run instead of treating it handled', async () => {
  const scriptedSourceCalls = [];
  let sourceSegment = 0;
  const sourceLoopService = {
    async run(payload) {
      scriptedSourceCalls.push(payload);
      sourceSegment += 1;
      if (sourceSegment === 1) {
        return { ok: false, reason: 'manual_stopped', stats: { greeted: 2, achievedCount: 2 } };
      }
      return { ok: true, stats: { greeted: Number(payload.targetCount), achievedCount: Number(payload.targetCount) } };
    }
  };

  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 7, position: 0 }]
    });

    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.handled, true);
    await first.finished;

    const afterStop = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(afterStop.rows[0].status, 'completed');
    const stoppedSnapshot = JSON.parse(afterStop.rows[0].snapshot);
    assert.equal(stoppedSnapshot.jobs[0].status, 'skipped');
    assert.equal(stoppedSnapshot.jobs[0].cumulativeGreeted, 2);
    assert.equal(stoppedSnapshot.jobs[0].remainingTarget, 5);

    const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(second.handled, true);
    assert.equal(second.reason, 'slot_resumed');
    await second.finished;

    assert.deepEqual(scriptedSourceCalls.map((call) => call.targetCount), [7, 5]);
    const finalRows = await pool.query('select count(*) as c from plan_slot_runs');
    assert.equal(Number(finalRows.rows[0].c), 1);
    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    const finalSnapshot = JSON.parse(slotRuns.rows[0].snapshot);
    assert.equal(finalSnapshot.jobs[0].status, 'completed');
    assert.equal(finalSnapshot.jobs[0].cumulativeGreeted, 7);
    assert.equal(finalSnapshot.jobs[0].remainingTarget, 0);
    assert.deepEqual(finalSnapshot.jobs[0].segments.map((segment) => segment.greeted), [2, 5]);
  }, { sourceLoopService });
});

test('TocAutomationService SQLite plan tick recovers a stale running slot_run when no source run is active', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 6, position: 0 }]
    });
    const staleSnapshot = {
      source: 'toc-plan-runner',
      slotType: 'greeting',
      jobId: 1,
      jobKey: 'boss:job-a',
      allocation: 6,
      targetCount: 6,
      startedAt: '2026-06-02T10:05:00+08:00',
      jobs: [{ job_id: 1, job_key: 'boss:job-a', allocation: 6, targetCount: 6, status: 'running', cumulativeGreeted: 1, remainingTarget: 5 }]
    };
    await pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, status, snapshot, started_at)
       values ($1, $2, $3, 'running', $4, $5)`,
      [slot.id, planRow.id, '2026-06-02', JSON.stringify(staleSnapshot), '2026-06-02T10:05:00+08:00']
    );

    const resumed = await automation.tick(new Date('2026-06-02T10:20:00+08:00'));
    assert.equal(resumed.handled, true);
    assert.equal(resumed.reason, 'slot_resumed');
    await resumed.finished;

    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 5);
    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed');
    const finalSnapshot = JSON.parse(slotRuns.rows[0].snapshot);
    assert.equal(finalSnapshot.jobs[0].cumulativeGreeted, 6);
    assert.equal(finalSnapshot.jobs[0].remainingTarget, 0);
  });
});

test('TocAutomationService SQLite plan tick runs every allocated job in position order', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' },
        { bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '后端工程师' }
      ]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [
        { jobId: 1, allocation: 4, position: 0 },
        { jobId: 2, allocation: 3, position: 1 }
      ]
    });

    const result = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(result.handled, true);
    await result.finished;

    assert.deepEqual(sourceCalls.map((call) => call.jobKey), ['boss:job-a', 'boss:job-b']);
    assert.deepEqual(sourceCalls.map((call) => call.targetCount), [4, 3]);

    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed');
    const snapshot = JSON.parse(slotRuns.rows[0].snapshot);
    assert.equal(snapshot.jobs.length, 2);
    assert.deepEqual(snapshot.jobs.map((job) => job.status), ['completed', 'completed']);
  });
});

test('TocAutomationService SQLite plan tick resumes the same job after inbox preempt drain', async () => {
  const scriptedSourceCalls = [];
  const scriptedFollowupCalls = [];
  let sourceSegment = 0;
  const sourceLoopService = {
    async run(payload) {
      scriptedSourceCalls.push(payload);
      sourceSegment += 1;
      if (sourceSegment === 1) {
        return {
          ok: true,
          reason: 'inbox_preempted',
          stats: { greeted: 2, achievedCount: 2, unreadCount: 5, reason: 'inbox_preempted' }
        };
      }
      return { ok: true, stats: { greeted: Number(payload.targetCount), achievedCount: Number(payload.targetCount) } };
    }
  };
  const followupLoopService = {
    async run(payload) {
      scriptedFollowupCalls.push(payload);
      return { ok: true, stats: { mode: payload.mode } };
    }
  };

  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 4, position: 0 }]
    });

    const result = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(result.handled, true);
    await result.finished;

    assert.deepEqual(scriptedSourceCalls.map((call) => call.targetCount), [4, 2]);
    assert.equal(scriptedSourceCalls[0].inboxPreemptEnabled, true);
    assert.equal(scriptedSourceCalls[0].inboxPreemptGreetIntervalMin, 2);
    assert.equal(scriptedSourceCalls[0].inboxPreemptGreetIntervalMax, 5);
    assert.equal(scriptedFollowupCalls.length, 1);
    assert.equal(scriptedFollowupCalls[0].mode, 'inbox_drain');

    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed');
    const snapshot = JSON.parse(slotRuns.rows[0].snapshot);
    assert.equal(snapshot.jobs[0].status, 'completed');
    assert.equal(snapshot.jobs[0].cumulativeGreeted, 4);
    assert.deepEqual(snapshot.jobs[0].segments.map((segment) => segment.greeted), [2, 2]);
  }, { sourceLoopService, followupLoopService });
});

test('TocAutomationService warm-up 延后首个 slot 起跑,延迟期不写 slot_run', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 7, position: 0 }]
    });

    // warm-up 固定 30min(firstMin=firstMax 消除随机)→ effectiveStart = 9:30。
    // 9:10 仍在 warm-up 期:不跑、且绝不写 slot_run(否则当天会被当成 already_handled)。
    const pending = await automation.tick(new Date('2026-06-02T09:10:00+08:00'));
    assert.equal(pending.handled, false);
    assert.equal(pending.reason, 'slot_warmup_pending');
    assert.equal(sourceCalls.length, 0);
    const noRuns = await pool.query('select count(*) as c from plan_slot_runs');
    assert.equal(Number(noRuns.rows[0].c), 0);

    // 9:35 越过 effectiveStart → 正常起跑。
    const started = await automation.tick(new Date('2026-06-02T09:35:00+08:00'));
    assert.equal(started.handled, true);
    assert.equal(started.runId > 0, true);
    assert.equal(sourceCalls.length, 1);
    await started.finished;
  }, { slotWarmup: { firstMinMinutes: 30, firstMaxMinutes: 30, subsequentMaxMinutes: 0 } });
});


test('TocAutomationService dailyTargetJitter 确定性回撤 greeting targetCount', async () => {
  await withAutomation(async ({ jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 10, position: 0 }]
    });

    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.handled, true);
    await first.finished;

    const expected = computeDailyTargetCount(10, {
      slotId: slot.id,
      jobId: 1,
      runDate: '2026-06-02',
      dayOfWeek: 2,
      jitter: { pullbackRatio: 0.3, minRatio: 0.7 }
    });
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, expected);
    assert.equal(sourceCalls[0].targetCount >= 7 && sourceCalls[0].targetCount <= 10, true);
  }, { dailyTargetJitter: { pullbackRatio: 0.3, minRatio: 0.7 } });
});

test('TocAutomationService dailyTargetJitter 周末跳过日不写 slot_run', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 10, position: 0 }]
    });

    const skipped = await automation.tick(new Date('2026-06-06T10:15:00+08:00'));
    assert.equal(skipped.handled, false);
    assert.equal(skipped.reason, 'daily_skip_day');
    assert.equal(sourceCalls.length, 0);
    const slotRuns = await pool.query('select count(*) as c from plan_slot_runs');
    assert.equal(Number(slotRuns.rows[0].c), 0);
  }, { dailyTargetJitter: { weekendSkipRatio: 1 } });
});
