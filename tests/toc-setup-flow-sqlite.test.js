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

function licenseService() {
  return {
    validate: () => ({ valid: true }),
    getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
    getLicenseProof: () => 'test-proof'
  };
}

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
  const agent = new AgentService({ pool });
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
      licenseService: licenseService()
    }
  });
  return { app, pool };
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
      licenseService: licenseService()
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
        async navigateTo() { return { ok: true }; }
      },
      licenseService: licenseService()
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

test('TOC boss-login start asks the deterministic BOSS runner to open login page when available', async () => {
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
        async bindTarget(payload) { calls.push(['bindTarget', payload]); return { session: { targetId: 't1' } }; },
        async navigateTo(payload) { calls.push(['navigateTo', payload]); return { ok: true }; }
      },
      licenseService: licenseService()
    }
  });

  try {
    const started = await request(app).post('/api/setup/boss-login/start').expect(200);
    assert.equal(started.body.ok, true);
    assert.deepEqual(calls[0], ['bindTarget', { runId: 'toc-boss-login', mode: 'login' }]);
    assert.deepEqual(calls[1], ['navigateTo', { runId: 'toc-boss-login', url: 'https://www.zhipin.com/web/user/', force: true }]);
    assert.equal(started.body.loginNavigation.ok, true);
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
        async navigateTo(payload) { calls.push(['navigateTo', payload]); return { ok: true }; }
      },
      licenseService: licenseService()
    }
  });

  try {
    const started = await request(app).post('/api/setup/boss-login/start').expect(200);
    assert.equal(started.body.ok, true);
    assert.deepEqual(calls.map(([name]) => name), ['ensureReady', 'bindTarget', 'navigateTo']);
    assert.equal(calls[0][1].reason, 'boss_login_start');
    assert.equal(calls[0][1].endpoint, 'http://127.0.0.1:9223');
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

test('TOC boss-login unbind clears local BOSS identity without deleting business data', async () => {
  const { app, pool } = await createTocApp();
  try {
    await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ bossLoginName: 'hr@example.com', displayName: '王超' })
      .expect(200);
    await request(app)
      .post('/api/agent/jobs/batch')
      .set('Authorization', 'Bearer test-token')
      .send({ jobs: [{ bossEncryptJobId: 'job-unbind', jobKey: 'boss:job-unbind', jobName: '增长运营' }] })
      .expect(200);

    const unbound = await request(app).post('/api/setup/boss-login/unbind').expect(200);
    assert.equal(unbound.body.ok, true);
    assert.equal(unbound.body.item.auth_state, 'login_required');
    assert.equal(unbound.body.item.auth_reason, 'boss_account_unbound');
    assert.equal(unbound.body.item.boss_login_name, null);
    assert.equal(unbound.body.item.pause_state, 'running');
    assert.equal(unbound.body.item.view_mode, 'normal');
    assert.equal(unbound.body.browserInstance.status, 'idle');
    assert.equal(unbound.body.counts.jobs, 1);

    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.bossAccount.auth_state, 'login_required');
    assert.equal(status.body.counts.jobs, 1);
  } finally {
    await pool.end();
  }
});

test('TOC activate-sourcing creates a default plan slot for existing jobs', async () => {
  const { app, pool } = await createTocApp();
  try {
    await request(app)
      .post('/api/agent/jobs/batch')
      .set('Authorization', 'Bearer test-token')
      .send({ jobs: [{ bossEncryptJobId: 'job-activate', jobKey: 'boss:job-activate', jobName: '增长运营' }] })
      .expect(200);

    const activated = await request(app).post('/api/setup/activate-sourcing').expect(200);
    assert.equal(activated.body.ok, true);
    assert.equal(activated.body.plan.id, 1);
    assert.equal(activated.body.slots.length, 1);
    assert.equal(activated.body.slots[0].jobs[0].allocation, 20);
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
    assert.equal(created.body.account.status, 'active');
    // 端口/profile 与默认账号隔离:端口不是 9223,profile 目录按账号 id 分目录。
    assert.notEqual(created.body.browserInstance.debug_port, 9223);
    assert.equal(created.body.browserInstance.boss_account_id, newId);
    assert.match(created.body.browserInstance.user_data_dir, new RegExp(`chrome-profiles[/\\\\]${newId}$`));

    const list = await request(app).get('/api/toc/accounts').expect(200);
    assert.equal(list.body.accounts.length, 2);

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
    // 新账号拿到独立端点(非默认 9223)。
    assert.notEqual(started.body.browserInstance.cdp_endpoint, 'http://127.0.0.1:9223');

    // 协议按账号落库:finish 写 consent_accepted_at 到该账号。
    const finished = await request(app)
      .post('/api/setup/boss-login/finish')
      .send({ accountId: newId, bossLoginName: 'hr2@example.com', displayName: '李雷' })
      .expect(200);
    assert.equal(finished.body.accountId, newId);
    assert.equal(finished.body.item.auth_state, 'active');
    assert.equal(finished.body.item.boss_login_name, 'hr2@example.com');
    assert.ok(finished.body.item.consent_accepted_at);

    // 默认账号 #1 不受影响(仍未同意协议)。
    const seed = await pool.query('select consent_accepted_at from boss_accounts where id = 1');
    assert.equal(seed.rows[0].consent_accepted_at, null);
  } finally {
    await pool.end();
  }
});

test('TOC accounts DELETE unbinds an account without deleting its business data', async () => {
  const { app, pool } = await createTocApp();
  try {
    const created = await request(app)
      .post('/api/toc/accounts')
      .send({ displayName: '待解绑账号' })
      .expect(201);
    const newId = created.body.account.id;

    const deleted = await request(app).delete(`/api/toc/accounts/${newId}`).expect(200);
    assert.equal(deleted.body.ok, true);
    assert.equal(deleted.body.accountId, newId);
    assert.equal(deleted.body.item.auth_state, 'login_required');
    assert.equal(deleted.body.item.boss_login_name, null);

    // 账号行仍在(解绑不物理删除),但已置 login_required。
    const row = await pool.query('select auth_state from boss_accounts where id = $1', [newId]);
    assert.equal(row.rows[0].auth_state, 'login_required');

    const missing = await request(app).delete('/api/toc/accounts/9999').expect(404);
    assert.equal(missing.body.error, 'account_not_found');
  } finally {
    await pool.end();
  }
});
