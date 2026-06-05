const { isTerminalRunStatus } = require('./helpers');

class TocRunLauncher {
  constructor({ agentService, repository, nowProvider }) {
    this.agentService = agentService;
    this.repository = repository;
    this.nowProvider = nowProvider;
    this.abortControllers = new Map();
  }

  getController(runId) {
    return this.abortControllers.get(Number(runId));
  }

  async start({
    runKey,
    jobKey,
    mode,
    planSlotRunId,
    startEventPrefix,
    startEventType,
    startStage,
    startMessage,
    startPayload,
    loopService,
    runOptions,
    eventPrefix,
    onError
  }) {
    const timestamp = this.nowProvider().toISOString();
    const run = await this.agentService.createRun({
      runKey,
      jobKey,
      mode,
      planSlotRunId
    });
    await this.agentService.markRunStarted({ runId: run.id, occurredAt: timestamp });
    await this.agentService.recordRunEvent({
      runId: run.id,
      eventId: `${startEventPrefix}:${run.id}`,
      occurredAt: timestamp,
      eventType: startEventType,
      stage: startStage,
      message: startMessage,
      payload: startPayload
    });

    const controller = new AbortController();
    this.abortControllers.set(Number(run.id), controller);
    const mergedRunOptions = { signal: controller.signal, ...runOptions };
    const finished = this.execute({
      runId: run.id,
      loopService,
      runOptions: mergedRunOptions,
      eventPrefix
    }).catch((error) => onError(error, run.id)).finally(() => {
      this.abortControllers.delete(Number(run.id));
    });

    return {
      ok: true,
      runId: run.id,
      runKey: run.runKey,
      jobKey,
      status: 'running',
      finished
    };
  }

  // 通用 loop run 执行器:source / followup / inbox_drain 三处共用三段式
  // (markBrowserBusy → loopService.run → 终态守卫 → finally releaseBrowser),避免守卫逻辑漂移。
  // 不传 bossCliRunner —— 各 loopService 用注入 singleton(对齐原 source 行为)。
  async execute({ runId, loopService, runOptions, eventPrefix }) {
    try {
      await this.repository.markBrowserBusy(runId);
      const result = await loopService.run({ runId, ...runOptions });
      const status = await this.agentService.getRunStatus?.(runId);
      if (!isTerminalRunStatus(status)) {
        await this.agentService.completeRun({
          runId,
          eventId: `${eventPrefix}-complete:${runId}`,
          payload: result?.stats || result || {}
        });
      }
      return result || { ok: true };
    } catch (error) {
      const status = await this.agentService.getRunStatus?.(runId);
      if (!isTerminalRunStatus(status)) {
        await this.agentService.failRun({
          runId,
          eventId: `${eventPrefix}-fail:${runId}`,
          message: error.message || `${eventPrefix} run failed`,
          payload: { reason: error.message || `${eventPrefix}_run_failed` }
        });
      }
      throw error;
    } finally {
      await this.repository.releaseBrowser(runId);
    }
  }
}

module.exports = { TocRunLauncher };
