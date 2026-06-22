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

  return router;
};
