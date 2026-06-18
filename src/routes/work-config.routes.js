const express = require('express');

// /api/work-config:HR 工作时段配置(scheduler 服务 + by-dow 裸 SQL 读写)。
module.exports = function createWorkConfigRouter({ services, pool }) {
  const router = express.Router();

  router.get('/', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) {
        return res.json({ item: null });
      }
      const item = await services.scheduler.getWorkConfig(hrAccountId);
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { workWindows, queueMode, enabled } = req.body;
      const item = await services.scheduler.upsertWorkConfig({
        hrAccountId,
        workWindows: workWindows || [{ start: '09:00', end: '18:00' }],
        queueMode: queueMode || 'priority',
        enabled
      });
      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.get('/by-dow', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId;
      if (!hrAccountId) return res.json({ item: null });
      const result = await pool.query(
        `select work_windows, work_windows_by_dow, enabled from hr_account_work_config where hr_account_id = $1 limit 1`,
        [Number(hrAccountId)]
      );
      res.json({ item: result.rows[0] || null });
    } catch (error) {
      next(error);
    }
  });

  router.post('/by-dow', async (req, res, next) => {
    try {
      const hrAccountId = req.user?.hr_account_id || req.user?.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const byDow = req.body?.workWindowsByDow || {};
      // 形态：{ "0": [], "1": [{"start":"09:00","end":"21:00"}], ... }
      // 简单形状校验：key 是 "0".."6"，value 是数组
      for (const [k, v] of Object.entries(byDow)) {
        if (!/^[0-6]$/.test(k)) {
          return res.status(400).json({ error: 'invalid_dow_key', message: `非法 dow 键 ${k}` });
        }
        if (!Array.isArray(v)) {
          return res.status(400).json({ error: 'invalid_windows_array' });
        }
      }
      // upsert：保留旧 work_windows 不动（兼容回落）
      const existing = await pool.query(
        `select id from hr_account_work_config where hr_account_id = $1 limit 1`,
        [Number(hrAccountId)]
      );
      if (existing.rows[0]) {
        await pool.query(
          `update hr_account_work_config
              set work_windows_by_dow = $2, updated_at = current_timestamp
            where hr_account_id = $1`,
          [Number(hrAccountId), byDow]
        );
      } else {
        await pool.query(
          `insert into hr_account_work_config (hr_account_id, work_windows_by_dow)
           values ($1, $2)`,
          [Number(hrAccountId), byDow]
        );
      }
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
