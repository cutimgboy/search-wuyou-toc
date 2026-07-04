// 业务自然日 = 机器本地日:喂账本查询的 runDate 与 plan_slot_runs.run_date 都走这里。
// 账本行归日是 date(created_at,'+8 hours')(上海日),判窗 minuteOfDay/窗口内计数
// tzOffsetMinutes 均为本地口径,部署假设=客户机器在中国时区,故日界必须同用本地日。
// 不能用 toISOString():UTC 日在本地 00:00-08:00 落在昨天 → 凌晨时段闸查「昨天」的
// 计数、新招呼却归「今天」,used 冻结不涨,日级配额闸失效(超发向);昨天已打满时
// 则反向把凌晨窗口整段误停。
function dateOnly(value) {
  const d = value instanceof Date ? value : new Date(value);
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  const pad = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;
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

// 对标网招精灵 delayPointRule:收到红点时现掷一次骰子 n + 读当前钟点,得出 [门槛 l, 罚站 g]。
// 仅当 idle(距上次消红点)> l 才在 drain 前插一个 g 毫秒「离座回来缓一下」的暂停,否则秒回(返回 0)。
// 时段只翻转门槛 l:高峰(上班)l 大概率 2h——干活根本空不到 2h、过不了线 → 秒回;
// 非高峰(早晚/午休)l 大概率 2min——稍微空一会就过线 → 插 g。g 两时段一致、7-60s、上限 1 分钟。
// 净效果:模拟「上班盯屏秒回,下班/午休心不在焉慢半拍」,绝大多数时候秒回,从不分钟级拖延。
function computeInboxReplyDelayMs({ idleMs = 0, now = new Date(), random = Math.random } = {}) {
  const rng = typeof random === 'function' ? random : Math.random;
  const n = rng();
  const ref = now instanceof Date ? now : new Date(now);
  const hhmm = ref.getHours() * 100 + ref.getMinutes();
  // 非高峰:凌晨/夜间(<08:40 或 >19:20)与午休(11:50<hhmm≤13:50)。其余为高峰。
  const offPeak = hhmm < 840 || hhmm > 1920 || (hhmm > 1150 && hhmm <= 1350);
  // 门槛 l(ms):高峰难触发(偏 2h),非高峰易触发(偏 2min)。档位与网招精灵一致。
  const l = offPeak
    ? (n < 0.01 ? 7_200_000 : n < 0.1 ? 600_000 : n < 0.3 ? 300_000 : 120_000)
    : (n < 0.01 ? 120_000 : n < 0.1 ? 300_000 : n < 0.3 ? 600_000 : 7_200_000);
  // 罚站 g(ms):两时段一致,随 n 在档内线性取值;70%(n≥0.3)落在 25-60s,其余 7-12s。
  let g;
  if (n < 0.01) g = 10_000;
  else if (n < 0.1) g = 10_000 + ((n - 0.01) / 0.09) * 2_000;
  else if (n < 0.3) g = 7_000 + ((n - 0.1) / 0.2) * 4_000;
  else g = 25_000 + ((n - 0.3) / 0.7) * 35_000;
  return Number(idleMs) > l ? Math.round(g) : 0;
}

// run 终态判定的单一真源 —— launcher 守卫与 facade.stopRun 共用,避免两处字面量漂移。
const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'stopped'];

function isTerminalRunStatus(status) {
  return TERMINAL_RUN_STATUSES.includes(status);
}

// ── 岗位级打招呼计划(plan_slot_jobs.metadata.greetPlan)────────────────────────
// {mode:'custom', slots:[{start:'18:00', end:'21:00', count:5}]} → 解析成分钟窗口。
// 窗口可以落在全局工作时段之外(晚班岗是该功能的动机);保存侧(plan-service)已做强校验,
// 这里对脏数据宽容:非法窗口静默丢弃,全丢则视为 system(与现状一致),绝不让脏数据卡死调度。
function parseHHMMToMinute(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h < 0 || h > 24 || mm < 0 || mm > 59) return null;
  return h * 60 + mm;
}

// greetPlan 对象 → { mode:'custom', windows:[{start,end,count,startText,endText}] } | null。
function parseGreetPlanSpec(plan) {
  if (!plan || plan.mode !== 'custom' || !Array.isArray(plan.slots) || !plan.slots.length) return null;
  const windows = [];
  for (const s of plan.slots) {
    const start = parseHHMMToMinute(s?.start);
    const end = parseHHMMToMinute(s?.end);
    const count = Math.floor(Number(s?.count));
    if (start == null || end == null || end <= start || !(count >= 1)) continue;
    windows.push({ start, end, count, startText: String(s.start).trim(), endText: String(s.end).trim() });
  }
  if (!windows.length) return null;
  windows.sort((a, b) => a.start - b.start);
  return { mode: 'custom', windows };
}

// 从 plan_slot_jobs.metadata(对象或 JSON 字符串)解析岗位打招呼计划。
function parseJobGreetPlan(slotJobMetadata) {
  return parseGreetPlanSpec(safeJson(slotJobMetadata, {})?.greetPlan);
}

// greeting slot 下所有岗位的自定义时段窗口(followup slot 不承载打招呼计划)。
function slotGreetPlanWindows(slot) {
  if (!slot || slot.slot_type !== 'greeting') return [];
  const out = [];
  for (const j of slot.jobs || []) {
    const plan = parseJobGreetPlan(j.metadata);
    if (plan) out.push(...plan.windows);
  }
  return out;
}

// 当前 slot 解析(纯函数):从 plan + now 推出「正在生效的 slot」「当日适用 slot 集」「是否仍在
// 当日整体工作窗内」。把这块策略从 tick 编排里剥出来,既给 facade 减负,也给窗口数学一个可单测的家。
// 岗位级自定义时段扩展:全局窗未命中时,若当前分钟落在某 greeting slot 下任一岗位的自定义时段内,
// 该 slot 同样算命中(slot_run/snapshot 都挂在 slot 上,执行层再按岗过滤);withinWindow 的跨度
// 也把自定义窗口并进来(红点 watcher / periodic drain 由它派生,晚班时段的回复才不会拖到次日)。
function resolveCurrentSlot(plan, now) {
  const todaysSlots = (plan?.slots || []).filter((item) => Boolean(item.applicable_days?.[now.getDay()]));
  const minute = minuteOfDay(now);
  let slot = todaysSlots
    .filter((item) => item.start_minute <= minute && minute < item.end_minute)
    .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id)[0] || null;
  if (!slot) {
    slot = todaysSlots
      .filter((item) => slotGreetPlanWindows(item).some((w) => w.start <= minute && minute < w.end))
      .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id)[0] || null;
  }
  const lowerBounds = [];
  const upperBounds = [];
  for (const s of todaysSlots) {
    lowerBounds.push(s.start_minute);
    upperBounds.push(s.end_minute);
    for (const w of slotGreetPlanWindows(s)) {
      lowerBounds.push(w.start);
      upperBounds.push(w.end);
    }
  }
  const withinWindow = lowerBounds.length > 0
    && minute >= Math.min(...lowerBounds)
    && minute < Math.max(...upperBounds);
  return { slot, todaysSlots, withinWindow };
}

// slot 内挑首个待跑 job(按 position 升序)。
function pickSlotJob(slot) {
  return (slot?.jobs || []).slice().sort((a, b) => Number(a.position || 0) - Number(b.position || 0))[0] || null;
}

// 确定性字符串 hash(FNV-1a 32-bit)→ [0,1) 浮点。
// warm-up 偏移必须对「同一 slot + 同一天」恒定,否则每个 tick 重摇会让 effectiveStart
// 抖来抖去、要么永远跨不过去、要么抖动毫无意义。这里用纯函数派生而非 Math.random()。
function deterministicUnitFloat(seedStr) {
  let h = 2166136261;
  const s = String(seedStr);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1_000_000) / 1_000_000;
}

// 给确定性种子拼上「安装级稳定熵」(machine id / 主机名)。多盒子的 SQLite slot.id 都
// 从 1 自增、jobId 也高度重合,只用 (slotId,date) 派生会让所有盒子同分钟起跑、同日目标、
// 同跳过日 —— 加 entropy 前缀即可跨盒子打散,且对「同盒子同种子」仍恒定。空熵=旧种子(零侵入)。
function seedWithEntropy(entropy, base) {
  const e = entropy == null ? '' : String(entropy);
  return e ? `${e}:${base}` : base;
}

// slot 起跑 warm-up 偏移(分钟)。反 BOSS 风控:不在 start_minute 整点硬起跑,而是
// 延后一个按 (slotId, 当天) 确定性派生的偏移 —— 当天第一个 slot 用更大区间(模拟真人
// 上班后看消息/喝水的热身延迟,让每日首次活动时刻浮动十几到几十分钟),后续 slot 用小区间。
// 跨天因 runDate 进种子而自然变化,跨天看起跑时刻不再聚集在同一分钟。
// 三个量级全 0 时恒返回 0(零侵入:不配置 = 旧的整点即跑行为,现有单测无需改动)。
function computeSlotWarmupOffsetMinutes(slot, todaysSlots, runDate, warmup = {}, entropy = '') {
  if (!slot) return 0;
  const firstMin = Math.max(0, Number(warmup.firstMinMinutes) || 0);
  const firstMax = Math.max(firstMin, Number(warmup.firstMaxMinutes) || 0);
  const subsequentMax = Math.max(0, Number(warmup.subsequentMaxMinutes) || 0);
  if (firstMax === 0 && subsequentMax === 0) return 0;

  const sorted = (todaysSlots || []).slice()
    .sort((a, b) => a.start_minute - b.start_minute || a.id - b.id);
  const isFirst = sorted.length > 0 && sorted[0].id === slot.id;
  const unit = deterministicUnitFloat(seedWithEntropy(entropy, `${slot.id}:${runDate}`));
  const offset = isFirst
    ? firstMin + unit * (firstMax - firstMin)
    : unit * subsequentMax;

  // clamp:effectiveStart 不能越过 slot 自身可用窗口(留 1min 余量),
  // 否则极端配置(偏移 > slot 时长)会让该 slot 当天永远跑不了。
  const span = Math.max(0, slot.end_minute - slot.start_minute - 1);
  return Math.min(Math.round(offset), span);
}

function clampRatio(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function isWeekendDow(dayOfWeek) {
  return dayOfWeek === 0 || dayOfWeek === 6;
}

function resolveDayOfWeek(runDate, dayOfWeek) {
  const explicit = Number(dayOfWeek);
  if (Number.isInteger(explicit) && explicit >= 0 && explicit <= 6) return explicit;
  const d = new Date(`${runDate}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.getUTCDay();
}

// 每日目标量确定性回撤。目标是让“同一个 slot 每天打满同一个 allocation”的机器特征
// 变成按 (slot, job, date) 稳定派生的当日目标:同一天重试不变,跨天自然变化。
// 默认配置零侵入:pullbackRatio=0,weekendRatio=1,weekendSkipRatio=0。
function computeDailyTargetCount(allocation, { slotId, jobId, runDate, dayOfWeek, jitter = {}, entropy = '' } = {}) {
  const base = Math.max(0, Math.floor(Number(allocation) || 0));
  if (base <= 0) return base;

  const pullbackRatio = clampRatio(jitter.pullbackRatio, 0);
  const minRatio = clampRatio(jitter.minRatio, Math.max(0, 1 - pullbackRatio));
  const unit = deterministicUnitFloat(seedWithEntropy(entropy, `daily-target:${slotId || 'slot'}:${jobId || 'job'}:${runDate || 'date'}`));
  const weekdayFactor = Math.max(minRatio, 1 - unit * pullbackRatio);
  let target = Math.max(1, Math.round(base * weekdayFactor));

  const dow = resolveDayOfWeek(runDate, dayOfWeek);
  if (isWeekendDow(dow)) {
    const weekendRatio = clampRatio(jitter.weekendRatio, 1);
    target = Math.max(1, Math.round(target * weekendRatio));
  }

  return Math.min(base, target);
}

// 周末偶发跳过日:只作用于周末,且按同一 (slot, job, date) 确定性派生,避免同一天
// 每个 tick 重摇导致一会儿跳过一会儿又启动。
function isDailySkipDay({ slotId, jobId, runDate, dayOfWeek, jitter = {}, entropy = '' } = {}) {
  const dow = resolveDayOfWeek(runDate, dayOfWeek);
  if (!isWeekendDow(dow)) return false;
  const skipRatio = clampRatio(jitter.weekendSkipRatio, 0);
  if (skipRatio <= 0) return false;
  if (skipRatio >= 1) return true;
  const unit = deterministicUnitFloat(seedWithEntropy(entropy, `daily-skip:${slotId || 'slot'}:${jobId || 'job'}:${runDate || 'date'}`));
  return unit < skipRatio;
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

// 候选人「最新互动时间」的 SQLite 表达式:取 inbound / outbound 两者中较晚的一条,
// 都为空时回落 updated_at。不能用 coalesce(inbound, outbound, ...) —— 那样只取第一个非空,
// 会让更晚发生的一侧(比如我们回复后写的 outbound)被更早的 inbound 盖住。
// jc 为 job_candidates 的别名,调用方需保证 SQL 里用同一别名。
const LAST_ACTIVITY_SQLITE_EXPR = `case
  when nullif(jc.last_inbound_at, '') is not null
    and nullif(jc.last_outbound_at, '') is not null
    then case
      when datetime(jc.last_inbound_at) >= datetime(jc.last_outbound_at) then jc.last_inbound_at
      else jc.last_outbound_at
    end
  when nullif(jc.last_inbound_at, '') is not null then jc.last_inbound_at
  when nullif(jc.last_outbound_at, '') is not null then jc.last_outbound_at
  else jc.updated_at
end`;

function sqliteDateTimeExpr(expr) {
  return `datetime(${expr})`;
}

function sqliteShanghaiDateExpr(expr) {
  return `date(${expr}, '+8 hours')`;
}

module.exports = {
  LAST_ACTIVITY_SQLITE_EXPR,
  sqliteDateTimeExpr,
  sqliteShanghaiDateExpr,
  dateOnly,
  minuteOfDay,
  safeJson,
  computeInboxReplyDelayMs,
  buildInboxDrainMaps,
  TERMINAL_RUN_STATUSES,
  isTerminalRunStatus,
  resolveCurrentSlot,
  parseHHMMToMinute,
  parseGreetPlanSpec,
  parseJobGreetPlan,
  slotGreetPlanWindows,
  pickSlotJob,
  deterministicUnitFloat,
  computeSlotWarmupOffsetMinutes,
  computeDailyTargetCount,
  isDailySkipDay
};
