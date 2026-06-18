const { isSqlitePool } = require('../../db/sqlite-pool');

// 解析某 HR 当前 active 的 BOSS 账号 id。SQLite(单租户)模式直接返回 1。
// 工厂绑定 pool,跨组(runtime-state / plans / jobs)共用同一实现,避免各自重写 sqlite 分支导致漂移。
function createResolveBossAccountForHr(pool) {
  return async function resolveBossAccountForHr(hrAccountId) {
    if (isSqlitePool(pool)) return 1;
    if (!hrAccountId || !pool) return null;
    const result = await pool.query(
      `select id from boss_accounts where hr_account_id = $1 and status = 'active' order by id asc limit 1`,
      [Number(hrAccountId)]
    );
    return result.rows[0]?.id || null;
  };
}

module.exports = {
  createResolveBossAccountForHr
};
