const { isSqlitePool } = require('../../db/sqlite-pool');
const { isSystemAdmin, isAdminRole } = require('../../middleware/auth');

// run 维度的访问控制。canAccessRun 为纯函数(user x runScope -> bool),
// getRunScope 闭包绑定 pool 解析 run 的归属(sqlite 单租户短路)。
// 被 runs 组与 schedules 组共用,403 forbidden / 404 run_not_found 契约须一致。
function canAccessRun(user, runScope) {
  if (!user || !runScope) {
    return Boolean(runScope?.tocSqlite);
  }

  if (runScope.tocSqlite) {
    return true;
  }

  if (isSystemAdmin(user)) {
    return true;
  }

  if (isAdminRole(user)) {
    return String(user.department_id) === String(runScope.departmentId);
  }

  return String(user.hr_account_id) === String(runScope.hrAccountId);
}

function createGetRunScope(pool) {
  return async function getRunScope(runId) {
    if (!pool) {
      return null;
    }
    if (isSqlitePool(pool)) {
      const result = await pool.query(
        'select id from sourcing_runs where id = $1 limit 1',
        [Number(runId)]
      );
      if (!result.rows[0]) return null;
      return { hrAccountId: null, departmentId: null, tocSqlite: true };
    }

    const result = await pool.query(
      `select sr.hr_account_id, ha.department_id
       from sourcing_runs sr
       left join hr_accounts ha on ha.id = sr.hr_account_id
       where sr.id = $1
       limit 1`,
      [Number(runId)]
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      hrAccountId: row.hr_account_id,
      departmentId: row.department_id
    };
  };
}

function createGetScheduleScope(pool) {
  return async function getScheduleScope(scheduleId) {
    if (!pool) {
      return null;
    }

    const result = await pool.query(
      `select sj.hr_account_id, ha.department_id
       from scheduled_jobs sj
       left join hr_accounts ha on ha.id = sj.hr_account_id
       where sj.id = $1
       limit 1`,
      [Number(scheduleId)]
    );

    const row = result.rows[0];
    if (!row) {
      return null;
    }

    return {
      hrAccountId: row.hr_account_id,
      departmentId: row.department_id
    };
  };
}

module.exports = {
  canAccessRun,
  createGetRunScope,
  createGetScheduleScope
};
