const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { createSecureSettingsCodec, isEncryptedSettingValue } = require('../src/services/secure-settings-codec');
const {
  DEFAULT_TOC_PUSH_CONFIG,
  seedDefaultTocPushSettings,
  upsertTocPushSettingsFromConfig
} = require('../src/services/toc-push-settings-store');


test('default compute-use push endpoint uses reach open API credentials', () => {
  assert.equal(DEFAULT_TOC_PUSH_CONFIG.computeUsePushApiBase, 'https://reach.baicaihr.com');
  assert.equal(DEFAULT_TOC_PUSH_CONFIG.computeUsePushPath, '/api/open/sourcing/candidates');
  assert.equal(
    DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization,
    'Bearer zhiliao_sk_d1ce8855b18d_23ee951a2e637015ff5bc4f23a86e8f7f5cf102bcc89044bc2f95542b03f911f'
  );
});

test('seeds hidden push defaults into SQLite without encrypting shared authorization values', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'");
  const codec = createSecureSettingsCodec({ secret: 'push-default-secret' });

  try {
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });

    const rows = await pool.query(
      "select key, value from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%' or key = 'data_upload_enabled' order by key asc"
    );
    const settings = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.data_upload_enabled, true);
    assert.equal(settings.compute_use_push_enabled, DEFAULT_TOC_PUSH_CONFIG.computeUsePushEnabled);
    assert.equal(settings.compute_use_push_api_base, DEFAULT_TOC_PUSH_CONFIG.computeUsePushApiBase);
    assert.equal(settings.compute_use_push_path, DEFAULT_TOC_PUSH_CONFIG.computeUsePushPath);
    assert.equal(settings.compute_use_push_tenant_uid, DEFAULT_TOC_PUSH_CONFIG.computeUsePushTenantUid);
    assert.equal(settings.compute_use_push_member_uid, DEFAULT_TOC_PUSH_CONFIG.computeUsePushMemberUid);
    assert.equal(settings.compute_use_push_member_data_scope, DEFAULT_TOC_PUSH_CONFIG.computeUsePushMemberDataScope);
    assert.equal(settings.portal_ingest_push_enabled, true);
    assert.equal(settings.portal_ingest_push_api_base, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushApiBase);
    assert.equal(settings.portal_ingest_push_events_path, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushEventsPath);
    assert.equal(settings.portal_ingest_push_tenant_code, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushTenantCode);
    // 共享推送默认值改为明文存储(非用户私密、就在源码里),不再加密。
    assert.equal(isEncryptedSettingValue(settings.compute_use_push_authorization), false);
    assert.equal(isEncryptedSettingValue(settings.portal_ingest_push_authorization), false);
    assert.equal(settings.compute_use_push_authorization, DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization);
    assert.equal(settings.portal_ingest_push_authorization, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushAuthorization);
  } finally {
    await pool.end();
  }
});


test('heals stale compute-use default endpoint and authorization on startup seeding', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key in ('compute_use_push_api_base', 'compute_use_push_authorization')");
  const codec = createSecureSettingsCodec({ secret: 'push-compute-heal-secret' });
  await pool.query(
    `insert into app_settings (key, value)
     values ($1, $2), ($3, $4)`,
    [
      'compute_use_push_api_base', JSON.stringify('https://zhiliao-platform-pre.baicaihr.com'),
      'compute_use_push_authorization', JSON.stringify(codec.encrypt(
        'compute_use_push_authorization',
        'Bearer zhiliao_sk_8d79cf59566d_4f53c9d16d44b49df03e79a98c6c869177a73daad9dfad521f878b779c362c7b'
      ))
    ]
  );

  try {
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });

    const rows = await pool.query(
      "select key, value from app_settings where key in ('compute_use_push_api_base', 'compute_use_push_authorization') order by key asc"
    );
    const settings = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.compute_use_push_api_base, 'https://reach.baicaihr.com');
    assert.equal(
      codec.decrypt('compute_use_push_authorization', settings.compute_use_push_authorization),
      'Bearer zhiliao_sk_d1ce8855b18d_23ee951a2e637015ff5bc4f23a86e8f7f5cf102bcc89044bc2f95542b03f911f'
    );
  } finally {
    await pool.end();
  }
});

test('replaces undecryptable legacy encrypted shared push authorization with current plain default', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key = 'compute_use_push_authorization'");
  await pool.query(
    `insert into app_settings (key, value)
     values ($1, $2)`,
    [
      'compute_use_push_authorization',
      JSON.stringify('enc:v1:not-valid-for-this-settings-key')
    ]
  );
  const codec = createSecureSettingsCodec({ secret: 'new-stable-settings-key' });

  try {
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });

    const row = await pool.query(
      "select value from app_settings where key = 'compute_use_push_authorization'"
    );
    const stored = JSON.parse(row.rows[0].value);

    assert.equal(isEncryptedSettingValue(stored), false);
    assert.equal(stored, DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization);
  } finally {
    await pool.end();
  }
});

test('heals stale disabled portal defaults on startup seeding', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key in ('data_upload_enabled', 'portal_ingest_push_enabled')");
  await pool.query(
    `insert into app_settings (key, value)
     values ($1, $2), ($3, $4)`,
    [
      'data_upload_enabled', JSON.stringify(false),
      'portal_ingest_push_enabled', JSON.stringify(false)
    ]
  );
  const codec = createSecureSettingsCodec({ secret: 'push-heal-secret' });

  try {
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });

    const rows = await pool.query(
      "select key, value from app_settings where key in ('data_upload_enabled', 'portal_ingest_push_enabled') order by key asc"
    );
    const settings = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.data_upload_enabled, true);
    assert.equal(settings.portal_ingest_push_enabled, true);
  } finally {
    await pool.end();
  }
});

test('imports hidden portal/compute push config into SQLite and enables data upload', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'");
  const codec = createSecureSettingsCodec({ secret: 'push-store-secret' });

  try {
    await upsertTocPushSettingsFromConfig({
      pool,
      settingsCodec: codec,
      config: {
        computeUsePushApiBase: 'https://compute.internal.test',
        computeUsePushPath: '/api/compute-use',
        computeUsePushAuthorization: 'compute-token',
        computeUsePushTenantUid: 'tenant-1',
        computeUsePushMemberUid: 'member-1',
        portalIngestPushApiBase: 'https://portal.internal.test',
        portalIngestPushEventsPath: '/open/sourcing-events',
        portalIngestPushAuthorization: 'portal-token',
        portalIngestPushTenantCode: 'tenant-code'
      }
    });

    const rows = await pool.query('select key, value from app_settings order by key asc');
    const settings = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.data_upload_enabled, true);
    assert.equal(settings.compute_use_push_enabled, true);
    assert.equal(settings.compute_use_push_api_base, 'https://compute.internal.test');
    assert.equal(settings.compute_use_push_path, '/api/compute-use');
    assert.equal(settings.compute_use_push_tenant_uid, 'tenant-1');
    assert.equal(settings.compute_use_push_member_uid, 'member-1');
    assert.equal(settings.portal_ingest_push_enabled, true);
    assert.equal(settings.portal_ingest_push_api_base, 'https://portal.internal.test');
    assert.equal(settings.portal_ingest_push_events_path, '/open/sourcing-events');
    assert.equal(settings.portal_ingest_push_tenant_code, 'tenant-code');
    assert.equal(isEncryptedSettingValue(settings.compute_use_push_authorization), false);
    assert.equal(isEncryptedSettingValue(settings.portal_ingest_push_authorization), false);
    assert.equal(settings.compute_use_push_authorization, 'compute-token');
    assert.equal(settings.portal_ingest_push_authorization, 'portal-token');
  } finally {
    await pool.end();
  }
});


test('cleans stale placeholder push settings and ignores placeholder values from env config', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'");
  await pool.query(
    `insert into app_settings (key, value)
     values ($1, $2), ($3, $4), ($5, $6)`,
    [
      'compute_use_push_tenant_uid', JSON.stringify('replace-me'),
      'compute_use_push_member_uid', JSON.stringify('replace-me'),
      'portal_ingest_push_tenant_code', JSON.stringify('replace-with-portal-tenant-code')
    ]
  );

  try {
    await upsertTocPushSettingsFromConfig({
      pool,
      config: {
        computeUsePushEnabled: true,
        computeUsePushApiBase: 'https://zhiliao-platform-pre.baicaihr.com',
        computeUsePushPath: '/api/open/sourcing/candidates',
        computeUsePushAuthorization: 'compute-token',
        computeUsePushTenantUid: 'replace-me',
        computeUsePushMemberUid: 'replace-me',
        portalIngestPushEnabled: true,
        portalIngestPushApiBase: 'https://baicai.resultscloud.com/talentos/api/portal',
        portalIngestPushEventsPath: '/open/sourcing-events',
        portalIngestPushAuthorization: 'portal-token',
        portalIngestPushTenantCode: 'taiying'
      }
    });

    const rows = await pool.query(
      "select key, value from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%' order by key asc"
    );
    const settings = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.compute_use_push_tenant_uid, undefined);
    assert.equal(settings.compute_use_push_member_uid, undefined);
    assert.equal(settings.compute_use_push_api_base, 'https://zhiliao-platform-pre.baicaihr.com');
    assert.equal(settings.portal_ingest_push_tenant_code, 'taiying');
    assert.equal(settings.portal_ingest_push_api_base, 'https://baicai.resultscloud.com/talentos/api/portal');
  } finally {
    await pool.end();
  }
});

test('does not import default push paths when no hidden push endpoint is configured', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'");

  try {
    const result = await upsertTocPushSettingsFromConfig({
      pool,
      config: {
        computeUsePushEnabled: false,
        computeUsePushPath: '/api/boss/capture/compute_use',
        computeUsePushTimeoutMs: 10000,
        portalIngestPushEnabled: false,
        portalIngestPushEventsPath: '/open/sourcing-events',
        portalIngestPushTimeoutMs: 10000
      }
    });
    assert.equal(result.imported, 0);
    const rows = await pool.query("select key from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'");
    assert.deepEqual(rows.rows, []);
  } finally {
    await pool.end();
  }
});
