const test = require('node:test');
const assert = require('node:assert/strict');

const { createErrorHandler } = require('../src/middleware/error-handler');

function run(error) {
  const res = {
    _status: null,
    _body: null,
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; }
  };
  createErrorHandler()(error, {}, res, () => {});
  return res;
}

test('静态错误码:状态码与文案逐字映射', () => {
  const cases = [
    ['boss_encrypt_geek_id_missing', 400, '候选人写入缺少 bossEncryptGeekId。'],
    ['candidate_identifier_missing', 400, '候选人写入缺少 candidateId 或 bossEncryptGeekId。'],
    ['job_key_required_for_geek_lookup', 400, '按 bossEncryptGeekId 写入消息、动作或附件时必须同时提供 jobKey。'],
    ['automation_daily_limit_reached', 503, '自动化执行通道当日额度已用尽，未实际触发职位同步。'],
    ['automation_provider_error', 502, '自动化执行通道调用上游服务失败，未实际触发职位同步。'],
    ['invalid_role', 400, '不支持 legacy enterprise_admin 角色，请改用 dept_admin、system_admin 或 hr。'],
    ['schedule_not_found', 404, '未找到对应的自动化任务配置。'],
    ['boss_account_not_found', 404, '未找到指定的 BOSS 招聘号，请刷新后重试。'],
    ['boss_login_request_forbidden', 403, '仅允许从本机寻源助手发起 BOSS 登录。']
  ];
  for (const [code, status, message] of cases) {
    const res = run(new Error(code));
    assert.equal(res._status, status, code);
    assert.deepEqual(res._body, { error: code, message }, code);
  }
});

test('task_already_running 透传 holder', () => {
  const e = Object.assign(new Error('task_already_running'), { holder: 'hr-7' });
  const res = run(e);
  assert.equal(res._status, 409);
  assert.deepEqual(res._body, {
    error: 'task_already_running',
    message: '当前已有任务在执行，请等待完成后再试。',
    holder: 'hr-7'
  });
  // holder 缺失 -> null
  assert.equal(run(new Error('task_already_running'))._body.holder, null);
});

test('job_sync_requires_source_paused 返回关闭自动寻源提示', () => {
  const error = Object.assign(new Error('job_sync_requires_source_paused'), { pauseState: 'running' });
  const res = run(error);
  assert.equal(res._status, 409);
  assert.deepEqual(res._body, {
    error: 'job_sync_requires_source_paused',
    pauseState: 'running',
    message: '请先在「今日战报」关闭自动寻源，再同步职位。'
  });
});

test('source_schedule_blocked 按 reason 切换文案,透传 blockedUntil', () => {
  const view = Object.assign(new Error('source_schedule_blocked'), { reason: 'boss_view_quota_exhausted', blockedUntil: '2026-06-19T00:00:00Z' });
  const r1 = run(view);
  assert.equal(r1._status, 409);
  assert.deepEqual(r1._body, {
    error: 'source_schedule_blocked',
    reason: 'boss_view_quota_exhausted',
    blockedUntil: '2026-06-19T00:00:00Z',
    message: '今日查看候选人权益已达上限，source 寻源已暂停至次日，请勿重复手动触发。'
  });
  assert.match(run(Object.assign(new Error('source_schedule_blocked'), { reason: 'boss_resume_quota_exhausted' }))._body.message, /简历下载/);
  // 缺省 reason -> 沟通 + 默认 reason
  const def = run(new Error('source_schedule_blocked'))._body;
  assert.equal(def.reason, 'boss_chat_quota_exhausted');
  assert.equal(def.blockedUntil, null);
  assert.match(def.message, /沟通/);
});

test('boss_auth_paused 按 authState 切换文案,透传账号字段', () => {
  const e = Object.assign(new Error('boss_auth_paused'), {
    authState: 'login_required', authReason: 'cookie_expired', bossAccountId: 3, hrAccountId: 6
  });
  const res = run(e);
  assert.equal(res._status, 409);
  assert.deepEqual(res._body, {
    error: 'boss_auth_paused',
    authState: 'login_required',
    authReason: 'cookie_expired',
    bossAccountId: 3,
    hrAccountId: 6,
    message: '该 BOSS 账号当前需重新登录。请 HR 在 Chrome 中重新登录 / 完成验证后，由管理员到"资源管理 → 浏览器实例"点击"标记已恢复"再触发任务。'
  });
  assert.match(run(Object.assign(new Error('boss_auth_paused'), { authState: 'verifying' }))._body.message, /需完成安全验证/);
  assert.match(run(new Error('boss_auth_paused'))._body.message, /已暂停/);
});

test('通用兜底:code+status / statusCode+publicMessage / 500', () => {
  const r1 = run(Object.assign(new Error('LLM 失败'), { code: 'llm_test_failed', status: 502 }));
  assert.equal(r1._status, 502);
  assert.deepEqual(r1._body, { error: 'llm_test_failed', message: 'LLM 失败' });

  const r2 = run(Object.assign(new Error('internal_x'), { statusCode: 422, publicMessage: '参数不合法' }));
  assert.equal(r2._status, 422);
  assert.deepEqual(r2._body, { error: 'internal_x', message: '参数不合法' });

  const r3 = run(new Error('something_unmapped'));
  assert.equal(r3._status, 500);
  assert.deepEqual(r3._body, { error: 'something_unmapped' });
});
