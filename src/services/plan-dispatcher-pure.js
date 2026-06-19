// 纯函数 / 常量 helper —— 从 plan-dispatcher-service.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。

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

module.exports = {
  DOW_COUNT,
  selectTodaySlots,
  parseHHMMMinute,
  selectCurrentSlot,
  isInWindows,
  parseJsonCell,
  normalizeWorkConfigRow,
  isInAgentWorkWindow,
  isTerminalGreetingSlot,
  fluctuateAllocation,
  computeJobOrder,
  pickNextPendingJob,
  markSnapshotJobStatus,
  buildSnapshotJobs,
  shouldRebuildSlotRunForSlot,
  normalizeApplicableDays,
  slotJobConfigSignature,
  snapshotJobConfigSignature,
  normalizeConcurrency
};
