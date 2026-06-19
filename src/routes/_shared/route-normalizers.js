const { sanitizePayloadByTaskType } = require('../../../public/automation-schedule-ux');

// 模块级 normalize 纯函数,跨 schedules 等组共用。逐字搬自 app.js,
// payload 经 sanitizePayloadByTaskType 按 taskType 清洗,语义须与原文件一致。
function normalizeScheduleUpsertInput(body = {}) {
  const taskType = body.taskType;
  return {
    jobKey: body.jobKey,
    taskType,
    cronExpression: body.cronExpression || '',
    enabled: body.enabled !== false,
    payload: sanitizePayloadByTaskType(taskType, body.payload || {}),
    priority: Number(body.priority) || 5,
    cooldownMinutes: Number(body.cooldownMinutes) || 60,
    dailyMaxRuns: Number.isFinite(Number(body.dailyMaxRuns)) ? Number(body.dailyMaxRuns) : 0
  };
}

module.exports = {
  normalizeScheduleUpsertInput
};
