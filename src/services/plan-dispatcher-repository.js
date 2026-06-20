// PlanDispatcherRepository — PlanDispatcherService 的数据访问层
//
// 把 dispatcher 中「方法体即一条 pool.query + 行映射」的纯数据访问从状态机
// 编排逻辑里分离出来。每个方法持有的 SQL / 参数顺序 / 返回形状与原 service 私有
// 方法逐字一致(零行为变更);service 侧保留同名私有 `#` 包装方法,方法体改为
// 委托到本仓储,故所有调用点 `this.#xxx(...)` 一行未动。
//
// 约定:
//  - 仓储方法一律不吞错(原样 throw);fail-soft / idempotent 守卫留在 service
//    调用点(如 #fetchWorkConfig 的 try/catch 回退、各 update 点的 /* ignore */)。
//  - fetchWorkConfigRow 只返回 RAW row;normalizeWorkConfigRow 后处理与 fail-soft
//    语义留在 service,避免泄漏到数据层。
//  - 所有 SQL 为 PG 方言(now()/current_date/any($1::bigint[])),与原文件一致;
//    dispatcher 的方言收敛属后续 Tier C,不在本次分层范围。

class PlanDispatcherRepository {
  constructor({ pool }) {
    this.pool = pool;
  }

  async listHrAccountsWithActivePlan() {
    const result = await this.pool.query(
      `select distinct p.hr_account_id
         from recruitment_plans p
        where p.status = 'active'
          and exists (select 1 from plan_slots s where s.plan_id = p.id)`
    );
    return result.rows.map((r) => Number(r.hr_account_id)).filter(Boolean);
  }

  async findBossAccountForHr(hrAccountId) {
    const result = await this.pool.query(
      `select id from boss_accounts
        where hr_account_id = $1 and status = 'active'
        order by id asc limit 1`,
      [hrAccountId]
    );
    return result.rows[0]?.id || null;
  }

  // 只返回 RAW row(缺失为 undefined);normalizeWorkConfigRow + fail-soft 留在 service。
  async fetchWorkConfigRow(hrAccountId) {
    const result = await this.pool.query(
      `select work_windows, work_windows_by_dow, enabled
         from hr_account_work_config
        where hr_account_id = $1 limit 1`,
      [hrAccountId]
    );
    return result.rows[0];
  }

  async findTodaySlotRun(slotId) {
    const result = await this.pool.query(
      `select * from plan_slot_runs
        where slot_id = $1
          and run_date = current_date
        order by id desc limit 1`,
      [slotId]
    );
    return result.rows[0] || null;
  }

  async findJobKey(jobId) {
    const result = await this.pool.query(
      `select job_key from jobs where id = $1 limit 1`,
      [jobId]
    );
    return result.rows[0]?.job_key || null;
  }

  async getJobSourcingCustomization(jobId) {
    if (!jobId) return null;
    const result = await this.pool.query(
      'select sourcing_customization from jobs where id = $1 limit 1',
      [jobId]
    );
    const value = result.rows[0]?.sourcing_customization;
    return value && typeof value === 'object' ? value : null;
  }

  async listHrActiveJobs(hrAccountId) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, sourcing_customization
         from jobs
        where hr_account_id = $1 and status = 'open'
        order by id asc`,
      [hrAccountId]
    );
    return result.rows || [];
  }

  async updateSlotRunSnapshot(slotRunId, nextSnapshot) {
    await this.pool.query(
      `update plan_slot_runs set snapshot = $2, updated_at = now() where id = $1`,
      [slotRunId, nextSnapshot]
    );
  }

  async markSlotRunCompleted(slotRunId) {
    await this.pool.query(
      `update plan_slot_runs
          set status = 'completed', finished_at = now(), updated_at = now()
        where id = $1`,
      [slotRunId]
    );
  }

  async fetchActiveRunsForSlot(slotRunId) {
    if (!slotRunId) return [];
    const result = await this.pool.query(
      `select id, status, mode, job_id
       from sourcing_runs
       where plan_slot_run_id = $1
         and status in ('pending', 'running')
       order by id desc`,
      [slotRunId]
    );
    return (result.rows || []).map((row) => ({
      id: Number(row.id),
      status: row.status,
      mode: row.mode,
      job_id: row.job_id == null ? null : Number(row.job_id)
    }));
  }

  async fetchRunStatuses(runIds) {
    if (!runIds || runIds.length === 0) return new Map();
    const result = await this.pool.query(
      `select id, status from sourcing_runs where id = any($1::bigint[])`,
      [runIds]
    );
    return new Map((result.rows || []).map((row) => [Number(row.id), row.status]));
  }
}

module.exports = { PlanDispatcherRepository };
