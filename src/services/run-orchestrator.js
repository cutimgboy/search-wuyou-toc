// ToC 单机:run orchestrator 仅保留确定性 job sync(BossCli/CDP 直驱)。
// toB 的 nanobot 调度(runSchedule)与 nanobot sync 兜底已随 nanobot 子系统移除。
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
      return await this.agentService._runDeterministicJobSync({ runId, bossCliRunner: runner });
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
