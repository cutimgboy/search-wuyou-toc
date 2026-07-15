// ToC 单机:run orchestrator 仅保留确定性 job sync(BossCli/CDP 直驱)。
// 旧 agent 调度/备用执行通道已移除,这里不再保留外部 runner 兜底。
class RunOrchestrator {
  constructor({ agentService }) {
    this.agentService = agentService;
  }

  async runJobSync({ runId }) {
    const hasRunner = this.agentService.bossCliRunner || this.agentService.browserInstanceManager;
    if (!hasRunner || !this.agentService.jobService) {
      throw new Error('boss_cli_runner_not_configured');
    }

    let resolvedInstanceId = null;
    try {
      const { runner, instanceId } = await this.agentService._resolveRunnerForRun(runId);
      resolvedInstanceId = instanceId;
      if (resolvedInstanceId && this.agentService.browserInstanceManager) {
        await this.agentService.browserInstanceManager.markInstanceBusy(resolvedInstanceId, runId);
      }
      const activeRunner = runner || this.agentService.bossCliRunner;
      return await this.agentService._withBrowserWindowIsolation({
        runner: activeRunner,
        runId,
        // 必须透传 onTargetBound:隔离在 target 绑定后才申请(见 AGENTS.md)。丢掉它,
        // 职位同步全程不申请输入隔离(acquired: 0),交换链路无禁手保护。
        action: ({ onTargetBound }) => this.agentService._runDeterministicJobSync({
          runId,
          bossCliRunner: activeRunner,
          onTargetBound
        })
      });
    } finally {
      if (resolvedInstanceId && this.agentService.browserInstanceManager) {
        await this.agentService.browserInstanceManager.releaseInstance(resolvedInstanceId).catch(() => {});
      }
    }
  }
}

module.exports = {
  RunOrchestrator
};
