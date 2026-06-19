const express = require('express');
const { isSqlitePool } = require('../db/sqlite-pool');
const { isSystemAdmin } = require('../middleware/auth');
const { createResolveBossAccountForHr } = require('./_shared/resolve-boss-account');
const { sendPlanValidationError } = require('./_shared/plan-validation');

// --- Recruitment Plan v3 (灵活化编排) ---
//
// 单 HR : 1 BOSS 账号下，Plan 与 boss_account 1:1。HR 角色仅能操作自己的
// 那个 plan；管理员可以按 hrAccountId 指定。请求里不暴露 plan id —— 一律
// 通过 hrAccountId 解析对应的 boss_account_id 后再操作 PlanService。
module.exports = function createPlansRouter({ services, pool }) {
  const router = express.Router();

  const resolveBossAccountForHr = createResolveBossAccountForHr(pool);

  function resolvePlanHrAccountId(req, res) {
    if (isSqlitePool(pool)) return 1;
    if (isSystemAdmin(req.user) && req.query.hrAccountId) {
      return Number(req.query.hrAccountId) || null;
    }
    const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId || null;
    if (!hrAccountId) {
      res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      return null;
    }
    return Number(hrAccountId);
  }

  router.get('/me', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.json({ item: null, bossAccountId: null });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      res.json({ item: plan, bossAccountId });
    } catch (error) {
      next(error);
    }
  });

  // 当前正在执行的 Slot + Job（PRD §6.1.3 区块 1 第 3 KPI 数据来源）
  router.get('/me/current', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId || !pool) return res.json({ item: null });
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.json({ item: null });
      // 找今日 running 的 plan_slot_run（按 id desc 取最新）
      const runRow = await pool.query(
        `select * from plan_slot_runs
          where plan_id = $1
            and run_date = current_date
            and status = 'running'
          order by id desc limit 1`,
        [plan.id]
      );
      if (!runRow.rows[0]) return res.json({ item: null });
      const slotRun = runRow.rows[0];
      // 在 snapshot.jobs 找 status='running' 的 job；若没有则返回"待机"语义（current_job=null）
      const runningJob = (slotRun.snapshot?.jobs || []).find((j) => j.status === 'running') || null;
      let currentJob = null;
      if (runningJob) {
        const jobLookup = await pool.query(
          `select id, job_key, job_name from jobs where id = $1 limit 1`,
          [runningJob.job_id]
        );
        const jobMeta = jobLookup.rows[0] || {};
        currentJob = {
          job_id: runningJob.job_id,
          job_key: jobMeta.job_key || null,
          job_name: jobMeta.job_name || null,
          allocation_target: runningJob.allocation_target ?? null
        };
      }
      res.json({
        item: {
          slot_run: {
            id: slotRun.id,
            slot_id: slotRun.slot_id,
            slot_type: slotRun.snapshot?.slot_type || null,
            start_minute: slotRun.snapshot?.start_minute,
            end_minute: slotRun.snapshot?.end_minute,
            is_terminal: slotRun.is_terminal,
            started_at: slotRun.started_at
          },
          current_job: currentJob
        }
      });
    } catch (error) {
      next(error);
    }
  });

  // 执行记录（最近 N 条 plan_slot_runs，逆序）
  router.get('/me/executions', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId || !pool) return res.json({ items: [] });
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.json({ items: [] });
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      // run_date 用 to_char 在 SQL 层格式化为 'YYYY-MM-DD' 字符串,绕过 node-pg 把
      // DATE 解析成本地午夜 Date 对象再 JSON 序列化成 UTC ISO 的链路 —— 在 UTC+8 时区下
      // 本地 2026-05-13 00:00 = UTC 2026-05-12 16:00,前端 .slice(0,10) 拿到的会变成
      // 前一天,导致 indexTodaysSlotRuns 永远找不到今天的 slot_run,slot 状态永远显示
      // "今天待执行"。
      const rows = await pool.query(
        `select id, slot_id, to_char(run_date, 'YYYY-MM-DD') as run_date,
                status, is_terminal, snapshot,
                started_at, finished_at
           from plan_slot_runs
          where plan_id = $1
          order by started_at desc, id desc
          limit $2`,
        [plan.id, limit]
      );
      // 拼上 job 名（一次 lookup 所有涉及 jobId）避免 N+1
      const jobIds = new Set();
      for (const r of rows.rows) {
        for (const j of (r.snapshot?.jobs || [])) {
          if (j.job_id) jobIds.add(Number(j.job_id));
        }
      }
      let jobNameById = new Map();
      if (jobIds.size > 0) {
        const jobsRows = await pool.query(
          `select id, job_name from jobs where id = any($1::bigint[])`,
          [Array.from(jobIds)]
        );
        for (const j of jobsRows.rows) jobNameById.set(Number(j.id), j.job_name);
      }
      const items = rows.rows.map((r) => ({
        id: r.id,
        slot_id: r.slot_id,
        run_date: r.run_date,
        status: r.status,
        is_terminal: r.is_terminal,
        slot_type: r.snapshot?.slot_type || null,
        start_minute: r.snapshot?.start_minute ?? null,
        end_minute: r.snapshot?.end_minute ?? null,
        started_at: r.started_at,
        finished_at: r.finished_at,
        jobs: (r.snapshot?.jobs || []).map((j) => ({
          job_id: j.job_id,
          job_name: jobNameById.get(Number(j.job_id)) || null,
          allocation_target: j.allocation_target ?? null,
          status: j.status,
          skip_reason: j.skip_reason || null
        })),
        terminal_absorb: r.snapshot?.terminal_absorb || null
      }));
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/me/slots', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.ensurePlan({ bossAccountId, hrAccountId });
      const workConfig = await services.scheduler.getWorkConfig(hrAccountId);
      const workWindowsByDow = workConfig?.work_windows_by_dow || null;
      const slot = await services.plan.upsertSlot({
        planId: plan.id,
        slotType: req.body.slotType,
        startMinute: Number(req.body.startMinute),
        endMinute: Number(req.body.endMinute),
        applicableDays: req.body.applicableDays,
        jobs: req.body.jobs || [],
        workWindowsByDow,
        metadata: req.body.metadata || {}
      });
      res.json({ item: slot });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  router.put('/me/slots/:slotId', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.status(404).json({ error: 'plan_not_found' });
      const slotId = Number(req.params.slotId);
      const slotBelongsToPlan = (plan.slots || []).some((s) => Number(s.id) === slotId);
      if (!slotBelongsToPlan) return res.status(404).json({ error: 'slot_not_found' });
      const workConfig = await services.scheduler.getWorkConfig(hrAccountId);
      const workWindowsByDow = workConfig?.work_windows_by_dow || null;
      const slot = await services.plan.upsertSlot({
        planId: plan.id,
        slotId,
        slotType: req.body.slotType,
        startMinute: Number(req.body.startMinute),
        endMinute: Number(req.body.endMinute),
        applicableDays: req.body.applicableDays,
        jobs: req.body.jobs || [],
        workWindowsByDow,
        metadata: req.body.metadata || {}
      });
      res.json({ item: slot });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  router.delete('/me/slots/:slotId', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.status(404).json({ error: 'plan_not_found' });
      const slotId = Number(req.params.slotId);
      const slotBelongsToPlan = (plan.slots || []).some((s) => Number(s.id) === slotId);
      if (!slotBelongsToPlan) return res.status(404).json({ error: 'slot_not_found' });
      const item = await services.plan.deleteSlot(slotId);
      res.json({ ok: true, item });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  // 一键应用周模板（PRD §7.4）：仅在空 Plan 状态可用，避免覆盖 HR 现有配置
  router.post('/me/apply-template', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const existingPlan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (existingPlan && (existingPlan.slots || []).length > 0) {
        return res.status(409).json({
          error: 'plan_not_empty',
          message: '当前已有排班时段，请先清空再应用模板'
        });
      }
      // Step 1: 工作时间默认 Mon-Fri 09:00-21:00 + Sat 10:00-18:00（如果当前为空才写入）
      const wcRes = await pool.query(
        `select work_windows_by_dow from hr_account_work_config where hr_account_id = $1 limit 1`,
        [hrAccountId]
      );
      const existingByDow = wcRes.rows[0]?.work_windows_by_dow || {};
      const hasAnyByDow = Object.values(existingByDow).some((arr) => Array.isArray(arr) && arr.length > 0);
      const defaultByDow = {
        '0': [],
        '1': [{ start: '09:00', end: '21:00' }],
        '2': [{ start: '09:00', end: '21:00' }],
        '3': [{ start: '09:00', end: '21:00' }],
        '4': [{ start: '09:00', end: '21:00' }],
        '5': [{ start: '09:00', end: '21:00' }],
        '6': [{ start: '10:00', end: '18:00' }]
      };
      const finalByDow = hasAnyByDow ? existingByDow : defaultByDow;
      const exists = wcRes.rows[0];
      if (exists) {
        await pool.query(
          `update hr_account_work_config set work_windows_by_dow = $2, updated_at = current_timestamp where hr_account_id = $1`,
          [hrAccountId, finalByDow]
        );
      } else {
        await pool.query(
          `insert into hr_account_work_config (hr_account_id, work_windows_by_dow) values ($1, $2)`,
          [hrAccountId, finalByDow]
        );
      }
      // Step 2: 取该 HR 的前 2 个 active jobs 作为示例 slot 的岗位
      const jobsRes = await pool.query(
        `select id, job_name from jobs where hr_account_id = $1 and status = 'open' order by id asc limit 2`,
        [hrAccountId]
      );
      const sampleJobs = jobsRes.rows;
      if (sampleJobs.length === 0) {
        return res.status(400).json({
          error: 'no_open_jobs',
          message: '当前 HR 没有处于上架状态的岗位，无法生成示例 Slot'
        });
      }
      // Step 3: 确保 Plan，写入 2 个示例 Slot（Greeting Mon-Fri 09-11 / Followup Mon-Fri 14-16）
      const plan = await services.plan.ensurePlan({ bossAccountId, hrAccountId });
      const monFri = [false, true, true, true, true, true, false];
      const greetingJobs = sampleJobs.map((j, idx) => ({
        jobId: j.id, allocation: 20 - idx * 5, position: idx
      }));
      const followupJobs = sampleJobs.map((j, idx) => ({
        jobId: j.id, position: idx
      }));
      const greetingSlot = await services.plan.upsertSlot({
        planId: plan.id, slotType: 'greeting',
        startMinute: 9 * 60, endMinute: 11 * 60,
        applicableDays: monFri, jobs: greetingJobs,
        workWindowsByDow: finalByDow,
        metadata: { from_template: 'standard_weekday' }
      });
      const followupSlot = await services.plan.upsertSlot({
        planId: plan.id, slotType: 'followup',
        startMinute: 14 * 60, endMinute: 16 * 60,
        applicableDays: monFri, jobs: followupJobs,
        workWindowsByDow: finalByDow,
        metadata: { from_template: 'standard_weekday' }
      });
      res.json({
        ok: true,
        applied_template: 'standard_weekday',
        slots_created: 2,
        sample_jobs: sampleJobs.map((j) => j.job_name),
        slot_ids: [greetingSlot.id, followupSlot.id]
      });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  router.post('/me/discard', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(hrAccountId);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.json({ ok: true });
      await services.plan.discardPlan(plan.id, { reason: req.body?.reason || null });
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
