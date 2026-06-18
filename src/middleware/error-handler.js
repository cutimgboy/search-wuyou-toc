// 全局错误中间件:查 ERROR_CODE_MAP 映射业务错误码;否则按 code/status 或
// statusCode/publicMessage 通用映射;兜底 500。行为与原 app.js 内联中间件一致。
const { ERROR_CODE_MAP } = require('../errors/error-code-map');

function createErrorHandler() {
  return (error, _req, res, _next) => {
    const mapped = error && ERROR_CODE_MAP[error.message];
    if (mapped) {
      res.status(mapped.status).json(mapped.body(error));
      return;
    }

    if (error.code && error.status) {
      res.status(error.status).json({
        error: error.code,
        message: error.message
      });
      return;
    }

    if (error.statusCode && error.publicMessage) {
      res.status(error.statusCode).json({
        error: error.message,
        message: error.publicMessage
      });
      return;
    }

    res.status(500).json({
      error: error.message
    });
  };
}

module.exports = {
  createErrorHandler
};
