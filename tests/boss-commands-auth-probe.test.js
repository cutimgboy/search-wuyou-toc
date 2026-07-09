'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  authBlockedReasonFromProbe,
  isAuthProbeBlocked
} = require('../src/services/boss-commands-auth-probe');

const SECURITY_CHECK_CHAT_URL = 'https://www.zhipin.com/web/chat/index?_security_check=1_1783306154335';

test('authBlockedReasonFromProbe maps auth-state wrapper to risk verification block', () => {
  const probe = {
    ok: true,
    blocked: true,
    reason: 'boss_risk_verify_blocked',
    diagnostic: {
      href: 'https://www.zhipin.com/web/passport/zp/verify.html?code=36',
      title: '安全验证 - BOSS直聘',
      onSafe: true,
      onSafeModal: true
    }
  };

  assert.equal(authBlockedReasonFromProbe(probe), 'boss_risk_verify_blocked');
  assert.equal(isAuthProbeBlocked(probe), true);
});

test('authBlockedReasonFromProbe maps _security_check on chat page to risk verification block', () => {
  const probe = {
    href: SECURITY_CHECK_CHAT_URL,
    title: 'BOSS直聘 - 沟通',
    onLogin: false,
    onSafe: false,
    onSafeModal: false,
    readyState: 'complete'
  };

  assert.equal(authBlockedReasonFromProbe(probe), 'boss_risk_verify_blocked');
  assert.equal(isAuthProbeBlocked(probe), true);
});
