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

test('pushSourceResume skips when displayId missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushSourceResume({
    jobContext: {},
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /empty_payload|display_id_missing/);
});

test('pushSourceResume builds no-source payload and calls API', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushSourceResume({
    jobContext: { jobName: '健康顾问', bossEncryptJobId: 'JD-001' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    parsedCard: { name: '张三', city: '北京', education: '本科', experience: '5年', school: '清华大学' },
    fullResumeText: '工作经历...',
    decision: { action: 'greet', tier: 'A', reason: '经验匹配' }
  });

  assert.equal(result.ok, true);
  assert.equal(fetchImpl.calls.length, 1);

  const call = fetchImpl.calls[0];
  assert.equal(call.url, 'http://example.com/api/v1/resume-process/compute-use-push');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.headers['Authorization'], 'Bearer token-xyz');
  assert.equal(call.options.headers['X-Tenant-Uid'], 'tenant_001');
  assert.equal(call.options.headers['X-Member-Uid'], 'mem_001');
  assert.equal(call.options.headers['X-User-Uid'], 'user_001');
  assert.equal(call.options.headers['X-Member-Data-Scope'], 'all');

  const body = JSON.parse(call.options.body);
  assert.equal(body.displayId, '健康顾问');
  assert.equal(body.tenantId, 'tenant_001');
  const resumeData = JSON.parse(body.resumeData);
  assert.equal(resumeData.personal_info.name, '张三');
  assert.equal(resumeData.source.resume_source_channel_id, undefined,
    '无源简历不应带 resume_source_channel_id');
  assert.equal(resumeData.source.resume_source, 'boss_zhipin');
  assert.equal(resumeData.education_background[0].school_name_org, '清华大学');
});

test('pushFollowupUpdate builds payload with channel id for upsert', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { jobName: '健康顾问', bossEncryptJobId: 'JD-001' },
    bossEncryptGeekId: 'geek-42',
    sourceChannelId: '546910300',
    candidateName: '李四',
    phone: '13800138000',
    wechat: 'wx_li4',
    resumePanel: {
      city: '上海',
      degree: '本科',
      experience: '5年',
      school: '复旦大学'
    },
    attachment: { fileName: 'li4.pdf', fileType: 'application/pdf' },
    occurredAt: '2026-04-20T10:00:00Z'
  });

  assert.equal(result.ok, true);
  const call = fetchImpl.calls[0];
  const body = JSON.parse(call.options.body);
  assert.equal(body.displayId, '健康顾问');
  assert.equal(body.tenantId, 'tenant_001');
  const resumeData = JSON.parse(body.resumeData);
  assert.equal(resumeData.personal_info.phone, '13800138000');
  assert.equal(resumeData.personal_info.wechat, 'wx_li4');
  assert.equal(resumeData.personal_info.current_city_org, '上海');
  assert.equal(resumeData.personal_info.education_org, '本科');
  assert.equal(resumeData.personal_info.work_experience_org, '5年');
  assert.equal(resumeData.source.resume_source_channel_id, '546910300');
  assert.equal(resumeData.source.resume_source_channel_encode_id, 'geek-42');
  assert.equal(resumeData.education_background[0].school_name_org, '复旦大学');
  assert.equal(resumeData.attachment[0].file_name, 'li4.pdf');
  assert.equal(resumeData.attachment[0].upload_time, '2026-04-20 10:00:00');
});

test('displayId falls back to bossEncryptJobId when jobName missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);

  const result = await svc.pushSourceResume({
    jobContext: { bossEncryptJobId: 'JD-001' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三'
  });

  assert.equal(result.ok, true);
  const body = JSON.parse(fetchImpl.calls[0].options.body);
  assert.equal(body.displayId, 'JD-001');
  assert.equal(body.tenantId, 'tenant_001');
});

test('pushFollowupUpdate skips when bossEncryptGeekId missing', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001' },
    candidateName: '李四',
    phone: '13800138000'
  });
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(fetchImpl.calls.length, 0);
});

test('push reports non-ok when API returns business error code', async () => {
  const fetchImpl = makeMockFetch({ ok: true, status: 200, code: '120005' });
  const svc = baseService(fetchImpl);
  const result = await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, '120005');
});

test('authorization is not double-prefixed with Bearer', async () => {
  const fetchImpl = makeMockFetch();
  const svc = baseService(fetchImpl, { authorization: 'Bearer token-xyz' });
  await svc.pushFollowupUpdate({
    jobContext: { bossEncryptJobId: 'JD-001' },
    bossEncryptGeekId: 'geek-1',
    candidateName: '张三',
    phone: '13800138000'
  });
  assert.equal(fetchImpl.calls[0].options.headers['Authorization'], 'Bearer token-xyz');
});
