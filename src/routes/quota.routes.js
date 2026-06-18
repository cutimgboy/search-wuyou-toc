const express = require('express');

// /api/quota:配额状态机(PRD V3 §6.5,自动 sync retry-then-skip + 手动兜底)。
//   GET  /state         拉当前 quota 快照(含 manual fallback active flag)
//   POST /manual-total  HR 在 UI 输入今日总配额,激活本地扣减模式
module.exports = function createQuotaRouter({ services }) {
  const router = express.Router();

  router.get('/state', async (req, res, next) => {
    try {
      if (!services.quota) return res.status(503).json({ error: 'quota_service_unavailable' });
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) return res.status(400).json({ error: 'hr_account_id_required' });
      const state = await services.quota.getQuotaState({ hrAccountId });
      res.json(state);
    } catch (error) {
      next(error);
    }
  });

  router.post('/manual-total', async (req, res, next) => {
    try {
      if (!services.quota) return res.status(503).json({ error: 'quota_service_unavailable' });
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) return res.status(400).json({ error: 'hr_account_id_required' });
      const total = Number(req.body?.total);
      const result = await services.quota.setManualTotal({ hrAccountId, total });
      res.json(result);
    } catch (error) {
      if (error?.message === 'invalid_total') {
        return res.status(400).json({ error: 'invalid_total', message: 'total 必须是正整数' });
      }
      next(error);
    }
  });

  return router;
};
