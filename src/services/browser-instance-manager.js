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
    const result = await this.pool.query(
      `select id, cdp_endpoint, user_data_dir, download_dir, status
         from browser_instances
        where id = 1
          and status in ('idle', 'connecting')
        limit 1`
    );
    const instance = result.rows[0];
    if (!instance) {
      if (this.fallbackRunner) {
        return { runner: this.fallbackRunner, instanceId: null };
      }
      throw new Error('no_idle_browser_instance_available');
    }

    await this.pool.query(
      "update browser_instances set status = 'busy', current_run_id = $2, updated_at = current_timestamp where id = $1",
      [instance.id, runId || null]
    );

    return { runner: this._getOrCreateRunner(instance), instanceId: instance.id };
  }
}

module.exports = { BrowserInstanceManager };
