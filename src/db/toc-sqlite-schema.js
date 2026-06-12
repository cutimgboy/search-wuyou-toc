const DEFAULT_TOC_LLM_CONFIG = {
  apiBase: 'https://ark.cn-beijing.volces.com/api/v3',
  apiKey: 'ark-f021167a-5abd-4aaa-9a2f-5b0f45e26e6d-a27de',
  model: 'ep-20260604110248-wgknh'
};

const {
  createSecureSettingsCodec
} = require('../services/secure-settings-codec');
const { seedDefaultTocPushSettings } = require('../services/toc-push-settings-store');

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
  id integer primary key check (id = 1),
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
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  check (json_valid(auth_evidence))
);

insert or ignore into boss_accounts (id, display_name)
values (1, '我的 BOSS 账号');

create table if not exists browser_instances (
  id integer primary key check (id = 1),
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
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
  job_key text not null unique,
  boss_encrypt_job_id text not null unique,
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
  check (followup_image is null or json_valid(followup_image)),
  check (json_valid(sync_metadata))
);

create table if not exists people (
  id integer primary key autoincrement,
  boss_encrypt_geek_id text not null unique,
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
  check (json_valid(profile_metadata))
);

create table if not exists sourcing_runs (
  id integer primary key autoincrement,
  run_key text not null unique,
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
  created_at text not null default current_timestamp,
  updated_at text not null default current_timestamp,
  unique (job_id, person_id),
  check (json_valid(workflow_metadata))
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
  dedupe_key text not null unique,
  payload text not null default '{}',
  created_at text not null default current_timestamp,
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

create unique index if not exists candidate_attachments_boss_attachment_id_unique
  on candidate_attachments (boss_attachment_id)
  where boss_attachment_id is not null;

create unique index if not exists candidate_attachments_sha256_unique
  on candidate_attachments (sha256)
  where sha256 is not null;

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
  snapshot_date text not null unique,
  metrics text not null default '{}',
  quotas text not null default '{}',
  scraped_at text not null,
  created_at text not null default current_timestamp,
  check (json_valid(metrics)),
  check (json_valid(quotas))
);

create table if not exists recruitment_plans (
  id integer primary key check (id = 1),
  boss_account_id integer not null default 1 references boss_accounts(id) on delete cascade,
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
  unique (job_key, boss_encrypt_geek_id),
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
`;

async function ensureTocSqliteSchema(pool) {
  if (!pool || typeof pool.exec !== 'function') {
    throw new Error('ensureTocSqliteSchema requires a SQLite pool with exec(sql)');
  }
  await pool.exec(TOC_SQLITE_SCHEMA);
  await ensureJobsTableColumns(pool);
  await seedDefaultTocLlmConfig(pool);
  await seedDefaultTocPushSettings({ pool });
  await migrateTocLlmRuntimeConfig(pool);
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
    ['followup_image', 'text']
  ];
  for (const [name, type] of wanted) {
    if (!existing.has(name)) {
      await pool.exec(`alter table jobs add column ${name} ${type}`);
    }
  }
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
    return codec.decrypt(key, decoded);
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
  ensureTocSqliteSchema
};
