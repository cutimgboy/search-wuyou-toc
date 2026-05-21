-- Per-job followup image configuration and per-candidate/job send idempotency.

alter table jobs
  add column if not exists followup_image jsonb;

create table if not exists followup_image_sends (
  id bigserial primary key,
  job_key text not null,
  boss_encrypt_geek_id text not null,
  job_candidate_id bigint references job_candidates(id) on delete set null,
  status text not null check (status in ('sending', 'sent', 'failed', 'unknown_after_click')),
  attempt_count integer not null default 0,
  claim_token text,
  image_sha256 text,
  last_error text,
  result_payload jsonb not null default '{}'::jsonb,
  last_attempt_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (job_key, boss_encrypt_geek_id)
);

create index if not exists followup_image_sends_job_key_status_idx
  on followup_image_sends (job_key, status);
