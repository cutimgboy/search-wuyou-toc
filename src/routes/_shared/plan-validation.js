// Plan 校验错误统一响应:PlanService 抛 PlanValidationError(带 code/message/details)时
// 走这里转成 400 JSON。默认 error 机器码为 plan_validation_failed。
// 跨组共享(plans 组主用;若 jobs 等组也命中 PlanValidationError 可复用)。
function sendPlanValidationError(res, error) {
  res.status(400).json({
    error: error.code || 'plan_validation_failed',
    message: error.message,
    details: error.details || null
  });
}

module.exports = {
  sendPlanValidationError
};
