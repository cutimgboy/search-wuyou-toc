// app_settings / system_config 的读写与编解码层。
// 从 app.js 抽离(P2),保持函数签名与行为不变;敏感 key 经 secure-settings-codec 加解密。

function decodeAppSettings(rows = []) {
  const settings = {};
  for (const row of rows) {
    if (!row || !row.key) continue;
    try {
      settings[row.key] = row.value == null ? null : JSON.parse(row.value);
    } catch (_error) {
      settings[row.key] = row.value;
    }
  }
  return settings;
}

// "是否从公开设置 API 隐藏"是独立于"是否加密存储"的另一个维度:
// 历史本地解锁残留、推送配置/凭证、用户 LLM Key 都不应出现在 /api/toc/settings 等公开响应里,
// 无论它们在库里是明文还是密文。故这里用显式前缀/名单,不再复用 isSensitiveSettingKey
// (后者已收窄为仅 llm_api_key)。
function isHiddenAppSettingKey(key) {
  const value = String(key || '');
  return value.startsWith('local_pin_')
    || value.startsWith('compute_use_push_')
    || value.startsWith('portal_ingest_push_')
    || value.startsWith('candidate_source_cache_')
    || value === 'llm_api_key';
}

function decodePublicAppSettings(rows = []) {
  return Object.fromEntries(
    Object.entries(decodeAppSettings(rows))
      .filter(([key]) => !isHiddenAppSettingKey(key))
  );
}

function decodeSettingValue(key, value, settingsCodec) {
  let decoded = value;
  try {
    decoded = value == null ? null : JSON.parse(value);
  } catch (_error) {
    decoded = value;
  }
  if (settingsCodec && typeof settingsCodec.decrypt === 'function') {
    try {
      return settingsCodec.decrypt(key, decoded);
    } catch (error) {
      // 加密密钥轮换/损坏导致旧密文解不开时,降级为 null(未配置),
      // 避免启动期推送设置热重载抛错让后端崩溃、App 打不开。
      console.warn(`[settings] 无法解密 ${key}(密钥可能已变),按未配置处理: ${error.message}`);
      return null;
    }
  }
  return decoded;
}

function encodeSettingValue(key, value, settingsCodec) {
  const stored = settingsCodec && typeof settingsCodec.encrypt === 'function'
    ? settingsCodec.encrypt(key, value)
    : value;
  return JSON.stringify(stored);
}

function decodeRuntimeConfigValue(key, value, settingsCodec) {
  if (settingsCodec && typeof settingsCodec.decrypt === 'function') {
    return settingsCodec.decrypt(key, value);
  }
  return value;
}

function encodeRuntimeConfigValue(key, value, settingsCodec) {
  const normalized = value == null ? '' : String(value);
  if (settingsCodec && typeof settingsCodec.encrypt === 'function') {
    return settingsCodec.encrypt(key, normalized);
  }
  return normalized;
}

async function getAppSetting(pool, key, settingsCodec = null) {
  const result = await pool.query('select value from app_settings where key = $1 limit 1', [key]);
  if (!result.rows[0]) return null;
  return decodeSettingValue(key, result.rows[0].value, settingsCodec);
}

async function setAppSetting(pool, key, value, settingsCodec = null) {
  await pool.query(
    `insert into app_settings (key, value, updated_at)
     values ($1, $2, current_timestamp)
     on conflict (key) do update
       set value = excluded.value,
           updated_at = current_timestamp`,
    [key, encodeSettingValue(key, value, settingsCodec)]
  );
}

function mapTocRuntimeSetting(key, value) {
  const runtimeKeyMap = {
    llm_base_url: 'llm_api_base',
    llm_api_base: 'llm_api_base',
    llm_api_key: 'llm_api_key',
    llm_model: 'llm_model',
    compute_use_push_authorization: 'compute_use_push_authorization',
    portal_ingest_push_authorization: 'portal_ingest_push_authorization'
  };
  const runtimeKey = runtimeKeyMap[key];
  if (!runtimeKey) return null;
  const normalizedValue = typeof value === 'string' ? value.trim() : value;
  return { key: runtimeKey, value: normalizedValue };
}

async function setRuntimeConfig(pool, key, value, settingsCodec = null) {
  await pool.query(
    `insert into system_config (key, value, updated_at)
     values ($1, $2, current_timestamp)
     on conflict (key) do update
       set value = excluded.value,
           updated_at = current_timestamp`,
    [key, encodeRuntimeConfigValue(key, value, settingsCodec)]
  );
}

module.exports = {
  decodeAppSettings,
  isHiddenAppSettingKey,
  decodePublicAppSettings,
  decodeSettingValue,
  encodeSettingValue,
  decodeRuntimeConfigValue,
  encodeRuntimeConfigValue,
  getAppSetting,
  setAppSetting,
  mapTocRuntimeSetting,
  setRuntimeConfig
};
