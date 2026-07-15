const { safeJson, sqliteShanghaiDateExpr } = require('./helpers');

function sqliteDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

class TocAutomationRepository {
  constructor({ pool }) {
    this.pool = pool;
  }

  async findFirstOpenJob(bossAccountId = null) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name
         from jobs
        where status in ('open', 'online', 'active')
          and (boss_account_id = $1 or $1 is null)
        order by updated_at desc, id desc
        limit 1`,
      [bossAccountId == null ? null : Number(bossAccountId)]
    );
    return result.rows[0] || null;
  }

  async findJobByKey(jobKey, bossAccountId = null) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
         from jobs
        where job_key = $1
          and status in ('open', 'online', 'active')
          and (boss_account_id = $2 or $2 is null)
        limit 1`,
      [jobKey, bossAccountId == null ? null : Number(bossAccountId)]
    );
    return result.rows[0] || null;
  }

  async findJobById(jobId) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
         from jobs
        where id = $1
          and status in ('open', 'online', 'active')
        limit 1`,
      [jobId]
    );
    return result.rows[0] || null;
  }

  // 上面三个选岗查询只认 BOSS「开放中」。报错时需区分「没同步过职位(job_not_found)」
  // 与「有职位但不在开放中(job_not_open)」,下面两个不分状态的探针只供此判别用,不做选岗。
  async hasAnyJob(bossAccountId = null) {
    const result = await this.pool.query(
      `select id
         from jobs
        where (boss_account_id = $1 or $1 is null)
        limit 1`,
      [bossAccountId == null ? null : Number(bossAccountId)]
    );
    return Boolean(result.rows[0]);
  }

  async findAnyJobByKey(jobKey, bossAccountId = null) {
    const result = await this.pool.query(
      `select id, job_key, status
         from jobs
        where job_key = $1
          and (boss_account_id = $2 or $2 is null)
        limit 1`,
      [jobKey, bossAccountId == null ? null : Number(bossAccountId)]
    );
    return result.rows[0] || null;
  }

  // bossAccountId 可选:传入则按账号过滤(账号级并发下"本账号是否有活跃 run"),
  // 缺省全库(单账号/向后兼容)。account↔instance 隔离后,跨账号活跃 run 互不阻塞。
  async findActiveRun(bossAccountId = null) {
    const accountId = Number(bossAccountId);
    const byAccount = Number.isInteger(accountId) && accountId > 0;
    const result = await this.pool.query(
      `select id
         from sourcing_runs
        where status in ('pending', 'running')
          ${byAccount ? 'and boss_account_id = $1' : ''}
        order by id desc
        limit 1`,
      byAccount ? [accountId] : []
    );
    return result.rows[0] || null;
  }

  async listActiveRuns({ bossAccountId = null } = {}) {
    const accountId = Number(bossAccountId);
    const byAccount = Number.isInteger(accountId) && accountId > 0;
    const result = await this.pool.query(
      `select id, boss_account_id, status, mode, plan_slot_run_id
         from sourcing_runs
        where status in ('pending', 'running')
          ${byAccount ? 'and boss_account_id = $1' : ''}
        order by id asc`,
      byAccount ? [accountId] : []
    );
    return result.rows || [];
  }

  async listStaleActiveRuns({ now, staleMs, bossAccountId = null }) {
    const effectiveStaleMs = Number(staleMs);
    if (!Number.isFinite(effectiveStaleMs) || effectiveStaleMs <= 0) return [];
    const cutoff = sqliteDateTime(new Date(now.getTime() - effectiveStaleMs));
    if (!cutoff) return [];
    const accountId = Number(bossAccountId);
    const byAccount = Number.isInteger(accountId) && accountId > 0;
    const result = await this.pool.query(
      `select id, boss_account_id, status, mode, plan_slot_run_id
         from sourcing_runs
        where status in ('pending', 'running')
          and datetime(coalesce(updated_at, started_at, created_at)) <= datetime($1)
          ${byAccount ? 'and boss_account_id = $2' : ''}
        order by id asc`,
      byAccount ? [cutoff, accountId] : [cutoff]
    );
    return result.rows || [];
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
  async closeStaleSlotRunsBefore(runDate, bossAccountId = null) {
    if (!runDate) return 0;
    const accountId = Number(bossAccountId);
    const byAccount = Number.isInteger(accountId) && accountId > 0;
    // plan_slot_runs 无账号列,经 plan_id → recruitment_plans.boss_account_id 过滤(账号级收尾)。
    const result = await this.pool.query(
      `update plan_slot_runs
          set status = 'completed',
              finished_at = coalesce(finished_at, current_timestamp),
              updated_at = current_timestamp
        where status = 'running'
          and run_date < $1
          ${byAccount ? `and plan_id in (select id from recruitment_plans where boss_account_id = $2)` : ''}`,
      byAccount ? [runDate, accountId] : [runDate]
    );
    return Number(result.rowCount || 0);
  }

  async updateSlotRun({ slotRunId, status, snapshot }) {
    const row = await this.pool.query(
      'select plan_id, run_date from plan_slot_runs where id = $1 limit 1',
      [slotRunId]
    );
    const greetedCount = row.rows[0]
      ? await this.ledgerGreetCountForPlan(row.rows[0].plan_id, row.rows[0].run_date)
      : 0;
    await this.pool.query(
      `update plan_slot_runs
          set status = $2,
              snapshot = $3,
              greeted_count = $4,
              finished_at = case
                when $2 in ('completed', 'skipped', 'aborted') then current_timestamp
                else finished_at
              end,
              updated_at = current_timestamp
        where id = $1`,
      [slotRunId, status, snapshot, greetedCount]
    );
  }

  // 撞上 BOSS 账号级权益墙(查看/沟通/下载)后,把 source 寻源停摆写进 plan.metadata。
  // tick 在 blockedUntil(次日零点)前跳过 source slot,过期自动放行。读-改-写 merge,
  // 只动 sourceQuotaBlock 一个键,不碰其它 metadata 字段。
  async setSourceQuotaBlock(planId, { blockedUntil, reason } = {}) {
    if (!planId || !blockedUntil) return;
    const row = await this.pool.query(
      `select metadata from recruitment_plans where id = $1 limit 1`,
      [planId]
    );
    const metadata = safeJson(row.rows[0]?.metadata, {});
    metadata.sourceQuotaBlock = {
      blockedUntil,
      reason: reason || 'boss_chat_quota_exhausted',
      updatedAt: new Date().toISOString()
    };
    await this.pool.query(
      `update recruitment_plans
          set metadata = $1,
              updated_at = current_timestamp
        where id = $2`,
      [JSON.stringify(metadata), planId]
    );
  }

  // 解除 source 配额停摆(当天生效路径):每日总闸 daily_total_cap_reached 在用户当天
  // 上调每日上限后由 #effectiveSourceQuotaBlock 立即解除;BOSS 权益墙不走这里,
  // 到 blockedUntil 自动失效。读-改-写只删 sourceQuotaBlock 一个键,不碰其它 metadata。
  async clearSourceQuotaBlock(planId) {
    if (!planId) return;
    const row = await this.pool.query(
      `select metadata from recruitment_plans where id = $1 limit 1`,
      [planId]
    );
    const metadata = safeJson(row.rows[0]?.metadata, {});
    if (!metadata.sourceQuotaBlock) return;
    delete metadata.sourceQuotaBlock;
    await this.pool.query(
      `update recruitment_plans
          set metadata = $1,
              updated_at = current_timestamp
        where id = $2`,
      [JSON.stringify(metadata), planId]
    );
  }

  // 读 source 配额停摆状态(给手动「立即寻源」gate 用)。返回 {blockedUntil,reason} 或 null。
  // tick 的 gate 直接用已加载的 plan.metadata,不走这里,避免重复查询。
  async getSourceQuotaBlock(planId) {
    if (!planId) return null;
    const row = await this.pool.query(
      `select metadata from recruitment_plans where id = $1 limit 1`,
      [planId]
    );
    const block = safeJson(row.rows[0]?.metadata, {}).sourceQuotaBlock;
    return block && block.blockedUntil ? block : null;
  }

  // 撞上 BOSS 登录失效 / 安全验证后,把账号级自动化停摆写进 plan.metadata.authBlock。
  // 与 sourceQuotaBlock 并列但语义更强:tick 入口整体拦截 source / followup / periodic drain。
  async setAuthBlock(planId, { blockedUntil, reason } = {}) {
    if (!planId || !blockedUntil) return;
    const row = await this.pool.query(
      `select metadata from recruitment_plans where id = $1 limit 1`,
      [planId]
    );
    const metadata = safeJson(row.rows[0]?.metadata, {});
    metadata.authBlock = {
      blockedUntil,
      reason: reason || 'boss_risk_verify_blocked',
      updatedAt: new Date().toISOString()
    };
    await this.pool.query(
      `update recruitment_plans
          set metadata = $1,
              updated_at = current_timestamp
        where id = $2`,
      [JSON.stringify(metadata), planId]
    );
  }

  async getAuthBlock(planId) {
    if (!planId) return null;
    const row = await this.pool.query(
      `select metadata from recruitment_plans where id = $1 limit 1`,
      [planId]
    );
    const block = safeJson(row.rows[0]?.metadata, {}).authBlock;
    return block && block.blockedUntil ? block : null;
  }

  // 按本 run 归属的 browser_instance_id 标忙/释放(account↔instance 隔离),不再恒 where id=1。
  // sourcing_runs.browser_instance_id 由 createRun 据账号写入(默认账号→实例1,故单账号仍命中行1)。
  async markBrowserBusy(runId) {
    if (!runId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'busy',
              current_run_id = $1,
              updated_at = current_timestamp
        where id = (select browser_instance_id from sourcing_runs where id = $1)`,
      [runId]
    );
  }

  async releaseBrowser(runId) {
    if (!runId) return;
    await this.pool.query(
      `update browser_instances
          set status = 'idle',
              current_run_id = null,
              last_seen_at = current_timestamp,
              updated_at = current_timestamp
        where id = (select browser_instance_id from sourcing_runs where id = $1)
          and current_run_id = $1`,
      [runId]
    );
  }

  // inbox_drain context:跨该(单)账号所有已知 job 预取 job 行(供 buildInboxDrainMaps)。
  // 下架/离线岗位仍可能收到候选人消息；drain 只用它们做归属入库/同步消息，
  // 不会因为纳入路由缓存而触发自动寻源。
  // 严禁照搬 dispatcher #runInboxDrain 的 PG SQL(now()/@>/any($1::bigint[])/hr_account 维度)。
  async listActiveJobsForDrain(bossAccountId = null) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, sourcing_customization, status
         from jobs
        where (boss_account_id = $1 or $1 is null)
        order by case when status in ('open', 'online', 'active') then 0 else 1 end,
                 updated_at desc,
                 id desc`,
      [bossAccountId == null ? null : Number(bossAccountId)]
    );
    return result.rows || [];
  }

  // ── 账本权威计数(P0 配额止血)──────────────────────────────────────────────
  // 控量真值改读 candidate_actions 这张幂等流水账,而非易被并发覆盖/丢段而低估的 snapshot
  // 段累加(根因见架构评审)。job_candidates 对 (job_id, person_id) 唯一,故 count(*) 即 distinct
  // 候选人数,无需额外去重,且不依赖任何 payload 字段(规避 bossEncryptGeekId 半数为空的隐患)。
  // 日期口径与首页"已替你打招呼"(candidate-service #getDailyReportStatsSqlite)一致:按上海自然日统计。
  // 计数口径与首页有意分叉:首页对齐 BOSS 沟通权益(按行计、排除低置信;BOSS 按
  // (岗位,牛人) 各扣一次,客户实测同一牛人跨两岗位扣 2 次,故不做人级去重),
  // 账本控量保持全量行数——低置信招呼也计入配额,宁可停早,绝不因为口径收紧而超发。
  async ledgerGreetCountForJob(jobId, runDate) {
    if (!jobId || !runDate) return 0;
    const result = await this.pool.query(
      `select count(*) as n
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
        where ca.action_type = 'greet_sent'
          and jc.job_id = $1
          and ${sqliteShanghaiDateExpr('ca.created_at')} = date($2)`,
      [jobId, runDate]
    );
    return Number(result.rows[0]?.n || 0);
  }

  // 岗位自定义打招呼时段的窗口内计数:在上海自然日基础上再按「机器本地时刻」过滤
  // [startMinute, endMinute)。时刻口径必须与调度判窗(helpers.minuteOfDay,本地时区)一致:
  // 写死 +8 在非上海时区机器上会让窗口计数恒 0 → 窗口永远未满 → 每 tick 重复派批(超发向)。
  // tzOffsetMinutes 由调用方传 -now.getTimezoneOffset(),缺省 +480 与账本日界一致。
  // 「每时段各自 count」是硬隔离语义 —— 同岗第二时段不背第一时段的账,控量真值仍然只认账本。
  async ledgerGreetCountForJobInWindow(jobId, runDate, startMinute, endMinute, tzOffsetMinutes = 480) {
    if (!jobId || !runDate) return 0;
    const offset = Number.isFinite(Number(tzOffsetMinutes)) ? Math.round(Number(tzOffsetMinutes)) : 480;
    const localMinuteExpr = `(cast(strftime('%H', datetime(ca.created_at, '${offset} minutes')) as integer) * 60
            + cast(strftime('%M', datetime(ca.created_at, '${offset} minutes')) as integer))`;
    const result = await this.pool.query(
      `select count(*) as n
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
        where ca.action_type = 'greet_sent'
          and jc.job_id = $1
          and ${sqliteShanghaiDateExpr('ca.created_at')} = date($2)
          and ${localMinuteExpr} >= $3
          and ${localMinuteExpr} < $4`,
      [jobId, runDate, Number(startMinute) || 0, Number(endMinute) || 0]
    );
    return Number(result.rows[0]?.n || 0);
  }

  // 全 plan 当日已打招呼合计(每日总闸用):按 plan 下所有 slot 的岗位聚合。
  async ledgerGreetCountForPlan(planId, runDate) {
    if (!planId || !runDate) return 0;
    const result = await this.pool.query(
      `select count(*) as n
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
        where ca.action_type = 'greet_sent'
          and ${sqliteShanghaiDateExpr('ca.created_at')} = date($2)
          and jc.job_id in (
            select psj.job_id
              from plan_slot_jobs psj
              join plan_slots ps on ps.id = psj.slot_id
             where ps.plan_id = $1
          )`,
      [planId, runDate]
    );
    return Number(result.rows[0]?.n || 0);
  }

  // ── 首页工作台只读计数(home-report / report-stats 专用,零写路径)────────────
  // 与 ledgerGreetCountForJob(:315-327)同一账本口径:greet_sent 全量行数、含低置信、
  // 上海自然日。与首页 greeted(排除 confidence='low',对齐 BOSS 扣费)是**有意分叉**:
  // 凡涉及 cap 逼近/安全行阈值/done 判定一律用本账本口径(宁停早勿超发,与控停同源),
  // 统计展示场景才用 greeted。只读,不改任何写路径。
  async ledgerGreetCountForAccount(bossAccountId, runDate) {
    if (!bossAccountId || !runDate) return 0;
    const result = await this.pool.query(
      `select count(*) as n
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
         join jobs j on j.id = jc.job_id
        where ca.action_type = 'greet_sent'
          and j.boss_account_id = $1
          and ${sqliteShanghaiDateExpr('ca.created_at')} = date($2)`,
      [Number(bossAccountId), runDate]
    );
    return Number(result.rows[0]?.n || 0);
  }

  // 账本口径按岗位的区间 group-by(report-byjob-range 用,分析页岗位效率对比)。
  // 与 ledgerGreetCountsByJob 同一 join/过滤,仅单日谓词改区间;只读,不动原单日方法。
  // 不变量:Σcount === 同窗逐日 ledgerGreetCountForAccount 之和(= trend.rows ΣusedLedger)。
  async ledgerGreetCountsByJobRange(bossAccountId, fromDate, toDate) {
    if (!bossAccountId || !fromDate || !toDate) return [];
    const result = await this.pool.query(
      `select jc.job_id as job_id, count(*) as n
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
         join jobs j on j.id = jc.job_id
        where ca.action_type = 'greet_sent'
          and j.boss_account_id = $1
          and ${sqliteShanghaiDateExpr('ca.created_at')} >= date($2)
          and ${sqliteShanghaiDateExpr('ca.created_at')} <= date($3)
        group by jc.job_id`,
      [Number(bossAccountId), fromDate, toDate]
    );
    return (result.rows || []).map((row) => ({
      jobId: Number(row.job_id),
      count: Number(row.n || 0)
    }));
  }

  // 账本口径的按岗位 group-by(report-byjob 用,勿用死表 daily_job_stats)。
  // 不变量:Σcount === ledgerGreetCountForAccount(同账号同日),两者同一 join/过滤。
  async ledgerGreetCountsByJob(bossAccountId, runDate) {
    if (!bossAccountId || !runDate) return [];
    const result = await this.pool.query(
      `select jc.job_id as job_id, count(*) as n
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
         join jobs j on j.id = jc.job_id
        where ca.action_type = 'greet_sent'
          and j.boss_account_id = $1
          and ${sqliteShanghaiDateExpr('ca.created_at')} = date($2)
        group by jc.job_id`,
      [Number(bossAccountId), runDate]
    );
    return (result.rows || []).map((row) => ({
      jobId: Number(row.job_id),
      count: Number(row.n || 0)
    }));
  }

  // 反并发自碰撞守卫:本 plan_slot_run 是否已有活跃(pending/running)的 mode='source' run。
  // 用于阻止"未 await 的后台 finish-loop 实例 + 下一 tick 实例"在同一 slot_run 上并发起多条
  // source run(根因放大器)。合法的串行续跑发生在上一条 run 已 await 结束之后,不会被它误伤。
  async findActiveSourceRunForSlotRun(slotRunId) {
    if (!slotRunId) return null;
    const result = await this.pool.query(
      `select id
         from sourcing_runs
        where plan_slot_run_id = $1
          and mode = 'source'
          and status in ('pending', 'running')
        order by id desc
        limit 1`,
      [slotRunId]
    );
    return result.rows[0] || null;
  }
}

module.exports = { TocAutomationRepository };
