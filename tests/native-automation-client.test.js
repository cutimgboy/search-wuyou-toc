const test = require('node:test');
const assert = require('node:assert/strict');

const { NativeAutomationClient } = require('../src/services/native-automation-client');

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

test('NativeAutomationClient acquires and idempotently releases an image clipboard lease', async () => {
  const calls = [];
  const client = new NativeAutomationClient({
    url: 'http://127.0.0.1:54323',
    token: 'native-token',
    fetchImpl: async (url, options) => {
      calls.push({ url, options, body: JSON.parse(options.body) });
      if (url.endsWith('/clipboard/image')) {
        return jsonResponse(201, { ok: true, leaseToken: 'lease-1', bytes: 3, mimeType: 'image/png' });
      }
      return jsonResponse(200, { ok: true, released: true });
    }
  });

  const lease = await client.acquireClipboardImage({
    buffer: Buffer.from('img'),
    mimeType: 'image/png',
    owner: 'run-42'
  });
  assert.equal(lease.leaseToken, 'lease-1');
  assert.equal(calls[0].body.base64, Buffer.from('img').toString('base64'));
  assert.equal(calls[0].options.headers['x-search-boss-native-token'], 'native-token');

  assert.equal(await lease.release(), true);
  assert.equal(await lease.release(), false);
  assert.equal(calls.filter((call) => call.url.endsWith('/clipboard/release')).length, 1);
});

test('NativeAutomationClient keeps a window isolation lease alive and releases it idempotently', async () => {
  const calls = [];
  let heartbeatTick = null;
  let cleared = null;
  const client = new NativeAutomationClient({
    url: 'http://127.0.0.1:54323',
    token: 'native-token',
    setIntervalImpl(callback, interval) {
      heartbeatTick = callback;
      assert.equal(interval, 20_000);
      return 17;
    },
    clearIntervalImpl(id) { cleared = id; },
    fetchImpl: async (url, options) => {
      calls.push(url);
      if (url.endsWith('/window/acquire')) {
        return jsonResponse(201, { ok: true, leaseToken: 'window-1', frozen: true });
      }
      if (url.endsWith('/window/heartbeat')) {
        return jsonResponse(200, { ok: true, renewed: true });
      }
      return jsonResponse(200, { ok: true, released: true });
    }
  });

  const lease = await client.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-42' });
  assert.equal(lease.frozen, true);
  await heartbeatTick();
  assert.ok(calls.some((url) => url.endsWith('/window/heartbeat')));
  assert.equal(await lease.release(), true);
  assert.equal(await lease.release(), false);
  assert.equal(cleared, 17);
});

test('NativeAutomationClient stops heartbeats before a window release request settles', async () => {
  const calls = [];
  let heartbeatTick = null;
  let resolveRelease;
  let markReleaseStarted;
  const releaseStarted = new Promise((resolve) => { markReleaseStarted = resolve; });
  const client = new NativeAutomationClient({
    url: 'http://127.0.0.1:54323',
    token: 'native-token',
    setIntervalImpl(callback) { heartbeatTick = callback; return 18; },
    clearIntervalImpl(id) { calls.push(`clear:${id}`); },
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/window/acquire')) {
        return jsonResponse(201, { ok: true, leaseToken: 'window-release', frozen: true });
      }
      if (url.endsWith('/window/release')) {
        markReleaseStarted();
        return new Promise((resolve) => { resolveRelease = resolve; });
      }
      return jsonResponse(200, { ok: true, renewed: true });
    }
  });

  const lease = await client.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223' });
  const releasing = lease.release();
  await releaseStarted;
  const callCount = calls.length;
  assert.equal(await heartbeatTick(), false);
  assert.equal(calls.length, callCount, 'release 开始后不能再向 bridge 续租');
  assert.ok(calls.indexOf('clear:18') < calls.findIndex((call) => String(call).endsWith('/window/release')));
  resolveRelease(jsonResponse(200, { ok: true, released: true }));
  assert.equal(await releasing, true);
});

test('NativeAutomationClient keeps a failed window release retryable without renewing the abandoned lease', async () => {
  let releaseCalls = 0;
  let heartbeatCalls = 0;
  let heartbeatTick = null;
  let cleared = 0;
  const client = new NativeAutomationClient({
    url: 'http://127.0.0.1:54323',
    token: 'native-token',
    setIntervalImpl(callback) { heartbeatTick = callback; return 19; },
    clearIntervalImpl: () => { cleared += 1; },
    fetchImpl: async (url) => {
      if (url.endsWith('/window/acquire')) {
        return jsonResponse(201, { ok: true, leaseToken: 'window-retry', frozen: true });
      }
      if (url.endsWith('/window/release')) {
        releaseCalls += 1;
        if (releaseCalls === 1) return jsonResponse(503, { error: 'window_operation_busy' });
        return jsonResponse(200, { ok: true, released: true });
      }
      heartbeatCalls += 1;
      return jsonResponse(200, { ok: true, renewed: true });
    }
  });

  const lease = await client.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223' });
  await assert.rejects(() => lease.release(), /window_operation_busy/);
  assert.equal(cleared, 1);
  assert.equal(await heartbeatTick(), false);
  assert.equal(heartbeatCalls, 0);
  assert.equal(await lease.release(), true);
  assert.equal(releaseCalls, 2);
  assert.equal(cleared, 1);
});

test('NativeAutomationClient preserves bridge busy retry timing for caller backoff', async () => {
  const client = new NativeAutomationClient({
    url: 'http://127.0.0.1:54323',
    token: 'native-token',
    fetchImpl: async () => jsonResponse(409, {
      error: 'window_isolation_busy',
      message: 'Browser window is already isolated',
      retryAfterMs: 41_000
    })
  });

  await assert.rejects(
    client.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223' }),
    (error) => {
      assert.equal(error.code, 'window_isolation_busy');
      assert.equal(error.retryAfterMs, 41_000);
      return true;
    }
  );
});

test('NativeAutomationClient requests orphaned window interaction recovery', async () => {
  const calls = [];
  const client = new NativeAutomationClient({
    url: 'http://127.0.0.1:54323',
    token: 'native-token',
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return jsonResponse(200, { ok: true, recovered: true, frozen: false });
    }
  });

  const result = await client.recoverWindowInteraction({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(result.recovered, true);
  assert.equal(calls[0].url.endsWith('/window/recover'), true);
  assert.deepEqual(calls[0].body, { endpoint: 'http://127.0.0.1:9223' });
});

test('NativeAutomationClient is disabled when Electron did not provide bridge credentials', () => {
  const client = new NativeAutomationClient({ url: '', token: '' });
  assert.equal(client.configured, false);
});
