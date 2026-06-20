// runtime-state(PIP 三态)的服务可用性校验 + HR→BOSS 账号解析。
// 被 runtime-state 组与 jobs(pip-upsert)组共用。ToC 单租户:bossAccountId 恒 1。
function createRuntimeStateResolvers({ services } = {}) {
  function ensureRuntimeStateService(res) {
    if (!services.runtimeState) {
      res.status(503).json({ error: 'runtime_state_unavailable', message: 'runtime-state 服务未启用' });
      return false;
    }
    return true;
  }

  async function resolveRuntimeStateBossAccount() {
    return { hrAccountId: null, bossAccountId: 1 };
  }

  return { ensureRuntimeStateService, resolveRuntimeStateBossAccount };
}

module.exports = {
  createRuntimeStateResolvers
};
