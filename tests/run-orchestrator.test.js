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
    // 真实契约:隔离在 target 绑定后申请,_withBrowserWindowIsolation 把 onTargetBound
    // 交给 action,由 job-sync 在绑定成功后回调触发 acquire。
    async _withBrowserWindowIsolation({ runner: activeRunner, runId, action }) {
      assert.equal(activeRunner, runner);
      const onTargetBound = async () => { events.push(`acquire-isolation:${runId}`); };
      return await action({ onTargetBound });
    },
    async _runDeterministicJobSync({ runId, bossCliRunner, onTargetBound }) {
      assert.equal(bossCliRunner, runner);
      // 职位同步必须收到并在绑定后调用 onTargetBound,否则全程不申请隔离。
      assert.equal(typeof onTargetBound, 'function', 'onTargetBound must be threaded through');
      events.push(`sync:${runId}`);
      await onTargetBound();
      return { ok: true };
    }
  };

  const result = await new RunOrchestrator({ agentService }).runJobSync({ runId: 42 });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(events, [
    'busy:9:42',
    'sync:42',
    'acquire-isolation:42',
    'release-instance:9'
  ]);
});
