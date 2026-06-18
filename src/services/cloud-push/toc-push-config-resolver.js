// 云端事件回传配置的单一事实源解析(P3 从 server.js 收口)。
// 语义保持不变:SQLite app_settings 为唯一事实源、env(config)作回退默认;
// 三段开关 enabled = data_upload_enabled(总闸) && perServiceEnabled;
// 仅 *_authorization 经 secure-settings-codec 加解密(由 decodeSettingValue 处理)。
const { isSqlitePool } = require('../../db/sqlite-pool');
const { decodeSettingValue } = require('../app-settings-store');

// 两套 push 服务在 SQLite app_settings 里的全部配置 key(唯一事实源)。
const TOC_PUSH_SETTING_KEYS = [
  'data_upload_enabled',
  'compute_use_push_enabled',
  'compute_use_push_api_base',
  'compute_use_push_path',
  'compute_use_push_authorization',
  'compute_use_push_tenant_uid',
  'compute_use_push_member_uid',
  'compute_use_push_user_uid',
  'compute_use_push_member_data_scope',
  'compute_use_push_timeout_ms',
  'portal_ingest_push_enabled',
  'portal_ingest_push_api_base',
  'portal_ingest_push_host',
  'portal_ingest_push_events_path',
  'portal_ingest_push_authorization',
  'portal_ingest_push_tenant_code',
  'portal_ingest_push_timeout_ms'
];

function normalizeDbBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function normalizeDbNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

// 读取 SQLite 里保存的全部 push 配置(已解密),非 SQLite 模式返回空对象。
async function loadTocPushSettings({ pool, settingsCodec = null } = {}) {
  if (!isSqlitePool(pool)) return {};
  const keys = TOC_PUSH_SETTING_KEYS;
  const result = await pool.query(
    `select key, value from app_settings where key in (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    keys
  );
  return Object.fromEntries(
    result.rows.map((row) => [row.key, decodeSettingValue(row.key, row.value, settingsCodec)])
  );
}

// 把"SQLite saved || env config"合并后的配置应用到两个 push 服务(热重载)。
// 总闸 data_upload_enabled 关时,两个服务的 enabled 都被强制为 false。
async function reloadTocPushSettings({
  pool,
  config = {},
  settingsCodec = null,
  computeUsePushService,
  portalIngestPushService
} = {}) {
  if (!isSqlitePool(pool)) return;
  const saved = await loadTocPushSettings({ pool, settingsCodec });
  const uploadEnabled = normalizeDbBoolean(saved.data_upload_enabled, false);
  computeUsePushService.configure({
    enabled: uploadEnabled && normalizeDbBoolean(saved.compute_use_push_enabled, config.computeUsePushEnabled),
    apiBase: saved.compute_use_push_api_base || config.computeUsePushApiBase,
    path: saved.compute_use_push_path || config.computeUsePushPath,
    authorization: saved.compute_use_push_authorization || config.computeUsePushAuthorization,
    tenantUid: saved.compute_use_push_tenant_uid || config.computeUsePushTenantUid,
    memberUid: saved.compute_use_push_member_uid || config.computeUsePushMemberUid,
    userUid: saved.compute_use_push_user_uid || config.computeUsePushUserUid,
    memberDataScope: saved.compute_use_push_member_data_scope || config.computeUsePushMemberDataScope,
    timeoutMs: normalizeDbNumber(saved.compute_use_push_timeout_ms, config.computeUsePushTimeoutMs)
  });
  portalIngestPushService.configure({
    enabled: uploadEnabled && normalizeDbBoolean(saved.portal_ingest_push_enabled, config.portalIngestPushEnabled),
    apiBase: saved.portal_ingest_push_api_base || config.portalIngestPushApiBase,
    eventsPath: saved.portal_ingest_push_events_path || config.portalIngestPushEventsPath,
    authorization: saved.portal_ingest_push_authorization || config.portalIngestPushAuthorization,
    tenantCode: saved.portal_ingest_push_tenant_code || config.portalIngestPushTenantCode,
    host: saved.portal_ingest_push_host || config.portalIngestPushHost,
    timeoutMs: normalizeDbNumber(saved.portal_ingest_push_timeout_ms, config.portalIngestPushTimeoutMs)
  });
}

module.exports = {
  TOC_PUSH_SETTING_KEYS,
  normalizeDbBoolean,
  normalizeDbNumber,
  loadTocPushSettings,
  reloadTocPushSettings
};
