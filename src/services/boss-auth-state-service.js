'use strict';

const EventEmitter = require('node:events');

// URL 兜底：DOM 检测可能漏掉时（标题/CSS 类名变更），URL 模式仍然能识别
// 已经被打回登录页 / 风控验证页的 BOSS。
const LOGIN_URL_RE = /\/web\/user\/?(\?|$)|ka=bticket|\/login(\?|$)/i;
const SAFE_URL_RE = /\/safe\/|\/verify(\/|\?)|\/captcha|\/risk/i;

// 把 filterDetails（来自 boss_chat_job_dropdown_not_found 的诊断 payload）
// 翻译成 boss_account_auth_state 上的状态。命中即返回 { state, reason }，
// 否则返回 null，调用方按原失败路径处理。
function classify({ filterDetails } = {}) {
  if (!filterDetails || typeof filterDetails !== 'object') return null;
  const href = String(filterDetails.href || '');

  if (filterDetails.onLogin === true || LOGIN_URL_RE.test(href)) {
    return { state: 'login_required', reason: 'detected_login_page' };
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

class BossAuthStateService extends EventEmitter {
  constructor({ pool }) {
    super();
    this.pool = pool;
  }

  // 按 hrAccountId 拿到当前活跃的 boss_account_id（一对多，取最新激活的那个）。
  async _resolveBossAccountId(hrAccountId) {
    if (!hrAccountId) return null;
    const r = await this.pool.query(
      `select id from boss_accounts
       where hr_account_id = $1 and status = 'active'
       order by id desc
       limit 1`,
      [hrAccountId]
    );
    return r.rows[0]?.id || null;
  }

  // 失败收口处调用：检测到登录失效 / 风控页则写入停摆状态，
  // 并返回分类结果（含 state / reason）供调用方在错误消息里贴标签。
  // 没有命中返回 null，调用方继续走原失败路径。
  async markIfDetected({ hrAccountId, runId, filterDetails, screenshotPath }) {
    const decision = classify({ filterDetails });
    if (!decision) return null;

    const bossAccountId = await this._resolveBossAccountId(hrAccountId);
    if (!bossAccountId) return decision;

    const evidence = {
      href: filterDetails?.href || null,
      title: filterDetails?.title || null,
      onLogin: !!filterDetails?.onLogin,
      onSafe: !!filterDetails?.onSafe,
      onSafeModal: !!filterDetails?.onSafeModal,
      screenshotPath: screenshotPath || null
    };

    await this.pool.query(
      `insert into boss_account_auth_state
         (boss_account_id, state, reason, evidence, failed_run_id, changed_at)
       values ($1, $2, $3, $4, $5, current_timestamp)
       on conflict (boss_account_id) do update
       set state = excluded.state,
           reason = excluded.reason,
           evidence = excluded.evidence,
           failed_run_id = excluded.failed_run_id,
           changed_at = current_timestamp`,
      [bossAccountId, decision.state, decision.reason, evidence, runId || null]
    );
    this.emit('paused', { hrAccountId, bossAccountId, state: decision.state, reason: decision.reason });
    return decision;
  }

  // 调度器闸门用：HR 是否有任一活跃 BOSS 账号处于停摆状态。
  async getStateByHr(hrAccountId) {
    if (!hrAccountId) return null;
    const r = await this.pool.query(
      `select s.state, s.reason, s.evidence, s.changed_at,
              s.boss_account_id, s.failed_run_id
       from boss_account_auth_state s
       join boss_accounts ba on ba.id = s.boss_account_id
       where ba.hr_account_id = $1 and s.state <> 'active'
       order by s.changed_at desc
       limit 1`,
      [hrAccountId]
    );
    return r.rows[0] || null;
  }

  // 管理员手动恢复：直接删除停摆记录，触发 'recovered'，
  // scheduler 会监听并发起 catch-up tick。
  async clearByBossAccount(bossAccountId) {
    if (!bossAccountId) return false;
    const r = await this.pool.query(
      `delete from boss_account_auth_state where boss_account_id = $1
       returning boss_account_id`,
      [bossAccountId]
    );
    if (!r.rows[0]) return false;
    const hr = await this.pool.query(
      'select hr_account_id from boss_accounts where id = $1',
      [bossAccountId]
    );
    const hrAccountId = hr.rows[0]?.hr_account_id || null;
    this.emit('recovered', { hrAccountId, bossAccountId });
    return true;
  }

  // 列出所有当前停摆账号，供管理页展示。
  async listPaused({ departmentId = null } = {}) {
    const params = [];
    let scope = '';
    if (departmentId) {
      params.push(Number(departmentId));
      scope = ` and ha.department_id = $${params.length}`;
    }
    const r = await this.pool.query(
      `select s.boss_account_id, s.state, s.reason, s.evidence, s.changed_at, s.failed_run_id,
              ba.hr_account_id, ba.boss_login_name, ba.display_name as boss_display_name,
              ha.name as hr_name, ha.department_id, d.name as department_name
       from boss_account_auth_state s
       join boss_accounts ba on ba.id = s.boss_account_id
       left join hr_accounts ha on ha.id = ba.hr_account_id
       left join departments d on d.id = ha.department_id
       where s.state <> 'active' ${scope}
       order by s.changed_at desc`,
      params
    );
    return r.rows;
  }
}

module.exports = { BossAuthStateService, classify };
