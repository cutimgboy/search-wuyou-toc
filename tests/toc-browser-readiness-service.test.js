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

// 模拟某实例(9224)里登录着 BOSS 工作台,活体身份 = liveIdentity。
function readinessForLiveIdentity(pool, liveIdentity) {
  const identity = typeof liveIdentity === 'object'
    ? liveIdentity
    : { displayName: liveIdentity, source: 'selector:.user-name' };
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
    cdpEvaluate: async () => ({ type: 'object', value: identity })
  });
}

async function seedBoundAccount2(pool, boundIdentity, boundBossUserId = null) {
  await pool.query(
    "insert into boss_accounts (id, display_name, status, auth_state, bound_identity, bound_boss_user_id) values (2, '王超', 'active', 'active', $1, $2)",
    [boundIdentity, boundBossUserId]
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

test('身份漂移守卫:userId 不同 → ensureReady 立即阻断职位同步/寻源前置检查', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超', '1640025');
    const service = readinessForLiveIdentity(pool, {
      displayName: '李雷',
      userId: '999999',
      source: 'api:/wapi/zpboss/h5/chat/config'
    });
    await assert.rejects(
      () => service.ensureReady({ endpoint: 'http://127.0.0.1:9224', requireBossLogin: true }),
      (error) => {
        assert.equal(error.message, 'boss_login_required');
        assert.equal(error.reason, 'boss_identity_changed');
        assert.equal(error.loginStatus.identityGuard.expectedBossUserId, '1640025');
        assert.equal(error.loginStatus.identityGuard.actualBossUserId, '999999');
        return true;
      }
    );
    const acc = (await pool.query('select auth_state, auth_reason, display_name, bound_boss_user_id from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'login_required');
    assert.equal(acc.auth_reason, 'boss_identity_changed');
    assert.equal(acc.display_name, '王超', '绝不把旧账号展示名洗成新登录身份');
    assert.equal(acc.bound_boss_user_id, '1640025', '绑定 userId 不被覆盖');
  } finally {
    await pool.end();
  }
});

test('身份漂移守卫:userId 相同即使展示名变化也不误杀', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超', '1640025');
    const result = await readinessForLiveIdentity(pool, {
      displayName: '王超-新名片',
      userId: '1640025',
      source: 'api:/wapi/zpboss/h5/chat/config'
    }).ensureReady({ endpoint: 'http://127.0.0.1:9224', requireBossLogin: true });
    assert.equal(result.ok, true);
    assert.equal(result.loginStatus.bossUserId, '1640025');
    const acc = (await pool.query('select auth_state, auth_reason from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'active');
    assert.notEqual(acc.auth_reason, 'boss_identity_changed');
  } finally {
    await pool.end();
  }
});

test('身份漂移守卫:已绑定 userId 时活体只有同名展示名也必须拒绝', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超', '1640025');
    const service = readinessForLiveIdentity(pool, {
      displayName: '王超',
      source: 'selector:.user-name'
    });
    await assert.rejects(
      () => service.ensureReady({ endpoint: 'http://127.0.0.1:9224', requireBossLogin: true }),
      (error) => {
        assert.equal(error.message, 'boss_login_required');
        assert.equal(error.reason, 'boss_identity_unverified');
        assert.equal(error.loginStatus.identityGuard.expectedBossUserId, '1640025');
        assert.equal(error.loginStatus.identityGuard.actualBossUserId, null);
        return true;
      }
    );
    const acc = (await pool.query('select auth_state, auth_reason, bound_boss_user_id from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'login_required');
    assert.equal(acc.auth_reason, 'boss_identity_unverified');
    assert.equal(acc.bound_boss_user_id, '1640025');
  } finally {
    await pool.end();
  }
});

test('身份漂移守卫:存量账号缺 bound_boss_user_id 时同名活体登录会懒绑定 userId', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超', null);
    await readinessForLiveIdentity(pool, {
      displayName: '王超',
      userId: '1640025',
      source: 'api:/wapi/zpboss/h5/chat/config'
    }).ensureReady({ endpoint: 'http://127.0.0.1:9224', requireBossLogin: true });
    const acc = (await pool.query('select auth_state, bound_identity, bound_boss_user_id from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'active');
    assert.equal(acc.bound_identity, '王超');
    assert.equal(acc.bound_boss_user_id, '1640025');
  } finally {
    await pool.end();
  }
});

test('身份漂移守卫:存量账号缺 bound_boss_user_id 时只有 userId 没有展示名不得懒绑定', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    await seedBoundAccount2(pool, '王超', null);
    const service = readinessForLiveIdentity(pool, {
      userId: '999999',
      source: 'api:/wapi/zpboss/h5/chat/config'
    });
    await assert.rejects(
      () => service.ensureReady({ endpoint: 'http://127.0.0.1:9224', requireBossLogin: true }),
      (error) => {
        assert.equal(error.message, 'boss_login_required');
        assert.equal(error.reason, 'boss_identity_unverified');
        assert.equal(error.loginStatus.identityGuard.actualBossUserId, '999999');
        return true;
      }
    );
    const acc = (await pool.query('select auth_state, auth_reason, bound_identity, bound_boss_user_id from boss_accounts where id = 2')).rows[0];
    assert.equal(acc.auth_state, 'login_required');
    assert.equal(acc.auth_reason, 'boss_identity_unverified');
    assert.equal(acc.bound_identity, '王超');
    assert.equal(acc.bound_boss_user_id, null);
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

test('ensureReady recovers orphaned native window interaction before automation', async () => {
  const calls = [];
  const service = new TocBrowserReadinessService({
    pool: {
      async query(sql) {
        if (sql.includes('from browser_instances bi')) {
          return { rows: [{ status: 'idle', current_run_id: null, boss_account_id: 1, active_run_count: 0 }] };
        }
        if (sql.includes('select status, bound_identity')) {
          return { rows: [{ status: 'active', bound_identity: null, bound_boss_user_id: null }] };
        }
        return { rows: [] };
      }
    },
    taskLock: { isBusy: () => false },
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
    launcherFactory: () => ({ ensureRunning: async () => ({ alreadyRunning: true }) }),
    fetchCdp: cdpFetchWithTargets([{
      id: 'boss-workbench',
      title: 'BOSS直聘 - 推荐牛人',
      url: 'https://www.zhipin.com/web/boss/recommend',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-workbench'
    }]),
    cdpEvaluate: async () => ({ type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } }),
    nativeAutomationClient: {
      async recoverWindowInteraction({ endpoint }) {
        calls.push(`recover:${endpoint}`);
        return { ok: true, recovered: true };
      }
    },
    windowControllerFactory: () => ({
      async setBrowserWindowState() {
        calls.push('maximize');
        return { ok: true, windowState: 'maximized' };
      }
    })
  });

  const result = await service.ensureReady({ requireBossLogin: true, foreground: true });
  await service.ensureReady({ requireBossLogin: true, foreground: true });
  assert.deepEqual(calls, ['recover:http://127.0.0.1:9223', 'maximize']);
  assert.equal(result.windowRecovery.recovered, true);
});

test('ensureReady never recovers window interaction when a different task owns the account lock', async () => {
  let recoveryCalls = 0;
  const checkedAccounts = [];
  const service = new TocBrowserReadinessService({
    pool: {
      async query(sql) {
        if (sql.includes('from browser_instances bi')) {
          return { rows: [{ status: 'idle', current_run_id: null, boss_account_id: 1, active_run_count: 0 }] };
        }
        return { rows: [] };
      }
    },
    taskLock: {
      isBusy(key) {
        checkedAccounts.push(key);
        return true;
      },
      getHolder() {
        return { runId: 'active-source' };
      }
    },
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
    launcherFactory: () => ({ ensureRunning: async () => ({ alreadyRunning: true }) }),
    fetchCdp: cdpFetchWithTargets([]),
    nativeAutomationClient: {
      async recoverWindowInteraction() { recoveryCalls += 1; return { ok: true, recovered: true }; }
    }
  });

  const result = await service.ensureReady({ windowRecoveryLockRunId: 'toc-boss-login-1' });
  assert.equal(recoveryCalls, 0);
  assert.deepEqual(checkedAccounts, [{ bossAccountId: 1 }]);
  assert.equal(result.windowRecovery.skipped, 'persistent_browser_ownership_uncertain');
});

test('ensureReady recovers window interaction when the caller owns the account task lock', async () => {
  let recoveryCalls = 0;
  const checkedAccounts = [];
  const service = new TocBrowserReadinessService({
    pool: {
      async query(sql) {
        if (sql.includes('from browser_instances bi')) {
          return { rows: [{ status: 'idle', current_run_id: null, boss_account_id: 1, active_run_count: 0 }] };
        }
        return { rows: [] };
      }
    },
    taskLock: {
      isBusy(key) {
        checkedAccounts.push(key);
        return true;
      },
      getHolder() {
        return { runId: 'toc-boss-login-1' };
      }
    },
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
    launcherFactory: () => ({ ensureRunning: async () => ({ alreadyRunning: true }) }),
    fetchCdp: cdpFetchWithTargets([]),
    nativeAutomationClient: {
      async recoverWindowInteraction() { recoveryCalls += 1; return { ok: true, recovered: true }; }
    }
  });

  const result = await service.ensureReady({ windowRecoveryLockRunId: 'toc-boss-login-1' });
  assert.equal(recoveryCalls, 1);
  assert.deepEqual(checkedAccounts, [{ bossAccountId: 1 }]);
  assert.equal(result.windowRecovery.recovered, true);
});

test('ensureReady preserves persistent ownership gates even when the caller owns the account lock', async () => {
  const unsafeStates = [
    { status: 'busy', current_run_id: null, boss_account_id: 1, active_run_count: 0 },
    { status: 'idle', current_run_id: 77, boss_account_id: 1, active_run_count: 0 },
    { status: 'idle', current_run_id: null, boss_account_id: 1, active_run_count: 1 }
  ];

  for (const state of unsafeStates) {
    let recoveryCalls = 0;
    const service = new TocBrowserReadinessService({
      pool: {
        async query(sql) {
          if (sql.includes('from browser_instances bi')) return { rows: [state] };
          return { rows: [] };
        }
      },
      taskLock: {
        isBusy: () => true,
        getHolder: () => ({ runId: 'toc-boss-login-1' })
      },
      config: { bossCdpEndpoint: 'http://127.0.0.1:9223' },
      launcherFactory: () => ({ ensureRunning: async () => ({ alreadyRunning: true }) }),
      fetchCdp: cdpFetchWithTargets([]),
      nativeAutomationClient: {
        async recoverWindowInteraction() { recoveryCalls += 1; return { ok: true, recovered: true }; }
      }
    });

    const result = await service.ensureReady({ windowRecoveryLockRunId: 'toc-boss-login-1' });
    assert.equal(recoveryCalls, 0, `must not recover for ${JSON.stringify(state)}`);
    assert.deepEqual(result.windowRecovery, {
      ok: true,
      recovered: false,
      skipped: 'persistent_browser_ownership_uncertain'
    });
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

test('ensureForeground reports display density and duplicate BOSS tab warnings without blocking automation', async () => {
  const service = new TocBrowserReadinessService({
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      expectDeviceScaleFactorOne: true
    },
    windowControllerFactory: () => ({
      setBrowserWindowState: async () => ({ ok: true, windowState: 'maximized' }),
      getBrowserDisplayState: async () => ({
        ok: true,
        windowState: 'maximized',
        innerWidth: 1536,
        innerHeight: 780,
        devicePixelRatio: 1.25,
        visualViewportScale: 1,
        visibilityState: 'visible',
        bossPageCount: 2
      })
    })
  });

  const result = await service.ensureForeground({ force: true });
  assert.equal(result.ok, true);
  assert.equal(result.display.devicePixelRatio, 1.25);
  assert.deepEqual(result.displayWarnings, [
    'device_scale_factor_unexpected',
    'duplicate_boss_pages'
  ]);
});

// 前台去抖:构造一个只带可注入时钟 + 窗口控制 mock 的 service,直接驱 ensureForeground。
function makeForegroundService({ cooldownMs, now, setResult } = {}) {
  const calls = [];
  const service = new TocBrowserReadinessService({
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223', foregroundCooldownMs: cooldownMs, now },
    windowControllerFactory: ({ endpoint }) => ({
      setBrowserWindowState: async ({ state, activate }) => {
        calls.push({ endpoint, state, activate });
        return typeof setResult === 'function' ? setResult() : { ok: true, windowState: state, activate };
      }
    })
  });
  return { service, calls };
}

test('ensureForeground default only auto-maximizes once per backend lifetime per endpoint', async () => {
  const prevCooldown = process.env.TOC_BROWSER_FOREGROUND_COOLDOWN_MS;
  delete process.env.TOC_BROWSER_FOREGROUND_COOLDOWN_MS;
  try {
    let clock = 1000;
    const { service, calls } = makeForegroundService({ now: () => clock });
    const r1 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
    assert.equal(r1.ok, true);
    assert.equal(calls.length, 1);
    clock += 30 * 60 * 1000; // 远超旧 90s 冷却,默认也不再重复最大化
    const r2 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
    assert.equal(r2.ok, true);
    assert.equal(r2.skipped, 'foreground_once_per_process');
    assert.equal(r2.sinceMs, 30 * 60 * 1000);
    assert.equal(calls.length, 1);
  } finally {
    if (prevCooldown === undefined) {
      delete process.env.TOC_BROWSER_FOREGROUND_COOLDOWN_MS;
    } else {
      process.env.TOC_BROWSER_FOREGROUND_COOLDOWN_MS = prevCooldown;
    }
  }
});

test('ensureForeground bounds a stuck best-effort display probe and avoids duplicate probes', async () => {
  let probeCalls = 0;
  const service = new TocBrowserReadinessService({
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      displayProbeTimeoutMs: 10
    },
    logger: { info() {}, warn() {} },
    windowControllerFactory: () => ({
      async setBrowserWindowState() { return { ok: true, windowState: 'maximized' }; },
      getBrowserDisplayState() {
        probeCalls += 1;
        return new Promise(() => {});
      }
    })
  });

  const startedAt = Date.now();
  const first = await service.ensureForeground({ force: true });
  const second = await service.ensureForeground({ force: true });
  assert.equal(first.displayError, 'browser_display_probe_timeout');
  assert.equal(second.displayError, 'browser_display_probe_in_flight');
  assert.equal(probeCalls, 1);
  assert.ok(Date.now() - startedAt < 200);
});

test('ensureForeground does not misclassify unavailable display metrics as zero scale', async () => {
  const service = new TocBrowserReadinessService({
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223', expectDeviceScaleFactorOne: true },
    logger: { info() {}, warn() {} },
    windowControllerFactory: () => ({
      async setBrowserWindowState() { return { ok: true, windowState: 'maximized' }; },
      async getBrowserDisplayState() {
        return { ok: true, windowState: 'maximized', devicePixelRatio: null, visualViewportScale: null };
      }
    })
  });

  const result = await service.ensureForeground({ force: true });
  assert.deepEqual(result.displayWarnings, []);
});

test('ensureForeground logs the display snapshot once and again only when geometry changes', async () => {
  let innerWidth = 1904;
  const info = [];
  const service = new TocBrowserReadinessService({
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223', foregroundCooldownMs: 90000, now: () => 1000 },
    logger: { info(message) { info.push(message); }, warn() {} },
    windowControllerFactory: () => ({
      async setBrowserWindowState() { return { ok: true, windowState: 'maximized' }; },
      async getBrowserDisplayState() {
        return { ok: true, url: 'https://www.zhipin.com/web/chat/index?uid=private-candidate', windowState: 'maximized', innerWidth, innerHeight: 941, devicePixelRatio: 1, visualViewportScale: 1, bossPageCount: 1 };
      }
    })
  });

  await service.ensureForeground({ force: true });
  await service.ensureForeground({ force: true });
  innerWidth = 1700;
  await service.ensureForeground({ force: true });
  assert.equal(info.length, 2);
  assert.match(info[0], /"innerWidth":1904/);
  assert.match(info[1], /"innerWidth":1700/);
  assert.doesNotMatch(info.join('\n'), /private-candidate/);
});

test('ensureForeground still probes display geometry when maximize is skipped by cooldown', async () => {
  let clock = 1000;
  let maximizeCalls = 0;
  let probeCalls = 0;
  const service = new TocBrowserReadinessService({
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223', foregroundCooldownMs: 90000, now: () => clock },
    logger: { warn() {} },
    windowControllerFactory: () => ({
      async setBrowserWindowState() { maximizeCalls += 1; return { ok: true, windowState: 'maximized' }; },
      async getBrowserDisplayState() {
        probeCalls += 1;
        return { ok: true, windowState: 'maximized', innerWidth: 1904, innerHeight: 941, devicePixelRatio: 1, visualViewportScale: 1, bossPageCount: 1 };
      }
    })
  });

  await service.ensureForeground();
  clock += 30000;
  const second = await service.ensureForeground();
  assert.equal(second.skipped, 'foreground_cooldown');
  assert.equal(second.display.innerWidth, 1904);
  assert.equal(maximizeCalls, 1);
  assert.equal(probeCalls, 2);
});

test('ensureForeground repairs a non-maximized window even inside the maximize cooldown', async () => {
  let clock = 1000;
  let windowState = 'maximized';
  let maximizeCalls = 0;
  const service = new TocBrowserReadinessService({
    config: { bossCdpEndpoint: 'http://127.0.0.1:9223', foregroundCooldownMs: 90000, now: () => clock },
    logger: { info() {}, warn() {} },
    windowControllerFactory: () => ({
      async setBrowserWindowState() {
        maximizeCalls += 1;
        windowState = 'maximized';
        return { ok: true, windowState };
      },
      async getBrowserDisplayState() {
        return { ok: true, windowState, innerWidth: windowState === 'maximized' ? 1904 : 1000, innerHeight: 941, devicePixelRatio: 1, visualViewportScale: 1, bossPageCount: 1 };
      }
    })
  });

  await service.ensureForeground();
  windowState = 'normal';
  clock += 30000;
  const second = await service.ensureForeground();
  assert.equal(maximizeCalls, 2);
  assert.equal(second.repairedFrom, 'normal');
  assert.equal(second.display.windowState, 'maximized');
});

test('ensureForeground skips repeated maximize within configured cooldown window', async () => {
  let clock = 1000;
  const { service, calls } = makeForegroundService({ cooldownMs: 90000, now: () => clock });
  const r1 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 1);
  clock += 30000; // 30s < 90s 冷却窗口内
  const r2 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, 'foreground_cooldown');
  assert.equal(r2.sinceMs, 30000);
  assert.equal(calls.length, 1); // 未再次调用窗口控制
});

test('ensureForeground re-maximizes once cooldown elapses', async () => {
  let clock = 1000;
  const { service, calls } = makeForegroundService({ cooldownMs: 90000, now: () => clock });
  await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(calls.length, 1);
  clock += 90000; // 刚好达到冷却时长 → 重新执行
  const r2 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(r2.skipped, undefined);
  assert.equal(calls.length, 2);
});

test('ensureForeground cooldown is isolated per endpoint', async () => {
  const clock = 1000;
  const { service, calls } = makeForegroundService({ cooldownMs: 90000, now: () => clock });
  await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  const r = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9224' });
  assert.equal(r.skipped, undefined);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.endpoint), ['http://127.0.0.1:9223', 'http://127.0.0.1:9224']);
});

test('ensureForeground force=true bypasses cooldown', async () => {
  let clock = 1000;
  const { service, calls } = makeForegroundService({ cooldownMs: 90000, now: () => clock });
  await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  clock += 1000; // 仍在冷却窗口内
  const r = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223', force: true });
  assert.equal(r.skipped, undefined);
  assert.equal(calls.length, 2);
});

test('ensureForeground failure does not consume cooldown (next call retries)', async () => {
  let clock = 1000;
  let attempt = 0;
  const { service, calls } = makeForegroundService({
    cooldownMs: 90000,
    now: () => clock,
    setResult: () => {
      attempt += 1;
      return attempt === 1
        ? { ok: false, error: 'boss_cdp_no_window' }
        : { ok: true, windowState: 'maximized' };
    }
  });
  const r1 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(r1.ok, false);
  clock += 1000; // 冷却窗口内,但上次失败未记时间戳
  const r2 = await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 2); // 即使在窗口内仍重试
});

test('ensureForeground with cooldown 0 maximizes every time', async () => {
  const { service, calls } = makeForegroundService({ cooldownMs: 0, now: () => 1000 });
  await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  await service.ensureForeground({ endpoint: 'http://127.0.0.1:9223' });
  assert.equal(calls.length, 2);
});

test('readBossLoginStatus extracts BOSS display name and stable userId from logged-in page', async () => {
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
        return { type: 'object', value: { displayName: '王超', userId: '1640025', source: 'api:/wapi/zpboss/h5/chat/config' } };
      }
    }
  );

  assert.equal(status.loggedIn, true);
  assert.equal(status.displayName, '王超');
  assert.equal(status.bossUserId, '1640025');
  assert.deepEqual(status.identity, { displayName: '王超', userId: '1640025', source: 'api:/wapi/zpboss/h5/chat/config' });
});

test('bossIdentityExpression keeps probing certification when chat config only has displayName', async () => {
  const originalFetch = global.fetch;
  const originalWindow = global.window;
  const originalDocument = global.document;
  try {
    global.fetch = async (url) => ({
      ok: true,
      async json() {
        if (url === '/wapi/zpboss/h5/chat/config') {
          return { zpData: { userInfo: { name: '王超' } } };
        }
        if (url === '/wapi/certification/user/info') {
          return { zpData: { userId: 1640025, identity: 1 } };
        }
        return {};
      }
    });
    global.window = { localStorage: null, sessionStorage: null };
    global.document = { querySelectorAll: () => [], title: '' };
    const identity = await eval(bossIdentityExpression());
    assert.equal(identity.displayName, '王超');
    assert.equal(identity.userId, '1640025');
    assert.match(identity.source, /chat\/config/);
    assert.match(identity.source, /certification\/user\/info/);
  } finally {
    global.fetch = originalFetch;
    global.window = originalWindow;
    global.document = originalDocument;
  }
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
