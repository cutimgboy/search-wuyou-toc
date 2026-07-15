const DEFAULT_TOC_LLM_CONFIG = {
  apiBase: 'https://ark.cn-beijing.volces.com/api/v3',
  apiKey: 'ark-f021167a-5abd-4aaa-9a2f-5b0f45e26e6d-a27de',
  model: 'ep-20260604110248-wgknh'
};

const {
  createSecureSettingsCodec
} = require('../services/secure-settings-codec');
const { seedDefaultTocPushSettings } = require('../services/toc-push-settings-store');
const {
  ensureCandidateSourceCacheColumns,
  backfillCandidateSourceCache
} = require('../services/candidate-source-cache');

const TOC_SQLITE_SCHEMA = `
create table if not exists app_settings (
  key text primary key,
  value text,
  updated_at text not null default current_timestamp
);

create table if not exists system_config (
  key text primary key,
  value text,
  updated_at text not null default current_timestamp
);

create table if not exists boss_accounts (
  id integer primary key autoincrement,
  boss_login_name text,
  display_name text,
  status text not null default 'active',
  risk_level text not null default 'normal',
  auth_state text not null default 'active'
    check (auth_state in ('active', 'login_required', 'verifying', 'unknown')),
  auth_reason text,
  auth_evidence text not null default '{}',
  pause_state text not null default 'running'
    check (pause_state in ('running', 'paused', 'pip_upserting')),
  view_mode text not null default 'normal'
    check (view_mode in ('normal', 'read_only')),
  pause_started_at text,
  pause_reason text,
  pip_upserting_started_at text,
  last_login_at text,
  consent_accepted_at text,
  bound_identity text,
  bound_boss_user_id text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(auth_evidence))
);

insert or ignore into boss_accounts (id, display_name)
values (1, '我的 BOSS 账号');

create table if not exists account_risk_evidence (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  signal_class text not null,
  severity text not null default 'hard',
  source text not null,
  occurred_at text not null default current_timestamp,
  hr_message text not null,
  recovery_hint text not null,
  run_id integer references sourcing_runs(id) on delete set null,
  job_id integer references jobs(id) on delete set null,
  command text,
  diagnostics text not null default '{}',
  created_at text not null default current_timestamp,
  check (json_valid(diagnostics))
);

create index if not exists account_risk_evidence_account_idx
  on account_risk_evidence (boss_account_id, occurred_at desc, id desc);

create table if not exists browser_instances (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade unique,
  instance_name text,
  cdp_endpoint text not null default 'http://127.0.0.1:9223',
  user_data_dir text not null default '',
  download_dir text not null default '',
  debug_port integer,
  host text not null default '127.0.0.1',
  status text not null default 'idle',
  current_run_id integer,
  last_seen_at text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp
);

insert or ignore into browser_instances (id, instance_name)
values (1, '本机 Chrome');

update browser_instances
   set cdp_endpoint = 'http://127.0.0.1:9223',
       updated_at = current_timestamp
 where id = 1
   and cdp_endpoint = 'http://127.0.0.1:9222';

create table if not exists hr_account_work_config (
  id integer primary key autoincrement,
  hr_account_id integer not null unique,
  work_windows text not null default '[{"start":"09:00","end":"18:00"}]',
  queue_mode text not null default 'priority',
  enabled integer not null default 1,
  work_windows_by_dow text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(work_windows)),
  check (work_windows_by_dow is null or json_valid(work_windows_by_dow))
);

create table if not exists jobs (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  job_key text not null,
  boss_encrypt_job_id text not null,
  job_name text not null,
  city text,
  salary text,
  status text not null default 'open',
  source text not null default 'boss',
  jd_text text,
  custom_requirement text,
  enterprise_knowledge text,
  reply_rule_prompt text,
  recommend_filters text,
  tag_filters text,
  resume_keyword_filters text,
  ai_filter_config text,
  sourcing_customization text,
  inbound_filters text,
  followup_image text,
  sync_metadata text not null default '{}',
  last_synced_at text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (recommend_filters is null or json_valid(recommend_filters)),
  check (tag_filters is null or json_valid(tag_filters)),
  check (resume_keyword_filters is null or json_valid(resume_keyword_filters)),
  check (ai_filter_config is null or json_valid(ai_filter_config)),
  check (sourcing_customization is null or json_valid(sourcing_customization)),
  check (inbound_filters is null or json_valid(inbound_filters)),
  check (followup_image is null or json_valid(followup_image)),
  check (json_valid(sync_metadata)),
  unique (boss_account_id, job_key),
  unique (boss_account_id, boss_encrypt_job_id)
);

create table if not exists people (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  boss_encrypt_geek_id text not null,
  name text,
  city text,
  phone text,
  wechat text,
  phone_collected_at text,
  wechat_collected_at text,
  education text,
  experience text,
  school text,
  profile_metadata text not null default '{}',
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(profile_metadata)),
  unique (boss_account_id, boss_encrypt_geek_id)
);

create table if not exists sourcing_runs (
  id integer primary key autoincrement,
  run_key text not null unique,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  job_id integer references jobs(id) on delete set null,
  browser_instance_id integer not null default 1 references browser_instances(id) on delete set default,
  plan_slot_run_id integer,
  mode text not null,
  status text not null default 'pending',
  attempt_count integer not null default 0,
  started_at text,
  completed_at text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp
);

create table if not exists job_candidates (
  id integer primary key autoincrement,
  job_id integer not null references jobs(id) on delete cascade,
  person_id integer not null references people(id) on delete cascade,
  lifecycle_status text not null default 'discovered',
  guard_status text not null default 'active',
  source_run_id integer references sourcing_runs(id) on delete set null,
  last_inbound_at text,
  last_outbound_at text,
  last_resume_requested_at text,
  resume_request_count integer not null default 0,
  resume_state text not null default 'not_requested',
  resume_received_at text,
  resume_downloaded_at text,
  resume_path text,
  next_followup_after text,
  notes text,
  workflow_metadata text not null default '{}',
  has_search_source integer not null default 0 check (has_search_source in (0, 1)),
  has_search_greet integer not null default 0 check (has_search_greet in (0, 1)),
  has_conversation_created integer not null default 0 check (has_conversation_created in (0, 1)),
  has_conversation_touch integer not null default 0 check (has_conversation_touch in (0, 1)),
  candidate_source_type text not null default 'unknown'
    check (candidate_source_type in ('search', 'inbound', 'both', 'unknown')),
  candidate_source_basis text not null default 'no_source_signal',
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  unique (job_id, person_id),
  check (json_valid(workflow_metadata))
);

create table if not exists candidate_sightings (
  id integer primary key autoincrement,
  sighting_key text not null unique,
  run_id integer references sourcing_runs(id) on delete set null,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  job_candidate_id integer references job_candidates(id) on delete set null,
  boss_encrypt_geek_id text not null,
  boss_encrypt_job_id text,
  uid text,
  friend_id text,
  friend_source text,
  unique_id text,
  candidate_name text,
  communicated_job_name text,
  last_text text,
  last_msg_id text,
  last_ts integer,
  formate_time text,
  unread_count integer not null default 0,
  unread_mid_arr text not null default '[]',
  relation_label_list text not null default '[]',
  source_label text,
  snapshot_payload text not null default '{}',
  route_status text not null default 'pending'
    check (route_status in (
      'pending',
      'job_matched',
      'job_unknown',
      'candidate_created',
      'thread_open_failed',
      'identity_mismatch',
      'message_synced',
      'contact_synced',
      'skipped'
    )),
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(unread_mid_arr)),
  check (json_valid(relation_label_list)),
  check (json_valid(snapshot_payload))
);


create table if not exists candidate_messages (
  id integer primary key autoincrement,
  job_candidate_id integer not null references job_candidates(id) on delete cascade,
  boss_message_id text not null,
  direction text not null,
  message_type text not null default 'text',
  content_text text,
  sent_at text,
  raw_payload text not null default '{}',
  created_at text not null default current_timestamp,
  unique (job_candidate_id, boss_message_id),
  check (json_valid(raw_payload))
);

create table if not exists candidate_actions (
  id integer primary key autoincrement,
  job_candidate_id integer not null references job_candidates(id) on delete cascade,
  action_type text not null,
  dedupe_key text not null,
  payload text not null default '{}',
  created_at text not null default current_timestamp,
  unique (job_candidate_id, dedupe_key),
  check (json_valid(payload))
);

create table if not exists candidate_attachments (
  id integer primary key autoincrement,
  job_candidate_id integer not null references job_candidates(id) on delete cascade,
  boss_attachment_id text,
  file_name text,
  mime_type text,
  file_size integer,
  sha256 text,
  stored_path text,
  status text not null default 'discovered',
  downloaded_at text,
  created_at text not null default current_timestamp
);

create unique index if not exists candidate_attachments_candidate_boss_attachment_id_unique
  on candidate_attachments (job_candidate_id, boss_attachment_id)
  where boss_attachment_id is not null;

create unique index if not exists candidate_attachments_candidate_sha256_unique
  on candidate_attachments (job_candidate_id, sha256)
  where sha256 is not null;

-- downloaded attachment 是文件落地真值。候选人投影必须由同一条 INSERT/UPDATE 的
-- trigger 原子推进,避免进程在后续事件/时间戳写入前退出后留下 downloaded + received 分裂态。
create trigger if not exists candidate_attachment_downloaded_after_insert
  after insert on candidate_attachments
  when new.status = 'downloaded'
  begin
    update job_candidates
       set lifecycle_status = 'resume_downloaded',
           resume_state = 'downloaded',
           resume_received_at = coalesce(
             resume_received_at,
             min(
               coalesce(
                 (select min(att.created_at) from candidate_attachments att where att.job_candidate_id = new.job_candidate_id),
                 coalesce(new.downloaded_at, new.created_at, current_timestamp)
               ),
               coalesce(new.downloaded_at, new.created_at, current_timestamp)
             )
           ),
           resume_downloaded_at = coalesce(new.downloaded_at, resume_downloaded_at, current_timestamp),
           resume_path = coalesce(new.stored_path, resume_path),
           resume_request_count = max(resume_request_count, 1),
           updated_at = current_timestamp
     where id = new.job_candidate_id;
  end;

create trigger if not exists candidate_attachment_downloaded_after_update
  after update of status, downloaded_at, stored_path on candidate_attachments
  when new.status = 'downloaded'
  begin
    update job_candidates
       set lifecycle_status = 'resume_downloaded',
           resume_state = 'downloaded',
           resume_received_at = coalesce(
             resume_received_at,
             min(
               coalesce(
                 (select min(att.created_at) from candidate_attachments att where att.job_candidate_id = new.job_candidate_id),
                 coalesce(new.downloaded_at, new.created_at, current_timestamp)
               ),
               coalesce(new.downloaded_at, new.created_at, current_timestamp)
             )
           ),
           resume_downloaded_at = coalesce(new.downloaded_at, resume_downloaded_at, current_timestamp),
           resume_path = coalesce(new.stored_path, resume_path),
           resume_request_count = max(resume_request_count, 1),
           updated_at = current_timestamp
     where id = new.job_candidate_id;
  end;

-- 已收到但本地文件未落地的持久化补偿状态。候选人级唯一:一次成功下载即可结束补偿;
-- backoff 不设年龄截止,避免客户端停机后永久失去机会。
create table if not exists resume_download_recoveries (
  id integer primary key autoincrement,
  boss_account_id integer not null references boss_accounts(id) on delete cascade,
  job_candidate_id integer not null references job_candidates(id) on delete cascade unique,
  status text not null default 'backoff' check (status in ('backoff', 'completed')),
  attempt_count integer not null default 0,
  last_attempt_at text,
  next_attempt_at text,
  last_error text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp
);

create index if not exists resume_download_recoveries_due_idx
  on resume_download_recoveries (boss_account_id, status, next_attempt_at, last_attempt_at);

-- 电话/微信按岗位候选人 + 联系方式类型分别退避。完成条件是对应
-- exchange_*_collected action 已落库,不能只看 people 上的跨岗位共享值。
create table if not exists contact_recoveries (
  id integer primary key autoincrement,
  boss_account_id integer not null references boss_accounts(id) on delete cascade,
  job_candidate_id integer not null references job_candidates(id) on delete cascade,
  contact_type text not null check (contact_type in ('phone', 'wechat')),
  status text not null default 'backoff' check (status in ('backoff', 'completed')),
  attempt_count integer not null default 0,
  last_attempt_at text,
  next_attempt_at text,
  last_error text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  unique (job_candidate_id, contact_type)
);

create index if not exists contact_recoveries_due_idx
  on contact_recoveries (boss_account_id, status, next_attempt_at, last_attempt_at);

create table if not exists sourcing_run_events (
  id integer primary key autoincrement,
  run_id integer not null references sourcing_runs(id) on delete cascade,
  attempt_id text,
  event_id text not null,
  sequence integer,
  stage text,
  event_type text not null,
  message text,
  payload text not null default '{}',
  occurred_at text not null default current_timestamp,
  created_at text not null default current_timestamp,
  unique (run_id, event_id),
  check (json_valid(payload))
);

create table if not exists daily_job_stats (
  id integer primary key autoincrement,
  job_id integer not null references jobs(id) on delete cascade,
  stat_date text not null,
  greeted_count integer not null default 0,
  responded_count integer not null default 0,
  resume_requested_count integer not null default 0,
  resume_received_count integer not null default 0,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  unique (job_id, stat_date)
);

create table if not exists boss_recruit_snapshots (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  snapshot_date text not null,
  metrics text not null default '{}',
  quotas text not null default '{}',
  scraped_at text not null,
  created_at text not null default current_timestamp,
  unique (boss_account_id, snapshot_date),
  check (json_valid(metrics)),
  check (json_valid(quotas))
);

create table if not exists recruitment_plans (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade unique,
  hr_account_id integer,
  status text not null default 'active'
    check (status in ('active', 'paused', 'discarded')),
  pause_reason text,
  pause_started_at text,
  metadata text not null default '{}',
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(metadata))
);

create table if not exists plan_slots (
  id integer primary key autoincrement,
  plan_id integer not null references recruitment_plans(id) on delete cascade,
  slot_type text not null check (slot_type in ('greeting', 'followup')),
  start_minute integer not null check (start_minute >= 0 and start_minute < 1440),
  end_minute integer not null check (end_minute > 0 and end_minute <= 1440),
  applicable_days text not null,
  display_order integer not null default 0,
  metadata text not null default '{}',
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (end_minute > start_minute),
  check (json_valid(applicable_days)),
  check (json_array_length(applicable_days) = 7),
  check (json_valid(metadata))
);

create table if not exists plan_slot_jobs (
  id integer primary key autoincrement,
  slot_id integer not null references plan_slots(id) on delete cascade,
  job_id integer not null references jobs(id) on delete cascade,
  allocation integer,
  position integer not null default 0,
  metadata text not null default '{}',
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  unique (slot_id, job_id),
  check (allocation is null or allocation >= 0),
  check (json_valid(metadata))
);

create table if not exists plan_slot_runs (
  id integer primary key autoincrement,
  slot_id integer not null references plan_slots(id) on delete cascade,
  plan_id integer not null references recruitment_plans(id) on delete cascade,
  run_date text not null,
  is_terminal integer not null default 0,
  status text not null default 'running'
    check (status in ('running', 'completed', 'skipped', 'aborted')),
  snapshot text not null,
  greeted_count integer not null default 0,
  followed_count integer not null default 0,
  started_at text not null default current_timestamp,
  finished_at text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(snapshot))
);

create table if not exists followup_image_sends (
  id integer primary key autoincrement,
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
  job_key text not null,
  boss_encrypt_geek_id text not null,
  job_candidate_id integer references job_candidates(id) on delete set null,
  status text not null check (status in ('sending', 'sent', 'failed', 'unknown_after_click')),
  attempt_count integer not null default 0,
  claim_token text,
  image_sha256 text,
  last_error text,
  result_payload text not null default '{}',
  last_attempt_at text,
  sent_at text,
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  unique (boss_account_id, job_key, boss_encrypt_geek_id),
  check (json_valid(result_payload))
);

create index if not exists jobs_updated_at_idx on jobs (updated_at desc, id desc);
create index if not exists job_candidates_activity_idx
  on job_candidates (coalesce(last_inbound_at, last_outbound_at, updated_at) desc, id desc);
create index if not exists sourcing_runs_status_idx on sourcing_runs (status, updated_at desc);
create index if not exists sourcing_run_events_run_idx on sourcing_run_events (run_id, sequence, id);
create index if not exists plan_slots_plan_idx on plan_slots (plan_id, slot_type);
create index if not exists plan_slot_jobs_slot_idx on plan_slot_jobs (slot_id, position);
create index if not exists followup_image_sends_job_key_status_idx
  on followup_image_sends (job_key, status);

-- ── 候选人大体量索引补强 ──────────────────────────────────────────────
-- toC SQLite 不读 src/db/migrations/ 目录(那是 PG 侧),本区块是唯一生效点;
-- create index if not exists 每次启动幂等重跑,存量库与新库一并生效。
-- 每条均对应真实在 SQLite 上执行的查询;旧 PG 战报聚合索引不在此建。

-- P0:随候选人体量增长的子表外键当前零索引 + 最大表回放分页 + 调度主轮询
-- candidate_actions / candidate_attachments 的外键 job_candidate_id 无任何索引,
-- 候选人详情页(where job_candidate_id=? order by 时间倒序)热读 + ON DELETE CASCADE 反查全表扫
create index if not exists candidate_actions_jc_idx
  on candidate_actions (job_candidate_id, created_at desc, id desc);
-- 第二列取 downloaded_at:兼顾简历打包 lateral 的 order by downloaded_at desc limit 1
create index if not exists candidate_attachments_jc_idx
  on candidate_attachments (job_candidate_id, downloaded_at desc, id desc);
-- 最大表回放分页 listRunEvents(where run_id=? and id>? order by id):
-- 现有 sourcing_run_events_run_idx 中间夹 sequence 列隔断了 id 范围扫与有序消除,新建 (run_id,id) 修复
create index if not exists sourcing_run_events_run_id_idx
  on sourcing_run_events (run_id, id);
create index if not exists candidate_sightings_run_status_idx
  on candidate_sightings (run_id, route_status, updated_at desc, id desc);
create index if not exists candidate_sightings_geek_idx
  on candidate_sightings (boss_account_id, boss_encrypt_geek_id, updated_at desc, id desc);
-- 候选人来源派生字段会按 event_type + payload 内候选人/job 反查 run event;
-- 没有表达式索引时列表页会对每个候选人重复扫 sourcing_run_events。
create index if not exists sourcing_run_events_candidate_lookup_idx
  on sourcing_run_events (
    event_type,
    json_extract(payload, '$.bossEncryptGeekId'),
    json_extract(payload, '$.jobKey'),
    run_id
  );
-- plan_slot_runs 此前无任何二级索引:每 tick 调度轮询 findSlotRunForDate
-- (where slot_id=? and run_date=? order by id desc limit 1)+ slot CASCADE 反查
create index if not exists plan_slot_runs_slot_date_idx
  on plan_slot_runs (slot_id, run_date, id);

-- P1:同人多投反查 / run 计数子查询 / 计划执行历史 / 寻源历史列表默认排序
-- person_id 在 UNIQUE(job_id,person_id) 中非最左:详情页「同人多投」反查 + 主链路 person 命中 + person CASCADE
create index if not exists job_candidates_person_idx
  on job_candidates (person_id, updated_at desc, id desc);
-- source_run_id 是 on delete set null 外键:run 列表每行 count(*) where source_run_id=? 子查询。
-- 部分索引仅收非空行(等值查询蕴含 not null 仍命中),删 run 置 NULL 后不占索引
create index if not exists job_candidates_source_run_idx
  on job_candidates (source_run_id) where source_run_id is not null;
-- /api/plans/me/executions 历史列表 + current-execution(where plan_id=? order by started_at desc)+ plan CASCADE
create index if not exists plan_slot_runs_plan_started_idx
  on plan_slot_runs (plan_id, started_at desc, id desc);
-- 寻源历史列表 #listRunsSqlite 默认排序(order by created_at desc, id desc):
-- 现有 sourcing_runs_status_idx 按 updated_at 排序盖不住;created_at/id 单调,写放大极低
create index if not exists sourcing_runs_created_id_idx
  on sourcing_runs (created_at desc, id desc);

-- P2:冷路径 / 可选,默认留注释,确有瓶颈时再启用
-- 批量删候选人时 followup_image_sends 外键 job_candidate_id(set null)反查全表扫:
-- create index if not exists followup_image_sends_job_candidate_idx
--   on followup_image_sends (job_candidate_id) where job_candidate_id is not null;
-- 跨日兜底 closeStaleSlotRunsBefore 的 status='running' 过滤(running 行极少):
-- create index if not exists plan_slot_runs_running_idx
--   on plan_slot_runs (run_date) where status = 'running';
-- 详情页会话排序:filesort 规模有界(单候选人消息数),对高写入表纯加写放大,默认不建;
-- 若启用须先统一两处 ORDER BY 写法(避免 sent_at is null 表达式仍 filesort):
-- create index if not exists candidate_messages_thread_idx
--   on candidate_messages (job_candidate_id, sent_at desc, id desc);
`;

async function ensureTocSqliteSchema(pool) {
  if (!pool || typeof pool.exec !== 'function') {
    throw new Error('ensureTocSqliteSchema requires a SQLite pool with exec(sql)');
  }
  await pool.exec(TOC_SQLITE_SCHEMA);
  await ensureBossAccountSafetyColumns(pool);
  await ensureJobsTableColumns(pool);
  await migrateMultiAccountSchema(pool);
  await migrateScopedActionDedupe(pool);
  await migrateScopedAttachmentIndexes(pool);
  // 整表重建会丢掉 create index 建出的二级索引,重跑一次 schema 幂等补回。
  await pool.exec(TOC_SQLITE_SCHEMA);
  await backfillDownloadedAttachmentProjection(pool);
  // 跟进图片升级为按来源分桶后,清空历史单图配置(放在表重建之后,对最终数据生效)。
  await clearLegacyFollowupImages(pool);
  await ensureCandidateSourceCacheColumns(pool);
  await backfillCandidateSourceCache(pool);
  await seedDefaultTocLlmConfig(pool);
  await seedDefaultTocPushSettings({ pool });
  await migrateTocLlmRuntimeConfig(pool);
  await refreshSqliteQueryPlanner(pool);
}

// 修复旧版两条 autocommit SQL 之间崩溃留下的 downloaded attachment + received candidate。
// 只更新不一致行,避免每次启动无意义改 updated_at；未来写入由 schema trigger 原子维护。
async function backfillDownloadedAttachmentProjection(pool) {
  await pool.exec(`
    update job_candidates
       set lifecycle_status = 'resume_downloaded',
           resume_state = 'downloaded',
           resume_received_at = coalesce(
             resume_received_at,
             min(
               coalesce(
                 (select min(att.created_at)
                    from candidate_attachments att
                   where att.job_candidate_id = job_candidates.id),
                 (select min(att.downloaded_at)
                    from candidate_attachments att
                   where att.job_candidate_id = job_candidates.id
                     and att.status = 'downloaded'),
                 current_timestamp
               ),
               coalesce(
                 (select min(att.downloaded_at)
                    from candidate_attachments att
                   where att.job_candidate_id = job_candidates.id
                     and att.status = 'downloaded'),
                 current_timestamp
               )
             )
           ),
           resume_downloaded_at = coalesce(
             resume_downloaded_at,
             (select min(coalesce(att.downloaded_at, att.created_at))
                from candidate_attachments att
               where att.job_candidate_id = job_candidates.id
                 and att.status = 'downloaded'),
             current_timestamp
           ),
           resume_path = coalesce(
             (select att.stored_path
                from candidate_attachments att
               where att.job_candidate_id = job_candidates.id
                 and att.status = 'downloaded'
                 and att.stored_path is not null
               order by coalesce(att.downloaded_at, att.created_at) desc, att.id desc
               limit 1),
             resume_path
           ),
           resume_request_count = max(resume_request_count, 1),
           updated_at = current_timestamp
     where exists (
       select 1
         from candidate_attachments att
        where att.job_candidate_id = job_candidates.id
          and att.status = 'downloaded'
     )
       and (
         lifecycle_status <> 'resume_downloaded'
         or resume_state <> 'downloaded'
         or resume_received_at is null
         or resume_downloaded_at is null
         or resume_request_count < 1
         or (
           resume_path is null
           and exists (
             select 1 from candidate_attachments att
              where att.job_candidate_id = job_candidates.id
                and att.status = 'downloaded'
                and att.stored_path is not null
           )
         )
       );
  `);
}

// 让查询规划器认识新建索引:pragma optimize 是自适应的,只对自上次 analyze 后
// 行数变动显著的表收集统计(新库/小库近乎零开销,存量大库才真正 analyze),
// 适合每次启动调用。统计失败不应阻断 schema 初始化,故吞掉异常仅告警。
async function refreshSqliteQueryPlanner(pool) {
  try {
    await pool.exec('pragma optimize');
  } catch (error) {
    console.warn(`[toc-sqlite] pragma optimize skipped: ${error.message}`);
  }
}

async function ensureBossAccountSafetyColumns(pool) {
  await ensureColumn(pool, 'boss_accounts', 'risk_level', "text not null default 'normal'");
  await pool.exec("update boss_accounts set risk_level = 'normal' where risk_level is null or trim(risk_level) = ''");
}

// 存量库列补齐:TOC_SQLITE_SCHEMA 全是 create table if not exists,老版本建出的
// jobs 表不会自动长出后来新增的列;这里按 pragma table_info 增量 alter,幂等。
async function ensureJobsTableColumns(pool) {
  const info = await pool.query('pragma table_info(jobs)');
  const existing = new Set((info.rows || []).map((row) => row.name));
  const wanted = [
    ['enterprise_knowledge', 'text'],
    ['reply_rule_prompt', 'text'],
    ['sourcing_customization', 'text'],
    ['inbound_filters', 'text'],
    ['followup_image', 'text']
  ];
  for (const [name, type] of wanted) {
    if (!existing.has(name)) {
      await pool.exec(`alter table jobs add column ${name} ${type}`);
    }
  }
}

// 跟进图片改为按来源(主搜/主投)分桶 { search, inbound } 后,不再兼容历史的「顶层单图」
// 配置:把旧单图形状(顶层有 storedPath、且没有 search/inbound 子键)的行直接清空,
// 让存量岗位回到「未配置」,由用户按来源重新上传。幂等(清完后无行匹配);新结构顶层无
// storedPath 不受影响。磁盘上的旧图文件成为孤儿(在 tmp/followup-images 下),不影响功能。
async function clearLegacyFollowupImages(pool) {
  await pool.exec(`
    update jobs
    set followup_image = null
    where followup_image is not null
      and json_valid(followup_image)
      and json_extract(followup_image, '$.storedPath') is not null
  `);
}

// ── 多 BOSS 账号迁移 ──────────────────────────────────────────────────
// 把存量"单账号锁死"库平滑升级为多账号:
//  1) 给业务表补 boss_account_id(ALTER 不能带 references,FK 已在建表语句声明;
//     存量行 default 1 天然归默认账号 #1,零回填脚本);
//  2) 解除 check(id=1) 与全局唯一 → 账号维度复合唯一。SQLite 不支持 drop check /
//     alter unique,只能整表重建(新表 copy rename),仅在探测到旧签名时执行,幂等。
async function migrateMultiAccountSchema(pool) {
  await ensureColumn(pool, 'jobs', 'boss_account_id', 'integer not null default 1');
  await ensureColumn(pool, 'people', 'boss_account_id', 'integer not null default 1');
  await ensureColumn(pool, 'sourcing_runs', 'boss_account_id', 'integer not null default 1');
  await ensureColumn(pool, 'boss_recruit_snapshots', 'boss_account_id', 'integer not null default 1');
  await ensureColumn(pool, 'followup_image_sends', 'boss_account_id', 'integer not null default 1');
  await ensureColumn(pool, 'boss_accounts', 'consent_accepted_at', 'text');
  await ensureColumn(pool, 'boss_accounts', 'bound_identity', 'text');
  await ensureColumn(pool, 'boss_accounts', 'bound_boss_user_id', 'text');

  const rebuilds = await detectMultiAccountRebuilds(pool);
  if (rebuilds.length > 0) {
    // foreign_keys 只能在事务外切换;整段重建期间关掉外键,完成后校验再打开。
    await pool.exec('pragma foreign_keys = off');
    try {
      await pool.exec('begin');
      for (const table of rebuilds) {
        await rebuildTableForMultiAccount(pool, table);
      }
      const violations = await pool.query('pragma foreign_key_check');
      if ((violations.rows || []).length > 0) {
        throw new Error(`multi-account migration foreign_key_check failed: ${JSON.stringify(violations.rows)}`);
      }
      await pool.exec('commit');
    } catch (error) {
      try { await pool.exec('rollback'); } catch (_ignore) { /* noop */ }
      await pool.exec('pragma foreign_keys = on');
      throw error;
    }
    await pool.exec('pragma foreign_keys = on');
  }

  // 账号维度索引:必须等 boss_account_id 列补齐 + 表重建完成后再建,
  // 故不放进 TOC_SQLITE_SCHEMA(那会在存量库补列前执行而引用到不存在的列)。
  await pool.exec(`
    create index if not exists jobs_boss_account_idx on jobs (boss_account_id, updated_at desc, id desc);
    create index if not exists people_boss_account_idx on people (boss_account_id, id desc);
    create index if not exists sourcing_runs_boss_account_idx on sourcing_runs (boss_account_id, created_at desc, id desc);
  `);
}

async function migrateScopedActionDedupe(pool) {
  // 旧版 candidate_actions.dedupe_key 是全局唯一。多账号/多岗位下同一个 geek
  // 的 greet/resume/contact dedupeKey 可能相同，导致另一个候选人的动作被误判重复。
  // 改为仅在同一个 job_candidate 内幂等。
  const table = await pool.query(
    "select sql from sqlite_master where type = 'table' and name = 'candidate_actions' limit 1"
  );
  const createSql = String(table.rows[0]?.sql || '');
  if (/unique\s*\(\s*job_candidate_id\s*,\s*dedupe_key\s*\)/i.test(createSql)) {
    return;
  }

  await pool.exec(`
    pragma foreign_keys = off;
    create table if not exists candidate_actions_new (
      id integer primary key autoincrement,
      job_candidate_id integer not null references job_candidates(id) on delete cascade,
      action_type text not null,
      dedupe_key text not null,
      payload text not null default '{}',
      created_at text not null default current_timestamp,
      unique (job_candidate_id, dedupe_key),
      check (json_valid(payload))
    );
    insert or ignore into candidate_actions_new (
      id, job_candidate_id, action_type, dedupe_key, payload, created_at
    )
    select id, job_candidate_id, action_type, dedupe_key, payload, created_at
      from candidate_actions
     order by id;
    drop table candidate_actions;
    alter table candidate_actions_new rename to candidate_actions;
    pragma foreign_keys = on;
  `);
}

async function migrateScopedAttachmentIndexes(pool) {
  // 旧版把 boss_attachment_id / sha256 做成全局唯一；多账号下同一候选人简历
  // 可能在不同账号/岗位产生相同 sha256，导致附件行被错误复用到别的候选人。
  // 唯一性应只约束同一个 job_candidate 内部的重复附件。
  const result = await pool.query(
    `select name from sqlite_master
      where type = 'index'
        and name in (
          'candidate_attachments_boss_attachment_id_unique',
          'candidate_attachments_sha256_unique',
          'candidate_attachments_candidate_boss_attachment_id_unique',
          'candidate_attachments_candidate_sha256_unique'
        )`
  );
  const indexes = new Set((result.rows || []).map((row) => row.name));
  const hasOldGlobal = indexes.has('candidate_attachments_boss_attachment_id_unique')
    || indexes.has('candidate_attachments_sha256_unique');
  const hasNewScoped = indexes.has('candidate_attachments_candidate_boss_attachment_id_unique')
    && indexes.has('candidate_attachments_candidate_sha256_unique');
  if (!hasOldGlobal && hasNewScoped) return;

  await pool.exec(`
    drop index if exists candidate_attachments_boss_attachment_id_unique;
    drop index if exists candidate_attachments_sha256_unique;
    create unique index if not exists candidate_attachments_candidate_boss_attachment_id_unique
      on candidate_attachments (job_candidate_id, boss_attachment_id)
      where boss_attachment_id is not null;
    create unique index if not exists candidate_attachments_candidate_sha256_unique
      on candidate_attachments (job_candidate_id, sha256)
      where sha256 is not null;
  `);
}

async function tableColumns(pool, table) {
  const info = await pool.query(`pragma table_info(${table})`);
  return new Set((info.rows || []).map((row) => row.name));
}

async function ensureColumn(pool, table, column, definition) {
  const columns = await tableColumns(pool, table);
  if (!columns.has(column)) {
    await pool.exec(`alter table ${table} add column ${column} ${definition}`);
  }
}

async function readTableSql(pool, table) {
  const result = await pool.query(
    "select sql from sqlite_master where type = 'table' and name = $1",
    [table]
  );
  return result.rows[0]?.sql || '';
}

// 每张表对应"旧签名"探针:命中说明还是单账号锁死结构,需要重建。
// 重建后旧签名消失 → 下次启动跳过,保证幂等。
async function detectMultiAccountRebuilds(pool) {
  const probes = [
    ['boss_accounts', /primary key check \(id = 1\)/i],
    ['browser_instances', /primary key check \(id = 1\)/i],
    ['recruitment_plans', /primary key check \(id = 1\)/i],
    ['jobs', /job_key text not null unique/i],
    ['people', /boss_encrypt_geek_id text not null unique/i],
    ['boss_recruit_snapshots', /snapshot_date text not null unique/i],
    ['followup_image_sends', /unique \(job_key, boss_encrypt_geek_id\)/i]
  ];
  const out = [];
  for (const [table, signature] of probes) {
    const sql = await readTableSql(pool, table);
    if (sql && signature.test(sql)) out.push(table);
  }
  return out;
}

// 从权威 schema 字符串里抠出某表的 create 语句,改名为 __new_<table>。
function buildNewTableDDL(table) {
  const match = TOC_SQLITE_SCHEMA.match(
    new RegExp(`create table if not exists ${table} \\(([\\s\\S]*?)\\n\\);`)
  );
  if (!match) {
    throw new Error(`multi-account migration cannot locate schema for ${table}`);
  }
  return match[0].replace(
    `create table if not exists ${table} (`,
    `create table __new_${table} (`
  );
}

// 标准 12 步整表重建:建新表 → 按"新旧共有列"原样搬数据 → 删旧 → 改名。
// 用共有列而非 select *,兼容列顺序差异(boss_account_id 在新表靠前、ALTER 加在末尾)。
async function rebuildTableForMultiAccount(pool, table) {
  await pool.exec(`drop table if exists __new_${table}`);
  await pool.exec(buildNewTableDDL(table));
  const oldColumns = await tableColumns(pool, table);
  const newColumns = await tableColumns(pool, `__new_${table}`);
  const shared = [...newColumns].filter((name) => oldColumns.has(name));
  const columnList = shared.join(', ');
  await pool.exec(
    `insert into __new_${table} (${columnList}) select ${columnList} from ${table}`
  );
  await pool.exec(`drop table ${table}`);
  await pool.exec(`alter table __new_${table} rename to ${table}`);
}

function decodeStoredSetting(value) {
  if (value == null) return null;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return value;
  }
}

function normalizeStoredText(value) {
  const text = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  return text || null;
}

function encodeStoredSetting(key, value, codec = createSecureSettingsCodec()) {
  const stored = codec && typeof codec.encrypt === 'function'
    ? codec.encrypt(key, value)
    : value;
  return JSON.stringify(stored);
}

function decodeStoredSecret(key, value, codec = createSecureSettingsCodec()) {
  const decoded = decodeStoredSetting(value);
  if (codec && typeof codec.decrypt === 'function') {
    try {
      return codec.decrypt(key, decoded);
    } catch (error) {
      // 加密密钥轮换/损坏导致旧密文解不开时,降级为"未配置"而非让启动崩溃。
      // (典型诱因:macOS safeStorage 因代码签名身份变化解不开 settings-key.safe → 密钥被换。)
      console.warn(`[startup] 无法解密本地配置 ${key}(密钥可能已变),按未配置处理: ${error.message}`);
      return null;
    }
  }
  return decoded;
}

function encodeRuntimeSetting(key, value, codec = createSecureSettingsCodec()) {
  const text = value == null ? '' : String(value);
  if (codec && typeof codec.encrypt === 'function') {
    return codec.encrypt(key, text);
  }
  return text;
}

async function seedDefaultTocLlmConfig(pool) {
  if (!pool || typeof pool.query !== 'function') return;
  const existing = await pool.query(
    "select key, value from app_settings where key in ('llm_base_url','llm_api_base','llm_api_key','llm_model')"
  );
  const values = Object.fromEntries(existing.rows.map((row) => [
    row.key,
    normalizeStoredText(decodeStoredSecret(row.key, row.value))
  ]));
  const hasCompleteSavedConfig = Boolean(
    (values.llm_base_url || values.llm_api_base)
    && values.llm_api_key
    && values.llm_model
  );
  if (hasCompleteSavedConfig) return;

  const defaults = [
    ['llm_base_url', DEFAULT_TOC_LLM_CONFIG.apiBase],
    ['llm_api_key', DEFAULT_TOC_LLM_CONFIG.apiKey],
    ['llm_model', DEFAULT_TOC_LLM_CONFIG.model]
  ];
  for (const [key, value] of defaults) {
    await pool.query(
      `insert into app_settings (key, value, updated_at)
       values ($1, $2, current_timestamp)
       on conflict (key) do nothing`,
      [key, encodeStoredSetting(key, value)]
    );
  }
}

async function migrateTocLlmRuntimeConfig(pool) {
  if (!pool || typeof pool.query !== 'function') return;
  const mappings = [
    ['llm_base_url', 'llm_api_base'],
    ['llm_api_base', 'llm_api_base'],
    ['llm_api_key', 'llm_api_key'],
    ['llm_model', 'llm_model']
  ];
  for (const [settingKey, runtimeKey] of mappings) {
    const result = await pool.query(
      'select value from app_settings where key = $1 limit 1',
      [settingKey]
    );
    const value = normalizeStoredText(decodeStoredSecret(settingKey, result.rows[0]?.value));
    if (!value) continue;
    await pool.query(
      `insert into system_config (key, value, updated_at)
       values ($1, $2, current_timestamp)
       on conflict (key) do update
         set value = excluded.value,
             updated_at = current_timestamp`,
      [runtimeKey, encodeRuntimeSetting(runtimeKey, value)]
    );
  }
}

module.exports = {
  DEFAULT_TOC_LLM_CONFIG,
  TOC_SQLITE_SCHEMA,
  ensureTocSqliteSchema,
  clearLegacyFollowupImages
};
