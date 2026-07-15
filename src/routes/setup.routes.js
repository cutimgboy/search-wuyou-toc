const net = require('node:net');
const path = require('node:path');
const express = require('express');
const { setRuntimeConfig } = require('../services/app-settings-store');
const { getTocBusinessCounts } = require('./_shared/toc-stats');
const {
  createResolveBossAccountForHr,
  DEFAULT_BOSS_ACCOUNT_ID
} = require('./_shared/resolve-boss-account');
const { allocateBrowserInstanceForAccount } = require('../services/browser-instance-allocator');
const { BossCdpClient } = require('../services/boss-cdp-client');
const {
  bossUserIdFromLoginStatus,
  evaluateBossIdentityGuard
} = require('../services/boss-identity-guard');
const { safeJson } = require('../services/toc-automation/helpers');
const { isBossLoginTarget } = require('../services/toc-browser-readiness-service');

// /api/setup:首启引导向导(无需鉴权,挂在 access gate 之前)。
// 多账号:不再有"全局唯一首启";boss-login/start|status|finish|unbind 全部面向具体 accountId
// (body/query 传入)。新增账号场景由 start({createAccount:true}) 触发:先建 boss_accounts 行 +
// 分配独立端口/profile 的 browser_instances 行,再引导扫码;finish 把"隐私协议同意"按账号落库到
// boss_accounts.consent_accepted_at。account 由 body/query 指定(无需 X-Boss-Account-Id 头)。
//
// 步骤(单账号既有):状态探测 -> BOSS 扫码登录绑定 -> 一键激活寻源。
// TOC Chrome/CDP helper(checkTocChromeLive/ensureTocChromeReadyForAction/readTocBossLoginStatus/
// getTocBusinessCounts/TOC_DEFAULT_BOSS_CDP_ENDPOINT)与 settingsCodec 由 createApp 闭包注入。
module.exports = function createSetupRouter({
  services,
  pool,
  config,
  settingsCodec,
  checkTocChromeLive,
  ensureTocChromeReadyForAction,
  readTocBossLoginStatus,
  getTocBusinessCounts: getTocBusinessCountsInjected,
  cdpFetch,
  TOC_DEFAULT_BOSS_CDP_ENDPOINT
}) {
  const router = express.Router();
  const businessCounts = getTocBusinessCountsInjected || getTocBusinessCounts;
  const resolveBossAccountForHr = createResolveBossAccountForHr(pool);
  const makeBossCdpClient = services.createBossCdpClient || ((options) => new BossCdpClient(options));
  let loginLockSequence = 0;

  // profile 根目录:electron 注入 chromeUserDataDir=<userData>/chrome-profile,其父即 userData 根;
  // 各账号 profile 落到 <root>/chrome-profiles/<id>。缺省由 allocator 自行兜底。
  function resolveUserDataRoot() {
    if (config?.tocUserDataRoot) return String(config.tocUserDataRoot);
    if (config?.chromeUserDataDir) return path.dirname(String(config.chromeUserDataDir));
    return null;
  }

  // 解析目标账号 id:body/query 显式指定优先;否则复用 /api/* 的 X-Boss-Account-Id 当前招聘号。
  // settings 页检测/重登/解绑都是普通 api() 请求,只带账号头,因此这里不能只回退默认账号。
  async function resolveTargetAccountId(req) {
    const raw = req.body?.accountId
      ?? req.query?.accountId
      ?? req.header?.('x-boss-account-id');
    if (raw != null) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0) {
        const exists = await pool.query('select id from boss_accounts where id = $1 limit 1', [n]);
        if (exists.rows[0]) return n;
      }
      throw new Error('boss_account_not_found');
    }
    return resolveBossAccountForHr(req);
  }

  async function loadBrowserInstance(accountId) {
    const result = await pool.query(
      'select * from browser_instances where boss_account_id = $1 limit 1',
      [accountId]
    );
    return result.rows[0] || null;
  }

  function endpointForInstance(instance) {
    return instance?.cdp_endpoint || config?.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
  }

  function normalizeEndpoint(endpoint) {
    return String(endpoint || '').trim().replace(/\/+$/, '');
  }

  async function resolveLoginRunner(accountId, instance) {
    const manager = services.agent?.browserInstanceManager;
    if (Number(accountId) !== DEFAULT_BOSS_ACCOUNT_ID) {
      if (!instance || !manager?.resolveRunnerForAccount) {
        throw new Error('boss_account_runner_unavailable');
      }
      const runner = await manager.resolveRunnerForAccount(accountId);
      const runnerEndpoint = runner?.getCdpEndpoint?.();
      if (!runner || normalizeEndpoint(runnerEndpoint) !== normalizeEndpoint(instance.cdp_endpoint)) {
        throw new Error('boss_account_runner_endpoint_mismatch');
      }
      return runner;
    }

    if (manager?.resolveRunnerForAccount) {
      try {
        const runner = await manager.resolveRunnerForAccount(accountId);
        if (runner) return runner;
      } catch (_) { /* 默认账号仍可回退全局 singleton */ }
    }
    return services.bossCliRunner || null;
  }

  function isLoopbackAddress(address) {
    let normalized = String(address || '').trim().toLowerCase();
    if (normalized.startsWith('::ffff:')) normalized = normalized.slice(7);
    if (net.isIP(normalized) === 4) return normalized.split('.')[0] === '127';
    return normalized === '::1';
  }

  function isLoopbackHostname(hostname) {
    const normalized = String(hostname || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    return normalized === 'localhost' || isLoopbackAddress(normalized);
  }

  function localRequestOrigin(req) {
    try {
      const protocol = String(req.protocol || '').toLowerCase();
      if (protocol !== 'http' && protocol !== 'https') return null;
      const parsed = new URL(`${protocol}://${req.get('host') || ''}`);
      if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
      return isLoopbackHostname(parsed.hostname) ? parsed.origin : null;
    } catch (_) {
      return null;
    }
  }

  function assertLocalLoginRequest(req) {
    const expectedOrigin = localRequestOrigin(req);
    if (!isLoopbackAddress(req.socket?.remoteAddress) || !expectedOrigin) {
      throw new Error('boss_login_request_forbidden');
    }

    const fetchSite = String(req.get?.('sec-fetch-site') || '').trim().toLowerCase();
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      throw new Error('boss_login_request_forbidden');
    }

    const origin = String(req.get?.('origin') || '').trim();
    if (!origin) return;
    try {
      const parsed = new URL(origin);
      if (parsed.username
        || parsed.password
        || !isLoopbackHostname(parsed.hostname)
        || parsed.origin !== expectedOrigin) {
        throw new Error('boss_login_request_forbidden');
      }
    } catch (error) {
      if (error?.message === 'boss_login_request_forbidden') throw error;
      throw new Error('boss_login_request_forbidden');
    }
  }

  router.use('/boss-login', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    try {
      assertLocalLoginRequest(req);
      return next();
    } catch (error) {
      return next(error);
    }
  });

  function taskAlreadyRunningError(holder = null) {
    const error = new Error('task_already_running');
    error.holder = holder;
    return error;
  }

  function acquireLoginTaskLock(accountId) {
    const taskLock = services.taskLock;
    if (!taskLock) return null;

    const lockKey = { bossAccountId: accountId };
    const lockRunId = `toc-boss-login-${accountId}-${Date.now()}-${++loginLockSequence}`;
    if (typeof taskLock.tryAcquire === 'function') {
      const acquired = taskLock.tryAcquire({
        runId: lockRunId,
        taskType: 'boss_login',
        bossAccountId: accountId
      });
      if (!acquired) {
        throw taskAlreadyRunningError(taskLock.getHolder?.(lockKey) || null);
      }
      return lockRunId;
    }

    if (taskLock.isBusy?.(lockKey)) {
      throw taskAlreadyRunningError(taskLock.getHolder?.(lockKey) || null);
    }
    return null;
  }

  function assertBrowserAvailableForLogin(instance) {
    if (!instance) return;
    if (instance.status === 'busy' || instance.current_run_id != null) {
      throw taskAlreadyRunningError({
        runId: instance.current_run_id || null,
        taskType: 'browser_instance',
        bossAccountId: instance.boss_account_id || null
      });
    }
  }

  async function discardProvisioningAccount(accountId, fallbackEndpoint = null) {
    if (!accountId) return;
    const row = (await pool.query(
      `select ba.status, bi.cdp_endpoint
         from boss_accounts ba
         left join browser_instances bi on bi.boss_account_id = ba.id
        where ba.id = $1
        limit 1`,
      [accountId]
    )).rows[0];
    if (!row || row.status !== 'provisioning') return;

    const endpoint = row.cdp_endpoint || fallbackEndpoint;
    await pool.query("delete from boss_accounts where id = $1 and status = 'provisioning'", [accountId]);
    if (endpoint) {
      try {
        await makeBossCdpClient({ endpoint }).closeBrowser({ endpoint });
      } catch (_) { /* Chrome 未启动或已经退出 */ }
    }
  }

  async function clearAuthBlocksForAccount(accountId) {
    const plans = await pool.query(
      `select id, metadata
         from recruitment_plans
        where boss_account_id = $1
          and status != 'discarded'`,
      [accountId]
    );
    let cleared = 0;
    for (const row of plans.rows || []) {
      const metadata = safeJson(row.metadata, {});
      if (!metadata.authBlock) continue;
      delete metadata.authBlock;
      await pool.query(
        `update recruitment_plans
            set metadata = $1,
                updated_at = current_timestamp
          where id = $2`,
        [JSON.stringify(metadata), row.id]
      );
      cleared += 1;
    }
    return cleared;
  }

  async function recoverAccountAfterSuccessfulCheck(accountId, loginStatus) {
    if (!loginStatus?.loggedIn) return null;
    const account = (await pool.query(
      'select id, status, auth_reason, bound_identity, bound_boss_user_id from boss_accounts where id = $1 limit 1',
      [accountId]
    )).rows[0];
    if (!account) return null;

    const guard = evaluateBossIdentityGuard(account, loginStatus, { source: 'settings_check_chrome' });
    if (guard.block) {
      const changed = await pool.query(
        `update boss_accounts
            set auth_state = 'login_required',
                auth_reason = $2,
                auth_evidence = $3,
                updated_at = current_timestamp
          where id = $1
          returning *`,
        [accountId, guard.reason, guard.evidence]
      );
      return { item: changed.rows[0] || null, authBlockCleared: 0, identityChanged: true };
    }

    const cleared = await clearAuthBlocksForAccount(accountId);
    // 无任何绑定基准的历史账号不能被 check-chrome 静默“洗名”为当前 Chrome 登录账号；
    // 只有已有 bound_identity / bound_boss_user_id 可校验时,才采纳 live displayName。
    const displayNameForUpdate = (account.bound_boss_user_id || account.bound_identity)
      ? (guard.liveDisplayName || null)
      : null;
    const updated = await pool.query(
      `update boss_accounts
          set auth_state = 'active',
              auth_reason = null,
              auth_evidence = $2,
              display_name = coalesce($3, display_name),
              bound_identity = coalesce(bound_identity, $4),
              bound_boss_user_id = coalesce(bound_boss_user_id, $5),
              last_login_at = coalesce(last_login_at, current_timestamp),
              updated_at = current_timestamp
        where id = $1
        returning *`,
      [
        accountId,
        { ...loginStatus, source: 'settings_check_chrome' },
        displayNameForUpdate,
        guard.backfillDisplayName || null,
        guard.backfillBossUserId || null
      ]
    );
    return { item: updated.rows[0] || null, authBlockCleared: cleared, identityChanged: false };
  }


  router.get('/check-chrome', async (req, res, next) => {
    let accountId = null;
    let instance = null;
    let endpoint = config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
    try {
      accountId = await resolveTargetAccountId(req);
      instance = await loadBrowserInstance(accountId);
      endpoint = endpointForInstance(instance);
      const status = await checkTocChromeLive({
        services,
        config,
        pool,
        ensure: /^(1|true|yes|on)$/i.test(String(req.query.ensure || '')),
        endpoint,
        instance
      });
      const recovery = await recoverAccountAfterSuccessfulCheck(accountId, status.loginStatus);
      const refreshedInstance = await loadBrowserInstance(accountId);
      res.json({
        accountId,
        browserInstance: refreshedInstance || instance || null,
        ...status,
        endpoint: status.endpoint || endpoint,
        ...(recovery || {})
      });
    } catch (error) {
      if (error?.message === 'boss_account_not_found') return next(error);
      return res.status(503).json({
        ok: false,
        running: false,
        status: 'offline',
        accountId,
        browserInstance: instance || null,
        endpoint: error.endpoint || endpoint,
        message: error.message || 'browser_not_ready'
      });
    }
  });

  // 新增账号:建 boss_accounts 行 + 分配独立端口/profile 的 browser_instances 行。返回 newId。
  async function createAccountWithInstance({ displayName } = {}) {
    // 临时态 provisioning:仅为新增向导提供一个可扫码的浏览器实例,不计入正式招聘号
    // (不进切换栏/列表/默认解析/调度);扫码成功(finish)才提升为 active 真正落地。
    // 放弃/超时由前端 DELETE 清掉、启动时 GC 兜底,杜绝"未登录账号"堆积占用实例。
    const created = await pool.query(
      `insert into boss_accounts (display_name, status, auth_state, auth_reason)
       values ($1, 'provisioning', 'login_required', 'setup_new_account')
       returning *`,
      [displayName || '新 BOSS 账号']
    );
    const account = created.rows[0];
    try {
      const instance = await allocateBrowserInstanceForAccount({
        pool,
        bossAccountId: account.id,
        userDataRoot: resolveUserDataRoot()
      });
      return { account, instance };
    } catch (error) {
      await pool.query("delete from boss_accounts where id = $1 and status = 'provisioning'", [account.id]).catch(() => {});
      throw error;
    }
  }

  // POST /boss-login/start
  //   body.createAccount=true  → 新增账号向导:建账号 + 分配端口/profile,返回新 accountId;
  //   否则                      → 对既有/默认账号(body/query.accountId)重新发起扫码。
  router.post('/boss-login/start', async (req, res, next) => {
    let provisioningAccountId = null;
    let provisioningEndpoint = null;
    let loginLockRunId = null;
    try {
      const createAccount = /^(1|true|yes|on)$/i.test(String(req.body?.createAccount ?? ''));
      let accountId;
      if (createAccount) {
        const { account, instance: createdInstance } = await createAccountWithInstance({ displayName: req.body?.displayName });
        accountId = account.id;
        provisioningAccountId = account.id;
        provisioningEndpoint = createdInstance?.cdp_endpoint || null;
      } else {
        accountId = await resolveTargetAccountId(req);
      }

      loginLockRunId = acquireLoginTaskLock(accountId);
      let instance = await loadBrowserInstance(accountId);
      assertBrowserAvailableForLogin(instance);
      const endpoint = endpointForInstance(instance);

      await pool.query(
        `update browser_instances
            set cdp_endpoint = $2,
                status = 'connecting',
                updated_at = current_timestamp
          where boss_account_id = $1`,
        [accountId, endpoint]
      );
      const result = await pool.query(
        `update boss_accounts
            set auth_state = 'verifying',
                auth_reason = 'setup_boss_login_started',
                auth_evidence = $2,
                updated_at = current_timestamp
          where id = $1
          returning *`,
        [accountId, { endpoint }]
      );
      // 重新加载实例行,把账号自身的 profile 目录传给 readiness(login 隔离根本)。
      instance = await loadBrowserInstance(accountId);
      const browserReady = await ensureTocChromeReadyForAction({
        services,
        config,
        pool,
        reason: 'boss_login_start',
        endpoint,
        instance,
        windowRecoveryLockRunId: loginLockRunId
      });
      const loginUrl = 'https://www.zhipin.com/web/user/';
      let loginNavigation = browserReady ? { browserReady } : null;
      // runId 固定 toc-boss-login(扫码引导专用);账号级浏览器隔离由 readiness 的 instance
      // (profile/端点)+ 此处按账号解析的 runner(端点)共同承担。
      const runId = 'toc-boss-login';
      try {
        // 非默认账号必须命中自身实例 runner 且端点一致，任何解析失败都 fail-closed；
        // 只有默认账号允许在 manager 缺席/冷启动时回退全局 singleton。
        const accountRunner = await resolveLoginRunner(accountId, instance);
        if (!accountRunner?.bindTarget || !accountRunner?.clearBossLoginState || !accountRunner?.navigateTo) {
          throw new Error('boss_login_navigation_unavailable');
        }
        await accountRunner.bindTarget({ runId, mode: 'login' });
        await accountRunner.clearBossLoginState({ runId });
        loginNavigation = await accountRunner.navigateTo({
          runId,
          url: loginUrl,
          force: true
        });
        if (loginNavigation?.ok === false || !isBossLoginTarget({ url: loginNavigation?.url })) {
          throw new Error(`boss_login_target_mismatch:${loginNavigation?.url || 'unknown'}`);
        }
        await pool.query(
          `update browser_instances
              set status = 'idle',
                  last_seen_at = current_timestamp,
                  updated_at = current_timestamp
            where boss_account_id = $1`,
          [accountId]
        );
      } catch (cause) {
        await pool.query(
          `update boss_accounts
              set auth_state = 'login_required',
                  auth_reason = 'setup_boss_login_open_failed',
                  auth_evidence = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [accountId, { endpoint, error: cause?.message || String(cause) }]
        ).catch(() => {});
        const error = new Error('boss_login_page_open_failed');
        error.cause = cause;
        throw error;
      }
      const browser = await loadBrowserInstance(accountId);
      res.json({
        ok: true,
        accountId,
        created: createAccount,
        item: result.rows[0],
        browserInstance: browser || null,
        loginUrl,
        loginNavigation
      });
    } catch (error) {
      if (provisioningAccountId) {
        await discardProvisioningAccount(provisioningAccountId, provisioningEndpoint).catch(() => {});
      }
      next(error);
    } finally {
      if (loginLockRunId) services.taskLock?.release?.(loginLockRunId);
    }
  });

  router.get('/boss-login/status', async (req, res, next) => {
    try {
      const accountId = await resolveTargetAccountId(req);
      const boss = await pool.query('select * from boss_accounts where id = $1 limit 1', [accountId]);
      const browser = await loadBrowserInstance(accountId);
      const endpoint = endpointForInstance(browser);
      const loginStatus = await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
      res.json({
        ok: true,
        accountId,
        item: boss.rows[0] || null,
        browserInstance: browser || null,
        loginStatus
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/boss-login/finish', async (req, res, next) => {
    try {
      const accountId = await resolveTargetAccountId(req);
      const browserBefore = await loadBrowserInstance(accountId);
      const endpoint = endpointForInstance(browserBefore);
      const loginStatus = await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
      if (!loginStatus.loggedIn) {
        await pool.query(
          `update boss_accounts
              set auth_state = 'verifying',
                  auth_reason = 'boss_login_not_verified',
                  auth_evidence = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [accountId, loginStatus]
        );
        return res.status(409).json({
          error: 'boss_login_not_verified',
          message: '尚未检测到登录后的 BOSS 页面，请扫码登录完成后再继续。',
          accountId,
          loginStatus
        });
      }

      const accountBefore = (await pool.query(
        'select status, bound_identity, bound_boss_user_id from boss_accounts where id = $1 limit 1',
        [accountId]
      )).rows[0] || null;
      const guard = evaluateBossIdentityGuard(accountBefore, loginStatus, { source: 'boss_login_finish' });
      if (guard.block) {
        const changed = await pool.query(
          `update boss_accounts
              set auth_state = 'login_required',
                  auth_reason = $2,
                  auth_evidence = $3,
                  updated_at = current_timestamp
            where id = $1
            returning *`,
          [accountId, guard.reason, guard.evidence]
        );
        const message = guard.reason === 'boss_identity_unverified'
          ? '暂时无法确认当前 BOSS 登录身份，请刷新 BOSS 页面后重试；如需使用其它 BOSS，请新增招聘号。'
          : '当前浏览器登录的 BOSS 账号不是此招聘号已绑定账号，请切回原账号登录；如需使用其它 BOSS，请新增招聘号。';
        return res.status(409).json({
          error: guard.reason,
          message,
          accountId,
          item: changed.rows[0] || null,
          loginStatus
        });
      }
      // 隐私协议同意按账号落库:consent_accepted_at 首次写入后保留(coalesce),后续重登不重置。
      const result = await pool.query(
        `update boss_accounts
            set boss_login_name = coalesce($2, boss_login_name),
                display_name = coalesce($3, display_name),
                status = 'active',
                auth_state = 'active',
                auth_reason = null,
                auth_evidence = $4,
                bound_identity = coalesce(bound_identity, $5),
                bound_boss_user_id = coalesce(bound_boss_user_id, $6),
                consent_accepted_at = coalesce(consent_accepted_at, current_timestamp),
                last_login_at = current_timestamp,
                updated_at = current_timestamp
          where id = $1
          returning *`,
        // bound_boss_user_id = 绑定那一刻 BOSS 后端返回的稳定 userId,是身份漂移守卫主键;
        // bound_identity 只保留给老库/展示兜底。使用其它 BOSS 账号应新增招聘号,不能覆盖此基准。
        [
          accountId,
          req.body?.bossLoginName || null,
          req.body?.displayName || null,
          loginStatus,
          guard.liveDisplayName || null,
          bossUserIdFromLoginStatus(loginStatus) || guard.backfillBossUserId || null
        ]
      );
      await pool.query(
        `update browser_instances
            set status = 'idle',
                last_seen_at = current_timestamp,
                updated_at = current_timestamp
          where boss_account_id = $1`,
        [accountId]
      );
      const browser = await loadBrowserInstance(accountId);
      res.json({ ok: true, accountId, item: result.rows[0], browserInstance: browser || null, loginStatus });
    } catch (error) {
      next(error);
    }
  });

  // 显式确认当前 Chrome 里的 BOSS 身份:用于历史账号补绑 stable userId。
  // check-chrome 只刷新健康状态,不静默绑定无基准账号;这里必须由用户点确认后才写 bound_boss_user_id。
  router.post('/boss-login/confirm-identity', async (req, res, next) => {
    try {
      const accountId = await resolveTargetAccountId(req);
      const browserBefore = await loadBrowserInstance(accountId);
      const endpoint = endpointForInstance(browserBefore);
      const status = await checkTocChromeLive({
        services,
        config,
        pool,
        ensure: true,
        endpoint,
        instance: browserBefore
      });
      const loginStatus = status.loginStatus || await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
      if (!loginStatus?.loggedIn) {
        await pool.query(
          `update boss_accounts
              set auth_state = 'login_required',
                  auth_reason = 'boss_login_required',
                  auth_evidence = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [accountId, loginStatus || status]
        );
        return res.status(409).json({
          error: 'boss_login_required',
          message: '当前 Chrome 未检测到已登录的 BOSS 账号，请先登录后再确认绑定。',
          accountId,
          loginStatus
        });
      }

      const liveBossUserId = bossUserIdFromLoginStatus(loginStatus);
      if (!liveBossUserId) {
        await pool.query(
          `update boss_accounts
              set auth_state = 'login_required',
                  auth_reason = 'boss_identity_unverified',
                  auth_evidence = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [accountId, { ...loginStatus, source: 'boss_identity_confirm' }]
        );
        return res.status(409).json({
          error: 'boss_identity_unverified',
          message: '暂时无法读取当前 BOSS 的稳定 userId，请刷新 BOSS 页面后重试。',
          accountId,
          loginStatus
        });
      }

      const accountBefore = (await pool.query(
        'select status, bound_identity, bound_boss_user_id from boss_accounts where id = $1 limit 1',
        [accountId]
      )).rows[0] || null;
      const guard = evaluateBossIdentityGuard(accountBefore, loginStatus, { source: 'boss_identity_confirm' });
      if (guard.block) {
        const changed = await pool.query(
          `update boss_accounts
              set auth_state = 'login_required',
                  auth_reason = $2,
                  auth_evidence = $3,
                  updated_at = current_timestamp
            where id = $1
            returning *`,
          [accountId, guard.reason, guard.evidence]
        );
        return res.status(409).json({
          error: guard.reason,
          message: '当前 Chrome 登录的 BOSS 账号不是该招聘号已绑定账号，请切回原账号登录；如需使用其它 BOSS，请新增招聘号。',
          accountId,
          item: changed.rows[0] || null,
          loginStatus
        });
      }

      const result = await pool.query(
        `update boss_accounts
            set display_name = coalesce($2, display_name),
                status = 'active',
                auth_state = 'active',
                auth_reason = null,
                auth_evidence = $3,
                bound_identity = coalesce(bound_identity, $2),
                bound_boss_user_id = coalesce(bound_boss_user_id, $4),
                last_login_at = coalesce(last_login_at, current_timestamp),
                updated_at = current_timestamp
          where id = $1
          returning *`,
        [
          accountId,
          guard.liveDisplayName || loginStatus.displayName || null,
          { ...loginStatus, source: 'boss_identity_confirm' },
          liveBossUserId
        ]
      );
      const browser = await loadBrowserInstance(accountId);
      res.json({
        ok: true,
        accountId,
        item: result.rows[0] || null,
        browserInstance: browser || null,
        loginStatus,
        identityBinding: {
          bound: true,
          bossUserId: liveBossUserId,
          displayName: guard.liveDisplayName || loginStatus.displayName || null
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/boss-login/unbind', async (req, res, next) => {
    try {
      const accountId = await resolveTargetAccountId(req);
      const counts = await businessCounts(pool, accountId);
      const confirmText = String(req.body?.confirmText || '').trim();
      if (confirmText !== '重置绑定') {
        return res.status(400).json({
          error: 'confirmation_required',
          message: '请输入“重置绑定”后再继续。',
          accountId,
          counts
        });
      }
      const hasBusinessData = Number(counts.jobs || 0) > 0
        || Number(counts.candidates || 0) > 0
        || Number(counts.runs || 0) > 0
        || Number(counts.planSlots || 0) > 0;
      if (hasBusinessData) {
        return res.status(409).json({
          error: 'account_has_business_data',
          message: '该招聘号已有职位、候选人或运行记录，不能解绑后换登其它 BOSS。请新增招聘号来绑定新的 BOSS 账号，避免污染历史数据。',
          accountId,
          counts
        });
      }
      const result = await pool.query(
        `update boss_accounts
            set boss_login_name = null,
                display_name = '未绑定 BOSS 账号',
                auth_state = 'login_required',
                auth_reason = 'boss_account_unbound',
                auth_evidence = $2,
                pause_state = 'running',
                pause_started_at = null,
                pause_reason = null,
                pip_upserting_started_at = null,
                view_mode = 'normal',
                bound_identity = null,
                bound_boss_user_id = null,
                last_login_at = null,
                updated_at = current_timestamp
          where id = $1
          returning *`,
        [accountId, { reason: 'user_unbound', at: new Date().toISOString() }]
      );
      await pool.query(
        `update browser_instances
            set status = 'idle',
                current_run_id = null,
                updated_at = current_timestamp
          where boss_account_id = $1`,
        [accountId]
      );
      const browser = await loadBrowserInstance(accountId);
      res.json({
        ok: true,
        accountId,
        item: result.rows[0],
        browserInstance: browser || null,
        counts
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
