'use strict';

// 失败诊断查询服务
//
// 数据来源：sourcing_run_events 里 event_type LIKE '%_failed' 的事件，
// payload 里包含 followup-loop / source-loop 之前埋的诊断字段
// （filterDetails / screenshotPath / onLogin / onSafe 等）。
//
// 权限范围：
//   - system_admin：全部门
//   - dept_admin：限本部门 HR
//   - 其它：不该到这里（路由层挡）

const FAILED_EVENT_TYPE_PATTERN = '%\\_failed';

class DiagnosticsService {
  constructor({ pool }) {
    this.pool = pool;
  }

  // 列出失败任务事件。
  //
  // since           ISO string 或可被 Date 构造的值；缺省 24 小时前
  // hrAccountId     可选过滤
  // errorType       精确匹配 event_type，比如 'followup_loop_failed'
  // departmentId    dept_admin 应传本部门 id；system_admin 传 null/undefined 表示不限
  // limit / offset  分页
  async listFailedRuns({
    since = null,
    hrAccountId = null,
    errorType = null,
    departmentId = null,
    limit = 50,
    offset = 0
  } = {}) {
    const sinceTs = resolveSince(since);
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const params = [sinceTs];
    let where = `where e.event_type like '${FAILED_EVENT_TYPE_PATTERN}' escape '\\' and e.occurred_at >= $1`;

    if (errorType) {
      params.push(String(errorType));
      where += ` and e.event_type = $${params.length}`;
    }
    if (hrAccountId) {
      params.push(Number(hrAccountId));
      where += ` and r.hr_account_id = $${params.length}`;
    }
    if (departmentId) {
      params.push(Number(departmentId));
      where += ` and ha.department_id = $${params.length}`;
    }

    params.push(safeLimit);
    params.push(safeOffset);

    const sql = `
      select
        e.id            as event_id,
        e.event_type    as event_type,
        e.message       as message,
        e.payload       as payload,
        e.occurred_at   as occurred_at,
        r.id            as run_id,
        r.run_key       as run_key,
        r.mode          as mode,
        r.status        as run_status,
        r.hr_account_id as hr_account_id,
        ha.name         as hr_name,
        ha.department_id as department_id,
        d.name          as department_name,
        j.id            as job_id,
        j.job_key       as job_key,
        j.boss_encrypt_job_id as boss_encrypt_job_id,
        j.job_name      as job_name
      from sourcing_run_events e
      join sourcing_runs r on r.id = e.run_id
      left join hr_accounts ha on ha.id = r.hr_account_id
      left join departments d on d.id = ha.department_id
      left join jobs j on j.id = r.job_id
      ${where}
      order by e.occurred_at desc
      limit $${params.length - 1} offset $${params.length}
    `;

    const result = await this.pool.query(sql, params);
    return result.rows.map(normalizeRow);
  }

  // 与 listFailedRuns 同样的过滤条件（含 errorType / hrAccountId / departmentId）
  // 下的总条数，用于分页。aggregateFailures 的 total 不带 errorType/hrAccountId
  // 过滤，因此分页不能复用它。
  async countFailedRuns({
    since = null,
    hrAccountId = null,
    errorType = null,
    departmentId = null
  } = {}) {
    const sinceTs = resolveSince(since);
    const params = [sinceTs];
    let where = `where e.event_type like '${FAILED_EVENT_TYPE_PATTERN}' escape '\\' and e.occurred_at >= $1`;

    if (errorType) {
      params.push(String(errorType));
      where += ` and e.event_type = $${params.length}`;
    }
    if (hrAccountId) {
      params.push(Number(hrAccountId));
      where += ` and r.hr_account_id = $${params.length}`;
    }
    if (departmentId) {
      params.push(Number(departmentId));
      where += ` and ha.department_id = $${params.length}`;
    }

    const sql = `
      select count(*)::int as total
      from sourcing_run_events e
      join sourcing_runs r on r.id = e.run_id
      left join hr_accounts ha on ha.id = r.hr_account_id
      ${where}
    `;
    const result = await this.pool.query(sql, params);
    return result.rows[0]?.total || 0;
  }

  // 聚合：过去时间窗内按错误类型 / 按 HR 计数。
  async aggregateFailures({ since = null, departmentId = null } = {}) {
    const sinceTs = resolveSince(since);

    const params = [sinceTs];
    let scope = '';
    if (departmentId) {
      params.push(Number(departmentId));
      scope = ` and ha.department_id = $${params.length}`;
    }

    const baseFrom = `
      from sourcing_run_events e
      join sourcing_runs r on r.id = e.run_id
      left join hr_accounts ha on ha.id = r.hr_account_id
      where e.event_type like '${FAILED_EVENT_TYPE_PATTERN}' escape '\\'
        and e.occurred_at >= $1
        ${scope}
    `;

    const [byTypeResult, byHrResult, totalResult] = await Promise.all([
      this.pool.query(
        `select e.event_type as event_type, count(*)::int as count
         ${baseFrom}
         group by e.event_type
         order by count desc`,
        params
      ),
      this.pool.query(
        `select r.hr_account_id as hr_account_id, ha.name as hr_name, count(*)::int as count
         ${baseFrom}
         group by r.hr_account_id, ha.name
         order by count desc
         limit 20`,
        params
      ),
      this.pool.query(
        `select count(*)::int as total ${baseFrom}`,
        params
      )
    ]);

    return {
      since: sinceTs.toISOString(),
      total: totalResult.rows[0]?.total || 0,
      byErrorType: byTypeResult.rows.map((row) => ({
        eventType: row.event_type,
        count: row.count
      })),
      byHr: byHrResult.rows
        .filter((row) => row.hr_account_id != null)
        .map((row) => ({
          hrAccountId: row.hr_account_id,
          hrName: row.hr_name || `HR#${row.hr_account_id}`,
          count: row.count
        }))
    };
  }
}

function resolveSince(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  if (typeof value === 'string' && value) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  // 默认窗口 24h
  return new Date(Date.now() - 24 * 60 * 60 * 1000);
}

function normalizeRow(row) {
  // payload 可能是 jsonb 已被 pg 解出的 object，也可能是 string，统一成 object
  let payload = row.payload;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (_) { payload = { _raw: row.payload }; }
  }
  if (!payload || typeof payload !== 'object') payload = {};

  // 抽出常用诊断字段方便前端直接展示，不去重写 payload
  const filterDetails = payload.filterDetails && typeof payload.filterDetails === 'object'
    ? payload.filterDetails
    : null;

  return {
    eventId: Number(row.event_id),
    eventType: row.event_type,
    message: row.message || '',
    occurredAt: row.occurred_at,
    runId: Number(row.run_id),
    runKey: row.run_key || null,
    mode: row.mode || null,
    runStatus: row.run_status || null,
    hrAccountId: row.hr_account_id != null ? Number(row.hr_account_id) : null,
    hrName: row.hr_name || null,
    departmentId: row.department_id != null ? Number(row.department_id) : null,
    departmentName: row.department_name || null,
    jobId: row.job_id != null ? Number(row.job_id) : null,
    jobKey: row.job_key || null,
    bossEncryptJobId: row.boss_encrypt_job_id || null,
    jobName: row.job_name || null,
    screenshotPath: typeof payload.screenshotPath === 'string' && payload.screenshotPath
      ? payload.screenshotPath
      : null,
    filterDetails,
    payload
  };
}

module.exports = { DiagnosticsService };
