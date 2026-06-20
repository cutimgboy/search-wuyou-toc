const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SchedulerService,
  computeNextTickDelayMs
} = require('../src/services/scheduler-service');
const { TaskLock } = require('../src/services/task-lock');
const { reloadConfig } = require('../src/config');


test('SchedulerService triggerJobTask returns immediately and respects explicit terminal run state', async () => {
  const queryCalls = [];
  const nanobotCalls = [];
  const recordedEvents = [];
  let releaseNanobot = null;
  let terminalStatusResolve = null;
  const terminalStatusDone = new Promise((resolve) => {
    terminalStatusResolve = resolve;
  });
  let runSequence = 40;

  const pool = {
    async query(sql, params = []) {
      queryCalls.push({ sql, params });

      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }

      if (sql.includes('update sourcing_runs')) {
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes('insert into scheduled_job_runs')) {
        throw new Error('scheduled_job_runs should not be written for ad-hoc manual task');
      }

      if (sql.includes('update scheduled_jobs')) {
        throw new Error('scheduled_jobs should not be updated for ad-hoc manual task');
      }

      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      runSequence += 1;
      return { id: runSequence, runKey: payload.runKey, status: 'pending' };
    },
    async recordRunEvent(payload) {
      recordedEvents.push(payload);
      return { ok: true };
    },
    async runNanobotForSchedule(payload) {
      nanobotCalls.push(payload);
      await new Promise((resolve) => {
        releaseNanobot = resolve;
      });
      return { ok: true };
    },
    async getRunStatus() {
      terminalStatusResolve();
      return 'completed';
    },
    async completeRun() {
      throw new Error('completeRun should not be called when skill already marked run terminal');
    },
    async failRun() {
      throw new Error('failRun should not be called on success');
    }
  };

  const scheduler = new SchedulerService({ pool, agentService });
  const result = await scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'followup');

  assert.equal(result.ok, true);
  assert.equal(result.runId, 41);
  assert.equal(result.scheduledRunId, null);
  assert.equal(result.status, 'running');
  assert.equal(result.taskType, 'followup');
  assert.equal(result.jobKey, '健康顾问_B0047007');
  assert.equal(nanobotCalls.length, 1);
  assert.deepEqual(nanobotCalls[0], {
    runId: 41,
    jobKey: '健康顾问_B0047007',
    mode: 'followup'
  });
  assert.equal(recordedEvents[0].eventType, 'schedule_triggered');
  assert.equal(recordedEvents[0].payload.scheduledJobId, null);

  releaseNanobot();
  await terminalStatusDone;
});

test('SchedulerService triggerJobTask fails manual task when nanobot exits without terminal run state', async () => {
  const queryCalls = [];
  const recordedEvents = [];
  const failedRuns = [];
  const replacementRunFailures = [];
  let releaseNanobot = null;
  let failRunResolve = null;
  const failRunDone = new Promise((resolve) => {
    failRunResolve = resolve;
  });
  let runSequence = 50;

  const pool = {
    async query(sql, params = []) {
      queryCalls.push({ sql, params });

      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }

      if (sql.includes('update sourcing_runs')) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      runSequence += 1;
      return { id: runSequence, runKey: payload.runKey, status: 'pending' };
    },
    async recordRunEvent(payload) {
      recordedEvents.push(payload);
      return { ok: true };
    },
    async runNanobotForSchedule() {
      await new Promise((resolve) => {
        releaseNanobot = resolve;
      });
      return { ok: true };
    },
    async getRunStatus() {
      return 'running';
    },
    async getLatestPhaseEvent() {
      return null;
    },
    async runHasSubstantiveEvents() {
      return false;
    },
    async failReplacementRunsForRunId(payload) {
      replacementRunFailures.push(payload);
      return { ok: true, failedRunIds: [52] };
    },
    async completeRun() {
      throw new Error('completeRun should not be called without explicit terminal run state');
    },
    async failRun(payload) {
      failedRuns.push(payload);
      failRunResolve();
      return { ok: true, status: 'failed' };
    }
  };

  const scheduler = new SchedulerService({ pool, agentService });
  const result = await scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'followup');

  assert.equal(result.ok, true);
  assert.equal(result.runId, 51);
  assert.equal(recordedEvents[0].eventType, 'schedule_triggered');

  releaseNanobot();
  await failRunDone;

  assert.equal(failedRuns.length, 1);
  const classificationEvent = recordedEvents.find((event) => event.eventType === 'agent_exit_classified');
  assert.equal(classificationEvent.payload.classification, 'agent_exit_before_bootstrap');
  assert.equal(failedRuns[0].runId, 51);
  assert.equal(failedRuns[0].message, 'run_not_terminal_after_nanobot_exit');
});

test('SchedulerService records classified agent exit before failing non-terminal run', async () => {
  const recordedEvents = [];
  const failedRuns = [];
  let releaseNanobot = null;
  let failRunResolve = null;
  const failRunDone = new Promise((resolve) => {
    failRunResolve = resolve;
  });

  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }

      if (sql.includes('update sourcing_runs')) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      return { id: 61, runKey: payload.runKey, status: 'pending' };
    },
    async recordRunEvent(payload) {
      recordedEvents.push(payload);
      return { ok: true };
    },
    async runNanobotForSchedule() {
      await new Promise((resolve) => {
        releaseNanobot = resolve;
      });
      return { ok: true };
    },
    async getRunStatus() {
      return 'running';
    },
    async getLatestPhaseEvent() {
      return {
        eventType: 'phase_changed',
        payload: {
          phase: 'target_bound'
        }
      };
    },
    async runHasSubstantiveEvents() {
      return false;
    },
    async failReplacementRunsForRunId() {
      return { ok: true, failedRunIds: [] };
    },
    async completeRun() {
      throw new Error('completeRun should not be called');
    },
    async failRun(payload) {
      failedRuns.push(payload);
      failRunResolve();
      return { ok: true, status: 'failed' };
    }
  };

  const scheduler = new SchedulerService({ pool, agentService });
  await scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'followup');

  releaseNanobot();
  await failRunDone;

  const classificationEvent = recordedEvents.find((event) => event.eventType === 'agent_exit_classified');
  assert.equal(classificationEvent.payload.classification, 'agent_exit_after_target_bound');
  assert.equal(failedRuns[0].message, 'run_not_terminal_after_nanobot_exit');
});

test('SchedulerService completes parent run when nanobot exits after explicit resume-ingest handoff', async () => {
  const recordedEvents = [];
  const completedRuns = [];
  let releaseNanobot = null;
  let completeRunResolve = null;
  const completeRunDone = new Promise((resolve) => {
    completeRunResolve = resolve;
  });

  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }

      if (sql.includes('update sourcing_runs')) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      return { id: 71, runKey: payload.runKey, status: 'pending' };
    },
    async recordRunEvent(payload) {
      recordedEvents.push(payload);
      return { ok: true };
    },
    async runNanobotForSchedule() {
      await new Promise((resolve) => {
        releaseNanobot = resolve;
      });
      return { ok: true };
    },
    async getRunStatus() {
      return 'running';
    },
    async getLatestPhaseEvent() {
      return {
        eventType: 'context_snapshot_captured',
        payload: {
          phase: 'context_snapshot_captured'
        }
      };
    },
    async runHasSubstantiveEvents() {
      return false;
    },
    async runHasResumeIngestHandoff() {
      return true;
    },
    async failReplacementRunsForRunId() {
      return { ok: true, failedRunIds: [] };
    },
    async completeRun(payload) {
      completedRuns.push(payload);
      completeRunResolve();
      return { ok: true, status: 'completed' };
    },
    async failRun() {
      throw new Error('failRun should not be called after explicit handoff');
    }
  };

  const scheduler = new SchedulerService({ pool, agentService });
  await scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'download');

  releaseNanobot();
  await completeRunDone;

  const classificationEvent = recordedEvents.find((event) => event.eventType === 'agent_exit_classified');
  assert.equal(classificationEvent.payload.classification, 'agent_exit_after_context_snapshot');
  assert.equal(classificationEvent.payload.hasSubstantiveWork, false);
  assert.equal(classificationEvent.payload.hasResumeIngestHandoff, true);
  assert.deepEqual(completedRuns, [{ runId: 71 }]);
});

test('SchedulerService rejects trigger when task lock is held', async () => {
  const taskLock = new TaskLock();
  taskLock.tryAcquire({ runId: 99, jobKey: 'other_job', taskType: 'source' });
  let runSequence = 80;

  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      runSequence += 1;
      return { id: runSequence, runKey: payload.runKey, status: 'pending' };
    }
  };

  const scheduler = new SchedulerService({ pool, agentService, taskLock });

  await assert.rejects(
    () => scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'followup'),
    (err) => {
      assert.equal(err.message, 'task_already_running');
      assert.equal(err.holder.runId, 99);
      assert.equal(err.holder.jobKey, 'other_job');
      return true;
    }
  );

  assert.equal(taskLock.getHolder().runId, 99);
});

test('SchedulerService blocks manual source trigger when same-day source block is active', async () => {
  let createRunCalled = false;

  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return {
          rows: [{
            id: 10,
            job_key: '健康顾问_B0047007',
            task_type: 'source',
            payload: {
              sourceScheduleBlock: {
                reason: 'boss_chat_quota_exhausted',
                blockedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString()
              }
            },
            hr_account_id: 6
          }]
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun() {
      createRunCalled = true;
      throw new Error('should not create run');
    }
  };

  const scheduler = new SchedulerService({ pool, agentService });

  await assert.rejects(
    () => scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'source'),
    (error) => {
      assert.equal(error.message, 'source_schedule_blocked');
      assert.equal(error.reason, 'boss_chat_quota_exhausted');
      assert.match(error.blockedUntil, /T/);
      return true;
    }
  );

  assert.equal(createRunCalled, false);
});



test('SchedulerService releases task lock after execution completes', async () => {
  const taskLock = new TaskLock();
  let releaseNanobot = null;
  let completeResolve = null;
  const completeDone = new Promise((resolve) => {
    completeResolve = resolve;
  });

  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }
      if (sql.includes('update sourcing_runs')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      return { id: 90, runKey: payload.runKey, status: 'pending' };
    },
    async recordRunEvent() {
      return { ok: true };
    },
    async runNanobotForSchedule() {
      await new Promise((resolve) => {
        releaseNanobot = resolve;
      });
      return { ok: true };
    },
    async getRunStatus() {
      return 'completed';
    },
    async completeRun() {
      throw new Error('should not be called');
    },
    async failRun() {
      throw new Error('should not be called');
    }
  };

  const scheduler = new SchedulerService({ pool, agentService, taskLock });
  const result = await scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'followup');

  assert.equal(result.ok, true);
  assert.equal(taskLock.isBusy(), true);
  assert.equal(taskLock.getHolder().runId, 90);

  // Override getRunStatus to resolve completeDone after lock release check
  agentService.getRunStatus = async () => {
    setTimeout(() => completeResolve(), 0);
    return 'completed';
  };

  releaseNanobot();
  await completeDone;
  // Give the finally block a tick to execute
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(taskLock.isBusy(), false);
});




test('SchedulerService releases task lock after execution fails', async () => {
  const taskLock = new TaskLock();
  let failResolve = null;
  const failDone = new Promise((resolve) => {
    failResolve = resolve;
  });

  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: '健康顾问_B0047007' }] };
      }

      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }
      if (sql.includes('update sourcing_runs')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }
  };

  const agentService = {
    async createRun(payload) {
      return { id: 91, runKey: payload.runKey, status: 'pending' };
    },
    async recordRunEvent() {
      return { ok: true };
    },
    async runNanobotForSchedule() {
      throw new Error('nanobot_crashed');
    },
    async failReplacementRunsForRunId() {
      return { ok: true, failedRunIds: [] };
    },
    async failRun() {
      failResolve();
      return { ok: true, status: 'failed' };
    }
  };

  const scheduler = new SchedulerService({ pool, agentService, taskLock });
  await scheduler.triggerJobTask('8bcb49a1c0d2e3f4', 'followup');

  await failDone;
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(taskLock.isBusy(), false);
});








test('SchedulerService manual triggers 闸门:Plan active 时 triggerJobTask 抛 plan_active_legacy_disabled', async () => {
  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: 'job_a', hr_account_id: 42 }] };
      }
      throw new Error('unexpected query: ' + sql);
    }
  };
  const planService = { async hasActivePlan(hrId) { return Number(hrId) === 42; } };
  const scheduler = new SchedulerService({ pool, agentService: {}, planService });

  await assert.rejects(
    () => scheduler.triggerJobTask('boss_enc_job_1', 'source'),
    (err) => err.code === 'plan_active_legacy_disabled'
  );
});

test('SchedulerService manual triggers 闸门:HR 没启用 Plan 时正常派单(不抛)', async () => {
  // 不调任何下游(只看是否 reach 到 #startJobTask 之前的 plan gate)
  let nanobotCalled = 0;
  const pool = {
    async query(sql) {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: 'job_a', hr_account_id: 99 }] };
      }
      if (sql.includes('from scheduled_jobs') && sql.includes('job_key = $1')) {
        return { rows: [] };
      }
      if (sql.includes('update sourcing_runs')) return { rows: [], rowCount: 1 };
      throw new Error('unexpected query: ' + sql);
    }
  };
  // hr=99 不在 plan,不应该被挡
  const planService = { async hasActivePlan(hrId) { return Number(hrId) === 42; } };
  let nextRun = 100;
  const scheduler = new SchedulerService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: ++nextRun, status: 'pending' }; },
      async recordRunEvent() {},
      async runNanobotForSchedule() { nanobotCalled += 1; return { ok: true }; },
      async getRunStatus() { return 'completed'; }
    }
  });
  // 不应抛 plan_active_legacy_disabled (jobKey 找得到、plan 没启用)
  await scheduler.triggerJobTask('boss_enc_job_2', 'followup');
  assert.equal(nanobotCalled, 1, 'plan 未启用时,manual trigger 应正常进 #startJobTask');
});


test('computeNextTickDelayMs 把固定 60s tick 散到 base±jitter 区间', () => {
  // 反 BOSS 风控的核心：让 setInterval 风格的整分钟节奏失去固定秒数对齐。
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 20_000, rng: () => 0 }), 40_000);
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 20_000, rng: () => 0.5 }), 60_000);
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 20_000, rng: () => 1 }), 80_000);

  // jitter=0 → 退化为旧的固定 baseMs，单元测试兼容路径
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 0, rng: () => 0 }), 60_000);
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, rng: () => 0 }), 60_000);

  // jitter 抖到下限被钳到 1_000，避免极端值搞出 0/负数 delay
  assert.equal(computeNextTickDelayMs({ baseMs: 5_000, jitterMs: 10_000, rng: () => 0 }), 1_000);

  // 非法入参：返回 0（不调度）
  assert.equal(computeNextTickDelayMs({ baseMs: 0, jitterMs: 1_000, rng: () => 0.5 }), 0);
  assert.equal(computeNextTickDelayMs({ baseMs: NaN, jitterMs: 1_000, rng: () => 0.5 }), 0);
});
