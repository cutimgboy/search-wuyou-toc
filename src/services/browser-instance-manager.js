const { BossCliRunner } = require('./boss-cli-runner');

class BrowserInstanceManager {
  constructor({ pool, fallbackRunner = null }) {
    this.pool = pool;
    this.fallbackRunner = fallbackRunner;
    this._runners = new Map();
  }

  async acquireRunner({ hrAccountId, runId }) {
    return this.#acquireTocRunner({ runId });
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

    const runner = new BossCliRunner({ env });
    this._runners.set(key, runner);
    return runner;
  }

  async #acquireTocRunner({ runId }) {
    // 区分两种「拿不到空闲实例」(原实现一律 fallback 到同一个 9223 = 并发偷连,放大串职位):
    //  ① id=1 行根本不存在(冷启动 bootstrap 尚未 upsert)→ fallbackRunner 兜底,否则首启 job sync 直接 no_idle;
    //  ② 行存在但 busy(被某 run 占着 9223)→ 拒绝并抛 browser_busy_try_later,不再 fallback 偷连。
    // 纵深兜底,呼应 launcher 的全局浏览器锁;调用方(job sync / peek)对该错误按可重试/跳过降级。
    const result = await this.pool.query(
      `select id, cdp_endpoint, user_data_dir, download_dir, status
         from browser_instances
        where id = 1
        limit 1`
    );
    const instance = result.rows[0];
    if (!instance) {
      if (this.fallbackRunner) {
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
