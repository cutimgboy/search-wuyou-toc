function dateOnly(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function minuteOfDay(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return 0;
  return d.getHours() * 60 + d.getMinutes();
}

function safeJson(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

// run 终态判定的单一真源 —— launcher 守卫与 facade.stopRun 共用,避免两处字面量漂移。
const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'stopped'];

function isTerminalRunStatus(status) {
  return TERMINAL_RUN_STATUSES.includes(status);
}

// 当前 slot 解析(纯函数):从 plan + now 推出「正在生效的 slot」「当日适用 slot 集」「是否仍在
// 当日整体工作窗内」。把这块策略从 tick 编排里剥出来,既给 facade 减负,也给窗口数学一个可单测的家。
function resolveCurrentSlot(plan, now) {
  const todaysSlots = (plan?.slots || []).filter((item) => Boolean(item.applicable_days?.[now.getDay()]));
  const minute = minuteOfDay(now);
  const slot = todaysSlots
    .filter((item) => item.start_minute <= minute && minute < item.end_minute)
    .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id)[0] || null;
  const withinWindow = todaysSlots.length > 0
    && minute >= Math.min(...todaysSlots.map((s) => s.start_minute))
    && minute < Math.max(...todaysSlots.map((s) => s.end_minute));
  return { slot, todaysSlots, withinWindow };
}

// slot 内挑首个待跑 job(按 position 升序)。
function pickSlotJob(slot) {
  return (slot?.jobs || []).slice().sort((a, b) => Number(a.position || 0) - Number(b.position || 0))[0] || null;
}

// 逐 job 填 inbox_drain 三 Map(供 followup-loop drain 路径按 thread.encryptJobId 路由)。
// 抽成纯函数:dispatcher(PG,sourcing_customization 是对象)与 toC(SQLite,是 JSON 字符串)各自
// 提供 jobRows / resolveJobContext / parseJson,避免两份 Map 逻辑各自演化。
async function buildInboxDrainMaps(jobRows, { resolveJobContext, parseJson }) {
  const jobsByEncryptId = new Map();
  const jobContextByJobKey = new Map();
  const sourcingByJobKey = new Map();
  for (const j of jobRows || []) {
    if (j.boss_encrypt_job_id) jobsByEncryptId.set(j.boss_encrypt_job_id, j);
    try {
      const ctx = await resolveJobContext(j.job_key);
      if (ctx) jobContextByJobKey.set(j.job_key, ctx);
    } catch (_) {
      // 单 job 失败不阻塞整体 drain;该 thread 在 followup-loop 里走 unknown 兜底(仅消红点)
    }
    const sc = parseJson(j.sourcing_customization, null);
    if (sc && typeof sc === 'object') sourcingByJobKey.set(j.job_key, sc);
  }
  return { jobsByEncryptId, jobContextByJobKey, sourcingByJobKey };
}

module.exports = {
  dateOnly,
  minuteOfDay,
  safeJson,
  buildInboxDrainMaps,
  TERMINAL_RUN_STATUSES,
  isTerminalRunStatus,
  resolveCurrentSlot,
  pickSlotJob
};
