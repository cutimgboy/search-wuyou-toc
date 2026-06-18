const { isSqlitePool } = require('../db/sqlite-pool');

// /api 登录门(挂在 app.use('/api', ...) 之后,req.path 已去掉 /api 前缀)。
// 行为(与原 app.js 内联中间件逐字一致,不可改动):
//   1) 豁免 /auth/ 与 /agent/(登录与 agent 回调免鉴权);
//   2) SQLite(ToC 单用户)模式整体放行 —— 访问控制改由可选本地 PIN 承担;
//   3) 其余(toB/PG 多租户)要求已登录 req.user,否则 401 unauthorized。
function createTocAccessGate(pool) {
  return (req, res, next) => {
    if (req.path.startsWith('/auth/') || req.path.startsWith('/agent/')) {
      return next();
    }
    if (isSqlitePool(pool)) {
      return next();
    }
    if (!req.user) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    next();
  };
}

module.exports = {
  createTocAccessGate
};
