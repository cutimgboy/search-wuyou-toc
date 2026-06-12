const test = require('node:test');
const assert = require('node:assert/strict');

const { PortalIngestPushService } = require('../src/services/portal-ingest-push-service');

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
  return new PortalIngestPushService({
    enabled: true,
    apiBase: 'http://portal.example.com',
    authorization: 'portal-token-xyz',
    tenantCode: 'taiying_test',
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

test('isEnabled returns false when tenantCode missing', () => {
  const svc = baseService(makeMockFetch(), { tenantCode: '' });
  assert.equal(svc.isEnabled(), false);
});


test('placeholder default portal config stays disabled with a precise reason', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, {
    authorization: 'Bearer replace-with-portal-internal-service-token',
    tenantCode: 'replace-with-portal-tenant-code'
  });
  assert.equal(svc.isEnabled(), false);
  assert.equal(svc.getDisabledReason(), 'portal_ingest_push_authorization_missing');
  const result = await svc.pushGreetEvent({
    jobContext: { bossEncryptJobId: 'JD-1', bossLoginName: 'boss-hr' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.reason, 'portal_ingest_push_authorization_missing');
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushGreetEvent skips when service disabled', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { enabled: false });
  const result = await svc.pushGreetEvent({
    jobContext: { bossEncryptJobId: 'JD-1', bossLoginName: 'boss-hr' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushGreetEvent skips when sourcing context missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushGreetEvent({
    jobContext: {},
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushGreetEvent builds sourcing-events payload with greet_sent type', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushGreetEvent({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'BOSS-JOB-001',
      bossLoginName: 'boss-hr',
      hrAccountId: 12,
      hrAccountName: '重庆HR一组-王小红'
    },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    parsedCard: { city: '北京', education: '本科', experience: '5年', school: '清华大学' },
    decision: { action: 'greet', tier: 'A', reason: '经验匹配' },
    greetResult: { greeted: true, resultText: '已发送' },
    occurredAt: '2026-05-20T10:00:00Z'
  });

  assert.equal(result.ok, true);
  assert.equal(fetchImpl.calls.length, 1);

  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'http://portal.example.com/open/sourcing-events');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.headers['Authorization'], 'Bearer portal-token-xyz');

  const body = JSON.parse(call.options.body);
  assert.equal(body.tenant_code, 'taiying_test');
  assert.equal(body.platform, 'boss');
  assert.equal(body.external_account_login, 'boss-hr');
  assert.equal(body.external_position_code, 'BOSS-JOB-001');
  assert.equal(body.source_external_candidate_id, 'geek-1');
  assert.equal(body.event_type, 'greet_sent');
  assert.equal(body.event_time, '2026-05-20T10:00:00Z');
  assert.equal(body.candidate.name, '张三');
  assert.equal(body.candidate.phone, undefined);
  assert.equal(body.extra.scene, 'source_loop_greet_sent');
  assert.equal(body.extra.boss_login_name, 'boss-hr');
  assert.equal(body.extra.greet_result.greeted, true);
});

test('pushGreetEvent uses local BOSS display name when login name is unavailable', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushGreetEvent({
    jobContext: {
      jobKey: 'AI产品经理_af555029',
      jobName: 'AI产品经理',
      bossEncryptJobId: 'af555029ece0d3cc0nR93N64EVZU',
      bossDisplayName: '胡佩延'
    },
    bossEncryptGeekId: 'geek-local-1',
    candidateName: '王琪',
    greetResult: { greeted: true }
  });

  assert.equal(result.ok, true);
  const body = JSON.parse(fetchImpl.calls[0].options.body);
  assert.equal(body.external_account_login, '胡佩延');
  assert.equal(body.external_position_code, 'af555029ece0d3cc0nR93N64EVZU');
});

test('pushContactCollected skips when no phone/email/wechat present', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushContactCollected({
    jobContext: {
      bossEncryptJobId: 'JD-1',
      bossLoginName: 'boss-hr'
    },
    bossEncryptGeekId: 'geek-42',
    candidateName: '李四'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'empty_payload');
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushContactCollected skips when bossEncryptGeekId missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushContactCollected({
    jobContext: { bossEncryptJobId: 'JD-1', bossLoginName: 'boss-hr' },
    candidateName: '李四',
    phone: '13800138000'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('pushContactCollected builds sourcing-events payload with contact_collected type', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushContactCollected({
    jobContext: {
      jobKey: '健康顾问_BOSS001',
      jobName: '健康顾问',
      bossEncryptJobId: 'JD-001',
      bossLoginName: 'boss-hr',
      hrAccountId: 12
    },
    bossEncryptGeekId: 'geek-42',
    sourceChannelId: '546910300',
    candidateName: '李四',
    phone: '138 0013 8000',
    wechat: 'wx_li4',
    resumePanel: {
      city: '上海',
      degree: '本科',
      experience: '5年',
      school: '复旦大学'
    },
    attachment: { fileName: 'li4.pdf', fileType: 'application/pdf' },
    occurredAt: '2026-05-20T14:00:00Z'
  });

  assert.equal(result.ok, true);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'http://portal.example.com/open/sourcing-events');
  const body = JSON.parse(call.options.body);
  assert.equal(body.event_type, 'contact_collected');
  assert.equal(body.candidate.name, '李四');
  assert.equal(body.candidate.phone, '13800138000');
  assert.equal(body.candidate.wechat, 'wx_li4');
  assert.equal(body.candidate.city, '上海');
  assert.equal(body.candidate.education, '本科');
  assert.equal(body.source_external_candidate_id, 'geek-42');
  assert.equal(body.tenant_code, 'taiying_test');
  assert.equal(body.extra.source_channel_id, '546910300');
  assert.equal(body.extra.attachment.file_name, 'li4.pdf');
  assert.equal(
    body.request_id,
    'contact_collected:JD-001:geek-42:phone:13800138000'
  );
});

test('pushContactCollected uses email contactKey when phone absent', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushContactCollected({
    jobContext: { bossEncryptJobId: 'JD-002', bossLoginName: 'boss-hr' },
    bossEncryptGeekId: 'geek-77',
    candidateName: '王五',
    resumePanel: { email: 'wangwu@example.com' }
  });
  assert.equal(result.ok, true);
  const body = JSON.parse(fetchImpl.calls[0].options.body);
  assert.equal(body.candidate.email, 'wangwu@example.com');
  assert.match(body.request_id, /email:wangwu@example.com$/);
});

test('pushContactCollected keeps account name out of request_id and headers', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushContactCollected({
    jobContext: { bossEncryptJobId: 'JD-003', bossLoginName: '杜老师' },
    bossEncryptGeekId: 'geek-88',
    candidateName: '赵六',
    phone: '13800138001'
  });
  assert.equal(result.ok, true);

  const call = fetchImpl.calls[0];
  const body = JSON.parse(call.options.body);
  assert.equal(body.external_account_login, '杜老师');
  assert.equal(body.request_id, 'contact_collected:JD-003:geek-88:phone:13800138001');
  assert.equal(call.options.headers['X-Trace-Id'], undefined);
});

test('push reports non-ok when API returns business error code', async () => {
  const fetchImpl = makeMockFetch({ ok: true, status: 200, code: 'NOT_FOUND' });
  const svc = baseService(fetchImpl);
  const result = await svc.pushContactCollected({
    jobContext: { bossEncryptJobId: 'JD-1', bossLoginName: 'boss-hr' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NOT_FOUND');
});

test('authorization is not double-prefixed with Bearer', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { authorization: 'Bearer portal-token-xyz' });
  await svc.pushGreetEvent({
    jobContext: { bossEncryptJobId: 'JD-1', bossLoginName: 'boss-hr' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(fetchImpl.calls[0].options.headers['Authorization'], 'Bearer portal-token-xyz');
});
