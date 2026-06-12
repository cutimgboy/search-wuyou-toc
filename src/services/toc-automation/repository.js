class TocAutomationRepository {
  constructor({ pool, isSqlite }) {
    this.pool = pool;
    this.isSqlite = isSqlite;
  }

  async findFirstOpenJob() {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name
         from jobs
        where status not in ('closed', 'offline')
        order by updated_at desc, id desc
        limit 1`
    );
    return result.rows[0] || null;
  }

  async findJobByKey(jobKey) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
         from jobs
        where job_key = $1
        limit 1`,
      [jobKey]
    );
    return result.rows[0] || null;
  }

  async findJobById(jobId) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
         from jobs
        where id = $1
        limit 1`,
      [jobId]
    );
    return result.rows[0] || null;
  }

  async findActiveRun() {
    const result = await this.pool.query(
      `select id
         from sourcing_runs
        where status in ('pending', 'running')
        order by id desc
        limit 1`
    );
    return result.rows[0] || null;
  }

  async findSlotRunForDate(slotId, runDate) {
    const result = await this.pool.query(
      `select id, status, snapshot
         from plan_slot_runs
        where slot_id = $1 and run_date = $2
        order by id desc
        limit 1`,
      [slotId, runDate]
    );
    return result.rows[0] || null;
  }

  async findSlotRunById(slotRunId) {
    const result = await this.pool.query(
      `select id, status, snapshot from plan_slot_runs where id = $1 limit 1`,
      [slotRunId]
    );
    return result.rows[0] || null;
  }

  async insertSlotRun({ slotId, planId, runDate, snapshot, startedAt }) {
    const inserted = await this.pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, is_terminal, status, snapshot, started_at)
       values ($1, $2, $3, 0, 'running', $4, $5)
       returning *`,
      [slotId, planId, runDate, snapshot, startedAt]
    );
    return inserted.rows[0];
  }

  // 跨日兜底:进程在 slot 执行中退出/崩溃时,plan_slot_run 永远停在 'running',
  // 次日打开 App 仍显示「执行中」。把所有早于今天的 running run 收尾。
  async closeStaleSlotRunsBefore(runDate) {
    if (!runDate) return 0;
    const result = await this.pool.query(
      `update plan_slot_runs
          set status = 'completed',
              finished_at = coalesce(finished_at, current_timestamp),
              updated_at = current_timestamp
        where status = 'running'
          and run_date < $1`,
      [runDate]
    );
    return Number(result.rowCount || 0);
  }

  async updateSlotRun({ slotRunId, status, snapshot }) {
    await this.pool.query(
      `update plan_slot_runs
          set status = $2,
              snapshot = $3,
              finished_at = case
                when $2 in ('completed', 'skipped', 'aborted') then current_timestamp
                else finished_at
              end,
              updated_at = current_timestamp
        where id = $1`,
      [slotRunId, status, snapshot]
    );
  }

  async markBrowserBusy(runId) {
    if (!this.isSqlite || !runId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'busy',
              current_run_id = $1,
              updated_at = current_timestamp
        where id = 1`,
      [runId]
    );
  }

  async releaseBrowser(runId) {
    if (!this.isSqlite || !runId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'idle',
              current_run_id = null,
              last_seen_at = current_timestamp,
              updated_at = current_timestamp
        where id = 1
          and current_run_id = $1`,
      [runId]
    );
  }

  // inbox_drain context:跨该(单)账号所有 active job 预取 job 行(供 buildInboxDrainMaps)。
  // SQLite 友好:status not in (...) + safeJson(sourcing_customization 读回是 JSON 字符串);
  // 严禁照搬 dispatcher #runInboxDrain 的 PG SQL(now()/@>/any($1::bigint[])/hr_account 维度)。
  async listActiveJobsForDrain() {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, sourcing_customization
         from jobs
        where status not in ('closed', 'offline')`
    );
    return result.rows || [];
  }
}

module.exports = { TocAutomationRepository };
