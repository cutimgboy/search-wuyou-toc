const { ChromeLauncher } = require('./chrome-launcher');
const { cdpFetch } = require('./cdp-fetch');
const { BossCdpClient } = require('./boss-cdp-client');
const { getNativeAutomationClient } = require('./native-automation-client');
const {
  normalizeBossUserId,
  evaluateBossIdentityGuard
} = require('./boss-identity-guard');

const BOSS_SAFE_URL_RE = /\/safe\/|\/verify(\/|\?)|\/captcha|\/risk|_security_check(?:=|%3D)/i;

function browserDisplayLogSnapshot(display = {}) {
  return {
    windowState: display.windowState ?? null,
    bounds: display.bounds ?? null,
    screenWidth: display.screenWidth ?? null,
    screenHeight: display.screenHeight ?? null,
    availWidth: display.availWidth ?? null,
    availHeight: display.availHeight ?? null,
    outerWidth: display.outerWidth ?? null,
    outerHeight: display.outerHeight ?? null,
    innerWidth: display.innerWidth ?? null,
    innerHeight: display.innerHeight ?? null,
    devicePixelRatio: display.devicePixelRatio ?? null,
    visualViewportScale: display.visualViewportScale ?? null,
    visibilityState: display.visibilityState ?? null,
    bossPageCount: Number(display.bossPageCount || 0)
  };
}

function browserDisplayWarnings(display = {}, { expectDeviceScaleFactorOne = false } = {}) {
  const warnings = [];
  const dpr = display.devicePixelRatio == null ? Number.NaN : Number(display.devicePixelRatio);
  const visualScale = display.visualViewportScale == null ? Number.NaN : Number(display.visualViewportScale);
  if (expectDeviceScaleFactorOne && Number.isFinite(dpr) && Math.abs(dpr - 1) > 0.05) {
    warnings.push('device_scale_factor_unexpected');
  }
  if (Number.isFinite(visualScale) && Math.abs(visualScale - 1) > 0.01) {
    warnings.push('visual_viewport_scaled');
  }
  if (display.windowState && display.windowState !== 'maximized') {
    warnings.push('browser_window_not_maximized');
  }
  if (display.visibilityState === 'hidden') {
    warnings.push('browser_page_hidden');
  }
  if ((Number(display.innerWidth) > 0 && Number(display.innerWidth) < 1200)
    || (Number(display.innerHeight) > 0 && Number(display.innerHeight) < 640)) {
    warnings.push('browser_viewport_too_small');
  }
  if (Number(display.bossPageCount) > 1) {
    warnings.push('duplicate_boss_pages');
  }
  return warnings;
}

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

    const mergeIdentity = (base, withUserId) => {
      if (!base) return withUserId;
      return compact({
        ...base,
        ...withUserId,
        displayName: base.displayName || withUserId.displayName || '',
        source: base.source + '+' + withUserId.source
      });
    };
    const apiIdentity = await fromChatConfig();
    if (apiIdentity?.userId) return apiIdentity;
    let fallbackIdentity = apiIdentity?.displayName ? apiIdentity : null;
    const certificationIdentity = await fromCertification();
    if (certificationIdentity?.userId) return mergeIdentity(fallbackIdentity, certificationIdentity);

    const storageKeys = ['userInfo', 'bossUserInfo', 'boss_user_info', 'user', 'account', 'loginUser'];
    for (const store of [window.localStorage, window.sessionStorage]) {
      if (!store) continue;
      for (const key of storageKeys) {
        const found = fromJson(store.getItem(key));
        if (!found) continue;
        const identity = { ...found, source: found.source + ':' + key };
        if (identity.userId) return mergeIdentity(fallbackIdentity, identity);
        if (!fallbackIdentity && identity.displayName) fallbackIdentity = identity;
      }
    }
    if (fallbackIdentity) return fallbackIdentity;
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
  #lastDisplaySignatureByEndpoint = new Map();
  #displayProbesByEndpoint = new Map();
  #recoveredWindowEndpoints = new Set();

  constructor({
    pool = null,
    config = {},
    launcherFactory = (options) => new ChromeLauncher(options),
    fetchCdp = cdpFetch,
    cdpEvaluate = null,
    windowControllerFactory = ({ endpoint }) => new BossCdpClient({ endpoint }),
    accountSafetyService = null,
    taskLock = null,
    nativeAutomationClient = getNativeAutomationClient(),
    logger = console
  } = {}) {
    this.pool = pool;
    this.config = config || {};
    this.launcherFactory = launcherFactory;
    this.fetchCdp = fetchCdp;
    this.cdpEvaluate = cdpEvaluate;
    this.windowControllerFactory = windowControllerFactory;
    this.accountSafetyService = accountSafetyService || null;
    this.taskLock = taskLock || null;
    this.nativeAutomationClient = nativeAutomationClient || null;
    this.logger = logger || console;
    this.expectDeviceScaleFactorOne = this.config.expectDeviceScaleFactorOne != null
      ? this.config.expectDeviceScaleFactorOne === true
      : process.platform === 'win32' && !/^(0|false|no|off)$/i.test(
        String(process.env.TOC_CHROME_FORCE_DEVICE_SCALE_FACTOR || '1').trim()
      );
    const displayProbeTimeoutMs = Number(this.config.displayProbeTimeoutMs ?? 2500);
    this.displayProbeTimeoutMs = Number.isFinite(displayProbeTimeoutMs) && displayProbeTimeoutMs > 0
      ? displayProbeTimeoutMs
      : 2500;
    // 前台去抖:运行期出帧保活由 backgrounding flags(启动参数)+focus emulation+
    // powerSaveBlocker 兜住,不需要每个任务都盲目最大化。默认每个后端生命周期、每个 endpoint
    // 只主动最大化一次；后续任务只采集轻量显示快照，确认窗口真的变成 non-maximized 时才修复，
    // 避免无意义抖动，同时不放任用户误缩放窗口破坏 BOSS 响应式布局。显式 config/env
    // (TOC_BROWSER_FOREGROUND_COOLDOWN_MS) 可恢复按毫秒冷却;置 0 关闭;now 可注入便于测试。
    const cooldownRaw = this.config.foregroundCooldownMs != null
      ? this.config.foregroundCooldownMs
      : process.env.TOC_BROWSER_FOREGROUND_COOLDOWN_MS;
    const cooldownMs = Number(cooldownRaw);
    this.foregroundCooldownMs = cooldownRaw != null && String(cooldownRaw).trim() !== '' && Number.isFinite(cooldownMs) && cooldownMs >= 0
      ? cooldownMs
      : null;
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

  async #canRecoverWindowInteraction(endpoint, { windowRecoveryLockRunId = null } = {}) {
    if (!this.pool?.query || !this.taskLock?.isBusy) return false;
    try {
      const result = await this.pool.query(
        `select bi.status,
                bi.current_run_id,
                bi.boss_account_id,
                (select count(*)
                   from sourcing_runs sr
                  where (sr.browser_instance_id = bi.id or sr.boss_account_id = bi.boss_account_id)
                    and sr.status in ('pending', 'running')) as active_run_count
           from browser_instances bi
          where bi.cdp_endpoint = $1
          limit 1`,
        [endpoint]
      );
      const state = result.rows[0];
      if (!state) return false;
      const lockKey = { bossAccountId: state.boss_account_id };
      const lockBusy = this.taskLock.isBusy(lockKey);
      const lockHolder = lockBusy && windowRecoveryLockRunId && this.taskLock.getHolder
        ? this.taskLock.getHolder(lockKey)
        : null;
      const callerOwnsLock = lockHolder?.runId === windowRecoveryLockRunId;
      return state.status !== 'busy'
        && state.current_run_id == null
        && Number(state.active_run_count || 0) === 0
        && (!lockBusy || callerOwnsLock);
    } catch (_) {
      return false;
    }
  }

  async ensureReady({
    endpoint = null,
    instance = null,
    reason = 'manual',
    requireBossLogin = false,
    foreground = false,
    windowRecoveryLockRunId = null
  } = {}) {
    const targetEndpoint = this.getEndpoint(instance?.cdp_endpoint || endpoint);
    const launcher = this.buildLauncher(targetEndpoint, instance);
    try {
      const result = await launcher.ensureRunning();
      let windowRecovery = null;
      if (!this.#recoveredWindowEndpoints.has(targetEndpoint)
        && this.nativeAutomationClient?.recoverWindowInteraction
        && this.nativeAutomationClient.configured !== false) {
        if (!(await this.#canRecoverWindowInteraction(targetEndpoint, { windowRecoveryLockRunId }))) {
          windowRecovery = {
            ok: true,
            recovered: false,
            skipped: 'persistent_browser_ownership_uncertain'
          };
        } else {
          try {
            windowRecovery = await this.nativeAutomationClient.recoverWindowInteraction({ endpoint: targetEndpoint });
            if (windowRecovery?.ok !== false) this.#recoveredWindowEndpoints.add(targetEndpoint);
          } catch (error) {
            windowRecovery = {
              ok: false,
              recovered: false,
              error: error?.message || 'browser_window_recovery_failed',
              ...(error?.code ? { code: error.code } : {})
            };
            if (error?.code !== 'window_recovery_busy') {
              this.logger.warn?.(`[browser-display] ${targetEndpoint} window recovery failed: ${windowRecovery.error}`);
            }
          }
        }
      }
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
        ...(windowRecovery ? { windowRecovery } : {}),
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
  // 去抖:冷却窗口内不盲目重复最大化，但仍读取显示快照；只有原生 windowState 明确不是
  // maximized 时才绕过冷却修复。force=true 给手动「显示浏览器」等强意图使用。
  async #withDisplayProbe(controller, targetEndpoint, result) {
    if (!controller?.getBrowserDisplayState) return result;
    if (this.#displayProbesByEndpoint.has(targetEndpoint)) {
      return { ...result, displayError: 'browser_display_probe_in_flight' };
    }
    let probePromise;
    probePromise = Promise.resolve()
      .then(() => controller.getBrowserDisplayState({ timeoutMs: this.displayProbeTimeoutMs }))
      .finally(() => {
        if (this.#displayProbesByEndpoint.get(targetEndpoint) === probePromise) {
          this.#displayProbesByEndpoint.delete(targetEndpoint);
        }
      });
    this.#displayProbesByEndpoint.set(targetEndpoint, probePromise);
    let timeoutHandle = null;
    try {
      const display = await Promise.race([
        probePromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error('browser_display_probe_timeout')),
            this.displayProbeTimeoutMs
          );
        })
      ]);
      const displayWarnings = browserDisplayWarnings(display, {
        expectDeviceScaleFactorOne: this.expectDeviceScaleFactorOne
      });
      const displayLogSnapshot = browserDisplayLogSnapshot(display);
      const displaySignature = JSON.stringify(displayLogSnapshot);
      if (this.#lastDisplaySignatureByEndpoint.get(targetEndpoint) !== displaySignature) {
        this.#lastDisplaySignatureByEndpoint.set(targetEndpoint, displaySignature);
        this.logger.info?.(`[browser-display] ${targetEndpoint} snapshot ${displaySignature}`);
      }
      if (displayWarnings.length) {
        this.logger.warn?.(`[browser-display] ${targetEndpoint} ${displayWarnings.join(',')} ${displaySignature}`);
      }
      return { ...result, display, displayWarnings };
    } catch (error) {
      return { ...result, displayError: error?.message || 'browser_display_probe_failed' };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async #probeSkippedOrRepair(controller, targetEndpoint, skippedResult) {
    const probed = await this.#withDisplayProbe(controller, targetEndpoint, skippedResult);
    const previousState = probed?.display?.windowState;
    if (!previousState || previousState === 'maximized' || !controller?.setBrowserWindowState) {
      return probed;
    }
    const repaired = await controller.setBrowserWindowState({ state: 'maximized', activate: false });
    if (repaired?.ok) {
      this.#lastForegroundAtByEndpoint.set(targetEndpoint, this.now());
    }
    return this.#withDisplayProbe(controller, targetEndpoint, {
      ...repaired,
      repairedFrom: previousState,
      priorSkip: skippedResult.skipped
    });
  }

  async ensureForeground({ endpoint = null, instance = null, force = false } = {}) {
    const targetEndpoint = this.getEndpoint(instance?.cdp_endpoint || endpoint);
    try {
      const controller = this.windowControllerFactory({ endpoint: targetEndpoint });
      if (!controller?.setBrowserWindowState) {
        return { ok: false, skipped: 'browser_window_controller_unavailable' };
      }
      if (!force) {
        const last = this.#lastForegroundAtByEndpoint.get(targetEndpoint);
        if (last != null) {
          const sinceMs = this.now() - last;
          if (this.foregroundCooldownMs == null) {
            return this.#probeSkippedOrRepair(controller, targetEndpoint, {
              ok: true,
              skipped: 'foreground_once_per_process',
              sinceMs
            });
          }
          if (this.foregroundCooldownMs > 0 && sinceMs >= 0 && sinceMs < this.foregroundCooldownMs) {
            return this.#probeSkippedOrRepair(controller, targetEndpoint, {
              ok: true,
              skipped: 'foreground_cooldown',
              cooldownMs: this.foregroundCooldownMs,
              sinceMs
            });
          }
        }
      }
      const result = await controller.setBrowserWindowState({ state: 'maximized', activate: false });
      // 仅在成功后记冷却时间戳:失败不占用冷却,下次仍会立即重试恢复。
      if (result?.ok) {
        this.#lastForegroundAtByEndpoint.set(targetEndpoint, this.now());
      }
      return this.#withDisplayProbe(controller, targetEndpoint, result);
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
    try {
      // ── 身份漂移守卫 ─────────────────────────────────────────────────
      // 绑定优先使用 BOSS 后端稳定 userId(bound_boss_user_id);displayName 只作为 legacy 兜底。
      // 若同一浏览器 profile 被用户退出并换登其他 BOSS,同步职位/寻源不能把新账号数据写进旧账号。
      // 因此命中漂移时立即标 login_required,ensureReady(requireBossLogin) 会同步抛错。
      if (loginStatus.loggedIn) {
        const acc = (await this.pool.query(
          'select status, bound_identity, bound_boss_user_id from boss_accounts where id = $1 limit 1',
          [accountId]
        )).rows[0];
        const guard = evaluateBossIdentityGuard(acc, loginStatus, { source: 'browser_health' });
        if (guard.block) {
          await this.pool.query(
            `update boss_accounts
                set auth_state = 'login_required',
                    auth_reason = $2,
                    auth_evidence = $3,
                    updated_at = current_timestamp
              where id = $1`,
            [accountId, guard.reason, guard.evidence]
          );
          return { identityGuardBlocked: true, accountId, ...guard.evidence };
        }
        if (guard.backfillBossUserId) {
          await this.pool.query(
            `update boss_accounts
                set bound_boss_user_id = coalesce(bound_boss_user_id, $2),
                    bound_identity = coalesce(bound_identity, $3),
                    updated_at = current_timestamp
              where id = $1`,
            [accountId, guard.backfillBossUserId, guard.backfillDisplayName || null]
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
