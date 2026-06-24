const path = require('node:path');
const { BossCliRunner } = require('./boss-cli-runner');

const DEFAULT_BOSS_ACCOUNT_ID = 1;

class BrowserInstanceManager {
  constructor({ pool, fallbackRunner = null, sessionDirRoot = null }) {
    this.pool = pool;
    // fallbackRunner 仅用于默认账号 #1 的冷启动兜底(browser_instances 行尚未 upsert);
    // 其它账号无实例 → 抛 no_idle_browser_instance_available,绝不复用账号 1 的 9223。
    this.fallbackRunner = fallbackRunner;
    // 各账号 CLI 会话目录根:BOSS_CLI_SESSION_DIR=<root>/<accountId>,两账号 CLI 会话不串。
    this.sessionDirRoot = sessionDirRoot || process.env.BOSS_CLI_SESSION_DIR || null;
    this._runners = new Map();
  }

  // hrAccountId 形参在 ToC 下承载 bossAccountId(沿用既有 seam)。null/非法 → 默认账号 1。
  #resolveBossAccountId(hrAccountId) {
    const n = Number(hrAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  async acquireRunner({ hrAccountId, runId } = {}) {
    return this.#acquireTocRunner({ bossAccountId: this.#resolveBossAccountId(hrAccountId), runId });
  }

  // 仅按账号解析 per-instance runner(不改 busy 状态;busy 由 launcher 的
  // repository.markBrowserBusy/releaseBrowser 按本 run 的 browser_instance_id 管)。
  // 供 run-launcher 在 source/followup/drain loop 执行时拿到对的账号 runner;
  // 账号无实例时回退默认账号 #1 的 fallbackRunner(或注入 singleton),loop 仍可串行跑。
  async resolveRunnerForAccount(bossAccountId) {
    const accountId = this.#resolveBossAccountId(bossAccountId);
    const result = await this.pool.query(
      `select id, boss_account_id, cdp_endpoint, user_data_dir, download_dir, status
         from browser_instances
        where boss_account_id = $1
        limit 1`,
      [accountId]
    );
    const instance = result.rows[0];
    if (!instance) {
      return this.fallbackRunner || null;
    }
    return this._getOrCreateRunner(instance);
  }

  async releaseInstance(instanceId) {
    if (!instanceId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'idle',
              current_run_id = null,
              updated_at = current_timestamp
        where id = $1`,
      [instanceId]
    );
  }

  async markInstanceBusy(instanceId, runId) {
    if (!instanceId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'busy',
              current_run_id = $2,
              updated_at = current_timestamp
        where id = $1`,
      [instanceId, runId]
    );
  }

  _getOrCreateRunner(instance) {
    // 缓存键按 (实例id, endpoint):account↔instance 1:1,故同账号永远复用同一 runner(同 9223),
    // 跨账号是不同 instance.id/endpoint → 各自独立 runner 进程,会话互不串。
    const key = `${instance.id}:${instance.cdp_endpoint}`;
    if (this._runners.has(key)) {
      return this._runners.get(key);
    }

    const env = {
      ...process.env,
      BOSS_CDP_ENDPOINT: instance.cdp_endpoint,
      BOSS_CLI_ENABLED: 'true'
    };

    if (instance.download_dir) {
      env.BOSS_CLI_DOWNLOAD_DIR = instance.download_dir;
    }

    // 按账号注入独立 CLI 会话目录(BOSS_CLI_SESSION_DIR=<root>/<accountId>),确保两账号
    // CLI 会话/cookie 等不串。无 root 时退化为不注入(单账号零侵入,沿用进程级默认)。
    const accountId = instance.boss_account_id;
    if (this.sessionDirRoot && accountId != null) {
      env.BOSS_CLI_SESSION_DIR = path.join(this.sessionDirRoot, String(accountId));
    }

    const runner = new BossCliRunner({ env });
    this._runners.set(key, runner);
    return runner;
  }

  async #acquireTocRunner({ bossAccountId, runId }) {
    // 按账号取浏览器实例行(account↔instance 1:1)。区分两种「拿不到空闲实例」:
    //  ① 该账号行不存在 → 仅默认账号 #1 冷启动用 fallbackRunner 兜底(bootstrap 尚未 upsert);
    //     其它账号无实例直接抛 no_idle_browser_instance_available(绝不偷连账号1的 9223)。
    //  ② 行存在但 busy(被某 run 占着)→ 拒绝并抛 browser_busy_try_later(同账号串行);
    //     跨账号各自独立行,互不阻塞。纵深兜底,呼应 launcher 的按账号锁。
    const result = await this.pool.query(
      `select id, boss_account_id, cdp_endpoint, user_data_dir, download_dir, status
         from browser_instances
        where boss_account_id = $1
        limit 1`,
      [bossAccountId]
    );
    const instance = result.rows[0];
    if (!instance) {
      if (this.fallbackRunner && bossAccountId === DEFAULT_BOSS_ACCOUNT_ID) {
        return { runner: this.fallbackRunner, instanceId: null };
      }
      throw new Error('no_idle_browser_instance_available');
    }
    if (instance.status !== 'idle' && instance.status !== 'connecting') {
      const error = new Error('browser_busy_try_later');
      error.code = 'browser_busy';
      throw error;
    }

    await this.pool.query(
      "update browser_instances set status = 'busy', current_run_id = $2, updated_at = current_timestamp where id = $1",
      [instance.id, runId || null]
    );

    return { runner: this._getOrCreateRunner(instance), instanceId: instance.id };
  }
}

module.exports = { BrowserInstanceManager };
