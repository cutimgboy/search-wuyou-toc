const express = require('express');

// GET /api/task-lock:返回当前任务锁占用情况。
module.exports = function createTaskLockRouter({ services }) {
  const router = express.Router();

  router.get('/', (_req, res) => {
    const holders = services.taskLock?.getAllHolders?.() || [];
    const holder = holders[0] || null;
    res.json({ busy: holders.length > 0, holder, holders });
  });

  return router;
};
