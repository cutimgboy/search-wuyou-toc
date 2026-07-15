const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { BossCdpClient } = require('../src/services/boss-cdp-client');
const {
  parseEndpointPort,
  setBrowserWindowOpacityByEndpoint,
  setBrowserWindowFrozenByEndpoint
} = require('../src/services/windows-window-opacity');

function decodePowerShellCommand(args) {
  const index = args.indexOf('-EncodedCommand');
  assert.ok(index >= 0, 'PowerShell must receive one whole encoded script');
  assert.ok(args[index + 1]);
  return Buffer.from(args[index + 1], 'base64').toString('utf16le');
}

// ── BossCdpClient.setBrowserWindowState 单元(mock CDP ws)──
test('BossCdpClient.setBrowserWindowState 经浏览器级 ws 发 Browser.setWindowBounds', async () => {
  const sent = [];
  const requestImpl = async (url) => {
    if (url.endsWith('/json/version')) {
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/browser/x' }) };
    }
    if (url.endsWith('/json')) {
      return {
        ok: true,
        json: async () => ([{ type: 'page', url: 'https://www.zhipin.com/web/boss/recommend', id: 'P1', webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/P1' }])
      };
    }
    return { ok: false };
  };
  const conn = {
    _q: [],
    async send(raw) {
      const msg = JSON.parse(raw);
      sent.push({ method: msg.method, params: msg.params });
      const result = msg.method === 'Browser.getWindowForTarget'
        ? { windowId: 7, bounds: { windowState: 'normal' } }
        : {};
      this._q.push(JSON.stringify({ id: msg.id, result }));
    },
    async waitForMessage() { return this._q.shift(); },
    async close() {}
  };
  const client = new BossCdpClient({ endpoint: 'http://127.0.0.1:9224', requestImpl, connectImpl: async () => conn });

  const res = await client.setBrowserWindowState({ state: 'maximized' });
  assert.equal(res.ok, true);
  assert.equal(res.windowId, 7);
  assert.equal(res.windowState, 'maximized');
  const setBounds = sent.filter((s) => s.method === 'Browser.setWindowBounds');
  assert.equal(setBounds.length, 2, '最大化前应先恢复 normal');
  assert.equal(setBounds[0].params.windowId, 7);
  assert.deepEqual(setBounds.map((s) => s.params.bounds.windowState), ['normal', 'maximized']);
  assert.ok(sent.some((s) => s.method === 'Target.activateTarget'), '最大化显示后应激活目标页');
});

test('BossCdpClient.setBrowserWindowState 从最小化显示时先 normal 再 maximized', async () => {
  const sent = [];
  const requestImpl = async (url) => {
    if (url.endsWith('/json/version')) {
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/browser/x' }) };
    }
    if (url.endsWith('/json')) {
      return {
        ok: true,
        json: async () => ([{ type: 'page', url: 'https://www.zhipin.com/web/boss/recommend', id: 'P1', webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/P1' }])
      };
    }
    return { ok: false };
  };
  const conn = {
    _q: [],
    async send(raw) {
      const msg = JSON.parse(raw);
      sent.push({ method: msg.method, params: msg.params });
      const result = msg.method === 'Browser.getWindowForTarget'
        ? { windowId: 7, bounds: { windowState: 'minimized' } }
        : {};
      this._q.push(JSON.stringify({ id: msg.id, result }));
    },
    async waitForMessage() { return this._q.shift(); },
    async close() {}
  };
  const client = new BossCdpClient({ endpoint: 'http://127.0.0.1:9224', requestImpl, connectImpl: async () => conn });

  await client.setBrowserWindowState({ state: 'maximized' });

  const setBounds = sent.filter((s) => s.method === 'Browser.setWindowBounds');
  assert.deepEqual(setBounds.map((s) => s.params.bounds.windowState), ['normal', 'maximized']);
});

test('BossCdpClient.getBrowserDisplayState reports native bounds and page geometry', async () => {
  const requestImpl = async (url) => {
    if (url.endsWith('/json/version')) {
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/browser/x' }) };
    }
    if (url.endsWith('/json')) {
      return {
        ok: true,
        json: async () => ([
          { type: 'page', url: 'https://www.zhipin.com/web/boss/recommend', id: 'P1', webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/P1' },
          { type: 'page', url: 'https://www.zhipin.com/web/chat/index', id: 'P2', webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/P2' }
        ])
      };
    }
    return { ok: false };
  };
  const makeConnection = (kind) => ({
    _q: [],
    async send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (kind === 'page' && msg.method === 'Runtime.evaluate') {
        result = { result: { value: JSON.stringify({
          screenWidth: 1920,
          screenHeight: 1080,
          availWidth: 1920,
          availHeight: 1040,
          outerWidth: 1920,
          outerHeight: 1040,
          innerWidth: 1904,
          innerHeight: 941,
          devicePixelRatio: 1,
          visualViewportScale: 1,
          visibilityState: 'visible'
        }) } };
      }
      if (kind === 'browser' && msg.method === 'Browser.getWindowForTarget') {
        result = { windowId: 7 };
      }
      if (kind === 'browser' && msg.method === 'Browser.getWindowBounds') {
        result = { bounds: { left: 0, top: 0, width: 1920, height: 1040, windowState: 'maximized' } };
      }
      this._q.push(JSON.stringify({ id: msg.id, result }));
    },
    async waitForMessage() { return this._q.shift(); },
    async close() {}
  });
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9224',
    requestImpl,
    connectImpl: async (url) => makeConnection(url.includes('/browser/') ? 'browser' : 'page')
  });

  const display = await client.getBrowserDisplayState();
  assert.equal(display.windowState, 'maximized');
  assert.deepEqual(display.bounds, { left: 0, top: 0, width: 1920, height: 1040, windowState: 'maximized' });
  assert.equal(display.innerWidth, 1904);
  assert.equal(display.devicePixelRatio, 1);
  assert.equal(display.visualViewportScale, 1);
  assert.equal(display.bossPageCount, 2);
  assert.equal(display.targetId, 'P1');
});

test('BossCdpClient.getBrowserDisplayState bounds a stalled websocket connection', async () => {
  const requestImpl = async (url) => {
    if (url.endsWith('/json')) {
      return {
        ok: true,
        json: async () => ([{
          type: 'page',
          url: 'https://www.zhipin.com/web/boss/recommend',
          id: 'P1',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/P1'
        }])
      };
    }
    return { ok: false };
  };
  let resolveConnection;
  let closeCalls = 0;
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9224',
    requestImpl,
    connectImpl: async () => new Promise((resolve) => { resolveConnection = resolve; })
  });

  const startedAt = Date.now();
  await assert.rejects(
    client.getBrowserDisplayState({ timeoutMs: 10 }),
    /browser_display_probe_timeout/
  );
  assert.ok(Date.now() - startedAt < 200);
  resolveConnection({ close: async () => { closeCalls += 1; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeCalls, 1, 'late websocket connections must be closed after the deadline');
});

test('BossCdpClient.setBrowserWindowState 拒绝非法 state', async () => {
  const client = new BossCdpClient({ endpoint: 'http://127.0.0.1:9224' });
  await assert.rejects(() => client.setBrowserWindowState({ state: 'wat' }), /invalid_window_state/);
});

test('setBrowserWindowOpacityByEndpoint on Windows 通过 CDP 端口找到 Chrome PID 并设置透明度', async () => {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    if (file === 'netstat') {
      return callback(null, '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321\r\n', '');
    }
    if (file === 'powershell.exe') {
      const script = decodePowerShellCommand(args);
      assert.match(script, /\$targetPid = 4321/);
      assert.match(script, /\$alpha = 0/);
      assert.match(script, /\$WS_EX_TOOLWINDOW = 0x00000080/);
      assert.match(script, /\$WS_EX_APPWINDOW = 0x00040000/);
      assert.match(script, /SetWindowPos/);
      return callback(null, '{"ok":true,"pid":4321,"alpha":0,"handles":1,"changed":1}', '');
    }
    callback(new Error(`unexpected command ${file}`));
  };

  assert.equal(parseEndpointPort('http://127.0.0.1:9223'), 9223);

  const result = await setBrowserWindowOpacityByEndpoint({
    endpoint: 'http://127.0.0.1:9223',
    alpha: 0,
    platform: 'win32',
    execFileImpl
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'opacity');
  assert.deepEqual(result.pids, [4321]);
  assert.equal(result.handles, 1);
  assert.deepEqual(calls.map((call) => call.file), ['netstat', 'powershell.exe']);
});

test('setBrowserWindowFrozenByEndpoint uses Win32 EnableWindow and shows windows without activation before freezing', async () => {
  const scripts = [];
  const execFileImpl = (file, args, options, callback) => {
    if (file === 'netstat') {
      return callback(null, '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321\r\n', '');
    }
    const script = decodePowerShellCommand(args);
    scripts.push(script);
    assert.match(script, /EnableWindow\(IntPtr hWnd, bool bEnable\)/);
    assert.match(script, /IsWindowEnabled\(IntPtr hWnd\)/);
    assert.match(script, /\$maxAttempts = 3/);
    assert.match(script, /IsIconic\(\$hWnd\)/);
    assert.match(script, /ShowWindow\(\$hWnd, \$SW_SHOWNOACTIVATE\)/);
    assert.match(script, /SWP_NOACTIVATE/);
    assert.doesNotMatch(script, /SW_MAXIMIZE/);
    assert.match(script, /EnableWindow\(\$hWnd, \$false\)/);
    return callback(null, '{"ok":true,"pid":4321,"frozen":true,"handles":1,"changed":1,"attempts":2}', '');
  };

  const result = await setBrowserWindowFrozenByEndpoint({
    endpoint: 'http://127.0.0.1:9223',
    frozen: true,
    platform: 'win32',
    execFileImpl
  });
  assert.equal(result.ok, true);
  assert.equal(result.frozen, true);
  assert.deepEqual(result.pids, [4321]);
  assert.equal(result.results[0].attempts, 2);
  assert.equal(scripts.length, 1);
});

test('setBrowserWindowFrozenByEndpoint classifies PowerShell timeout without leaking command payload', async () => {
  const hugePayload = 'A'.repeat(20_000);
  let powershellArgs = null;
  const execFileImpl = (file, args, options, callback) => {
    if (file === 'netstat') {
      return callback(null, '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321\r\n', '');
    }
    powershellArgs = args;
    const error = new Error(`Command failed: powershell.exe -EncodedCommand ${hugePayload}`);
    error.killed = true;
    error.signal = 'SIGTERM';
    callback(error, '', '');
  };

  await assert.rejects(
    setBrowserWindowFrozenByEndpoint({
      endpoint: 'http://127.0.0.1:9223',
      frozen: true,
      platform: 'win32',
      execFileImpl
    }),
    (error) => {
      assert.equal(error.code, 'browser_window_powershell_timeout');
      assert.equal(error.message, 'browser_window_powershell_timeout');
      assert.doesNotMatch(error.message, /EncodedCommand|A{20}/);
      return true;
    }
  );
  assert.equal(powershellArgs.includes('-EncodedCommand'), true);
  assert.equal(powershellArgs.includes('-Command'), false);
});

test('setBrowserWindowFrozenByEndpoint shares one timeout budget across netstat and every Chrome PID', async () => {
  let now = 1_000;
  const commandTimeouts = [];
  const execFileImpl = (file, args, options, callback) => {
    commandTimeouts.push(options.timeout);
    if (file === 'netstat') {
      now += 20;
      return callback(null, [
        '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321',
        '  TCP    [::1]:9223         [::]:0         LISTENING    4322'
      ].join('\r\n'), '');
    }
    now += 20;
    const script = decodePowerShellCommand(args);
    const pid = /\$targetPid = (\d+)/.exec(script)?.[1];
    return callback(null, `{"ok":true,"pid":${pid},"frozen":true,"handles":1,"changed":1}`, '');
  };

  const result = await setBrowserWindowFrozenByEndpoint({
    endpoint: 'http://127.0.0.1:9223',
    frozen: true,
    platform: 'win32',
    execFileImpl,
    timeoutMs: 100,
    nowProvider: () => now
  });

  assert.equal(result.ok, true);
  assert.deepEqual(commandTimeouts, [100, 80, 60]);
});

test('setBrowserWindowFrozenByEndpoint returns stable PowerShell failure classes', async () => {
  const cases = [
    {
      expected: 'browser_window_powershell_unavailable',
      respond(callback) { const error = new Error('spawn failed'); error.code = 'ENOENT'; callback(error, '', ''); }
    },
    {
      expected: 'browser_window_powershell_failed',
      respond(callback) { const error = new Error('raw command and payload'); error.code = 1; callback(error, '', 'access denied'); }
    },
    {
      expected: 'browser_window_powershell_bad_output',
      respond(callback) { callback(null, 'not-json', ''); }
    }
  ];

  for (const scenario of cases) {
    const execFileImpl = (file, args, options, callback) => {
      if (file === 'netstat') {
        return callback(null, '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321\r\n', '');
      }
      scenario.respond(callback);
    };
    await assert.rejects(
      setBrowserWindowFrozenByEndpoint({
        endpoint: 'http://127.0.0.1:9223',
        frozen: true,
        platform: 'win32',
        execFileImpl
      }),
      (error) => {
        assert.equal(error.code, scenario.expected);
        assert.equal(error.message, scenario.expected);
        return true;
      }
    );
  }
});

test('setBrowserWindowFrozenByEndpoint rejects partial success across Chrome listener PIDs', async () => {
  let powershellCall = 0;
  const execFileImpl = (file, args, options, callback) => {
    if (file === 'netstat') {
      return callback(null, [
        '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321',
        '  TCP    [::1]:9223         [::]:0         LISTENING    4322'
      ].join('\r\n'), '');
    }
    powershellCall += 1;
    if (powershellCall === 1) {
      return callback(null, '{"ok":true,"pid":4321,"frozen":true,"handles":1,"changed":1}', '');
    }
    const error = new Error('Command failed with a very long encoded payload');
    error.code = 1;
    return callback(error, '', 'access denied');
  };

  await assert.rejects(
    setBrowserWindowFrozenByEndpoint({
      endpoint: 'http://127.0.0.1:9223',
      frozen: true,
      platform: 'win32',
      execFileImpl
    }),
    (error) => {
      assert.equal(error.code, 'browser_window_isolation_partial_pid_change');
      assert.equal(error.message, 'browser_window_isolation_partial_pid_change');
      return true;
    }
  );
});

test('setBrowserWindowFrozenByEndpoint rejects partial success across top-level windows', async () => {
  const execFileImpl = (file, args, options, callback) => {
    if (file === 'netstat') {
      return callback(null, '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321\r\n', '');
    }
    return callback(null, '{"ok":true,"pid":4321,"frozen":true,"handles":2,"changed":1,"attempts":3}', '');
  };

  await assert.rejects(
    setBrowserWindowFrozenByEndpoint({
      endpoint: 'http://127.0.0.1:9223',
      frozen: true,
      platform: 'win32',
      execFileImpl
    }),
    /partial_window_state_change/
  );
});

test('setBrowserWindowFrozenByEndpoint unfreezes the main and child windows', async () => {
  const execFileImpl = (file, args, options, callback) => {
    if (file === 'netstat') {
      return callback(null, '  TCP    127.0.0.1:9223    0.0.0.0:0    LISTENING    4321\r\n', '');
    }
    const script = decodePowerShellCommand(args);
    assert.match(script, /EnumChildWindows/);
    assert.match(script, /EnableWindow\(\$hWnd, \$true\)/);
    return callback(null, '{"ok":true,"pid":4321,"frozen":false,"handles":1,"changed":1}', '');
  };

  const result = await setBrowserWindowFrozenByEndpoint({
    endpoint: 'http://127.0.0.1:9223',
    frozen: false,
    platform: 'win32',
    execFileImpl
  });
  assert.equal(result.ok, true);
  assert.equal(result.frozen, false);
});

test('setBrowserWindowOpacityByEndpoint 非 Windows 不尝试最小化或调用 powershell', async () => {
  let called = false;
  const result = await setBrowserWindowOpacityByEndpoint({
    endpoint: 'http://127.0.0.1:9223',
    alpha: 0,
    platform: 'darwin',
    execFileImpl: () => { called = true; }
  });
  assert.equal(result.skipped, 'non_windows_opacity_unsupported');
  assert.equal(called, false);
});

test('setBrowserWindowOpacityByEndpoint 无 CDP 监听 PID 时失败而不是退回最小化', async () => {
  const execFileImpl = (file, args, options, callback) => callback(null, '', '');
  await assert.rejects(
    () => setBrowserWindowOpacityByEndpoint({ endpoint: 'http://127.0.0.1:9223', alpha: 0, platform: 'win32', execFileImpl }),
    /browser_window_opacity_no_listening_pid/
  );
});

// ── 路由 POST /api/toc/browser/window ──
async function appWithCdp(stub) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223', selfUpgradeEnabled: false, loginSecurity: { ipRateLimitDisabled: true } },
    services: {
      createBossCdpClient: stub,
    }
  });
  return { app, pool };
}

test('POST /api/toc/browser/window show 恢复透明度并最大化置前；hide 透明隐藏且不最小化', async () => {
  const calls = [];
  const { app, pool } = await appWithCdp(({ endpoint }) => ({
    setBrowserWindowOpacity: async ({ alpha }) => { calls.push({ endpoint, type: 'opacity', alpha }); return { ok: true, mode: 'opacity', alpha }; },
    setBrowserWindowState: async ({ state }) => { calls.push({ endpoint, type: 'state', state }); return { ok: true, windowId: 1, windowState: state }; }
  }));
  try {
    const res = await request(app).post('/api/toc/browser/window').send({ action: 'show' }).expect(200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.action, 'show');
    assert.deepEqual(calls.slice(0, 2).map((call) => [call.type, call.alpha ?? call.state]), [
      ['opacity', 255],
      ['state', 'maximized']
    ]);
    assert.equal(calls[0].endpoint, 'http://127.0.0.1:9223', '应连默认账号的实例端点');

    const hidden = await request(app).post('/api/toc/browser/window').send({ action: 'hide' }).expect(200);
    assert.equal(hidden.body.hideMode, 'opacity');
    assert.equal(hidden.body.alpha, 0);
    assert.deepEqual(calls.slice(2).map((call) => [call.type, call.alpha ?? call.state]), [['opacity', 0]], 'hide 不应触发 Browser.setWindowBounds(minimized)');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 非法 action → 400', async () => {
  const { app, pool } = await appWithCdp(() => ({
    setBrowserWindowOpacity: async () => ({}),
    setBrowserWindowState: async () => ({})
  }));
  try {
    const res = await request(app).post('/api/toc/browser/window').send({ action: 'wat' }).expect(400);
    assert.equal(res.body.error, 'invalid_action');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 账号无浏览器实例 → 404', async () => {
  let cdpCalled = false;
  const { app, pool } = await appWithCdp(() => ({
    setBrowserWindowOpacity: async () => { cdpCalled = true; return {}; },
    setBrowserWindowState: async () => { cdpCalled = true; return {}; }
  }));
  try {
    // 账号2 无 browser_instances 行
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号二', 'active')");
    const res = await request(app)
      .post('/api/toc/browser/window')
      .set('X-Boss-Account-Id', '2')
      .send({ action: 'show' })
      .expect(404);
    assert.equal(res.body.error, 'browser_instance_not_found');
    assert.equal(cdpCalled, false, '无实例时不应触达 CDP');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 可指定 accountId 控非当前账号(切换栏快捷)', async () => {
  const calls = [];
  const { app, pool } = await appWithCdp(({ endpoint }) => ({
    setBrowserWindowOpacity: async ({ alpha }) => { calls.push({ endpoint, alpha }); return { ok: true, alpha }; },
    setBrowserWindowState: async ({ state }) => { calls.push({ endpoint, state }); return { ok: true, windowState: state }; }
  }));
  try {
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号二', 'active')");
    await pool.query("insert into browser_instances (boss_account_id, cdp_endpoint, debug_port) values (2, 'http://127.0.0.1:9224', 9224)");
    // 当前(默认头)是账号1,但显式 accountId=2 → 操作账号2的 9224 实例,不动账号1
    await request(app).post('/api/toc/browser/window').send({ action: 'show', accountId: 2 }).expect(200);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].endpoint, 'http://127.0.0.1:9224');
    assert.equal(calls[0].alpha, 255);
    assert.equal(calls[1].state, 'maximized');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 浏览器不可控(CDP 抛错)→ 409 可读错误,不 500', async () => {
  const { app, pool } = await appWithCdp(() => ({
    setBrowserWindowOpacity: async () => ({ ok: true }),
    setBrowserWindowState: async () => { throw new Error('boss_no_page_target'); }
  }));
  try {
    const res = await request(app).post('/api/toc/browser/window').send({ action: 'show' }).expect(409);
    assert.equal(res.body.error, 'browser_window_unavailable');
  } finally {
    await pool.end();
  }
});

test('BossCdpClient.closeBrowser 发 Browser.close(优雅关,不按端口强杀)', async () => {
  const sent = [];
  const requestImpl = async (url) => {
    if (url.endsWith('/json/version')) {
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/browser/x' }) };
    }
    return { ok: false };
  };
  const conn = {
    _q: [],
    async send(raw) { const m = JSON.parse(raw); sent.push(m.method); this._q.push(JSON.stringify({ id: m.id, result: {} })); },
    async waitForMessage() { return this._q.shift(); },
    async close() {}
  };
  const client = new BossCdpClient({ endpoint: 'http://127.0.0.1:9224', requestImpl, connectImpl: async () => conn });
  const res = await client.closeBrowser();
  assert.equal(res.ok, true);
  assert.ok(sent.includes('Browser.close'), '应发 Browser.close 优雅关闭');
});

test('DELETE /api/toc/accounts/:id 删除后优雅关掉该账号浏览器(放弃新增/移除不留孤儿 Chrome)', async () => {
  const closed = [];
  const { app, pool } = await appWithCdp(({ endpoint }) => ({
    closeBrowser: async () => { closed.push(endpoint); return { ok: true }; },
    setBrowserWindowState: async () => ({ ok: true })
  }));
  try {
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号二', 'provisioning')");
    await pool.query("insert into browser_instances (boss_account_id, cdp_endpoint, debug_port) values (2, 'http://127.0.0.1:9224', 9224)");
    const res = await request(app).delete('/api/toc/accounts/2').expect(200);
    assert.equal(res.body.removed, true);
    assert.equal(res.body.provisional, true);
    assert.deepEqual(closed, ['http://127.0.0.1:9224'], '应对账号2的实例端点调 closeBrowser');
    assert.equal((await pool.query('select id from boss_accounts where id = 2')).rows.length, 0, '账号行已删');
  } finally {
    await pool.end();
  }
});
