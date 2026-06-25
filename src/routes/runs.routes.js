const express = require('express');
const { resolveHrScope } = require('../middleware/auth');
const { canAccessRun, createGetRunScope, runBelongsToAccount } = require('./_shared/access');
const { createResolveBossAccountForHr } = require('./_shared/resolve-boss-account');

module.exports = function createRunsRouter(deps) {
  const { services, pool } = deps;
  const router = express.Router();

  const getRunScope = createGetRunScope(pool);
  const resolveBossAccountForHr = createResolveBossAccountForHr(pool);

  router.get('/', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const bossAccountId = await resolveBossAccountForHr(req);
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));

      const result = await services.agent.listRuns({
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        bossAccountId,
        status: req.query.status || '',
        mode: req.query.mode || '',
        dateFrom: req.query.dateFrom,
        dateTo: req.query.dateTo,
        page,
        pageSize
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:runId/events', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const runScope = await getRunScope(req.params.runId);
      if (runScope && (!canAccessRun(req.user, runScope) || !runBelongsToAccount(runScope, bossAccountId))) {
        return res.status(403).json({ error: 'forbidden', message: '无权查看其它招聘号的执行记录。' });
      }

      const result = await services.agent.listRunEvents(req.params.runId, {
        afterId: Number(req.query.afterId || 0)
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:runId', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const runScope = await getRunScope(req.params.runId);
      if (runScope && (!canAccessRun(req.user, runScope) || !runBelongsToAccount(runScope, bossAccountId))) {
        return res.status(403).json({ error: 'forbidden', message: '无权查看其它招聘号的执行详情。' });
      }

      const item = await services.agent.getRun(req.params.runId);
      if (!item) {
        res.status(404).json({
          error: 'run_not_found',
          message: '未找到对应执行任务。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:runId/stop', async (req, res, next) => {
    try {
      const runId = Number(req.params.runId);
      const bossAccountId = await resolveBossAccountForHr(req);
      const runScope = await getRunScope(runId);
      if (!runScope) {
        return res.status(404).json({ error: 'run_not_found', message: '未找到对应执行任务' });
      }

      if (!canAccessRun(req.user, runScope) || !runBelongsToAccount(runScope, bossAccountId)) {
        return res.status(403).json({ error: 'forbidden', message: '无权停止其它招聘号的任务' });
      }

      const result = await services.tocAutomation.stopRun(runId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
};
