-- BOSS 账号自动停摆状态：登录失效 / 触发风控验证时由失败收口处写入，
-- 调度器据此跳过派单，避免对同一 HR 反复派出注定失败的任务。
-- 恢复条件：管理员手动调用 clear 接口（默认路径，无自动 probe）。

create table if not exists boss_account_auth_state (
  boss_account_id bigint primary key references boss_accounts(id) on delete cascade,
  state           text   not null check (state in ('active','login_required','verifying','unknown')),
  reason          text,
  evidence        jsonb,
  failed_run_id   bigint references sourcing_runs(id) on delete set null,
  changed_at      timestamptz not null default now()
);

create index if not exists boss_account_auth_state_active_idx
  on boss_account_auth_state (state)
  where state <> 'active';
