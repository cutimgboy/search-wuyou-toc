const { isTerminalRunStatus } = require('./helpers');
const { accountSafetyGateForBlockedReason, isAuthBlockedReason } = require('../source-loop-pure');

function normalizeAuthBlockReason(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (isAuthBlockedReason(text)) return text;
  if (/boss_login_required|boss_api_auth_expired|login_required/i.test(text)) return 'boss_login_required';
  if (/boss_risk_verify_blocked|boss_auth_blocked|verify\.html|security_check|安全验证|滑动验证|code=36/i.test(text)) {
    return 'boss_risk_verify_blocked';
  }
  return null;
}

function authBlockInfoFromResult(result) {
  if (!result || typeof result !== 'object') return null;
  const candidates = [
    result.reason,
    result.error,
    result.message,
    result.stats?.reason,
    result.stats?.error,
    result.stats?.authMessage,
    result.stats?.authDiagnostic?.href,
    result.diagnostic?.href,
    result.filterDetails?.href
  ];
  for (const value of candidates) {
    const reason = normalizeAuthBlockReason(value);
    if (reason) return { reason };
  }
  return null;
}

function authBlockInfoFromError(error) {
  const reason = normalizeAuthBlockReason(error?.reason || error?.code || error?.message || error);
  return reason ? { reason } : null;
}

class TocRunLauncher {
  constructor({
    agentService,
    repository,
    nowProvider,
    runTimeoutMs = 30 * 60 * 1000,
    runNoProgressTimeoutMs = 0,
    runAbortDrainGraceMs = 90 * 1000,
    taskLock = null,
    accountSafetyService = null
  }) {
    this.agentService = agentService;
    this.repository = repository;
    this.nowProvider = nowProvider;
    this.runTimeoutMs = Number.isFinite(Number(runTimeoutMs)) && Number(runTimeoutMs) > 0
      ? Number(runTimeoutMs)
      : 0;
    this.runNoProgressTimeoutMs = Number.isFinite(Number(runNoProgressTimeoutMs)) && Number(runNoProgressTimeoutMs) > 0
      ? Number(runNoProgressTimeoutMs)
      : 0;
    this.runAbortDrainGraceMs = Number.isFinite(Number(runAbortDrainGraceMs)) && Number(runAbortDrainGraceMs) > 0
      ? Number(runAbortDrainGraceMs)
      : 0;
    // 唯一浏览器入口的全局互斥锁(__global__ taskLock):source/inbox_drain/rechat/followup 四类 run
    // 都经 start() 进同一个 9223,锁下沉到此一处即覆盖全部,杜绝并发抢浏览器(串职位根因)。
    // 无 taskLock 注入时退化为旧无锁行为(纯单测零侵入)。
    this.taskLock = taskLock || null;
    this.accountSafetyService = accountSafetyService || null;
    this.abortControllers = new Map();
    this.windowIsolationBlockedUntilByAccount = new Map();
  }

  getController(runId) {
    return this.abortControllers.get(Number(runId));
  }

  abortAll() {
    const runIds = [];
    for (const [runId, controller] of this.abortControllers.entries()) {
      runIds.push(runId);
      if (!controller.signal.aborted) controller.abort();
    }
    return runIds;
  }

  async start({
    runKey,
    jobKey,
    mode,
    planSlotRunId,
    bossAccountId = null,
    startEventPrefix,
    startEventType,
    startStage,
    startMessage,
    startPayload,
    loopService,
    runOptions,
    eventPrefix,
    onError,
    allowPaused = false
  }) {
    const isolationAccountId = Number(bossAccountId);
    if (Number.isInteger(isolationAccountId) && isolationAccountId > 0) {
      const blockedUntil = Number(this.windowIsolationBlockedUntilByAccount.get(isolationAccountId) || 0);
      if (blockedUntil > Date.now()) {
        const error = new Error('task_already_running');
        error.reason = 'window_isolation_busy';
        error.retryAfterMs = blockedUntil - Date.now();
        throw error;
      }
      if (blockedUntil) this.windowIsolationBlockedUntilByAccount.delete(isolationAccountId);
    }

    if (this.accountSafetyService?.assertEligible && bossAccountId) {
      await this.accountSafetyService.assertEligible({ bossAccountId, allowPaused });
    }

    // 浏览器锁:createRun 之前原子 tryAcquire。多账号下按 boss:<id> 加锁(同账号串行、跨账号并发);
    // 无账号信息时退化为 __global__(单账号/单测零侵入)。占用中 → 抛 task_already_running,
    // 不创建 run、不占 run 号。调用方对此异常做优雅让位(source 的三处 catch / drain 转 skipped / rechat warn)。
    const lockRunId = this.taskLock
      ? `toc-launch:${mode}:${Date.now()}:${Math.random().toString(36).slice(2)}`
      : null;
    if (lockRunId && !this.taskLock.tryAcquire({ runId: lockRunId, jobKey: jobKey || null, taskType: mode, hrAccountId: null, bossAccountId: bossAccountId || null })) {
      throw new Error('task_already_running');
    }

    let run;
    try {
      const timestamp = this.nowProvider().toISOString();
      run = await this.agentService.createRun({
        runKey,
        jobKey,
        mode,
        planSlotRunId,
        bossAccountId: bossAccountId || null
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
    } catch (error) {
      // run 尚未真正起跑(createRun/记账阶段失败)→ 立即释放锁,不泄漏。
      if (lockRunId) this.taskLock.release(lockRunId);
      throw error;
    }

    const controller = new AbortController();
    this.abortControllers.set(Number(run.id), controller);

    // 按账号解析 per-instance runner 透传给 loopService(各账号各自独立浏览器实例/端点)。
    // 解析失败(无实例/无 manager)→ 不注入 override,loopService 退化用其注入 singleton(单账号零侵入)。
    let accountRunner = null;
    if (bossAccountId && this.agentService?.browserInstanceManager?.resolveRunnerForAccount) {
      try {
        accountRunner = await this.agentService.browserInstanceManager.resolveRunnerForAccount(bossAccountId);
      } catch (_) { accountRunner = null; }
    }

    // heartbeat 由 launcher 注入(放 ...runOptions 之后不被 caller 覆盖):长 run 周期刷新锁活性,
    // 使 reapStale(默认15min)不误杀活跃持锁者。
    const mergedRunOptions = {
      signal: controller.signal,
      ...runOptions,
      ...(accountRunner ? { bossCliRunner: accountRunner } : {}),
      // 账号透传给 loopService.run:followup-loop 据此把 followup-image 读写落到本 run 归属账号
      // (单例 loopService 并发跑多账号,账号必须按 run 维度隔离)。
      ...(bossAccountId ? { bossAccountId } : {}),
      ...(lockRunId && this.taskLock?.heartbeat ? { heartbeat: () => this.taskLock.heartbeat(lockRunId) } : {})
    };
    // release 必须挂在 launcher 内 finished 链尾,绝不依赖 caller await ——
    // maybePeriodicDrain 的 finished 透传到 tick 不被 await,若锁靠 caller 释放将永不释放→全局饿死。
    const finished = this.execute({
      runId: run.id,
      loopService,
      runOptions: mergedRunOptions,
      controller,
      eventPrefix,
      mode,
      bossAccountId,
      accountRunner
    }).catch((error) => onError(error, run.id)).finally(() => {
      this.abortControllers.delete(Number(run.id));
    }).finally(() => {
      if (lockRunId) this.taskLock.release(lockRunId);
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
  async execute({ runId, loopService, runOptions, controller, eventPrefix, mode = null, bossAccountId = null, accountRunner = null }) {
    let timeoutHandle = null;
    let noProgressHandle = null;
    let noProgressReject = null;
    let noProgressSettled = false;
    let loopPromise = null;
    let loopOutcomeInspected = false;
    let abortDrainHandle = null;
    let abortDrainEscalationPromise = null;
    let windowIsolationLease = null;
    let windowIsolationAcquirePromise = null;

    const armAbortDrainWatchdog = () => {
      if (!(this.runAbortDrainGraceMs > 0) || abortDrainHandle || abortDrainEscalationPromise) return;
      abortDrainHandle = setTimeout(() => {
        abortDrainHandle = null;
        abortDrainEscalationPromise = this.#handleAbortDrainTimeout({
          runId,
          bossAccountId,
          mode,
          eventPrefix
        }).catch((error) => {
          console.warn(`[toc-run-launcher] abort drain escalation failed for run ${runId}: ${error.message}`);
        });
      }, this.runAbortDrainGraceMs);
    };

    const makeNoProgressError = () => {
      const error = new Error(`run_no_progress_timeout:${this.runNoProgressTimeoutMs}ms`);
      error.reason = 'run_no_progress_timeout';
      error.noProgressTimeoutMs = this.runNoProgressTimeoutMs;
      return error;
    };

    const armNoProgressTimer = () => {
      if (!(this.runNoProgressTimeoutMs > 0) || noProgressSettled) return;
      if (noProgressHandle) clearTimeout(noProgressHandle);
      noProgressHandle = setTimeout(() => {
        noProgressSettled = true;
        const error = makeNoProgressError();
        if (noProgressReject) noProgressReject(error);
        try { controller?.abort?.(); } catch (_) { /* non-fatal */ }
      }, this.runNoProgressTimeoutMs);
    };

    controller?.signal?.addEventListener?.('abort', armAbortDrainWatchdog, { once: true });
    if (controller?.signal?.aborted) armAbortDrainWatchdog();

    try {
      await this.repository.markBrowserBusy(runId);

      const upstreamHeartbeat = typeof runOptions?.heartbeat === 'function' ? runOptions.heartbeat : null;
      const upstreamOnTargetBound = typeof runOptions?.onTargetBound === 'function' ? runOptions.onTargetBound : null;
      const onTargetBound = async () => {
        if (!windowIsolationLease && accountRunner?.acquireBrowserWindowIsolation) {
          // bind/recovery paths may report the same target concurrently. Share one acquisition
          // promise so a single run cannot race itself into "already isolated".
          if (!windowIsolationAcquirePromise) {
            windowIsolationAcquirePromise = (async () => {
              try {
                const lease = await accountRunner.acquireBrowserWindowIsolation({ runId });
                windowIsolationLease = lease;
                if (bossAccountId) this.windowIsolationBlockedUntilByAccount.delete(Number(bossAccountId));
                return lease;
              } catch (error) {
                const retryAfterMs = Number(error?.retryAfterMs);
                if (['window_isolation_busy', 'window_operation_busy'].includes(error?.code)
                  && Number.isFinite(retryAfterMs)
                  && retryAfterMs > 0
                  && bossAccountId) {
                  this.windowIsolationBlockedUntilByAccount.set(
                    Number(bossAccountId),
                    Date.now() + retryAfterMs
                  );
                }
                if (error.rollbackError && bossAccountId && this.accountSafetyService?.openHardGate) {
                  const diagnostics = {
                    reason: 'browser_window_acquire_rollback_failed',
                    acquireError: error.message,
                    rollbackError: error.rollbackError.message || String(error.rollbackError),
                    mode: mode || null,
                    eventPrefix: eventPrefix || null
                  };
                  await this.accountSafetyService.openHardGate({
                    bossAccountId,
                    signalClass: 'automation_uncertain',
                    source: mode || eventPrefix || 'toc_run',
                    runId,
                    command: 'browser_window_acquire',
                    diagnostics,
                    hrMessage: '浏览器输入保护初始化失败且未能回滚，已停止该账号自动化。',
                    recoveryHint: '请重启寻源助手并确认浏览器可以正常操作后，再恢复自动化。'
                  }).catch(() => {});
                }
                throw error;
              }
            })();
          }
          await windowIsolationAcquirePromise;
        }
        if (upstreamOnTargetBound) await upstreamOnTargetBound();
      };
      const shouldInjectHeartbeat = this.runNoProgressTimeoutMs > 0 || upstreamHeartbeat;
      const loopRunOptions = {
        ...runOptions,
        onTargetBound,
        ...(shouldInjectHeartbeat ? {
          heartbeat: () => {
            armNoProgressTimer();
            if (upstreamHeartbeat) upstreamHeartbeat();
          }
        } : {})
      };

      const noProgressPromise = this.runNoProgressTimeoutMs > 0
        ? new Promise((_, reject) => { noProgressReject = reject; })
        : null;
      armNoProgressTimer();
      loopPromise = Promise.resolve(loopService.run({ runId, ...loopRunOptions }));
      const races = [loopPromise];

      if (this.runTimeoutMs > 0) {
        races.push(new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            const error = new Error(`run_timeout:${this.runTimeoutMs}ms`);
            try { controller?.abort?.(); } catch (_) { /* non-fatal */ }
            reject(error);
          }, this.runTimeoutMs);
        }));
      }

      if (noProgressPromise) {
        races.push(noProgressPromise);
      }

      const result = races.length > 1 ? await Promise.race(races) : await loopPromise;
      if (!controller?.signal?.aborted) {
        await this.#openHardGateIfAuthBlocked({ runId, bossAccountId, mode, eventPrefix, result });
        loopOutcomeInspected = true;
      }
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
      if (!controller?.signal?.aborted || !loopPromise) {
        await this.#openHardGateIfAuthBlocked({ runId, bossAccountId, mode, eventPrefix, error });
        loopOutcomeInspected = true;
      }
      const status = await this.agentService.getRunStatus?.(runId);
      if (!isTerminalRunStatus(status)) {
        await this.agentService.failRun({
          runId,
          eventId: `${eventPrefix}-fail:${runId}`,
          message: error.message || `${eventPrefix} run failed`,
          payload: {
            reason: error.reason || error.message || `${eventPrefix}_run_failed`,
            ...(error.noProgressTimeoutMs ? { noProgressTimeoutMs: error.noProgressTimeoutMs } : {})
          }
        });
      }
      throw error;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (noProgressHandle) clearTimeout(noProgressHandle);
      // timeout/abort 只发出停止信号，loop 可能仍在执行 CDP 点击或收尾导航。
      // 必须等真实 loop 退出后再释放 browser/task lock，避免下一 run 与僵尸 loop 抢同一账号。
      let loopSettlement = null;
      if (loopPromise) [loopSettlement] = await Promise.allSettled([loopPromise]);
      if (abortDrainHandle) clearTimeout(abortDrainHandle);
      controller?.signal?.removeEventListener?.('abort', armAbortDrainWatchdog);
      // grace 告警可能与 loop 收尾同时发生；先落 automation_uncertain，再用晚到 auth 结果升级门禁。
      if (abortDrainEscalationPromise) await abortDrainEscalationPromise;
      if (!loopOutcomeInspected && loopSettlement) {
        if (loopSettlement.status === 'fulfilled') {
          await this.#openHardGateIfAuthBlocked({
            runId,
            bossAccountId,
            mode,
            eventPrefix,
            result: loopSettlement.value
          });
        } else {
          await this.#openHardGateIfAuthBlocked({
            runId,
            bossAccountId,
            mode,
            eventPrefix,
            error: loopSettlement.reason
          });
        }
      }
      try {
        await this.repository.releaseBrowser(runId);
      } finally {
        if (windowIsolationLease?.release) {
          await windowIsolationLease.release().catch(async (error) => {
            console.warn(`[toc-run-launcher] browser window unfreeze failed for run ${runId}: ${error.message}`);
            const diagnostics = {
              reason: 'browser_window_release_failed',
              error: error.message,
              mode: mode || null,
              eventPrefix: eventPrefix || null
            };
            if (this.agentService.recordRunEvent) {
              await this.agentService.recordRunEvent({
                runId,
                eventId: `toc-run-window-release-failed:${runId}`,
                occurredAt: this.nowProvider().toISOString(),
                eventType: 'browser_window_release_failed',
                stage: 'complete',
                message: 'browser input isolation could not be released',
                payload: diagnostics
              }).catch(() => {});
            }
            if (bossAccountId && this.accountSafetyService?.openHardGate) {
              await this.accountSafetyService.openHardGate({
                bossAccountId,
                signalClass: 'automation_uncertain',
                source: mode || eventPrefix || 'toc_run',
                runId,
                command: 'browser_window_release',
                diagnostics,
                hrMessage: '浏览器输入保护未能恢复，已停止该账号自动化。',
                recoveryHint: '请重启寻源助手并确认浏览器可以正常操作后，再恢复自动化。'
              }).catch(() => {});
            }
          });
        }
      }
    }
  }

  async #handleAbortDrainTimeout({ runId, bossAccountId, mode, eventPrefix }) {
    const occurredAt = this.nowProvider().toISOString();
    const diagnostics = {
      reason: 'run_abort_drain_timeout',
      graceMs: this.runAbortDrainGraceMs,
      mode: mode || null,
      eventPrefix: eventPrefix || null
    };
    console.warn(
      `[toc-run-launcher] run ${runId} still active ${this.runAbortDrainGraceMs}ms after abort; retaining account lock`
    );

    if (this.agentService.recordRunEvent) {
      await this.agentService.recordRunEvent({
        runId,
        eventId: `toc-run-abort-drain-timeout:${runId}`,
        occurredAt,
        eventType: 'run_abort_drain_timeout',
        stage: 'complete',
        message: 'run did not stop within abort drain grace; account lock retained',
        payload: diagnostics
      }).catch((error) => {
        console.warn(`[toc-run-launcher] abort drain event failed for run ${runId}: ${error.message}`);
      });
    }

    if (!this.accountSafetyService?.openHardGate || !bossAccountId) return;
    await this.accountSafetyService.openHardGate({
      bossAccountId,
      signalClass: 'automation_uncertain',
      source: mode || eventPrefix || 'toc_run',
      runId,
      command: eventPrefix || mode || null,
      diagnostics,
      hrMessage: '任务停止后未能及时退出，已停止该账号自动化。',
      recoveryHint: '请重启寻源助手并检查 BOSS 页面正常后，再恢复自动化。'
    }).catch((error) => {
      console.warn(`[toc-run-launcher] abort drain hard gate failed for run ${runId}: ${error.message}`);
    });
  }

  async #openHardGateIfAuthBlocked({ runId, bossAccountId, mode, eventPrefix, result = null, error = null } = {}) {
    if (!this.accountSafetyService?.openHardGate || !bossAccountId) return;
    const info = error ? authBlockInfoFromError(error) : authBlockInfoFromResult(result);
    if (!info?.reason) return;
    const gate = accountSafetyGateForBlockedReason(info.reason);
    await this.accountSafetyService.openHardGate({
      bossAccountId,
      signalClass: gate.signalClass,
      source: mode || eventPrefix || 'toc_run',
      runId,
      command: eventPrefix || mode || null,
      diagnostics: error
        ? {
          reason: info.reason,
          error: error.message || String(error),
          code: error.code || null,
          mode: mode || null,
          eventPrefix: eventPrefix || null
        }
        : {
          reason: info.reason,
          mode: mode || null,
          eventPrefix: eventPrefix || null,
          result: result || null
        },
      hrMessage: gate.hrMessage,
      recoveryHint: gate.recoveryHint
    }).catch((gateError) => {
      console.warn(`[toc-run-launcher] account safety hard gate failed: ${gateError.message}`);
    });
  }
}

module.exports = { TocRunLauncher };
