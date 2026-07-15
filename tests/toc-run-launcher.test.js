const test = require('node:test');
const assert = require('node:assert/strict');

const { TocRunLauncher } = require('../src/services/toc-automation/run-launcher');
const { TaskLock } = require('../src/services/task-lock');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createHarness({
  loopService,
  runTimeoutMs = 0,
  runNoProgressTimeoutMs,
  runAbortDrainGraceMs,
  taskLock = null,
  accountSafetyService = null,
  accountRunner = null
}) {
  const calls = {
    createRun: [],
    markRunStarted: [],
    recordRunEvent: [],
    completeRun: [],
    failRun: [],
    markBrowserBusy: [],
    releaseBrowser: [],
    openHardGate: []
  };

  let resolveFailRun;
  const failRunCalled = new Promise((resolve) => { resolveFailRun = resolve; });
  let resolveOpenHardGate;
  const openHardGateCalled = new Promise((resolve) => { resolveOpenHardGate = resolve; });

  const agentService = {
    async createRun(payload) {
      calls.createRun.push(payload);
      return { id: 77, runKey: payload.runKey };
    },
    async markRunStarted(payload) { calls.markRunStarted.push(payload); },
    async recordRunEvent(payload) { calls.recordRunEvent.push(payload); },
    async completeRun(payload) { calls.completeRun.push(payload); },
    async failRun(payload) {
      calls.failRun.push(payload);
      resolveFailRun(payload);
    },
    async getRunStatus() { return calls.failRun.length || calls.completeRun.length ? 'failed' : 'running'; },
    ...(accountRunner ? {
      browserInstanceManager: {
        async resolveRunnerForAccount() { return accountRunner; }
      }
    } : {})
  };

  const repository = {
    async markBrowserBusy(runId) { calls.markBrowserBusy.push(runId); },
    async releaseBrowser(runId) { calls.releaseBrowser.push(runId); }
  };

  const safety = accountSafetyService || {
    async openHardGate(payload) {
      calls.openHardGate.push(payload);
      resolveOpenHardGate(payload);
      return payload;
    }
  };

  const launcher = new TocRunLauncher({
    agentService,
    repository,
    nowProvider: () => new Date('2026-07-06T09:00:00+08:00'),
    runTimeoutMs,
    runNoProgressTimeoutMs,
    runAbortDrainGraceMs,
    taskLock,
    accountSafetyService: safety
  });

  return { launcher, calls, loopService, failRunCalled, openHardGateCalled };
}

test('TocRunLauncher stops a run when it makes no progress for the configured interval', async () => {
  let aborted = false;
  const loopService = {
    run({ signal }) {
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve({ ok: false, reason: 'aborted' });
        }, { once: true });
      });
    }
  };
  const { launcher, calls } = createHarness({ loopService, runNoProgressTimeoutMs: 20 });

  const started = await launcher.start({
    runKey: 'source:boss:1:no-progress',
    jobKey: 'job-a',
    mode: 'source',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-source-start',
    startEventType: 'toc_source_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC source run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-source',
    onError: (error) => ({ ok: false, error: error.message, reason: error.reason })
  });

  const result = await started.finished;

  assert.equal(aborted, true);
  assert.equal(result.reason, 'run_no_progress_timeout');
  assert.match(result.error, /run_no_progress_timeout:20ms/);
  assert.equal(calls.failRun.length, 1);
  assert.equal(calls.failRun[0].message, 'run_no_progress_timeout:20ms');
  assert.deepEqual(calls.failRun[0].payload, {
    reason: 'run_no_progress_timeout',
    noProgressTimeoutMs: 20
  });
  assert.deepEqual(calls.releaseBrowser, [77]);
});

test('TocRunLauncher freezes the account browser after target bind and releases it after settlement', async () => {
  let finishRun;
  const events = [];
  const loopService = {
    async run({ onTargetBound }) {
      events.push('target:bound');
      await onTargetBound();
      events.push('loop:start');
      return new Promise((resolve) => { finishRun = resolve; });
    }
  };
  const accountRunner = {
    async acquireBrowserWindowIsolation({ runId }) {
      events.push(`window:freeze:${runId}`);
      return {
        async release() { events.push(`window:unfreeze:${runId}`); return true; }
      };
    }
  };
  const { launcher } = createHarness({ loopService, accountRunner, runNoProgressTimeoutMs: 0 });
  const started = await launcher.start({
    runKey: 'source:boss:1:window-isolation',
    jobKey: 'job-a',
    mode: 'source',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-source-start',
    startEventType: 'toc_source_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC source run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-source',
    onError: (error) => ({ ok: false, error: error.message })
  });

  await wait(0);
  assert.deepEqual(events, ['target:bound', 'window:freeze:77', 'loop:start']);
  finishRun({ ok: true });
  await started.finished;
  assert.deepEqual(events, ['target:bound', 'window:freeze:77', 'loop:start', 'window:unfreeze:77']);
});

test('TocRunLauncher coalesces concurrent target-bound callbacks into one isolation lease', async () => {
  let acquireCalls = 0;
  let releaseCalls = 0;
  const loopService = {
    async run({ onTargetBound }) {
      await Promise.all([onTargetBound(), onTargetBound()]);
      return { ok: true };
    }
  };
  const accountRunner = {
    async acquireBrowserWindowIsolation() {
      acquireCalls += 1;
      await wait(5);
      return { async release() { releaseCalls += 1; return true; } };
    }
  };
  const { launcher } = createHarness({ loopService, accountRunner, runNoProgressTimeoutMs: 0 });
  const started = await launcher.start({
    runKey: 'rechat:boss:1:duplicate-bind',
    jobKey: 'job-a',
    mode: 'rechat',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-rechat-start',
    startEventType: 'toc_rechat_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC rechat run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-rechat',
    onError: (error) => ({ ok: false, error: error.message })
  });

  assert.equal((await started.finished).ok, true);
  assert.equal(acquireCalls, 1);
  assert.equal(releaseCalls, 1);
});

test('TocRunLauncher backs off an account while a native lease or window operation is busy', async () => {
  for (const busyCode of ['window_isolation_busy', 'window_operation_busy']) {
    const busyError = Object.assign(new Error('Browser window isolation is busy'), {
      code: busyCode,
      retryAfterMs: 45_000
    });
    const loopService = {
      async run({ onTargetBound }) {
        await onTargetBound();
        return { ok: true };
      }
    };
    const accountRunner = {
      async acquireBrowserWindowIsolation() { throw busyError; }
    };
    const { launcher, calls } = createHarness({ loopService, accountRunner, runNoProgressTimeoutMs: 0 });
    const options = {
      runKey: `inbox:boss:1:native-busy:${busyCode}`,
      jobKey: 'job-a',
      mode: 'inbox_drain',
      planSlotRunId: null,
      bossAccountId: 1,
      startEventPrefix: 'toc-inbox-drain-start',
      startEventType: 'toc_inbox_drain_run_started',
      startStage: 'bootstrap',
      startMessage: 'TOC inbox drain started',
      startPayload: {},
      loopService,
      runOptions: {},
      eventPrefix: 'toc-inbox-drain',
      onError: (error) => ({ ok: false, error: error.message })
    };

    const first = await launcher.start(options);
    assert.match((await first.finished).error, /isolation is busy/);
    await assert.rejects(
      launcher.start({ ...options, runKey: `inbox:boss:1:native-busy-retry:${busyCode}` }),
      (error) => {
        assert.equal(error.message, 'task_already_running');
        assert.equal(error.reason, 'window_isolation_busy');
        assert.ok(error.retryAfterMs > 0);
        return true;
      }
    );
    assert.equal(calls.createRun.length, 1, `${busyCode} backoff must not create doomed inbox runs`);
  }
});

test('TocRunLauncher hard-gates the account when browser input isolation cannot be released', async () => {
  const loopService = {
    async run({ onTargetBound }) {
      await onTargetBound();
      return { ok: true };
    }
  };
  const accountRunner = {
    async acquireBrowserWindowIsolation() {
      return { async release() { throw new Error('cdp_unignore_failed'); } };
    }
  };
  const { launcher, calls } = createHarness({ loopService, accountRunner, runNoProgressTimeoutMs: 0 });
  const started = await launcher.start({
    runKey: 'source:boss:1:window-release-failed',
    jobKey: 'job-a',
    mode: 'source',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-source-start',
    startEventType: 'toc_source_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC source run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-source',
    onError: (error) => ({ ok: false, error: error.message })
  });

  await started.finished;
  assert.equal(calls.openHardGate.length, 1);
  assert.equal(calls.openHardGate[0].signalClass, 'automation_uncertain');
  assert.equal(calls.openHardGate[0].diagnostics.reason, 'browser_window_release_failed');
});

test('TocRunLauncher hard-gates when partial browser isolation cannot be rolled back', async () => {
  const loopService = {
    async run({ onTargetBound }) {
      await onTargetBound();
      return { ok: true };
    }
  };
  const accountRunner = {
    async acquireBrowserWindowIsolation() {
      const error = new Error('native_freeze_failed');
      error.rollbackError = new Error('cdp_unignore_failed');
      throw error;
    }
  };
  const { launcher, calls } = createHarness({ loopService, accountRunner, runNoProgressTimeoutMs: 0 });
  const started = await launcher.start({
    runKey: 'source:boss:1:window-rollback-failed',
    jobKey: 'job-a',
    mode: 'source',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-source-start',
    startEventType: 'toc_source_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC source run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-source',
    onError: (error) => ({ ok: false, error: error.message })
  });

  const result = await started.finished;
  assert.deepEqual(result, { ok: false, error: 'native_freeze_failed' });
  assert.equal(calls.openHardGate.length, 1);
  assert.equal(calls.openHardGate[0].diagnostics.reason, 'browser_window_acquire_rollback_failed');
});

test('TocRunLauncher fails closed when post-bind window isolation cannot freeze', async () => {
  let loopStarted = false;
  const loopService = {
    async run({ onTargetBound }) {
      await onTargetBound();
      loopStarted = true;
      return { ok: true };
    }
  };
  const accountRunner = {
    async acquireBrowserWindowIsolation() { throw new Error('window_isolation_failed'); }
  };
  const { launcher, calls } = createHarness({ loopService, accountRunner, runNoProgressTimeoutMs: 0 });
  const started = await launcher.start({
    runKey: 'source:boss:1:window-isolation-failed',
    jobKey: 'job-a',
    mode: 'source',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-source-start',
    startEventType: 'toc_source_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC source run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-source',
    onError: (error) => ({ ok: false, error: error.message })
  });

  const result = await started.finished;
  assert.equal(result.error, 'window_isolation_failed');
  assert.equal(loopStarted, false);
  assert.equal(calls.failRun.length, 1);
  assert.deepEqual(calls.releaseBrowser, [77]);
});

test('TocRunLauncher keeps the account lock until an aborted loop actually stops', async () => {
  let finishCleanup;
  let resolveAborted;
  const aborted = new Promise((resolve) => { resolveAborted = resolve; });
  const loopService = {
    run({ signal }) {
      return new Promise((resolve) => {
        finishCleanup = resolve;
        signal.addEventListener('abort', resolveAborted, { once: true });
      });
    }
  };
  const taskLock = new TaskLock();
  const { launcher, calls, failRunCalled } = createHarness({
    loopService,
    runTimeoutMs: 20,
    runNoProgressTimeoutMs: 0,
    taskLock
  });

  const startOptions = {
    runKey: 'inbox:boss:1:timeout-cleanup',
    jobKey: 'job-a',
    mode: 'inbox_drain',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-inbox-drain-start',
    startEventType: 'toc_inbox_drain_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC inbox drain started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-inbox-drain',
    onError: (error) => ({ ok: false, error: error.message, reason: error.reason })
  };
  const started = await launcher.start(startOptions);

  try {
    await Promise.all([aborted, failRunCalled]);

    assert.deepEqual(calls.releaseBrowser, []);
    assert.equal(taskLock.isBusy({ bossAccountId: 1 }), true);
    await assert.rejects(() => launcher.start(startOptions), /task_already_running/);
  } finally {
    finishCleanup?.({ ok: false, reason: 'aborted_by_timeout' });
  }

  const result = await started.finished;
  assert.match(result.error, /run_timeout:20ms/);
  assert.deepEqual(calls.releaseBrowser, [77]);
  assert.equal(taskLock.isBusy({ bossAccountId: 1 }), false);
});

test('TocRunLauncher hard-gates a cleanup stall and inspects late BOSS auth before releasing', { timeout: 500 }, async () => {
  let finishCleanup;
  let resolveAborted;
  const aborted = new Promise((resolve) => { resolveAborted = resolve; });
  const loopService = {
    run({ signal }) {
      return new Promise((resolve) => {
        finishCleanup = resolve;
        signal.addEventListener('abort', resolveAborted, { once: true });
      });
    }
  };
  const taskLock = new TaskLock();
  const { launcher, calls, failRunCalled, openHardGateCalled } = createHarness({
    loopService,
    runTimeoutMs: 10,
    runNoProgressTimeoutMs: 0,
    runAbortDrainGraceMs: 15,
    taskLock
  });

  const started = await launcher.start({
    runKey: 'inbox:boss:1:cleanup-stall',
    jobKey: 'job-a',
    mode: 'inbox_drain',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-inbox-drain-start',
    startEventType: 'toc_inbox_drain_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC inbox drain started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-inbox-drain',
    onError: (error) => ({ ok: false, error: error.message, reason: error.reason })
  });

  await Promise.all([aborted, failRunCalled]);
  const cleanupGate = await openHardGateCalled;

  assert.equal(cleanupGate.signalClass, 'automation_uncertain');
  assert.equal(calls.recordRunEvent.at(-1).eventType, 'run_abort_drain_timeout');
  assert.deepEqual(calls.releaseBrowser, []);
  assert.equal(taskLock.isBusy({ bossAccountId: 1 }), true);

  finishCleanup({ ok: false, reason: 'boss_risk_verify_blocked' });
  const result = await started.finished;

  assert.match(result.error, /run_timeout:10ms/);
  assert.equal(calls.openHardGate.length, 2);
  assert.equal(calls.openHardGate[1].signalClass, 'verification_required');
  assert.deepEqual(calls.releaseBrowser, [77]);
  assert.equal(taskLock.isBusy({ bossAccountId: 1 }), false);
});

test('TocRunLauncher opens account hard gate when a loop returns BOSS risk verification', async () => {
  const loopService = {
    async run() {
      return {
        ok: false,
        reason: 'boss_risk_verify_blocked',
        stats: {
          reason: 'boss_risk_verify_blocked',
          authDiagnostic: { href: 'https://www.zhipin.com/web/passport/zp/verify.html?code=36' }
        }
      };
    }
  };
  const { launcher, calls } = createHarness({ loopService, runNoProgressTimeoutMs: 0 });

  const started = await launcher.start({
    runKey: 'inbox:boss:1:risk',
    jobKey: 'job-a',
    mode: 'inbox_drain',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-inbox-drain-start',
    startEventType: 'toc_inbox_drain_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC inbox drain started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-inbox-drain',
    onError: (error) => ({ ok: false, error: error.message, reason: error.reason })
  });

  const result = await started.finished;

  assert.equal(result.reason, 'boss_risk_verify_blocked');
  assert.equal(calls.openHardGate.length, 1);
  assert.equal(calls.openHardGate[0].bossAccountId, 1);
  assert.equal(calls.openHardGate[0].signalClass, 'verification_required');
  assert.equal(calls.openHardGate[0].source, 'inbox_drain');
  assert.equal(calls.openHardGate[0].runId, 77);
  assert.equal(calls.openHardGate[0].diagnostics.reason, 'boss_risk_verify_blocked');
});

test('TocRunLauncher opens recoverable hard gate for third-party tool warning without classifying it as verification', async () => {
  const loopService = {
    async run() {
      const error = new Error('boss_third_party_tool_warning');
      error.reason = 'boss_third_party_tool_warning';
      throw error;
    }
  };
  const { launcher, calls } = createHarness({ loopService, runNoProgressTimeoutMs: 0 });

  const started = await launcher.start({
    runKey: 'inbox:boss:1:third-party-tool-warning',
    jobKey: 'job-a',
    mode: 'inbox_drain',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-inbox-drain-start',
    startEventType: 'toc_inbox_drain_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC inbox drain started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-inbox-drain',
    onError: (error) => ({ ok: false, error: error.message, reason: error.reason })
  });

  const result = await started.finished;

  assert.equal(result.reason, 'boss_third_party_tool_warning');
  assert.equal(calls.openHardGate.length, 1);
  assert.equal(calls.openHardGate[0].signalClass, 'third_party_tool_warning');
  assert.match(calls.openHardGate[0].hrMessage, /第三方.*工具/);
  assert.doesNotMatch(calls.openHardGate[0].recoveryHint, /完成安全验证/);
});

test('TocRunLauncher treats loop heartbeats as progress and does not fire no-progress timeout', async () => {
  const loopService = {
    async run({ heartbeat }) {
      await wait(15);
      heartbeat();
      await wait(15);
      heartbeat();
      await wait(5);
      return { ok: true, stats: { greeted: 1 } };
    }
  };
  const { launcher, calls } = createHarness({ loopService, runNoProgressTimeoutMs: 25 });

  const started = await launcher.start({
    runKey: 'source:boss:1:heartbeat-progress',
    jobKey: 'job-a',
    mode: 'source',
    planSlotRunId: null,
    bossAccountId: 1,
    startEventPrefix: 'toc-source-start',
    startEventType: 'toc_source_run_started',
    startStage: 'bootstrap',
    startMessage: 'TOC source run started',
    startPayload: {},
    loopService,
    runOptions: {},
    eventPrefix: 'toc-source',
    onError: (error) => ({ ok: false, error: error.message, reason: error.reason })
  });

  const result = await started.finished;

  assert.equal(result.ok, true);
  assert.equal(calls.failRun.length, 0);
  assert.equal(calls.completeRun.length, 1);
  assert.deepEqual(calls.completeRun[0].payload, { greeted: 1 });
  assert.deepEqual(calls.releaseBrowser, [77]);
});
