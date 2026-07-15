const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');
const { TaskLock } = require('../src/services/task-lock');
const { AccountSafetyService } = require('../src/services/account-safety-service');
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
  const accountSafety = options.withAccountSafety ? new AccountSafetyService({ pool }) : null;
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
  const followupLoopService = options.followupLoopService || (options.withFollowupLoop ? {
    async run(payload) {
      followupCalls.push(payload);
      await agent.recordRunEvent({
        runId: payload.runId,
        eventType: 'followup_loop_stubbed',
        stage: 'followup_loop',
        message: 'stubbed followup loop completed',
        payload: { mode: payload.mode || null, maxThreads: payload.maxThreads || null }
      });
      return { ok: true, stats: { mode: payload.mode || null, maxThreads: payload.maxThreads || null } };
    }
  } : null);
  const automation = new TocAutomationService({
    pool,
    agentService: agent,
    jobService: jobs,
    planService: plan,
    runtimeStateService: runtimeState,
    taskLock: options.taskLock || null,
    browserReadiness: options.browserReadiness || null,
    accountSafetyService: accountSafety,
    sourceLoopService,
    followupLoopService,
    nowProvider: () => new Date('2026-06-02T10:15:00+08:00'),
    ...(options.activeRunStaleMs !== undefined ? { activeRunStaleMs: options.activeRunStaleMs } : {}),
    ...(options.runTimeoutMs !== undefined ? { runTimeoutMs: options.runTimeoutMs } : {}),
    ...(options.slotWarmup ? { slotWarmup: options.slotWarmup } : {}),
    ...(options.dailyTargetJitter ? { dailyTargetJitter: options.dailyTargetJitter } : {}),
    ...(options.singleStepDispatch !== undefined ? { singleStepDispatch: options.singleStepDispatch } : {}),
    ...(options.sourceBatchHardCap !== undefined ? { sourceBatchHardCap: options.sourceBatchHardCap } : {})
  });

  try {
    await callback({ pool, agent, jobs, plan, runtimeState, accountSafety, automation, sourceCalls, followupCalls });
  } finally {
    await pool.end();
  }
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

test('TocAutomationService manual startJobSync requires auto-run to be paused', async () => {
  let readinessCalls = 0;
  await withAutomation(async ({ jobs, automation }) => {
    let syncCalls = 0;
    jobs.triggerSync = async () => {
      syncCalls += 1;
      return { ok: true, runId: 1 };
    };

    await assert.rejects(
      automation.startJobSync({ bossAccountId: 1, manual: true }),
      (error) => {
        assert.equal(error.code, 'job_sync_requires_source_paused');
        assert.equal(error.pauseState, 'running');
        return true;
      }
    );
    assert.equal(readinessCalls, 0, '未暂停时不得触达浏览器 readiness');
    assert.equal(syncCalls, 0, '未暂停时不得创建职位同步任务');
  }, {
    browserReadiness: {
      ensureReady: async () => {
        readinessCalls += 1;
        return { ok: true };
      }
    }
  });
});

test('TocAutomationService manual startSourceOnce can run while auto-run is paused', async () => {
  await withAutomation(async ({ pool, jobs, automation, sourceCalls }) => {
    await pool.query("update boss_accounts set pause_state = 'paused', auth_state = 'active', risk_level = 'normal', view_mode = 'normal' where id = 1");
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const result = await automation.startSourceOnce({ targetCount: 2, reason: 'manual' });
    assert.equal(result.ok, true);
    await result.finished;
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 2);
  }, { withAccountSafety: true });
});

test('TocAutomationService manual startInboxDrainOnce can run while auto-run is paused', async () => {
  await withAutomation(async ({ pool, jobs, automation, followupCalls }) => {
    await pool.query("update boss_accounts set pause_state = 'paused', auth_state = 'active', risk_level = 'normal', view_mode = 'normal' where id = 1");
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const result = await automation.startInboxDrainOnce({ maxThreads: 3, reason: 'manual' });
    assert.equal(result.ok, true);
    assert.equal(result.drained, true);
    await result.finished;
    assert.equal(followupCalls.length, 1);
    assert.equal(followupCalls[0].mode, 'inbox_drain');
    assert.equal(followupCalls[0].maxThreads, 3);
  }, { withAccountSafety: true, withFollowupLoop: true });
});

test('TocAutomationService only starts source for BOSS open jobs', async () => {
  await withAutomation(async ({ jobs, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-open', jobKey: 'boss:job-open', jobName: '开放岗位', status: 'open' },
        { bossEncryptJobId: 'job-pending', jobKey: 'boss:job-pending', jobName: '待开放岗位', status: 'pending_open' },
        { bossEncryptJobId: 'job-audit', jobKey: 'boss:job-audit', jobName: '审核失败岗位', status: 'audit_failed' },
        { bossEncryptJobId: 'job-closed', jobKey: 'boss:job-closed', jobName: '已关闭岗位', status: 'closed' },
        { bossEncryptJobId: 'job-offline', jobKey: 'boss:job-offline', jobName: '旧账号岗位', status: 'offline' }
      ]
    });

    for (const jobKey of ['boss:job-pending', 'boss:job-audit', 'boss:job-closed', 'boss:job-offline']) {
      await assert.rejects(
        () => automation.startSourceOnce({ jobKey, targetCount: 1 }),
        // 有职位但不在开放中报 job_not_open(区别于「没同步过职位」的 job_not_found),
        // 路由层据此提示用户去 BOSS 开放职位而不是重新同步。
        /job_not_open/
      );
    }

    const result = await automation.startSourceOnce({ jobKey: 'boss:job-open', targetCount: 1 });
    await result.finished;
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].jobKey, 'boss:job-open');
  });
});

test('TocAutomationService shutdown aborts and drains active launchers', async () => {
  let sawAbort = false;
  const sourceLoopService = {
    run({ signal }) {
      return new Promise((resolve) => {
        const finish = () => {
          sawAbort = true;
          resolve({ ok: false, reason: 'shutdown_aborted' });
        };
        if (signal.aborted) finish();
        else signal.addEventListener('abort', finish, { once: true });
      });
    }
  };
  await withAutomation(async ({ jobs, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const started = await automation.startSourceOnce({ jobKey: 'boss:job-a', targetCount: 1 });

    const result = await automation.shutdown({ timeoutMs: 500 });

    assert.equal(sawAbort, true);
    assert.equal(result.drained, true);
    assert.deepEqual(result.abortedRunIds, [started.runId]);
    await started.finished;
  }, { sourceLoopService });
});

test('TocAutomationService manual startSourceOnce reaps stale active run before blocking', async () => {
  await withAutomation(async ({ pool, agent, jobs, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const stale = await agent.createRun({ runKey: 'source:manual-stale', jobKey: 'boss:job-a', mode: 'source' });
    await agent.markRunStarted({ runId: stale.id, occurredAt: '2026-06-02T08:00:00+08:00' });
    await pool.query('update sourcing_runs set updated_at = $2 where id = $1', [stale.id, '2026-06-02 00:00:00']);
    await pool.query('update browser_instances set status = $2, current_run_id = $1 where id = 1', [stale.id, 'busy']);
    agent.recoverBrowserWindowInteraction = async () => ({
      ok: true,
      cdpRecovery: { ok: true, recovered: true },
      nativeRecovery: { ok: true, recovered: true }
    });

    const started = await automation.startSourceOnce({ jobKey: 'boss:job-a', targetCount: 1, reason: 'manual' });
    await started.finished;

    const staleRow = await pool.query('select status, completed_at from sourcing_runs where id = $1', [stale.id]);
    assert.equal(staleRow.rows[0].status, 'failed');
    assert.ok(staleRow.rows[0].completed_at);
    assert.notEqual(started.runId, stale.id);
  });
});

test('TocAutomationService force reaps non-stale active runs for startup orphan reconciliation', async () => {
  await withAutomation(async ({ pool, agent, jobs, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const orphan = await agent.createRun({ runKey: 'source:startup-orphan', jobKey: 'boss:job-a', mode: 'source' });
    const recoveredRunIds = [];
    agent.recoverBrowserWindowInteraction = async ({ runId }) => {
      recoveredRunIds.push(runId);
      return {
        ok: true,
        cdpRecovery: { ok: true, recovered: true },
        nativeRecovery: { ok: true, recovered: true }
      };
    };
    await agent.markRunStarted({ runId: orphan.id, occurredAt: '2026-06-02T10:14:00+08:00' });
    await pool.query('update browser_instances set status = $2, current_run_id = $1 where id = 1', [orphan.id, 'busy']);

    const reaped = await automation.reapStaleActiveRuns(new Date('2026-06-02T10:15:00+08:00'), null, { force: true });

    assert.equal(reaped, 1);
    assert.deepEqual(recoveredRunIds, [orphan.id], '启动收口状态前必须解除遗留 CDP/native 禁手');
    const run = await pool.query('select status, completed_at from sourcing_runs where id = $1', [orphan.id]);
    assert.equal(run.rows[0].status, 'failed');
    assert.ok(run.rows[0].completed_at);
    const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'idle');
    assert.equal(browser.rows[0].current_run_id, null);
  });
});

test('TocAutomationService hard-gates and PRESERVES the orphan run when browser input cannot be recovered', async () => {
  await withAutomation(async ({ pool, agent, jobs, accountSafety, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const orphan = await agent.createRun({
      runKey: 'source:startup-orphan-recovery-failed',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    await agent.markRunStarted({ runId: orphan.id, occurredAt: '2026-06-02T10:14:00+08:00' });
    await pool.query('update browser_instances set status = $2, current_run_id = $1 where id = 1', [orphan.id, 'busy']);
    agent.recoverBrowserWindowInteraction = async () => {
      throw new Error('cdp_unignore_failed');
    };

    const reaped = await automation.reapStaleActiveRuns(
      new Date('2026-06-02T10:15:00+08:00'),
      null,
      { force: true }
    );

    // 恢复失败不算 reap:run 不能被终结,否则永久失去下次重启重试恢复的机会。
    assert.equal(reaped, 0);
    const run = await pool.query('select status, completed_at from sourcing_runs where id = $1', [orphan.id]);
    assert.equal(run.rows[0].status, 'running', '恢复失败必须保留 run 于 active 供下次重试');
    assert.equal(run.rows[0].completed_at, null);
    const browser = await pool.query('select status from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'busy', '未确认恢复前不得释放浏览器');
    // 仍必须开硬门禁停掉该账号自动化(账号已知=1)。
    const status = await accountSafety.getStatus({ bossAccountId: 1 });
    assert.equal(status.status, 'hard_risk_gate');
    assert.equal(status.recentEvidence.signalClass, 'automation_uncertain');
    assert.equal(status.recentEvidence.diagnostics.reason, 'browser_window_orphan_recovery_failed');
  }, { withAccountSafety: true });
});

test('TocAutomationService preserves an orphan when recovery returns an unconfirmed success shape', async () => {
  await withAutomation(async ({ pool, agent, jobs, accountSafety, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const orphan = await agent.createRun({
      runKey: 'source:startup-orphan-recovery-unconfirmed',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    await agent.markRunStarted({ runId: orphan.id, occurredAt: '2026-06-02T10:14:00+08:00' });
    await pool.query('update browser_instances set status = $2, current_run_id = $1 where id = 1', [orphan.id, 'busy']);
    agent.recoverBrowserWindowInteraction = async () => ({
      ok: true,
      recovered: false,
      skipped: 'browser_recovery_not_supported'
    });

    const reaped = await automation.reapStaleActiveRuns(
      new Date('2026-06-02T10:15:00+08:00'),
      null,
      { force: true }
    );

    assert.equal(reaped, 0);
    const run = await pool.query('select status, completed_at from sourcing_runs where id = $1', [orphan.id]);
    assert.equal(run.rows[0].status, 'running');
    assert.equal(run.rows[0].completed_at, null);
    const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'busy');
    assert.equal(Number(browser.rows[0].current_run_id), Number(orphan.id));
    const status = await accountSafety.getStatus({ bossAccountId: 1 });
    assert.equal(status.status, 'hard_risk_gate');
    assert.equal(status.recentEvidence.diagnostics.error, 'browser_window_orphan_recovery_unconfirmed');
  }, { withAccountSafety: true });
});

test('TocAutomationService retries orphan recovery on a later restart and only then terminates the run', async () => {
  await withAutomation(async ({ pool, agent, jobs, accountSafety, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const orphan = await agent.createRun({
      runKey: 'source:startup-orphan-retry',
      jobKey: 'boss:job-a',
      mode: 'source'
    });
    await agent.markRunStarted({ runId: orphan.id, occurredAt: '2026-06-02T10:14:00+08:00' });
    await pool.query('update browser_instances set status = $2, current_run_id = $1 where id = 1', [orphan.id, 'busy']);

    // 第一次重启:恢复失败 → 保留 run。
    agent.recoverBrowserWindowInteraction = async () => { throw new Error('cdp_unignore_failed'); };
    const firstReaped = await automation.reapStaleActiveRuns(new Date('2026-06-02T10:15:00+08:00'), null, { force: true });
    assert.equal(firstReaped, 0);
    let run = await pool.query('select status from sourcing_runs where id = $1', [orphan.id]);
    assert.equal(run.rows[0].status, 'running');

    // 第二次重启:浏览器已恢复正常 → 恢复成功 → 这次才终结并释放。
    agent.recoverBrowserWindowInteraction = async () => ({
      ok: true,
      cdpRecovery: { ok: true, recovered: true },
      nativeRecovery: { ok: true, recovered: true }
    });
    const secondReaped = await automation.reapStaleActiveRuns(new Date('2026-06-02T10:16:00+08:00'), null, { force: true });
    assert.equal(secondReaped, 1);
    run = await pool.query('select status, completed_at from sourcing_runs where id = $1', [orphan.id]);
    assert.equal(run.rows[0].status, 'failed');
    assert.ok(run.rows[0].completed_at);
    const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'idle');
    assert.equal(browser.rows[0].current_run_id, null);
  }, { withAccountSafety: true });
});

test('TocAutomationService ordinary stale cleanup cannot discard an orphan whose browser recovery is still failing', async () => {
  await withAutomation(async ({ pool, agent, jobs, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-orphan-tick', jobKey: 'boss:job-orphan-tick', jobName: '遗留恢复岗位' }]
    });
    const orphan = await agent.createRun({
      runKey: 'source:startup-orphan-survives-tick',
      jobKey: 'boss:job-orphan-tick',
      mode: 'source'
    });
    await agent.markRunStarted({ runId: orphan.id, occurredAt: '2026-06-01T01:00:00.000Z' });
    await pool.query("update sourcing_runs set updated_at = '2026-06-01 01:00:00' where id = $1", [orphan.id]);
    await pool.query('update browser_instances set status = $2, current_run_id = $1 where id = 1', [orphan.id, 'busy']);
    agent.recoverBrowserWindowInteraction = async () => { throw new Error('cdp_unignore_still_failed'); };

    const startupReaped = await automation.reapStaleActiveRuns(
      new Date('2026-06-02T10:15:00+08:00'),
      null,
      { force: true }
    );
    assert.equal(startupReaped, 0);

    await automation.tickForAccount(1, new Date('2026-06-02T10:15:00+08:00'));

    const run = await pool.query('select status, completed_at from sourcing_runs where id = $1', [orphan.id]);
    assert.equal(run.rows[0].status, 'running', '普通 tick 也必须保留待恢复 orphan');
    assert.equal(run.rows[0].completed_at, null);
    const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'busy');
    assert.equal(Number(browser.rows[0].current_run_id), Number(orphan.id));
  }, { withAccountSafety: true, activeRunStaleMs: 1 });
});

test('TocAutomationService manual source run is capped by saved plan daily limit', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const jobId = (await pool.query("select id from jobs where job_key = 'boss:job-a'")).rows[0].id;
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId, allocation: 5, position: 0 }],
      metadata: { dailyLimit: 5 }
    });
    for (let i = 0; i < 3; i += 1) await insertGreet(pool, jobId, `manual-cap-${i}`, '2026-06-02');

    const result = await automation.startSourceOnce({ targetCount: 4 });
    await result.finished;

    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 2);
  });
});

test('TocAutomationService manual source run stops before launching when daily plan limit is full', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const jobId = (await pool.query("select id from jobs where job_key = 'boss:job-a'")).rows[0].id;
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId, allocation: 5, position: 0 }],
      metadata: { dailyLimit: 5 }
    });
    for (let i = 0; i < 5; i += 1) await insertGreet(pool, jobId, `manual-full-${i}`, '2026-06-02');

    await assert.rejects(
      () => automation.startSourceOnce({ targetCount: 1 }),
      (error) => error.message === 'source_schedule_blocked' && error.reason === 'daily_total_cap_reached'
    );

    assert.equal(sourceCalls.length, 0);
    const planAfter = await pool.query('select metadata from recruitment_plans where id = $1', [planRow.id]);
    const meta = JSON.parse(planAfter.rows[0].metadata);
    assert.equal(meta.sourceQuotaBlock.reason, 'daily_total_cap_reached');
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
    assert.equal(readinessCalls[0].foreground, true, '自动化开跑前应恢复/最大化浏览器,避免外接屏停帧');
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
    // 同账号(boss:1)已有 run 持锁 → 同账号串行,新 source 必须让位抛 task_already_running。
    assert.equal(taskLock.tryAcquire({ runId: 'existing-run', jobKey: 'boss:other', taskType: 'source', bossAccountId: 1 }), true);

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

// 回归:线上崩溃根因 —— 推荐页选岗失败(boss_recommend_job_not_found,岗位在 BOSS 推荐位下拉里
// 不可选)被标 'skipped' 后,因 #isSlotRunSnapshotJobComplete 只认 'completed',slot_run 永远判
// 「未完成」,每个 plan tick(~60s)都 resume 重试,单日实测 217 次/5h 拖垮客户端。修复后:确定性
// 选岗失败标 terminalFailure,本 slot_run 即终结,后续 tick 不再 resume,只尝试一次。
for (const variant of [
  { name: '单步 dispatcher', opts: { singleStepDispatch: true } },
  { name: '旧路径', opts: { singleStepDispatch: false } }
]) {
  test(`TocAutomationService SQLite plan tick 不无限重试推荐页选岗失败(job_not_found)的岗位(${variant.name})`, async () => {
    const scriptedSourceCalls = [];
    const followupCalls = [];
    const sourceLoopService = {
      async run(payload) {
        scriptedSourceCalls.push(payload);
        // 模拟「AI设计师」在 BOSS 推荐页岗位下拉里不可选:选岗失败、零进度、确定性失败
        return {
          ok: false,
          reason: 'recommend_job_select_failed',
          selectReason: 'boss_recommend_job_not_found',
          stats: { greeted: 0, achievedCount: 0 }
        };
      }
    };
    const followupLoopService = {
      async run(payload) {
        followupCalls.push(payload);
        return { ok: true, stats: {} };
      }
    };

    await withAutomation(async ({ pool, jobs, plan, automation }) => {
      await jobs.upsertJobsBatch({
        jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'AI设计师' }]
      });
      const planRow = await plan.ensurePlan({ bossAccountId: 1 });
      await plan.upsertSlot({
        planId: planRow.id,
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 11 * 60,
        applicableDays: [true, true, true, true, true, true, true],
        metadata: { rechatEnabled: true },
        jobs: [{ jobId: 1, allocation: 7, position: 0 }]
      });

      const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
      assert.equal(first.handled, true);
      await first.finished;

      // 确定性失败:岗位标 failed + terminalFailure,slot_run 当 tick 即终结(completed)
      const afterFail = await pool.query('select status, snapshot from plan_slot_runs');
      assert.equal(afterFail.rows.length, 1);
      assert.equal(afterFail.rows[0].status, 'completed');
      const snap = JSON.parse(afterFail.rows[0].snapshot);
      assert.equal(snap.jobs[0].status, 'failed');
      assert.equal(snap.jobs[0].terminalFailure, true);
      assert.equal(followupCalls.length, 0, '确定性选岗失败不应额外触发 rechat/沟通页切换');

      // 后续多次 tick(模拟 60s ticker)都不得再重试该岗位 —— 根除死循环。
      // 注意:测试注入了 followupLoopService,slot 完成后的空闲 tick 可能触发周期 inbox_drain;
      // 这里的关键断言是 source 不再增长,而不是 tick 必须 handled=false。
      for (const minute of ['10:30', '10:45', '10:59']) {
        const before = scriptedSourceCalls.length;
        const again = await automation.tick(new Date(`2026-06-02T${minute}:00+08:00`));
        if (again.finished) await again.finished;
        assert.equal(scriptedSourceCalls.length, before, `${minute} 不应再 resume source`);
        assert.notEqual(again.reason, 'slot_resumed', `${minute} 不应再 resume slot`);
      }
      assert.equal(scriptedSourceCalls.length, 1, '选岗失败的岗位只应尝试一次,不得无限重试');
      const finalRows = await pool.query('select count(*) as c from plan_slot_runs');
      assert.equal(Number(finalRows.rows[0].c), 1);
    }, { sourceLoopService, followupLoopService, ...variant.opts });
  });
}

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

test('TocAutomationService SQLite plan tick reaps stale active sourcing_run before dispatching', async () => {
  await withAutomation(async ({ pool, agent, jobs, plan, automation, sourceCalls }) => {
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

    const stale = await agent.createRun({ runKey: 'source:stale', jobKey: 'boss:job-a', mode: 'source' });
    await agent.markRunStarted({ runId: stale.id, occurredAt: '2026-06-02T09:00:00+08:00' });
    await pool.query(
      `update sourcing_runs set updated_at = '2026-06-02 01:00:00' where id = $1`,
      [stale.id]
    );
    await pool.query(
      `update browser_instances set status = 'busy', current_run_id = $1 where id = 1`,
      [stale.id]
    );
    agent.recoverBrowserWindowInteraction = async () => ({
      ok: true,
      cdpRecovery: { ok: true, recovered: true },
      nativeRecovery: { ok: true, recovered: true }
    });

    const res = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(res.handled, true);
    assert.notEqual(res.runId, stale.id);
    await res.finished;

    const staleRow = await pool.query('select status, completed_at from sourcing_runs where id = $1', [stale.id]);
    assert.equal(staleRow.rows[0].status, 'failed');
    assert.ok(staleRow.rows[0].completed_at);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 4);
  }, { activeRunStaleMs: 5 * 60 * 1000 });
});

test('TocRunLauncher times out a stuck loop and releases the SQLite browser', async () => {
  const stuckLoop = {
    async run(payload) {
      return new Promise((resolve) => {
        payload.signal.addEventListener('abort', () => {
          resolve({ ok: false, reason: 'aborted_by_timeout' });
        });
      });
    }
  };

  await withAutomation(async ({ pool, jobs, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });

    const started = await automation.startSourceOnce({ targetCount: 2 });
    const result = await Promise.race([
      started.finished,
      new Promise((resolve) => setTimeout(() => resolve({ stillRunning: true }), 150))
    ]);

    assert.equal(result.stillRunning, undefined);
    assert.equal(result.ok, false);
    assert.match(result.error || result.reason || '', /timeout/);

    const run = await pool.query('select status, completed_at from sourcing_runs where id = $1', [started.runId]);
    assert.equal(run.rows[0].status, 'failed');
    assert.ok(run.rows[0].completed_at);
    const browser = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(browser.rows[0].status, 'idle');
    assert.equal(browser.rows[0].current_run_id, null);
  }, { sourceLoopService: stuckLoop, runTimeoutMs: 20 });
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

test('TocAutomationService SQLite plan tick: 撞 BOSS 权益墙立即终止本 slot 并写账号级停摆,后续 tick 被 gate', async () => {
  const sourceLoopService = {
    calls: [],
    async run(payload) {
      this.calls.push(payload);
      // 第一个岗位打开候选人详情就撞「今日查看人数已达上限」主动查看权益墙
      return {
        ok: false,
        reason: 'boss_view_quota_exhausted',
        stats: { greeted: 0, blockedUntil: '2026-06-03T00:00:00+08:00' }
      };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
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

    // 核心:撞墙后只跑了第一个岗位,没有切到第二个岗位(消除复测里的"来回切岗位")
    assert.deepEqual(sourceLoopService.calls.map((c) => c.jobKey), ['boss:job-a']);

    // 账号级停摆写进 plan.metadata.sourceQuotaBlock,reason / blockedUntil 透传
    const planAfter = await pool.query('select metadata from recruitment_plans where id = 1');
    const meta = JSON.parse(planAfter.rows[0].metadata);
    assert.ok(meta.sourceQuotaBlock, 'sourceQuotaBlock 应写入 plan.metadata');
    assert.equal(meta.sourceQuotaBlock.reason, 'boss_view_quota_exhausted');
    assert.equal(meta.sourceQuotaBlock.blockedUntil, '2026-06-03T00:00:00+08:00');

    // 第一个岗位撞墙标 skipped,第二个岗位仍 pending(从未启动)
    const slotRuns = await pool.query('select snapshot from plan_slot_runs');
    const snapshot = JSON.parse(slotRuns.rows[0].snapshot);
    assert.equal(snapshot.jobs[0].status, 'skipped');
    assert.equal(snapshot.jobs[1].status, 'pending');

    // 同一天后续 tick 被 gate 拦截,不再启动任何 source loop(等到次日 blockedUntil 过期才放行)
    sourceLoopService.calls.length = 0;
    const blocked = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(blocked.reason, 'source_quota_blocked');
    assert.equal(blocked.blockedUntil, '2026-06-03T00:00:00+08:00');
    assert.equal(sourceLoopService.calls.length, 0);
  }, { sourceLoopService });
});

test('TocAutomationService 手动 startSourceOnce 也尊重账号级配额停摆,抛 source_schedule_blocked', async () => {
  const sourceLoopService = {
    calls: [],
    async run(payload) {
      this.calls.push(payload);
      return { ok: true, stats: { greeted: 1 } };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    // 直接写一个未过期(次日零点)的账号级停摆
    await pool.query(
      `update recruitment_plans set metadata = $1 where id = $2`,
      [JSON.stringify({ sourceQuotaBlock: { blockedUntil: '2026-06-03T00:00:00+08:00', reason: 'boss_view_quota_exhausted' } }), planRow.id]
    );

    // 手动触发必须被拒,且不启动任何 source loop
    await assert.rejects(
      automation.startSourceOnce({ jobKey: 'boss:job-a', reason: 'manual' }),
      (err) => {
        assert.equal(err.message, 'source_schedule_blocked');
        assert.equal(err.reason, 'boss_view_quota_exhausted');
        assert.equal(err.blockedUntil, '2026-06-03T00:00:00+08:00');
        return true;
      }
    );
    assert.equal(sourceLoopService.calls.length, 0);
  }, { sourceLoopService });
});

test('TocAutomationService source 遇到 BOSS 风控验证后写 authBlock 并拦截后续 tick', async () => {
  const sourceLoopService = {
    calls: [],
    async run(payload) {
      this.calls.push(payload);
      return {
        ok: false,
        reason: 'boss_risk_verify_blocked',
        stats: {
          greeted: 0,
          reason: 'boss_risk_verify_blocked',
          blockedUntil: '2026-06-03T00:00:00+08:00'
        }
      };
    }
  };

  await withAutomation(async ({ pool, jobs, plan, automation }) => {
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

    assert.deepEqual(sourceLoopService.calls.map((c) => c.jobKey), ['boss:job-a']);
    const planAfter = await pool.query('select metadata from recruitment_plans where id = 1');
    const meta = JSON.parse(planAfter.rows[0].metadata);
    assert.ok(meta.authBlock, 'authBlock 应写入 plan.metadata');
    assert.equal(meta.authBlock.reason, 'boss_risk_verify_blocked');
    assert.equal(meta.authBlock.blockedUntil, '2026-06-03T00:00:00+08:00');

    const snapshotRow = await pool.query('select snapshot from plan_slot_runs');
    const snapshot = JSON.parse(snapshotRow.rows[0].snapshot);
    assert.equal(snapshot.jobs[0].status, 'skipped');
    assert.equal(snapshot.jobs[1].status, 'pending');

    sourceLoopService.calls.length = 0;
    const blocked = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(blocked.reason, 'boss_auth_blocked');
    assert.equal(blocked.blockedUntil, '2026-06-03T00:00:00+08:00');
    assert.equal(sourceLoopService.calls.length, 0);
  }, { sourceLoopService });
});

test('TocAutomationService third-party tool warning uses recoverable Hard Gate without legacy authBlock', async () => {
  const sourceLoopService = {
    async run() {
      return {
        ok: false,
        reason: 'boss_third_party_tool_warning',
        stats: { greeted: 0, reason: 'boss_third_party_tool_warning' }
      };
    }
  };

  await withAutomation(async ({ pool, jobs, plan, accountSafety, automation }) => {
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
      jobs: [{ jobId: 1, allocation: 1, position: 0 }]
    });

    const result = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await result.finished;

    const planAfter = await pool.query('select metadata from recruitment_plans where id = $1', [planRow.id]);
    const metadata = JSON.parse(planAfter.rows[0].metadata);
    assert.equal(metadata.authBlock, undefined);

    const blocked = await accountSafety.getStatus({ bossAccountId: 1 });
    assert.equal(blocked.status, 'hard_risk_gate');
    assert.equal(blocked.authState, 'active');

    const recovered = await accountSafety.recoverHardGate({ bossAccountId: 1 });
    assert.equal(recovered.status, 'normal');
    assert.equal(recovered.automationEligible, true);
  }, { sourceLoopService, withAccountSafety: true });
});

test('TocAutomationService 手动 startSourceOnce 尊重账号级 authBlock,抛 source_schedule_blocked', async () => {
  const sourceLoopService = {
    calls: [],
    async run(payload) {
      this.calls.push(payload);
      return { ok: true, stats: { greeted: 1 } };
    }
  };

  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await pool.query(
      `update recruitment_plans set metadata = $1 where id = $2`,
      [JSON.stringify({ authBlock: { blockedUntil: '2026-06-03T00:00:00+08:00', reason: 'boss_risk_verify_blocked' } }), planRow.id]
    );

    await assert.rejects(
      automation.startSourceOnce({ jobKey: 'boss:job-a', reason: 'manual' }),
      (err) => {
        assert.equal(err.message, 'source_schedule_blocked');
        assert.equal(err.reason, 'boss_risk_verify_blocked');
        assert.equal(err.blockedUntil, '2026-06-03T00:00:00+08:00');
        return true;
      }
    );
    assert.equal(sourceLoopService.calls.length, 0);
  }, { sourceLoopService });
});

test('TocAutomationService startJobSync 遇账号级 authBlock:自动跳过,手动抛 boss_auth_blocked', async () => {
  let readinessCalls = 0;
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await pool.query(
      `update recruitment_plans set metadata = $1 where id = $2`,
      [JSON.stringify({ authBlock: { blockedUntil: '2026-06-03T00:00:00+08:00', reason: 'boss_risk_verify_blocked' } }), planRow.id]
    );
    let syncCalls = 0;
    jobs.triggerSync = async () => {
      syncCalls += 1;
      return { ok: true, runId: 1 };
    };

    const skipped = await automation.startJobSync({ bossAccountId: 1 });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'boss_auth_blocked');
    assert.equal(skipped.blockReason, 'boss_risk_verify_blocked');
    assert.equal(skipped.blockedUntil, '2026-06-03T00:00:00+08:00');

    await assert.rejects(
      automation.startJobSync({ bossAccountId: 1, manual: true }),
      (err) => {
        assert.equal(err.message, 'boss_auth_blocked');
        assert.equal(err.reason, 'boss_risk_verify_blocked');
        assert.equal(err.blockedUntil, '2026-06-03T00:00:00+08:00');
        return true;
      }
    );
    assert.equal(readinessCalls, 0, 'authBlock gate 命中时不得触达浏览器 readiness');
    assert.equal(syncCalls, 0, 'authBlock gate 命中时不得创建 job sync run');
  }, {
    browserReadiness: {
      ensureReady: async () => {
        readinessCalls += 1;
        return { ok: true };
      }
    }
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
    assert.equal(scriptedSourceCalls[0].inboxPreemptGreetIntervalMin, 1);
    assert.equal(scriptedSourceCalls[0].inboxPreemptGreetIntervalMax, 3);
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

// ── P1 单步 dispatcher(singleStepDispatch=true)──────────────────────────────
test('TocAutomationService 单步 dispatcher:每 tick 至多一岗,跨 tick 按 position 推进并最终标 completed', async () => {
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

    // tick 1:只起 position 最小的 job-a 一条有界 run(cap 8 > 4 → batch=4),await 完成后本 tick 即返回
    const r1 = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(r1.handled, true);
    assert.deepEqual(sourceCalls.map((c) => c.jobKey), ['boss:job-a']);
    assert.equal(sourceCalls[0].targetCount, 4);
    const snap1 = JSON.parse((await pool.query('select snapshot from plan_slot_runs')).rows[0].snapshot);
    assert.deepEqual(snap1.jobs.map((j) => j.status), ['completed', 'pending']);

    // tick 2:resume → 只起 job-b,job-a 不再重复
    const r2 = await automation.tick(new Date('2026-06-02T10:20:00+08:00'));
    assert.equal(r2.handled, true);
    assert.deepEqual(sourceCalls.map((c) => c.jobKey), ['boss:job-a', 'boss:job-b']);
    assert.equal(sourceCalls[1].targetCount, 3);

    // 两岗均完工 → slot_run 标 completed
    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed');
    assert.deepEqual(JSON.parse(slotRuns.rows[0].snapshot).jobs.map((j) => j.status), ['completed', 'completed']);
  }, { singleStepDispatch: true });
});

test('TocAutomationService 单步 dispatcher:sourceBatchHardCap 截成有界小批,累计恰达 allocation 绝不超配', async () => {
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
      jobs: [{ jobId: 1, allocation: 5, position: 0 }]
    });

    // cap=2:5 个配额被切成 2+2+1 三条有界 run,跨 3 个 tick;末段 remaining=1 故只打 1,累计恰好 5 不超
    await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await automation.tick(new Date('2026-06-02T10:20:00+08:00'));
    await automation.tick(new Date('2026-06-02T10:25:00+08:00'));

    assert.deepEqual(sourceCalls.map((c) => c.targetCount), [2, 2, 1]);
    const slotRuns = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed');
    const snap = JSON.parse(slotRuns.rows[0].snapshot);
    assert.equal(snap.jobs[0].status, 'completed');
    assert.equal(snap.jobs[0].cumulativeGreeted, 5);
  }, { singleStepDispatch: true, sourceBatchHardCap: 2 });
});

// ── P1 反并发:plan_tick 纳入全局 taskLock ────────────────────────────────────
test('TocAutomationService plan_tick 撞全局 taskLock 时优雅让位:不起 source run、不抛,锁释放后续跑', async () => {
  const taskLock = new TaskLock();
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
      jobs: [{ jobId: 1, allocation: 5, position: 0 }]
    });
    // 模拟「另一 tick / 未 await 的后台实例」已持有本账号(boss:1)浏览器锁(根因放大器)
    assert.equal(taskLock.tryAcquire({ runId: 'other-active-run', jobKey: 'boss:other', taskType: 'source', bossAccountId: 1 }), true);

    const blocked = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    // plan_tick 撞锁 → 优雅让位,绝不起第二条并发 source run、也不抛错
    assert.equal(blocked.handled, false);
    assert.equal(blocked.reason, 'run_already_active');
    assert.equal(sourceCalls.length, 0);
    // 该岗仍 pending,留待下一 tick(锁释放后)续跑
    const snap = JSON.parse((await pool.query('select snapshot from plan_slot_runs')).rows[0].snapshot);
    assert.equal(snap.jobs[0].status, 'pending');

    // 锁释放后再 tick:正常起 run 续跑
    taskLock.release('other-active-run');
    const ok = await automation.tick(new Date('2026-06-02T10:20:00+08:00'));
    await ok.finished;
    assert.equal(ok.handled, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].jobKey, 'boss:job-a');
  }, { taskLock });
});

// ── commit① 统一浏览器锁:source/inbox_drain/rechat 共享 launcher 的 __global__ taskLock ──
test('TocAutomationService 统一浏览器锁:source 持锁期间 inbox_drain/rechat 让位,释放后可起', async () => {
  const taskLock = new TaskLock();
  let resolveSource;
  const sourceLoopService = {
    calls: [],
    run(payload) {
      this.calls.push(payload);
      return new Promise((res) => { resolveSource = () => res({ ok: true, stats: { greeted: 1 } }); });
    }
  };
  const followupCalls = [];
  const followupLoopService = {
    run(payload) { followupCalls.push(payload); return Promise.resolve({ ok: true, stats: { greeted: 0 } }); }
  };
  await withAutomation(async ({ jobs, automation }) => {
    await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'AI产品经理' }] });

    // 起一条 source run:持有 __global__ 锁直到 resolve(模拟正在跑的寻源)
    const started = await automation.startSourceOnce({ jobKey: 'boss:job-a', targetCount: 5, reason: 'plan_tick' });
    assert.equal(sourceLoopService.calls.length, 1);
    assert.equal(taskLock.getAllHolders().length, 1, 'source 应持有全局浏览器锁');

    // 持锁期间:自动 inbox_drain 撞锁让位(skipped,不起 run、不双占 9223)
    const drain = await automation.startInboxDrainOnce({ reason: 'periodic_active_window' });
    assert.equal(drain.drained, false);
    assert.equal(drain.skipped, 'task_already_running');

    // 持锁期间:rechat 撞锁抛 task_already_running(不起 run)
    await assert.rejects(
      automation.startFollowupOnce({ jobKey: 'boss:job-a', mode: 'rechat' }),
      /task_already_running/
    );
    assert.equal(followupCalls.length, 0);
    assert.equal(taskLock.getAllHolders().length, 1, '仍只有 source 一个持有者,无并发');

    // 释放 source → 锁交接
    resolveSource();
    await started.finished;
    assert.equal(taskLock.getAllHolders().length, 0, 'source 收尾后锁必须释放');

    // 释放后 inbox_drain 能干净起跑
    const drain2 = await automation.startInboxDrainOnce({ reason: 'periodic_active_window' });
    assert.equal(drain2.drained, true);
    await drain2.finished;
    assert.equal(taskLock.getAllHolders().length, 0);
  }, { taskLock, sourceLoopService, followupLoopService });
});

test('TocAutomationService 统一浏览器锁:drain 不被 await 也不泄漏锁(release 挂在 launcher 内 finished 链)', async () => {
  const taskLock = new TaskLock();
  let resolveDrain;
  const followupLoopService = {
    run() { return new Promise((res) => { resolveDrain = () => res({ ok: true, stats: {} }); }); }
  };
  await withAutomation(async ({ jobs, automation }) => {
    await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'AI产品经理' }] });
    // 起 drain 但【不 await】started.finished —— 复刻 maybePeriodicDrain 透传不 await 的最高危路径
    const started = await automation.startInboxDrainOnce({ reason: 'periodic_active_window' });
    assert.equal(started.drained, true);
    assert.equal(taskLock.isBusy(), true, 'drain 持锁期间锁应被占用');

    resolveDrain();
    // flush 微任务让 launcher 内 finished.finally(release) 跑完(全程未 await started.finished)
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(taskLock.isBusy(), false, 'drain 完成后锁必须释放,否则锁泄漏→全局饿死');
  }, { taskLock, followupLoopService });
});

test('TocAutomationService 单步 dispatcher:高优职位未满额前绝不跳低优(复刻 AI产品→美容顾问 横跳现场)', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-ai', jobKey: 'boss:job-ai', jobName: 'AI产品经理' },
        { bossEncryptJobId: 'job-mr', jobKey: 'boss:job-mr', jobName: '美容顾问' }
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
        { jobId: 1, allocation: 10, position: 0 },  // AI产品经理 优先0 配10
        { jobId: 2, allocation: 5, position: 1 }     // 美容顾问 优先1 配5
      ]
    });

    // cap=4:AI产品10 需 4+4+2 三个 tick 打满,期间美容顾问绝不插入;打满后才轮美容顾问(4+1)
    for (let i = 0; i < 6; i += 1) {
      await automation.tick(new Date(`2026-06-02T10:1${i}:00+08:00`));
    }

    const seq = sourceCalls.map((c) => c.jobKey);
    assert.deepEqual(seq, ['boss:job-ai', 'boss:job-ai', 'boss:job-ai', 'boss:job-mr', 'boss:job-mr']);
    assert.deepEqual(sourceCalls.map((c) => c.targetCount), [4, 4, 2, 4, 1]);
    // 美容顾问首次出现前,AI产品经理必已满额(连续出现 3 次)——无横跳
    const firstMr = seq.indexOf('boss:job-mr');
    assert.equal(seq.slice(0, firstMr).every((k) => k === 'boss:job-ai'), true, 'AI产品未满额前绝不跳美容顾问');
    const slotRuns = await pool.query('select status from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed');
  }, { singleStepDispatch: true, sourceBatchHardCap: 4 });
});

test('TocAutomationService 单步 dispatcher:撞 BOSS 权益墙写停摆且 slot_run 标 completed(不卡 running)', async () => {
  const sourceLoopService = {
    calls: [],
    async run(payload) {
      this.calls.push(payload);
      // 打开候选人详情即撞「今日查看人数已达上限」权益墙
      return { ok: false, reason: 'boss_view_quota_exhausted', stats: { greeted: 0, blockedUntil: '2026-06-03T00:00:00+08:00' } };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: 'AI产品经理' }] });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 5, position: 0 }]
    });

    const result = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    await result.finished;

    // P2-1:单步路径撞墙后 slot_run 必须标 completed,不能卡在 running(否则当天 UI 一直显示"执行中")
    const slotRuns = await pool.query('select status from plan_slot_runs');
    assert.equal(slotRuns.rows[0].status, 'completed', '撞墙后 slot_run 应标 completed,不卡 running');
    // 账号级停摆已写
    const meta = JSON.parse((await pool.query('select metadata from recruitment_plans where id = 1')).rows[0].metadata);
    assert.ok(meta.sourceQuotaBlock, 'sourceQuotaBlock 应写入');
    assert.equal(meta.sourceQuotaBlock.reason, 'boss_view_quota_exhausted');
  }, { singleStepDispatch: true, sourceLoopService });
});

// ── 岗位级打招呼计划(自定义时段)调度语义 ─────────────────────────────────────

test('TocAutomationService 自定义时段全生命周期:白天跑 system 岗 → 等窗不完结 → 晚间窗内按窗口配额派发', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' },
        { bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '销售顾问(晚班)' }
      ]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [
        { jobId: 1, allocation: 3, position: 0 },
        {
          jobId: 2,
          allocation: 5,
          position: 1,
          metadata: { greetPlan: { mode: 'custom', slots: [{ start: '18:30', end: '21:00', count: 5 }] } }
        }
      ]
    });

    // tick1(白天 10:15,全局窗内):只派 system 岗,custom 岗不在窗内
    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.handled, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].jobKey, 'boss:job-a');
    assert.equal(sourceCalls[0].targetCount, 3);

    // snapshot 冻结 greetPlan(resume 路径只读 snapshot,不冻结则次 tick 起 custom 语义丢失)
    const snap1 = await pool.query('select snapshot from plan_slot_runs');
    const frozen = JSON.parse(snap1.rows[0].snapshot).jobs.find((j) => j.job_id === 2);
    assert.equal(frozen.greetPlan.slots[0].start, '18:30');

    // tick2(白天 10:30):system 岗已完工,custom 岗等晚间窗 → wait,slot_run 保持 running
    const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(second.handled, false);
    assert.equal(second.finished?.waitingForGreetWindow, true);
    assert.equal(sourceCalls.length, 1);
    const midRun = await pool.query('select status from plan_slot_runs');
    assert.equal(midRun.rows[0].status, 'running');

    // tick3(晚间 19:00,全局窗之外):custom 岗按窗口配额派发
    const third = await automation.tick(new Date('2026-06-02T19:00:00+08:00'));
    assert.equal(third.handled, true);
    assert.equal(sourceCalls.length, 2);
    assert.equal(sourceCalls[1].jobKey, 'boss:job-b');
    assert.equal(sourceCalls[1].targetCount, 5);

    // 窗口打满(stub 全额完成)→ 全窗结清 → slot_run completed
    const done = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(done.rows[0].status, 'completed');
    const jobB = JSON.parse(done.rows[0].snapshot).jobs.find((j) => j.job_id === 2);
    assert.equal(jobB.status, 'completed');
    assert.equal(jobB.remainingTarget, 0);
  }, { singleStepDispatch: true }); // 自定义时段只在单步 dispatcher(生产默认)下生效
});

test('TocAutomationService 自定义时段窗口跑空:同窗标 exhausted 不再重试,后续窗口照常派发', async () => {
  // 定制 stub:每次只打出 2 个(< batch),模拟候选池枯竭跑空
  const dryCalls = [];
  const drySourceLoop = {
    async run(payload) {
      dryCalls.push(payload);
      return { ok: true, stats: { greeted: 2 } };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    const sourceCalls = dryCalls;
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '销售顾问(晚班)' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId: 1,
        allocation: 8,
        position: 0,
        metadata: {
          greetPlan: {
            mode: 'custom',
            slots: [
              { start: '18:30', end: '21:00', count: 5 },
              { start: '21:30', end: '23:30', count: 3 }
            ]
          }
        }
      }]
    });

    // tick1(19:00):窗口内派发 batch 5,stub 只打出 2 个(候选池枯竭)→ 该窗 exhausted
    const first = await automation.tick(new Date('2026-06-02T19:00:00+08:00'));
    assert.equal(first.handled, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 5);

    const afterDry = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(afterDry.rows[0].status, 'running');
    const jobEntry = JSON.parse(afterDry.rows[0].snapshot).jobs[0];
    assert.equal(jobEntry.status, 'running');
    assert.deepEqual(jobEntry.greetPlanExhaustedWindows, ['18:30']);

    // tick2(19:10,仍在第一窗内):exhausted 窗不再派发 → wait,防窗内每分钟重试风暴
    const second = await automation.tick(new Date('2026-06-02T19:10:00+08:00'));
    assert.equal(second.finished?.waitingForGreetWindow, true);
    assert.equal(sourceCalls.length, 1);

    // tick3(21:35,第二窗内):照常派发 batch 3;又跑空 → 两窗都结清 → 岗位/slot_run 完结
    const third = await automation.tick(new Date('2026-06-02T21:35:00+08:00'));
    assert.equal(third.handled, true);
    assert.equal(sourceCalls.length, 2);
    assert.equal(sourceCalls[1].targetCount, 3);

    const done = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(done.rows[0].status, 'completed');
    const finalJob = JSON.parse(done.rows[0].snapshot).jobs[0];
    assert.equal(finalJob.status, 'completed');
    assert.deepEqual(finalJob.greetPlanExhaustedWindows, ['18:30', '21:30']);
  }, { sourceLoopService: drySourceLoop, singleStepDispatch: true });
});

test('TocAutomationService 自定义时段瞬态失败:不标 exhausted,下一 tick 同窗重试(区别于跑空)', async () => {
  // 第一条 run 瞬态失败(ok:false 非确定性),第二条恢复正常全额完成
  const calls = [];
  let failFirst = true;
  const flakySourceLoop = {
    async run(payload) {
      calls.push(payload);
      if (failFirst) {
        failFirst = false;
        return { ok: false, reason: 'page_timeout', stats: { greeted: 0 } };
      }
      return { ok: true, stats: { greeted: Number(payload.targetCount) || 1 } };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '销售顾问(晚班)' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId: 1,
        allocation: 5,
        position: 0,
        metadata: { greetPlan: { mode: 'custom', slots: [{ start: '18:30', end: '21:00', count: 5 }] } }
      }]
    });

    await automation.tick(new Date('2026-06-02T19:00:00+08:00'));
    assert.equal(calls.length, 1);
    const afterFail = await pool.query('select status, snapshot from plan_slot_runs');
    const jobAfterFail = JSON.parse(afterFail.rows[0].snapshot).jobs[0];
    // 瞬态失败:skipped(可重试),窗口不进 exhausted 名单
    assert.equal(jobAfterFail.status, 'skipped');
    assert.deepEqual(jobAfterFail.greetPlanExhaustedWindows || [], []);

    // 下一 tick 同窗重试并全额完成
    const second = await automation.tick(new Date('2026-06-02T19:02:00+08:00'));
    assert.equal(second.handled, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].targetCount, 5);
    const done = await pool.query('select snapshot from plan_slot_runs');
    assert.equal(JSON.parse(done.rows[0].snapshot).jobs[0].status, 'completed');
  }, { sourceLoopService: flakySourceLoop, singleStepDispatch: true });
});

// ── 当天改计划当天生效(resume 按当前配置重建 + snapshot 进度合并)─────────────────

for (const variant of [
  { name: '单步 dispatcher', opts: { singleStepDispatch: true } },
  { name: '旧路径', opts: { singleStepDispatch: false } }
]) {
  test(`当天上调岗位分配:当日已完工的 slot_run 重开并只补差额(${variant.name})`, async () => {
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
        jobs: [{ jobId: 1, allocation: 3, position: 0 }]
      });

      const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
      assert.equal(first.handled, true);
      if (first.finished?.then) await first.finished;
      assert.equal(sourceCalls.length, 1);
      assert.equal(sourceCalls[0].targetCount, 3);
      const afterFirst = await pool.query('select status from plan_slot_runs');
      assert.equal(afterFirst.rows[0].status, 'completed');

      // 用户当天把该岗分配从 3 上调到 7(原地 PUT,slot id 不变)
      await plan.upsertSlot({
        planId: planRow.id,
        slotId: slot.id,
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 11 * 60,
        applicableDays: [true, true, true, true, true, true, true],
        jobs: [{ jobId: 1, allocation: 7, position: 0 }]
      });

      // 改前行为:snapshot complete ⇒ slot_already_handled,当天再也不跑;
      // 改后:resume 按当前配置重建,岗位重新入列,只补 7-3=4 的差额。
      const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
      assert.equal(second.handled, true);
      assert.equal(second.reason, 'slot_resumed');
      if (second.finished?.then) await second.finished;
      assert.deepEqual(sourceCalls.map((c) => c.targetCount), [3, 4]);

      const done = await pool.query('select status, snapshot from plan_slot_runs');
      assert.equal(done.rows.length, 1, '同一天只应有一条 slot_run(重开而非另起)');
      assert.equal(done.rows[0].status, 'completed');
      const jobEntry = JSON.parse(done.rows[0].snapshot).jobs.find((j) => Number(j.job_id) === 1);
      assert.equal(jobEntry.status, 'completed');
      assert.equal(jobEntry.cumulativeGreeted, 7);
      assert.equal(jobEntry.remainingTarget, 0);

      // 再 tick 一次:新目标也已完工,不得再跑(无重试风暴)
      const third = await automation.tick(new Date('2026-06-02T10:45:00+08:00'));
      assert.equal(third.handled, false);
      assert.equal(sourceCalls.length, 2);
    }, variant.opts);
  });
}

test('当天上调每日上限:daily_total_cap_reached 停摆立即解除并续跑补打', async () => {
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
      jobs: [{ jobId: 1, allocation: 5, position: 0 }],
      metadata: { dailyLimit: 2 }
    });
    // 账本里当天已打 2 个 → 触发每日总闸
    await insertGreet(pool, 1, 'geek-cap-1', '2026-06-02');
    await insertGreet(pool, 1, 'geek-cap-2', '2026-06-02');

    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.handled, false);
    assert.equal(first.finished?.dailyTotalCapReached, true);
    assert.equal(sourceCalls.length, 0);
    const blockedMeta = JSON.parse((await pool.query('select metadata from recruitment_plans where id = $1', [planRow.id])).rows[0].metadata);
    assert.equal(blockedMeta.sourceQuotaBlock.reason, 'daily_total_cap_reached');

    // 用户当天把每日上限从 2 上调到 5
    await plan.upsertSlot({
      planId: planRow.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 5, position: 0 }],
      metadata: { dailyLimit: 5 }
    });

    // 改前行为:sourceQuotaBlock 挂到次日零点,当天怎么调都不再跑;
    // 改后:总闸属本地配置闸,上限已高于账本已打数 → 立即清除停摆并续跑(账本权威只补 5-2=3)。
    const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(second.handled, true);
    if (second.finished?.then) await second.finished;
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 3);
    const clearedMeta = JSON.parse((await pool.query('select metadata from recruitment_plans where id = $1', [planRow.id])).rows[0].metadata);
    assert.equal(clearedMeta.sourceQuotaBlock, undefined, '上调上限后停摆应被清除');
  }, { singleStepDispatch: true });
});

test('当天新增岗位当天派发(snapshot upsert 补条目),移除岗位就地结清 slot_run', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' },
        { bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '销售顾问' }
      ]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 2, position: 0 }]
    });

    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.handled, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].jobKey, 'boss:job-a');

    // 当天把 job-b 加进计划 → 下一 tick 就该派发,而不是等到明天
    await plan.upsertSlot({
      planId: planRow.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [
        { jobId: 1, allocation: 2, position: 0 },
        { jobId: 2, allocation: 3, position: 1 }
      ]
    });

    const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(second.handled, true);
    if (second.finished?.then) await second.finished;
    assert.equal(sourceCalls.length, 2);
    assert.equal(sourceCalls[1].jobKey, 'boss:job-b');
    assert.equal(sourceCalls[1].targetCount, 3);
    // 中途新增岗位经 #markSlotRunJob upsert 落进 snapshot(改前补丁会被静默丢弃)
    const midSnap = JSON.parse((await pool.query('select snapshot from plan_slot_runs')).rows[0].snapshot);
    const jobBEntry = midSnap.jobs.find((j) => Number(j.job_id) === 2);
    assert.ok(jobBEntry, '新增岗位应有 snapshot 条目');
    assert.equal(jobBEntry.status, 'completed');
    assert.equal(jobBEntry.cumulativeGreeted, 3);

    // 再当天把 job-b 移出计划,同时把 job-a 目标下调回已打数:slot_run 不应挂 running
    await plan.upsertSlot({
      planId: planRow.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 2, position: 0 }]
    });
    const third = await automation.tick(new Date('2026-06-02T10:45:00+08:00'));
    assert.equal(third.handled, false);
    assert.equal(sourceCalls.length, 2, '移除岗位不得再触发新的 source run');
    const done = await pool.query('select status from plan_slot_runs');
    assert.equal(done.rows[0].status, 'completed');
  }, { singleStepDispatch: true });
});

test('当天移除未跑完的岗位:snapshot 残留条目补记 settled,slot_run 就地收尾不卡「执行中」', async () => {
  // 定制 stub:第一岗全额完成,第二岗永不被调用(会被移除)
  const calls = [];
  const stub = {
    async run(payload) {
      calls.push(payload);
      return { ok: true, stats: { greeted: Number(payload.targetCount) || 1 } };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '增长运营' },
        { bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '销售顾问' }
      ]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [
        { jobId: 1, allocation: 2, position: 0 },
        { jobId: 2, allocation: 3, position: 1 }
      ]
    });

    // tick1:单步只跑高优的 job-a;job-b 还挂 pending,slot_run 保持 running
    const first = await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(first.handled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].jobKey, 'boss:job-a');
    const mid = await pool.query('select status from plan_slot_runs');
    assert.equal(mid.rows[0].status, 'running');

    // 当天把 job-b 移出计划
    await plan.upsertSlot({
      planId: planRow.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 11 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 2, position: 0 }]
    });

    // tick2:job-a 已完工、job-b 已移除 → 无可跑岗位;残留条目结清,slot_run 收尾
    const second = await automation.tick(new Date('2026-06-02T10:30:00+08:00'));
    assert.equal(second.handled, false);
    assert.equal(calls.length, 1, '被移除的岗位不得再被派发');
    const done = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(done.rows[0].status, 'completed', '移岗后 slot_run 应就地收尾,不卡「执行中」');
    const removedEntry = JSON.parse(done.rows[0].snapshot).jobs.find((j) => Number(j.job_id) === 2);
    assert.equal(removedEntry.removedFromPlan, true);
    assert.equal(removedEntry.remainingTarget, 0);
  }, { sourceLoopService: stub, singleStepDispatch: true });
});

test('当天改自定义时段:改动的窗口当天生效并清其 exhausted,配置未变则不复跑(无风暴)', async () => {
  // 定制 stub:每次只打出 2 个(< batch),模拟候选池枯竭跑空
  const calls = [];
  const dryStub = {
    async run(payload) {
      calls.push(payload);
      return { ok: true, stats: { greeted: 2 } };
    }
  };
  await withAutomation(async ({ pool, jobs, plan, automation }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-b', jobKey: 'boss:job-b', jobName: '销售顾问(晚班)' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId: 1,
        allocation: 5,
        position: 0,
        metadata: { greetPlan: { mode: 'custom', slots: [{ start: '18:30', end: '21:00', count: 5 }] } }
      }]
    });

    // tick1(19:00):窗口内派发 batch 5,只打出 2(跑空)→ 该窗 exhausted,岗位/时段结清
    await automation.tick(new Date('2026-06-02T19:00:00+08:00'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].targetCount, 5);

    // 用户当天把该窗口 count 上调到 8(窗口配置变化 → 新意图)
    await plan.upsertSlot({
      planId: planRow.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId: 1,
        allocation: 8,
        position: 0,
        metadata: { greetPlan: { mode: 'custom', slots: [{ start: '18:30', end: '21:00', count: 8 }] } }
      }]
    });

    // tick2(19:10):改过的窗口 exhausted 标记被清,当天在同窗内重新派发一次。
    // 派发量 = min(窗口剩余, 日级剩余 Σcount-全天已打) = min(8, 8-2) = 6:上调前打的 2 个
    // 计入日级余额,只补差额(真实环境窗口账本也会数到这 2 个,两道闸口径一致)。
    const second = await automation.tick(new Date('2026-06-02T19:10:00+08:00'));
    assert.equal(second.handled, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].targetCount, 6);

    // tick3(19:20):又跑空 → 重新标 exhausted;配置未再变 → 不复跑(防窗内重试风暴)
    const third = await automation.tick(new Date('2026-06-02T19:20:00+08:00'));
    assert.equal(third.handled, false);
    assert.equal(calls.length, 2);
    const done = await pool.query('select snapshot from plan_slot_runs');
    const entry = JSON.parse(done.rows[0].snapshot).jobs[0];
    assert.deepEqual(entry.greetPlanExhaustedWindows, ['18:30']);
    assert.equal(entry.greetPlan.slots[0].count, 8, 'snapshot 条目应同步当前窗口配置');
  }, { sourceLoopService: dryStub, singleStepDispatch: true });
});

test('当天从系统时段改为自定义时段:上午已打的量计入日级余额,窗口内只补差额不双计数', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '人事专员' }]
    });
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    const slot = await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{ jobId: 1, allocation: 3, position: 0 }] // 先是 system 岗
    });

    // tick1(10:15,全局窗内):system 岗全额打完 3
    await automation.tick(new Date('2026-06-02T10:15:00+08:00'));
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 3);

    // 用户当天把该岗改成自定义时段 14:00-16:00 打 5 个(客户实际操作路径)
    await plan.upsertSlot({
      planId: planRow.id,
      slotId: slot.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId: 1,
        allocation: 5,
        position: 0,
        metadata: { greetPlan: { mode: 'custom', slots: [{ start: '14:00', end: '16:00', count: 5 }] } }
      }]
    });

    // tick2(14:30,新窗口内):窗口账本为 0(上午的 3 个不在窗内),但日级余额只剩 5-3=2 →
    // 只补差额 2;修复前会整窗派 5,当天实打 3+5=8(设置的招呼数+原来的招呼数)。
    const second = await automation.tick(new Date('2026-06-02T14:30:00+08:00'));
    assert.equal(second.handled, true);
    assert.equal(sourceCalls.length, 2);
    assert.equal(sourceCalls[1].targetCount, 2);

    // stub 全额完成 → 全天 5/5,日级打满 → 岗位完结、slot_run 收尾,不留「执行中」
    const done = await pool.query('select status, snapshot from plan_slot_runs');
    assert.equal(done.rows[0].status, 'completed');
    const entry = JSON.parse(done.rows[0].snapshot).jobs[0];
    assert.equal(entry.status, 'completed');
    assert.equal(entry.cumulativeGreeted, 5);
    assert.equal(entry.remainingTarget, 0);
    // 日级打满是配额封顶,不是候选枯竭:窗口不得被误标 exhausted(次日窗口照常可用)
    assert.deepEqual(entry.greetPlanExhaustedWindows || [], []);

    // tick3(14:40,仍在窗内):日级已满,不再派发
    const third = await automation.tick(new Date('2026-06-02T14:40:00+08:00'));
    assert.equal(third.handled, false);
    assert.equal(sourceCalls.length, 2);
  }, { singleStepDispatch: true });
});

test('自定义时段岗:窗口外的手动招呼(账本)计入日级余额,首窗只补差额', async () => {
  await withAutomation(async ({ pool, jobs, plan, automation, sourceCalls }) => {
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '销售顾问(晚班)' }]
    });
    // 上午 10:00(窗口外)手动立即寻源打过 3 个:走 candidate_actions 账本,不经 slot_run
    await insertGreet(pool, 1, 'geek-m1', '2026-06-02');
    await insertGreet(pool, 1, 'geek-m2', '2026-06-02');
    await insertGreet(pool, 1, 'geek-m3', '2026-06-02');
    const planRow = await plan.ensurePlan({ bossAccountId: 1 });
    await plan.upsertSlot({
      planId: planRow.id,
      slotType: 'greeting',
      startMinute: 9 * 60,
      endMinute: 12 * 60,
      applicableDays: [true, true, true, true, true, true, true],
      jobs: [{
        jobId: 1,
        allocation: 5,
        position: 0,
        metadata: { greetPlan: { mode: 'custom', slots: [{ start: '18:30', end: '21:00', count: 5 }] } }
      }]
    });

    // tick(19:00,窗内):窗口账本 0,全天账本 3 → 派发 min(5, 5-3) = 2
    const first = await automation.tick(new Date('2026-06-02T19:00:00+08:00'));
    assert.equal(first.handled, true);
    assert.equal(sourceCalls.length, 1);
    assert.equal(sourceCalls[0].targetCount, 2);
  }, { singleStepDispatch: true });
});
