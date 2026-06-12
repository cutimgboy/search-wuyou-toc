const crypto = require('node:crypto');

const ENCRYPTED_SETTING_PREFIX = 'enc:v1:';
const SENSITIVE_SETTING_KEYS = new Set([
  'llm_api_key',
  'compute_use_push_authorization',
  'portal_ingest_push_authorization'
]);

function isSensitiveSettingKey(key) {
  const value = String(key || '');
  return value.startsWith('local_pin_') || SENSITIVE_SETTING_KEYS.has(value);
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
      if (!isSensitiveSettingKey(settingKey) || !isEncryptedSettingValue(value)) return value;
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
