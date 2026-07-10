// PlanService — Recruitment Plan / Slot 模型的读写与校验
//
// 设计意图：
//  - Plan 与 boss_account 1:1，所有 slot 都挂在 plan_id 下
//  - 校验在 service 层而不是 SQL trigger，便于返回结构化错误码给 UI
//  - dispatcher 用 hasActivePlan(hrAccountId) 做"plan-priority gate"
//    （存在非空 plan 时跳过同 hr 的旧 scheduled_jobs，详见 scheduler-service）
//
// 时间表示统一用"当日分钟数 0..1439"，避免 time/timestamp 跨时区误差。
// 工作时间 by-dow 形态：{ "0": [{start,end}], "1": [...], ... }
//   key 是 JS Date.getDay() 的字符串形式，0=周日 .. 6=周六
//   value 为空数组表示该日不上班。


const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');
const { parseHHMMToMinute } = require('./toc-automation/helpers');

const DOW_COUNT = 7;
const SLOT_INTERACTION_TYPES_ALLOWED = ['request_resume', 'exchange_phone', 'exchange_wechat'];

// followup slot 的 metadata.interactionTypes：去重 + 过滤非法值，至少保留一个，空兜底 request_resume。
// greeting slot 不消费 interactionTypes，调用方应跳过本函数。
function sanitizeSlotInteractionTypes(value) {
  const seen = new Set();
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (SLOT_INTERACTION_TYPES_ALLOWED.includes(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out.length ? out : ['request_resume'];
}

class PlanValidationError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'PlanValidationError';
    this.code = code;
    this.details = details || null;
  }
}

// 岗位级打招呼计划(plan_slot_jobs.metadata.greetPlan)校验 + 归一。
// 形态:{mode:'custom', slots:[{start:'18:00', end:'21:00', count:5}, ...]};
// mode='system'/缺省/非法对象一律返回 null(= 不落键,执行侧按全局工作时段跑,与现状一致)。
// 规则:单时段不可跨日(end > start)、同岗位时段两两不可重叠、每时段 count ≥ 1。
// 时段窗口可以超出全局工作时段(晚班岗是该功能的动机),不与 plan_slots 级窗口互相校验。
const GREET_PLAN_MAX_SLOTS = 12;

function normalizeJobGreetPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.mode !== 'custom') return null;
  if (!Array.isArray(raw.slots) || raw.slots.length === 0) {
    throw new PlanValidationError('greet_plan_slots_empty', '自定义时段至少需要一个时段');
  }
  if (raw.slots.length > GREET_PLAN_MAX_SLOTS) {
    throw new PlanValidationError('greet_plan_too_many_slots', `自定义时段最多 ${GREET_PLAN_MAX_SLOTS} 个`);
  }
  const slots = raw.slots.map((slot) => {
    const startMinute = parseHHMM(slot?.start);
    const endMinute = parseHHMM(slot?.end);
    if (startMinute == null || endMinute == null) {
      throw new PlanValidationError('greet_plan_invalid_time', '打招呼时段时间格式不合法');
    }
    if (endMinute <= startMinute) {
      throw new PlanValidationError('greet_plan_invalid_time_range', '打招呼时段的结束时间要晚于开始时间');
    }
    const count = Number(slot?.count);
    if (!Number.isInteger(count) || count < 1) {
      throw new PlanValidationError('greet_plan_invalid_count', '每个时段的招呼数必须大于 0');
    }
    return { start: String(slot.start).trim(), end: String(slot.end).trim(), count, startMinute, endMinute };
  }).sort((a, b) => a.startMinute - b.startMinute);
  for (let i = 1; i < slots.length; i += 1) {
    if (slots[i].startMinute < slots[i - 1].endMinute) {
      throw new PlanValidationError('greet_plan_overlap', '同岗位的打招呼时段之间不可重叠');
    }
  }
  return { mode: 'custom', slots: slots.map(({ start, end, count }) => ({ start, end, count })) };
}

function greetPlanTotalCount(greetPlan) {
  if (!greetPlan || !Array.isArray(greetPlan.slots)) return 0;
  return greetPlan.slots.reduce((sum, slot) => sum + (Number(slot.count) || 0), 0);
}

class PlanService {
  constructor({ pool }) {
    this.pool = pool;
  }

  // ── 读取 ───────────────────────────────────────────────────────────────

  async getPlanByBossAccountId(bossAccountId) {
    if (!bossAccountId) return null;
    const planRow = await this.pool.query(
      `select id, boss_account_id, hr_account_id, status, pause_reason,
              pause_started_at, metadata, created_at, updated_at
         from recruitment_plans
        where boss_account_id = $1
        limit 1`,
      [bossAccountId]
    );
    if (!planRow.rows[0]) return null;
    const plan = planRow.rows[0];
    plan.slots = await this.#loadSlotsForPlan(plan.id);
    return plan;
  }

  async getPlanById(planId) {
    if (!planId) return null;
    const result = await this.pool.query(
      `select id, boss_account_id, hr_account_id, status, pause_reason,
              pause_started_at, metadata, created_at, updated_at
         from recruitment_plans
        where id = $1
        limit 1`,
      [planId]
    );
    if (!result.rows[0]) return null;
    const plan = result.rows[0];
    plan.slots = await this.#loadSlotsForPlan(plan.id);
    return plan;
  }

  // dispatcher gate：cheap exists check，包含至少一个未废弃且非空的 slot 集
  // ToC 下 hrAccountId 形参承载 bossAccountId;缺省回退最小 active 账号。
  async hasActivePlan(hrAccountId) {
    const bossAccountId = await this.#resolveBossAccountId(hrAccountId);
    const result = await this.pool.query(
      `select 1
         from recruitment_plans p
        where p.boss_account_id = $1
          and p.status = 'active'
          and exists (select 1 from plan_slots s where s.plan_id = p.id)
        limit 1`,
      [bossAccountId]
    );
    return result.rows.length > 0;
  }

  #resolveBossAccountId(bossAccountId) {
    const n = Number(bossAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  // 当天生效的 Slots（applicable_days[dow] = true）按 start_minute 排序
  async listEffectiveSlotsForToday(planId, { dow, slotType } = {}) {
    if (!planId) return [];
    const targetDow = Number.isFinite(dow) ? dow : new Date().getDay();
    const slots = await this.#loadSlotsForPlan(planId);
    return slots
      .filter((s) => Boolean(s.applicable_days?.[targetDow]))
      .filter((s) => !slotType || s.slot_type === slotType)
      .sort((a, b) => a.start_minute - b.start_minute);
  }

  // 按 applicable_days 签名分组（UI 用），同签名归一组
  groupSlotsByApplicableDays(slots) {
    const groups = new Map();
    for (const slot of slots) {
      const key = (slot.applicable_days || []).map((b) => (b ? '1' : '0')).join('');
      if (!groups.has(key)) {
        groups.set(key, { applicable_days: slot.applicable_days, slots: [] });
      }
      groups.get(key).slots.push(slot);
    }
    for (const group of groups.values()) {
      group.slots.sort((a, b) => a.start_minute - b.start_minute);
    }
    return Array.from(groups.values());
  }

  // ── 写入 ───────────────────────────────────────────────────────────────

  async ensurePlan({ bossAccountId, hrAccountId }) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    const result = await this.pool.query(
      `insert into recruitment_plans (boss_account_id, hr_account_id, status, metadata)
       values ($1, $2, 'active', '{}')
       on conflict (boss_account_id) do update
         set hr_account_id = excluded.hr_account_id,
             status = 'active',
             pause_reason = null,
             pause_started_at = null,
             updated_at = current_timestamp
       returning *`,
      [resolvedBossAccountId, hrAccountId || null]
    );
    return result.rows[0];
  }

  // 新建或更新一个 Slot；如果 slotId 提供则视为更新，否则新建。
  // jobs：[{ jobId, allocation, position }]，对 followup 类型 allocation 应为 null
  // PRD V3.1：新前端不传 applicableDays（或全 true）→ 跑"软校验"模式 + 自动 all-true 落库
  //   → 实际运行时由 dispatcher 看 work_windows_by_dow 决定哪天跑。
  // 旧调用仍可传 applicableDays = [布尔×7]，老的"严格 per-day 校验"路径继续生效（向后兼容）。
  async upsertSlot({
    planId,
    slotId = null,
    slotType,
    startMinute,
    endMinute,
    applicableDays,
    jobs = [],
    workWindowsByDow = null,
    metadata = {}
  }) {
    return this.#upsertSlotSqlite({
      planId,
      slotId,
      slotType,
      startMinute,
      endMinute,
      applicableDays,
      jobs,
      workWindowsByDow,
      metadata
    });
  }

  async deleteSlot(slotId) {
    if (!slotId) throw new PlanValidationError('missing_slot_id');
    await this.#assertSlotNotRunning(slotId, '当前有任务执行中，需等到任务结束后再删除');
    const result = await this.pool.query(
      `delete from plan_slots where id = $1 returning id`,
      [slotId]
    );
    return result.rows[0] || null;
  }

  // BOSS 官方权益同步后,把每日沟通总量落到当前计划。此路径是系统同步,不走人工编辑锁:
  // 既可收紧老计划避免超过官方额度,也可在权益扩容后让计划总量与官方权益保持一致。
  async syncOfficialDailyGreetLimit({ bossAccountId, dailyLimit, source = 'boss' } = {}) {
    const accountId = await this.#resolveBossAccountId(bossAccountId);
    const limit = Math.floor(Number(dailyLimit));
    if (!Number.isFinite(limit) || limit <= 0) {
      return { synced: false, reason: 'invalid_daily_limit' };
    }

    const plan = await this.getPlanByBossAccountId(accountId);
    if (!plan || plan.status === 'discarded') {
      return { synced: false, reason: 'plan_not_found', bossAccountId: accountId, dailyLimit: limit };
    }

    // ToC 计划页当前只维护一个 greeting slot;执行侧 #resolvePlanDailyTotalCap 也以首个 greeting
    // slot 为 plan 日总闸来源,所以这里同步同一行,避免展示/执行两套上限。
    const slot = (plan.slots || []).find((item) => item.slot_type === 'greeting');
    if (!slot) {
      return { synced: false, reason: 'greeting_slot_not_found', bossAccountId: accountId, planId: Number(plan.id), dailyLimit: limit };
    }

    const slotJobs = (slot.jobs || [])
      .slice()
      .sort((a, b) => Number(a.position || 0) - Number(b.position || 0) || Number(a.id || 0) - Number(b.id || 0));
    const openSlotJobs = slotJobs.filter((job) => (
      ['open', 'online', 'active'].includes(String(job.job_status || '').trim().toLowerCase())
    ));
    const previousMetadata = slot.metadata && typeof slot.metadata === 'object' && !Array.isArray(slot.metadata) ? slot.metadata : {};
    const previousDailyLimit = Number(previousMetadata.dailyLimit) > 0 ? Number(previousMetadata.dailyLimit) : null;

    // 官方每日总量是 ceiling，不是岗位目标：
    // - 当前分配 <= ceiling 时只同步 metadata，保留用户实际分配；
    // - 当前分配 > ceiling 时才按原权重收缩，避免执行越过官方权益。
    // 同一 ceiling 下保持幂等；来源标记不同(plan→boss)时只补 metadata，分配一行不动。
    const currentAllocationTotal = openSlotJobs.reduce(
      (sum, job) => sum + Math.max(0, Math.floor(Number(job.allocation) || 0)),
      0
    );
    if (previousDailyLimit === limit && currentAllocationTotal <= limit) {
      if (previousMetadata.dailyLimitSource !== source) {
        await this.pool.query(
          `update plan_slots
              set metadata = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [slot.id, { ...previousMetadata, dailyLimit: limit, dailyLimitSource: source }]
        );
      }
      return {
        synced: false,
        reason: 'unchanged',
        bossAccountId: accountId,
        planId: Number(plan.id),
        slotId: Number(slot.id),
        previousDailyLimit,
        dailyLimit: limit,
        allocationTotal: currentAllocationTotal
      };
    }

    const allocations = currentAllocationTotal > limit
      ? redistributePlanJobAllocations(openSlotJobs, limit)
      : null;
    const metadata = {
      ...previousMetadata,
      dailyLimit: limit,
      dailyLimitSource: source
    };

    await this.pool.query('BEGIN');
    try {
      await this.pool.query(
        `update plan_slots
            set metadata = $2,
                updated_at = current_timestamp
          where id = $1`,
        [slot.id, metadata]
      );
      if (allocations) {
        for (const job of openSlotJobs) {
          const nextAllocation = allocations.get(Number(job.id)) || 0;
          await this.pool.query(
            `update plan_slot_jobs
                set allocation = $2,
                    metadata = $3
              where id = $1`,
            [job.id, nextAllocation, metadataForSyncedAllocation(job.metadata, nextAllocation)]
          );
        }
      }
      await this.pool.query('COMMIT');
    } catch (error) {
      await this.pool.query('ROLLBACK').catch(() => {});
      throw error;
    }

    return {
      synced: true,
      bossAccountId: accountId,
      planId: Number(plan.id),
      slotId: Number(slot.id),
      previousDailyLimit,
      dailyLimit: limit,
      allocationTotal: allocations
        ? [...allocations.values()].reduce((sum, n) => sum + n, 0)
        : currentAllocationTotal
    };
  }

  async discardPlan(planId, { reason } = {}) {
    if (!planId) throw new PlanValidationError('missing_plan_id');
    await this.pool.query(
      `update recruitment_plans
          set status = 'discarded',
              pause_reason = $2,
              updated_at = current_timestamp
        where id = $1`,
      [planId, reason || null]
    );
    await this.pool.query(`delete from plan_slots where plan_id = $1`, [planId]);
  }

  // ── 内部 ───────────────────────────────────────────────────────────────

  async #upsertSlotSqlite({
    planId,
    slotId = null,
    slotType,
    startMinute,
    endMinute,
    applicableDays,
    jobs = [],
    workWindowsByDow = null,
    metadata = {}
  }) {
    if (!planId) throw new PlanValidationError('missing_plan_id');

    const isV31Mode = !applicableDays || applicableDays.every((b) => b === true);
    const effectiveDays = isV31Mode ? [true, true, true, true, true, true, true] : applicableDays;

    // 岗位级打招呼计划:先校验+归一 metadata.greetPlan,custom 岗的 allocation 以各时段
    // count 合计为权威覆盖(前端行内输入框只是只读镜像,不信任其提交值),再进结构校验。
    const normalizedJobs = jobs.map((job) => {
      const rawMeta = job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata)
        ? { ...job.metadata }
        : {};
      if (slotType !== 'greeting') {
        delete rawMeta.greetPlan;
        return { ...job, metadata: rawMeta };
      }
      const greetPlan = normalizeJobGreetPlan(rawMeta.greetPlan);
      if (greetPlan) {
        rawMeta.greetPlan = greetPlan;
        return { ...job, metadata: rawMeta, allocation: greetPlanTotalCount(greetPlan) };
      }
      delete rawMeta.greetPlan;
      return { ...job, metadata: rawMeta };
    });

    this.#validateSlotShape({ slotType, startMinute, endMinute, applicableDays: effectiveDays, jobs: normalizedJobs });

    const effectiveSlotMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? { ...metadata }
      : {};

    // C 端没有 per-dow Agent 工作时间配置 UI,plan 页的「工作时段 + 生效星期」就是
    // 唯一真相源;若按后台默认 work_windows_by_dow(周日为空)做严格校验,勾选周六/周日
    // 会直接 day_not_working 保存失败,而执行侧(toc-automation resolveCurrentSlot)
    // 只看 applicable_days,根本不消费 work windows —— 故 SQLite 路径跳过该校验。

    // SQLite TOC 执行侧在进入 slot 时把 jobs / allocation 落进 plan_slot_runs.snapshot
    // 作为当天进度载体;resume 时按最新配置重建岗位清单并按 job_id 合并进度(当天改计划
    // 当天生效)。“寻源开启/任务执行中禁止改计划”的产品闸门放在 plans.routes 入口层统一
    // 处理。PlanService 保持纯粹的结构校验与持久化能力，供首次 onboarding/setup 创建
    // 计划等受控内部路径复用。

    const overlapping = await this.#findOverlappingSlots({
      planId,
      excludeSlotId: slotId,
      startMinute,
      endMinute,
      applicableDays: effectiveDays
    });
    if (overlapping.length > 0) {
      throw new PlanValidationError('slot_overlap', '存在与已配置时段重叠的安排', {
        overlapping_slot_ids: overlapping.map((s) => s.id)
      });
    }

    await this.pool.query('BEGIN');
    try {
      let slotRow;
      if (slotId) {
        const update = await this.pool.query(
          `update plan_slots
              set slot_type = $2,
                  start_minute = $3,
                  end_minute = $4,
                  applicable_days = $5,
                  metadata = $6,
                  updated_at = current_timestamp
            where id = $1
              and plan_id = $7
            returning *`,
          [slotId, slotType, startMinute, endMinute, effectiveDays, effectiveSlotMetadata, planId]
        );
        if (!update.rows[0]) throw new PlanValidationError('slot_not_found');
        slotRow = parsePlanSlotJson(update.rows[0]);
        await this.pool.query('delete from plan_slot_jobs where slot_id = $1', [slotId]);
      } else {
        const insert = await this.pool.query(
          `insert into plan_slots
             (plan_id, slot_type, start_minute, end_minute, applicable_days, metadata)
           values ($1, $2, $3, $4, $5, $6)
           returning *`,
          [planId, slotType, startMinute, endMinute, effectiveDays, effectiveSlotMetadata]
        );
        slotRow = parsePlanSlotJson(insert.rows[0]);
      }

      for (let i = 0; i < normalizedJobs.length; i += 1) {
        const job = normalizedJobs[i];
        const rawMeta = job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata)
          ? { ...job.metadata }
          : {};
        if (slotType === 'followup') {
          rawMeta.interactionTypes = sanitizeSlotInteractionTypes(rawMeta.interactionTypes);
        } else if ('interactionTypes' in rawMeta) {
          delete rawMeta.interactionTypes;
        }
        await this.pool.query(
          `insert into plan_slot_jobs (slot_id, job_id, allocation, position, metadata)
           values ($1, $2, $3, $4, $5)`,
          [
            slotRow.id,
            job.jobId,
            slotType === 'greeting' ? Number(job.allocation || 0) : null,
            Number.isFinite(job.position) ? Number(job.position) : i,
            rawMeta
          ]
        );
      }

      await this.pool.query('COMMIT');
      slotRow.jobs = await this.#loadJobsForSlot(slotRow.id);
      return slotRow;
    } catch (error) {
      await this.pool.query('ROLLBACK');
      throw error;
    }
  }

  async #assertSlotNotRunning(slotId, message) {
    const running = await this.pool.query(
      `select 1 from plan_slot_runs
        where slot_id = $1 and status = 'running'
        limit 1`,
      [slotId]
    );
    if (running.rows[0]) {
      throw new PlanValidationError('slot_running', message);
    }
  }

  async #loadSlotsForPlan(planId) {
    const slots = await this.pool.query(
      `select id, plan_id, slot_type, start_minute, end_minute,
              applicable_days, display_order, metadata,
              created_at, updated_at
         from plan_slots
        where plan_id = $1
        order by start_minute asc, id asc`,
      [planId]
    );
    if (slots.rows.length === 0) return [];
    const slotIds = slots.rows.map((r) => Number(r.id));
    const placeholders = slotIds.map((_, index) => `$${index + 1}`).join(', ');
    // job_name 纯读 join(首页工作台契约 A6:/api/plans/me 的 slot.jobs[] 直出岗位名,
    // 前端不再自行 join /api/jobs);left join 兜底岗位行缺失时不丢 slot job。
    const jobs = await this.pool.query(
      `select psj.id, psj.slot_id, psj.job_id, psj.allocation, psj.position, psj.metadata,
              j.job_name as job_name, j.status as job_status
         from plan_slot_jobs psj
         left join jobs j on j.id = psj.job_id
        where psj.slot_id in (${placeholders})
        order by psj.position asc, psj.id asc`,
      slotIds
    );
    const jobsBySlot = new Map();
    for (const row of jobs.rows) {
      if (!jobsBySlot.has(row.slot_id)) jobsBySlot.set(row.slot_id, []);
      jobsBySlot.get(row.slot_id).push(parsePlanJobJson(row));
    }
    return slots.rows.map((slot) => ({
      ...parsePlanSlotJson(slot),
      jobs: jobsBySlot.get(slot.id) || []
    }));
  }

  async #loadJobsForSlot(slotId) {
    const result = await this.pool.query(
      `select id, slot_id, job_id, allocation, position, metadata
         from plan_slot_jobs
        where slot_id = $1
        order by position asc, id asc`,
      [slotId]
    );
    return result.rows.map(parsePlanJobJson);
  }

  async #findOverlappingSlots({ planId, excludeSlotId, startMinute, endMinute, applicableDays }) {
    const result = await this.pool.query(
      `select id, start_minute, end_minute, applicable_days
         from plan_slots
        where plan_id = $1
          and ($2 is null or id <> $2)`,
      [planId, excludeSlotId]
    );
    return result.rows.map(parsePlanSlotJson).filter((other) => {
      const daysOverlap = applicableDays.some((on, idx) => on && other.applicable_days?.[idx]);
      if (!daysOverlap) return false;
      return startMinute < other.end_minute && other.start_minute < endMinute;
    });
  }

  #validateSlotShape({ slotType, startMinute, endMinute, applicableDays, jobs }) {
    if (slotType !== 'greeting' && slotType !== 'followup') {
      throw new PlanValidationError('invalid_slot_type');
    }
    if (!Number.isInteger(startMinute) || !Number.isInteger(endMinute)) {
      throw new PlanValidationError('invalid_time_value');
    }
    if (startMinute < 0 || endMinute > 1440 || startMinute >= endMinute) {
      throw new PlanValidationError('invalid_time_range');
    }
    // 不允许跨夜（已被 endMinute<=1440 + start<end 隐含，但保留显式声明）
    if (endMinute > 1440) {
      throw new PlanValidationError('slot_crosses_midnight');
    }
    if (!Array.isArray(applicableDays) || applicableDays.length !== DOW_COUNT) {
      throw new PlanValidationError('invalid_applicable_days');
    }
    if (!applicableDays.some(Boolean)) {
      throw new PlanValidationError('applicable_days_empty', '请先勾选至少一个适用日');
    }
    if (!Array.isArray(jobs) || jobs.length === 0) {
      throw new PlanValidationError('jobs_empty', '至少需要一个岗位');
    }
    if (slotType === 'greeting') {
      const seen = new Set();
      for (const job of jobs) {
        if (!Number.isFinite(Number(job.jobId))) {
          throw new PlanValidationError('invalid_job_id');
        }
        if (seen.has(Number(job.jobId))) {
          throw new PlanValidationError('duplicate_job_in_slot');
        }
        seen.add(Number(job.jobId));
        const alloc = Number(job.allocation);
        if (!Number.isFinite(alloc) || alloc < 1) {
          throw new PlanValidationError('invalid_allocation', '打招呼数必须大于 0');
        }
      }
    } else {
      const seen = new Set();
      for (const job of jobs) {
        if (!Number.isFinite(Number(job.jobId))) {
          throw new PlanValidationError('invalid_job_id');
        }
        if (seen.has(Number(job.jobId))) {
          throw new PlanValidationError('duplicate_job_in_slot');
        }
        seen.add(Number(job.jobId));
      }
    }
  }

  // 旧的严格校验路径：每个被勾的 dow 的工作时间必须完整容纳 slot 区间，否则报错。
  // 仅在调用方明确传入 applicableDays（且不全 true）时使用，向后兼容。
  #validateWithinWorkHours({ startMinute, endMinute, applicableDays, workWindowsByDow }) {
    for (let dow = 0; dow < DOW_COUNT; dow += 1) {
      if (!applicableDays[dow]) continue;
      const windows = workWindowsByDow?.[String(dow)] || [];
      if (!Array.isArray(windows) || windows.length === 0) {
        throw new PlanValidationError('day_not_working', null, { dow });
      }
      const covered = windows.some((win) => {
        const ws = parseHHMM(win?.start);
        const we = parseHHMM(win?.end);
        if (ws == null || we == null) return false;
        return ws <= startMinute && we >= endMinute;
      });
      if (!covered) {
        throw new PlanValidationError('slot_outside_work_hours', null, { dow });
      }
    }
  }

  // PRD V3.1：去掉 applicable_days 单层闸门后，只校验"slot 至少在某一天工作时间内能跑"
  // —— 否则这个 slot 永远不会被 dispatcher 选中，等于配废了。校验 fail-soft：HR 看到提示
  // 是"调整 slot 时间或工作时间"，而不是"勾选适用日"。
  #assertSlotReachable({ startMinute, endMinute, workWindowsByDow }) {
    if (!workWindowsByDow || typeof workWindowsByDow !== 'object') return;
    for (let dow = 0; dow < DOW_COUNT; dow += 1) {
      const windows = workWindowsByDow[String(dow)] || [];
      if (!Array.isArray(windows) || windows.length === 0) continue;
      const fits = windows.some((win) => {
        const ws = parseHHMM(win?.start);
        const we = parseHHMM(win?.end);
        if (ws == null || we == null) return false;
        return ws <= startMinute && we >= endMinute;
      });
      if (fits) return; // 至少有一天能跑就算 OK
    }
    throw new PlanValidationError(
      'slot_no_working_day_fits',
      '该时段不在任何 Agent 工作日的工作时间内 —— 请调整时段时间或先扩展 Agent 工作时间',
      { startMinute, endMinute }
    );
  }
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

function parsePlanSlotJson(row) {
  return {
    ...row,
    applicable_days: parseJsonCell(row.applicable_days, [true, true, true, true, true, true, true]),
    metadata: parseJsonCell(row.metadata, {})
  };
}

function parsePlanJobJson(row) {
  return {
    ...row,
    allocation: row.allocation == null ? null : Number(row.allocation),
    position: Number(row.position || 0),
    metadata: parseJsonCell(row.metadata, {})
  };
}

function redistributePlanJobAllocations(jobs, dailyLimit) {
  const allocations = new Map((jobs || []).map((job) => [Number(job.id), 0]));
  const target = Math.max(0, Math.floor(Number(dailyLimit) || 0));
  if (!target || !jobs?.length) return allocations;

  // 只重分配原计划中 allocation>0 的岗位;历史上 allocation=0 等价于未进计划。
  // 若老数据异常为全 0,才按岗位顺序把官方额度给首批岗位,避免同步后仍无可跑岗位。
  const positive = jobs
    .map((job, index) => ({ job, index, weight: Math.max(0, Math.floor(Number(job.allocation) || 0)) }))
    .filter((item) => item.weight > 0);
  const basis = positive.length
    ? positive
    : jobs.map((job, index) => ({ job, index, weight: 1 }));

  const split = splitIntegerByWeight(basis, target);
  for (const item of basis) {
    allocations.set(Number(item.job.id), split.get(item.index) || 0);
  }
  return allocations;
}

function splitIntegerByWeight(items, total) {
  const result = new Map();
  const target = Math.max(0, Math.floor(Number(total) || 0));
  if (!target || !items.length) return result;
  const base = target >= items.length ? 1 : 0;
  let assigned = base * items.length;
  for (const item of items) result.set(item.index, base);

  let remaining = target - assigned;
  if (remaining <= 0) return result;

  const weightSum = items.reduce((sum, item) => sum + Math.max(0, Number(item.weight) || 0), 0) || items.length;
  const ranked = items.map((item) => {
    const exact = remaining * (Math.max(0, Number(item.weight) || 0) || 1) / weightSum;
    const whole = Math.floor(exact);
    result.set(item.index, (result.get(item.index) || 0) + whole);
    assigned += whole;
    return { index: item.index, remainder: exact - whole };
  }).sort((a, b) => b.remainder - a.remainder || a.index - b.index);

  remaining = target - assigned;
  for (let i = 0; i < remaining; i += 1) {
    const pick = ranked[i % ranked.length];
    result.set(pick.index, (result.get(pick.index) || 0) + 1);
  }
  return result;
}

function metadataForSyncedAllocation(value, allocation) {
  const metadata = value && typeof value === 'object' && !Array.isArray(value)
    ? { ...value }
    : parseJsonCell(value, {});
  if (!metadata.greetPlan) return metadata;

  const nextAllocation = Math.max(0, Math.floor(Number(allocation) || 0));
  if (nextAllocation <= 0) {
    delete metadata.greetPlan;
    return metadata;
  }

  let normalized;
  try {
    normalized = normalizeJobGreetPlan(metadata.greetPlan);
  } catch (_) {
    return metadata;
  }
  if (!normalized?.slots?.length) return metadata;

  const items = normalized.slots.map((slot, index) => ({
    slot,
    index,
    weight: Math.max(1, Math.floor(Number(slot.count) || 0))
  }));
  const counts = splitIntegerByWeight(items, nextAllocation);
  const slots = items
    .map((item) => ({ ...item.slot, count: counts.get(item.index) || 0 }))
    .filter((slot) => slot.count > 0);
  if (!slots.length) delete metadata.greetPlan;
  else metadata.greetPlan = { mode: 'custom', slots };
  return metadata;
}

// HH:MM 语法的唯一权威实现在 toc-automation/helpers.parseHHMMToMinute(执行侧解析同一份
// 落库数据,两份定义会漂移出「保存校验通过、调度静默丢窗」的断链);此处保留导出名转发。
function parseHHMM(value) {
  return parseHHMMToMinute(value);
}

module.exports = {
  PlanService,
  PlanValidationError,
  normalizeJobGreetPlan,
  greetPlanTotalCount,
  parseHHMM,
  DOW_COUNT
};
