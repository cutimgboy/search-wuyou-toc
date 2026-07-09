// 纯函数 / 常量 helper —— 从 boss-browser-commands.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。

const { evaluateJson } = require('./boss-commands-core');

const TOP_PAGE_AUTH_PROBE_SNIPPET = `(() => {
  try {
    const onLogin = !!document.querySelector('.sign-form, .btn-login, [data-ka*="login"], .login-page, #wrap-login, .login-wrap, .login-dialog');
    const path = (location.pathname || '') + ' ' + (document.title || '');
    const onSafe = /safe|verify|captcha|risk|滑块|验证/i.test(path);
    const bodySample = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
    const onSafeModal = !!document.querySelector('.dialog-wrap.safe, .safe-dialog, [class*="safe-verify"], [class*="captcha-modal"], .verify-mask')
      || /安全验证|完成验证|滑动验证|请完成以下验证/.test(bodySample);
    return {
      href: location.href,
      title: document.title,
      onLogin,
      onSafe,
      onSafeModal,
      readyState: document.readyState
    };
  } catch (_) {
    return null;
  }
})()`;

function normalizeAuthBlockedReason(value) {
  const reason = String(value || '').trim();
  if (reason === 'boss_login_required' || reason === 'boss_api_auth_expired') return 'boss_login_required';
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
  TOP_PAGE_AUTH_PROBE_SNIPPET,
  authBlockedReasonFromProbe,
  isAuthProbeBlocked,
  inspectTopPageAuthState
};
