const express = require('express');
const { resolveHrScope } = require('../middleware/auth');

// /api/dashboard:仪表盘汇总与招聘数据同步(纯 service 透传)。
module.exports = function createDashboardRouter({ services }) {
  const router = express.Router();

  router.get('/summary', async (req, res, next) => {
    try {
      const scope = resolveHrScope(req) || {};
      const summary = await services.dashboard.getSummary({ hrAccountId: scope.hrAccountId, departmentId: scope.departmentId });
      res.json(summary);
    } catch (error) {
      next(error);
    }
  });

  router.post('/sync-recruit-data', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id || req.body?.hrAccountId;
      const result = await services.dashboard.syncRecruitData({ ...req.body, hrAccountId });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
};
