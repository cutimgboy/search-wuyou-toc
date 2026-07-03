const express = require('express');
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

  // ToC 单租户:HR 账号恒 1。
  function resolvePlanHrAccountId() {
    return 1;
  }

  function planHasConfiguredSlots(plan) {
    return Array.isArray(plan?.slots) && plan.slots.length > 0;
  }

  async function getRuntimeStateForPlanEdit(bossAccountId) {
    if (services.runtimeState?.getState) {
      return services.runtimeState.getState({ bossAccountId });
    }
    if (!pool) return { pause_state: 'running' };
    const result = await pool.query(
      `select pause_state, pause_reason, pause_started_at
         from boss_accounts
        where id = $1
        limit 1`,
      [bossAccountId]
    );
    return result.rows[0] || { pause_state: 'running' };
  }

  async function findActiveAutomationRun(plan) {
    if (!pool || !plan?.id) return null;
    const result = await pool.query(
      `select sr.id, sr.mode, sr.status
         from sourcing_runs sr
         left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        where sr.status in ('pending', 'running')
          and (
            psr.plan_id = $1
            or sr.job_id in (
              select psj.job_id
                from plan_slot_jobs psj
                join plan_slots ps on ps.id = psj.slot_id
               where ps.plan_id = $1
            )
          )
        order by sr.id desc
        limit 1`,
      [plan.id]
    );
    return result.rows[0] || null;
  }

  async function ensurePlanEditable({ bossAccountId, plan, res }) {
    // 首次创建空计划不拦截；已有计划的修改要求:1) 没有正在执行的自动任务(活跃 sourcing run);
    // 2) 已在「今日战报」暂停自动寻源。
    // 当天存在 running 状态的 plan_slot_run 不再单独拦截:暂停后它只是「当天进度」的载体,
    // 恢复寻源时 tick 会按最新配置重建岗位清单并按 job_id 合并已跑进度(当天改计划当天生效,
    // 控量由 candidate_actions 账本兜底),不存在改动与执行快照互相打架的问题。
    if (!planHasConfiguredSlots(plan)) return true;

    const activeRun = await findActiveAutomationRun(plan);
    if (activeRun) {
      res.status(409).json({
        error: 'plan_edit_locked_while_running',
        reason: 'active_run',
        runId: activeRun.id,
        mode: activeRun.mode,
        message: '当前有自动任务正在执行，请等本轮结束或先停止任务后再修改寻源计划。'
      });
      return false;
    }

    const runtime = await getRuntimeStateForPlanEdit(bossAccountId);
    const pauseState = runtime?.pause_state || 'running';
    if (pauseState !== 'paused') {
      res.status(409).json({
        error: 'plan_edit_locked_while_sourcing_enabled',
        reason: 'sourcing_enabled',
        pauseState,
        message: '自动寻源开启时不能修改寻源计划，请先到「今日战报」暂停自动寻源后再调整。'
      });
      return false;
    }
    return true;
  }

  router.get('/me', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(req);
      if (!bossAccountId) {
        return res.json({ item: null, bossAccountId: null });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      res.json({ item: plan, bossAccountId });
    } catch (error) {
      next(error);
    }
  });

  router.post('/me/slots', async (req, res, next) => {
    try {
      const hrAccountId = resolvePlanHrAccountId(req, res);
      if (!hrAccountId) return;
      const bossAccountId = await resolveBossAccountForHr(req);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const existingPlan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!await ensurePlanEditable({ bossAccountId, plan: existingPlan, res })) return;
      const plan = existingPlan || await services.plan.ensurePlan({ bossAccountId, hrAccountId });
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
      const bossAccountId = await resolveBossAccountForHr(req);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.status(404).json({ error: 'plan_not_found' });
      const slotId = Number(req.params.slotId);
      const slotBelongsToPlan = (plan.slots || []).some((s) => Number(s.id) === slotId);
      if (!slotBelongsToPlan) return res.status(404).json({ error: 'slot_not_found' });
      if (!await ensurePlanEditable({ bossAccountId, plan, res })) return;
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
      const bossAccountId = await resolveBossAccountForHr(req);
      if (!bossAccountId) {
        return res.status(400).json({ error: 'no_boss_account', message: 'HR 未绑定 BOSS 账号' });
      }
      const plan = await services.plan.getPlanByBossAccountId(bossAccountId);
      if (!plan) return res.status(404).json({ error: 'plan_not_found' });
      const slotId = Number(req.params.slotId);
      const slotBelongsToPlan = (plan.slots || []).some((s) => Number(s.id) === slotId);
      if (!slotBelongsToPlan) return res.status(404).json({ error: 'slot_not_found' });
      if (!await ensurePlanEditable({ bossAccountId, plan, res })) return;
      const item = await services.plan.deleteSlot(slotId);
      res.json({ ok: true, item });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  return router;
};
