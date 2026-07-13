'use strict';

// URL 兜底：DOM 检测可能漏掉时（标题/CSS 类名变更），URL 模式仍然能识别
// 已经被打回登录页 / 风控验证页的 BOSS。
const LOGIN_URL_RE = /\/web\/user\/?(\?|$)|ka=bticket|\/login(\?|$)/i;
const SAFE_URL_RE = /\/safe\/|\/verify(\/|\?)|\/captcha|\/risk|_security_check(?:=|%3D)/i;

// 把 filterDetails（来自 boss_chat_job_dropdown_not_found 的诊断 payload）
// 翻译成登录失效 / 风控验证状态。命中即返回 { state, reason }，否则返回 null，
// 调用方按原失败路径处理。
function classify({ filterDetails } = {}) {
  if (!filterDetails || typeof filterDetails !== 'object') return null;
  const href = String(filterDetails.href || '');

  if (filterDetails.onLogin === true || LOGIN_URL_RE.test(href)) {
    return { state: 'login_required', reason: 'detected_login_page' };
  }

  if (filterDetails.onThirdPartyToolWarning === true) {
    return { state: 'hard_risk_gate', reason: 'detected_third_party_tool_warning' };
  }

  if (
    filterDetails.onSafe === true
    || filterDetails.onSafeModal === true
    || SAFE_URL_RE.test(href)
  ) {
    return { state: 'verifying', reason: 'detected_safety_verify' };
  }

  return null;
}

// ToC 单租户：账号级自动化停摆由 plan.metadata.authBlock 承载（toc-automation 的
// setAuthBlock/getAuthBlock，tick 入口 gate 读取后跳过寻源）。本服务退化为纯分类器，
// 只在 source/followup 失败收口处识别登录失效 / 风控页，返回 decision 供贴
// paused_after_<state> 诊断标签。
//
// 移除原因（历史多租户残留，ToC 全死）：boss_account_auth_state 表、hr_accounts / departments
// 表、boss_accounts.hr_account_id 列在 ToC SQLite schema 均不存在；_resolveBossAccountId 因
// hrAccountId 恒为 null（agent._resolveHrAccountIdFromRun 单租户桩）从不命中 DB 写入；
// getStateByHr / listPaused / clearByBossAccount 零调用方；'paused'/'recovered' 事件零监听方。
class BossAuthStateService {
  // 失败收口处调用：命中登录失效 / 风控页返回 { state, reason }，否则 null。
  // 多余入参（hrAccountId / runId / screenshotPath）兼容既有调用点，单租户下不再用于 DB 写入。
  async markIfDetected({ filterDetails } = {}) {
    return classify({ filterDetails });
  }
}

module.exports = { BossAuthStateService, classify };
