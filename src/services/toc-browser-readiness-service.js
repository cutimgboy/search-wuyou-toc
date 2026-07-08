const { ChromeLauncher } = require('./chrome-launcher');
const { cdpFetch } = require('./cdp-fetch');
const { BossCdpClient } = require('./boss-cdp-client');

const BOSS_SAFE_URL_RE = /\/safe\/|\/verify(\/|\?)|\/captcha|\/risk|_security_check(?:=|%3D)/i;

function isBossHostTarget(target = {}) {
  const raw = String(target.url || '');
  if (!raw) return false;
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    const host = parsed.hostname.toLowerCase();
    return host === 'zhipin.com' || host.endsWith('.zhipin.com');
  } catch (_) {
    return /^(https?:\/\/)?([^/?#]+\.)?zhipin\.com([/:?#]|$)/i.test(raw);
  }
}

function isBossLoginTarget(target = {}) {
  const url = String(target.url || '');
  const title = String(target.title || '');
  return /\/web\/user\/?/i.test(url)
    || /\/web\/user\//i.test(url)
    || /注册登录|登录|login/i.test(title);
}

function isBossSafetyTarget(target = {}) {
  const url = String(target.url || '');
  return isBossHostTarget(target) && BOSS_SAFE_URL_RE.test(url);
}

function isBossAutomationTarget(target = {}) {
  const url = String(target.url || '');
  if (!isBossHostTarget(target)) return false;
  if (isBossLoginTarget(target) || isBossSafetyTarget(target)) return false;
  return /\/web\/(chat|boss|geek)\//i.test(url);
}

function bossIdentityExpression() {
  return `(async () => {
    const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const cleanId = (value) => {
      const text = clean(value).replace(/^"|"$/g, '');
      return text ? text : '';
    };
    const bad = /^(|BOSS直聘|直聘|首页|职位|沟通|消息|推荐牛人|登录|注册|立即登录|我的 BOSS 账号)$/;
    const valid = (value) => {
      const text = clean(value);
      return text && text.length <= 24 && !bad.test(text) && !/[\\n\\r]/.test(text);
    };
    const pickName = (...values) => values.map(clean).find(valid) || '';
    const compact = (value) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== '' && item != null));
    const readJson = async (url) => {
      try {
        const response = await fetch(url, { credentials: 'include', cache: 'no-store' });
        if (!response.ok) return null;
        return await response.json();
      } catch (_) {
        return null;
      }
    };
    const fromChatConfig = async () => {
      const data = await readJson('/wapi/zpboss/h5/chat/config');
      const zpData = data && typeof data === 'object' ? data.zpData || {} : {};
      const userInfo = zpData.userInfo || {};
      const baseInfo = userInfo.userBaseInfo || {};
      const extra = zpData.userExtra || {};
      const brand = zpData.brand || {};
      const userId = cleanId(userInfo.userId || baseInfo.id || extra.userId);
      const displayName = pickName(userInfo.showName, userInfo.name, baseInfo.showName, baseInfo.nickName, baseInfo.name);
      const identity = compact({
        displayName,
        userId,
        userExtraId: cleanId(extra.id),
        comId: cleanId(extra.comId || baseInfo.comId),
        brandId: cleanId(extra.brandId || brand.brandId || brand.id),
        source: 'api:/wapi/zpboss/h5/chat/config'
      });
      return (identity.userId || identity.displayName || identity.comId || identity.brandId) ? identity : null;
    };
    const fromCertification = async () => {
      const data = await readJson('/wapi/certification/user/info');
      const zpData = data && typeof data === 'object' ? data.zpData || {} : {};
      const userId = cleanId(zpData.userId);
      return userId ? { userId, identity: cleanId(zpData.identity), source: 'api:/wapi/certification/user/info' } : null;
    };
    const fromJson = (value) => {
      try {
        const data = typeof value === 'string' ? JSON.parse(value) : value;
        if (!data || typeof data !== 'object') return null;
        const displayName = pickName(data.name, data.nickName, data.nickname, data.userName, data.user_name, data.displayName, data.realName);
        const userId = cleanId(data.userId || data.uid || data.id);
        if (displayName || userId) return compact({ displayName, userId, source: 'storage' });
      } catch (_) {}
      return null;
    };

    const apiIdentity = await fromChatConfig();
    if (apiIdentity?.userId || apiIdentity?.displayName) return apiIdentity;
    const certificationIdentity = await fromCertification();
    if (certificationIdentity?.userId) return certificationIdentity;

    const storageKeys = ['userInfo', 'bossUserInfo', 'boss_user_info', 'user', 'account', 'loginUser'];
    for (const store of [window.localStorage, window.sessionStorage]) {
      if (!store) continue;
      for (const key of storageKeys) {
        const found = fromJson(store.getItem(key));
        if (found) return { ...found, source: found.source + ':' + key };
      }
    }
    const selectors = [
      '.user-name', '.username', '.nick-name', '.nickname', '.boss-name', '.name-text',
      '.header-user-name', '.user-info .name', '.user-nav .name', '.nav-user .name',
      '[class*="user"] [class*="name"]', '[class*="nick"]', '[class*="avatar"] + *'
    ];
    for (const selector of selectors) {
      for (const el of Array.from(document.querySelectorAll(selector)).slice(0, 12)) {
        const style = window.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
        const text = clean(el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('alt'));
        if (valid(text)) return { displayName: text, source: 'selector:' + selector };
      }
    }
    const title = clean(document.title || '');
    const titleName = title.split(/[\-|_|｜]/).map(clean).find(valid);
    if (titleName) return { displayName: titleName, source: 'title' };
    return null;
  })()`;
}

function normalizeBossUserId(value) {
  const text = String(value ?? '').replace(/^"|"$/g, '').trim();
  return text || null;
}

function normalizeIdentityResult(result) {
  const value = result?.value ?? result?.result?.value ?? result;
  if (!value) return null;
  if (typeof value === 'string') {
    const name = value.trim();
    return name ? { displayName: name, source: 'string' } : null;
  }
  if (typeof value === 'object') {
    const displayName = String(value.displayName || value.name || '').trim();
    const userId = normalizeBossUserId(value.userId || value.bossUserId || value.uid);
    const identity = {
      ...(displayName ? { displayName } : {}),
      ...(userId ? { userId } : {}),
      ...(value.userExtraId ? { userExtraId: String(value.userExtraId).trim() } : {}),
      ...(value.comId ? { comId: String(value.comId).trim() } : {}),
      ...(value.brandId ? { brandId: String(value.brandId).trim() } : {}),
      source: value.source || 'page'
    };
    return (identity.displayName || identity.userId) ? identity : null;
  }
  return null;
}

async function readBossIdentity({ endpoint, target, evaluateCdp } = {}) {
  if (!target?.id) return null;
  if (!evaluateCdp && !target.webSocketDebuggerUrl) return null;
  const evaluator = evaluateCdp || (async ({ targetId, expression }) => {
    const client = new BossCdpClient({ endpoint });
    return client.evaluate({ targetId, expression, urlPrefix: 'https://www.zhipin.com/' });
  });
  try {
    const result = await evaluator({ targetId: target.id, expression: bossIdentityExpression() });
    return normalizeIdentityResult(result);
  } catch (_) {
    return null;
  }
}

async function readBossLoginStatus(endpoint, fetchCdp = cdpFetch, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetchCdp(`${endpoint}/json/list`, { signal: controller.signal });
    const targets = await resp.json();
    const bossTargets = (Array.isArray(targets) ? targets : [])
      .filter((target) => isBossHostTarget(target));
    const safetyTarget = bossTargets.find((target) => isBossSafetyTarget(target));
    const loggedInTarget = safetyTarget ? null : bossTargets.find((target) => isBossAutomationTarget(target));
    const loginTarget = safetyTarget ? null : bossTargets.find((target) => isBossLoginTarget(target));
    const target = safetyTarget || loggedInTarget || loginTarget || bossTargets[0] || null;
    const identity = loggedInTarget
      ? await readBossIdentity({ endpoint, target: loggedInTarget, evaluateCdp: options.evaluateCdp })
      : null;
    if (safetyTarget) {
      return {
        ok: true,
        endpoint,
        loggedIn: false,
        state: 'verifying',
        reason: 'boss_risk_verify_blocked',
        bossTargetCount: bossTargets.length,
        target: safetyTarget,
        identity: null,
        displayName: null,
        bossUserId: null
      };
    }

    return {
      ok: true,
      endpoint,
      loggedIn: Boolean(loggedInTarget),
      state: loggedInTarget ? 'active' : 'login_required',
      bossTargetCount: bossTargets.length,
      target,
      identity,
      displayName: identity?.displayName || null,
      bossUserId: identity?.userId || null
    };
  } catch (error) {
    return {
      ok: false,
      endpoint,
      loggedIn: false,
      state: 'unknown',
      bossTargetCount: 0,
      target: null,
      error: error?.message || 'cdp_status_unavailable'
    };
  } finally {
    clearTimeout(timeout);
  }
}

class TocBrowserReadinessService {
  // 按 endpoint 记录上次成功「前台恢复/最大化」的时间戳,供 ensureForeground 冷却去抖。
  #lastForegroundAtByEndpoint = new Map();

  constructor({
    pool = null,
    config = {},
    launcherFactory = (options) => new ChromeLauncher(options),
    fetchCdp = cdpFetch,
    cdpEvaluate = null,
    windowControllerFactory = ({ endpoint }) => new BossCdpClient({ endpoint }),
    accountSafetyService = null
  } = {}) {
    this.pool = pool;
    this.config = config || {};
    this.launcherFactory = launcherFactory;
    this.fetchCdp = fetchCdp;
    this.cdpEvaluate = cdpEvaluate;
    this.windowControllerFactory = windowControllerFactory;
    this.accountSafetyService = accountSafetyService || null;
    // 前台去抖:对齐网招精灵——运行期出帧保活已由 backgrounding flags(启动参数)+
    // focus emulation(Emulation.setFocusEmulationEnabled + Page.setWebLifecycleState)+
    // powerSaveBlocker 兜住,不需要每个自动化任务前都反复最大化。默认冷却 90s,冷却窗口内
    // 复用上次结果直接跳过,避免一次运行内 job_sync/source/inbox_drain/followup 密集重复
    // 最大化造成窗口抖动并覆盖用户手动布置。config 优先、env(TOC_BROWSER_FOREGROUND_COOLDOWN_MS)
    // 兜底、置 0 关闭;now 可注入便于测试。
    const cooldownRaw = this.config.foregroundCooldownMs != null
      ? this.config.foregroundCooldownMs
      : process.env.TOC_BROWSER_FOREGROUND_COOLDOWN_MS;
    const cooldownMs = Number(cooldownRaw);
    this.foregroundCooldownMs = Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : 90_000;
    this.now = typeof this.config.now === 'function' ? this.config.now : (() => Date.now());
  }

  getEndpoint(endpoint = null) {
    return endpoint || this.config.bossCdpEndpoint || 'http://127.0.0.1:9223';
  }

  // instance(整行)优先于全局 config:多账号下各账号独立 user_data_dir/download_dir/endpoint。
  // 不传 instance 时沿用全局 config(单账号零侵入)。
  buildLauncher(endpoint = null, instance = null) {
    const options = {
      cdpEndpoint: this.getEndpoint(instance?.cdp_endpoint || endpoint),
      chromePath: this.config.chromePath,
      userDataDir: instance?.user_data_dir || this.config.chromeUserDataDir,
      downloadDir: instance?.download_dir || this.config.chromeDownloadDir
    };
    if (!options.chromePath) delete options.chromePath;
    if (!options.userDataDir) delete options.userDataDir;
    if (!options.downloadDir) delete options.downloadDir;
    return this.launcherFactory(options);
  }

  async check({ endpoint = null, instance = null } = {}) {
    const targetEndpoint = this.getEndpoint(instance?.cdp_endpoint || endpoint);
    const launcher = this.buildLauncher(targetEndpoint, instance);
    const running = await launcher.isRunning();
    if (!running) {
      await this.#markBrowser('offline', targetEndpoint);
      return { ok: false, running: false, endpoint: targetEndpoint, status: 'offline' };
    }
    const loginStatus = await readBossLoginStatus(targetEndpoint, this.fetchCdp, { evaluateCdp: this.cdpEvaluate });
    await this.#persistBossAuth(loginStatus, targetEndpoint);
    await this.#markBrowser('idle', targetEndpoint, true);
    return { ok: true, running: true, endpoint: targetEndpoint, status: 'idle', loginStatus };
  }

  async ensureReady({ endpoint = null, instance = null, reason = 'manual', requireBossLogin = false, foreground = false } = {}) {
    const targetEndpoint = this.getEndpoint(instance?.cdp_endpoint || endpoint);
    const launcher = this.buildLauncher(targetEndpoint, instance);
    try {
      const result = await launcher.ensureRunning();
      const loginStatus = await readBossLoginStatus(targetEndpoint, this.fetchCdp, { evaluateCdp: this.cdpEvaluate });
      const authPersist = await this.#persistBossAuth(loginStatus, targetEndpoint);
      if (requireBossLogin && authPersist?.identityGuardBlocked) {
        await this.#markBrowser('idle', targetEndpoint, true);
        const loginError = new Error('boss_login_required');
        loginError.reason = authPersist.reason || 'boss_identity_changed';
        loginError.endpoint = targetEndpoint;
        loginError.loginStatus = { ...loginStatus, reason: loginError.reason, identityGuard: authPersist };
        throw loginError;
      }
      if (requireBossLogin && !loginStatus.loggedIn) {
        await this.#markBrowser('idle', targetEndpoint, true);
        const errorCode = loginStatus.reason === 'boss_risk_verify_blocked'
          ? 'boss_auth_blocked'
          : 'boss_login_required';
        const loginError = new Error(errorCode);
        loginError.reason = loginStatus.reason || errorCode;
        loginError.endpoint = targetEndpoint;
        loginError.loginStatus = loginStatus;
        throw loginError;
      }
      const foregroundResult = foreground
        ? await this.ensureForeground({ endpoint: targetEndpoint })
        : null;
      await this.#markBrowser('idle', targetEndpoint, true);
      return {
        ok: true,
        running: true,
        endpoint: targetEndpoint,
        status: 'idle',
        reason,
        loginStatus,
        ...(foregroundResult ? { foreground: foregroundResult } : {}),
        ...result
      };
    } catch (error) {
      if (error?.message === 'boss_login_required' || error?.message === 'boss_auth_blocked') {
        throw error;
      }
      await this.#markBrowser('offline', targetEndpoint);
      const wrapped = new Error(`browser_not_ready: ${error.message || error}`);
      wrapped.cause = error;
      wrapped.endpoint = targetEndpoint;
      throw wrapped;
    }
  }

  // 对齐网招精灵:自动化开跑前恢复/最大化浏览器,但不显式置前;这样用户用透明隐藏时
  // 不会把 0 透明度窗口抢成前台,同时避免最小化状态让 Chrome 停止出帧。该步骤
  // best-effort，失败不阻断登录态检查与后续错误上报。
  // 去抖:被动遮挡/后台节流的保活已由 backgrounding flags + focus emulation + powerSaveBlocker
  // 承担,反复最大化不额外提供保活价值,只会抖动窗口并覆盖用户手动布置。故冷却窗口内直接
  // 跳过(force=true 可绕过,给手动「显示浏览器」等强意图用)。
  async ensureForeground({ endpoint = null, instance = null, force = false } = {}) {
    const targetEndpoint = this.getEndpoint(instance?.cdp_endpoint || endpoint);
    if (!force && this.foregroundCooldownMs > 0) {
      const last = this.#lastForegroundAtByEndpoint.get(targetEndpoint);
      if (last != null) {
        const sinceMs = this.now() - last;
        // sinceMs<0 表示时钟回拨,保守地放行重做并刷新时间戳。
        if (sinceMs >= 0 && sinceMs < this.foregroundCooldownMs) {
          return { ok: true, skipped: 'foreground_cooldown', cooldownMs: this.foregroundCooldownMs, sinceMs };
        }
      }
    }
    try {
      const controller = this.windowControllerFactory({ endpoint: targetEndpoint });
      if (!controller?.setBrowserWindowState) {
        return { ok: false, skipped: 'browser_window_controller_unavailable' };
      }
      const result = await controller.setBrowserWindowState({ state: 'maximized', activate: false });
      // 仅在成功后记冷却时间戳:失败不占用冷却,下次仍会立即重试恢复。
      if (result?.ok) {
        this.#lastForegroundAtByEndpoint.set(targetEndpoint, this.now());
      }
      return result;
    } catch (error) {
      return { ok: false, error: error?.message || 'browser_window_unavailable' };
    }
  }


  // 按 endpoint 反查所属账号(browser_instances.boss_account_id ↔ boss_accounts.id 1:1),
  // 把登录态写回对应账号行,不再恒 where id=1。endpoint 查不到行(单账号默认 9223 仍命中实例1)
  // 时回退默认账号 1,保证单账号路径零行为漂移。
  async #resolveAccountIdByEndpoint(endpoint) {
    if (!this.pool?.query || !endpoint) return 1;
    try {
      const result = await this.pool.query(
        'select boss_account_id from browser_instances where cdp_endpoint = $1 limit 1',
        [endpoint]
      );
      const id = Number(result.rows[0]?.boss_account_id);
      if (Number.isInteger(id) && id > 0) return id;
    } catch (_) { /* fallthrough */ }
    return 1;
  }

  async #persistBossAuth(loginStatus, endpoint = null) {
    if (!this.pool?.query || !loginStatus) return null;
    const accountId = await this.#resolveAccountIdByEndpoint(endpoint || this.getEndpoint());
    const liveDisplayName = loginStatus.loggedIn ? (loginStatus.displayName || null) : null;
    const liveBossUserId = loginStatus.loggedIn
      ? normalizeBossUserId(loginStatus.bossUserId || loginStatus.identity?.userId)
      : null;
    try {
      // ── 身份漂移守卫 ─────────────────────────────────────────────────
      // 绑定优先使用 BOSS 后端稳定 userId(bound_boss_user_id);displayName 只作为 legacy 兜底。
      // 若同一浏览器 profile 被用户退出并换登其他 BOSS,同步职位/寻源不能把新账号数据写进旧账号。
      // 因此命中漂移时立即标 login_required + boss_identity_changed,ensureReady(requireBossLogin)
      // 会同步抛错,让本次自动化在写业务数据前终止。
      if (loginStatus.loggedIn) {
        const acc = (await this.pool.query(
          'select status, bound_identity, bound_boss_user_id from boss_accounts where id = $1 limit 1',
          [accountId]
        )).rows[0];
        const boundBossUserId = normalizeBossUserId(acc?.bound_boss_user_id);
        const boundDisplayName = acc?.bound_identity ? String(acc.bound_identity).trim().toLowerCase() : '';
        const liveDisplayKey = liveDisplayName ? String(liveDisplayName).trim().toLowerCase() : '';
        const shouldBlockByUserId = acc?.status === 'active'
          && boundBossUserId
          && (!liveBossUserId || boundBossUserId !== liveBossUserId);
        const shouldBlockByLegacyName = acc?.status === 'active'
          && !boundBossUserId
          && boundDisplayName
          && liveDisplayKey
          && boundDisplayName !== liveDisplayKey;
        const shouldBackfillBossUserId = acc?.status === 'active'
          && !boundBossUserId
          && liveBossUserId
          && (!boundDisplayName || !liveDisplayKey || boundDisplayName === liveDisplayKey);
        if (shouldBlockByUserId || shouldBlockByLegacyName) {
          const reason = shouldBlockByUserId && !liveBossUserId ? 'boss_identity_unverified' : 'boss_identity_changed';
          const evidence = {
            reason,
            expectedBossUserId: boundBossUserId || null,
            actualBossUserId: liveBossUserId || null,
            expected: acc.bound_identity || null,
            actual: liveDisplayName,
            identity: loginStatus.identity || null,
            at: new Date().toISOString()
          };
          await this.pool.query(
            `update boss_accounts
                set auth_state = 'login_required',
                    auth_reason = $2,
                    auth_evidence = $3,
                    updated_at = current_timestamp
              where id = $1`,
            [accountId, reason, evidence]
          );
          return { identityGuardBlocked: true, reason, accountId, ...evidence };
        }
        if (shouldBackfillBossUserId) {
          await this.pool.query(
            `update boss_accounts
                set bound_boss_user_id = $2,
                    bound_identity = coalesce(bound_identity, $3),
                    updated_at = current_timestamp
              where id = $1`,
            [accountId, liveBossUserId, liveDisplayName || null]
          );
        }
      }
      const nextAuthState = loginStatus.state === 'verifying' ? 'verifying' : (loginStatus.loggedIn ? 'active' : 'login_required');
      await this.pool.query(
        `update boss_accounts
            set auth_state = $1,
                auth_reason = $2,
                auth_evidence = $3,
                display_name = coalesce($4, display_name),
                updated_at = current_timestamp
          where id = $5`,
        [
          nextAuthState,
          loginStatus.reason || (loginStatus.loggedIn ? 'boss_login_verified' : 'boss_login_required'),
          loginStatus,
          loginStatus.displayName || null,
          accountId
        ]
      );
      if (nextAuthState === 'verifying' && this.accountSafetyService?.openHardGate) {
        await this.accountSafetyService.openHardGate({
          bossAccountId: accountId,
          signalClass: 'verification_required',
          source: 'browser_health',
          diagnostics: loginStatus,
          hrMessage: 'BOSS 出现安全验证，已停止该账号自动化。',
          recoveryHint: '请在 Chrome 中完成安全验证后，再人工恢复自动化。'
        }).catch(() => {});
      }
      return { identityGuardBlocked: false, accountId };
    } catch (_) {
      return null;
    }
  }

  async #markBrowser(status, endpoint, seen = false) {
    if (!this.pool?.query) return;
    try {
      // 按 endpoint 反查并写回对应账号的浏览器实例行(account↔instance 隔离),不再恒 where id=1。
      // endpoint 匹配不到行时退化为 id=1(单账号默认 9223 即实例1,零漂移)。
      await this.pool.query(
        `update browser_instances
            set status = case when status = 'busy' and $1 = 'idle' then status else $1 end,
                cdp_endpoint = $2,
                ${seen ? 'last_seen_at = current_timestamp,' : ''}
                updated_at = current_timestamp
          where cdp_endpoint = $2
             or (id = 1 and not exists (select 1 from browser_instances where cdp_endpoint = $2))`,
        [status, endpoint]
      );
    } catch (_) {
      // Browser status is diagnostic; readiness callers should not fail because
      // an older/non-TOC schema cannot persist it.
    }
  }
}

module.exports = { TocBrowserReadinessService, readBossLoginStatus, isBossLoginTarget, isBossAutomationTarget, isBossSafetyTarget, isBossHostTarget, bossIdentityExpression };
