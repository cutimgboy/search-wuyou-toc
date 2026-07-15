const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const {
  createSqlitePool,
  normalizeSqliteDatabasePath
} = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { DEFAULT_TOC_LLM_CONFIG, ensureTocSqliteSchema } = require('../src/db/toc-sqlite-schema');
const { DEFAULT_TOC_PUSH_CONFIG } = require('../src/services/toc-push-settings-store');

test('normalizeSqliteDatabasePath resolves app sqlite urls and memory databases', () => {
  assert.equal(normalizeSqliteDatabasePath('sqlite::memory:'), ':memory:');
  assert.equal(normalizeSqliteDatabasePath('sqlite:///tmp/search-boss.db'), '/tmp/search-boss.db');
  assert.equal(normalizeSqliteDatabasePath('sqlite:relative.db'), 'relative.db');
});

test('toC SQLite schema creates single-user BOSS automation tables', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureTocSqliteSchema(pool);

    const tables = await pool.query(`
      select name
      from sqlite_master
      where type = 'table'
        and name in (
          'app_settings',
          'system_config',
          'boss_accounts',
          'browser_instances',
          'account_risk_evidence',
          'jobs',
          'people',
          'job_candidates',
          'candidate_messages',
          'candidate_actions',
          'candidate_attachments',
          'resume_download_recoveries',
          'contact_recoveries',
          'sourcing_runs',
          'sourcing_run_events',
          'recruitment_plans',
          'plan_slots',
          'plan_slot_jobs',
          'plan_slot_runs',
          'boss_recruit_snapshots',
          'followup_image_sends'
        )
      order by name
    `);

    assert.deepEqual(
      tables.rows.map((row) => row.name),
      [
        'account_risk_evidence',
        'app_settings',
        'boss_accounts',
        'boss_recruit_snapshots',
        'browser_instances',
        'candidate_actions',
        'candidate_attachments',
        'candidate_messages',
        'contact_recoveries',
        'followup_image_sends',
        'job_candidates',
        'jobs',
        'people',
        'plan_slot_jobs',
        'plan_slot_runs',
        'plan_slots',
        'recruitment_plans',
        'resume_download_recoveries',
        'sourcing_run_events',
        'sourcing_runs',
        'system_config'
      ]
    );
  } finally {
    await pool.end();
  }
});


test('toC SQLite schema repairs historical downloaded attachments whose candidate projection is stale', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  try {
    await ensureTocSqliteSchema(pool);
    // 模拟旧版本在 attachment 提交后、candidate 投影前崩溃留下的分裂态。
    await pool.exec(`
      drop trigger candidate_attachment_downloaded_after_insert;
      drop trigger candidate_attachment_downloaded_after_update;
      insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name)
      values (1, 'boss:projection-backfill', 'projection-backfill-job', '投影回填岗位');
      insert into people (boss_account_id, boss_encrypt_geek_id, name) values (1, 'projection-backfill-geek', '投影回填候选');
      insert into job_candidates (job_id, person_id, lifecycle_status, resume_state)
      select j.id, p.id, 'resume_received', 'received'
        from jobs j, people p
       where j.job_key = 'boss:projection-backfill' and p.boss_encrypt_geek_id = 'projection-backfill-geek';
      insert into candidate_attachments (
        job_candidate_id, file_name, stored_path, status, downloaded_at, created_at
      )
      select jc.id, '历史.pdf', 'resumes/history.pdf', 'downloaded',
             '2026-07-14T04:00:00.000Z', '2026-07-04T03:00:00.000Z'
        from job_candidates jc
        join jobs j on j.id = jc.job_id
       where j.job_key = 'boss:projection-backfill';
    `);

    await ensureTocSqliteSchema(pool);

    const result = await pool.query(
      `select lifecycle_status, resume_state, resume_received_at, resume_downloaded_at, resume_path
         from job_candidates`
    );
    assert.deepEqual(result.rows[0], {
      lifecycle_status: 'resume_downloaded',
      resume_state: 'downloaded',
      resume_received_at: '2026-07-04T03:00:00.000Z',
      resume_downloaded_at: '2026-07-14T04:00:00.000Z',
      resume_path: 'resumes/history.pdf'
    });
  } finally {
    await pool.end();
  }
});

test('toC SQLite schema seeds hidden push defaults for first launch without enabling upload switch', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureTocSqliteSchema(pool);
    const result = await pool.query(
      `select key, value from app_settings
       where key like 'compute_use_push_%' or key like 'portal_ingest_push_%' or key = 'data_upload_enabled'
       order by key asc`
    );
    const settings = Object.fromEntries(result.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.data_upload_enabled, true);
    assert.equal(settings.compute_use_push_enabled, DEFAULT_TOC_PUSH_CONFIG.computeUsePushEnabled);
    assert.equal(settings.compute_use_push_api_base, DEFAULT_TOC_PUSH_CONFIG.computeUsePushApiBase);
    assert.equal(settings.compute_use_push_path, DEFAULT_TOC_PUSH_CONFIG.computeUsePushPath);
    assert.equal(settings.compute_use_push_authorization, DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization);
    assert.equal(settings.compute_use_push_tenant_uid, DEFAULT_TOC_PUSH_CONFIG.computeUsePushTenantUid);
    assert.equal(settings.compute_use_push_member_uid, DEFAULT_TOC_PUSH_CONFIG.computeUsePushMemberUid);
    assert.equal(settings.compute_use_push_member_data_scope, DEFAULT_TOC_PUSH_CONFIG.computeUsePushMemberDataScope);
    assert.equal(settings.compute_use_push_timeout_ms, DEFAULT_TOC_PUSH_CONFIG.computeUsePushTimeoutMs);
    assert.equal(settings.portal_ingest_push_enabled, true);
    assert.equal(settings.portal_ingest_push_api_base, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushApiBase);
    assert.equal(settings.portal_ingest_push_events_path, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushEventsPath);
    assert.ok(settings.portal_ingest_push_authorization);
    assert.equal(settings.portal_ingest_push_tenant_code, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushTenantCode);
    assert.equal(settings.portal_ingest_push_timeout_ms, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushTimeoutMs);
  } finally {
    await pool.end();
  }
});

test('toC SQLite schema mirrors saved LLM app settings into runtime system_config', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureTocSqliteSchema(pool);
    await pool.query(
      `insert into app_settings (key, value)
       values
         ($1, $2),
         ($3, $4),
         ($5, $6)
       on conflict (key) do update
         set value = excluded.value`,
      [
        'llm_base_url',
        JSON.stringify('https://saved-llm.example.com/v1'),
        'llm_api_key',
        JSON.stringify('sk-saved'),
        'llm_model',
        JSON.stringify('deepseek-chat')
      ]
    );

    await ensureTocSqliteSchema(pool);
    const result = await pool.query(
      'select key, value from system_config where key like $1 order by key asc',
      ['llm_%']
    );

    assert.deepEqual(result.rows, [
      { key: 'llm_api_base', value: 'https://saved-llm.example.com/v1' },
      { key: 'llm_api_key', value: 'sk-saved' },
      { key: 'llm_model', value: 'deepseek-chat' }
    ]);
  } finally {
    await pool.end();
  }
});

test('toC SQLite schema seeds default Doubao ARK LLM config for first launch', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureTocSqliteSchema(pool);
    const settings = await pool.query(
      "select key, value from app_settings where key in ('llm_base_url','llm_api_key','llm_model') order by key asc"
    );
    assert.deepEqual(settings.rows, [
      { key: 'llm_api_key', value: JSON.stringify(DEFAULT_TOC_LLM_CONFIG.apiKey) },
      { key: 'llm_base_url', value: JSON.stringify(DEFAULT_TOC_LLM_CONFIG.apiBase) },
      { key: 'llm_model', value: JSON.stringify(DEFAULT_TOC_LLM_CONFIG.model) }
    ]);

    const runtime = await pool.query(
      'select key, value from system_config where key like $1 order by key asc',
      ['llm_%']
    );
    assert.deepEqual(runtime.rows, [
      { key: 'llm_api_base', value: DEFAULT_TOC_LLM_CONFIG.apiBase },
      { key: 'llm_api_key', value: DEFAULT_TOC_LLM_CONFIG.apiKey },
      { key: 'llm_model', value: DEFAULT_TOC_LLM_CONFIG.model }
    ]);
  } finally {
    await pool.end();
  }
});

test('toC SQLite schema defaults and migrates browser CDP endpoint to port 9223', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureTocSqliteSchema(pool);
    let browser = await pool.query('select cdp_endpoint from browser_instances where id = 1');
    assert.equal(browser.rows[0].cdp_endpoint, 'http://127.0.0.1:9223');

    await pool.query(
      `update browser_instances
          set cdp_endpoint = $1
        where id = 1`,
      ['http://127.0.0.1:9222']
    );
    await ensureTocSqliteSchema(pool);

    browser = await pool.query('select cdp_endpoint from browser_instances where id = 1');
    assert.equal(browser.rows[0].cdp_endpoint, 'http://127.0.0.1:9223');
  } finally {
    await pool.end();
  }
});

test('toC SQLite pool supports parameterized JSON writes for core job data', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureTocSqliteSchema(pool);
    await pool.query(
      `
        insert into jobs (
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          recommend_filters,
          tag_filters,
          ai_filter_config
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8)
      `,
      [
        'boss:job-1',
        'job-1',
        'Node.js 工程师',
        '上海',
        '20-35K',
        { city: ['上海'] },
        { exclude_age_above: 45 },
        { enabled: false }
      ]
    );

    const result = await pool.query(
      `
        select
          job_key,
          job_name,
          json_extract(recommend_filters, '$.city[0]') as filter_city,
          json_extract(tag_filters, '$.exclude_age_above') as max_age,
          json_extract(ai_filter_config, '$.enabled') as ai_enabled
        from jobs
        where boss_encrypt_job_id = $1
      `,
      ['job-1']
    );

    assert.deepEqual(result.rows, [
      {
        job_key: 'boss:job-1',
        job_name: 'Node.js 工程师',
        filter_city: '上海',
        max_age: 45,
        ai_enabled: 0
      }
    ]);
  } finally {
    await pool.end();
  }
});

test('ensureDatabaseSchema delegates to the toC SQLite schema for sqlite pools', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureDatabaseSchema(pool);
    const result = await pool.query(`
      select count(*) as count
      from sqlite_master
      where type = 'table'
        and name in ('jobs', 'boss_accounts', 'browser_instances', 'app_settings')
    `);

    assert.equal(result.rows[0].count, 4);
  } finally {
    await pool.end();
  }
});

test('toC SQLite schema indexes run event candidate lookup for source type derivation', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureDatabaseSchema(pool);
    const result = await pool.query(`
      select sql
      from sqlite_master
      where type = 'index'
        and name = 'sourcing_run_events_candidate_lookup_idx'
    `);

    assert.equal(result.rows.length, 1);
    assert.match(result.rows[0].sql, /json_extract\(payload, '\$\.bossEncryptGeekId'\)/);
    assert.match(result.rows[0].sql, /json_extract\(payload, '\$\.jobKey'\)/);
  } finally {
    await pool.end();
  }
});

test('Express app can boot against a toC SQLite pool without PgStore', async () => {
  const pool = createSqlitePool('sqlite::memory:');

  try {
    await ensureDatabaseSchema(pool);
    const app = createApp({
      pool,
      config: {
        bossCdpEndpoint: 'http://127.0.0.1:9223',
        selfUpgradeEnabled: false,
        loginSecurity: { ipRateLimitDisabled: true }
      },
      services: {
      }
    });

    const health = await request(app).get('/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');
  } finally {
    await pool.end();
  }
});

test('toC SQLite schema encrypts seeded LLM secrets when an Electron settings key is available', async () => {
  const { isEncryptedSettingValue, createSecureSettingsCodec } = require('../src/services/secure-settings-codec');
  const pool = createSqlitePool('sqlite::memory:');
  const previous = process.env.TOC_SETTINGS_ENCRYPTION_KEY;
  process.env.TOC_SETTINGS_ENCRYPTION_KEY = 'electron-local-secret';

  try {
    await ensureTocSqliteSchema(pool);
    const settings = await pool.query("select value from app_settings where key = 'llm_api_key'");
    const runtime = await pool.query("select value from system_config where key = 'llm_api_key'");
    const appStored = JSON.parse(settings.rows[0].value);
    assert.equal(isEncryptedSettingValue(appStored), true);
    assert.equal(isEncryptedSettingValue(runtime.rows[0].value), true);
    assert.doesNotMatch(settings.rows[0].value, new RegExp(DEFAULT_TOC_LLM_CONFIG.apiKey));
    assert.doesNotMatch(runtime.rows[0].value, new RegExp(DEFAULT_TOC_LLM_CONFIG.apiKey));
    const codec = createSecureSettingsCodec({ secret: 'electron-local-secret' });
    assert.equal(codec.decrypt('llm_api_key', appStored), DEFAULT_TOC_LLM_CONFIG.apiKey);
    assert.equal(codec.decrypt('llm_api_key', runtime.rows[0].value), DEFAULT_TOC_LLM_CONFIG.apiKey);
  } finally {
    if (previous === undefined) delete process.env.TOC_SETTINGS_ENCRYPTION_KEY;
    else process.env.TOC_SETTINGS_ENCRYPTION_KEY = previous;
    await pool.end();
  }
});
