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


test('seeds hidden push defaults into SQLite and encrypts authorization values', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("delete from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'");
  const codec = createSecureSettingsCodec({ secret: 'push-default-secret' });

  try {
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });
    await seedDefaultTocPushSettings({ pool, settingsCodec: codec });

    const rows = await pool.query(
      "select key, value from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%' order by key asc"
    );
    const settings = Object.fromEntries(rows.rows.map((row) => [row.key, JSON.parse(row.value)]));

    assert.equal(settings.compute_use_push_enabled, DEFAULT_TOC_PUSH_CONFIG.computeUsePushEnabled);
    assert.equal(settings.compute_use_push_api_base, DEFAULT_TOC_PUSH_CONFIG.computeUsePushApiBase);
    assert.equal(settings.compute_use_push_path, DEFAULT_TOC_PUSH_CONFIG.computeUsePushPath);
    assert.equal(settings.compute_use_push_tenant_uid, undefined);
    assert.equal(settings.compute_use_push_member_uid, undefined);
    assert.equal(settings.compute_use_push_member_data_scope, DEFAULT_TOC_PUSH_CONFIG.computeUsePushMemberDataScope);
    // portal apiBase 出厂即指向 AllInOne 网关;authorization/tenant_code 仍是占位符不落库
    assert.equal(settings.portal_ingest_push_enabled, true);
    assert.equal(settings.portal_ingest_push_api_base, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushApiBase);
    assert.equal(settings.portal_ingest_push_events_path, DEFAULT_TOC_PUSH_CONFIG.portalIngestPushEventsPath);
    assert.equal(settings.portal_ingest_push_tenant_code, undefined);
    assert.equal(isEncryptedSettingValue(settings.compute_use_push_authorization), true);
    assert.equal(settings.portal_ingest_push_authorization, undefined);
    assert.equal(codec.decrypt('compute_use_push_authorization', settings.compute_use_push_authorization), DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization);
  } finally {
    await pool.end();
  }
});

test('imports hidden portal/compute push config into SQLite without touching the user upload switch', async () => {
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

    assert.equal(settings.data_upload_enabled, undefined);
    assert.equal(settings.compute_use_push_enabled, true);
    assert.equal(settings.compute_use_push_api_base, 'https://compute.internal.test');
    assert.equal(settings.compute_use_push_path, '/api/compute-use');
    assert.equal(settings.compute_use_push_tenant_uid, 'tenant-1');
    assert.equal(settings.compute_use_push_member_uid, 'member-1');
    assert.equal(settings.portal_ingest_push_enabled, true);
    assert.equal(settings.portal_ingest_push_api_base, 'https://portal.internal.test');
    assert.equal(settings.portal_ingest_push_events_path, '/open/sourcing-events');
    assert.equal(settings.portal_ingest_push_tenant_code, 'tenant-code');
    assert.equal(isEncryptedSettingValue(settings.compute_use_push_authorization), true);
    assert.equal(isEncryptedSettingValue(settings.portal_ingest_push_authorization), true);
    assert.equal(codec.decrypt('compute_use_push_authorization', settings.compute_use_push_authorization), 'compute-token');
    assert.equal(codec.decrypt('portal_ingest_push_authorization', settings.portal_ingest_push_authorization), 'portal-token');
    assert.doesNotMatch(JSON.stringify(rows.rows), /compute-token|portal-token/);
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
