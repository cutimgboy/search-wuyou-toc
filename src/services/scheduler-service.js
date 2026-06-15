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

function readOptionalNumberEnv(key) {
  const value = process.env[key];
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getConfiguredWorkHours() {
  try {
    return {
      workStart: config.workHoursStart,
      workEnd: config.workHoursEnd
    };
  } catch (error) {
    if (!/Missing required environment variables/.test(error.message || '')) throw error;
    return {
      workStart: readOptionalNumberEnv('WORK_HOURS_START'),
      workEnd: readOptionalNumberEnv('WORK_HOURS_END')
    };
  }
}
// 反 BOSS 风控：tick 间隔 = base + 随机偏移，让起跑时刻不再吸附整分钟和固定秒数。
// jitterMs=0 时退化为旧的固定 baseMs 行为，单测沿用即可。
function computeNextTickDelayMs({ baseMs, jitterMs = 0, rng = Math.random } = {}) {
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const j = Math.max(0, Number(jitterMs) || 0);
  if (j === 0) return base;
  const delta = Math.round((rng() * 2 - 1) * j);
  return Math.max(1_000, base + delta);
}

class SchedulerService {
  constructor({
    pool,
    agentService,
    sourceLoopService = null,
    followupLoopService = null,
    taskLock = null,
    browserInstanceManager = null,
    tunnelService = null,
    bossAuthStateService = null,
    planService = null,
    planDispatcher = null,
    staleLockMs = 30 * 60 * 1000,
    tickIntervalMs = 60_000,
    tickJitterMs = 0,
    rng = Math.random
  }) {
    this.pool = pool;
    this.agentService = agentService;
    this.sourceLoopService = sourceLoopService;
    this.followupLoopService = followupLoopService;
    this.taskLock = taskLock;
    this.browserInstanceManager = browserInstanceManager;
    this.tunnelService = tunnelService;
    this.bossAuthStateService = bossAuthStateService;
    // Recruitment Plan v3 接入：dispatcher 在 tick 内用 planService.hasActivePlan()
    // 决定该 hr_account 是否走 Plan-driven 调度。Plan 优先时，老 scheduled_jobs
    // 的同 hr_account 任务全部跳过；没有 Plan 时回落到 cron 行为以保证现有客户
    // 不受影响。注入为 null 等价于"全部走 legacy" —— 单元测试沿用旧路径。
    this.planService = planService;
    this.planDispatcher = planDispatcher;
    // 反复 log 噪音控制：每个 hr 只在跨越 plan-active⇄inactive 边界时打一次
    this._planActiveNotified = new Set();
    this._tickTimer = null;
    this._tickerStarted = false;
    this._tickerStopped = false;
    this._tickIntervalMs = Number.isFinite(Number(tickIntervalMs)) && Number(tickIntervalMs) > 0
      ? Number(tickIntervalMs)
      : 60_000;
    this._tickJitterMs = Math.max(0, Number(tickJitterMs) || 0);
    this._rng = typeof rng === 'function' ? rng : Math.random;
    this._abortControllers = new Map();
    this._workConfigCache = new Map();
    this._workConfigCacheTime = 0;
    this._staleLockMs = Number.isFinite(staleLockMs) && staleLockMs > 0
      ? staleLockMs
      : 0;
    // Per-HR "offline notified" memory — so we log/alert only on status transitions.
    this._tunnelOfflineNotified = new Set();
    // 同样的去抖思路：HR 只在跨越 active⇄paused 边界时 log 一次。
    this._authPausedNotified = new Set();
    // When a tunnel comes back online, replay skipped tasks immediately.
    if (this.tunnelService && typeof this.tunnelService.on === 'function') {
      this.tunnelService.on('online', ({ tunnelId }) => {
        console.log(`[scheduler] tunnel ${tunnelId} back online — triggering catch-up tick`);
        this._tunnelOfflineNotified.clear();
        // schedule a microtask so we don't reenter a tick synchronously
        Promise.resolve().then(() => this.#tick()).catch(() => {});
      });
      this.tunnelService.on('offline', ({ tunnelId }) => {
        console.warn(`[scheduler] tunnel ${tunnelId} went offline — HR tasks bound to this tunnel will be skipped until it reconnects`);
      });
    }
    // 当 BOSS 账号停摆状态被管理员清掉时，立即触发一次 catch-up tick。
    if (this.bossAuthStateService && typeof this.bossAuthStateService.on === 'function') {
      this.bossAuthStateService.on('recovered', ({ hrAccountId }) => {
        if (hrAccountId) this._authPausedNotified.delete(Number(hrAccountId));
        console.log(`[scheduler] boss auth state cleared for hr ${hrAccountId || '?'} — triggering catch-up tick`);
        Promise.resolve().then(() => this.#tick()).catch(() => {});
      });
    }
  }

  // Plan-priority gate：当 HR 配置了非空 Recruitment Plan，本 tick 跳过其
  // 所有 legacy scheduled_jobs。Plan dispatcher（独立循环）负责真正派单。
  // 注入了 planService 才生效，未注入时永远返回 false（== 老行为）。
  async _shouldDeferToPlan(hrAccountId) {
    if (!this.planService || !hrAccountId) return false;
    let active = false;
    try {
      active = await this.planService.hasActivePlan(hrAccountId);
    } catch (err) {
      console.warn(`[scheduler] hasActivePlan check failed for hr ${hrAccountId}: ${err.message}`);
      return false; // fail-open：DB 抖动时不要锁死老调度
    }
    const key = Number(hrAccountId);
    if (active) {
      if (!this._planActiveNotified.has(key)) {
        this._planActiveNotified.add(key);
        console.log(`[scheduler] hr_account ${hrAccountId} 已启用 Recruitment Plan，跳过 legacy scheduled_jobs`);
      }
    } else if (this._planActiveNotified.delete(key)) {
      console.log(`[scheduler] hr_account ${hrAccountId} Recruitment Plan 已清空，回落到 legacy 调度`);
    }
    return active;
  }

  // 与 _ensureTunnelReady 对称的"BOSS 账号是否登录有效"闸门。
  // 命中停摆状态返回 false，调度器据此跳过派单。
  async _ensureBossAuthReady(hrAccountId, { contextLabel = 'task' } = {}) {
    if (!this.bossAuthStateService || !hrAccountId) return true;
    let row;
    try {
      row = await this.bossAuthStateService.getStateByHr(hrAccountId);
    } catch (err) {
      console.warn(`[scheduler] boss auth readiness check failed for hr_account ${hrAccountId}: ${err.message}`);
      return true; // fail-open
    }
    const key = Number(hrAccountId);
    if (!row) {
      if (this._authPausedNotified.delete(key)) {
        console.log(`[scheduler] boss auth for hr_account ${hrAccountId} recovered; resuming dispatch`);
      }
      return true;
    }
    if (!this._authPausedNotified.has(key)) {
      this._authPausedNotified.add(key);
      console.warn(
        `[scheduler] skipping ${contextLabel} for hr_account ${hrAccountId}: boss_auth_state=${row.state} (${row.reason || 'no_reason'})`
      );
    }
    return false;
  }

  // Returns true when safe to dispatch a run for hrAccountId.
  // Logs the first-time skip per HR so we don't spam on every tick.
  async _ensureTunnelReady(hrAccountId, { contextLabel = 'task' } = {}) {
    if (!this.tunnelService || !hrAccountId) return true;
    let status;
    try {
      status = await this.tunnelService.isHrAccountTunnelReady(hrAccountId);
    } catch (err) {
      console.warn(`[scheduler] tunnel readiness check failed for hr_account ${hrAccountId}: ${err.message}`);
      return true; // fail-open: don't block dispatch if the check itself broke
    }
    if (status.ready) {
      if (this._tunnelOfflineNotified.delete(Number(hrAccountId))) {
        console.log(`[scheduler] tunnel for hr_account ${hrAccountId} recovered; resuming dispatch`);
      }
      return true;
    }
    const key = Number(hrAccountId);
    if (!this._tunnelOfflineNotified.has(key)) {
      this._tunnelOfflineNotified.add(key);
      console.warn(
        `[scheduler] skipping ${contextLabel} for hr_account ${hrAccountId}: tunnel "${status.tunnel?.name || status.tunnel?.id}" offline`
      );
    }
    return false;
  }

  async listSchedules({ hrAccountId, departmentId } = {}) {
    const values = [];
    let whereClause = '';
    if (hrAccountId) {
      values.push(hrAccountId);
      whereClause = `where hr_account_id = $${values.length}`;
    } else if (departmentId) {
      values.push(departmentId);
      whereClause = `where hr_account_id in (select id from hr_accounts where department_id = $${values.length})`;
    }

    const result = await this.pool.query(`
      select
        id,
        job_key,
        task_type,
        cron_expression,
        enabled,
        payload,
        last_run_at,
        updated_at,
        hr_account_id,
        priority,
        cooldown_minutes,
        daily_max_runs
      from scheduled_jobs
      ${whereClause}
      order by priority asc, updated_at desc, id desc
    `, values);

    return result.rows;
  }

  async upsertSchedule({ jobKey, taskType, cronExpression, payload = {}, enabled = true, hrAccountId, priority, cooldownMinutes, dailyMaxRuns }) {
    const result = await this.pool.query(
      `
        insert into scheduled_jobs (
          job_key,
          task_type,
          cron_expression,
          payload,
          enabled,
          hr_account_id,
          priority,
          cooldown_minutes,
          daily_max_runs
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        on conflict (job_key, task_type, coalesce(hr_account_id, 0)) do update
        set cron_expression = excluded.cron_expression,
            payload = excluded.payload,
            enabled = excluded.enabled,
            priority = excluded.priority,
            cooldown_minutes = excluded.cooldown_minutes,
            daily_max_runs = excluded.daily_max_runs,
            updated_at = now()
        returning *
      `,
      [jobKey, taskType, cronExpression, payload, enabled, hrAccountId || null, priority ?? 5, cooldownMinutes ?? 60, dailyMaxRuns ?? 0]
    );

    return result.rows[0];
  }

  async deleteSchedule(id) {
    const result = await this.pool.query(
      `delete from scheduled_jobs where id = $1 returning *`,
      [id]
    );

    if (!result.rows[0]) {
      throw new Error('schedule_not_found');
    }

    return result.rows[0];
  }

  async toggleSchedule(id, enabled) {
    const result = await this.pool.query(
      `update scheduled_jobs set enabled = $2, updated_at = now() where id = $1 returning *`,
      [id, enabled]
    );

    if (!result.rows[0]) {
      throw new Error('schedule_not_found');
    }

    return result.rows[0];
  }

  // --- Work config CRUD ---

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

  startTicker() {
    if (this._tickerStarted) return;
    this._tickerStarted = true;
    this._tickerStopped = false;
    // 立即跑第一拍（与旧 setInterval+立即触发的行为一致，保持现有测试在 20ms 内可断言）。
    this.#tick().catch(() => {});
    this.#scheduleNextTick();
  }

  stopTicker() {
    this._tickerStarted = false;
    this._tickerStopped = true;
    if (this._tickTimer) {
      clearTimeout(this._tickTimer);
      this._tickTimer = null;
    }
  }

  #scheduleNextTick() {
    if (this._tickerStopped) return;
    const delay = computeNextTickDelayMs({
      baseMs: this._tickIntervalMs,
      jitterMs: this._tickJitterMs,
      rng: this._rng
    });
    this._tickTimer = setTimeout(() => {
      this._tickTimer = null;
      if (this._tickerStopped) return;
      this.#tick().catch(() => {});
      this.#scheduleNextTick();
    }, delay);
  }

  async #tick() {
    try {
      await this.#reapStaleSourcingRuns();

      // Reap stale task locks so that hung runs don't block subsequent tasks forever.
      // A lock is considered stale when its last heartbeat is older than _staleLockMs.
      if (this.taskLock && this._staleLockMs > 0 && typeof this.taskLock.reapStale === 'function') {
        const reaped = this.taskLock.reapStale({ staleMs: this._staleLockMs });
        for (const holder of reaped) {
          const idleSec = Math.round((holder.idleMs || 0) / 1000);
          console.warn(
            `[scheduler] reaped stale task lock: run ${holder.runId} (${holder.jobKey}/${holder.taskType}) idle ${idleSec}s`
          );
          const ac = this._abortControllers.get(Number(holder.runId));
          if (ac) {
            try { ac.abort(); } catch (_) { /* non-fatal */ }
            this._abortControllers.delete(Number(holder.runId));
          }
          try {
            await this.agentService.failRun({
              runId: holder.runId,
              message: 'stale_lock_reaped',
              payload: {
                reason: 'stale_lock_reaped',
                idleMs: holder.idleMs || null,
                staleLockMs: this._staleLockMs,
                hrAccountId: holder.hrAccountId || null,
                jobKey: holder.jobKey || null,
                taskType: holder.taskType || null
              }
            });
          } catch (err) {
            console.error(`[scheduler] failRun for reaped run ${holder.runId} failed:`, err.message);
          }
        }
      }

      const now = new Date();
      const currentHour = now.getHours();
      const { workStart, workEnd } = getConfiguredWorkHours();
      if (Number.isFinite(workStart) && Number.isFinite(workEnd) && (currentHour < workStart || currentHour >= workEnd)) {
        return;
      }

      await this.#refreshWorkConfigCache();

      // Recruitment Plan v3 dispatcher：在处理 legacy scheduled_jobs 之前，
      // 先把所有有 active plan 的 hr_account 推一步。dispatcher 自己负责
      // 工作时间 / 当前 Slot 判定 / taskLock 检查，这里只触发 tick。
      // 异常被 dispatcher 内部 catch 并按 hr 维度记日志，不会冒泡。
      if (this.planDispatcher && typeof this.planDispatcher.tick === 'function') {
        try {
          await this.planDispatcher.tick(now);
        } catch (err) {
          console.error(`[scheduler] plan dispatcher tick failed: ${err.message}`);
        }
      }

      const schedules = await this.listSchedules();

      // Group schedules by hr_account_id
      const byAccount = new Map();
      const legacySchedules = [];

      for (const schedule of schedules) {
        if (!schedule.enabled) continue;
        const hrId = schedule.hr_account_id || null;

        if (hrId && this._workConfigCache.has(Number(hrId))) {
          const key = Number(hrId);
          if (!byAccount.has(key)) byAccount.set(key, []);
          byAccount.get(key).push(schedule);
        } else {
          legacySchedules.push(schedule);
        }
      }

      // Queue mode: for each HR account with work config
      for (const [hrAccountId, roster] of byAccount) {
        const workConfig = this._workConfigCache.get(hrAccountId);
        if (!workConfig || !workConfig.enabled) continue;

        // Plan-priority gate：HR 一旦配置了非空 Recruitment Plan，
        // 旧 scheduled_jobs 的派单全部交给 Plan dispatcher（待续接入）。
        // 当前阶段：Plan 存在则跳过老 cron，避免双轨重复打招呼。
        if (await this._shouldDeferToPlan(hrAccountId)) continue;

        if (this.taskLock?.isBusy(hrAccountId)) {
          const holder = this.taskLock.getHolder(hrAccountId);
          console.log(`[scheduler:queue] hr_account ${hrAccountId} busy: run ${holder?.runId} (${holder?.jobKey}/${holder?.taskType})`);
          continue;
        }

        if (!isInWorkWindow(workConfig.work_windows, now)) continue;

        // Tunnel gate: if this HR is bound to an enabled tunnel that is currently
        // offline, skip dispatch entirely rather than creating a run that will fail.
        if (!(await this._ensureTunnelReady(hrAccountId, { contextLabel: 'queue dispatch' }))) continue;

        // BOSS 登录失效 / 风控验证闸门：避免对同一 HR 反复派出注定失败的任务。
        if (!(await this._ensureBossAuthReady(hrAccountId, { contextLabel: 'queue dispatch' }))) continue;

        const nextTask = await this.#pickNextTask(roster, hrAccountId, now);
        if (!nextTask) continue;

        try {
          await this.triggerSchedule(nextTask.id);
        } catch (triggerError) {
          if (triggerError.message === 'task_already_running') continue;
          console.error(`[scheduler:queue] trigger failed for schedule ${nextTask.id} (${nextTask.job_key}/${nextTask.task_type}):`, triggerError);
        }
      }

      // Legacy mode: per-schedule independent timing
      for (const schedule of legacySchedules) {
        const hrAccountId = schedule.hr_account_id || null;
        if (await this._shouldDeferToPlan(hrAccountId)) continue;
        if (this.taskLock?.isBusy(hrAccountId)) {
          const holder = this.taskLock.getHolder(hrAccountId);
          console.log(`[scheduler] schedule ${schedule.id} skipped: lock held by run ${holder?.runId} (${holder?.jobKey}/${holder?.taskType}) for hr_account ${hrAccountId || 'global'}`);
          continue;
        }

        // 即便 schedule 走 legacy 分支，也要遵守 HR 工作时间窗口
        if (hrAccountId) {
          const workConfig = this._workConfigCache.get(hrAccountId);
          if (workConfig && workConfig.enabled && !isInWorkWindow(workConfig.work_windows, now)) {
            continue;
          }
        }

        if (isSourceScheduleBlocked(schedule, now)) {
          continue;
        }

        if (this.#shouldRunNow(schedule, now)) {
          if (!(await this._ensureTunnelReady(hrAccountId, { contextLabel: `schedule ${schedule.id}` }))) continue;
          if (!(await this._ensureBossAuthReady(hrAccountId, { contextLabel: `schedule ${schedule.id}` }))) continue;
          try {
            await this.triggerSchedule(schedule.id);
          } catch (triggerError) {
            if (triggerError.message === 'task_already_running') continue;
            console.error(`[scheduler] trigger failed for schedule ${schedule.id} (${schedule.job_key}/${schedule.task_type}):`, triggerError);
          }
        }
      }
    } catch (tickError) {
      console.error('[scheduler] tick failed:', tickError);
    }
  }

  async #reapStaleSourcingRuns() {
    if (!this._staleLockMs || this._staleLockMs <= 0) return;
    const staleMinutes = Math.max(5, Math.round(this._staleLockMs / 60_000));
    try {
      // 仍持有 in-memory taskLock 的 run 视为活跃，绝不回收。
      // 这一步是 P1 级安全网：避免 sourcing_runs.updated_at 因任何原因没有被
      // 心跳更新（旧版本服务、心跳失败等）时误杀正在使用浏览器的健康任务。
      const liveRunIds = (this.taskLock?.getAllHolders?.() || [])
        .map((h) => Number(h?.runId))
        .filter((id) => Number.isFinite(id) && id > 0);

      const result = await this.pool.query(
        `
          update sourcing_runs
          set status = 'failed',
              completed_at = now(),
              updated_at = now()
          where status in ('pending', 'running')
            and updated_at < now() - ($1 || ' minutes')::interval
            and ($2::int[] is null or not (id = any($2::int[])))
          returning id, hr_account_id, mode, job_id, status as previous_status
        `,
        [staleMinutes, liveRunIds.length ? liveRunIds : null]
      );
      for (const row of result.rows) {
        console.warn(`[scheduler] reaped stale sourcing_run ${row.id} (${row.mode || 'unknown'}) idle > ${staleMinutes}m`);
        // 释放可能仍占用的浏览器实例
        try {
          await this.pool.query(
            `update browser_instances
             set status = case when status = 'busy' then 'idle' else status end,
                 current_run_id = null,
                 updated_at = now()
             where current_run_id = $1`,
            [row.id]
          );
        } catch (err) {
          console.error(`[scheduler] release browser_instance for stale run ${row.id} failed:`, err.message);
        }
        try {
          await this.agentService.recordRunEvent({
            runId: row.id,
            eventId: `run-reaped:${row.id}:${Date.now()}`,
            occurredAt: new Date().toISOString(),
            eventType: 'run_reaped',
            stage: 'complete',
            message: `run reaped after ${staleMinutes} minutes idle`,
            payload: { reason: 'stale_run_reaped', staleMinutes }
          });
        } catch (err) {
          // Non-fatal
        }
      }
    } catch (err) {
      console.error('[scheduler] reapStaleSourcingRuns failed:', err.message);
    }
  }

  async #refreshWorkConfigCache() {
    const now = Date.now();
    if (now - this._workConfigCacheTime < 30_000 && this._workConfigCache.size > 0) return;

    try {
      const result = await this.pool.query('select * from hr_account_work_config');
      this._workConfigCache.clear();
      for (const row of result.rows) {
        this._workConfigCache.set(Number(row.hr_account_id), row);
      }
      this._workConfigCacheTime = now;
    } catch (err) {
      if (!err.message?.includes('does not exist')) {
        console.error('[scheduler] work config cache refresh failed:', err.message);
      }
    }
  }

  async #pickNextTask(roster, hrAccountId, now) {
    const eligible = [];

    for (const task of roster) {
      if (isSourceScheduleBlocked(task, now)) {
        continue;
      }

      const cooldownMs = (task.cooldown_minutes || 60) * 60_000;
      if (task.last_run_at) {
        const elapsed = now.getTime() - new Date(task.last_run_at).getTime();
        if (elapsed < cooldownMs) continue;
      }

      if (task.daily_max_runs && task.daily_max_runs > 0) {
        const todayCount = await this.#getTodayRunCount(task.job_key, task.task_type, hrAccountId);
        if (todayCount >= task.daily_max_runs) continue;
      }

      eligible.push(task);
    }

    if (eligible.length === 0) return null;

    // Sort: priority ASC (lower = higher priority), then last_run_at ASC (longest wait first)
    eligible.sort((a, b) => {
      const pDiff = (a.priority || 5) - (b.priority || 5);
      if (pDiff !== 0) return pDiff;
      const aTime = a.last_run_at ? new Date(a.last_run_at).getTime() : 0;
      const bTime = b.last_run_at ? new Date(b.last_run_at).getTime() : 0;
      return aTime - bTime;
    });

    return eligible[0];
  }

  async #getTodayRunCount(jobKey, taskType, hrAccountId) {
    const result = await this.pool.query(
      `select count(*) from sourcing_runs sr
       join jobs j on j.id = sr.job_id
       where j.job_key = $1 and sr.mode = $2
         and sr.hr_account_id = $3
         and sr.created_at >= current_date`,
      [jobKey, taskType, hrAccountId]
    );
    return parseInt(result.rows[0].count, 10);
  }

  #shouldRunNow(schedule, now) {
    const payload = schedule.payload || {};
    const hasTimeRanges = payload.timeRanges && payload.timeRanges.length > 0;
    const hasPayloadInterval = payload.intervalMinutes && payload.intervalMinutes > 0;

    const cron = schedule.cron_expression;
    if (cron && cron.trim() && !hasTimeRanges && !hasPayloadInterval) {
      if (!matchesCronExpression(cron, now)) return false;
      if (schedule.last_run_at) {
        const elapsedMs = now.getTime() - new Date(schedule.last_run_at).getTime();
        if (elapsedMs < 59_000) return false;
      }
      return true;
    }

    const intervalMinutes = payload.intervalMinutes ?? 0;

    if (!intervalMinutes || intervalMinutes <= 0) return false;

    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const currentTotalMinutes = currentHour * 60 + currentMinute;

    const timeRanges = payload.timeRanges && payload.timeRanges.length
      ? payload.timeRanges
      : [{ startHour: payload.startHour ?? 0, startMinute: payload.startMinute ?? 0, endHour: 23, endMinute: 59 }];

    let inRange = false;
    for (const range of timeRanges) {
      const rangeStart = (range.startHour ?? 0) * 60 + (range.startMinute ?? 0);
      const rangeEnd = (range.endHour ?? 23) * 60 + (range.endMinute ?? 59);
      if (currentTotalMinutes >= rangeStart && currentTotalMinutes <= rangeEnd) {
        const minutesSinceRangeStart = currentTotalMinutes - rangeStart;
        if (minutesSinceRangeStart % intervalMinutes === 0) {
          inRange = true;
          break;
        }
      }
    }

    if (!inRange) return false;

    if (schedule.last_run_at) {
      const lastRun = new Date(schedule.last_run_at);
      const elapsedMs = now.getTime() - lastRun.getTime();
      if (elapsedMs < (intervalMinutes - 1) * 60_000) return false;
    }

    return true;
  }

  async stopRun(runId) {
    const ac = this._abortControllers.get(runId);
    if (!ac) {
      return { ok: false, reason: 'no_active_task', message: '未找到正在执行的任务' };
    }
    ac.abort();
    return { ok: true, runId, message: '已发送停止信号，任务将在当前步骤完成后停止' };
  }

  // 已配置 Agent 排班(非空 Recruitment Plan) → 旧 scheduled_jobs 派单全停,
  // 包括手动触发也不行(避免 plan / legacy 双轨执行混淆 audit、绕开 plan 配额管控)。
  // 自动 tick 已经在 _shouldDeferToPlan 那一道挡住,这里给 3 个 manual 入口加同样的闸门。
  // fail-open:planService 未注入 / 抛错时不阻塞老行为。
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

  async triggerSchedule(id, { manualTrigger = false } = {}) {
    const schedule = await this.#findScheduleById(id);
    await this.#throwIfPlanActive(schedule.hr_account_id);
    return this.#startJobTask({
      jobKey: schedule.job_key,
      taskType: schedule.task_type,
      schedule,
      manualTrigger
    });
  }

  async triggerScheduleByJobTask(jobKey, taskType) {
    const schedule = await this.#findScheduleByJobTask(jobKey, taskType);
    await this.#throwIfPlanActive(schedule.hr_account_id);
    return this.#startJobTask({
      jobKey: schedule.job_key,
      taskType: schedule.task_type,
      schedule
    });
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

  async #findScheduleById(id) {
    const scheduleResult = await this.pool.query(
      `
        select *
        from scheduled_jobs
        where id = $1
        limit 1
      `,
      [id]
    );

    const schedule = scheduleResult.rows[0];
    if (!schedule) {
      throw new Error('schedule_not_found');
    }

    return schedule;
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

function matchesCronExpression(cronExpression, date) {
  const parts = cronExpression.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;

  return matchesCronField(minute, date.getMinutes())
    && matchesCronField(hour, date.getHours())
    && matchesCronField(dayOfMonth, date.getDate())
    && matchesCronField(month, date.getMonth() + 1)
    && matchesCronField(dayOfWeek, date.getDay());
}

function matchesCronField(field, value) {
  if (field === '*') return true;

  if (field.includes(',')) {
    return field.split(',').some((part) => matchesCronField(part.trim(), value));
  }

  if (field.includes('/')) {
    const [range, step] = field.split('/');
    const stepNum = parseInt(step, 10);
    if (isNaN(stepNum) || stepNum <= 0) return false;
    if (range === '*') return value % stepNum === 0;
    const start = parseInt(range, 10);
    return value >= start && (value - start) % stepNum === 0;
  }

  if (field.includes('-')) {
    const [from, to] = field.split('-').map(Number);
    return value >= from && value <= to;
  }

  return parseInt(field, 10) === value;
}

function isInWorkWindow(workWindows, now) {
  if (!workWindows || !Array.isArray(workWindows) || workWindows.length === 0) return true;

  const currentTotalMinutes = now.getHours() * 60 + now.getMinutes();

  for (const window of workWindows) {
    const [startH, startM] = (window.start || '00:00').split(':').map(Number);
    const [endH, endM] = (window.end || '23:59').split(':').map(Number);
    const startTotal = startH * 60 + startM;
    const endTotal = endH * 60 + endM;

    if (currentTotalMinutes >= startTotal && currentTotalMinutes <= endTotal) {
      return true;
    }
  }

  return false;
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
  matchesCronExpression,
  isInWorkWindow,
  computeNextTickDelayMs
};
