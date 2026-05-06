'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { SchedulerService } = require('../src/services/scheduler-service');

// Minimal stub: only isHrAccountTunnelReady + EventEmitter surface is exercised.
function makeTunnelStub({ ready = true, tunnel = null, reason = 'online' } = {}) {
  const stub = new EventEmitter();
  stub._state = { ready, tunnel, reason };
  stub.isHrAccountTunnelReady = async () => ({ ...stub._state });
  stub.setState = (state) => { stub._state = { ...stub._state, ...state }; };
  return stub;
}

test('_ensureTunnelReady lets runs through when no tunnel is bound', async () => {
  const scheduler = new SchedulerService({
    pool: { query: async () => ({ rows: [] }) },
    agentService: {},
    tunnelService: makeTunnelStub({ ready: true, reason: 'no_tunnel_bound' })
  });
  assert.equal(await scheduler._ensureTunnelReady(42), true);
});

test('_ensureTunnelReady blocks dispatch when the bound tunnel is offline', async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    const tunnel = makeTunnelStub({
      ready: false,
      tunnel: { id: 7, name: 'office-sh' },
      reason: 'tunnel_offline'
    });
    const scheduler = new SchedulerService({
      pool: { query: async () => ({ rows: [] }) },
      agentService: {},
      tunnelService: tunnel
    });
    assert.equal(await scheduler._ensureTunnelReady(99), false);
    // First offline skip logs a warning.
    assert.ok(warnings.some((m) => /office-sh/.test(m) && /hr_account 99/.test(m)), 'expected offline warning');

    // Second call should *not* log again (de-dup until recovery).
    warnings.length = 0;
    assert.equal(await scheduler._ensureTunnelReady(99), false);
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = originalWarn;
  }
});

test('_ensureTunnelReady clears notification memory when tunnel recovers', async () => {
  const tunnel = makeTunnelStub({
    ready: false,
    tunnel: { id: 7, name: 'office-sh' },
    reason: 'tunnel_offline'
  });
  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (msg) => logs.push(String(msg));
  console.warn = () => {};
  try {
    const scheduler = new SchedulerService({
      pool: { query: async () => ({ rows: [] }) },
      agentService: {},
      tunnelService: tunnel
    });
    await scheduler._ensureTunnelReady(50);
    tunnel.setState({ ready: true, reason: 'online' });
    logs.length = 0;
    assert.equal(await scheduler._ensureTunnelReady(50), true);
    assert.ok(logs.some((m) => /recovered/.test(m) && /hr_account 50/.test(m)), 'expected recovery log');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
});

test('tunnel online event triggers catch-up tick', async () => {
  const tunnel = makeTunnelStub();
  const originalLog = console.log;
  console.log = () => {};
  try {
    const scheduler = new SchedulerService({
      pool: { query: async () => ({ rows: [] }) },
      agentService: {},
      tunnelService: tunnel
    });

    // Replace private #tick via public wrapper: call internal directly by monkey-patching
    // the bound function the constructor stored in the `online` listener.
    // Simpler: spy on listSchedules (which tick calls) to detect a tick happened.
    let schedulesLoaded = 0;
    scheduler.listSchedules = async () => { schedulesLoaded++; return []; };

    tunnel.emit('online', { tunnelId: '1' });
    // Allow microtask-scheduled tick to run.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.ok(schedulesLoaded >= 1, `expected tick to run at least once, got ${schedulesLoaded}`);
  } finally {
    console.log = originalLog;
  }
});

test('#startJobTask aborts with tunnel_offline when HR tunnel is down', async () => {
  const tunnel = makeTunnelStub({
    ready: false,
    tunnel: { id: 3, name: 'office-bj' },
    reason: 'tunnel_offline'
  });
  const agentCalls = [];
  const agentService = {
    async createRun() { agentCalls.push('createRun'); return { id: 1 }; },
    async recordRunEvent() {},
    async failRun() {},
    async getRunStatus() { return 'running'; }
  };
  const pool = {
    query: async (sql) => {
      if (sql.includes('from jobs') && sql.includes('boss_encrypt_job_id = $1')) {
        return { rows: [{ job_key: 'test-job-key' }] };
      }
      return { rows: [{}] };
    }
  };
  const scheduler = new SchedulerService({
    pool,
    agentService,
    tunnelService: tunnel
  });

  let captured;
  try {
    await scheduler.triggerJobTask('job-1', 'source', { hrAccountId: 7 });
    assert.fail('expected triggerJobTask to reject');
  } catch (err) {
    captured = err;
  }
  assert.equal(captured.message, 'tunnel_offline');
  assert.equal(captured.hrAccountId, 7);
  assert.equal(captured.tunnelName, 'office-bj');
  // The gate runs BEFORE createRun, so no sourcing_runs row should be produced.
  assert.equal(agentCalls.length, 0, 'createRun must not be called when tunnel is offline');
});
