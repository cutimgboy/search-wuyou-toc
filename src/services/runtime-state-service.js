'use strict';


// RuntimeStateService — PIP 三态 / read-only 查看 的运行态读写
//
// 设计意图（PRD V3 §6.6.3）：
//  - HR 把"非工作态"分成 3 个并列动作：查看（read-only PIP）/ 暂停 / PIP 上下架。
//  - pause_state 与 view_mode 正交：HR 完全可以"系统继续跑 + 自己 read-only 看着"。
//  - 与既有 boss_account_auth_state 不要混（那张表是"登录失效 / 风控"的被动态）。
//
// 主要 API：
//   getState({ bossAccountId })            → 当前状态（无行时返回默认）
//   pause({ bossAccountId, reason })       → 进入 paused，记 pause_started_at
//   resume({ bossAccountId })              → 回到 running，返回 paused_duration_ms
//   setViewMode({ bossAccountId, mode })   → 'normal' | 'read_only'
//   startPipUpserting({ bossAccountId })   → 自动 Pause 进 pip_upserting，记 started_at
//   finishPipUpserting({ bossAccountId })  → 回到 running，返回 pip_upserting_duration_ms
//
// 幂等性：
//   - 已经 paused 时再次 pause：reason 可改，pause_started_at 不变（避免被同一次 Pause
//     的多个 click 抹平时长统计）。
//   - 已经 pip_upserting 时再次 startPipUpserting：started_at 不变，同上。

const DEFAULT_STATE = Object.freeze({
  pause_state: 'running',
  view_mode: 'normal',
  pause_started_at: null,
  pause_reason: null,
  pip_upserting_started_at: null,
  updated_at: null
});

function normalizeBossAccountId(id) {
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) {
    const err = new Error('boss_account_id_required');
    err.code = 'boss_account_id_required';
    throw err;
  }
  return n;
}

class RuntimeStateService {
  constructor({ pool } = {}) {
    if (!pool) {
      throw new Error('RuntimeStateService requires a pool');
    }
    this.pool = pool;
  }

  // 读：无行返回默认 running/normal。不主动写入空行，避免读放大。
  async getState({ bossAccountId }) {
    const id = normalizeBossAccountId(bossAccountId);
    return this.#getStateSqlite(id);
  }

  // 进入 paused。已经 paused 时只更新 reason，不改 pause_started_at（幂等）。
  async pause({ bossAccountId, reason = null } = {}) {
    const id = normalizeBossAccountId(bossAccountId);
    const now = new Date().toISOString();
    const result = await this.pool.query(
      `
        update boss_accounts
        set pause_state = 'paused',
            pause_reason = $2,
            pause_started_at = case
              when pause_state = 'paused' then pause_started_at
              else $3
            end,
            updated_at = current_timestamp
        where id = $1
        returning
          id as boss_account_id,
          pause_state,
          view_mode,
          pause_started_at,
          pause_reason,
          pip_upserting_started_at,
          updated_at
      `,
      [id, reason, now]
    );
    return result.rows[0] || { ...DEFAULT_STATE, boss_account_id: id };
  }

  // 回到 running，返回本次暂停时长（ms）+ 起点时间，便于审计 / dashboard。
  async resume({ bossAccountId } = {}) {
    const id = normalizeBossAccountId(bossAccountId);
    const before = await this.getState({ bossAccountId: id });
    const startedAt = before.pause_started_at;
    const result = await this.pool.query(
      `
        update boss_accounts
        set pause_state = 'running',
            pause_started_at = null,
            pause_reason = null,
            updated_at = current_timestamp
        where id = $1
        returning
          id as boss_account_id,
          pause_state,
          view_mode,
          pause_started_at,
          pause_reason,
          pip_upserting_started_at,
          updated_at
      `,
      [id]
    );
    const pausedDurationMs = startedAt ? Math.max(0, Date.now() - new Date(startedAt).getTime()) : 0;
    return {
      state: result.rows[0] || { ...DEFAULT_STATE, boss_account_id: id },
      paused_duration_ms: pausedDurationMs,
      paused_started_at: startedAt,
      pending_inbox_hint: before.pause_state === 'paused'
    };
  }

  async setViewMode({ bossAccountId, mode } = {}) {
    const id = normalizeBossAccountId(bossAccountId);
    if (mode !== 'normal' && mode !== 'read_only') {
      const err = new Error('invalid_view_mode');
      err.code = 'invalid_view_mode';
      throw err;
    }
    const result = await this.pool.query(
      `
        update boss_accounts
        set view_mode = $2,
            updated_at = current_timestamp
        where id = $1
        returning
          id as boss_account_id,
          pause_state,
          view_mode,
          pause_started_at,
          pause_reason,
          pip_upserting_started_at,
          updated_at
      `,
      [id, mode]
    );
    return result.rows[0] || { ...DEFAULT_STATE, boss_account_id: id, view_mode: mode };
  }

  // PIP 上下架 = 暂停的特例：自动 Pause + 记 pip_upserting_started_at。
  // 与 pause() 区分：dashboard 后续可以分别统计"主动暂停"vs"PIP 上下架占用"。
  async startPipUpserting({ bossAccountId } = {}) {
    const id = normalizeBossAccountId(bossAccountId);
    const now = new Date().toISOString();
    const result = await this.pool.query(
      `
        update boss_accounts
        set pause_state = 'pip_upserting',
            pause_reason = 'pip_upsert',
            pip_upserting_started_at = case
              when pause_state = 'pip_upserting' then pip_upserting_started_at
              else $2
            end,
            updated_at = current_timestamp
        where id = $1
        returning
          id as boss_account_id,
          pause_state,
          view_mode,
          pause_started_at,
          pause_reason,
          pip_upserting_started_at,
          updated_at
      `,
      [id, now]
    );
    return result.rows[0] || { ...DEFAULT_STATE, boss_account_id: id };
  }

  async finishPipUpserting({ bossAccountId } = {}) {
    const id = normalizeBossAccountId(bossAccountId);
    const before = await this.getState({ bossAccountId: id });
    const startedAt = before.pip_upserting_started_at;
    const result = await this.pool.query(
      `
        update boss_accounts
        set pause_state = 'running',
            pip_upserting_started_at = null,
            pause_reason = null,
            updated_at = current_timestamp
        where id = $1
        returning
          id as boss_account_id,
          pause_state,
          view_mode,
          pause_started_at,
          pause_reason,
          pip_upserting_started_at,
          updated_at
      `,
      [id]
    );
    const durationMs = startedAt ? Math.max(0, Date.now() - new Date(startedAt).getTime()) : 0;
    return {
      state: result.rows[0] || { ...DEFAULT_STATE, boss_account_id: id },
      pip_upserting_duration_ms: durationMs,
      pip_upserting_started_at: startedAt
    };
  }

  async #getStateSqlite(id) {
    const result = await this.pool.query(
      `
        select
          id as boss_account_id,
          pause_state,
          view_mode,
          pause_started_at,
          pause_reason,
          pip_upserting_started_at,
          updated_at
        from boss_accounts
        where id = $1
        limit 1
      `,
      [id]
    );
    if (!result.rows[0]) {
      return { ...DEFAULT_STATE, boss_account_id: id };
    }
    return result.rows[0];
  }
}

module.exports = {
  RuntimeStateService,
  DEFAULT_STATE
};
