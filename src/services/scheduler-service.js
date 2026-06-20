const { config } = require('../config');
const { isQuotaExhaustedReason } = require('./source-loop-service');

function parseJsonCell(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

function normalizeWorkConfigRow(row) {
  if (!row) return null;
  return {
    ...row,
    work_windows: parseJsonCell(row.work_windows, []),
    work_windows_by_dow: parseJsonCell(row.work_windows_by_dow, null),
    enabled: row.enabled === 0 ? false : (row.enabled === 1 ? true : row.enabled)
  };
}

function computeNextTickDelayMs({ baseMs, jitterMs = 0, rng = Math.random } = {}) {
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const j = Math.max(0, Number(jitterMs) || 0);
  if (j === 0) return base;
  const delta = Math.round((rng() * 2 - 1) * j);
  return Math.max(1_000, base + delta);
}

class SchedulerService {
  // ToC 单机:SchedulerService 仅保留 work-config 读写 + triggerJobTask 手动任务执行机
  // (getWorkConfig/upsertWorkConfig/triggerJobTask)。toB 的 cron ticker / schedules CRUD /
  // tunnel-gate / 多账号轮询已随 PG 移除一并切除,故构造不再起 ticker/事件监听。
  constructor({
    pool,
    agentService,
    sourceLoopService = null,
    followupLoopService = null,
    taskLock = null,
    browserInstanceManager = null,
    tunnelService = null,
    bossAuthStateService = null,
    planService = null
  }) {
    this.pool = pool;
    this.agentService = agentService;
    this.sourceLoopService = sourceLoopService;
    this.followupLoopService = followupLoopService;
    this.taskLock = taskLock;
    this.browserInstanceManager = browserInstanceManager;
    // tunnelService / bossAuthStateService:#startJobTask/#executeJobTask 内联的纵深防御门控仍用。
    this.tunnelService = tunnelService;
    this.bossAuthStateService = bossAuthStateService;
    // planService:#throwIfPlanActive 用 hasActivePlan() 闸住 legacy 手动派单(Plan 优先)。
    this.planService = planService;
    this._abortControllers = new Map();
    // upsertWorkConfig 写后失效 work config 缓存(getWorkConfig 直查,缓存仅供失效一致性)。
    this._workConfigCache = new Map();
  }

  async getWorkConfig(hrAccountId) {
    const result = await this.pool.query(
      'select * from hr_account_work_config where hr_account_id = $1 limit 1',
      [hrAccountId]
    );
    return normalizeWorkConfigRow(result.rows[0]);
  }

  async upsertWorkConfig({ hrAccountId, workWindows, queueMode, enabled }) {
    const result = await this.pool.query(
      `insert into hr_account_work_config (hr_account_id, work_windows, queue_mode, enabled)
       values ($1, $2, $3, $4)
       on conflict (hr_account_id) do update
       set work_windows = excluded.work_windows,
           queue_mode = excluded.queue_mode,
           enabled = excluded.enabled,
           updated_at = current_timestamp
       returning *`,
      [hrAccountId, JSON.stringify(workWindows), queueMode || 'priority', enabled !== false]
    );
    this._workConfigCache.delete(hrAccountId);
    return normalizeWorkConfigRow(result.rows[0]);
  }

  // --- Tick logic (dual mode: queue + legacy) ---

  async #throwIfPlanActive(hrAccountId) {
    if (!this.planService || !hrAccountId) return;
    let active = false;
    try {
      active = await this.planService.hasActivePlan(hrAccountId);
    } catch (err) {
      console.warn(`[scheduler] hasActivePlan check failed for hr ${hrAccountId} (manual trigger): ${err.message}`);
      return;
    }
    if (!active) return;
    const error = new Error('plan_active_legacy_disabled');
    error.code = 'plan_active_legacy_disabled';
    error.hrAccountId = hrAccountId;
    throw error;
  }

  async triggerJobTask(bossEncryptJobId, taskType, { hrAccountId } = {}) {
    const jobLookup = await this.pool.query(
      `select job_key, hr_account_id from jobs where boss_encrypt_job_id = $1 limit 1`,
      [bossEncryptJobId]
    );
    const jobRow = jobLookup.rows[0];
    const jobKey = jobRow?.job_key;
    if (!jobKey) {
      throw new Error('job_not_found');
    }

    // hrAccountId 优先用调用方传入(API 层来自 req.user),fallback 到 jobs 表的归属
    const effectiveHrAccountId = hrAccountId || jobRow?.hr_account_id || null;
    await this.#throwIfPlanActive(effectiveHrAccountId);

    const schedule = await this.#findScheduleByJobTask(jobKey, taskType, { required: false });

    return this.#startJobTask({
      jobKey,
      taskType,
      schedule,
      hrAccountId: effectiveHrAccountId,
      manualTrigger: true
    });
  }

  async #findScheduleByJobTask(jobKey, taskType, { required = true } = {}) {
    const scheduleResult = await this.pool.query(
      `
        select *
        from scheduled_jobs
        where job_key = $1
          and task_type = $2
        limit 1
      `,
      [jobKey, taskType]
    );

    const schedule = scheduleResult.rows[0];
    if (!schedule && required) {
      throw new Error('schedule_not_found');
    }

    return schedule;
  }

  async #startJobTask({ jobKey, taskType, schedule = null, hrAccountId, manualTrigger = false }) {
    const scheduledJobId = manualTrigger ? null : (schedule?.id || null);
    const resolvedHrAccountId = hrAccountId || schedule?.hr_account_id || null;
    if (taskType === 'source' && isSourceScheduleBlocked(schedule)) {
      const error = new Error('source_schedule_blocked');
      error.reason = schedule.payload.sourceScheduleBlock.reason || 'boss_chat_quota_exhausted';
      error.blockedUntil = schedule.payload.sourceScheduleBlock.blockedUntil || null;
      throw error;
    }
    // Defense-in-depth: manual/API-triggered runs hit the same tunnel gate.
    // A failed readiness check here aborts before any sourcing_runs row is created.
    if (this.tunnelService && resolvedHrAccountId) {
      const status = await this.tunnelService.isHrAccountTunnelReady(resolvedHrAccountId).catch(() => null);
      if (status && !status.ready) {
        const err = new Error('tunnel_offline');
        err.reason = 'tunnel_offline';
        err.tunnelId = status.tunnel?.id || null;
        err.tunnelName = status.tunnel?.name || null;
        err.hrAccountId = resolvedHrAccountId;
        throw err;
      }
    }
    // 同款 defense-in-depth：手动 / API 触发也走 boss_auth_state 闸门，
    // 避免在 HR 已被自动停摆的情况下管理员误点"立即执行"再制造一条失败。
    if (this.bossAuthStateService && resolvedHrAccountId) {
      const row = await this.bossAuthStateService.getStateByHr(resolvedHrAccountId).catch(() => null);
      if (row) {
        const err = new Error('boss_auth_paused');
        err.reason = 'boss_auth_paused';
        err.authState = row.state;
        err.authReason = row.reason || null;
        err.bossAccountId = row.boss_account_id || null;
        err.hrAccountId = resolvedHrAccountId;
        throw err;
      }
    }
    const startedAt = new Date().toISOString();
    const run = await this.agentService.createRun({
      runKey: `${taskType}:${jobKey}:${Date.now()}`,
      jobKey,
      mode: taskType,
      hrAccountId: resolvedHrAccountId
    });

    if (this.taskLock && !this.taskLock.tryAcquire({ runId: run.id, jobKey, taskType, hrAccountId: resolvedHrAccountId })) {
      const holder = this.taskLock.getHolder(resolvedHrAccountId);
      const err = new Error('task_already_running');
      err.holder = holder;
      throw err;
    }

    await this.pool.query(
      `
        update sourcing_runs
        set status = 'running',
            started_at = $2,
            attempt_count = attempt_count + 1,
            updated_at = now()
        where id = $1
      `,
      [run.id, startedAt]
    );

    await this.agentService.recordRunEvent({
      runId: run.id,
      eventId: `schedule-start:${scheduledJobId || 'manual'}:${run.id}`,
      occurredAt: startedAt,
      eventType: 'schedule_triggered',
      stage: 'bootstrap',
      message: `${taskType} triggered for ${jobKey}`,
      payload: {
        scheduledJobId,
        taskType,
        jobKey
      }
    });

    const scheduledRunId = (schedule && !manualTrigger)
      ? (await this.pool.query(
        `
          insert into scheduled_job_runs (
            scheduled_job_id,
            run_id,
            status,
            started_at
          )
          values ($1, $2, 'running', now())
          returning id
        `,
        [schedule.id, run.id]
      )).rows[0].id
      : null;

    const abortController = new AbortController();
    this._abortControllers.set(Number(run.id), abortController);

    this.#executeJobTask({
      runId: run.id,
      jobKey,
      taskType,
      scheduledJobId,
      scheduledRunId,
      schedule,
      signal: abortController.signal
    }).catch((err) => {
      console.error(`[scheduler] executeJobTask failed for run ${run.id} (${jobKey}/${taskType}):`, err);
    });

    return {
      ok: true,
      scheduledRunId,
      runId: run.id,
      status: 'running',
      taskType,
      jobKey,
      message: `${jobKey} 的 ${taskType} 任务已触发`
    };
  }

  async #executeJobTask({ runId, jobKey, taskType, scheduledJobId = null, scheduledRunId = null, schedule = null, signal = null }) {
    const schedulePayload = schedule?.payload || {};
    let resolvedInstance = null;
    try {
      let runnerOverride = null;
      if (this.browserInstanceManager) {
        const run = await this.pool.query('select hr_account_id from sourcing_runs where id = $1', [runId]);
        const hrAccountId = run.rows[0]?.hr_account_id;
        if (hrAccountId) {
          const { runner, instanceId } = await this.browserInstanceManager.acquireRunner({ hrAccountId, runId });
          runnerOverride = runner;
          resolvedInstance = instanceId;
          if (instanceId) {
            await this.pool.query(
              'update sourcing_runs set browser_instance_id = $2, updated_at = now() where id = $1',
              [runId, instanceId]
            );
            // Per-instance defense: once we know which browser is actually going
            // to run this task, re-check that its bound tunnel (if any) is online.
            // Catches the case where the HR-level check missed a binding.
            if (this.tunnelService && typeof this.tunnelService.isBrowserInstanceTunnelReady === 'function') {
              const iStatus = await this.tunnelService.isBrowserInstanceTunnelReady(instanceId).catch(() => null);
              if (iStatus && !iStatus.ready) {
                const err = new Error('tunnel_offline');
                err.reason = 'tunnel_offline';
                err.tunnelId = iStatus.tunnel?.id || null;
                err.tunnelName = iStatus.tunnel?.name || null;
                err.instanceId = instanceId;
                console.warn(
                  `[scheduler] aborting run ${runId}: browser_instance ${instanceId} is bound to tunnel "${iStatus.tunnel?.name}" but client offline`
                );
                throw err;
              }
            }
          }
        }
      }

      const heartbeat = this.taskLock && typeof this.taskLock.heartbeat === 'function'
        ? () => this.taskLock.heartbeat(runId)
        : null;

      if (taskType === 'source' && this.sourceLoopService) {
        const overrides = {};
        if (schedulePayload.targetCount) overrides.targetCount = schedulePayload.targetCount;
        if (schedulePayload.recommendTab) overrides.recommendTab = schedulePayload.recommendTab;
        if (runnerOverride) overrides.bossCliRunner = runnerOverride;
        if (heartbeat) overrides.heartbeat = heartbeat;
        const loopResult = await this.sourceLoopService.run({ runId, jobKey, signal, ...overrides });
        // 权益耗尽三类(沟通/查看/下载)与手动停止都记为 stopped:原来硬编码只认
        // boss_chat_quota_exhausted,detail 页查看/下载墙(view/resume)会被错记成 completed。
        if (loopResult?.reason === 'manually_stopped' || isQuotaExhaustedReason(loopResult?.reason)) {
          await this.#finalizeStoppedScheduledRun({ schedule, scheduledRunId });
        } else {
          await this.#finalizeScheduledRun({ schedule, scheduledRunId, scheduledJobId });
        }
        return;
      }

      if ((taskType === 'followup' || taskType === 'chat' || taskType === 'download') && this.followupLoopService) {
        const overrides = {};
        if (schedulePayload.maxThreads) overrides.maxThreads = schedulePayload.maxThreads;
        if (Array.isArray(schedulePayload.interactionTypes) && schedulePayload.interactionTypes.length > 0) {
          overrides.interactionTypes = schedulePayload.interactionTypes;
        }
        if (schedulePayload.rechatMaxScanDays) {
          overrides.rechatMaxScanDays = schedulePayload.rechatMaxScanDays;
        }
        if (schedulePayload.rechatConsecutiveOutboundLimit) {
          overrides.rechatConsecutiveOutboundLimit = schedulePayload.rechatConsecutiveOutboundLimit;
        }
        if (runnerOverride) overrides.bossCliRunner = runnerOverride;
        if (heartbeat) overrides.heartbeat = heartbeat;
        const loopResult = await this.followupLoopService.run({ runId, jobKey, mode: taskType, signal, ...overrides });
        if (loopResult?.reason === 'manually_stopped') {
          await this.#finalizeStoppedScheduledRun({ schedule, scheduledRunId });
        } else {
          await this.#finalizeScheduledRun({ schedule, scheduledRunId, scheduledJobId });
        }
        return;
      }

      await this.agentService.runNanobotForSchedule({
        runId,
        jobKey,
        mode: taskType
      });

      const runStatus = await this.agentService.getRunStatus(runId);

      if (runStatus === 'failed') {
        if (schedule) {
          await this.pool.query(
            `
              update scheduled_job_runs
              set status = 'failed',
                  finished_at = now()
              where id = $1
            `,
            [scheduledRunId]
          );
        }

        return;
      }

      if (runStatus !== 'completed') {
        const latestPhaseEvent = typeof this.agentService.getLatestPhaseEvent === 'function'
          ? await this.agentService.getLatestPhaseEvent(runId)
          : null;
        const hasSubstantiveWork = typeof this.agentService.runHasSubstantiveEvents === 'function'
          ? await this.agentService.runHasSubstantiveEvents(runId)
          : false;
        const hasResumeIngestHandoff = typeof this.agentService.runHasResumeIngestHandoff === 'function'
          ? await this.agentService.runHasResumeIngestHandoff(runId)
          : false;

        await this.agentService.recordRunEvent({
          runId,
          eventId: `agent-exit-classified:${runId}`,
          occurredAt: new Date().toISOString(),
          eventType: 'agent_exit_classified',
          stage: 'scheduler',
          message: 'agent exit classified after non-terminal nanobot exit',
          payload: {
            classification: classifyAgentExit(latestPhaseEvent),
            hasSubstantiveWork,
            hasResumeIngestHandoff,
            latestPhaseEvent
          }
        });

        if (hasSubstantiveWork || hasResumeIngestHandoff) {
          await this.agentService.completeRun({ runId });
        } else {
          await this.agentService.failRun({
            runId,
            message: 'run_not_terminal_after_nanobot_exit'
          });
        }
        return;
      }

      if (schedule) {
        await this.pool.query(
          `
            update scheduled_job_runs
            set status = 'completed',
                finished_at = now()
            where id = $1
          `,
          [scheduledRunId]
        );

        await this.pool.query(
          `
            update scheduled_jobs
            set last_run_at = now(),
                updated_at = now()
            where id = $1
          `,
          [schedule.id]
        );
      }
    } catch (error) {
      await this.agentService.failReplacementRunsForRunId({
        runId,
        occurredAt: new Date().toISOString(),
        message: error.message
      });

      if (schedule) {
        await this.pool.query(
          `
            update scheduled_job_runs
            set status = 'failed',
                finished_at = now()
            where id = $1
          `,
          [scheduledRunId]
        );
      }

      await this.agentService.failRun({
        runId,
        eventId: `schedule-failed:${scheduledRunId || `manual:${runId}`}`,
        occurredAt: new Date().toISOString(),
        message: error.message,
        payload: {
          scheduledJobId,
          taskType,
          jobKey
        }
      });
    } finally {
      this._abortControllers.delete(Number(runId));
      if (resolvedInstance && this.browserInstanceManager) {
        await this.browserInstanceManager.releaseInstance(resolvedInstance).catch(() => {});
      }
      this.taskLock?.release(runId);
    }
  }

  async #finalizeStoppedScheduledRun({ schedule, scheduledRunId }) {
    if (!schedule) {
      return;
    }

    if (scheduledRunId) {
      await this.pool.query(
        `
          update scheduled_job_runs
          set status = 'stopped',
              finished_at = now()
          where id = $1
        `,
        [scheduledRunId]
      );
    }

    await this.pool.query(
      `
        update scheduled_jobs
        set last_run_at = now(),
            updated_at = now()
        where id = $1
      `,
      [schedule.id]
    );
  }

  async #finalizeScheduledRun({ schedule, scheduledRunId }) {
    if (!schedule) {
      return;
    }

    await this.pool.query(
      `
        update scheduled_job_runs
        set status = 'completed',
            finished_at = now()
        where id = $1
      `,
      [scheduledRunId]
    );

    await this.pool.query(
      `
        update scheduled_jobs
        set last_run_at = now(),
            updated_at = now()
        where id = $1
      `,
      [schedule.id]
    );
  }
}

function classifyAgentExit(latestPhaseEvent) {
  const phase = latestPhaseEvent?.payload?.phase || latestPhaseEvent?.eventType || '';

  if (!phase) {
    return 'agent_exit_before_bootstrap';
  }

  if (phase === 'target_bound') {
    return 'agent_exit_after_target_bound';
  }

  if (phase === 'context_snapshot_captured' || latestPhaseEvent?.eventType === 'context_snapshot_captured') {
    return 'agent_exit_after_context_snapshot';
  }

  return `agent_exit_after_${String(phase)}`;
}

function isSourceScheduleBlocked(schedule, now = new Date()) {
  if (schedule?.task_type !== 'source') {
    return false;
  }

  const block = schedule?.payload?.sourceScheduleBlock;
  if (!block?.blockedUntil) {
    return false;
  }

  const blockedUntil = new Date(block.blockedUntil);
  if (Number.isNaN(blockedUntil.getTime())) {
    return false;
  }

  return blockedUntil.getTime() > now.getTime();
}

module.exports = {
  SchedulerService,
  computeNextTickDelayMs
};
