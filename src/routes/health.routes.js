const express = require('express');

// 存活探针。必须挂在 /api 鉴权门之前、且不在 /api 前缀下,否则探活会被拦截。
module.exports = function createHealthRouter() {
  const router = express.Router();

  router.get('/', (_req, res) => {
    res.json({ status: 'ok' });
  });

  return router;
};
