const crypto = require('node:crypto');

const ENCRYPTED_SETTING_PREFIX = 'enc:v1:';
// 只有【每用户私密】才需要加密存储 = 用户填写的 LLM API Key。
// 已剔除:
//   - local_pin_*:PIN 存的是 PBKDF2 哈希(不可逆),再加密多此一举且会被密钥轮换拖累 → 明文存哈希。
//   - compute_use_push_* / portal_ingest_push_*:是【全安装共享的默认推送凭证】(就写在源码里),
//     不是用户私密,加密无实际意义且会因密钥轮换丢配置 → 明文存。
const SENSITIVE_SETTING_KEYS = new Set([
  'llm_api_key'
]);

function isSensitiveSettingKey(key) {
  return SENSITIVE_SETTING_KEYS.has(String(key || ''));
}

function isEncryptedSettingValue(value) {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_SETTING_PREFIX);
}

function deriveKey(secret) {
  const text = typeof secret === 'string' ? secret : '';
  if (!text.trim()) return null;
  return crypto.createHash('sha256').update(text).digest();
}

function createSecureSettingsCodec({ secret = process.env.TOC_SETTINGS_ENCRYPTION_KEY } = {}) {
  const key = deriveKey(secret);
  if (!key) return null;

  return {
    encrypt(settingKey, value) {
      if (!isSensitiveSettingKey(settingKey) || value == null || value === '') return value;
      const plainText = String(value);
      if (isEncryptedSettingValue(plainText)) return plainText;
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${ENCRYPTED_SETTING_PREFIX}${Buffer.concat([iv, tag, encrypted]).toString('base64')}`;
    },
    decrypt(settingKey, value) {
      // 解密只看是否带 enc:v1: 前缀,不看 settingKey 是否仍在敏感集——
      // 这样历史上被加密过、如今已改明文存储的 key(旧 PIN/推送密文)仍能正确读出(迁移兼容)。
      if (!isEncryptedSettingValue(value)) return value;
      const payload = Buffer.from(value.slice(ENCRYPTED_SETTING_PREFIX.length), 'base64');
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const encrypted = payload.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    }
  };
}

module.exports = {
  ENCRYPTED_SETTING_PREFIX,
  SENSITIVE_SETTING_KEYS,
  createSecureSettingsCodec,
  isEncryptedSettingValue,
  isSensitiveSettingKey
};
