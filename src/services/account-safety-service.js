'use strict';

const SENSITIVE_KEY_RE = /(candidate|geek|phone|mobile|tel|wechat|wx|message|content|text|resume|attachment|profile|payload|raw|name|file|path)/i;
const PHONE_RE = /(?:\+?86[-\s]?)?1[3-9]\d{9}/g;
const WECHAT_RE = /(微信(?:号|ID)?[：:\s]*)[A-Za-z][A-Za-z0-9_-]{4,63}/gi;

function safeJson(value, fallback = {}) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function normalizeBossAccountId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

function normalizeSignalClass(value) {
  const signal = String(value || '').trim().toLowerCase();
  if (signal === 'boss_login_required' || signal === 'login_required' || signal === 'boss_api_auth_expired') {
    return 'auth_required';
  }
  if (signal === 'boss_risk_verify_blocked' || signal === 'verifying' || signal === 'detected_safety_verify') {
    return 'verification_required';
  }
  if (signal === 'automation_uncertain' || signal === 'source_automation_uncertain') {
    return 'automation_uncertain';
  }
  if (signal === 'boss_third_party_tool_warning' || signal === 'third_party_tool_warning') {
    return 'third_party_tool_warning';
  }
  return signal || 'manual_hard_gate';
}

function sanitizeDiagnosticValue(value, depth = 0) {
  if (value == null) return value;
  if (depth > 4) return '[redacted-depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeDiagnosticValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[redacted]';
      } else {
        out[key] = sanitizeDiagnosticValue(item, depth + 1);
      }
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(PHONE_RE, '[redacted-phone]')
      .replace(WECHAT_RE, '$1[redacted-wechat]')
      .slice(0, 1000);
  }
  return value;
}

function createIneligibleError(status) {
  const error = new Error('account_automation_ineligible');
  error.code = 'account_automation_ineligible';
  error.reason = status?.status || 'account_automation_ineligible';
  error.bossAccountId = status?.bossAccountId || null;
  error.accountSafety = status || null;
  return error;
}

function isPauseOnlyBlock(status) {
  return status?.pauseState !== 'running'
    && status?.authState === 'active'
    && status?.riskLevel === 'normal'
    && status?.viewMode !== 'read_only'
    && status?.identityBindingMissing !== true
    && !status?.legacyAuthBlock;
}

function statusCopy(status, evidence = null) {
  switch (status) {
    case 'paused':
      return { message: '账号已暂停自动化。', nextAction: 'resume_account' };
    case 'login_required':
      return { message: 'BOSS 账号需要重新登录。', nextAction: 'login_boss' };
    case 'verification_required':
      return { message: 'BOSS 账号需要完成安全验证。', nextAction: 'complete_verification' };
    case 'identity_unbound':
      return { message: '请先确认并绑定当前 BOSS 身份，避免不同招聘号串用。', nextAction: 'confirm_identity' };
    case 'hard_risk_gate':
      return {
        message: evidence?.hrMessage || '账号处于 Hard Risk Gate，需人工确认后恢复。',
        nextAction: 'recover_hard_gate'
      };
    case 'read_only':
      return { message: '账号处于只读查看模式。', nextAction: 'normal' };
    default:
      return { message: '账号可自动化。', nextAction: 'none' };
  }
}

class AccountSafetyService {
  constructor({ pool, nowProvider = () => new Date() } = {}) {
    this.pool = pool;
    this.nowProvider = nowProvider;
  }

  async openHardGate({
    bossAccountId = 1,
    signalClass = 'manual_hard_gate',
    severity = 'hard',
    source = 'manual',
    occurredAt = null,
    hrMessage = null,
    recoveryHint = null,
    runId = null,
    jobId = null,
    command = null,
    diagnostics = null
  } = {}) {
    const accountId = normalizeBossAccountId(bossAccountId);
    const normalizedSignal = normalizeSignalClass(signalClass);
    const at = occurredAt || this.nowProvider().toISOString();
    const safeDiagnostics = sanitizeDiagnosticValue(diagnostics || {});
    const message = hrMessage || defaultHrMessage(normalizedSignal);
    const hint = recoveryHint || defaultRecoveryHint(normalizedSignal);

    const latest = await this.#latestEvidence(accountId);
    if (latest?.signalClass === normalizedSignal && latest.severity !== 'info') {
      await this.#markAccountHardGate(accountId, normalizedSignal);
      return latest;
    }

    const inserted = await this.pool.query(
      `insert into account_risk_evidence (
         boss_account_id, signal_class, severity, source, occurred_at,
         hr_message, recovery_hint, run_id, job_id, command, diagnostics
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning *`,
      [accountId, normalizedSignal, severity || 'hard', source || 'manual', at, message, hint, runId, jobId, command, safeDiagnostics]
    );

    await this.#markAccountHardGate(accountId, normalizedSignal);

    return this.#formatEvidence(inserted.rows[0]);
  }

  async recoverHardGate({ bossAccountId = 1, source = 'manual_recovery', diagnostics = null } = {}) {
    const accountId = normalizeBossAccountId(bossAccountId);
    const at = this.nowProvider().toISOString();
    await this.pool.query(
      `insert into account_risk_evidence (
         boss_account_id, signal_class, severity, source, occurred_at,
         hr_message, recovery_hint, diagnostics
       ) values ($1, 'manual_recovery', 'info', $2, $3, $4, $5, $6)`,
      [accountId, source || 'manual_recovery', at, '已人工确认恢复账号自动化。', '恢复后不补跑错过的任务。', sanitizeDiagnosticValue(diagnostics || {})]
    );
    await this.pool.query(
      `update boss_accounts
          set risk_level = 'normal',
              updated_at = current_timestamp
        where id = $1`,
      [accountId]
    );
    return this.getStatus({ bossAccountId: accountId });
  }

  async getStatus({ bossAccountId = 1 } = {}) {
    const accountId = normalizeBossAccountId(bossAccountId);
    const accountResult = await this.pool.query('select * from boss_accounts where id = $1 limit 1', [accountId]);
    const account = accountResult.rows[0] || null;
    if (!account) {
      return {
        bossAccountId: accountId,
        status: 'missing',
        automationEligible: false,
        blocked: true,
        reason: 'boss_account_not_found',
        affectedScope: 'boss_account',
        nextAction: 'create_account',
        recentEvidence: null
      };
    }

    const recentEvidence = await this.#latestEvidence(accountId);
    const legacyAuthBlock = await this.#activeLegacyAuthBlock(accountId);
    const pauseState = account.pause_state || 'running';
    const authState = account.auth_state || 'unknown';
    const riskLevel = account.risk_level || 'normal';
    const hasBoundBossUserId = Boolean(String(account.bound_boss_user_id || '').trim());
    let identityBindingMissing = false;
    if (authState === 'active' && !hasBoundBossUserId) {
      const activeCount = await this.#activeAccountCount();
      // 单账号老库保持兼容;一旦存在多个招聘号,没有稳定 BOSS userId 的账号不能自动化,
      // 否则同一 Chrome profile 换登后无法判断是否串号。
      identityBindingMissing = activeCount > 1;
    }
    let status = 'normal';
    let reason = 'eligible';

    if (authState === 'login_required') {
      status = 'login_required';
      reason = account.auth_reason || 'boss_login_required';
    } else if (authState === 'verifying') {
      status = 'verification_required';
      reason = account.auth_reason || 'boss_risk_verify_blocked';
    } else if (authState !== 'active') {
      status = 'login_required';
      reason = account.auth_reason || 'boss_login_required';
    } else if (identityBindingMissing) {
      status = 'identity_unbound';
      reason = 'boss_identity_binding_required';
    } else if (pauseState !== 'running') {
      status = 'paused';
      reason = pauseState;
    } else if (riskLevel === 'hard_gate') {
      status = 'hard_risk_gate';
      reason = recentEvidence?.signalClass || 'hard_gate';
    } else if (legacyAuthBlock) {
      status = 'hard_risk_gate';
      reason = legacyAuthBlock.reason || 'boss_risk_verify_blocked';
    } else if (account.view_mode === 'read_only') {
      status = 'read_only';
      reason = 'read_only';
    }

    const automationEligible = pauseState === 'running'
      && authState === 'active'
      && riskLevel === 'normal'
      && !identityBindingMissing
      && !legacyAuthBlock;
    const copy = statusCopy(status, recentEvidence);
    return {
      bossAccountId: accountId,
      status,
      automationEligible,
      blocked: !automationEligible,
      reason,
      riskLevel,
      authState,
      pauseState,
      viewMode: account.view_mode || 'normal',
      identityBound: hasBoundBossUserId,
      identityBindingMissing,
      affectedScope: 'boss_account',
      message: copy.message,
      nextAction: copy.nextAction,
      recentEvidence,
      legacyAuthBlock: legacyAuthBlock || null
    };
  }

  async assertEligible({ bossAccountId = 1, allowPaused = false } = {}) {
    const status = await this.getStatus({ bossAccountId });
    if (status.automationEligible) return status;
    if (allowPaused && isPauseOnlyBlock(status)) {
      return { ...status, automationEligible: true, blocked: false, pauseBypassed: true };
    }
    throw createIneligibleError(status);
  }

  async #activeAccountCount() {
    try {
      const result = await this.pool.query("select count(*) as n from boss_accounts where status = 'active'");
      return Number(result.rows[0]?.n || 0);
    } catch (_) {
      return 1;
    }
  }

  async #markAccountHardGate(accountId, normalizedSignal) {
    const authPatch = normalizedSignal === 'auth_required'
      ? `, auth_state = 'login_required', auth_reason = 'account_safety_hard_gate'`
      : normalizedSignal === 'verification_required'
        ? `, auth_state = 'verifying', auth_reason = 'account_safety_hard_gate'`
        : '';
    await this.pool.query(
      `update boss_accounts
          set risk_level = 'hard_gate',
              updated_at = current_timestamp
              ${authPatch}
        where id = $1`,
      [accountId]
    );
  }

  async #latestEvidence(accountId) {
    const result = await this.pool.query(
      `select * from account_risk_evidence
        where boss_account_id = $1
        order by occurred_at desc, id desc
        limit 1`,
      [accountId]
    );
    return this.#formatEvidence(result.rows[0]);
  }

  async #activeLegacyAuthBlock(accountId) {
    const result = await this.pool.query(
      `select id, metadata
         from recruitment_plans
        where boss_account_id = $1
          and status != 'discarded'`,
      [accountId]
    );
    const nowMs = this.nowProvider().getTime();
    for (const row of result.rows || []) {
      const block = safeJson(row.metadata, {}).authBlock;
      const untilMs = block?.blockedUntil ? new Date(block.blockedUntil).getTime() : 0;
      if (block && Number.isFinite(untilMs) && untilMs > nowMs) {
        return { ...block, planId: Number(row.id) };
      }
    }
    return null;
  }

  #formatEvidence(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      bossAccountId: Number(row.boss_account_id),
      signalClass: row.signal_class,
      severity: row.severity,
      source: row.source,
      occurredAt: row.occurred_at,
      hrMessage: row.hr_message,
      recoveryHint: row.recovery_hint,
      runId: row.run_id == null ? null : Number(row.run_id),
      jobId: row.job_id == null ? null : Number(row.job_id),
      command: row.command || null,
      diagnostics: safeJson(row.diagnostics, {})
    };
  }
}

function defaultHrMessage(signalClass) {
  if (signalClass === 'auth_required') return 'BOSS 登录已失效，已停止该账号自动化。';
  if (signalClass === 'verification_required') return 'BOSS 出现安全验证，已停止该账号自动化。';
  if (signalClass === 'boss_api_auth_expired') return 'BOSS API 返回登录失效，已停止该账号自动化。';
  if (signalClass === 'automation_uncertain') return 'BOSS 页面控制结果不可判定，已停止该账号自动化。';
  if (signalClass === 'third_party_tool_warning') return 'BOSS 检测到第三方招聘辅助工具风险警告，已停止该账号自动化。';
  return '账号已进入 Hard Risk Gate，自动化已停止。';
}

function defaultRecoveryHint(signalClass) {
  if (signalClass === 'auth_required') return '请在 Chrome 中重新登录 BOSS 后，再人工恢复自动化。';
  if (signalClass === 'verification_required') return '请在 Chrome 中完成安全验证后，再人工恢复自动化。';
  if (signalClass === 'automation_uncertain') return '请检查 Chrome 中 BOSS 是否出现登录、安全验证或遮罩；确认正常后恢复自动化。';
  if (signalClass === 'third_party_tool_warning') return '请人工确认 BOSS 账号状态并评估合规风险后，再决定是否恢复自动化。';
  return '请人工确认账号状态正常后恢复自动化。';
}

module.exports = {
  AccountSafetyService,
  createIneligibleError,
  normalizeSignalClass,
  sanitizeDiagnosticValue
};
