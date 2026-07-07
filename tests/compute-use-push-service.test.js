const test = require('node:test');
const assert = require('node:assert/strict');

const { ComputeUsePushService } = require('../src/services/compute-use-push-service');

function makeMockFetch(response = { ok: true, status: 200, code: '0' }) {
  const calls = [];
  const fn = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: response.ok !== false,
      status: response.status || 200,
      json: async () => ({ code: response.code || '0', message: 'ok', data: null }),
      text: async () => response.text || ''
    };
  };
  fn.calls = calls;
  return fn;
}

function baseService(fetchImpl, overrides = {}) {
  return new ComputeUsePushService({
    enabled: true,
    apiBase: 'http://example.com',
    authorization: 'token-xyz',
    tenantUid: 'tenant_001',
    memberUid: 'mem_001',
    userUid: 'user_001',
    memberDataScope: 'all',
    requestImpl: fetchImpl,
    logger: { warn: () => {} },
    ...overrides
  });
}

test('isEnabled returns false when disabled', () => {
  const svc = baseService(makeMockFetch(), { enabled: false });
  assert.equal(svc.isEnabled(), false);
});

test('isEnabled returns false when apiBase missing', () => {
  const svc = baseService(makeMockFetch(), { apiBase: '' });
  assert.equal(svc.isEnabled(), false);
});


test('placeholder default identity keeps compute push disabled with a precise reason', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { tenantUid: 'replace-me', memberUid: 'replace-me' });
  assert.equal(svc.isEnabled(), false);
  assert.equal(svc.getDisabledReason(), 'compute_use_push_identity_missing');
  const result = await svc.pushSourceResume({
    jobContext: { bossEncryptJobId: 'JD-1', userEmail: 'hr@example.com' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.reason, 'compute_use_push_identity_missing');
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushSourceResume skips when service disabled', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { enabled: false });
  const result = await svc.pushSourceResume({
    jobContext: { bossEncryptJobId: 'JD-1' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushSourceResume skips when sourcing context missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushSourceResume({
    jobContext: {},
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /empty_payload|sourcing_context_missing/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushSourceResume builds zhiliao sourcing candidate payload and calls API', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { path: '/api/open/sourcing/candidates' });
  const result = await svc.pushSourceResume({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'BOSS-JOB-001',
      hrAccountId: 12,
      hrAccountName: '重庆HR一组-王小红',
      userEmail: 'wangxiaohong@example.com'
    },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    parsedCard: {
      name: '张三',
      phone: '138 0013 8000',
      gender: '男',
      age: '28岁',
      city: '北京',
      education: '本科',
      experience: '5年',
      expectedPosition: '健康顾问',
      salary: '10-15K',
      school: '清华大学',
      activeText: '刚刚活跃',
      tags: ['同事聊过']
    },
    fullResumeText: '工作经历...',
    decision: { action: 'greet', tier: 'A', reason: '经验匹配' },
    candidateSourceType: 'search'
  });

  assert.equal(result.ok, true);
  assert.equal(fetchImpl.calls.length, 1);

  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'http://example.com/api/open/sourcing/candidates');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.headers['Authorization'], 'Bearer token-xyz');
  assert.equal(call.options.headers['X-Trace-Id'], 'source_loop_no_source:wangxiaohong@example.com:BOSS-JOB-001:geek-1:13800138000');
  assert.equal(call.options.headers['X-Tenant-Uid'], undefined);
  assert.equal(call.options.headers['X-Member-Uid'], undefined);

  const body = JSON.parse(call.options.body);
  assert.equal(body.phone, '13800138000');
  assert.equal(body.name, '张三');
  assert.equal(body.gender, '男');
  assert.equal(body.age, '28岁');
  assert.equal(body.expected_position, '健康顾问');
  assert.equal(body.salary, '10-15K');
  assert.equal(body.school, '清华大学');
  assert.equal(body.activity, '刚刚活跃');
  assert.deepEqual(body.tags, ['同事聊过']);
  assert.equal(body.sourcing_account, 'wangxiaohong@example.com');
  assert.equal(body.sourcing_job_code, 'BOSS-JOB-001');
  assert.equal(body.candidate_source_type, 'search');
  assert.equal(body.request_id, 'source_loop_no_source:wangxiaohong@example.com:BOSS-JOB-001:geek-1:13800138000');
  assert.equal(body.source_candidate_id, 'geek-1');
  assert.equal(body.extra.source, 'Boss直聘');
  assert.equal(body.extra.job_key, '健康顾问_BOSS001');
  assert.equal(body.extra.boss_job_id, 'BOSS-JOB-001');
  assert.equal(body.extra.hr_account_id, 12);
  assert.equal(body.extra.education, '本科');
  assert.equal(body.extra.school, '清华大学');
});

test('pushSourceResume uses local BOSS display name when TOC has no user email', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { path: '/api/open/sourcing/candidates' });
  const result = await svc.pushSourceResume({
    jobContext: {
      jobKey: 'AI产品经理_af555029',
      jobName: 'AI产品经理',
      bossEncryptJobId: 'af555029ece0d3cc0nR93N64EVZU',
      bossDisplayName: '胡佩延'
    },
    bossEncryptGeekId: 'geek-local-1',
    candidateName: '王琪',
    parsedCard: { name: '王琪', phone: '13800138000' }
  });

  assert.equal(result.ok, true);
  const body = JSON.parse(fetchImpl.calls[0].options.body);
  assert.equal(body.sourcing_account, '胡佩延');
  assert.equal(
    body.request_id,
    'source_loop_no_source:胡佩延:af555029ece0d3cc0nR93N64EVZU:geek-local-1:13800138000'
  );
  // request_id 含中文,塞进 X-Trace-Id header 时必须编码成纯 ASCII,否则真实 fetch 会抛
  // "Cannot convert argument to a ByteString"。编码须无损(可 decode 回原 request_id)。
  const traceId = fetchImpl.calls[0].options.headers['X-Trace-Id'];
  assert.doesNotThrow(() => new Headers({ 'X-Trace-Id': traceId }));
  assert.equal(decodeURIComponent(traceId), body.request_id);
});

test('pushFollowupUpdate builds zhiliao sourcing candidate payload with channel id', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { path: '/api/open/sourcing/candidates' });
  const result = await svc.pushFollowupUpdate({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'JD-001',
      hrAccountId: 12,
      hrAccountName: '重庆HR一组-王小红',
      userEmail: 'wangxiaohong@example.com'
    },
    bossEncryptGeekId: 'geek-42',
    sourceChannelId: '546910300',
    bossConversationId: '546910300',
    candidateName: '李四',
    phone: '13800138000',
    wechat: 'wx_li4',
    resumePanel: {
      gender: '女',
      age: '27岁',
      city: '上海',
      expectedCity: '杭州',
      expectedPosition: '健康顾问',
      expectedSalary: '10-15K',
      degree: '本科',
      experience: '5年',
      activeTime: '今日活跃',
      school: '复旦大学'
    },
    attachment: { fileName: 'li4.pdf', fileType: 'application/pdf' },
    occurredAt: '2026-04-20T10:00:00Z',
    candidateSourceType: 'both'
  });

  assert.equal(result.ok, true);
  const call = fetchImpl.calls[0];
  const body = JSON.parse(call.options.body);
  assert.equal(body.name, '李四');
  assert.equal(body.phone, '13800138000');
  assert.equal(body.wechat, 'wx_li4');
  assert.equal(body.gender, '女');
  assert.equal(body.age, '27岁');
  assert.equal(body.city, '杭州');
  assert.equal(body.expected_city, '杭州');
  assert.equal(body.expected_position, '健康顾问');
  assert.equal(body.salary, '10-15K');
  assert.equal(body.expected_salary, '10-15K');
  assert.equal(body.education, '本科');
  assert.equal(body.experience, '5年');
  assert.equal(body.activity, '今日活跃');
  assert.equal(body.sourcing_account, 'wangxiaohong@example.com');
  assert.equal(body.sourcing_job_code, 'JD-001');
  assert.equal(body.candidate_source_type, 'both');
  assert.equal(body.request_id, 'followup_loop_update:wangxiaohong@example.com:JD-001:geek-42:13800138000');
  assert.equal(body.source_candidate_id, 'geek-42');
  assert.equal(body.source_channel_id, '546910300');
  assert.equal(body.boss_conversation_id, '546910300');
  assert.equal(body.extra.source, 'Boss直聘');
  assert.equal(body.extra.scene, 'followup_loop_update');
  assert.equal(body.extra.job_key, '健康顾问_BOSS001');
  assert.equal(body.extra.boss_job_id, 'JD-001');
  assert.equal(body.extra.hr_account_id, 12);
  assert.equal(body.extra.school, '复旦大学');
  assert.equal(body.extra.attachment.file_name, 'li4.pdf');
  assert.equal(body.displayId, undefined);
  assert.equal(body.tenantId, undefined);
  assert.equal(body.resumeData, undefined);
});

test('pushSourceResume requires user email and BOSS job id', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);

  const result = await svc.pushSourceResume({
    jobContext: { jobName: '健康顾问', bossEncryptJobId: 'JD-001' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });

  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /sourcing_context_missing/);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushFollowupUpdate skips when bossEncryptGeekId missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001', userEmail: 'wangxiaohong@example.com' },
    candidateName: '李四',
    phone: '13800138000'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushSourceResume skips when phone missing (zhiliao schema requires phone)', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushSourceResume({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'BOSS-JOB-001',
      hrAccountId: 12,
      hrAccountName: '重庆HR一组-王小红',
      userEmail: 'wangxiaohong@example.com'
    },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    parsedCard: { name: '张三', city: '北京', education: '本科' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'empty_payload');
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushFollowupUpdate skips when both phone and wechat missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'JD-001',
      hrAccountId: 12,
      userEmail: 'wangxiaohong@example.com'
    },
    bossEncryptGeekId: 'geek-42',
    candidateName: '李四'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'empty_payload');
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushFollowupUpdate pushes wechat-only contact with wechat as request_id tail', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { path: '/api/open/sourcing/candidates' });
  const result = await svc.pushFollowupUpdate({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'JD-001',
      hrAccountId: 12,
      userEmail: 'wangxiaohong@example.com'
    },
    bossEncryptGeekId: 'geek-42',
    candidateName: '李四',
    wechat: 'wx_li4'
  });

  assert.equal(result.ok, true);
  assert.equal(fetchImpl.calls.length, 1);
  const body = JSON.parse(fetchImpl.calls[0].options.body);
  assert.equal(body.phone, undefined);
  assert.equal(body.wechat, 'wx_li4');
  assert.equal(body.request_id, 'followup_loop_update:wangxiaohong@example.com:JD-001:geek-42:wx_li4');
});

test('push reports non-ok when API returns business error code', async () => {
  const fetchImpl = makeMockFetch({ ok: true, status: 200, code: '120005' });
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001', userEmail: 'wangxiaohong@example.com' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, '120005');
});

test('push includes non-ok response body for external rejection diagnostics', async () => {
  const fetchImpl = makeMockFetch({
    ok: false,
    status: 403,
    text: '{"code":"FORBIDDEN","message":"tenant member forbidden"}'
  });
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001', userEmail: 'wangxiaohong@example.com' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.reason, 'non_ok_response');
  assert.equal(result.responseBody, '{"code":"FORBIDDEN","message":"tenant member forbidden"}');
});

test('push treats OK business code as success', async () => {
  const fetchImpl = makeMockFetch({ ok: true, status: 200, code: 'OK' });
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001', userEmail: 'wangxiaohong@example.com' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
});

test('authorization is not double-prefixed with Bearer', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { authorization: 'Bearer token-xyz' });
  await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001', userEmail: 'wangxiaohong@example.com' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });
  assert.equal(fetchImpl.calls[0].options.headers['Authorization'], 'Bearer token-xyz');
});
