-- PIP 三态：BOSS 账号的"非工作态"分成三个并列动作
-- 详见 PRD V3 §6.6.3。
--
-- 设计要点：
--   * 与既有 boss_account_auth_state（登录失效 / 风控）解耦：那张表是
--     "出错了"，本表是"HR 主动暂停 / 查看 / PIP 上下架"。
--   * pause_state 与 view_mode 是正交独立的两维：
--       - pause_state = 'running' | 'paused' | 'pip_upserting'
--       - view_mode   = 'normal'  | 'read_only'
--     HR 可以一边 read-only PIP 看着、一边系统继续跑（最常见的"查看"组合）；
--     也可以 paused + read_only 同时存在（HR 暂停后又点查看）。
--   * pause_started_at / pip_upserting_started_at：dashboard 跳过统计的
--     数据来源，本期只落地，dashboard banner 留作 P2。

create table if not exists boss_account_runtime_state (
  boss_account_id           bigint primary key references boss_accounts(id) on delete cascade,
  pause_state               text not null default 'running'
                              check (pause_state in ('running', 'paused', 'pip_upserting')),
  view_mode                 text not null default 'normal'
                              check (view_mode in ('normal', 'read_only')),
  pause_started_at          timestamptz,
  pause_reason              text,
  pip_upserting_started_at  timestamptz,
  updated_at                timestamptz not null default now()
);

comment on table boss_account_runtime_state is
  'HR 主动控制的运行态（PRD §6.6.3 PIP 三态）。pause_state 与 view_mode 正交。';
comment on column boss_account_runtime_state.pause_state is
  'running=系统在跑；paused=HR 暂停（释放浏览器）；pip_upserting=PIP 上下架（自动 Pause 的特例）';
comment on column boss_account_runtime_state.view_mode is
  'normal=可点击；read_only=HR 只读查看（live-view 拦截 click/type/key/scroll）';
