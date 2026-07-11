const test = require('node:test');
const assert = require('node:assert/strict');

const { RunOrchestrator } = require('../src/services/run-orchestrator');

test('RunOrchestrator holds native browser window isolation across deterministic job sync', async () => {
  const events = [];
  const runner = { name: 'account-runner' };
  const agentService = {
    bossCliRunner: { name: 'fallback-runner' },
    jobService: {},
    browserInstanceManager: {
      async markInstanceBusy(instanceId, runId) { events.push(`busy:${instanceId}:${runId}`); },
      async releaseInstance(instanceId) { events.push(`release-instance:${instanceId}`); }
    },
    async _resolveRunnerForRun() { return { runner, instanceId: 9 }; },
    async _withBrowserWindowIsolation({ runner: activeRunner, runId, action }) {
      assert.equal(activeRunner, runner);
      events.push(`freeze:${runId}`);
      try { return await action(); } finally { events.push(`unfreeze:${runId}`); }
    },
    async _runDeterministicJobSync({ runId, bossCliRunner }) {
      assert.equal(bossCliRunner, runner);
      events.push(`sync:${runId}`);
      return { ok: true };
    }
  };

  const result = await new RunOrchestrator({ agentService }).runJobSync({ runId: 42 });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events, [
    'busy:9:42',
    'freeze:42',
    'sync:42',
    'unfreeze:42',
    'release-instance:9'
  ]);
});
