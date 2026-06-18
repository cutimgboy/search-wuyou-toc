const { isSqlitePool } = require('../../db/sqlite-pool');
const { createResolveBossAccountForHr } = require('./resolve-boss-account');

// runtime-state(PIP 三态)的服务可用性校验 + HR→BOSS 账号解析。
// 被 runtime-state 组与 jobs(pip-upsert)组共用。503/400 reason 与 sqlite 短路语义须一致。
function createRuntimeStateResolvers({ services, pool, resolveBossAccountForHr } = {}) {
  const resolveBoss = resolveBossAccountForHr || createResolveBossAccountForHr(pool);

  function ensureRuntimeStateService(res) {
    if (!services.runtimeState) {
      res.status(503).json({ error: 'runtime_state_unavailable', message: 'runtime-state 服务未启用' });
      return false;
    }
    return true;
  }

  async function resolveRuntimeStateBossAccount(req, res) {
    if (isSqlitePool(pool)) {
      return { hrAccountId: null, bossAccountId: 1 };
    }
    const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId;
    if (!hrAccountId) {
      res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      return null;
    }
    const bossAccountId = await resolveBoss(hrAccountId);
    if (!bossAccountId) {
      res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      return null;
    }
    return { hrAccountId: Number(hrAccountId), bossAccountId };
  }

  return { ensureRuntimeStateService, resolveRuntimeStateBossAccount };
}

module.exports = {
  createRuntimeStateResolvers
};
