// PlanDispatcherService — Recruitment Plan v3 的 Slot 状态机执行器
//
// 设计意图：
//  - 每次 tick：找到该 BOSS 账号当前应该跑的 Slot；若尚未进入则"进入"
//    (写入 plan_slot_runs 快照锁定)；然后挑一个 pending 的 job 去跑一轮
//    现有 sourceLoopService / followupLoopService。
//  - 一个 tick 只推进一步（一个 job），与 SchedulerService 旧调度对齐：
//    每个 hr_account 同时只允许一个主执行通道。
//  - 末段补打、抢占、配额状态机暂不实现 —— 这些是 P1，留 hook 点。
//
// 外部依赖：
//  - planService.getPlanByBossAccountId(bossAccountId)
//  - planService.hasActivePlan(hrAccountId)（dispatcher 不直接用，scheduler gate 用）
//  - sourceLoopService.run({ runId, jobKey, signal, ...overrides })
//  - followupLoopService.run({ runId, jobKey, mode, signal, ...overrides })
//  - agentService.createRun / recordRunEvent
//  - taskLock.tryAcquire / release / isBusy

const DOW_COUNT = 7;

// ── 纯函数：可独立测试 ───────────────────────────────────────────────────

// 当日的有效 Slot：
// - PRD V3.1（生产路径）：传入 workWindowsByDow，按"当天 Agent 工作 + slot 时间落入工作时间窗"过滤
// - 生产路径（workWindowsByDow 已知）：applicable_days 先决定“今天是否适用”，
//   work_windows_by_dow 再决定“今天工作时间是否覆盖该 slot”。
// - 兼容路径（workWindowsByDow=undefined 显式不传）：仅按 applicable_days[dow] 过滤。
// 目的：现存调用方/测试不带 work hours 时仍按老语义工作；生产 tickForHr 一定带。
// workWindowsByDow=null 视为"虽然知道工作时间但今天没排班" → 仍按工作时间路径返回空。
function selectTodaySlots(slots, dow, workWindowsByDow) {
  const useWorkHoursMode = workWindowsByDow !== undefined;
  if (useWorkHoursMode) {
    const windows = workWindowsByDow && Array.isArray(workWindowsByDow[String(dow)])
      ? workWindowsByDow[String(dow)]
      : null;
    return (slots || [])
      .filter((s) => {
        if (!s.applicable_days?.[dow]) return false;
        if (!windows || windows.length === 0) return false;
        return windows.some((w) => {
          const ws = parseHHMMMinute(w?.start);
          const we = parseHHMMMinute(w?.end);
          if (ws == null || we == null) return false;
          return ws <= s.start_minute && we >= s.end_minute;
        });
      })
      .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id);
  }
  // 兼容路径：旧的 applicable_days[dow] 模式
  return (slots || [])
    .filter((s) => Boolean(s.applicable_days?.[dow]))
    .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id);
}

function parseHHMMMinute(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h < 0 || h > 23 || mm < 0 || mm > 59) return null;
  return h * 60 + mm;
}

// 当前时刻所属 Slot；半开区间 [start, end)
function selectCurrentSlot(todaySlots, currentMinute) {
  return todaySlots.find((s) => s.start_minute <= currentMinute && currentMinute < s.end_minute) || null;
}

function isInWindows(windows, minute) {
  if (!Array.isArray(windows) || windows.length === 0) return false;
  return windows.some((win) => {
    const start = parseHHMMMinute(win?.start);
    const end = parseHHMMMinute(win?.end);
    if (start == null || end == null) return false;
    return start <= minute && minute < end;
  });
}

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

function isInAgentWorkWindow(workConfig, now) {
  if (!workConfig || workConfig.enabled === false) return false;
  const minute = now.getHours() * 60 + now.getMinutes();
  const byDow = workConfig.work_windows_by_dow;
  if (byDow && typeof byDow === 'object' && !Array.isArray(byDow)) {
    return isInWindows(byDow[String(now.getDay())] || [], minute);
  }
  return isInWindows(workConfig.work_windows || [], minute);
}

// "今天最后一个 Greeting Slot"判定 —— 用于末段补打。
// PRD 6.4.3：判定时机锁死在每个 Greeting Slot 进入瞬间；HR 中途插更晚的 Slot
// 不回头修改已经进入的 Slot 的 is_terminal。
function isTerminalGreetingSlot(slot, todaySlots) {
  if (slot?.slot_type !== 'greeting') return false;
  const greetings = todaySlots.filter((s) => s.slot_type === 'greeting');
  if (greetings.length === 0) return false;
  return greetings[greetings.length - 1].id === slot.id;
}

// Allocation Fluctuation：±15% 随机化，下限 = max(1, allocation - 3)
//   PRD 6.4.3 step 5。rng 注入便于测试。
function fluctuateAllocation(allocation, rng = Math.random) {
  const base = Number(allocation);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const jitter = (rng() * 2 - 1) * 0.15; // [-0.15, +0.15]
  const raw = Math.round(base * (1 + jitter));
  const floor = Math.max(1, base - 3);
  return Math.max(floor, raw);
}

// Slot 进入时计算 job 处理顺序：
//   - greeting：allocation 降序，tie-break 用 position 升序（即 UI 添加顺序）
//   - followup：position 升序（不限次数，allocation 字段不存在）
function computeJobOrder(jobs, slotType) {
  const list = (jobs || []).slice();
  if (slotType === 'greeting') {
    list.sort((a, b) => {
      const allocA = Number(a.allocation_target ?? a.allocation ?? 0);
      const allocB = Number(b.allocation_target ?? b.allocation ?? 0);
      if (allocA !== allocB) return allocB - allocA; // allocation 降序
      return Number(a.position ?? 0) - Number(b.position ?? 0);
    });
  } else {
    list.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
  }
  return list;
}

// 从 snapshot.jobs 里挑下一个 pending 的 job
function pickNextPendingJob(snapshot) {
  const jobs = snapshot?.jobs || [];
  return jobs.find((j) => j.status === 'pending') || null;
}

// 把 snapshot.jobs 里指定 job_id 的状态改为 nextStatus，返回新 snapshot（不可变）
function markSnapshotJobStatus(snapshot, jobId, nextStatus, extra = {}) {
  return {
    ...snapshot,
    jobs: (snapshot?.jobs || []).map((j) =>
      Number(j.job_id) === Number(jobId)
        ? { ...j, status: nextStatus, ...extra }
        : j
    )
  };
}

// 给一个 slot.jobs（DB 行形态）构建 snapshot.jobs（含 fluctuation 后的 target）
function buildSnapshotJobs({ slotJobs, slotType, rng = Math.random }) {
  return (slotJobs || []).map((j) => ({
    job_id: Number(j.job_id),
    allocation_original: slotType === 'greeting' ? Number(j.allocation || 0) : null,
    allocation_target: slotType === 'greeting' ? fluctuateAllocation(j.allocation, rng) : null,
    position: Number(j.position || 0),
    status: 'pending',
    // 冻结 plan_slot_jobs.metadata 进 snapshot,避免 slot/job 后续被改但本次 run 仍要按
    // "进入瞬间的配置"执行。followup 用到 metadata.interactionTypes(每岗位独立交互方式)。
    metadata: (j.metadata && typeof j.metadata === 'object' && !Array.isArray(j.metadata))
      ? { ...j.metadata }
      : {}
  }));
}

function shouldRebuildSlotRunForSlot(slotRun, slot) {
  const snap = slotRun?.snapshot;
  if (!snap || typeof snap !== 'object') return true;
  if (snap.slot_type !== slot?.slot_type) return true;
  if (snap.start_minute !== undefined && Number(snap.start_minute) !== Number(slot?.start_minute)) return true;
  if (snap.end_minute !== undefined && Number(snap.end_minute) !== Number(slot?.end_minute)) return true;
  if (Array.isArray(snap.applicable_days)
    && JSON.stringify(normalizeApplicableDays(snap.applicable_days)) !== JSON.stringify(normalizeApplicableDays(slot?.applicable_days))) {
    return true;
  }
  const snapshotJobs = Array.isArray(snap.jobs) ? snap.jobs : [];
  const canCompareJobConfig = snapshotJobs.every((job) => Object.prototype.hasOwnProperty.call(job, 'allocation_original'));
  if (!canCompareJobConfig) return false;
  return JSON.stringify(snapshotJobConfigSignature(snap)) !== JSON.stringify(slotJobConfigSignature(slot));
}

function normalizeApplicableDays(days) {
  return Array.from({ length: DOW_COUNT }, (_, index) => Boolean(days?.[index]));
}

function slotJobConfigSignature(slot) {
  const slotType = slot?.slot_type;
  return (slot?.jobs || [])
    .map((job) => ({
      job_id: Number(job.job_id),
      position: Number(job.position || 0),
      allocation_original: slotType === 'greeting' ? Number(job.allocation || 0) : null
    }))
    .sort((a, b) => a.job_id - b.job_id);
}

function snapshotJobConfigSignature(snapshot) {
  const slotType = snapshot?.slot_type;
  return (snapshot?.jobs || [])
    .map((job) => ({
      job_id: Number(job.job_id),
      position: Number(job.position || 0),
      allocation_original: slotType === 'greeting' ? Number(job.allocation_original || 0) : null
    }))
    .sort((a, b) => a.job_id - b.job_id);
}

function normalizeConcurrency(value, defaultValue) {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultValue;
  }
  return parsed;
}

// ── Service ───────────────────────────────────────────────────────────────

// TODO(P1-3): #runTerminalAbsorb 与 #runJobInSlot 故意保留 ~90% 的重复结构，
// 暂未抽取成统一 helper。原因：
//   1) 末段补打路径不可逆（一旦 sourceLoop 真正打过招呼，就无法回滚），
//      在 P1-1 这一轮先以"两条独立路径 + 显式审查"换确定性；
//   2) P1-3 配额状态机会同时改造这两条路径（acquire / heartbeat / 事件记录
//      都要随 quota 状态联动），届时一起抽取并做一次完整 audit pass 更安全。
// 漂移风险提示：在抽取动作完成前，**对 taskLock 获取/释放、心跳、事件记录、
// 失败分流（task_already_running vs 真错）的任何修改都必须同时落到这两个方法
// 上**，否则末段补打和普通 Slot 任务的行为会悄悄分叉。
class PlanDispatcherService {
  constructor({
    pool,
    planService,
    agentService,
    sourceLoopService = null,
    followupLoopService = null,
    reconcileLoopService = null,
    taskLock = null,
    quotaService = null,
    runtimeStateService = null,
    hrConcurrency = 10,
    inboxDrainMaxThreads = 30,
    periodicInboxDrainIntervalMs = 60_000,
    periodicInboxDrainIntervalJitterMs = 0,
    rng = Math.random
  }) {
    this.pool = pool;
    this.planService = planService;
    this.agentService = agentService;
    this.sourceLoopService = sourceLoopService;
    this.followupLoopService = followupLoopService;
    this.reconcileLoopService = reconcileLoopService;
    this.taskLock = taskLock;
    this.quotaService = quotaService;
    this.runtimeStateService = runtimeStateService;
    this.hrConcurrency = normalizeConcurrency(hrConcurrency, 10);
    this.inboxDrainMaxThreads = inboxDrainMaxThreads;
    this.periodicInboxDrainIntervalMs = periodicInboxDrainIntervalMs;
    this.periodicInboxDrainIntervalJitterMs = Math.max(
      0,
      Number(periodicInboxDrainIntervalJitterMs) || 0
    );
    // 改为存"下次允许触发的绝对时刻"，写入时叠加 [0, jitter] 的非负随机量。
    // 旧字段 _periodicInboxDrainLastAt 改名后语义更准确。
    this._periodicInboxDrainNextDueAt = new Map();
    this.rng = rng;
  }

  // 每个调度 tick 调一次。返回处理过的 hr_account 数。
  async tick(now = new Date()) {
    const hrAccounts = await this.#listHrAccountsWithActivePlan();
    let processed = 0;
    let nextIndex = 0;
    const workerCount = Math.min(this.hrConcurrency, hrAccounts.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < hrAccounts.length) {
        const hrAccountId = hrAccounts[nextIndex];
        nextIndex += 1;
        try {
          const handled = await this.tickForHr(hrAccountId, now);
          if (handled) processed += 1;
        } catch (err) {
          console.error(`[plan-dispatcher] tickForHr ${hrAccountId} failed: ${err.message}`);
        }
      }
    });
    await Promise.all(workers);
    return processed;
  }

  async tickForHr(hrAccountId, now = new Date()) {
    if (!hrAccountId) return false;
    if (this.taskLock?.isBusy(hrAccountId)) return false;

    const bossAccountId = await this.#findBossAccountForHr(hrAccountId);
    if (!bossAccountId) return false;

    // PIP 三态（PRD §6.6.3）：HR 主动暂停 / PIP 上下架时，dispatcher 全停。
    // 注意 fail-open：runtimeStateService 未注入时保持原行为，便于现有测试无须改动。
    if (this.runtimeStateService) {
      try {
        const runtime = await this.runtimeStateService.getState({ bossAccountId });
        if (runtime && runtime.pause_state !== 'running') return false;
      } catch (err) {
        // 读不到运行态不阻塞调度；记 warn 但继续。view_mode 不影响 dispatcher，
        // 仅在 live-view endpoints 拦截。
        console.warn(`[plan-dispatcher] runtimeStateService.getState failed: ${err.message}`);
      }
    }

    const plan = await this.planService.getPlanByBossAccountId(bossAccountId);
    if (!plan || plan.status !== 'active' || (plan.slots || []).length === 0) return false;

    const workConfig = await this.#fetchWorkConfig(hrAccountId);
    const workWindowsByDow = workConfig?.work_windows_by_dow != null
      ? workConfig.work_windows_by_dow
      : undefined;
    const inAgentWorkWindow = isInAgentWorkWindow(workConfig, now);

    const dow = now.getDay();
    const minute = now.getHours() * 60 + now.getMinutes();
    const todaySlots = selectTodaySlots(plan.slots, dow, workWindowsByDow);
    const currentSlot = selectCurrentSlot(todaySlots, minute);

    // 每 tick 兜底关掉已经过 end_minute 但仍 'running' 的 plan_slot_run。
    //   - 最常见是复聊(followup)slot：#resetFollowupSlotForNextRound 不会主动
    //     mark completed，整段只能靠这里收尾。
    //   - 末段补打(greeting + is_terminal)若跨过 end_minute 还没跑完，也走这里。
    // 通过 end_minute <= minute 过滤天然排除 currentSlot（其 end_minute > minute），
    // 因此即便 currentSlot 还在跑也不会被误关。
    // 修复前这段只在 currentSlot=null 时触发，导致复聊时段过去后，它的 slot_run
    // 直到当天所有 slot 都结束才被关；期间 /api/plans/me/current 始终把它当
    // current 返回，前端高亮成"进行中"——视觉上排在后续已完成的招呼 slot 上方。
    const endedSlots = todaySlots.filter((s) => s.end_minute <= minute);
    const closedStale = endedSlots.length > 0
      ? await this.#closeStaleRunningSlotRuns(endedSlots)
      : 0;

    if (!currentSlot) {
      // 整日 slot 全部结束或还未开始：如果仍处于 Agent 工作时间内，按 HR 维度
      // 周期性跑一次 inbox_drain，避免没有 Slot 的空挡期间红点持续积压。
      if (inAgentWorkWindow) {
        const drained = await this.#maybeRunPeriodicInboxDrain({
          hrAccountId,
          now,
          slotRun: null,
          currentSlot: null
        });
        if (drained) return true;
      }
      return closedStale > 0;
    }

    let slotRun = await this.#findTodaySlotRun(currentSlot.id);
    if (!slotRun) {
      slotRun = await this.#enterSlot({ slot: currentSlot, todaySlots, plan, hrAccountId });
    }
    if (!slotRun) return false;

    // 服务重启/进程被杀时，in-memory taskLock 会丢失，但 DB snapshot 可能仍停在
    // job/terminal_absorb/reconcile = running。此时如果直接按下面的串行保护 return false，
    // 当前 slot 会一直卡住（典型：run 556），后续任务也不会再派发。
    // 只有注入 taskLock 且当前 HR 没有 holder 时才恢复；没有 taskLock 的旧部署无法判断
    // “真的还在跑”还是“进程已丢”，保持原行为更安全。
    const recoveredStaleTask = await this.#recoverStaleRunningSnapshotTasks({ slotRun, hrAccountId });
    if (recoveredStaleTask) return true;

    // 串行保护：如果 snapshot 里已有 job 处于 running 状态（上一 tick 启动后还没回写
    // completed/pending），本 tick 不再启动新 job —— 同一浏览器实例不能并发跑两个 loop，
    // 否则会互相抢 BOSS tab 焦点。等下一 tick 再看。
    const hasRunningJob = (slotRun.snapshot?.jobs || []).some((j) => j.status === 'running');
    if (hasRunningJob) {
      return false;
    }

    // 同一天已经生成过 plan_slot_runs 后，HR 可能把当前 slot 从 followup 改成
    // greeting（或改 allocation / 岗位列表）。旧逻辑会复用旧 snapshot.jobs，
    // 但执行类型却用 currentSlot.slot_type，形成“greeting + allocation_target=null”
    // 的混合态，sourceLoop 只能回落到默认 targetCount=3。这里在没有正在跑的
    // job 时废弃旧快照并按当前 slot 重新进入，保证执行类型和 allocation 同源。
    if (shouldRebuildSlotRunForSlot(slotRun, currentSlot)) {
      slotRun = await this.#replaceSlotRunForCurrentConfig({
        slotRun,
        slot: currentSlot,
        todaySlots,
        plan,
        hrAccountId
      });
      if (!slotRun) return false;
    }

    // PRD §6.4.5 v3.2.1:drain 是 HR 全局任务,不绑定 slot 生命周期 —— 即便 slot_run
    // 已被 #maybeRunTerminalAbsorb 标 completed(slot 内所有 job 跑完了),只要 snapshot
    // 上有 inbox_drain_pending,本 tick 仍要清掉积压。否则积压会一直晾到下一时段。
    if (slotRun.snapshot?.inbox_drain_pending) {
      const drained = await this.#runInboxDrain({ slotRun, currentSlot, hrAccountId, trigger: 'pending' });
      // drain 不论成功失败都返回 true (本 tick 做事了);下一次 tick 再 pickNextPendingJob
      return drained;
    }

    if (inAgentWorkWindow) {
      const drained = await this.#maybeRunPeriodicInboxDrain({
        hrAccountId,
        now,
        slotRun,
        currentSlot
      });
      if (drained) return true;
    }

    // slot_run 已 completed / skipped 且没 drain 任务 → 本 slot 已收尾,本 tick 不再做事
    if (slotRun.status !== 'running') return false;

    const nextJob = pickNextPendingJob(slotRun.snapshot);
    if (!nextJob) {
      if (currentSlot.slot_type === 'followup' && (slotRun.snapshot?.jobs || []).length > 0) {
        await this.#resetFollowupSlotForNextRound(slotRun.id, slotRun.snapshot);
        return true;
      }
      // 所有普通 allocation 都跑完了。是否需要末段补打？
      const handled = await this.#maybeRunTerminalAbsorb({
        slotRun,
        currentSlot,
        hrAccountId
      });
      return handled;
    }

    return await this.#runJobInSlot({
      slotRun,
      jobEntry: nextJob,
      slotType: currentSlot.slot_type,
      hrAccountId
    });
  }

  // ── 内部读 ─────────────────────────────────────────────────────────────

  async #listHrAccountsWithActivePlan() {
    const result = await this.pool.query(
      `select distinct p.hr_account_id
         from recruitment_plans p
        where p.status = 'active'
          and exists (select 1 from plan_slots s where s.plan_id = p.id)`
    );
    return result.rows.map((r) => Number(r.hr_account_id)).filter(Boolean);
  }

  async #findBossAccountForHr(hrAccountId) {
    const result = await this.pool.query(
      `select id from boss_accounts
        where hr_account_id = $1 and status = 'active'
        order by id asc limit 1`,
      [hrAccountId]
    );
    return result.rows[0]?.id || null;
  }

  // PRD V3.1：Slot / HR 级 periodic drain 都以 Agent 工作时间为准。
  // fail-soft：work_config 表查询失败（旧测试 / 未启用新 schema）时返回 null，
  // 让上层 tickForHr 回退到旧的 applicable_days 模式，并禁用 periodic drain。
  async #fetchWorkConfig(hrAccountId) {
    try {
      const result = await this.pool.query(
        `select work_windows, work_windows_by_dow, enabled
           from hr_account_work_config
          where hr_account_id = $1 limit 1`,
        [hrAccountId]
      );
      return normalizeWorkConfigRow(result.rows[0]);
    } catch (err) {
      return null;
    }
  }

  #isPeriodicInboxDrainDue(hrAccountId, now) {
    const interval = Number(this.periodicInboxDrainIntervalMs || 0);
    if (!Number.isFinite(interval) || interval <= 0) return false;
    const nextDueAt = Number(this._periodicInboxDrainNextDueAt.get(Number(hrAccountId)) || 0);
    // 保留 1s scheduler 容差 —— tick 可能在 nextDue 前一点点的位置触发。
    const schedulerSlackMs = 1000;
    return !nextDueAt || now.getTime() >= nextDueAt - schedulerSlackMs;
  }

  async #maybeRunPeriodicInboxDrain({ hrAccountId, now, slotRun = null, currentSlot = null }) {
    if (!this.#isPeriodicInboxDrainDue(hrAccountId, now)) return false;
    const interval = Number(this.periodicInboxDrainIntervalMs || 0);
    // jitter 永远非负，保证最小间隔不会比 baseline 更激进，但上限随机散开。
    const extra = this.periodicInboxDrainIntervalJitterMs > 0
      ? Math.floor(this.rng() * this.periodicInboxDrainIntervalJitterMs)
      : 0;
    this._periodicInboxDrainNextDueAt.set(Number(hrAccountId), now.getTime() + interval + extra);
    return await this.#runInboxDrain({
      slotRun,
      currentSlot,
      hrAccountId,
      trigger: 'periodic'
    });
  }

  async #findTodaySlotRun(slotId) {
    const result = await this.pool.query(
      `select * from plan_slot_runs
        where slot_id = $1
          and run_date = current_date
        order by id desc limit 1`,
      [slotId]
    );
    return result.rows[0] || null;
  }

  async #findJobKey(jobId) {
    const result = await this.pool.query(
      `select job_key from jobs where id = $1 limit 1`,
      [jobId]
    );
    return result.rows[0]?.job_key || null;
  }

  // inbox_drain 用：列出该 HR 名下所有 active job。drain 不再按 snapshot.jobs 跑
  // 当前 slot 那一小撮岗位，而是按 HR 全局岗位 pre-cache jobContext，配合
  // followup-loop 里 per-thread encryptJobId 路由（PRD §6.4.5）。
  //
  // 注意：jobs 表 status 默认值是 'open'(不是 'active' —— 'active' 是 hr_accounts/
  // boss_accounts/plans 的用法)。最初写错过一次，导致 drain 进入"无 active job"分支
  // 默默清掉 inbox_drain_pending 标记,生产现场表现为"红点完全不消"。
  async #getJobSourcingCustomization(jobId) {
    if (!jobId) return null;
    const result = await this.pool.query(
      'select sourcing_customization from jobs where id = $1 limit 1',
      [jobId]
    );
    const value = result.rows[0]?.sourcing_customization;
    return value && typeof value === 'object' ? value : null;
  }

  async #listHrActiveJobs(hrAccountId) {
    const result = await this.pool.query(
      `select id, job_key, boss_encrypt_job_id, sourcing_customization
         from jobs
        where hr_account_id = $1 and status = 'open'
        order by id asc`,
      [hrAccountId]
    );
    return result.rows || [];
  }

  // ── 内部写 ─────────────────────────────────────────────────────────────

  async #enterSlot({ slot, todaySlots, plan, hrAccountId }) {
    const isTerminal = isTerminalGreetingSlot(slot, todaySlots);
    const snapshotJobs = buildSnapshotJobs({
      slotJobs: slot.jobs || [],
      slotType: slot.slot_type,
      rng: this.rng
    });
    const ordered = computeJobOrder(snapshotJobs, slot.slot_type);
    const baseSnapshot = {
      slot_type: slot.slot_type,
      start_minute: slot.start_minute,
      end_minute: slot.end_minute,
      applicable_days: slot.applicable_days,
      is_terminal: isTerminal,
      jobs: ordered
    };

    // PRD §6.4.5:inbox drain 是 HR 全局任务,不绑定 slot 生命周期。slot 切换时
    // 把上一个 slot_run 上未清干净的 inbox_drain_pending 带到新 slot_run,
    // 否则红点积压(residualBadge>0)会卡死在已过期的 slot_run 上,
    // 新 slot 直接派 greeting 不会再 drain(实证 run 405→406:slot 8 drain 后
    // residual=270,slot 9 起 greeting 而不是续 drain)。
    const carryRes = await this.pool.query(
      `select snapshot from plan_slot_runs
        where plan_id = $1
          and run_date = current_date
          and snapshot @> '{"inbox_drain_pending": true}'
        order by id desc
        limit 1`,
      [plan.id]
    );
    if (carryRes.rows[0]?.snapshot?.inbox_drain_pending) {
      baseSnapshot.inbox_drain_pending = true;
      baseSnapshot.inbox_drain_pending_at = carryRes.rows[0].snapshot.inbox_drain_pending_at
        || new Date().toISOString();
      if (carryRes.rows[0].snapshot.inbox_drain_pending_residual !== undefined) {
        baseSnapshot.inbox_drain_pending_residual = carryRes.rows[0].snapshot.inbox_drain_pending_residual;
      }
    }

    // PRD §6.5.1 + §6.5.3：Greeting Slot 进入瞬间触发 Sync(retry-then-skip)。
    // 失败 → 写一行 status='skipped'、snapshot.skip_reason='quota_sync_failed' 的
    //   plan_slot_run，避免本 tick 反复重试，让审计可见。
    // 注意：这里只对 greeting 做；followup 不消耗 BOSS chat quota，没必要 sync。
    if (slot.slot_type === 'greeting' && this.quotaService) {
      const syncResult = await this.quotaService.syncWithRetry({ hrAccountId });
      if (!syncResult.ok) {
        const skippedSnapshot = {
          ...baseSnapshot,
          skip_reason: 'quota_sync_failed',
          quota_sync: {
            attempts: syncResult.attempts,
            error: syncResult.error
          }
        };
        const skippedResult = await this.pool.query(
          `insert into plan_slot_runs (slot_id, plan_id, run_date, is_terminal, status, snapshot, started_at, finished_at)
           values ($1, $2, current_date, $3, 'skipped', $4, now(), now())
           returning *`,
          [slot.id, plan.id, isTerminal, skippedSnapshot]
        );
        return skippedResult.rows[0];
      }
    }

    const result = await this.pool.query(
      `insert into plan_slot_runs (slot_id, plan_id, run_date, is_terminal, status, snapshot, started_at)
       values ($1, $2, current_date, $3, 'running', $4, now())
       returning *`,
      [slot.id, plan.id, isTerminal, baseSnapshot]
    );
    return result.rows[0];
  }

  async #replaceSlotRunForCurrentConfig({ slotRun, slot, todaySlots, plan, hrAccountId }) {
    const replacedSnapshot = {
      ...(slotRun.snapshot || {}),
      replaced_by_current_slot_config: true,
      replaced_at: new Date().toISOString(),
      replacement_reason: 'slot_config_changed_after_slot_run_created',
      current_slot_type: slot.slot_type
    };
    await this.pool.query(
      `update plan_slot_runs
          set status = 'aborted', snapshot = $2, finished_at = now(), updated_at = now()
        where id = $1`,
      [slotRun.id, replacedSnapshot]
    );
    return await this.#enterSlot({ slot, todaySlots, plan, hrAccountId });
  }

  async #updateSlotRunSnapshot(slotRunId, nextSnapshot) {
    await this.pool.query(
      `update plan_slot_runs set snapshot = $2, updated_at = now() where id = $1`,
      [slotRunId, nextSnapshot]
    );
  }

  async #markSlotRunCompleted(slotRunId) {
    await this.pool.query(
      `update plan_slot_runs
          set status = 'completed', finished_at = now(), updated_at = now()
        where id = $1`,
      [slotRunId]
    );
  }

  // Followup Slot 是"时段内持续处理"语义：一轮内所有岗位都 completed/skipped 后，
  // 只要当前 tick 仍命中该 Slot，就不关闭 plan_slot_run，而是把岗位快照重置为
  // pending，下一 tick 继续从 position 最小的岗位开始跑新一轮。时段结束后由
  // tickForHr 入口的 #closeStaleRunningSlotRuns(endedSlots) 兜底 mark completed
  // —— 不需要等到当天所有 slot 都结束，只要 followup slot 自己的 end_minute 过了
  // 就会在下一 tick 被关掉。
  async #resetFollowupSlotForNextRound(slotRunId, snapshot) {
    const currentRound = Number(snapshot?.followup_loop_round || 1);
    const nextSnapshot = {
      ...snapshot,
      followup_loop_round: currentRound + 1,
      followup_loop_last_reset_at: new Date().toISOString(),
      jobs: (snapshot?.jobs || []).map((job) => {
        const nextJob = { ...job, status: 'pending' };
        delete nextJob.started_at;
        delete nextJob.finished_at;
        delete nextJob.run_id;
        delete nextJob.skip_reason;
        return nextJob;
      })
    };
    await this.#updateSlotRunSnapshot(slotRunId, nextSnapshot);
  }

  // ── 末段补打（Terminal Greeting Slot Absorb，PRD 6.4.3）─────────────────
  //
  // 触发条件：
  //   - is_terminal=true（在进入 Slot 时已经快照锁定）
  //   - snapshot.jobs 全部 status='completed'
  //   - terminal_absorb 还未存在 / 状态为 pending
  // 行为：
  //   - top-priority job（snapshot.jobs[0]，因为已经按 fluctuated allocation 降序排过）
  //     再跑一次 sourceLoop.run，**不传 targetCount**，由 sourceLoop 内部
  //     的 quota 探测自然终止。
  //   - 完成后再 markSlotRunCompleted。
  //
  // 并发保护：terminal_absorb.status='running' 时本次 tick 不重入；
  //   下一次 tick 看到 'completed' 才 markSlotRunCompleted。
  //
  // 非末段 Slot：直接 markSlotRunCompleted，行为不变。
  // 时段已结束：由 tickForHr 入口处的 closeStaleRunningSlotRuns 兜底，不进此函数。
  async #maybeRunTerminalAbsorb({ slotRun, currentSlot, hrAccountId }) {
    const snap = slotRun.snapshot || {};
    const isTerminal = Boolean(slotRun.is_terminal ?? snap.is_terminal);

    // 非末段 Slot：直接 markSlotRunCompleted（行为同改造前）
    if (!isTerminal || currentSlot.slot_type !== 'greeting') {
      await this.#markSlotRunCompleted(slotRun.id);
      return true;
    }

    const absorb = snap.terminal_absorb || null;

    // 已经完成：跑末段查漏补缺（reconcile），完成后再关 slot_run。
    // reconcile 是 best-effort 的"扫尾"，按「已获取简历 / 已交换电话 / 已交换微信」
    // 三个标签把当日新交换的简历/手机/微信补进数据库；reconcile 失败也照样关 slot_run。
    if (absorb && absorb.status === 'completed') {
      const handled = await this.#maybeRunReconcile({ slotRun, hrAccountId });
      // handled=false 表示 reconcile 正在跑，本 tick 不重入，等下次 tick 看到 completed
      // 再 markSlotRunCompleted。
      return handled;
    }

    // 跳过（当前任务范围不实现 quota_sync_failed，这里仅作为占位防御）
    if (absorb && absorb.status === 'skipped') {
      // 末段 absorb 被 skipped 时（quota_sync_failed / quota_already_exhausted /
      // job_not_found_or_offline）也要跑查漏补缺 —— 即便 absorb 没打到新招呼，
      // BOSS 今天通过其他途径（如 HR 手动操作）拿到的简历/电话/微信也需要回库。
      const handled = await this.#maybeRunReconcile({ slotRun, hrAccountId });
      return handled;
    }

    // 已经在跑：本次 tick 不重入。等 sourceLoop 那边完成后下一次 tick 再 mark completed。
    if (absorb && absorb.status === 'running') {
      return false;
    }

    // 启动末段补打
    return await this.#runTerminalAbsorb({ slotRun, currentSlot, hrAccountId });
  }

  async #runTerminalAbsorb({ slotRun, currentSlot, hrAccountId }) {
    const snap = slotRun.snapshot || {};
    // snapshot.jobs 已经在 enterSlot 阶段按 computeJobOrder('greeting') 排过；
    // 重新算一次以严格符合 self-review 要求（且与改成排序口径迁移时一致）。
    const ordered = computeJobOrder(snap.jobs || [], 'greeting');
    const top = ordered[0] || null;
    if (!top) {
      // snapshot.jobs 为空 —— 没什么可补打的,直接进入末段查漏补缺收尾。
      // 即使 absorb 没东西可打,今天 BOSS 沟通页上可能有用户手动交换的简历/电话/微信
      // 需要回填,所以仍然走 reconcile 这条路。
      return await this.#maybeRunReconcile({ slotRun, hrAccountId, snapOverride: snap });
    }

    // PRD §6.5.2 + §6.5.3：末段补打前再同步一次配额（retry-then-skip）。
    // 失败 → terminal_absorb.status='skipped'、skip_reason='quota_sync_failed'，
    // 然后 markSlotRunCompleted 收尾。
    if (this.quotaService) {
      const syncResult = await this.quotaService.syncWithRetry({ hrAccountId });
      if (!syncResult.ok) {
        const skippedSnap = {
          ...snap,
          terminal_absorb: {
            status: 'skipped',
            skip_reason: 'quota_sync_failed',
            quota_sync: { attempts: syncResult.attempts, error: syncResult.error }
          }
        };
        await this.#updateSlotRunSnapshot(slotRun.id, skippedSnap);
        return await this.#maybeRunReconcile({ slotRun, hrAccountId, snapOverride: skippedSnap });
      }
    }

    const jobKey = await this.#findJobKey(top.job_id);
    if (!jobKey) {
      // top job 已下架/被删：跳过末段补打，直接收尾
      const skippedSnap = {
        ...snap,
        terminal_absorb: { status: 'skipped', skip_reason: 'job_not_found_or_offline' }
      };
      await this.#updateSlotRunSnapshot(slotRun.id, skippedSnap);
      return await this.#maybeRunReconcile({ slotRun, hrAccountId, snapOverride: skippedSnap });
    }

    // PRD §6.4.3：末段补打目标 = 把 BOSS 剩余 chat 配额吃掉。
    // 上面 syncWithRetry 刚同步过最新 quota，这里直接读 chat.total - chat.used 作为
    // 本次 sourceLoop 的 targetCount。
    //
    // 不能把 targetCount 留空。sourceLoop 默认 targetCount 来自
    // SOURCE_LOOP_TARGET_COUNT（默认 3），不传 = 再打 3 个就停，会让"末段补打"
    // 远未触达 BOSS 配额上限就提前收工（线上观测到的实际行为）。
    //
    // remaining=0：BOSS 配额已经吃光，没必要 launch sourceLoop，直接落 completed
    // 收尾，避免空跑一轮浏览器自动化。
    let absorbTargetCount = null;
    if (this.quotaService) {
      try {
        const state = await this.quotaService.getQuotaState({ hrAccountId });
        const total = Number(state?.chat?.total);
        const used = Number(state?.chat?.used || 0);
        if (Number.isFinite(total) && total >= 0) {
          const remaining = Math.max(0, total - used);
          if (remaining === 0) {
            const exhaustedSnap = {
              ...snap,
              terminal_absorb: {
                status: 'completed',
                skip_reason: 'quota_already_exhausted',
                finished_at: new Date().toISOString()
              }
            };
            await this.#updateSlotRunSnapshot(slotRun.id, exhaustedSnap);
            return await this.#maybeRunReconcile({ slotRun, hrAccountId, snapOverride: exhaustedSnap });
          }
          absorbTargetCount = remaining;
        }
      } catch (err) {
        // 读 quota 失败不阻塞补打：退回"不传 targetCount"老行为（保守，stick to default）
        console.warn(`[plan-dispatcher] terminal absorb getQuotaState failed: ${err.message}`);
      }
    }

    // 标记 absorb running（先写 snapshot，避免并发 tick 重入）
    const runningSnap = {
      ...snap,
      terminal_absorb: { status: 'running', started_at: new Date().toISOString() }
    };
    await this.#updateSlotRunSnapshot(slotRun.id, runningSnap);

    let runId = null;
    let perInstanceRunner = null;
    let perInstanceId = null;
    let terminalLockReleased = false;
    let terminalInstanceReleased = false;
    const releaseTerminalResources = async () => {
      if (!terminalLockReleased && this.taskLock && runId) {
        try { this.taskLock.release(runId); } catch (_) { /* idempotent */ }
        terminalLockReleased = true;
      }
      if (!terminalInstanceReleased && perInstanceId && this.agentService?.browserInstanceManager) {
        try { await this.agentService.browserInstanceManager.releaseInstance(perInstanceId); } catch (_) { /* idempotent */ }
        terminalInstanceReleased = true;
      }
    };
    try {
      const run = await this.agentService.createRun({
        runKey: `plan:terminal_absorb:${jobKey}:${slotRun.id}:${Date.now()}`,
        jobKey,
        mode: currentSlot.slot_type, // 'greeting'
        hrAccountId,
        planSlotRunId: slotRun.id
      });
      runId = run.id;
      try {
        const resolved = await this.agentService._resolveRunnerForRun(runId);
        perInstanceRunner = resolved?.runner || null;
        perInstanceId = resolved?.instanceId || null;
      } catch (_) { /* fallback */ }

      if (this.taskLock && !this.taskLock.tryAcquire({ runId, jobKey, taskType: currentSlot.slot_type, hrAccountId })) {
        throw new Error('task_already_running');
      }

      // pending → running + started_at = now，理由同 #runJobInSlot。
      await this.agentService.markRunStarted?.({ runId });

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-terminal-absorb-start:${slotRun.id}:job-${top.job_id}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_terminal_absorb_started',
        stage: 'plan_dispatcher',
        message: `terminal absorb for ${jobKey} (slot_run ${slotRun.id})`,
        payload: {
          planSlotRunId: slotRun.id,
          slotId: slotRun.slot_id,
          jobId: top.job_id,
          isTerminal: true
        }
      });

      // targetCount = 上面计算出的"BOSS 剩余 chat 配额"。读不到时（无 quotaService 或 getQuotaState
      // 抛错）退回不传 → sourceLoop 走自身 targetCount 默认值，靠 BOSS 探测兜底。
      let absorbResult = null;
      if (this.sourceLoopService) {
        // inboxPreemptEnabled=true: 末段补打也由 dispatcher 接 inbox_preempted 起 drain,
        // 与普通 greeting slot 同口径(scheduler-service 老调度路径默认 false)。
        const runArgs = { runId, jobKey, bossCliRunner: perInstanceRunner, inboxPreemptEnabled: true };
        if (absorbTargetCount != null) runArgs.targetCount = absorbTargetCount;
        // taskLock heartbeat 必须透传 —— scheduler-service 的 reapStale 默认 30min
        // 静默就 mark stale_lock_reaped + failRun。source loop 一轮 candidate 5-30s，
        // 跑超 30min 的 slot 完全可能；不喂 heartbeat → 中途必被误杀。
        if (this.taskLock?.heartbeat) {
          runArgs.heartbeat = () => this.taskLock.heartbeat(runId);
        }
        absorbResult = await this.sourceLoopService.run(runArgs);
      }

      // 瞬态错误（bind 失败 / 推荐页不可达）：把 terminal_absorb 字段清掉，下次 tick 重试
      const retryableReasons = new Set(['browser_bind_failed', 'recommend_page_unavailable', 'recommend_state_unavailable']);
      if (absorbResult && absorbResult.ok === false && retryableReasons.has(absorbResult.reason)) {
        console.warn(
          `[plan-dispatcher] terminal absorb for slot_run ${slotRun.id} deferred: loop returned ${absorbResult.reason}, will retry on next tick`
        );
        const retrySnap = { ...snap };
        delete retrySnap.terminal_absorb;
        await this.#updateSlotRunSnapshot(slotRun.id, retrySnap);
        return false;
      }

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-terminal-absorb-done:${slotRun.id}:job-${top.job_id}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_terminal_absorb_completed',
        stage: 'plan_dispatcher',
        message: `terminal absorb done for ${jobKey} (slot_run ${slotRun.id})`,
        payload: {
          planSlotRunId: slotRun.id,
          slotId: slotRun.slot_id,
          jobId: top.job_id,
          runId
        }
      });

      const completedSnap = {
        ...runningSnap,
        terminal_absorb: {
          status: 'completed',
          run_id: runId,
          finished_at: new Date().toISOString()
        }
      };
      await this.#updateSlotRunSnapshot(slotRun.id, completedSnap);
      // absorb 成功 → 紧接着跑末段查漏补缺(reconcile),完成后再关 slot_run。
      // reconcile 内部会自己 acquireRunner / tryAcquire 走它自己的 run 生命周期,
      // 因此必须先释放 absorb 的 taskLock / browser instance,否则 reconcile 会立刻
      // task_already_running,并留下 pending reconcile run。
      await releaseTerminalResources();
      return await this.#maybeRunReconcile({ slotRun, hrAccountId, snapOverride: completedSnap });
    } catch (err) {
      // 可重试错误：本次 tick 还没真正调过 sourceLoop（BOSS bind / 锁竞争 / 登录态等
      // 基础设施类失败），重试不会有重复打招呼的副作用。
      const msg = String(err?.message || '');
      const isRetryable = msg === 'task_already_running'
        || msg.startsWith('browser_bind_failed')
        || msg.includes('boss_target_not_found')
        || msg.startsWith('bossLogin')
        || msg.startsWith('bossChat')
        || msg.startsWith('boss_session_');
      if (isRetryable) {
        console.warn(
          `[plan-dispatcher] terminal absorb for slot_run ${slotRun.id} deferred: ${msg}, will retry on next tick`
        );
        const retrySnap = { ...snap };
        delete retrySnap.terminal_absorb;
        await this.#updateSlotRunSnapshot(slotRun.id, retrySnap);
        return false;
      }
      // 真正的错误：sourceLoop 可能已经打了一部分招呼，重试会重复打招呼。
      // 维持原有"标 skipped + 关 slot_run"行为，避免二次打扰候选人。
      console.error(`[plan-dispatcher] terminal absorb for slot_run ${slotRun.id} failed:`, err);
      const failedSnap = {
        ...runningSnap,
        terminal_absorb: {
          status: 'skipped',
          skip_reason: err.message,
          run_id: runId
        }
      };
      await this.#updateSlotRunSnapshot(slotRun.id, failedSnap);
      // 失败后仍然关 slot_run(避免永远卡住);先试着跑 reconcile 把当日 BOSS 端已交换
      // 的简历/电话/微信回填,reconcile 自身失败也不阻塞 slot_run 收尾。
      // 整体返回 false 保留"absorb 真正失败"的语义,reconcile 是 best-effort 收尾,
      // 不应改写这个返回值。
      try {
        await releaseTerminalResources();
        await this.#maybeRunReconcile({ slotRun, hrAccountId, snapOverride: failedSnap });
      } catch (reconcileErr) {
        console.error(`[plan-dispatcher] reconcile after absorb failure (slot_run ${slotRun.id}) crashed:`, reconcileErr);
        try { await this.#markSlotRunCompleted(slotRun.id); } catch (_) { /* idempotent */ }
      }
      return false;
    } finally {
      if (!terminalLockReleased && this.taskLock && runId) {
        try { this.taskLock.release(runId); } catch (_) { /* idempotent */ }
      }
      if (!terminalInstanceReleased && perInstanceId && this.agentService?.browserInstanceManager) {
        try { await this.agentService.browserInstanceManager.releaseInstance(perInstanceId); } catch (_) { /* idempotent */ }
      }
    }
  }

  // 末段查漏补缺（reconcile）状态机:
  //   absorb.status='completed' 后才进入这里。snapshot.reconcile 状态机:
  //     pending(隐式,缺字段) → running → completed | skipped | failed
  //   - 没注入 reconcileLoopService → 视作 skipped,直接 markSlotRunCompleted（向后兼容）
  //   - completed/skipped → markSlotRunCompleted 收尾，本 tick 完成
  //   - running → 本 tick 不重入，下次 tick 再看
  //   - 缺字段 → 启动 reconcile,标 running,落 sourcing_runs + recordRunEvent
  //   - reconcile 失败 → 标 failed 但仍然 markSlotRunCompleted（best-effort，不阻塞收尾）
  // 返回 true 表示本 tick 已处理（含已经收尾），false 表示 reconcile 仍在跑等下次 tick。
  //
  // snapOverride 给 #runTerminalAbsorb 用：absorb 刚把 terminal_absorb='completed'/'skipped'
  // 写到 plan_slot_runs.snapshot 但本地 slotRun.snapshot 还是旧的;直接拿 slotRun.snapshot
  // 会把 absorb 终态当成"还没跑"，进而被 reconcile 自己的写 snapshot 操作覆盖掉。
  async #maybeRunReconcile({ slotRun, hrAccountId, snapOverride = null }) {
    const snap = snapOverride || slotRun.snapshot || {};

    // 旧 deployment / 单元测试里不提供 reconcileLoopService — 直接收尾,行为同改造前。
    if (!this.reconcileLoopService) {
      await this.#markSlotRunCompleted(slotRun.id);
      return true;
    }

    const reconcile = snap.reconcile || null;
    if (reconcile && reconcile.status === 'completed') {
      await this.#markSlotRunCompleted(slotRun.id);
      return true;
    }
    if (reconcile && (reconcile.status === 'skipped' || reconcile.status === 'failed')) {
      // failed 视同 best-effort 完成 —— absorb 已经做完了正事,reconcile 只是扫尾,
      // 强制关 slot 避免明天又被当成"没收尾"反复 retry。
      await this.#markSlotRunCompleted(slotRun.id);
      return true;
    }
    if (reconcile && reconcile.status === 'running') {
      return false;
    }

    // 启动 reconcile
    const runningSnap = {
      ...snap,
      reconcile: { status: 'running', started_at: new Date().toISOString() }
    };
    await this.#updateSlotRunSnapshot(slotRun.id, runningSnap);

    let runId = null;
    let perInstanceRunner = null;
    let perInstanceId = null;
    try {
      // reconcile 不锁特定 jobKey —— 它跨整个 HR 沟通页所有 job 跑;mode='sync_jobs'
      // 可以绕过 createRun 内"无 jobKey 必报 job_not_found"的硬约束,但更直观的口径
      // 是直接挑 snapshot.jobs[0] 当 owner 占位(同 inbox_drain)。
      const ownerJobKey = await this.#pickReconcileOwnerJobKey({ snap, hrAccountId });
      const run = await this.agentService.createRun({
        runKey: `plan:reconcile:${ownerJobKey || 'no-job'}:${slotRun.id}:${Date.now()}`,
        jobKey: ownerJobKey,
        mode: 'reconcile',
        hrAccountId,
        planSlotRunId: slotRun.id
      });
      runId = run.id;
      try {
        const resolved = await this.agentService._resolveRunnerForRun(runId);
        perInstanceRunner = resolved?.runner || null;
        perInstanceId = resolved?.instanceId || null;
      } catch (_) { /* fallback to default runner */ }

      if (this.taskLock && !this.taskLock.tryAcquire({ runId, jobKey: ownerJobKey, taskType: 'reconcile', hrAccountId })) {
        throw new Error('task_already_running');
      }

      await this.agentService.markRunStarted?.({ runId });

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-reconcile-start:${slotRun.id}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_reconcile_started',
        stage: 'plan_dispatcher',
        message: `end-of-day reconcile started (slot_run ${slotRun.id})`,
        payload: {
          planSlotRunId: slotRun.id,
          slotId: slotRun.slot_id,
          hrAccountId
        }
      });

      const runArgs = {
        runId,
        hrAccountId,
        bossCliRunner: perInstanceRunner
      };
      if (this.taskLock?.heartbeat) {
        runArgs.heartbeat = () => this.taskLock.heartbeat(runId);
      }
      const result = await this.reconcileLoopService.run(runArgs);

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-reconcile-done:${slotRun.id}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_reconcile_completed',
        stage: 'plan_dispatcher',
        message: `end-of-day reconcile done (slot_run ${slotRun.id})`,
        payload: {
          planSlotRunId: slotRun.id,
          slotId: slotRun.slot_id,
          runId,
          stats: result?.stats || null,
          ok: result?.ok !== false
        }
      });

      const completedSnap = {
        ...runningSnap,
        reconcile: {
          status: result?.ok === false ? 'failed' : 'completed',
          run_id: runId,
          finished_at: new Date().toISOString(),
          ...(result?.stats ? { stats: result.stats } : {}),
          ...(result?.reason ? { reason: result.reason } : {})
        }
      };
      await this.#updateSlotRunSnapshot(slotRun.id, completedSnap);
      await this.#markSlotRunCompleted(slotRun.id);
      return true;
    } catch (err) {
      console.error(`[plan-dispatcher] reconcile for slot_run ${slotRun.id} failed:`, err);
      if (runId && typeof this.agentService.failRun === 'function') {
        try {
          await this.agentService.failRun({
            runId,
            eventId: `plan-reconcile-fail:${slotRun.id}:${runId}`,
            occurredAt: new Date().toISOString(),
            message: err.message || String(err),
            payload: {
              planSlotRunId: slotRun.id,
              slotId: slotRun.slot_id,
              hrAccountId,
              reason: err.message || String(err)
            }
          });
        } catch (failErr) {
          console.warn(`[plan-dispatcher] failRun for reconcile run ${runId} failed: ${failErr.message}`);
        }
      }
      const failedSnap = {
        ...runningSnap,
        reconcile: {
          status: 'failed',
          run_id: runId,
          reason: err.message || String(err)
        }
      };
      try { await this.#updateSlotRunSnapshot(slotRun.id, failedSnap); } catch (_) { /* ignore */ }
      // best-effort —— 不阻塞 slot_run 收尾
      await this.#markSlotRunCompleted(slotRun.id);
      return true;
    } finally {
      if (this.taskLock && runId) {
        try { this.taskLock.release(runId); } catch (_) { /* idempotent */ }
      }
      if (perInstanceId && this.agentService?.browserInstanceManager) {
        try { await this.agentService.browserInstanceManager.releaseInstance(perInstanceId); } catch (_) { /* idempotent */ }
      }
    }
  }

  async #pickReconcileOwnerJobKey({ snap, hrAccountId }) {
    // 优先用 snapshot 里今天 absorb / greeting 时已经在跑的 job 当 owner（保持 run
    // 关联与 absorb 一致，方便排查）；都没有就退回 HR 名下第一个 active job。
    const ordered = computeJobOrder(snap.jobs || [], 'greeting');
    if (ordered[0]?.job_id) {
      const key = await this.#findJobKey(ordered[0].job_id);
      if (key) return key;
    }
    const hrJobs = await this.#listHrActiveJobs(hrAccountId);
    return hrJobs[0]?.job_key || null;
  }

  async #recoverStaleRunningSnapshotTasks({ slotRun, hrAccountId }) {
    if (!this.taskLock || !slotRun?.snapshot) return false;

    const snap = slotRun.snapshot;
    const runningJobs = (snap.jobs || []).filter((j) => j.status === 'running');
    const runningMarkers = [
      ...runningJobs.map((job) => ({
        type: 'job',
        job,
        runId: Number(job.run_id || 0)
      })),
      ...(snap.terminal_absorb?.status === 'running'
        ? [{ type: 'terminal_absorb', runId: Number(snap.terminal_absorb.run_id || 0) }]
        : []),
      ...(snap.reconcile?.status === 'running'
        ? [{ type: 'reconcile', runId: Number(snap.reconcile.run_id || 0) }]
        : [])
    ];
    if (runningMarkers.length === 0) return false;

    const activeRuns = runningMarkers.some((m) => !Number.isFinite(m.runId) || m.runId <= 0)
      ? await this.#fetchActiveRunsForSlot(slotRun.id)
      : [];
    const resolvedMarkers = runningMarkers.map((marker) => ({
      ...marker,
      runId: marker.runId > 0
        ? marker.runId
        : this.#resolveStaleMarkerRunId({ marker, snap, activeRuns })
    }));
    const runIds = [...new Set(resolvedMarkers.map((m) => m.runId).filter((id) => Number.isFinite(id) && id > 0))];
    const statuses = new Map(activeRuns.map((row) => [Number(row.id), row.status]));
    const fetchedStatuses = await this.#fetchRunStatuses(runIds);
    for (const [runId, status] of fetchedStatuses.entries()) {
      statuses.set(runId, status);
    }
    const recoveredAt = new Date().toISOString();
    const reason = 'server_restarted_or_process_lost';
    let changed = false;
    const jobMarkersByJobId = new Map(resolvedMarkers
      .filter((m) => m.type === 'job')
      .map((m) => [Number(m.job?.job_id), m]));

    const nextSnap = {
      ...snap,
      jobs: (snap.jobs || []).map((job) => {
        if (job.status !== 'running') return job;
        const marker = jobMarkersByJobId.get(Number(job.job_id)) || {};
        const runId = Number(marker.runId || job.run_id || 0);
        const status = statuses.get(runId) || null;
        if (status === 'completed') {
          changed = true;
          return {
            ...job,
            status: 'completed',
            run_id: runId || undefined,
            finished_at: job.finished_at || recoveredAt,
            last_stale_recovered_at: recoveredAt,
            last_stale_recover_reason: reason
          };
        }
        changed = true;
        return {
          ...this.#clearRunningJobFields(job),
          status: 'pending',
          last_stale_run_id: runId || null,
          last_stale_run_status: status || 'missing',
          last_stale_recovered_at: recoveredAt,
          last_stale_recover_reason: reason
        };
      })
    };

    for (const marker of resolvedMarkers) {
      const status = statuses.get(marker.runId) || null;
      if (marker.runId > 0 && (status === 'pending' || status === 'running' || !status)) {
        await this.#failStaleRecoveredRun({
          runId: marker.runId,
          slotRun,
          hrAccountId,
          taskType: marker.type,
          runStatus: status || 'missing',
          reason
        });
      }
    }

    if (snap.terminal_absorb?.status === 'running') {
      const terminalMarker = resolvedMarkers.find((m) => m.type === 'terminal_absorb') || {};
      const runId = Number(terminalMarker.runId || snap.terminal_absorb.run_id || 0);
      const status = statuses.get(runId) || null;
      changed = true;
      if (status === 'completed') {
        nextSnap.terminal_absorb = {
          ...snap.terminal_absorb,
          status: 'completed',
          run_id: runId || undefined,
          finished_at: snap.terminal_absorb.finished_at || recoveredAt,
          last_stale_recovered_at: recoveredAt,
          last_stale_recover_reason: reason
        };
      } else {
        delete nextSnap.terminal_absorb;
        nextSnap.terminal_absorb_last_stale_run_id = runId || null;
        nextSnap.terminal_absorb_last_stale_run_status = status || 'missing';
        nextSnap.terminal_absorb_last_stale_recovered_at = recoveredAt;
        nextSnap.terminal_absorb_last_stale_recover_reason = reason;
      }
    }

    if (snap.reconcile?.status === 'running') {
      const reconcileMarker = resolvedMarkers.find((m) => m.type === 'reconcile') || {};
      const runId = Number(reconcileMarker.runId || snap.reconcile.run_id || 0);
      const status = statuses.get(runId) || null;
      changed = true;
      if (status === 'completed') {
        nextSnap.reconcile = {
          ...snap.reconcile,
          status: 'completed',
          run_id: runId || undefined,
          finished_at: snap.reconcile.finished_at || recoveredAt,
          last_stale_recovered_at: recoveredAt,
          last_stale_recover_reason: reason
        };
      } else {
        nextSnap.reconcile = {
          ...snap.reconcile,
          status: 'failed',
          run_id: runId || null,
          reason: 'stale_running_recovered',
          run_status: status || 'missing',
          recovered_at: recoveredAt,
          recover_reason: reason
        };
      }
    }

    if (!changed) return false;
    await this.#updateSlotRunSnapshot(slotRun.id, nextSnap);
    console.warn(`[plan-dispatcher] recovered stale running snapshot task(s) for slot_run ${slotRun.id}`);
    return true;
  }

  async #fetchActiveRunsForSlot(slotRunId) {
    if (!slotRunId) return [];
    const result = await this.pool.query(
      `select id, status, mode, job_id
       from sourcing_runs
       where plan_slot_run_id = $1
         and status in ('pending', 'running')
       order by id desc`,
      [slotRunId]
    );
    return (result.rows || []).map((row) => ({
      id: Number(row.id),
      status: row.status,
      mode: row.mode,
      job_id: row.job_id == null ? null : Number(row.job_id)
    }));
  }

  async #fetchRunStatuses(runIds) {
    if (!runIds || runIds.length === 0) return new Map();
    const result = await this.pool.query(
      `select id, status from sourcing_runs where id = any($1::bigint[])`,
      [runIds]
    );
    return new Map((result.rows || []).map((row) => [Number(row.id), row.status]));
  }

  #resolveStaleMarkerRunId({ marker, snap, activeRuns }) {
    if (!marker || !activeRuns || activeRuns.length === 0) return 0;
    if (marker.type === 'job') {
      const jobId = Number(marker.job?.job_id || 0);
      const slotType = snap.slot_type;
      const exact = activeRuns.find((row) =>
        Number(row.job_id) === jobId && (!slotType || row.mode === slotType)
      );
      if (exact) return Number(exact.id);
      const byJob = activeRuns.find((row) => Number(row.job_id) === jobId);
      return byJob ? Number(byJob.id) : 0;
    }
    if (marker.type === 'reconcile') {
      const reconcile = activeRuns.find((row) => row.mode === 'reconcile');
      return reconcile ? Number(reconcile.id) : 0;
    }
    if (marker.type === 'terminal_absorb') {
      const ordered = computeJobOrder(snap.jobs || [], 'greeting');
      const ownerJobId = Number(ordered[0]?.job_id || 0);
      const byOwner = activeRuns.find((row) =>
        row.mode !== 'reconcile' && (!ownerJobId || Number(row.job_id) === ownerJobId)
      );
      if (byOwner) return Number(byOwner.id);
      const nonReconcile = activeRuns.find((row) => row.mode !== 'reconcile');
      return nonReconcile ? Number(nonReconcile.id) : 0;
    }
    return 0;
  }

  #clearRunningJobFields(job) {
    const next = { ...job };
    delete next.run_id;
    delete next.started_at;
    delete next.finished_at;
    return next;
  }

  async #failStaleRecoveredRun({ runId, slotRun, hrAccountId, taskType, runStatus, reason }) {
    if (!runId || typeof this.agentService?.failRun !== 'function') return;
    try {
      await this.agentService.failRun({
        runId,
        eventId: `plan-stale-running-recovered:${slotRun.id}:${taskType}:${runId}`,
        occurredAt: new Date().toISOString(),
        message: 'stale_running_recovered_after_restart',
        payload: {
          planSlotRunId: slotRun.id,
          slotId: slotRun.slot_id,
          hrAccountId,
          taskType,
          runStatus,
          reason
        }
      });
    } catch (err) {
      console.warn(`[plan-dispatcher] failRun for stale ${taskType} run ${runId} failed: ${err.message}`);
    }
  }

  // 时段已结束的兜底：把今天 Greeting/Followup 中仍 running 的 slot_run 关掉。
  // 末段补打也走这里收尾——若 absorb 还没跑完就过了 end_minute，就直接关，避免永远 running。
  // 返回关掉的数量。
  async #closeStaleRunningSlotRuns(todaySlots) {
    if (!todaySlots || todaySlots.length === 0) return 0;
    const slotIds = todaySlots.map((s) => s.id);
    const result = await this.pool.query(
      `select id from plan_slot_runs
        where slot_id = any($1::bigint[])
          and run_date = current_date
          and status = 'running'`,
      [slotIds]
    );
    const rows = result.rows || [];
    for (const row of rows) {
      await this.#markSlotRunCompleted(row.id);
    }
    return rows.length;
  }

  // ── 红点抢占:inbox drain (PRD §6.4.5 v3.2) ─────────────────────────────
  //
  // 触发:source / followup loop 收尾时 dispatcher peek 全局 .menu-chat-badge,
  //   >0 就标 inbox_drain_pending=true。下一个 tick 进入 tickForHr 优先走这里。
  //   source loop 自身**不再** probe / **不再** preempt(v3.1 历史方案在大积压
  //   场景下 source loop 每打 1 个就被中断,基本无法推进)。新设计代价:新到消息
  //   的响应延迟从"≤5s"退化为"下次 tick(≤60s)兜底"。
  //
  // 行为:**不**在 BOSS 沟通页切 per-job filter,只切未读 filter,从 dataSources 拉
  //   全局未读 thread 列表(可能跨多个 job),每条 thread 按 BOSS 暴露的 encryptJobId
  //   路由到正确的 jobContext。dispatcher 一次性 pre-fetch 该 HR 名下所有 active job
  //   的 jobContext 给 followup-loop 用,避免 loop 内 N 次查 DB。
  //
  // 为什么不按 snapshot.jobs 跑:snapshot.jobs 只是**当前 slot**配置的子集,BOSS 那边
  //   会有该 HR 其它 slot 的 job、甚至跨 slot 的旧未读,只跑 snapshot 子集 badge 清不
  //   干净。前置约定:用户承诺所有 BOSS job 都同步进我们系统,encryptJobId →
  //   jobs.boss_encrypt_job_id 一一对应。
  //
  // 续 drain:单次 drain 上限 maxThreads=100(>500 积压不可能一次清完)。drain 跑完
  //   后 peek badge,>0 则保留 inbox_drain_pending,下次 tick 继续。直到 badge=0
  //   才清标记,推进到 pickNextPendingJob。
  async #runInboxDrain({ slotRun = null, currentSlot = null, hrAccountId, trigger = 'pending' }) {
    const snap = slotRun?.snapshot || {};

    const precheck = await this.#peekInboxDrainUnread({ hrAccountId, trigger });
    if (precheck && precheck.count <= 0) {
      if (slotRun) {
        const cleared = { ...snap };
        delete cleared.inbox_drain_pending;
        delete cleared.inbox_drain_pending_at;
        cleared.inbox_drain_last_at = new Date().toISOString();
        cleared.inbox_drain_last_residual = 0;
        cleared.inbox_drain_last_skip_reason = 'no_unread_precheck';
        await this.#updateSlotRunSnapshot(slotRun.id, cleared);
      }
      // periodic drain 是 opportunistic 预检：无未读时不能吃掉当前 tick，
      // 否则 greeting slot 会每分钟被“无红点预检”短路，直到时段结束仍没打招呼。
      // pending drain 则仍返回 true，因为本 tick 的职责就是清掉抢占标记。
      return trigger !== 'periodic';
    }

    // 没 followup loop 服务 (旧 deployment / 测试) → 清标记直接退出,避免永远卡在
    // inbox_drain_pending
    if (!this.followupLoopService) {
      if (slotRun) {
        const cleared = { ...snap };
        delete cleared.inbox_drain_pending;
        delete cleared.inbox_drain_pending_at;
        await this.#updateSlotRunSnapshot(slotRun.id, cleared);
      }
      return true;
    }

    // Pre-cache:HR 名下所有 active job + 每个 job 的完整 jobContext。
    // followup-loop drain 路径不再每条 thread 现查 DB,直接 Map lookup。
    const hrJobs = await this.#listHrActiveJobs(hrAccountId);
    if (hrJobs.length === 0) {
      if (slotRun) {
        const cleared = { ...snap };
        delete cleared.inbox_drain_pending;
        delete cleared.inbox_drain_pending_at;
        await this.#updateSlotRunSnapshot(slotRun.id, cleared);
      }
      return true;
    }

    const jobsByEncryptId = new Map();
    const jobContextByJobKey = new Map();
    // 寻源定制：drain 跨 job,interactionTypes 必须按 thread 落到的 job 走自己的
    // 配置(在 followup-loop per-thread 路由后查 Map)。没有定制的 job 由 loop
    // 里兜底 ['request_resume'](与现状一致)。
    const sourcingByJobKey = new Map();
    for (const j of hrJobs) {
      if (j.boss_encrypt_job_id) {
        jobsByEncryptId.set(j.boss_encrypt_job_id, j);
      }
      try {
        const ctx = await this.agentService._getJobNanobotContext(j.job_key);
        jobContextByJobKey.set(j.job_key, ctx);
      } catch (_) {
        // job_not_found 等单 job 失败不阻塞整个 drain,该 job 的 thread 走 unknown 兜底
      }
      if (j.sourcing_customization && typeof j.sourcing_customization === 'object') {
        sourcingByJobKey.set(j.job_key, j.sourcing_customization);
      }
    }

    // Run record 的 owner jobKey:用 ordered 优先级最高的 job 占位(仅审计意义),
    // 真正决定每条 thread 用哪个 jobContext 的是 inboxDrainContext.jobsByEncryptId。
    const ordered = computeJobOrder(snap.jobs || [], 'greeting');
    const ownerJobKey = ordered[0]
      ? await this.#findJobKey(ordered[0].job_id) || hrJobs[0].job_key
      : hrJobs[0].job_key;

    let runId = null;
    let perInstanceRunner = null;
    let perInstanceId = null;
    try {
      const run = await this.agentService.createRun({
        runKey: `plan:inbox_drain:${ownerJobKey}:${slotRun ? slotRun.id : `hr:${hrAccountId}`}:${Date.now()}`,
        jobKey: ownerJobKey,
        mode: 'inbox_drain',
        hrAccountId,
        planSlotRunId: slotRun?.id || null
      });
      runId = run.id;
      try {
        const resolved = await this.agentService._resolveRunnerForRun(runId);
        perInstanceRunner = resolved?.runner || null;
        perInstanceId = resolved?.instanceId || null;
      } catch (_) { /* fallback */ }

      if (this.taskLock && !this.taskLock.tryAcquire({ runId, jobKey: ownerJobKey, taskType: 'inbox_drain', hrAccountId })) {
        throw new Error('task_already_running');
      }

      await this.agentService.markRunStarted?.({ runId });

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-inbox-drain-start:${slotRun ? slotRun.id : `hr:${hrAccountId}`}:${runId}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_inbox_drain_started',
        stage: 'plan_dispatcher',
        message: slotRun ? `inbox drain started (slot_run ${slotRun.id})` : `periodic inbox drain started (hr_account ${hrAccountId})`,
        payload: {
          planSlotRunId: slotRun?.id || null,
          slotId: slotRun?.slot_id || currentSlot?.id || null,
          trigger,
          scope: 'cross_job',
          ownerJobKey,
          hrJobCount: hrJobs.length,
          cachedJobContextCount: jobContextByJobKey.size
        }
      });

      const drainArgs = {
        runId,
        jobKey: ownerJobKey,
        mode: 'inbox_drain',
        bossCliRunner: perInstanceRunner,
        // 单次 drain 处理上限。30 是经验值:BOSS 虚拟列表稳定渲染 top ~15-20 行,深位
        // 触发 lazy load + dataSources 被 BOSS 实时清理已读项,fullThreadQueue 冻结 100+
        // 时 deep 位置的 scrollChatListToUid 大量 silent fail(实证 run 409:146 found /
        // 34 processed / 112 silent skipped)。30 落在虚拟列表浅层 + dataSources hydrate
        // 完整的稳定范围,scroll 命中率接近 100%。大积压(>30)由 dispatcher post-peek 自动
        // 续 drain(每轮取新鲜 snapshot),slot 切换由 enterSlot carry-over 兜底,不丢量。
        maxThreads: this.inboxDrainMaxThreads || 30,
        inboxDrainContext: { jobsByEncryptId, jobContextByJobKey, sourcingByJobKey }
      };
      if (this.taskLock?.heartbeat) {
        drainArgs.heartbeat = () => this.taskLock.heartbeat(runId);
      }
      const drainResult = await this.followupLoopService.run(drainArgs);

      // 瞬态错误 → 留 inbox_drain_pending 给下次 tick 重试
      const retryableReasons = new Set(['browser_bind_failed', 'job_filter_failed']);
      if (drainResult && drainResult.ok === false && retryableReasons.has(drainResult.reason)) {
        console.warn(
          `[plan-dispatcher] inbox drain for ${slotRun ? `slot_run ${slotRun.id}` : `hr_account ${hrAccountId}`} deferred: loop returned ${drainResult.reason}`
        );
        return false;
      }

      // 收尾再 peek 一次 badge。drain 单次 maxThreads 是上限,大积压(>100)清不完
      // 一轮。badge 还 >0 → 不清 inbox_drain_pending,下次 tick 继续 drain;=0 → 清。
      //
      // Retry-on-zero(同 #runJobInSlot):drain 收尾时 followup loop 的 #resetChatPage
      // 会触发 navigateTo,新页面 DOM 还在 hydrate,`.menu-chat-badge` 可能尚未渲染,
      // 第一次 peek 容易拿到 null/0。实测 run 385 drain 处理了 22 条但收尾 peek=0,
      // 而直接 CDP 探测 badge=429。retry 5 次 × 800ms 让页面完成 hydrate。
      let badgeAfterDrain = 0;
      let drainPeekAttempts = 0;
      if (perInstanceRunner && typeof perInstanceRunner.peekChatUnreadCount === 'function') {
        for (let attempt = 0; attempt < 5; attempt++) {
          if (attempt > 0) {
            await new Promise((r) => setTimeout(r, 800));
          }
          drainPeekAttempts = attempt + 1;
          try {
            const peek = await perInstanceRunner.peekChatUnreadCount({ runId });
            badgeAfterDrain = Number(peek?.count || 0);
            if (badgeAfterDrain > 0) break;
          } catch (_) { /* peek 失败:下次尝试 */ }
        }
      }

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-inbox-drain-done:${slotRun ? slotRun.id : `hr:${hrAccountId}`}:${runId}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_inbox_drain_completed',
        stage: 'plan_dispatcher',
        message: badgeAfterDrain > 0
          ? `inbox drain partial (${slotRun ? `slot_run ${slotRun.id}` : `hr_account ${hrAccountId}`}, residual=${badgeAfterDrain}, peekAttempts=${drainPeekAttempts})`
          : `inbox drain done (${slotRun ? `slot_run ${slotRun.id}` : `hr_account ${hrAccountId}`}, peekAttempts=${drainPeekAttempts})`,
        payload: {
          planSlotRunId: slotRun?.id || null,
          slotId: slotRun?.slot_id || currentSlot?.id || null,
          trigger,
          scope: 'cross_job',
          ownerJobKey,
          stats: drainResult?.stats || null,
          residualBadge: badgeAfterDrain,
          drainPeekAttempts
        }
      });

      if (slotRun) {
        const cleared = { ...snap };
        cleared.inbox_drain_last_at = new Date().toISOString();
        cleared.inbox_drain_last_residual = badgeAfterDrain;
        if (badgeAfterDrain > 0) {
          // 还没清完,保留 pending 给下次 tick 续 drain
          cleared.inbox_drain_pending = true;
          cleared.inbox_drain_pending_at = snap.inbox_drain_pending_at || new Date().toISOString();
        } else {
          delete cleared.inbox_drain_pending;
          delete cleared.inbox_drain_pending_at;
        }
        await this.#updateSlotRunSnapshot(slotRun.id, cleared);
      }
      return true;
    } catch (err) {
      const msg = String(err?.message || '');
      const isRetryable = msg === 'task_already_running'
        || msg.startsWith('browser_bind_failed')
        || msg.includes('boss_target_not_found')
        || msg.startsWith('bossLogin')
        || msg.startsWith('bossChat')
        || msg.startsWith('boss_session_');
      if (isRetryable) {
        console.warn(
          `[plan-dispatcher] inbox drain for ${slotRun ? `slot_run ${slotRun.id}` : `hr_account ${hrAccountId}`} deferred: ${msg}`
        );
        return false;
      }
      console.error(`[plan-dispatcher] inbox drain for ${slotRun ? `slot_run ${slotRun.id}` : `hr_account ${hrAccountId}`} failed:`, err);
      // 真错误:清掉 pending 标记避免无限循环卡死,但记录失败原因
      if (slotRun) {
        const cleared = { ...snap };
        delete cleared.inbox_drain_pending;
        delete cleared.inbox_drain_pending_at;
        cleared.inbox_drain_last_error = err.message;
        cleared.inbox_drain_last_at = new Date().toISOString();
        await this.#updateSlotRunSnapshot(slotRun.id, cleared);
      }
      return false;
    } finally {
      if (this.taskLock && runId) {
        try { this.taskLock.release(runId); } catch (_) { /* idempotent */ }
      }
      if (perInstanceId && this.agentService?.browserInstanceManager) {
        try { await this.agentService.browserInstanceManager.releaseInstance(perInstanceId); } catch (_) { /* idempotent */ }
      }
    }
  }

  async #peekInboxDrainUnread({ hrAccountId, trigger }) {
    if (!this.agentService || typeof this.agentService.peekHrChatUnreadCount !== 'function') {
      return null;
    }
    try {
      const peek = await this.agentService.peekHrChatUnreadCount({ hrAccountId });
      const count = Number(peek?.count || 0);
      return {
        ok: true,
        count: Number.isFinite(count) ? count : 0,
        raw: peek?.raw ?? null,
        probe: peek?.probe || 'menu-chat-badge'
      };
    } catch (err) {
      console.warn(`[plan-dispatcher] inbox drain ${trigger || 'unknown'} precheck failed for hr_account ${hrAccountId}: ${err.message}`);
      // fail-open:预检失败时继续走原 drain 流程,避免漏处理真实未读。
      return null;
    }
  }

  // ── 执行单个 Job ──────────────────────────────────────────────────────

  async #runJobInSlot({ slotRun, jobEntry, slotType, hrAccountId }) {
    const jobKey = await this.#findJobKey(jobEntry.job_id);
    if (!jobKey) {
      // 岗位被下架或已删除：静默跳过（PRD 6.3.4）
      const next = markSnapshotJobStatus(slotRun.snapshot, jobEntry.job_id, 'skipped', {
        skip_reason: 'job_not_found_or_offline'
      });
      await this.#updateSlotRunSnapshot(slotRun.id, next);
      return true;
    }

    // 标记 running
    const startSnap = markSnapshotJobStatus(slotRun.snapshot, jobEntry.job_id, 'running', {
      started_at: new Date().toISOString()
    });
    await this.#updateSlotRunSnapshot(slotRun.id, startSnap);

    let runId = null;
    let loopResult = null;
    let perInstanceRunner = null;
    let perInstanceId = null;
    try {
      const run = await this.agentService.createRun({
        runKey: `plan:${slotType}:${jobKey}:${slotRun.id}:${Date.now()}`,
        jobKey,
        mode: slotType,
        hrAccountId,
        planSlotRunId: slotRun.id
      });
      runId = run.id;
      // 关键：拿到该 HR 绑定的浏览器实例对应的 runner（带正确的 BOSS_CDP_ENDPOINT），
      // 否则 source/followup loop 会回退到 server.js 里那个空 env 的全局 runner，端口
      // 永远是默认 9222，必然 boss_target_not_found。
      // 注意：acquireRunner 会把 instance 标 busy，本函数 finally 必须 release，
      // 否则下次 tick 找不到 idle instance、又退回 fallback runner。
      try {
        const resolved = await this.agentService._resolveRunnerForRun(runId);
        perInstanceRunner = resolved?.runner || null;
        perInstanceId = resolved?.instanceId || null;
      } catch (_) { /* fallback to default runner */ }

      if (this.taskLock && !this.taskLock.tryAcquire({ runId, jobKey, taskType: slotType, hrAccountId })) {
        throw new Error('task_already_running');
      }

      // pending → running + started_at = now，对齐手动 sync 路径（scheduler-service 里的
      // markRunStarted）。漏掉这一步 dispatcher 起的 run 整段执行期都停在 pending、
      // started_at=NULL，任务执行记录里"开始时间"会是空。
      await this.agentService.markRunStarted?.({ runId });

      await this.agentService.recordRunEvent({
        runId,
        eventId: `plan-slot-run:${slotRun.id}:job-${jobEntry.job_id}`,
        occurredAt: new Date().toISOString(),
        eventType: 'plan_slot_job_started',
        stage: 'plan_dispatcher',
        message: `${slotType} for ${jobKey} (slot_run ${slotRun.id})`,
        payload: {
          planSlotRunId: slotRun.id,
          slotId: slotRun.slot_id,
          jobId: jobEntry.job_id,
          allocationTarget: jobEntry.allocation_target ?? null,
          isTerminal: Boolean(slotRun.is_terminal)
        }
      });

      if (slotType === 'greeting' && this.sourceLoopService) {
        // PRD §6.5.4：手动兜底模式下，本地配额优先于 sourceLoop 内部的 BOSS 探测。
        // 进入 sourceLoop 之前先 consumeManualQuota：
        //   - 还有剩余 → 让 sourceLoop 跑（target=min(allocation, remaining)），跑完再 ack
        //   - 已耗尽 → 直接把 job 标 skipped，本 tick 推进，不调 sourceLoop
        // 非手动模式：行为不变（sourceLoop 自己探测 BOSS chat quota 耗尽）。
        let manualRemaining = null;
        if (this.quotaService && await this.quotaService.isManualFallbackActive({ hrAccountId })) {
          const state = await this.quotaService.getQuotaState({ hrAccountId });
          manualRemaining = Math.max(0, Number(state.chat_manual_total || 0) - Number(state.chat_manual_used || 0));
          if (manualRemaining <= 0) {
            // 手动配额已耗尽：本 Slot 终止。markSlotRunCompleted 让 dispatcher
            // 进入下一时段（PRD §6.5.5）。
            const exhaustSnap = markSnapshotJobStatus(slotRun.snapshot, jobEntry.job_id, 'skipped', {
              skip_reason: 'manual_quota_exhausted'
            });
            await this.#updateSlotRunSnapshot(slotRun.id, exhaustSnap);
            await this.#markSlotRunCompleted(slotRun.id);
            return true;
          }
        }

        const overrides = {};
        // v3.2 后 source loop 不再被 preempt 中断,cumulative_greeted 历史字段仍保留
        // 兼容老 snapshot(已写入但还没消费完的旧数据)。新 run 走完即 completed,
        // 不会出现"打了一半 retry"。desired = allocationTarget。
        const allocationTarget = Number(jobEntry.allocation_target || 0);
        const alreadyGreeted = Number(jobEntry.cumulative_greeted || 0);
        const desired = Math.max(0, allocationTarget - alreadyGreeted);
        if (desired) overrides.targetCount = desired;
        if (manualRemaining != null) {
          overrides.targetCount = Math.min(overrides.targetCount || manualRemaining, manualRemaining);
        }
        // taskLock heartbeat 透传(理由同 #runTerminalAbsorb 注释)。漏传会让 source loop
        // 跑超 staleLockMs(默认 30min)被 scheduler.reapStale 误杀,run 被标
        // run_failed: stale_lock_reaped。
        if (this.taskLock?.heartbeat) {
          overrides.heartbeat = () => this.taskLock.heartbeat(runId);
        }
        // inboxPreemptEnabled=true: dispatcher 看到 reason='inbox_preempted' 会把 job 退回 pending
        // 并启动 inbox_drain。老 scheduler-service 路径不传(默认 false),避免老调度被 preempt 后
        // 无人接手 drain、整 tick 0 greeted 空跑。
        loopResult = await this.sourceLoopService.run({ runId, jobKey, ...overrides, bossCliRunner: perInstanceRunner, inboxPreemptEnabled: true });

        // 手动模式：把实际打的 quota 计入本地 used。sourceLoop 在所有返回路径上都填
        // stats.greeted(包括 inbox_preempted / browser_bind_failed / recommend_list_empty
        // 等 partial / 0-progress 情形),优先按实际 greeted 数扣;只有完全拿不到
        // stats(stub 返回 undefined 等)才退回按 targetCount 全量扣作为保守兜底。
        // 修这里的动机:plan v3.3 红点抢占后,sourceLoop 可能只打了 1-3 个就让位给 drain,
        // 老代码按 targetCount 全量扣,会瞬间清空手动配额、误跳过后续 slot。
        const greetedFromLoop = Number(loopResult?.stats?.greeted);
        const manualConsumeCount = Number.isFinite(greetedFromLoop)
          ? Math.max(0, Math.round(greetedFromLoop))
          : overrides.targetCount;
        if (manualRemaining != null && manualConsumeCount > 0) {
          try {
            await this.quotaService.consumeManualQuota({ hrAccountId, count: manualConsumeCount });
          } catch (e) {
            // not_in_manual_mode / quota_exhausted：罕见 race（manual mode 在
            // 调 sourceLoop 期间被关闭/耗尽）。不重抛，但要 trace —— M1：用
            // recordRunEvent 把事件落到本次 run 的事件流里，避免 console.warn 被吞。
            console.warn(`[plan-dispatcher] consumeManualQuota soft-fail: ${e.message}`);
            try {
              await this.agentService.recordRunEvent({
                runId,
                eventId: `plan-quota-consume-skip:${slotRun.id}:job-${jobEntry.job_id}`,
                occurredAt: new Date().toISOString(),
                eventType: 'plan_quota_consume_skipped',
                stage: 'plan_dispatcher',
                message: e.message,
                payload: {
                  planSlotRunId: slotRun.id,
                  jobId: jobEntry.job_id,
                  hrAccountId,
                  reason: e.message
                }
              });
            } catch (recErr) {
              console.warn(`[plan-dispatcher] recordRunEvent(plan_quota_consume_skipped) failed: ${recErr.message}`);
            }
          }
        }
      } else if (slotType === 'followup' && this.followupLoopService) {
        const followupArgs = { runId, jobKey, mode: 'followup', bossCliRunner: perInstanceRunner };
        // plan_slot_jobs.metadata.interactionTypes 已经在 buildSnapshotJobs 阶段冻进 jobEntry,
        // 这里按"每岗位独立交互方式"透传给 followupLoopService。slot 没单独配 → 回落到
        // 岗位寻源定制(jobs.sourcing_customization),再缺 → followupLoopService 自己兜底
        // ['request_resume']/默认 rechat 配置,跟自动化调度路径(scheduler-service 894)对齐。
        const jobSourcing = await this.#getJobSourcingCustomization(jobEntry.job_id);
        const slotInteraction = jobEntry?.metadata?.interactionTypes;
        const jobInteraction = jobSourcing && Array.isArray(jobSourcing.interactionTypes)
          ? jobSourcing.interactionTypes
          : null;
        if (Array.isArray(slotInteraction) && slotInteraction.length > 0) {
          followupArgs.interactionTypes = slotInteraction;
        } else if (jobInteraction && jobInteraction.length > 0) {
          followupArgs.interactionTypes = jobInteraction;
        }
        if (jobSourcing) {
          if (Number.isFinite(Number(jobSourcing.rechatMaxScanDays))) {
            followupArgs.rechatMaxScanDays = Number(jobSourcing.rechatMaxScanDays);
          }
          if (Number.isFinite(Number(jobSourcing.rechatConsecutiveOutboundLimit))) {
            followupArgs.rechatConsecutiveOutboundLimit = Number(jobSourcing.rechatConsecutiveOutboundLimit);
          }
        }
        // Plan 复聊时段本身就是用户配置的允许触达窗口；用 slot 窗口覆盖
        // FollowupLoopService 的默认 9:00-21:00 rechat gate，避免晚间复聊排班被内部默认值短路。
        // 直接透传分钟精度——slot 支持非整点配置（如 10:30-10:45），按小时取整会让 rechat
        // 在 slot 结束后最多多发 59 分钟。
        if (Number.isFinite(Number(slotRun.snapshot?.start_minute)) && Number.isFinite(Number(slotRun.snapshot?.end_minute))) {
          followupArgs.rechatActiveMinutesStart = Number(slotRun.snapshot.start_minute);
          followupArgs.rechatActiveMinutesEnd = Number(slotRun.snapshot.end_minute);
        }
        if (this.taskLock?.heartbeat) {
          followupArgs.heartbeat = () => this.taskLock.heartbeat(runId);
        }
        loopResult = await this.followupLoopService.run(followupArgs);
      }

      // sourceLoop / followupLoop 可能返回 {ok:false, reason:'browser_bind_failed'|...} 而不是抛错
      // —— 也得当瞬态错误处理，下次 tick 再试，不能直接 mark completed
      const retryableReasons = new Set(['browser_bind_failed', 'recommend_page_unavailable', 'recommend_state_unavailable']);
      if (loopResult && loopResult.ok === false && retryableReasons.has(loopResult.reason)) {
        console.warn(
          `[plan-dispatcher] job ${jobEntry.job_id} (${jobKey}) in slot_run ${slotRun.id} deferred: loop returned ${loopResult.reason}, will retry on next tick`
        );
        const retrySnap = markSnapshotJobStatus(slotRun.snapshot, jobEntry.job_id, 'pending');
        await this.#updateSlotRunSnapshot(slotRun.id, retrySnap);
        return false;
      }

      // PRD §6.4.5 v3.3:source loop 候选人边界 probe 红点 → preempt 让位给 drain。
      // 本 tick 实际打了 stats.greeted 个,累加到 cumulative_greeted,job 退回 pending,
      // 标 inbox_drain_pending=true。下一 tick:drain 跑(30 chunk),再下一 tick:
      // pickNextPendingJob 拿到同一个 job(remaining = allocation - cumulative_greeted)
      // 接着 greeting,不丢配额。
      if (loopResult?.reason === 'inbox_preempted') {
        const greetedThisRun = Number(loopResult.stats?.greeted || 0);
        const prevCumulative = Number(jobEntry.cumulative_greeted || 0);
        const nextCumulative = prevCumulative + greetedThisRun;
        const preemptSnap = markSnapshotJobStatus(startSnap, jobEntry.job_id, 'pending', {
          cumulative_greeted: nextCumulative,
          last_preempted_at: new Date().toISOString(),
          last_preempt_run_id: runId
        });
        const unreadCount = Number(loopResult.stats?.unreadCount || loopResult.unreadCount || 0);
        preemptSnap.inbox_drain_pending = true;
        preemptSnap.inbox_drain_pending_at = new Date().toISOString();
        if (unreadCount > 0) {
          preemptSnap.inbox_drain_pending_residual = unreadCount;
        }
        await this.#updateSlotRunSnapshot(slotRun.id, preemptSnap);
        return true;
      }

      // PRD §6.4.5 v3.2:source / followup loop 收尾时 peek 一次全局 badge。
      // >0 表示沟通页还有未读会话,标 inbox_drain_pending=true,下一次 tick 走
      // #runInboxDrain 清掉。source loop 自身不再 probe / 不再 preempt,所以
      // 这里也没有 inbox_preempted handler,跑完 allocation 直接 completed。
      //
      // Retry-on-zero:source loop 末尾 #resetRecommendPageAfterCompletion 会立刻
      // navigateTo 到 recommend 页面,新页面 DOM 还在加载、`.menu-chat-badge` 可能
      // 尚未渲染。第一次 peek 容易拿到 null(被 peekChatUnreadCount 解读为 0)。
      // 实测 run 384 → post-loop peek=0 但实际 badge=454。retry 5 次 × 800ms 让页面
      // 完成 hydrate;若 5 次都是 0,认为真的没未读。
      let residualBadge = 0;
      let peekError = null;
      let peekAttempts = 0;
      if (perInstanceRunner && typeof perInstanceRunner.peekChatUnreadCount === 'function') {
        const maxAttempts = 5;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (attempt > 0) {
            await new Promise((r) => setTimeout(r, 800));
          }
          peekAttempts = attempt + 1;
          try {
            const peek = await perInstanceRunner.peekChatUnreadCount({ runId });
            residualBadge = Number(peek?.count || 0);
            peekError = null;
            if (residualBadge > 0) break;             // 非 0 即可,无需继续
          } catch (err) {
            peekError = err?.message || String(err);
            console.warn(`[plan-dispatcher] post-loop peek attempt ${peekAttempts} failed for run ${runId}: ${peekError}`);
          }
        }
      } else {
        peekError = 'no_runner_or_method';
      }
      try {
        await this.agentService.recordRunEvent({
          runId,
          eventId: `plan-postloop-peek:${runId}`,
          occurredAt: new Date().toISOString(),
          eventType: 'plan_postloop_badge_peek',
          stage: 'plan_dispatcher',
          message: peekError
            ? `post-loop badge peek failed: ${peekError}`
            : `post-loop badge peek: ${residualBadge} (attempts=${peekAttempts})`,
          payload: {
            planSlotRunId: slotRun.id,
            slotType,
            badge: residualBadge,
            peekAttempts,
            peekError: peekError || null,
            hasRunner: Boolean(perInstanceRunner),
            instanceId: perInstanceId
          }
        });
      } catch (_) { /* event 失败不阻塞主流程 */ }

      const finalSnap = markSnapshotJobStatus(startSnap, jobEntry.job_id, 'completed', {
        finished_at: new Date().toISOString(),
        run_id: runId
      });
      if (residualBadge > 0) {
        finalSnap.inbox_drain_pending = true;
        finalSnap.inbox_drain_pending_at = new Date().toISOString();
        finalSnap.inbox_drain_pending_residual = residualBadge;
      }
      await this.#updateSlotRunSnapshot(slotRun.id, finalSnap);
      return true;
    } catch (err) {
      // 可重试错误：本次 tick 没真正跑过 sourceLoop / followupLoop，没有 BOSS 侧副作用。
      // 把 job 退回 pending 让下一次 tick 再试，避免某个岗位被永久跳过。
      // - task_already_running：另一个 task 占用了 lock
      // - browser_bind_failed:* / boss_target_not_found：BOSS tab 暂时不可达（HR 在切 tab、
      //   登录失效、tunnel 重连等），下次 tick 通常就好了
      // - bossChatJobDropdown* / bossLogin* / boss_session_*：BOSS 端瞬态故障
      const msg = String(err?.message || '');
      const isRetryable = msg === 'task_already_running'
        || msg.startsWith('browser_bind_failed')
        || msg.includes('boss_target_not_found')
        || msg.startsWith('bossLogin')
        || msg.startsWith('bossChat')
        || msg.startsWith('boss_session_');
      if (isRetryable) {
        console.warn(
          `[plan-dispatcher] job ${jobEntry.job_id} (${jobKey}) in slot_run ${slotRun.id} deferred: ${msg}, will retry on next tick`
        );
        const retrySnap = markSnapshotJobStatus(slotRun.snapshot, jobEntry.job_id, 'pending');
        await this.#updateSlotRunSnapshot(slotRun.id, retrySnap);
        return false;
      }
      console.error(`[plan-dispatcher] job ${jobEntry.job_id} (${jobKey}) failed in slot_run ${slotRun.id}:`, err);
      const failSnap = markSnapshotJobStatus(startSnap, jobEntry.job_id, 'skipped', {
        skip_reason: err.message,
        run_id: runId
      });
      await this.#updateSlotRunSnapshot(slotRun.id, failSnap);
      return false;
    } finally {
      if (this.taskLock && runId) {
        try { this.taskLock.release(runId); } catch (_) { /* idempotent */ }
      }
      if (perInstanceId && this.agentService?.browserInstanceManager) {
        try { await this.agentService.browserInstanceManager.releaseInstance(perInstanceId); } catch (_) { /* idempotent */ }
      }
    }
  }
}

module.exports = {
  PlanDispatcherService,
  // pure helpers exported for tests
  selectTodaySlots,
  selectCurrentSlot,
  isInAgentWorkWindow,
  isTerminalGreetingSlot,
  fluctuateAllocation,
  computeJobOrder,
  pickNextPendingJob,
  markSnapshotJobStatus,
  buildSnapshotJobs
};
