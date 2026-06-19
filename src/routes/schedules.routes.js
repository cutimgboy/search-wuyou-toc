const express = require('express');
const { resolveHrScope } = require('../middleware/auth');
const { canAccessRun, createGetScheduleScope } = require('./_shared/access');
const { normalizeScheduleUpsertInput } = require('./_shared/route-normalizers');

// /api/schedules:自动化调度任务(scheduled_jobs)。逐字搬自 app.js。
// getScheduleScope 同 runs 模式(access.js 工厂),canAccessRun 复用同模块;
// trigger 的 plan_active_legacy_disabled 409 双匹配契约(code 或 message)须保持。
module.exports = function createSchedulesRouter({ services, pool }) {
  const router = express.Router();
  const getScheduleScope = createGetScheduleScope(pool);

  router.get('/', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const items = await services.scheduler.listSchedules({
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id;
      if (hrAccountId) {
        let workConfig = await services.scheduler.getWorkConfig(hrAccountId);
        if (!workConfig) {
          workConfig = await services.scheduler.upsertWorkConfig({
            hrAccountId,
            workWindows: [{ start: '09:00', end: '18:00' }],
            queueMode: 'priority',
            enabled: true
          });
        }
      }
      const scheduleInput = normalizeScheduleUpsertInput(req.body);
      const item = await services.scheduler.upsertSchedule({
        ...scheduleInput,
        hrAccountId
      });
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:id/trigger', async (req, res, next) => {
    try {
      const scheduleScope = await getScheduleScope(req.params.id);
      if (scheduleScope && !canAccessRun(req.user, scheduleScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权触发该调度任务。' });
      }
      const result = await services.scheduler.triggerSchedule(req.params.id, { manualTrigger: true });
      res.json(result);
    } catch (error) {
      if (error.code === 'plan_active_legacy_disabled' || error.message === 'plan_active_legacy_disabled') {
        return res.status(409).json({
          error: 'plan_active_legacy_disabled',
          message: '已启用 Agent 排班，旧自动化调度任务不可手动触发。请前往 Agent 排班配置时段。'
        });
      }
      next(error);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const scheduleScope = await getScheduleScope(req.params.id);
      if (scheduleScope && !canAccessRun(req.user, scheduleScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权删除该调度任务。' });
      }
      const item = await services.scheduler.deleteSchedule(req.params.id);
      res.json({ ok: true, item });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id/toggle', async (req, res, next) => {
    try {
      const scheduleScope = await getScheduleScope(req.params.id);
      if (scheduleScope && !canAccessRun(req.user, scheduleScope)) {
        return res.status(403).json({ error: 'forbidden', message: '无权启停该调度任务。' });
      }
      const item = await services.scheduler.toggleSchedule(req.params.id, req.body.enabled);
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
