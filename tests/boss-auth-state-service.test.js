'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classify, BossAuthStateService } = require('../src/services/boss-auth-state-service');

test('classify returns null when no signal present', () => {
  assert.equal(classify({}), null);
  assert.equal(classify({ filterDetails: null }), null);
  assert.equal(classify({ filterDetails: { onLogin: false, onSafe: false, href: 'https://www.zhipin.com/web/chat/index' } }), null);
});

test('classify detects login_required from onLogin flag', () => {
  const r = classify({ filterDetails: { onLogin: true, href: 'https://www.zhipin.com/web/chat/index' } });
  assert.equal(r.state, 'login_required');
});

test('classify detects login_required from URL bticket pattern', () => {
  const r = classify({ filterDetails: { onLogin: false, href: 'https://www.zhipin.com/web/user/?ka=bticket' } });
  assert.equal(r.state, 'login_required');
});

test('classify detects verifying from onSafe flag', () => {
  const r = classify({ filterDetails: { onSafe: true, href: 'https://www.zhipin.com/web/chat/index' } });
  assert.equal(r.state, 'verifying');
});

test('classify detects verifying from URL safe path', () => {
  const r = classify({ filterDetails: { href: 'https://www.zhipin.com/safe/verify' } });
  assert.equal(r.state, 'verifying');
});

test('classify detects verifying from onSafeModal flag (URL stays on chat)', () => {
  const r = classify({ filterDetails: { onSafeModal: true, href: 'https://www.zhipin.com/web/chat/index' } });
  assert.equal(r.state, 'verifying');
});

test('classify keeps third-party tool warning distinct from safety verification', () => {
  const r = classify({
    filterDetails: {
      onThirdPartyToolWarning: true,
      onSafeModal: false,
      href: 'https://www.zhipin.com/web/chat/index'
    }
  });
  assert.deepEqual(r, { state: 'hard_risk_gate', reason: 'detected_third_party_tool_warning' });
});

test('classify detects verifying from _security_check query even when URL stays on chat page', () => {
  const r = classify({
    filterDetails: {
      onLogin: false,
      onSafe: false,
      onSafeModal: false,
      href: 'https://www.zhipin.com/web/chat/index?_security_check=1_1783306154335'
    }
  });
  assert.deepEqual(r, { state: 'verifying', reason: 'detected_safety_verify' });
});

test('classify prefers login_required over verifying when both signal types present', () => {
  // 登录页 + 风控页同时命中：登录恢复优先（因为没登录就谈不上验证）
  const r = classify({ filterDetails: { onLogin: true, onSafe: true, href: '' } });
  assert.equal(r.state, 'login_required');
});

test('markIfDetected 退化为纯分类器:命中登录失效/风控返回 decision(多余入参兼容旧调用点)', async () => {
  const service = new BossAuthStateService();
  assert.equal((await service.markIfDetected({ filterDetails: { onLogin: true, href: '' } })).state, 'login_required');
  assert.equal((await service.markIfDetected({ filterDetails: { onSafe: true, href: '' } })).state, 'verifying');
  // hrAccountId / runId / screenshotPath 兼容 source/followup 旧调用点,单租户下被忽略(不写 DB)
  const r = await service.markIfDetected({
    hrAccountId: 1,
    runId: 7,
    filterDetails: { onSafeModal: true, href: 'https://www.zhipin.com/web/chat/index' },
    screenshotPath: '/tmp/x.jpg'
  });
  assert.equal(r.state, 'verifying');
});

test('markIfDetected 无信号返回 null,且不构造时不需要 pool(ToC 停摆走 plan.metadata.authBlock)', async () => {
  const service = new BossAuthStateService();
  assert.equal(await service.markIfDetected({ hrAccountId: 1, runId: 1, filterDetails: {} }), null);
  assert.equal(await service.markIfDetected({ filterDetails: null }), null);
  assert.equal(await service.markIfDetected({}), null);
});
