// 纯函数 / 常量 helper —— 从 boss-browser-commands.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。

const { evaluateJson } = require('./boss-commands-core');
const { BOSS_THIRD_PARTY_TOOL_WARNING } = require('./source-loop-pure');

function hasThirdPartyToolRiskWarning(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return /风险(?:提示|警告)/.test(text)
    && /第三方插件|外挂|招聘辅助工具/.test(text)
    && /(?:账号|帐号).{0,20}(?:封禁|停用)|(?:封禁|停用).{0,20}(?:账号|帐号)/.test(text);
}

const THIRD_PARTY_TOOL_WARNING_PROBE_SNIPPET = `(() => {
  const hasWarning = ${hasThirdPartyToolRiskWarning.toString()};
  const visible = (element) => {
    if (!element || typeof element.getBoundingClientRect !== 'function') return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 4
      && rect.height > 4
      && style.display !== 'none'
      && style.visibility !== 'hidden'
      && Number(style.opacity || 1) > 0.05;
  };
  const selectors = [
    '.dialog-wrap',
    '[role="dialog"]',
    '[id^="boss-dynamic-dialog"]',
    '.boss-popup__wrapper.boss-dialog__wrapper',
    '.boss-layer__wrapper'
  ].join(',');
  return Array.from(document.querySelectorAll(selectors))
    .some((element) => visible(element) && hasWarning(element.innerText || element.textContent || ''));
})()`;

const TOP_PAGE_AUTH_PROBE_SNIPPET = `(() => {
  try {
    const onLogin = !!document.querySelector('.sign-form, .btn-login, [data-ka*="login"], .login-page, #wrap-login, .login-wrap, .login-dialog');
    const path = (location.pathname || '') + ' ' + (document.title || '');
    const onSafe = /safe|verify|captcha|risk|滑块|验证/i.test(path);
    const bodyText = document.body && document.body.innerText || '';
    const bodySample = bodyText.replace(/\\s+/g, ' ').trim().slice(0, 240);
    const onThirdPartyToolWarning = ${THIRD_PARTY_TOOL_WARNING_PROBE_SNIPPET};
    const onSafeModal = !!document.querySelector('.dialog-wrap.safe, .safe-dialog, [class*="safe-verify"], [class*="captcha-modal"], .verify-mask')
      || /安全验证|完成验证|滑动验证|请完成以下验证/.test(bodySample);
    return {
      href: location.href,
      title: document.title,
      onLogin,
      onSafe,
      onSafeModal,
      onThirdPartyToolWarning,
      readyState: document.readyState
    };
  } catch (_) {
    return null;
  }
})()`;

function normalizeAuthBlockedReason(value) {
  const reason = String(value || '').trim();
  if (reason === 'boss_login_required' || reason === 'boss_api_auth_expired') return 'boss_login_required';
  if (reason === BOSS_THIRD_PARTY_TOOL_WARNING) return BOSS_THIRD_PARTY_TOOL_WARNING;
  if (reason === 'boss_risk_verify_blocked' || reason === 'boss_auth_blocked') return 'boss_risk_verify_blocked';
  return null;
}

function authBlockedReasonFromProbe(probe) {
  if (!probe || typeof probe !== 'object') return null;
  const explicitReason = normalizeAuthBlockedReason(probe.reason);
  if (explicitReason) return explicitReason;
  const diagnostic = probe.diagnostic && typeof probe.diagnostic === 'object'
    ? probe.diagnostic
    : probe;
  const href = String(diagnostic.href || '');
  if (diagnostic.onLogin === true || /\/web\/user\/?(\?|$)|ka=bticket|\/login(\?|$)/i.test(href)) {
    return 'boss_login_required';
  }
  if (diagnostic.onThirdPartyToolWarning === true) {
    return BOSS_THIRD_PARTY_TOOL_WARNING;
  }
  if (
    diagnostic.onSafe === true
    || diagnostic.onSafeModal === true
    || /\/safe\/|\/verify(\/|\?)|\/captcha|\/risk|_security_check(?:=|%3D)/i.test(href)
  ) {
    return 'boss_risk_verify_blocked';
  }
  return null;
}

function isAuthProbeBlocked(probe) {
  return Boolean(authBlockedReasonFromProbe(probe));
}

async function inspectTopPageAuthState({ cdpClient, targetId, urlPrefix } = {}) {
  const diagnostic = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `JSON.stringify(${TOP_PAGE_AUTH_PROBE_SNIPPET})`
  });
  const reason = authBlockedReasonFromProbe(diagnostic);
  return {
    ok: true,
    blocked: Boolean(reason),
    reason,
    diagnostic
  };
}

module.exports = {
  THIRD_PARTY_TOOL_WARNING_PROBE_SNIPPET,
  TOP_PAGE_AUTH_PROBE_SNIPPET,
  authBlockedReasonFromProbe,
  hasThirdPartyToolRiskWarning,
  isAuthProbeBlocked,
  inspectTopPageAuthState
};
