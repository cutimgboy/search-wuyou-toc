// runtime-state(PIP 三态)的服务可用性校验 + 当前请求的 BOSS 账号解析。
// 被 runtime-state 组与 jobs(pip-upsert)组共用。多账号:bossAccountId 来自 X-Boss-Account-Id 头。
const { createResolveBossAccountForHr } = require('./resolve-boss-account');

function createRuntimeStateResolvers({ services, pool, resolveBossAccountForHr } = {}) {
  const resolveBossAccount = resolveBossAccountForHr || createResolveBossAccountForHr(pool);

  function ensureRuntimeStateService(res) {
    if (!services.runtimeState) {
      res.status(503).json({ error: 'runtime_state_unavailable', message: 'runtime-state 服务未启用' });
      return false;
    }
    return true;
  }

  async function resolveRuntimeStateBossAccount(req) {
    const bossAccountId = await resolveBossAccount(req);
    return { hrAccountId: null, bossAccountId };
  }

  return { ensureRuntimeStateService, resolveRuntimeStateBossAccount };
}

module.exports = {
  createRuntimeStateResolvers
};
