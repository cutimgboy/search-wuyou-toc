// run 维度的访问控制。ToC 单租户:run 存在即可访问(getRunScope 命中返回 tocSqlite:true)。
function canAccessRun(_user, runScope) {
  return Boolean(runScope?.tocSqlite);
}

function createGetRunScope(pool) {
  return async function getRunScope(runId) {
    if (!pool) {
      return null;
    }
    const result = await pool.query(
      'select id from sourcing_runs where id = $1 limit 1',
      [Number(runId)]
    );
    if (!result.rows[0]) return null;
    return { hrAccountId: null, departmentId: null, tocSqlite: true };
  };
}

module.exports = {
  canAccessRun,
  createGetRunScope
};
