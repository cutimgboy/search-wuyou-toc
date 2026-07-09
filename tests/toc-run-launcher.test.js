const test = require('node:test');
const assert = require('node:assert/strict');

const { TocRunLauncher } = require('../src/services/toc-automation/run-launcher');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createHarness({ loopService, runNoProgressTimeoutMs, accountSafetyService = null }) {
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

  const agentService = {
    async createRun(payload) {
      calls.createRun.push(payload);
      return { id: 77, runKey: payload.runKey };
    },
    async markRunStarted(payload) { calls.markRunStarted.push(payload); },
    async recordRunEvent(payload) { calls.recordRunEvent.push(payload); },
    async completeRun(payload) { calls.completeRun.push(payload); },
    async failRun(payload) { calls.failRun.push(payload); },
    async getRunStatus() { return calls.failRun.length || calls.completeRun.length ? 'failed' : 'running'; }
  };

  const repository = {
    async markBrowserBusy(runId) { calls.markBrowserBusy.push(runId); },
    async releaseBrowser(runId) { calls.releaseBrowser.push(runId); }
  };

  const safety = accountSafetyService || {
    async openHardGate(payload) { calls.openHardGate.push(payload); return payload; }
  };

  const launcher = new TocRunLauncher({
    agentService,
    repository,
    nowProvider: () => new Date('2026-07-06T09:00:00+08:00'),
    runTimeoutMs: 0,
    runNoProgressTimeoutMs,
    accountSafetyService: safety
  });

  return { launcher, calls, loopService };
}

test('TocRunLauncher stops a run when it makes no progress for the configured interval', async () => {
  let aborted = false;
  const loopService = {
    run({ signal }) {
      signal.addEventListener('abort', () => { aborted = true; });
      return new Promise(() => {});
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
