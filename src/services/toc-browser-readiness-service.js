const { ChromeLauncher } = require('./chrome-launcher');
const { cdpFetch } = require('./cdp-fetch');

function isBossLoginTarget(target = {}) {
  const url = String(target.url || '');
  const title = String(target.title || '');
  return /\/web\/user\/?/i.test(url)
    || /\/web\/user\//i.test(url)
    || /注册登录|登录|login/i.test(title);
}

function isBossAutomationTarget(target = {}) {
  const url = String(target.url || '');
  if (!/(^https?:\/\/)?([^/]+\.)?zhipin\.com\//i.test(url)) return false;
  if (isBossLoginTarget(target)) return false;
  return /\/web\/(chat|boss|geek)\//i.test(url);
}

async function readBossLoginStatus(endpoint, fetchCdp = cdpFetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetchCdp(`${endpoint}/json/list`, { signal: controller.signal });
    const targets = await resp.json();
    const bossTargets = (Array.isArray(targets) ? targets : [])
      .filter((target) => String(target.url || '').includes('zhipin.com'));
    const loggedInTarget = bossTargets.find((target) => isBossAutomationTarget(target));
    const loginTarget = bossTargets.find((target) => isBossLoginTarget(target));
    const target = loggedInTarget || loginTarget || bossTargets[0] || null;
    return {
      ok: true,
      endpoint,
      loggedIn: Boolean(loggedInTarget),
      state: loggedInTarget ? 'active' : 'login_required',
      bossTargetCount: bossTargets.length,
      target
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
  constructor({
    pool = null,
    config = {},
    launcherFactory = (options) => new ChromeLauncher(options),
    fetchCdp = cdpFetch
  } = {}) {
    this.pool = pool;
    this.config = config || {};
    this.launcherFactory = launcherFactory;
    this.fetchCdp = fetchCdp;
  }

  getEndpoint(endpoint = null) {
    return endpoint || this.config.bossCdpEndpoint || 'http://127.0.0.1:9223';
  }

  buildLauncher(endpoint = null) {
    const options = {
      cdpEndpoint: this.getEndpoint(endpoint),
      chromePath: this.config.chromePath,
      userDataDir: this.config.chromeUserDataDir,
      downloadDir: this.config.chromeDownloadDir
    };
    if (!options.chromePath) delete options.chromePath;
    if (!options.userDataDir) delete options.userDataDir;
    if (!options.downloadDir) delete options.downloadDir;
    return this.launcherFactory(options);
  }

  async check({ endpoint = null } = {}) {
    const targetEndpoint = this.getEndpoint(endpoint);
    const launcher = this.buildLauncher(targetEndpoint);
    const running = await launcher.isRunning();
    if (!running) {
      await this.#markBrowser('offline', targetEndpoint);
      return { ok: false, running: false, endpoint: targetEndpoint, status: 'offline' };
    }
    const loginStatus = await readBossLoginStatus(targetEndpoint, this.fetchCdp);
    await this.#persistBossAuth(loginStatus);
    await this.#markBrowser('idle', targetEndpoint, true);
    return { ok: true, running: true, endpoint: targetEndpoint, status: 'idle', loginStatus };
  }

  async ensureReady({ endpoint = null, reason = 'manual', requireBossLogin = false } = {}) {
    const targetEndpoint = this.getEndpoint(endpoint);
    const launcher = this.buildLauncher(targetEndpoint);
    try {
      const result = await launcher.ensureRunning();
      const loginStatus = await readBossLoginStatus(targetEndpoint, this.fetchCdp);
      await this.#persistBossAuth(loginStatus);
      if (requireBossLogin && !loginStatus.loggedIn) {
        await this.#markBrowser('idle', targetEndpoint, true);
        const loginError = new Error('boss_login_required');
        loginError.endpoint = targetEndpoint;
        loginError.loginStatus = loginStatus;
        throw loginError;
      }
      await this.#markBrowser('idle', targetEndpoint, true);
      return {
        ok: true,
        running: true,
        endpoint: targetEndpoint,
        status: 'idle',
        reason,
        loginStatus,
        ...result
      };
    } catch (error) {
      if (error?.message === 'boss_login_required') {
        throw error;
      }
      await this.#markBrowser('offline', targetEndpoint);
      const wrapped = new Error(`browser_not_ready: ${error.message || error}`);
      wrapped.cause = error;
      wrapped.endpoint = targetEndpoint;
      throw wrapped;
    }
  }


  async #persistBossAuth(loginStatus) {
    if (!this.pool?.query || !loginStatus) return;
    try {
      await this.pool.query(
        `update boss_accounts
            set auth_state = $1,
                auth_reason = $2,
                auth_evidence = $3,
                updated_at = current_timestamp
          where id = 1`,
        [
          loginStatus.loggedIn ? 'active' : 'login_required',
          loginStatus.loggedIn ? 'boss_login_verified' : 'boss_login_required',
          loginStatus
        ]
      );
    } catch (_) {}
  }

  async #markBrowser(status, endpoint, seen = false) {
    if (!this.pool?.query) return;
    try {
      await this.pool.query(
        `update browser_instances
            set status = case when status = 'busy' and $1 = 'idle' then status else $1 end,
                cdp_endpoint = $2,
                ${seen ? 'last_seen_at = current_timestamp,' : ''}
                updated_at = current_timestamp
          where id = 1`,
        [status, endpoint]
      );
    } catch (_) {
      // Browser status is diagnostic; readiness callers should not fail because
      // an older/non-TOC schema cannot persist it.
    }
  }
}

module.exports = { TocBrowserReadinessService, readBossLoginStatus, isBossLoginTarget, isBossAutomationTarget };
