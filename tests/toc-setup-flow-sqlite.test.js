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
