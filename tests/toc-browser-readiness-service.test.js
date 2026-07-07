const test = require('node:test');
const assert = require('node:assert/strict');

const { readBossLoginStatus, bossIdentityExpression, TocBrowserReadinessService } = require('../src/services/toc-browser-readiness-service');
const { AccountSafetyService } = require('../src/services/account-safety-service');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');

const SECURITY_CHECK_CHAT_URL = 'https://www.zhipin.com/web/chat/index?_security_check=1_1783306154335';

function cdpFetchWithTargets(targets) {
  return async (url) => ({
    async json() {
      assert.match(String(url), /\/json\/list$/);
      return targets;
    }
  });
}

// 模拟某实例(9224)里登录着 BOSS 工作台,活体身份 = liveDisplayName。
function readinessForLiveIdentity(pool, liveDisplayName) {
  return new TocBrowserReadinessService({
    pool,
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
    launcherFactory: () => ({ isRunning: async () => true, ensureRunning: async () => ({}) }),
    fetchCdp: cdpFetchWithTargets([{
      id: 'boss-workbench',
      title: 'BOSS直聘 - 推荐牛人',
      url: 'https://www.zhipin.com/web/boss/recommend',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9224/devtools/page/boss-workbench'
    }]),
    cdpEvaluate: async () => ({ type: 'object', value: { displayName: liveDisplayName, source: 'selector:.user-name' } })
  });
}

async function seedBoundAccount2(pool, boundIdentity) {
  await pool.query(
    "insert into boss_accounts (id, display_name, status, auth_state, bound_identity) values (2, '王超', 'active', 'active', $1)",
    [boundIdentity]
  );
  await pool.query(
    "insert into browser_instances (boss_account_id, cdp_endpoint, debug_port, instance_name) values (2, 'http://127.0.0.1:9224', 9224, '实例二')"
  );
}

test('身份漂移守卫:实例登录了与绑定不同的 BOSS 账号 → 标 boss_identity_changed 并暂停,不洗旧账号名字', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超');
    await readinessForLiveIdentity(pool, '李雷').check({ endpoint: 'http://127.0.0.1:9224' });
    const acc = (await pool.query('select auth_state, auth_reason, display_name, bound_identity from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'login_required', '身份漂移应暂停自动化(tick 仅跑 active)');
    assert.equal(acc.auth_reason, 'boss_identity_changed');
    assert.equal(acc.display_name, '王超', '绝不把旧账号名字洗成新登录身份');
    assert.equal(acc.bound_identity, '王超', '绑定基准不被覆盖');
  } finally {
    await pool.end();
  }
});

test('身份漂移守卫:实例登录的就是绑定的 BOSS 账号 → 正常 active,不误杀', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超');
    await readinessForLiveIdentity(pool, '王超').check({ endpoint: 'http://127.0.0.1:9224' });
    const acc = (await pool.query('select auth_state, auth_reason from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'active');
    assert.notEqual(acc.auth_reason, 'boss_identity_changed');
  } finally {
    await pool.end();
  }
});

test('身份漂移守卫:无绑定基准(legacy / 尚未记录身份)→ 不误判,正常采纳活体身份', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, null);
    await readinessForLiveIdentity(pool, '李雷').check({ endpoint: 'http://127.0.0.1:9224' });
    const acc = (await pool.query('select auth_state, display_name from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'active');
    assert.equal(acc.display_name, '李雷', '无基准时按现有行为采纳活体身份');
  } finally {
    await pool.end();
  }
});

test('ensureReady foreground=true best-effort maximizes browser window before automation without stealing foreground', async () => {
  const foregroundCalls = [];
  const service = new TocBrowserReadinessService({
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
    launcherFactory: () => ({ ensureRunning: async () => ({ alreadyRunning: true }) }),
    fetchCdp: cdpFetchWithTargets([{
      id: 'boss-workbench',
      title: 'BOSS直聘 - 推荐牛人',
      url: 'https://www.zhipin.com/web/boss/recommend',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-workbench'
    }]),
    cdpEvaluate: async () => ({ type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } }),
    windowControllerFactory: ({ endpoint }) => ({
      setBrowserWindowState: async ({ state, activate }) => {
        foregroundCalls.push({ endpoint, state, activate });
        return { ok: true, windowState: state, activate };
      }
    })
  });

  const result = await service.ensureReady({ requireBossLogin: true, foreground: true });
  assert.equal(result.ok, true);
  assert.deepEqual(foregroundCalls, [{ endpoint: 'http://127.0.0.1:9223', state: 'maximized', activate: false }]);
  assert.equal(result.foreground.windowState, 'maximized');
  assert.equal(result.foreground.activate, false);
});

test('readBossLoginStatus extracts BOSS display name from logged-in page DOM', async () => {
  const status = await readBossLoginStatus(
    'http://127.0.0.1:9223',
    cdpFetchWithTargets([
      {
        id: 'boss-workbench',
        title: 'BOSS直聘 - 推荐牛人',
        url: 'https://www.zhipin.com/web/boss/recommend',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-workbench'
      }
    ]),
    {
      evaluateCdp: async ({ targetId, expression }) => {
        assert.equal(targetId, 'boss-workbench');
        assert.match(expression, /document/);
        return { type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } };
      }
    }
  );

  assert.equal(status.loggedIn, true);
  assert.equal(status.displayName, '王超');
  assert.deepEqual(status.identity, { displayName: '王超', source: 'selector:.user-name' });
});

test('readBossLoginStatus treats _security_check on chat page as risk verification instead of active login', async () => {
  let identityReads = 0;
  const status = await readBossLoginStatus(
    'http://127.0.0.1:9223',
    cdpFetchWithTargets([
      {
        id: 'boss-chat-risk',
        title: 'BOSS直聘 - 沟通',
        url: SECURITY_CHECK_CHAT_URL,
        webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-chat-risk'
      }
    ]),
    {
      evaluateCdp: async () => {
        identityReads += 1;
        return { type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } };
      }
    }
  );

  assert.equal(status.ok, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.state, 'verifying');
  assert.equal(status.reason, 'boss_risk_verify_blocked');
  assert.equal(status.target.id, 'boss-chat-risk');
  assert.equal(identityReads, 0, 'risk verification page must not be probed as a logged-in workbench');
});

test('readBossLoginStatus ignores cross-origin safety URL substrings when real BOSS workbench is active', async () => {
  const realBossTarget = {
    id: 'boss-workbench',
    title: 'BOSS直聘 - 推荐牛人',
    url: 'https://www.zhipin.com/web/boss/recommend',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-workbench'
  };
  const identityTargets = [];

  const status = await readBossLoginStatus(
    'http://127.0.0.1:9223',
    cdpFetchWithTargets([
      {
        id: 'cross-origin-redirect',
        title: 'Redirector',
        url: 'https://example.com/redirect?next=https://www.zhipin.com/safe/verify',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/cross-origin-redirect'
      },
      realBossTarget
    ]),
    {
      evaluateCdp: async ({ targetId, expression }) => {
        identityTargets.push(targetId);
        assert.equal(targetId, realBossTarget.id);
        assert.match(expression, /document/);
        return { type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } };
      }
    }
  );

  assert.equal(status.loggedIn, true);
  assert.equal(status.state, 'active');
  assert.equal(status.target.id, realBossTarget.id);
  assert.deepEqual(identityTargets, [realBossTarget.id]);
});

test('check persists login page as login_required without opening manual hard gate', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    const accountSafety = new AccountSafetyService({ pool });
    const service = new TocBrowserReadinessService({
      pool,
      config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
      launcherFactory: () => ({ isRunning: async () => true }),
      accountSafetyService: accountSafety,
      fetchCdp: cdpFetchWithTargets([{
        id: 'boss-login',
        title: 'BOSS直聘 - 注册登录',
        url: 'https://www.zhipin.com/web/user/',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-login'
      }]),
      cdpEvaluate: async () => null
    });

    const result = await service.check({ endpoint: 'http://127.0.0.1:9223' });
    assert.equal(result.loginStatus.loggedIn, false);
    assert.equal(result.loginStatus.state, 'login_required');

    const acc = (await pool.query('select auth_state, auth_reason, risk_level from boss_accounts where id = 1')).rows[0];
    assert.equal(acc.auth_state, 'login_required');
    assert.equal(acc.auth_reason, 'boss_login_required');
    assert.equal(acc.risk_level, 'normal', 'manual login/relogin flow must not require extra hard-gate recovery');
    const safety = await accountSafety.getStatus({ bossAccountId: 1 });
    assert.equal(safety.status, 'login_required');
    assert.equal(safety.automationEligible, false);
  } finally {
    await pool.end();
  }
});

test('check persists _security_check target as verifying auth block instead of active login', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    const accountSafety = new AccountSafetyService({ pool });
    const service = new TocBrowserReadinessService({
      pool,
      config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
      launcherFactory: () => ({ isRunning: async () => true }),
      accountSafetyService: accountSafety,
      fetchCdp: cdpFetchWithTargets([{
        id: 'boss-chat-risk',
        title: 'BOSS直聘 - 沟通',
        url: SECURITY_CHECK_CHAT_URL,
        webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-chat-risk'
      }]),
      cdpEvaluate: async () => ({ type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } })
    });

    const result = await service.check({ endpoint: 'http://127.0.0.1:9223' });
    assert.equal(result.loginStatus.loggedIn, false);
    assert.equal(result.loginStatus.state, 'verifying');
    assert.equal(result.loginStatus.reason, 'boss_risk_verify_blocked');

    const acc = (await pool.query('select auth_state, auth_reason, risk_level from boss_accounts where id = 1')).rows[0];
    assert.equal(acc.auth_state, 'verifying');
    assert.equal(acc.auth_reason, 'account_safety_hard_gate');
    assert.equal(acc.risk_level, 'hard_gate');
    const safety = await accountSafety.getStatus({ bossAccountId: 1 });
    assert.equal(safety.status, 'verification_required');
    assert.equal(safety.automationEligible, false);
  } finally {
    await pool.end();
  }
});

test('bossIdentityExpression keeps escaped whitespace regex for browser evaluation', () => {
  const expression = bossIdentityExpression();
  assert.match(expression, /replace\(\/\\s\+\/g/);
  assert.doesNotMatch(expression, /replace\(\/s\+\/g/);
});
