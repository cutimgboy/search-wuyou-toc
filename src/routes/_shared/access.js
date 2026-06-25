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
      'select id, boss_account_id from sourcing_runs where id = $1 limit 1',
      [Number(runId)]
    );
    if (!result.rows[0]) return null;
    return {
      hrAccountId: null,
      departmentId: null,
      tocSqlite: true,
      // run 归属的 BOSS 招聘号:路由层据此校验当前账号,杜绝凭 runId 跨账号读详情/事件。
      bossAccountId: Number(result.rows[0].boss_account_id) || null
    };
  };
}

// run 的 scope 是否属于当前 BOSS 账号(scope 无账号信息时放行,兼容老数据/单账号)。
function runBelongsToAccount(runScope, bossAccountId) {
  if (!runScope || runScope.bossAccountId == null) return true;
  return Number(runScope.bossAccountId) === Number(bossAccountId);
}

module.exports = {
  canAccessRun,
  createGetRunScope,
  runBelongsToAccount
};
