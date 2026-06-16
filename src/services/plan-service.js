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

const { isSqlitePool } = require('../db/sqlite-pool');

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

class PlanService {
  constructor({ pool }) {
    this.pool = pool;
    this.isSqlite = isSqlitePool(pool);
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
  async hasActivePlan(hrAccountId) {
    if (this.isSqlite) {
      const result = await this.pool.query(
        `select 1
           from recruitment_plans p
          where p.id = 1
            and p.status = 'active'
            and exists (select 1 from plan_slots s where s.plan_id = p.id)
          limit 1`
      );
      return result.rows.length > 0;
    }

    if (!hrAccountId) return false;
    const result = await this.pool.query(
      `select 1
         from recruitment_plans p
        where p.hr_account_id = $1
          and p.status = 'active'
          and exists (select 1 from plan_slots s where s.plan_id = p.id)
        limit 1`,
      [hrAccountId]
    );
    return result.rows.length > 0;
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
    if (this.isSqlite) {
      const id = Number(bossAccountId) || 1;
      const result = await this.pool.query(
        `insert into recruitment_plans (id, boss_account_id, hr_account_id, status, metadata)
         values (1, $1, $2, 'active', '{}')
         on conflict (id) do update
           set boss_account_id = excluded.boss_account_id,
               hr_account_id = excluded.hr_account_id,
               status = 'active',
               pause_reason = null,
               pause_started_at = null,
               updated_at = current_timestamp
         returning *`,
        [id, hrAccountId || null]
      );
      return result.rows[0];
    }

    if (!bossAccountId || !hrAccountId) {
      throw new PlanValidationError('missing_account_ids', 'bossAccountId and hrAccountId are required');
    }
    // 重新激活：如果之前 discardPlan 把 status 设成 'discarded'，
    // 这次 ensure 必须把它拉回 'active'，否则后续 dispatcher 与 UI 都会
    // 把它当作"未配置"，HR 的新写入静默无效化。
    const result = await this.pool.query(
      `insert into recruitment_plans (boss_account_id, hr_account_id)
       values ($1, $2)
       on conflict (boss_account_id) do update
         set status = 'active',
             pause_reason = null,
             pause_started_at = null,
             updated_at = now()
       returning *`,
      [bossAccountId, hrAccountId]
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
    if (this.isSqlite) {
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

    if (!planId) throw new PlanValidationError('missing_plan_id');
    // 入参为 nil 或全 true：进入 V3.1 简化模式
    const isV31Mode = !applicableDays || applicableDays.every((b) => b === true);
    const effectiveDays = isV31Mode ? [true, true, true, true, true, true, true] : applicableDays;
    this.#validateSlotShape({ slotType, startMinute, endMinute, applicableDays: effectiveDays, jobs });

    // slot.metadata 透传(目前没字段消费,但保留扩展位)。
    // interactionTypes 已迁移到 per-job (plan_slot_jobs.metadata),不再读 slot 级。
    const effectiveSlotMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...metadata } : {};

    if (workWindowsByDow) {
      if (isV31Mode) {
        this.#assertSlotReachable({ startMinute, endMinute, workWindowsByDow });
      } else {
        this.#validateWithinWorkHours({ startMinute, endMinute, applicableDays: effectiveDays, workWindowsByDow });
      }
    }

    if (slotId) {
      await this.#assertSlotNotRunning(slotId, '当前时段正在执行中，核心配置需等任务结束后再修改');
    }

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

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      let slotRow;
      if (slotId) {
        const update = await client.query(
          `update plan_slots
              set slot_type = $2,
                  start_minute = $3,
                  end_minute = $4,
                  applicable_days = $5,
                  metadata = $6,
                  updated_at = now()
            where id = $1
              and plan_id = $7
            returning *`,
          [slotId, slotType, startMinute, endMinute, effectiveDays, effectiveSlotMetadata, planId]
        );
        if (!update.rows[0]) throw new PlanValidationError('slot_not_found');
        slotRow = update.rows[0];
        await client.query('delete from plan_slot_jobs where slot_id = $1', [slotId]);
      } else {
        const insert = await client.query(
          `insert into plan_slots
             (plan_id, slot_type, start_minute, end_minute, applicable_days, metadata)
           values ($1, $2, $3, $4, $5, $6)
           returning *`,
          [planId, slotType, startMinute, endMinute, effectiveDays, effectiveSlotMetadata]
        );
        slotRow = insert.rows[0];
      }

      for (let i = 0; i < jobs.length; i += 1) {
        const job = jobs[i];
        // followup 时 sanitize job.metadata.interactionTypes;greeting 时丢弃(不消费),
        // 保持 plan_slot_jobs.metadata 干净。
        const rawMeta = job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata)
          ? { ...job.metadata }
          : {};
        if (slotType === 'followup') {
          rawMeta.interactionTypes = sanitizeSlotInteractionTypes(rawMeta.interactionTypes);
        } else if ('interactionTypes' in rawMeta) {
          delete rawMeta.interactionTypes;
        }
        await client.query(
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

      await client.query('COMMIT');
      slotRow.jobs = await this.#loadJobsForSlot(slotRow.id);
      return slotRow;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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

  async discardPlan(planId, { reason } = {}) {
    if (!planId) throw new PlanValidationError('missing_plan_id');
    await this.pool.query(
      `update recruitment_plans
          set status = 'discarded',
              pause_reason = $2,
              updated_at = now()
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
    this.#validateSlotShape({ slotType, startMinute, endMinute, applicableDays: effectiveDays, jobs });

    const effectiveSlotMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? { ...metadata }
      : {};

    // C 端没有 per-dow Agent 工作时间配置 UI,plan 页的「工作时段 + 生效星期」就是
    // 唯一真相源;若按后台默认 work_windows_by_dow(周日为空)做严格校验,勾选周六/周日
    // 会直接 day_not_working 保存失败,而执行侧(toc-automation resolveCurrentSlot)
    // 只看 applicable_days,根本不消费 work windows —— 故 SQLite 路径跳过该校验。

    // SQLite TOC 执行侧在进入 slot 时会把 jobs / allocation 冻结进
    // plan_slot_runs.snapshot；用户运行中修改页面配置时，当前 run 继续按快照跑，
    // 持久化 slot 配置只影响后续 tick/后续日期。这里不再用 running run 拦截保存，
    // 否则运行中调整打招呼数量会被后端拒绝并在前端表现为通用“保存失败”。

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

      for (let i = 0; i < jobs.length; i += 1) {
        const job = jobs[i];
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
    if (this.isSqlite) {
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
      const jobs = await this.pool.query(
        `select id, slot_id, job_id, allocation, position, metadata
           from plan_slot_jobs
          where slot_id in (${placeholders})
          order by position asc, id asc`,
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
    const slotIds = slots.rows.map((r) => r.id);
    const jobs = await this.pool.query(
      `select id, slot_id, job_id, allocation, position, metadata
         from plan_slot_jobs
        where slot_id = any($1::bigint[])
        order by position asc, id asc`,
      [slotIds]
    );
    const jobsBySlot = new Map();
    for (const row of jobs.rows) {
      if (!jobsBySlot.has(row.slot_id)) jobsBySlot.set(row.slot_id, []);
      jobsBySlot.get(row.slot_id).push(row);
    }
    return slots.rows.map((slot) => ({
      ...slot,
      jobs: jobsBySlot.get(slot.id) || []
    }));
  }

  async #loadJobsForSlot(slotId) {
    if (this.isSqlite) {
      const result = await this.pool.query(
        `select id, slot_id, job_id, allocation, position, metadata
           from plan_slot_jobs
          where slot_id = $1
          order by position asc, id asc`,
        [slotId]
      );
      return result.rows.map(parsePlanJobJson);
    }

    const result = await this.pool.query(
      `select id, slot_id, job_id, allocation, position, metadata
         from plan_slot_jobs
        where slot_id = $1
        order by position asc, id asc`,
      [slotId]
    );
    return result.rows;
  }

  async #findOverlappingSlots({ planId, excludeSlotId, startMinute, endMinute, applicableDays }) {
    if (this.isSqlite) {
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

    // 取出同 plan 的其他 slot，逐个检查"applicable_days 有交集 且 时间区间重叠"
    const result = await this.pool.query(
      `select id, start_minute, end_minute, applicable_days
         from plan_slots
        where plan_id = $1
          and ($2::bigint is null or id <> $2)`,
      [planId, excludeSlotId]
    );
    return result.rows.filter((other) => {
      const daysOverlap = applicableDays.some((on, idx) => on && other.applicable_days?.[idx]);
      if (!daysOverlap) return false;
      // 时间区间开半闭 [start, end)：相邻不算重叠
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

function parseHHMM(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h < 0 || h > 24 || mm < 0 || mm > 59) return null;
  return h * 60 + mm;
}

module.exports = {
  PlanService,
  PlanValidationError,
  parseHHMM,
  DOW_COUNT
};
