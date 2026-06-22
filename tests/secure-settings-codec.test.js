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

test('只有用户私密 llm_api_key 算敏感需加密;共享推送默认值与 PIN 哈希不再加密', () => {
  // 用户私密:加密
  assert.equal(isSensitiveSettingKey('llm_api_key'), true);
  // 共享推送默认值(源码内置,非用户私密):不加密
  assert.equal(isSensitiveSettingKey('compute_use_push_authorization'), false);
  assert.equal(isSensitiveSettingKey('portal_ingest_push_authorization'), false);
  // PIN 是 PBKDF2 哈希(不可逆):不再二次加密
  assert.equal(isSensitiveSettingKey('local_pin_hash'), false);
  assert.equal(isSensitiveSettingKey('data_upload_enabled'), false);
});

test('decrypt 仍兼容历史密文:已改明文存储的 key 的旧密文仍能解出(迁移)', () => {
  const codec = createSecureSettingsCodec({ secret: 'local-machine-secret' });
  // 模拟历史:用旧版(把 push 当敏感)加密出的密文,手工构造 enc:v1: 值
  const legacy = codec.encrypt('llm_api_key', 'Bearer legacy-token'); // 借 llm_api_key 产出真实 enc:v1: 密文
  assert.equal(isEncryptedSettingValue(legacy), true);
  // 即便 settingKey 现在已非敏感,只要带 enc:v1: 前缀就照样解密
  assert.equal(codec.decrypt('compute_use_push_authorization', legacy), 'Bearer legacy-token');
});
