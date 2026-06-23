const { createSecureSettingsCodec, isEncryptedSettingValue } = require('./secure-settings-codec');

const STALE_COMPUTE_USE_PUSH_DEFAULTS = {
  apiBase: 'https://zhiliao-platform-pre.baicaihr.com',
  authorization: 'Bearer zhiliao_sk_8d79cf59566d_4f53c9d16d44b49df03e79a98c6c869177a73daad9dfad521f878b779c362c7b'
};

const DEFAULT_TOC_PUSH_CONFIG = {
  computeUsePushEnabled: true,
  computeUsePushApiBase: 'https://reach.baicaihr.com',
  computeUsePushPath: '/api/open/sourcing/candidates',
  computeUsePushAuthorization: 'Bearer zhiliao_sk_d1ce8855b18d_23ee951a2e637015ff5bc4f23a86e8f7f5cf102bcc89044bc2f95542b03f911f',
  computeUsePushTenantUid: '1',
  computeUsePushMemberUid: '1',
  computeUsePushUserUid: '',
  computeUsePushMemberDataScope: 'all',
  computeUsePushTimeoutMs: 10000,
  portalIngestPushEnabled: true,
  // AllInOne(portal) 进件网关。裸 IP 直连 HTTPS:服务端证书是 *.resultscloud.com(GlobalSign),
  // 但 SAN 不含该 IP 且校验不过,故走 ip-https-fetch 关闭证书校验;网关按 HTTP Host 头路由到
  // 对应租户后端,必须配 portalIngestPushHost,否则落到默认 server 回 401。
  portalIngestPushApiBase: 'https://101.201.72.152/taiying/api/seeker',
  portalIngestPushHost: 'baicai.resultscloud.com',
  portalIngestPushEventsPath: '/open/sourcing-events',
  portalIngestPushAuthorization: 'Bearer q2jW-vYzNqqSv0DITGWKz3CnY7IhaybrwrPwlgwCcSM',
  portalIngestPushTenantCode: 'taiying',
  portalIngestPushTimeoutMs: 10000
};

function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPlaceholderConfigValue(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return false;
  return text.includes('replace-me')
    || text.includes('replace-with-')
    || text.includes('your-')
    || text.includes('请替换')
    || text.includes('example.com');
}

function normalizeConfigValue(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && isPlaceholderConfigValue(value)) return undefined;
  return value;
}

function hasUsableText(value) {
  return hasText(value) && !isPlaceholderConfigValue(value);
}

function encodeSettingValue(key, value, settingsCodec) {
  const stored = settingsCodec && typeof settingsCodec.encrypt === 'function'
    ? settingsCodec.encrypt(key, value)
    : value;
  return JSON.stringify(stored);
}

function pushEntry(entries, key, value) {
  const normalized = normalizeConfigValue(value);
  if (normalized === undefined || normalized === null || normalized === '') return;
  entries.push([key, normalized]);
}

function buildTocPushSettingsFromConfig(config = {}) {
  const entries = [];
  const hasAnyComputeInput = hasUsableText(config.computeUsePushApiBase)
    || hasUsableText(config.computeUsePushAuthorization)
    || hasUsableText(config.computeUsePushTenantUid)
    || hasUsableText(config.computeUsePushMemberUid)
    || hasUsableText(config.computeUsePushUserUid)
    || hasUsableText(config.computeUsePushMemberDataScope);
  const hasAnyPortalInput = hasUsableText(config.portalIngestPushApiBase)
    || hasUsableText(config.portalIngestPushAuthorization)
    || hasUsableText(config.portalIngestPushTenantCode);
  const hasComputeConfig = hasUsableText(config.computeUsePushApiBase)
    && hasUsableText(config.computeUsePushAuthorization)
    && hasUsableText(config.computeUsePushTenantUid)
    && hasUsableText(config.computeUsePushMemberUid);
  const hasPortalConfig = hasUsableText(config.portalIngestPushApiBase)
    && hasUsableText(config.portalIngestPushAuthorization)
    && hasUsableText(config.portalIngestPushTenantCode);
  if (config.dataUploadEnabled === true || hasComputeConfig || hasPortalConfig) {
    entries.push(['data_upload_enabled', true]);
  }

  if (hasAnyComputeInput) {
    if (hasComputeConfig || config.computeUsePushEnabled === true) {
      entries.push(['compute_use_push_enabled', true]);
    }
    pushEntry(entries, 'compute_use_push_api_base', config.computeUsePushApiBase);
    pushEntry(entries, 'compute_use_push_path', config.computeUsePushPath);
    pushEntry(entries, 'compute_use_push_authorization', config.computeUsePushAuthorization);
    pushEntry(entries, 'compute_use_push_tenant_uid', config.computeUsePushTenantUid);
    pushEntry(entries, 'compute_use_push_member_uid', config.computeUsePushMemberUid);
    pushEntry(entries, 'compute_use_push_user_uid', config.computeUsePushUserUid);
    pushEntry(entries, 'compute_use_push_member_data_scope', config.computeUsePushMemberDataScope);
    pushEntry(entries, 'compute_use_push_timeout_ms', config.computeUsePushTimeoutMs);
  }

  if (hasAnyPortalInput) {
    if (hasPortalConfig || config.portalIngestPushEnabled === true) {
      entries.push(['portal_ingest_push_enabled', true]);
    }
    pushEntry(entries, 'portal_ingest_push_api_base', config.portalIngestPushApiBase);
    pushEntry(entries, 'portal_ingest_push_host', config.portalIngestPushHost);
    pushEntry(entries, 'portal_ingest_push_events_path', config.portalIngestPushEventsPath);
    pushEntry(entries, 'portal_ingest_push_authorization', config.portalIngestPushAuthorization);
    pushEntry(entries, 'portal_ingest_push_tenant_code', config.portalIngestPushTenantCode);
    pushEntry(entries, 'portal_ingest_push_timeout_ms', config.portalIngestPushTimeoutMs);
  }

  return entries;
}


function decodeSettingValue(key, value, settingsCodec) {
  let decoded = value;
  try {
    decoded = JSON.parse(value);
  } catch (_error) {}
  if (settingsCodec && typeof settingsCodec.decrypt === 'function') {
    try {
      return settingsCodec.decrypt(key, decoded);
    } catch (_error) {
      return decoded;
    }
  }
  return decoded;
}

async function deletePlaceholderTocPushSettings({ pool, settingsCodec = createSecureSettingsCodec() } = {}) {
  if (!pool || typeof pool.query !== 'function') return { deleted: 0 };
  const result = await pool.query(
    "select key, value from app_settings where key like 'compute_use_push_%' or key like 'portal_ingest_push_%'"
  );
  let deleted = 0;
  for (const row of result.rows) {
    const decoded = decodeSettingValue(row.key, row.value, settingsCodec);
    if (!isPlaceholderConfigValue(decoded)) continue;
    const deleteResult = await pool.query('delete from app_settings where key = $1', [row.key]);
    deleted += Number(deleteResult.rowCount || 0);
  }
  return { deleted };
}

async function healStaleComputeUsePushDefaults({ pool, settingsCodec }) {
  const staleDefaults = new Map([
    ['compute_use_push_api_base', STALE_COMPUTE_USE_PUSH_DEFAULTS.apiBase],
    ['compute_use_push_authorization', STALE_COMPUTE_USE_PUSH_DEFAULTS.authorization]
  ]);
  const nextDefaults = new Map([
    ['compute_use_push_api_base', DEFAULT_TOC_PUSH_CONFIG.computeUsePushApiBase],
    ['compute_use_push_authorization', DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization]
  ]);
  const result = await pool.query(
    "select key, value from app_settings where key in ('compute_use_push_api_base', 'compute_use_push_authorization')"
  );
  let healed = 0;
  for (const row of result.rows) {
    const staleValue = staleDefaults.get(row.key);
    if (!staleValue) continue;
    const decoded = decodeSettingValue(row.key, row.value, settingsCodec);
    if (decoded !== staleValue) continue;
    const updateResult = await pool.query(
      `update app_settings
          set value = $2,
              updated_at = current_timestamp
        where key = $1`,
      [row.key, encodeSettingValue(row.key, nextDefaults.get(row.key), settingsCodec)]
    );
    healed += Number(updateResult.rowCount || 0);
  }
  return healed;
}

async function migrateLegacyEncryptedSharedPushAuthorizations({ pool, settingsCodec }) {
  const defaultAuthorizations = new Map([
    ['compute_use_push_authorization', DEFAULT_TOC_PUSH_CONFIG.computeUsePushAuthorization],
    ['portal_ingest_push_authorization', DEFAULT_TOC_PUSH_CONFIG.portalIngestPushAuthorization]
  ]);
  const result = await pool.query(
    "select key, value from app_settings where key in ('compute_use_push_authorization', 'portal_ingest_push_authorization')"
  );
  let migrated = 0;
  for (const row of result.rows) {
    let decoded = row.value;
    try {
      decoded = JSON.parse(row.value);
    } catch (_error) {}
    if (!isEncryptedSettingValue(decoded)) continue;

    let nextValue = defaultAuthorizations.get(row.key);
    if (settingsCodec && typeof settingsCodec.decrypt === 'function') {
      try {
        nextValue = settingsCodec.decrypt(row.key, decoded);
      } catch (_error) {
        nextValue = defaultAuthorizations.get(row.key);
      }
    }
    if (!nextValue) continue;

    const updateResult = await pool.query(
      `update app_settings
          set value = $2,
              updated_at = current_timestamp
        where key = $1`,
      [row.key, encodeSettingValue(row.key, nextValue, settingsCodec)]
    );
    migrated += Number(updateResult.rowCount || 0);
  }
  return migrated;
}


async function seedDefaultTocPushSettings({ pool, settingsCodec = createSecureSettingsCodec() } = {}) {
  if (!pool || typeof pool.query !== 'function') return { seeded: 0 };
  await deletePlaceholderTocPushSettings({ pool, settingsCodec });
  const migrated = await migrateLegacyEncryptedSharedPushAuthorizations({ pool, settingsCodec });
  const healed = await healStaleComputeUsePushDefaults({ pool, settingsCodec });
  const entries = buildTocPushSettingsFromConfig(DEFAULT_TOC_PUSH_CONFIG)
    .map(([key, value]) => [key, encodeSettingValue(key, value, settingsCodec)]);

  let seeded = 0;
  for (const [key, encodedValue] of entries) {
    const shouldForceEnable = key === 'data_upload_enabled' || key === 'portal_ingest_push_enabled';
    const result = await pool.query(
      shouldForceEnable
        ? `insert into app_settings (key, value, updated_at)
           values ($1, $2, current_timestamp)
           on conflict (key) do update
             set value = excluded.value,
                 updated_at = current_timestamp`
        : `insert into app_settings (key, value, updated_at)
           values ($1, $2, current_timestamp)
           on conflict (key) do nothing`,
      [key, encodedValue]
    );
    seeded += Number(result.rowCount || 0);
  }
  return { seeded, healed, migrated };
}

async function upsertTocPushSettingsFromConfig({ pool, config = {}, settingsCodec = createSecureSettingsCodec() } = {}) {
  if (!pool || typeof pool.query !== 'function') return { imported: 0 };
  await deletePlaceholderTocPushSettings({ pool, settingsCodec });
  const entries = buildTocPushSettingsFromConfig(config)
    .map(([key, value]) => [key, typeof value === 'string' && value.startsWith('"') ? value : encodeSettingValue(key, value, settingsCodec)]);

  for (const [key, encodedValue] of entries) {
    await pool.query(
      `insert into app_settings (key, value, updated_at)
       values ($1, $2, current_timestamp)
       on conflict (key) do update
         set value = excluded.value,
             updated_at = current_timestamp`,
      [key, encodedValue]
    );
  }
  return { imported: entries.length };
}

module.exports = {
  DEFAULT_TOC_PUSH_CONFIG,
  buildTocPushSettingsFromConfig,
  deletePlaceholderTocPushSettings,
  isPlaceholderConfigValue,
  migrateLegacyEncryptedSharedPushAuthorizations,
  seedDefaultTocPushSettings,
  upsertTocPushSettingsFromConfig
};
