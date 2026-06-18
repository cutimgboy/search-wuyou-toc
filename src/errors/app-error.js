// 携带 HTTP 状态码与机器可读 code 的业务错误。全局错误中间件按 error.code/status 映射响应。
function createPublicError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

module.exports = {
  createPublicError
};
