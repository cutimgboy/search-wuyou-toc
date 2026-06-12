const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createSecureSettingsCodec,
  isEncryptedSettingValue,
  isSensitiveSettingKey
} = require('../src/services/secure-settings-codec');

test('secure settings codec encrypts and decrypts sensitive app settings', () => {
  const codec = createSecureSettingsCodec({ secret: 'local-machine-secret' });
  const encrypted = codec.encrypt('llm_api_key', 'sk-secret');

  assert.notEqual(encrypted, 'sk-secret');
  assert.equal(isEncryptedSettingValue(encrypted), true);
  assert.equal(codec.decrypt('llm_api_key', encrypted), 'sk-secret');
  assert.equal(codec.encrypt('nickname', '本机用户'), '本机用户');
  assert.equal(codec.decrypt('nickname', '本机用户'), '本机用户');
});

test('push upload authorization settings are treated as sensitive secrets', () => {
  assert.equal(isSensitiveSettingKey('llm_api_key'), true);
  assert.equal(isSensitiveSettingKey('compute_use_push_authorization'), true);
  assert.equal(isSensitiveSettingKey('portal_ingest_push_authorization'), true);
  assert.equal(isSensitiveSettingKey('data_upload_enabled'), false);
});
