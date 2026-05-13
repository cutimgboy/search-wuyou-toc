-- 灵活化编排寻源 Agent 任务 V3：Recruitment Plan / Slot 模型
--
-- 设计要点（与 PRD V3 对齐）：
--   * Plan 以 boss_account_id 为编排单位，1:1（hr_account_id 冗余便于查询）
--   * Slot 列表 + applicable_days bitmask：每个 Slot 自带 Mon-Sun 子集
--   * Greeting Slot 通过 plan_slot_jobs.allocation 表达"打招呼数"
--   * Followup Slot 通过 plan_slot_jobs.position 表达"岗位顺序"，allocation 为 NULL
--   * 4 层筛选：A 复用现有 jobs.recommend_filters；B/C/D 新增 per-job JSONB
--   * 工作时间：保留旧 work_windows 字段做回落；新增 work_windows_by_dow
--     键为字符串 "0".."6"（0=周日，与 JS Date.getDay() 一致），值为
--     [{start, end}] 数组；为空数组表示该日不上班。
--
-- 与现有 scheduled_jobs 的关系：双轨共存。dispatcher 在该 hr_account 存在
-- 非空 Plan 时跳过旧 cron schedules（详见 scheduler-service 的 plan-priority gate）。

-- ── recruitment_plans：BOSS 账号级"活文档"，1 BOSS Account : 1 Plan ──
create table if not exists recruitment_plans (
  id              bigserial primary key,
  boss_account_id bigint not null references boss_accounts(id) on delete cascade,
  hr_account_id   bigint not null references hr_accounts(id) on delete cascade,
  status          text   not null default 'active'
                    check (status in ('active', 'paused', 'discarded')),
  pause_reason    text,
  pause_started_at timestamptz,
  metadata        jsonb  not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (boss_account_id)
);

create index if not exists recruitment_plans_hr_idx
  on recruitment_plans (hr_account_id);

-- ── plan_slots：时段条目 ──
-- applicable_days：长度 7 的 boolean[]，索引 0=周日 .. 6=周六（与 JS Date.getDay()
-- 对齐）。用 boolean[] 而非 bitmask 是为了便于 SQL 查询（unnest + index）。
-- start_minute / end_minute：当日分钟数 0..1439，避免 time 类型跨时区误差。
create table if not exists plan_slots (
  id              bigserial primary key,
  plan_id         bigint not null references recruitment_plans(id) on delete cascade,
  slot_type       text   not null check (slot_type in ('greeting', 'followup')),
  start_minute    integer not null check (start_minute >= 0 and start_minute < 1440),
  end_minute      integer not null check (end_minute   > 0 and end_minute   <= 1440),
  applicable_days boolean[] not null,
  display_order   integer not null default 0,
  metadata        jsonb  not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (end_minute > start_minute),
  check (array_length(applicable_days, 1) = 7)
);

create index if not exists plan_slots_plan_idx
  on plan_slots (plan_id);
create index if not exists plan_slots_plan_type_idx
  on plan_slots (plan_id, slot_type);

-- ── plan_slot_jobs：Slot 内的岗位列表 ──
-- Greeting Slot：allocation 为非负整数（>=1），position 为 UI 添加顺序的 tiebreak
-- Followup Slot：allocation 为 NULL，position 决定执行顺序
create table if not exists plan_slot_jobs (
  id          bigserial primary key,
  slot_id     bigint not null references plan_slots(id) on delete cascade,
  job_id      bigint not null references jobs(id) on delete cascade,
  allocation  integer,
  position    integer not null default 0,
  metadata    jsonb  not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (slot_id, job_id),
  check (allocation is null or allocation >= 0)
);

create index if not exists plan_slot_jobs_slot_idx
  on plan_slot_jobs (slot_id);
create index if not exists plan_slot_jobs_job_idx
  on plan_slot_jobs (job_id);

-- ── plan_slot_runs：每次时段进入时的快照锁定 + 执行记账 ──
-- 用于：
--   1. 快照锁定（避免 HR 中途编辑影响正在执行的 Slot）
--   2. 末段补打的"is_terminal"判定固化
--   3. dashboard / 排班列表 进度条数据来源
-- snapshot：序列化的 slot 配置（含 jobs + allocations + applicable_days）
create table if not exists plan_slot_runs (
  id            bigserial primary key,
  slot_id       bigint not null references plan_slots(id) on delete cascade,
  plan_id       bigint not null references recruitment_plans(id) on delete cascade,
  run_date      date not null,
  is_terminal   boolean not null default false,
  status        text not null default 'running'
                  check (status in ('running', 'completed', 'skipped', 'aborted')),
  snapshot      jsonb not null,
  greeted_count integer not null default 0,
  followed_count integer not null default 0,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists plan_slot_runs_date_idx
  on plan_slot_runs (run_date, plan_id);
create index if not exists plan_slot_runs_slot_idx
  on plan_slot_runs (slot_id);

-- ── sourcing_runs ↔ plan_slot_runs link（PRD §6.9）──
-- 每次 sourcing run 关联到产生它的 plan_slot_run，方便候选人列表直接展示
-- 「这条候选人来自哪个时段 / 哪天」。没有 Plan 调度的旧路径
-- （schedule-service 直发）保留 NULL。
alter table sourcing_runs
  add column if not exists plan_slot_run_id bigint
    references plan_slot_runs(id) on delete set null;

create index if not exists sourcing_runs_plan_slot_run_idx
  on sourcing_runs (plan_slot_run_id)
  where plan_slot_run_id is not null;

-- ── 工作时间扩展：per-(hr_account, day-of-week) ──
-- 旧字段 work_windows 保留作回落（兼容老客户）。新字段非空时优先。
-- 形态：{"0": [], "1": [{"start":"09:00","end":"21:00"}], ...}
-- 空数组 = 该日不上班。
alter table hr_account_work_config
  add column if not exists work_windows_by_dow jsonb;

-- ── 4 层筛选 per-job 配置 ──
-- A 层（已有）：jobs.recommend_filters（推送到 BOSS UI 的硬筛）
-- B 层（新）：tag_filters —— 推荐列表卡片标签初筛（系统内跳过，不点不合适）
-- C 层（新）：resume_keyword_filters —— 简历关键词清单（命中 → 点不合适）
-- D 层（新）：ai_filter_config —— LLM 精筛配置（prompt / 阈值）
alter table jobs
  add column if not exists tag_filters             jsonb,
  add column if not exists resume_keyword_filters  jsonb,
  add column if not exists ai_filter_config        jsonb;

-- ── 候选人级"per-(job, person) 不合适"复用 guard_status，已存在 ──
-- 旧约束：guard_status text 默认 'active'，业务侧通过设置为 'unsuitable' 等表达
-- 此处不动 schema，只在 source-loop / followup-loop 的 hook 点扩展评估时机。

-- ── 配额状态：把"手动兜底"和"sync 失败计数"放到 boss_recruit_snapshots.quotas ──
-- 不新增表，避免三处真相。手动模式仅当日有效，由 dispatcher 在
-- 工作时间起始时清理。
