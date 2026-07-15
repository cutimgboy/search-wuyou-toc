const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');
const { AgentService } = require('../src/services/agent-service');
const { PlanService } = require('../src/services/plan-service');
const { RuntimeStateService } = require('../src/services/runtime-state-service');
const { TaskLock } = require('../src/services/task-lock');
const { TocBrowserReadinessService } = require('../src/services/toc-browser-readiness-service');

function cdpFetchWithTargets(targets) {
  return async (url) => ({
    async json() {
      return String(url).endsWith('/json/list') ? targets : { Browser: 'Chrome/test' };
    }
  });
}

const loggedInBossTargets = [{
  id: 'boss-home',
  title: 'BOSS直聘 - 推荐牛人',
  url: 'https://www.zhipin.com/web/boss/recommend'
}];

const loginBossTargets = [{
  id: 'boss-login',
  title: '【BOSS直聘注册登录】boss直聘在线注册登录-BOSS直聘',
  url: 'https://www.zhipin.com/web/user/'
}];

async function createTocApp({ bossTargets = loggedInBossTargets } = {}) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const runners = new Map();
  const runnerForEndpoint = (endpoint) => {
    if (!runners.has(endpoint)) {
      runners.set(endpoint, {
        getCdpEndpoint() { return endpoint; },
        async bindTarget() { return { session: { targetId: 'boss-login' } }; },
        async clearBossLoginState() { return { ok: true, cookiesCleared: true, storageCleared: true }; },
        async navigateTo() { return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
      });
    }
    return runners.get(endpoint);
  };
  const browserInstanceManager = {
    async resolveRunnerForAccount(accountId) {
      const row = (await pool.query(
        'select cdp_endpoint from browser_instances where boss_account_id = $1 limit 1',
        [accountId]
      )).rows[0];
      return row ? runnerForEndpoint(row.cdp_endpoint) : null;
    }
  };
  const defaultRunner = runnerForEndpoint('http://127.0.0.1:9223');
  const agent = new AgentService({ pool, bossCliRunner: defaultRunner, browserInstanceManager });
  const jobs = new JobService({ pool, agentService: agent });
  const plan = new PlanService({ pool });
  const runtimeState = new RuntimeStateService({ pool });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      agent,
      jobs,
      plan,
      runtimeState,
      cdpFetch: cdpFetchWithTargets(bossTargets),
      // no-op cdp client:移除/放弃账号会触发 closeBrowser,测试绝不连真实浏览器端口。
      createBossCdpClient: () => ({
        closeBrowser: async () => ({ ok: true }),
        setBrowserWindowState: async () => ({ ok: true })
      }),
      bossCliRunner: defaultRunner,
    }
  });
  return { app, pool, jobs };
}


test('TOC check-chrome can ensure Chrome readiness for settings recovery', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      browserReadiness: {
        async ensureReady(payload) { calls.push(payload); return { ok: true, running: true, endpoint: payload.endpoint, status: 'idle' }; }
      },
    }
  });

  try {
    const res = await request(app).get('/api/setup/check-chrome?ensure=1').expect(200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.running, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].reason, 'settings_check_chrome');
  } finally {
    await pool.end();
  }
});

test('TOC check-chrome ensure uses the selected BOSS account browser instance', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status, auth_state) values (2, '第二个 BOSS', 'active', 'active')");
  await pool.query(
    `insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, debug_port, user_data_dir, download_dir, status)
     values (2, '第二个 BOSS Chrome', 'http://127.0.0.1:9333', 9333, '/tmp/profile-2', '/tmp/download-2', 'idle')`
  );
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      browserReadiness: {
        async ensureReady(payload) { calls.push(payload); return { ok: true, running: true, endpoint: payload.endpoint, status: 'idle' }; }
      },
    }
  });

  try {
    const res = await request(app)
      .get('/api/setup/check-chrome?ensure=1')
      .set('X-Boss-Account-Id', '2')
      .expect(200);
    assert.equal(res.body.accountId, 2);
    assert.equal(res.body.endpoint, 'http://127.0.0.1:9333');
    assert.equal(res.body.browserInstance.boss_account_id, 2);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].endpoint, 'http://127.0.0.1:9333');
    assert.equal(calls[0].instance.boss_account_id, 2);
    assert.equal(calls[0].instance.user_data_dir, '/tmp/profile-2');
  } finally {
    await pool.end();
  }
});

test('TOC check-chrome probes the selected account endpoint when readiness service is unavailable', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status, auth_state) values (2, '第二个 BOSS', 'active', 'active')");
  await pool.query(
    `insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, debug_port, user_data_dir, download_dir, status)
     values (2, '第二个 BOSS Chrome', 'http://127.0.0.1:9333', 9333, '/tmp/profile-2', '/tmp/download-2', 'idle')`
  );
  const urls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      cdpFetch: async (url) => {
        urls.push(String(url));
        return {
          async json() {
            return String(url).endsWith('/json/list') ? loggedInBossTargets : { Browser: 'Chrome/test' };
          }
        };
      },
    }
  });

  try {
    const res = await request(app)
      .get('/api/setup/check-chrome')
      .set('X-Boss-Account-Id', '2')
      .expect(200);
    assert.equal(res.body.accountId, 2);
    assert.equal(res.body.endpoint, 'http://127.0.0.1:9333');
    assert.ok(urls.length >= 2);
    assert.ok(urls.every((url) => url.startsWith('http://127.0.0.1:9333/')));
  } finally {
    await pool.end();
  }
});


test('TOC check-chrome does not treat generic zhipin pages as logged-in BOSS work pages', async () => {
  const { app, pool } = await createTocApp({
    bossTargets: [{
      id: 'boss-generic',
      title: 'BOSS直聘',
      url: 'https://www.zhipin.com/'
    }]
  });
  try {
    const res = await request(app).get('/api/setup/check-chrome').expect(200);
    assert.equal(res.body.running, true);
    assert.equal(res.body.loginStatus.loggedIn, false);
    assert.equal(res.body.loginStatus.state, 'login_required');
  } finally {
    await pool.end();
  }
});

test('TOC check-chrome reports BOSS login status with live Chrome check', async () => {
  const { app, pool } = await createTocApp({ bossTargets: loginBossTargets });
  try {
    const res = await request(app).get('/api/setup/check-chrome').expect(200);
    assert.equal(res.body.running, true);
    assert.equal(res.body.loginStatus.loggedIn, false);
    assert.equal(res.body.loginStatus.state, 'login_required');
  } finally {
    await pool.end();
  }
});

test('TOC check-chrome does not silently rename an unbound legacy account to the current Chrome identity', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status, auth_state) values (2, '王超', 'active', 'active')");
  await pool.query(
    `insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, debug_port, user_data_dir, download_dir, status)
     values (2, '王超 Chrome', 'http://127.0.0.1:9333', 9333, '/tmp/profile-2', '/tmp/download-2', 'idle')`
  );
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      browserReadiness: {
        async ensureReady(payload) {
          return {
            ok: true,
            running: true,
            endpoint: payload.instance?.cdp_endpoint || payload.endpoint,
            status: 'idle',
            loginStatus: {
              loggedIn: true,
              state: 'active',
              displayName: '曹君',
              bossUserId: '9999999',
              identity: { displayName: '曹君', userId: '9999999' }
            }
          };
        }
      }
    }
  });

  try {
    const res = await request(app)
      .get('/api/setup/check-chrome?ensure=1')
      .set('X-Boss-Account-Id', '2')
      .expect(200);

    assert.equal(res.body.loginStatus.displayName, '曹君');
    const acc = (await pool.query('select display_name, bound_identity, bound_boss_user_id, auth_state from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.display_name, '王超');
    assert.equal(acc.bound_identity, null);
    assert.equal(acc.bound_boss_user_id, null);
    assert.equal(acc.auth_state, 'active');
  } finally {
    await pool.end();
  }
});

test('TOC boss-login confirm-identity binds current BOSS userId for existing account', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status, auth_state) values (2, '王超', 'active', 'active')");
  await pool.query(
    `insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, debug_port, user_data_dir, download_dir, status)
     values (2, '王超 Chrome', 'http://127.0.0.1:9333', 9333, '/tmp/profile-2', '/tmp/download-2', 'idle')`
  );
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      browserReadiness: {
        async ensureReady(payload) {
          calls.push(payload);
          return {
            ok: true,
            running: true,
            endpoint: payload.instance?.cdp_endpoint || payload.endpoint,
            status: 'idle',
            loginStatus: {
              loggedIn: true,
              state: 'active',
              displayName: '王超',
              bossUserId: '1640025',
              identity: { displayName: '王超', userId: '1640025' }
            }
          };
        }
      }
    }
  });

  try {
    const res = await request(app)
      .post('/api/setup/boss-login/confirm-identity')
      .set('X-Boss-Account-Id', '2')
      .send({})
      .expect(200);

    assert.equal(res.body.identityBinding.bossUserId, '1640025');
    assert.equal(calls[0].instance.cdp_endpoint, 'http://127.0.0.1:9333');
    const acc = (await pool.query('select bound_identity, bound_boss_user_id, auth_state from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.bound_identity, '王超');
    assert.equal(acc.bound_boss_user_id, '1640025');
    assert.equal(acc.auth_state, 'active');
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start does not require an already logged-in BOSS account', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      browserReadiness: {
        async ensureReady(payload) { calls.push(payload); return { ok: true, running: true, endpoint: payload.endpoint }; }
      },
      bossCliRunner: {
        async bindTarget() { return { session: { targetId: 't1' } }; },
        async clearBossLoginState() { return { ok: true, cookiesCleared: true, storageCleared: true }; },
        async navigateTo() { return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
      },
    }
  });

  try {
    await request(app).post('/api/setup/boss-login/start').expect(200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].requireBossLogin, false);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start clears the current session before opening the real login page', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const taskLock = new TaskLock();
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      taskLock,
      bossCliRunner: {
        async bindTarget(payload) { calls.push(['bindTarget', payload]); return { session: { targetId: 't1' } }; },
        async clearBossLoginState(payload) { calls.push(['clearBossLoginState', payload]); return { ok: true, cookiesCleared: true, storageCleared: true }; },
        async navigateTo(payload) { calls.push(['navigateTo', payload]); return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
      },
    }
  });

  try {
    const started = await request(app)
      .post('/api/setup/boss-login/start')
      .set('Host', '127.0.0.1')
      .set('Origin', 'http://127.0.0.1')
      .set('Sec-Fetch-Site', 'same-origin')
      .expect(200);
    assert.equal(started.body.ok, true);
    assert.deepEqual(calls[0], ['bindTarget', { runId: 'toc-boss-login', mode: 'login' }]);
    assert.deepEqual(calls[1], ['clearBossLoginState', { runId: 'toc-boss-login' }]);
    assert.deepEqual(calls[2], ['navigateTo', { runId: 'toc-boss-login', url: 'https://www.zhipin.com/web/user/', force: true }]);
    assert.equal(started.body.loginNavigation.ok, true);
    assert.equal(started.body.loginNavigation.url, 'https://www.zhipin.com/web/user/');
    assert.equal(taskLock.isBusy({ bossAccountId: 1 }), false);
  } finally {
    await pool.end();
  }
});


test('TOC boss-login start ensures Chrome is ready before navigating login page', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      browserReadiness: {
        async ensureReady(payload) { calls.push(['ensureReady', payload]); return { ok: true, started: true, endpoint: payload.endpoint }; }
      },
      bossCliRunner: {
        async bindTarget(payload) { calls.push(['bindTarget', payload]); return { session: { targetId: 't1' } }; },
        async clearBossLoginState(payload) { calls.push(['clearBossLoginState', payload]); return { ok: true, cookiesCleared: true, storageCleared: true }; },
        async navigateTo(payload) { calls.push(['navigateTo', payload]); return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
      },
    }
  });

  try {
    const started = await request(app).post('/api/setup/boss-login/start').expect(200);
    assert.equal(started.body.ok, true);
    assert.deepEqual(calls.map(([name]) => name), ['ensureReady', 'bindTarget', 'clearBossLoginState', 'navigateTo']);
    assert.equal(calls[0][1].reason, 'boss_login_start');
    assert.equal(calls[0][1].endpoint, 'http://127.0.0.1:9223');
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start recovers native window interaction while owning the login task lock', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const taskLock = new TaskLock();
  let recoveryCalls = 0;
  const browserReadiness = new TocBrowserReadinessService({
    pool,
    taskLock,
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
    launcherFactory: () => ({ ensureRunning: async () => ({ alreadyRunning: true }) }),
    fetchCdp: cdpFetchWithTargets([]),
    nativeAutomationClient: {
      configured: true,
      async recoverWindowInteraction() {
        recoveryCalls += 1;
        return { ok: true, recovered: true };
      }
    }
  });
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      taskLock,
      browserReadiness,
      bossCliRunner: {
        async bindTarget() { return { session: { targetId: 't1' } }; },
        async clearBossLoginState() { return { ok: true }; },
        async navigateTo() { return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
      }
    }
  });

  try {
    const response = await request(app).post('/api/setup/boss-login/start').send({}).expect(200);
    assert.equal(response.body.ok, true);
    assert.equal(recoveryCalls, 1);
    assert.equal(taskLock.isBusy({ bossAccountId: 1 }), false);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login write endpoints reject cross-site and DNS-rebinding requests', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      cdpFetch: cdpFetchWithTargets(loggedInBossTargets),
      bossCliRunner: {
        async bindTarget() { calls.push('bindTarget'); return { session: { targetId: 't1' } }; },
        async clearBossLoginState() { calls.push('clearBossLoginState'); return { ok: true }; },
        async navigateTo() { calls.push('navigateTo'); return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
      }
    }
  });

  try {
    const expectedError = {
      error: 'boss_login_request_forbidden',
      message: '仅允许从本机寻源助手发起 BOSS 登录。'
    };
    const fetchMetadataResponse = await request(app)
      .post('/api/setup/boss-login/start')
      .set('Sec-Fetch-Site', 'cross-site')
      .expect(403);
    assert.deepEqual(fetchMetadataResponse.body, expectedError);

    const originResponse = await request(app)
      .post('/api/setup/boss-login/start')
      .set('Origin', 'https://evil.example')
      .expect(403);
    assert.deepEqual(originResponse.body, expectedError);

    const rebindingResponse = await request(app)
      .post('/api/setup/boss-login/start')
      .set('Host', 'attacker.example')
      .set('Origin', 'http://attacker.example')
      .set('Sec-Fetch-Site', 'same-origin')
      .expect(403);
    assert.deepEqual(rebindingResponse.body, expectedError);

    for (const [endpoint, body] of [
      ['/api/setup/boss-login/finish', {}],
      ['/api/setup/boss-login/confirm-identity', {}],
      ['/api/setup/boss-login/unbind', { confirmText: '重置绑定' }]
    ]) {
      const response = await request(app)
        .post(endpoint)
        .set('Origin', 'https://evil.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .send(body)
        .expect(403);
      assert.deepEqual(response.body, expectedError, endpoint);
    }
    assert.deepEqual(calls, []);

    for (const [host, origin] of [
      ['localhost', 'http://localhost'],
      ['[::1]', 'http://[::1]']
    ]) {
      const response = await request(app)
        .post('/api/setup/boss-login/start')
        .set('Host', host)
        .set('Origin', origin)
        .set('Sec-Fetch-Site', 'same-origin')
        .send({})
        .expect(200);
      assert.equal(response.body.ok, true, host);
    }
    assert.deepEqual(calls, [
      'bindTarget', 'clearBossLoginState', 'navigateTo',
      'bindTarget', 'clearBossLoginState', 'navigateTo'
    ]);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start rejects an explicit missing account instead of clearing the default account', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      bossCliRunner: {
        async bindTarget() { calls.push('bindTarget'); },
        async clearBossLoginState() { calls.push('clearBossLoginState'); },
        async navigateTo() { calls.push('navigateTo'); }
      }
    }
  });

  try {
    const bodyResponse = await request(app)
      .post('/api/setup/boss-login/start')
      .send({ accountId: 999 })
      .expect(404);
    assert.equal(bodyResponse.body.error, 'boss_account_not_found');

    const headerResponse = await request(app)
      .post('/api/setup/boss-login/start')
      .set('X-Boss-Account-Id', '999')
      .send({})
      .expect(404);
    assert.equal(headerResponse.body.error, 'boss_account_not_found');
    assert.deepEqual(calls, []);

    const account = (await pool.query(
      'select auth_state, auth_reason from boss_accounts where id = 1'
    )).rows[0];
    assert.equal(account.auth_state, 'active');
    assert.equal(account.auth_reason, null);
  } finally {
    await pool.end();
  }
});

test('TOC check-chrome preserves the missing-account 404 contract', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    }
  });

  try {
    const response = await request(app)
      .get('/api/setup/check-chrome')
      .set('X-Boss-Account-Id', '999')
      .expect(404);
    assert.deepEqual(response.body, {
      error: 'boss_account_not_found',
      message: '未找到指定的 BOSS 招聘号，请刷新后重试。'
    });
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start rejects an in-memory active task before touching browser login state', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const taskLock = new TaskLock();
  taskLock.tryAcquire({ runId: 'active-source', taskType: 'source', bossAccountId: 1 });
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      taskLock,
      bossCliRunner: {
        async bindTarget() { calls.push('bindTarget'); },
        async clearBossLoginState() { calls.push('clearBossLoginState'); },
        async navigateTo() { calls.push('navigateTo'); }
      }
    }
  });

  try {
    const response = await request(app).post('/api/setup/boss-login/start').expect(409);
    assert.equal(response.body.error, 'task_already_running');
    assert.deepEqual(calls, []);
    const browser = (await pool.query(
      'select status, current_run_id from browser_instances where boss_account_id = 1'
    )).rows[0];
    assert.equal(browser.status, 'idle');
    assert.equal(browser.current_run_id, null);
  } finally {
    taskLock.release('active-source');
    await pool.end();
  }
});

test('TOC boss-login start preserves a persistently busy browser when the memory lock is empty', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query(
    "update browser_instances set status = 'busy', current_run_id = 42 where boss_account_id = 1"
  );
  const taskLock = new TaskLock();
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      taskLock,
      bossCliRunner: {
        async bindTarget() { calls.push('bindTarget'); },
        async clearBossLoginState() { calls.push('clearBossLoginState'); },
        async navigateTo() { calls.push('navigateTo'); }
      }
    }
  });

  try {
    const response = await request(app).post('/api/setup/boss-login/start').expect(409);
    assert.equal(response.body.error, 'task_already_running');
    assert.deepEqual(calls, []);
    const browser = (await pool.query(
      'select status, current_run_id from browser_instances where boss_account_id = 1'
    )).rows[0];
    assert.equal(browser.status, 'busy');
    assert.equal(browser.current_run_id, 42);
    assert.equal(taskLock.isBusy({ bossAccountId: 1 }), false);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start reports an error when deterministic navigation fails', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const taskLock = new TaskLock();
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      taskLock,
      bossCliRunner: {
        async bindTarget() { throw new Error('boss_target_not_found'); },
        async clearBossLoginState() { throw new Error('should_not_reach'); },
        async navigateTo() { throw new Error('should_not_reach'); }
      }
    }
  });

  try {
    const response = await request(app).post('/api/setup/boss-login/start').expect(502);
    assert.equal(response.body.error, 'boss_login_page_open_failed');
    assert.equal(taskLock.isBusy({ bossAccountId: 1 }), false);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start rejects a workbench redirect instead of reporting a false success', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      bossCliRunner: {
        async bindTarget() { return { session: { targetId: 'boss-workbench' } }; },
        async clearBossLoginState() { return { ok: true, cookiesCleared: true, storageCleared: true }; },
        async navigateTo() { return { ok: true, url: 'https://www.zhipin.com/web/chat/index' }; }
      }
    }
  });

  try {
    const response = await request(app).post('/api/setup/boss-login/start').expect(502);
    assert.equal(response.body.error, 'boss_login_page_open_failed');
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start uses the selected non-default account runner and endpoint', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");
  await pool.query(
    "insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, user_data_dir, download_dir, status) values (2, '账号2 Chrome', 'http://127.0.0.1:9224', '', '', 'idle')"
  );
  const accountCalls = [];
  const globalCalls = [];
  const accountRunner = {
    getCdpEndpoint() { return 'http://127.0.0.1:9224'; },
    async bindTarget(payload) { accountCalls.push(['bindTarget', payload]); return { session: { targetId: 'boss-2' } }; },
    async clearBossLoginState(payload) { accountCalls.push(['clearBossLoginState', payload]); return { ok: true }; },
    async navigateTo(payload) { accountCalls.push(['navigateTo', payload]); return { ok: true, url: 'https://www.zhipin.com/web/user/' }; }
  };
  const globalRunner = {
    async bindTarget() { globalCalls.push('bindTarget'); },
    async clearBossLoginState() { globalCalls.push('clearBossLoginState'); },
    async navigateTo() { globalCalls.push('navigateTo'); }
  };
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      agent: { browserInstanceManager: { async resolveRunnerForAccount(id) { assert.equal(id, 2); return accountRunner; } } },
      bossCliRunner: globalRunner
    }
  });

  try {
    const response = await request(app)
      .post('/api/setup/boss-login/start')
      .set('X-Boss-Account-Id', '2')
      .send({})
      .expect(200);
    assert.equal(response.body.accountId, 2);
    assert.equal(response.body.browserInstance.cdp_endpoint, 'http://127.0.0.1:9224');
    assert.deepEqual(accountCalls.map(([name]) => name), ['bindTarget', 'clearBossLoginState', 'navigateTo']);
    assert.deepEqual(globalCalls, []);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start never falls back to the global runner for a non-default account', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");
  await pool.query(
    "insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, user_data_dir, download_dir, status) values (2, '账号2 Chrome', 'http://127.0.0.1:9224', '', '', 'idle')"
  );
  const globalCalls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      agent: { browserInstanceManager: { async resolveRunnerForAccount() { throw new Error('runner_resolution_failed'); } } },
      bossCliRunner: {
        async bindTarget() { globalCalls.push('bindTarget'); },
        async clearBossLoginState() { globalCalls.push('clearBossLoginState'); },
        async navigateTo() { globalCalls.push('navigateTo'); }
      }
    }
  });

  try {
    const response = await request(app)
      .post('/api/setup/boss-login/start')
      .set('X-Boss-Account-Id', '2')
      .send({})
      .expect(502);
    assert.equal(response.body.error, 'boss_login_page_open_failed');
    assert.deepEqual(globalCalls, []);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login start rejects a non-default runner bound to the wrong endpoint', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')");
  await pool.query(
    "insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, user_data_dir, download_dir, status) values (2, '账号2 Chrome', 'http://127.0.0.1:9224', '', '', 'idle')"
  );
  const runnerCalls = [];
  const wrongRunner = {
    getCdpEndpoint() { return 'http://127.0.0.1:9223'; },
    async bindTarget() { runnerCalls.push('bindTarget'); },
    async clearBossLoginState() { runnerCalls.push('clearBossLoginState'); },
    async navigateTo() { runnerCalls.push('navigateTo'); }
  };
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      agent: { browserInstanceManager: { async resolveRunnerForAccount() { return wrongRunner; } } },
      bossCliRunner: wrongRunner
    }
  });

  try {
    const response = await request(app)
      .post('/api/setup/boss-login/start')
      .set('X-Boss-Account-Id', '2')
      .send({})
      .expect(502);
    assert.equal(response.body.error, 'boss_login_page_open_failed');
    assert.deepEqual(runnerCalls, []);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login createAccount rolls back the provisional account and browser when opening login fails', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const closedEndpoints = [];
  const failingRunner = {
    getCdpEndpoint() { return 'http://127.0.0.1:9224'; },
    async bindTarget() { throw new Error('boss_target_bind_failed'); },
    async clearBossLoginState() { throw new Error('should_not_reach'); },
    async navigateTo() { throw new Error('should_not_reach'); }
  };
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      agent: { browserInstanceManager: { async resolveRunnerForAccount() { return failingRunner; } } },
      bossCliRunner: failingRunner,
      createBossCdpClient: ({ endpoint }) => ({
        async closeBrowser() { closedEndpoints.push(endpoint); return { ok: true }; }
      })
    }
  });

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request(app)
        .post('/api/setup/boss-login/start')
        .send({ createAccount: true })
        .expect(502);
      assert.equal(response.body.error, 'boss_login_page_open_failed');
      assert.equal(Number((await pool.query("select count(*) as n from boss_accounts where status = 'provisioning'")).rows[0].n), 0);
      assert.equal(Number((await pool.query('select count(*) as n from browser_instances')).rows[0].n), 1);
    }
    assert.deepEqual(closedEndpoints, ['http://127.0.0.1:9224', 'http://127.0.0.1:9224']);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login setup endpoints update single-account auth state', async () => {
  const { app, pool } = await createTocApp();
  try {
    const started = await request(app).post('/api/setup/boss-login/start').expect(200);
    assert.equal(started.body.ok, true);
    assert.equal(started.body.item.auth_state, 'verifying');
    assert.equal(started.body.browserInstance.cdp_endpoint, 'http://127.0.0.1:9223');

    const checking = await request(app).get('/api/setup/boss-login/status').expect(200);
    assert.equal(checking.body.item.auth_state, 'verifying');
    assert.equal(checking.body.loginStatus.loggedIn, true);
    assert.equal(checking.body.loginStatus.target.url, 'https://www.zhipin.com/web/boss/recommend');

    const finished = await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ bossLoginName: 'hr@example.com', displayName: '王超' })
      .expect(200);
    assert.equal(finished.body.item.auth_state, 'active');
    assert.equal(finished.body.item.boss_login_name, 'hr@example.com');
    assert.equal(finished.body.item.display_name, '王超');
    assert.equal(finished.body.loginStatus.loggedIn, true);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login finish rejects a still-open BOSS login page', async () => {
  const { app, pool } = await createTocApp({ bossTargets: loginBossTargets });
  try {
    await request(app).post('/api/setup/boss-login/start').expect(200);

    const checking = await request(app).get('/api/setup/boss-login/status').expect(200);
    assert.equal(checking.body.loginStatus.loggedIn, false);
    assert.equal(checking.body.loginStatus.state, 'login_required');

    const rejected = await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ bossLoginName: 'hr@example.com', displayName: '王超' })
      .expect(409);
    assert.equal(rejected.body.error, 'boss_login_not_verified');
    assert.equal(rejected.body.loginStatus.loggedIn, false);

    const after = await request(app).get('/api/setup/boss-login/status').expect(200);
    assert.equal(after.body.item.auth_state, 'verifying');
  } finally {
    await pool.end();
  }
});

test('TOC boss-login unbind requires explicit reset text and clears only empty account identity', async () => {
  const { app, pool } = await createTocApp();
  try {
    await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ bossLoginName: 'hr@example.com', displayName: '王超' })
      .expect(200);
    await pool.query("update boss_accounts set bound_identity = '王超', bound_boss_user_id = '1640025' where id = 1");

    const missingConfirm = await request(app).post('/api/setup/boss-login/unbind').send({}).expect(400);
    assert.equal(missingConfirm.body.error, 'confirmation_required');

    const unbound = await request(app)
      .post('/api/setup/boss-login/unbind')
      .send({ confirmText: '重置绑定' })
      .expect(200);
    assert.equal(unbound.body.ok, true);
    assert.equal(unbound.body.item.auth_state, 'login_required');
    assert.equal(unbound.body.item.auth_reason, 'boss_account_unbound');
    assert.equal(unbound.body.item.boss_login_name, null);
    assert.equal(unbound.body.item.bound_identity, null);
    assert.equal(unbound.body.item.bound_boss_user_id, null);
    assert.equal(unbound.body.item.pause_state, 'running');
    assert.equal(unbound.body.item.view_mode, 'normal');
    assert.equal(unbound.body.browserInstance.status, 'idle');
    assert.equal(unbound.body.counts.jobs, 0);
  } finally {
    await pool.end();
  }
});

test('TOC boss-login unbind rejects accounts with business data to prevent rebind contamination', async () => {
  const { app, pool, jobs } = await createTocApp();
  try {
    await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ bossLoginName: 'hr@example.com', displayName: '王超' })
      .expect(200);
    await pool.query("update boss_accounts set bound_identity = '王超', bound_boss_user_id = '1640025' where id = 1");
    // 直接走 JobService 落库 seed 一个岗位(外部 HTTP 回调层已下线)
    await jobs.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-unbind', jobKey: 'boss:job-unbind', jobName: '增长运营' }]
    });

    const rejected = await request(app)
      .post('/api/setup/boss-login/unbind')
      .send({ confirmText: '重置绑定' })
      .expect(409);
    assert.equal(rejected.body.error, 'account_has_business_data');
    assert.equal(rejected.body.counts.jobs, 1);

    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.bossAccount.auth_state, 'active');
    assert.equal(status.body.bossAccount.bound_boss_user_id, '1640025');
    assert.equal(status.body.counts.jobs, 1);
  } finally {
    await pool.end();
  }
});

test('TOC accounts list returns the seed BOSS account with browser/job state', async () => {
  const { app, pool } = await createTocApp();
  try {
    const res = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.accounts.length, 1);
    const account = res.body.accounts[0];
    assert.equal(account.id, 1);
    assert.equal(account.status, 'active');
    assert.equal(account.jobCount, 0);
    // 注入的 cdpFetch 对 /json/version 有响应 → browserOnline=true。
    assert.equal(account.browserOnline, true);
    assert.equal(account.cdpEndpoint, 'http://127.0.0.1:9223');
  } finally {
    await pool.end();
  }
});

test('TOC accounts list surfaces active authBlock for sidebar risk state', async () => {
  const { app, pool } = await createTocApp();
  try {
    await pool.query(
      "insert into recruitment_plans (boss_account_id, status, metadata) values (1, 'active', $1)",
      [JSON.stringify({ authBlock: { reason: 'boss_risk_verify_blocked', blockedUntil: '2999-01-01T00:00:00+08:00' } })]
    );

    const res = await request(app).get('/api/toc/accounts').expect(200);
    const account = res.body.accounts[0];
    assert.equal(account.authBlocked, true);
    assert.equal(account.authBlock.reason, 'boss_risk_verify_blocked');
    assert.equal(account.running, false);
  } finally {
    await pool.end();
  }
});

test('TOC check-chrome clears authBlock after BOSS login is healthy again', async () => {
  const { app, pool } = await createTocApp();
  try {
    await pool.query(
      "insert into recruitment_plans (boss_account_id, status, metadata) values (1, 'active', $1)",
      [JSON.stringify({ authBlock: { reason: 'boss_risk_verify_blocked', blockedUntil: '2999-01-01T00:00:00+08:00' } })]
    );

    const before = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(before.body.accounts[0].authBlocked, true);

    const checked = await request(app).get('/api/setup/check-chrome').expect(200);
    assert.equal(checked.body.loginStatus.loggedIn, true);
    assert.equal(checked.body.authBlockCleared, 1);
    assert.equal(checked.body.item.auth_state, 'active');
    assert.equal(checked.body.item.auth_reason, null);

    const after = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(after.body.accounts[0].authBlocked, false);
    assert.equal(after.body.accounts[0].authBlock, null);
  } finally {
    await pool.end();
  }
});

test('TOC accounts POST creates a new account and allocates an isolated browser instance/port', async () => {
  const { app, pool } = await createTocApp();
  try {
    const created = await request(app)
      .post('/api/toc/accounts')
      .send({ displayName: '第二个 BOSS' })
      .expect(201);
    assert.equal(created.body.ok, true);
    const newId = created.body.account.id;
    assert.ok(newId > 1);
    assert.equal(created.body.account.display_name, '第二个 BOSS');
    // 新建即临时态 provisioning(扫码成功 finish 才提升 active),不算正式招聘号。
    assert.equal(created.body.account.status, 'provisioning');
    // 端口/profile 与默认账号隔离:端口不是 9223,profile 目录按账号 id 分目录。
    assert.notEqual(created.body.browserInstance.debug_port, 9223);
    assert.equal(created.body.browserInstance.boss_account_id, newId);
    assert.match(created.body.browserInstance.user_data_dir, new RegExp(`chrome-profiles[/\\\\]${newId}$`));

    // provisioning 临时账号不进正式列表,只看到默认 #1(避免未登录账号堆积)。
    const list = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(list.body.accounts.length, 1);
    assert.equal(list.body.accounts[0].id, 1);

    // 端口不冲突:两账号 debug_port 互不相同。
    const ports = new Set();
    for (const row of (await pool.query('select debug_port from browser_instances')).rows) {
      ports.add(Number(row.debug_port));
    }
    assert.equal(ports.size, 2);
  } finally {
    await pool.end();
  }
});

test('TOC setup boss-login start with createAccount builds a brand-new account wizard target', async () => {
  const { app, pool } = await createTocApp();
  try {
    const started = await request(app)
      .post('/api/setup/boss-login/start')
      .send({ createAccount: true, displayName: '向导新账号' })
      .expect(200);
    assert.equal(started.body.ok, true);
    assert.equal(started.body.created, true);
    const newId = started.body.accountId;
    assert.ok(newId > 1);
    assert.equal(started.body.item.id, newId);
    assert.equal(started.body.item.auth_state, 'verifying');
    assert.equal(started.body.item.status, 'provisioning');
    // 新账号拿到独立端点(非默认 9223)。
    assert.notEqual(started.body.browserInstance.cdp_endpoint, 'http://127.0.0.1:9223');

    // 扫码完成前是 provisioning 临时态,不进正式列表(只看到默认 #1)。
    const beforeFinish = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(beforeFinish.body.accounts.length, 1);
    assert.equal(beforeFinish.body.accounts[0].id, 1);

    // 协议按账号落库:finish 写 consent_accepted_at 到该账号。
    const finished = await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ accountId: newId, bossLoginName: 'hr2@example.com', displayName: '李雷' })
      .expect(200);
    assert.equal(finished.body.accountId, newId);
    assert.equal(finished.body.item.auth_state, 'active');
    assert.equal(finished.body.item.boss_login_name, 'hr2@example.com');
    assert.ok(finished.body.item.consent_accepted_at);

    // finish 成功才把临时账号提升为正式 active,这时它才出现在列表。
    assert.equal(finished.body.item.status, 'active');
    const afterFinish = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(afterFinish.body.accounts.length, 2);

    // 默认账号 #1 不受影响(仍未同意协议)。
    const seed = await pool.query('select consent_accepted_at from boss_accounts where id = 1');
    assert.equal(seed.rows[0].consent_accepted_at, null);
  } finally {
    await pool.end();
  }
});

test('TOC accounts DELETE 物理移除账号并级联清数据,保护默认账号', async () => {
  const { app, pool } = await createTocApp();
  try {
    // 1) provisioning 临时账号(向导半途放弃)可无条件清理 → 物理删除 + cascade 释放实例
    const prov = await request(app).post('/api/toc/accounts').send({ displayName: '临时账号' }).expect(201);
    const provId = prov.body.account.id;
    const delProv = await request(app).delete(`/api/toc/accounts/${provId}?provisionalOnly=1`).expect(200);
    assert.equal(delProv.body.removed, true);
    assert.equal(delProv.body.provisional, true);
    assert.equal((await pool.query('select id from boss_accounts where id=$1', [provId])).rows.length, 0, '账号行应被物理删除');
    assert.equal((await pool.query('select id from browser_instances where boss_account_id=$1', [provId])).rows.length, 0, '其浏览器实例应 cascade 删除');

    // 2) 正式账号移除会级联清掉它的业务数据,但不动别的账号
    const created = await request(app).post('/api/toc/accounts').send({ displayName: '正式账号' }).expect(201);
    const accId = created.body.account.id;
    await request(app).post('/api/setup/boss-login/finish').send({ accountId: accId }).expect(200); // 提升 active
    const discardActive = await request(app).delete(`/api/toc/accounts/${accId}?provisionalOnly=1`).expect(409);
    assert.equal(discardActive.body.error, 'account_not_provisioning');
    assert.equal((await pool.query('select id from boss_accounts where id=$1', [accId])).rows.length, 1, '放弃新增保护不能误删正式账号');
    await pool.query("insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name) values ($1,'JK-acc','EJ-acc','岗位')", [accId]);
    await pool.query("insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name) values (1,'JK-seed','EJ-seed','默认岗位')");
    const delAcc = await request(app).delete(`/api/toc/accounts/${accId}`).expect(200);
    assert.equal(delAcc.body.removed, true);
    assert.equal(delAcc.body.provisional, false);
    assert.equal((await pool.query('select id from jobs where boss_account_id=$1', [accId])).rows.length, 0, '该账号职位应级联删除');
    assert.equal((await pool.query('select id from jobs where boss_account_id=1')).rows.length, 1, '默认账号职位不受影响');

    // 3) 默认招聘号 #1 不可移除
    const delDefault = await request(app).delete('/api/toc/accounts/1').expect(400);
    assert.equal(delDefault.body.error, 'default_account_not_removable');

    // 4) 不存在的账号 404
    const missing = await request(app).delete('/api/toc/accounts/9999').expect(404);
    assert.equal(missing.body.error, 'account_not_found');
  } finally {
    await pool.end();
  }
});
