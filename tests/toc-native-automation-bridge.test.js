const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createNativeAutomationBridge,
  startNativeAutomationBridgeServer
} = require('../src/toc-app/native-automation-bridge');
const { NativeAutomationClient } = require('../src/services/native-automation-client');

async function postJson(server, pathname, body) {
  const response = await fetch(`${server.url}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-search-boss-native-token': server.token
    },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test('native clipboard bridge serializes copy leases until the current paste lifecycle releases', async () => {
  const writes = [];
  const bridge = createNativeAutomationBridge({
    clipboard: {
      writeImage(image) { writes.push(image); }
    },
    nativeImage: {
      createFromBuffer(buffer) {
        return { bytes: buffer.toString('utf8'), isEmpty: () => false };
      }
    },
    leaseTimeoutMs: 5_000
  });
  const server = await startNativeAutomationBridgeServer({ bridge, token: 'native-secret' });

  try {
    const first = await postJson(server, '/clipboard/image', {
      base64: Buffer.from('first-image').toString('base64'),
      mimeType: 'image/png',
      owner: 'account-1'
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.ok, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].bytes, 'first-image');

    let secondSettled = false;
    const secondPromise = postJson(server, '/clipboard/image', {
      base64: Buffer.from('second-image').toString('base64'),
      mimeType: 'image/png',
      owner: 'account-2'
    }).then((result) => {
      secondSettled = true;
      return result;
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(secondSettled, false, 'second account must wait while the first owns the clipboard');
    assert.equal(writes.length, 1);

    const released = await postJson(server, '/clipboard/release', {
      leaseToken: first.body.leaseToken
    });
    assert.equal(released.status, 200);
    assert.equal(released.body.released, true);

    const second = await secondPromise;
    assert.equal(second.status, 201);
    assert.equal(second.body.ok, true);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].bytes, 'second-image');

    await postJson(server, '/clipboard/release', { leaseToken: second.body.leaseToken });
  } finally {
    await server.close();
  }
});

test('native clipboard bridge cancels a queued write when its HTTP client times out', async () => {
  const writes = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage(image) { writes.push(image.bytes); } },
    nativeImage: { createFromBuffer: (buffer) => ({ bytes: buffer.toString(), isEmpty: () => false }) },
    leaseTimeoutMs: 80,
    logger: { warn() {} }
  });
  const server = await startNativeAutomationBridgeServer({ bridge, token: 'native-secret' });
  try {
    const holder = new NativeAutomationClient({ url: server.url, token: server.token, requestTimeoutMs: 500 });
    const waiter = new NativeAutomationClient({ url: server.url, token: server.token, requestTimeoutMs: 15 });
    await holder.acquireClipboardImage({ buffer: Buffer.from('first') });
    await assert.rejects(
      waiter.acquireClipboardImage({ buffer: Buffer.from('cancelled') }),
      /timed out|aborted|TimeoutError/i
    );
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.deepEqual(writes, ['first']);
    assert.deepEqual(bridge.getStatus().clipboard, { leased: false, owner: null, queued: 0 });
  } finally {
    await server.close();
  }
});

test('native window operations reserve the CDP port before awaiting Win32 work', async () => {
  let releaseFreeze;
  const freezeGate = new Promise((resolve) => { releaseFreeze = resolve; });
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      calls.push(frozen);
      if (frozen) await freezeGate;
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  const first = bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' });
  await assert.rejects(
    bridge.acquireWindowIsolation({ endpoint: 'http://localhost:9223', owner: 'run-2' }),
    (error) => {
      assert.equal(error.code, 'window_operation_busy');
      assert.ok(error.retryAfterMs >= 10_000);
      return true;
    }
  );
  await assert.rejects(
    bridge.recoverWindowInteraction({ endpoint: 'http://localhost:9223' }),
    (error) => {
      assert.equal(error.code, 'window_operation_busy');
      assert.ok(error.retryAfterMs >= 10_000);
      return true;
    }
  );
  releaseFreeze();
  const lease = await first;
  await bridge.releaseWindowIsolation(lease.leaseToken);
  assert.deepEqual(calls, [true, false]);
  await bridge.close();
});

test('native bridge shutdown clears CDP input before unfreezing an active window lease', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    cdpInputRecoveryImpl: async ({ endpoint }) => {
      calls.push(`cdp:${endpoint}`);
      return { ok: true };
    },
    windowIsolationImpl: async ({ frozen }) => {
      calls.push(`native:${frozen}`);
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  await bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' });
  await bridge.close();

  assert.deepEqual(calls, [
    'native:true',
    'cdp:http://127.0.0.1:9223',
    'native:false'
  ]);
});

test('native bridge shutdown unwinds a freeze that finishes after close starts', async () => {
  let releaseFreeze;
  const freezeGate = new Promise((resolve) => { releaseFreeze = resolve; });
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      calls.push(frozen);
      if (frozen) await freezeGate;
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  const acquiring = bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223' });
  const closing = bridge.close();
  releaseFreeze();
  await assert.rejects(acquiring, /bridge is closed/);
  await closing;
  assert.deepEqual(calls, [true, false]);
  assert.equal(bridge.getStatus().windows.leased, 0);
});

test('native window isolation rejects overlapping leases for the same browser', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ endpoint, frozen }) => {
      calls.push({ endpoint, frozen });
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  const first = await bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' });
  await assert.rejects(
    bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-2' }),
    (error) => {
      assert.match(error.message, /already isolated/);
      assert.equal(error.code, 'window_isolation_busy');
      assert.ok(error.retryAfterMs >= 10_000);
      return true;
    }
  );
  await bridge.releaseWindowIsolation(first.leaseToken);
  assert.deepEqual(calls.map((call) => call.frozen), [true, false]);
  await bridge.close();
});

test('native window isolation unfreezes immediately when freezing fails partway', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      calls.push(frozen);
      if (frozen) return { ok: false, error: 'partial_window_state_change' };
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  await assert.rejects(
    bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' }),
    /partial_window_state_change/
  );
  assert.deepEqual(calls, [true, false]);
  assert.equal(bridge.getStatus().windows.leased, 0);
  await bridge.close();
});

test('native window isolation unfreezes immediately when the freeze call throws', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      calls.push(frozen);
      if (frozen) throw new Error('powershell_timeout');
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  await assert.rejects(
    bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' }),
    /powershell_timeout/
  );
  assert.deepEqual(calls, [true, false]);
  assert.equal(bridge.getStatus().windows.leased, 0);
  await bridge.close();
});

test('native window isolation attaches rollbackError when freeze fails and unfreeze also fails', async () => {
  // 冻结失败 + 解冻(回滚)也失败 → 窗口滞留禁用态,这是必须开硬门禁的硬故障(P1)。
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      if (frozen) return { ok: false, error: 'partial_window_state_change' };
      return { ok: false, error: 'unfreeze_powershell_dead' };
    },
    leaseTimeoutMs: 5_000
  });

  await assert.rejects(
    bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' }),
    (error) => {
      assert.match(error.message, /partial_window_state_change/);
      assert.equal(error.rollbackError, 'unfreeze_powershell_dead');
      return true;
    }
  );
  await bridge.close();
});

test('native bridge propagates rollbackError over HTTP to the native client', async () => {
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      if (frozen) throw new Error('freeze_crashed');
      throw new Error('unfreeze_crashed');
    },
    leaseTimeoutMs: 5_000
  });
  const server = await startNativeAutomationBridgeServer({ bridge, token: 'native-secret' });

  try {
    const client = new NativeAutomationClient({ url: server.url, token: 'native-secret' });
    await assert.rejects(
      client.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' }),
      (error) => {
        assert.match(error.message, /freeze_crashed/);
        assert.ok(error.rollbackError instanceof Error);
        assert.match(error.rollbackError.message, /unfreeze_crashed/);
        return true;
      }
    );
  } finally {
    await server.close();
    await bridge.close();
  }
});

test('native window isolation omits rollbackError when unfreeze recovers cleanly', async () => {
  // 冻结失败但解冻成功 → 窗口是干净的,不该开硬门禁,只是本次 acquire 失败可正常重试。
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      if (frozen) return { ok: false, error: 'partial_window_state_change' };
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  await assert.rejects(
    bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' }),
    (error) => {
      assert.match(error.message, /partial_window_state_change/);
      assert.equal(error.rollbackError, undefined);
      return true;
    }
  );
  await bridge.close();
});

test('native window recovery unfreezes an orphaned browser but refuses an active lease', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ endpoint, frozen }) => {
      calls.push({ endpoint, frozen });
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  const recovered = await bridge.recoverWindowInteraction({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(recovered.recovered, true);
  const lease = await bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' });
  await assert.rejects(
    bridge.recoverWindowInteraction({ endpoint: 'http://127.0.0.1:9223' }),
    /actively isolated/
  );
  await assert.rejects(
    bridge.recoverWindowInteraction({ endpoint: 'http://localhost:9223' }),
    /actively isolated/,
    'endpoint aliases on the same CDP port must not bypass the active lease'
  );
  await bridge.releaseWindowIsolation(lease.leaseToken);
  assert.deepEqual(calls.map((call) => call.frozen), [false, true, false]);
  await bridge.close();
});

test('native window release rejects late heartbeats while Win32 unfreeze is in flight', async () => {
  let finishUnfreeze;
  let markUnfreezeStarted;
  const unfreezeStarted = new Promise((resolve) => { markUnfreezeStarted = resolve; });
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => {
      if (!frozen) {
        markUnfreezeStarted();
        await new Promise((resolve) => { finishUnfreeze = resolve; });
      }
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });

  const lease = await bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-1' });
  const releasing = bridge.releaseWindowIsolation(lease.leaseToken);
  await unfreezeStarted;
  assert.deepEqual(bridge.heartbeatWindowIsolation(lease.leaseToken), { ok: true, renewed: false });
  finishUnfreeze();
  assert.equal((await releasing).released, true);
  await bridge.close();
});

test('native window isolation lease freezes on acquire and unfreezes on release', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ endpoint, frozen }) => {
      calls.push({ endpoint, frozen });
      return { ok: true, frozen };
    },
    leaseTimeoutMs: 5_000
  });
  const server = await startNativeAutomationBridgeServer({ bridge, token: 'native-secret' });
  try {
    const acquired = await postJson(server, '/window/acquire', {
      endpoint: 'http://127.0.0.1:9223',
      owner: 'run-42'
    });
    assert.equal(acquired.status, 201);
    assert.equal(acquired.body.frozen, true);
    assert.deepEqual(calls, [{ endpoint: 'http://127.0.0.1:9223', frozen: true }]);

    const heartbeat = await postJson(server, '/window/heartbeat', {
      leaseToken: acquired.body.leaseToken
    });
    assert.equal(heartbeat.body.renewed, true);

    const released = await postJson(server, '/window/release', {
      leaseToken: acquired.body.leaseToken
    });
    assert.equal(released.body.released, true);
    assert.deepEqual(calls, [
      { endpoint: 'http://127.0.0.1:9223', frozen: true },
      { endpoint: 'http://127.0.0.1:9223', frozen: false }
    ]);
  } finally {
    await server.close();
  }
});

test('native window isolation lease fail-safe unfreezes after heartbeat expiry', async () => {
  const calls = [];
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    windowIsolationImpl: async ({ frozen }) => { calls.push(frozen); return { ok: true, frozen }; },
    leaseTimeoutMs: 25
  });
  const lease = await bridge.acquireWindowIsolation({ endpoint: 'http://127.0.0.1:9223', owner: 'run-42' });
  assert.equal(lease.frozen, true);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(calls, [true, false]);
  assert.equal((await bridge.releaseWindowIsolation(lease.leaseToken)).released, false);
  const recovered = await bridge.recoverWindowInteraction({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(recovered.recovered, true, '失主 lease 到期解冻后，重启后端可以安全恢复该端点');
  assert.deepEqual(calls, [true, false, false]);
  await bridge.close();
});

test('native automation bridge rejects requests without its loopback token', async () => {
  const bridge = createNativeAutomationBridge({
    clipboard: { writeImage() {} },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) }
  });
  const server = await startNativeAutomationBridgeServer({ bridge, token: 'native-secret' });
  try {
    const response = await fetch(`${server.url}/clipboard/image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ base64: 'eA==', mimeType: 'image/png' })
    });
    assert.equal(response.status, 401);
  } finally {
    await server.close();
  }
});
