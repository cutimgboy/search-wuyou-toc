const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { BossCdpClient } = require('../src/services/boss-cdp-client');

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

test('BossCdpClient.setBrowserWindowState 拒绝非法 state', async () => {
  const client = new BossCdpClient({ endpoint: 'http://127.0.0.1:9224' });
  await assert.rejects(() => client.setBrowserWindowState({ state: 'wat' }), /invalid_window_state/);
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

test('POST /api/toc/browser/window show/hide 操作当前账号实例(端点正确,state 映射对)', async () => {
  const calls = [];
  const { app, pool } = await appWithCdp(({ endpoint }) => ({
    setBrowserWindowState: async ({ state }) => { calls.push({ endpoint, state }); return { ok: true, windowId: 1, windowState: state }; }
  }));
  try {
    const res = await request(app).post('/api/toc/browser/window').send({ action: 'show' }).expect(200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.action, 'show');
    assert.equal(calls[0].state, 'maximized');
    assert.equal(calls[0].endpoint, 'http://127.0.0.1:9223', '应连默认账号的实例端点');

    await request(app).post('/api/toc/browser/window').send({ action: 'hide' }).expect(200);
    assert.equal(calls[1].state, 'minimized');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 非法 action → 400', async () => {
  const { app, pool } = await appWithCdp(() => ({ setBrowserWindowState: async () => ({}) }));
  try {
    const res = await request(app).post('/api/toc/browser/window').send({ action: 'wat' }).expect(400);
    assert.equal(res.body.error, 'invalid_action');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 账号无浏览器实例 → 404', async () => {
  let cdpCalled = false;
  const { app, pool } = await appWithCdp(() => ({ setBrowserWindowState: async () => { cdpCalled = true; return {}; } }));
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
    setBrowserWindowState: async ({ state }) => { calls.push({ endpoint, state }); return { ok: true, windowState: state }; }
  }));
  try {
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号二', 'active')");
    await pool.query("insert into browser_instances (boss_account_id, cdp_endpoint, debug_port) values (2, 'http://127.0.0.1:9224', 9224)");
    // 当前(默认头)是账号1,但显式 accountId=2 → 操作账号2的 9224 实例,不动账号1
    await request(app).post('/api/toc/browser/window').send({ action: 'show', accountId: 2 }).expect(200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].endpoint, 'http://127.0.0.1:9224');
    assert.equal(calls[0].state, 'maximized');
  } finally {
    await pool.end();
  }
});

test('POST /api/toc/browser/window 浏览器不可控(CDP 抛错)→ 409 可读错误,不 500', async () => {
  const { app, pool } = await appWithCdp(() => ({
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
