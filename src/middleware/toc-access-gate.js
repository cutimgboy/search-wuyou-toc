// /api 本地访问门(挂在 app.use('/api', ...) 之后,req.path 已去掉 /api 前缀)。
// ToC 单用户:整体放行 —— 访问控制改由可选本地 PIN 承担。/auth/ 与 /agent/ 本就豁免。
// 历史多用户/RBAC 的 401 未登录拦截已移除；pool 参数保留以稳定调用签名。
function createTocAccessGate(_pool) {
  return (req, res, next) => {
    next();
  };
}

module.exports = {
  createTocAccessGate
};
