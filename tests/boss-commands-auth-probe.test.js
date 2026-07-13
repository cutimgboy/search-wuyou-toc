'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const {
  TOP_PAGE_AUTH_PROBE_SNIPPET,
  authBlockedReasonFromProbe,
  hasThirdPartyToolRiskWarning,
  isAuthProbeBlocked
} = require('../src/services/boss-commands-auth-probe');
const { buildSelectChatJobFilterExpression } = require('../src/services/boss-commands-chat');

const SECURITY_CHECK_CHAT_URL = 'https://www.zhipin.com/web/chat/index?_security_check=1_1783306154335';
const THIRD_PARTY_TOOL_WARNING = `
  风险提示
  为打造健康安全的招聘环境，根据《BOSS直聘用户协议》《BOSS直聘招聘行为管理规范》等平台相关规则的约定，
  任何用户不得使用任何第三方插件、外挂、软件等招聘辅助工具，一经发现，账号将会被封禁。
  我知道了
`;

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

test('hasThirdPartyToolRiskWarning recognizes BOSS third-party recruitment tool ban warning', () => {
  assert.equal(hasThirdPartyToolRiskWarning(THIRD_PARTY_TOOL_WARNING), true);
  assert.equal(hasThirdPartyToolRiskWarning('安全验证，请完成滑动验证'), false);
  assert.equal(hasThirdPartyToolRiskWarning('风险提示：请勿向第三方泄露验证码'), false);
});

test('top-page and chat-filter browser probes expose third-party tool warning from a visible dialog', async () => {
  const dialog = {
    innerText: THIRD_PARTY_TOOL_WARNING,
    getBoundingClientRect() { return { width: 600, height: 320 }; }
  };
  const document = {
    title: '有新消息啦！',
    visibilityState: 'visible',
    readyState: 'complete',
    body: { innerText: `候选人会话列表 ${THIRD_PARTY_TOOL_WARNING}` },
    querySelector() { return null; },
    querySelectorAll() { return [dialog]; }
  };
  const location = {
    href: 'https://www.zhipin.com/web/chat/index',
    pathname: '/web/chat/index'
  };
  const getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });

  const topPageDiagnostic = vm.runInNewContext(TOP_PAGE_AUTH_PROBE_SNIPPET, { document, location, getComputedStyle });
  const chatFilterResult = JSON.parse(await vm.runInNewContext(
    buildSelectChatJobFilterExpression({ jobName: '数据录入' }),
    { document, location, getComputedStyle }
  ));

  assert.equal(topPageDiagnostic.onThirdPartyToolWarning, true);
  assert.equal(topPageDiagnostic.onSafeModal, false);
  assert.equal(chatFilterResult.diagnostic.onThirdPartyToolWarning, true);
  assert.equal(chatFilterResult.diagnostic.onSafeModal, false);
});

test('top-page probe ignores warning text quoted in chat when no visible dialog exists', () => {
  const document = {
    title: '有新消息啦！',
    readyState: 'complete',
    body: { innerText: `候选人说：${THIRD_PARTY_TOOL_WARNING}` },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  const location = {
    href: 'https://www.zhipin.com/web/chat/index',
    pathname: '/web/chat/index'
  };

  const diagnostic = vm.runInNewContext(TOP_PAGE_AUTH_PROBE_SNIPPET, { document, location });

  assert.equal(diagnostic.onThirdPartyToolWarning, false);
  assert.equal(diagnostic.onSafeModal, false);
});

test('authBlockedReasonFromProbe maps third-party recruitment tool warning to risk block', () => {
  const probe = {
    href: 'https://www.zhipin.com/web/chat/index',
    title: '有新消息啦！',
    onLogin: false,
    onSafe: false,
    onSafeModal: false,
    onThirdPartyToolWarning: true,
    readyState: 'complete'
  };

  assert.equal(authBlockedReasonFromProbe(probe), 'boss_third_party_tool_warning');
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
