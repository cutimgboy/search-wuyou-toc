const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { createSecureSettingsCodec } = require('../src/services/secure-settings-codec');
const { decodeSettingValue } = require('../src/services/app-settings-store');

// 回归:加密密钥轮换(典型诱因:macOS safeStorage 因代码签名身份变化解不开 settings-key.safe →
// ensureSettingsEncryptionKey 换了新密钥)后,存量加密配置无法解密。后端启动期解密【必须降级为
// "未配置"而非抛错】,否则 start() 在 app.listen() 之前 reject → 后端崩 → Electron 等不到
// /health 超时退出 → 用户"装完打不开"。

test('decodeSettingValue 在密钥不匹配解密失败时降级为 null(不抛)', () => {
  const codecA = createSecureSettingsCodec({ secret: 'KEY_A' });
  const codecB = createSecureSettingsCodec({ secret: 'KEY_B_DIFFERENT' });
  const storedWithA = JSON.stringify(codecA.encrypt('compute_use_push_authorization', 'Bearer real-AAA'));

  // 用错误密钥(B)解 A 的密文:不抛、返回 null(按未配置处理)
  assert.equal(decodeSettingValue('compute_use_push_authorization', storedWithA, codecB), null);

  // 同密钥仍能正常解密(降级不影响正常路径)
  assert.equal(decodeSettingValue('compute_use_push_authorization', storedWithA, codecA), 'Bearer real-AAA');
});

test('ensureDatabaseSchema 在存量加密配置无法解密时不崩溃(密钥轮换降级)', async () => {
  const prev = process.env.TOC_SETTINGS_ENCRYPTION_KEY;
  const pool = createSqlitePool('sqlite::memory:');
  try {
    process.env.TOC_SETTINGS_ENCRYPTION_KEY = 'KEY_B_DIFFERENT';
    await ensureDatabaseSchema(pool); // 建表 + 默认 seed(用 KEY_B)

    // 写入用【旧密钥 A】加密的 llm_api_key,模拟密钥轮换后的存量密文
    const codecA = createSecureSettingsCodec({ secret: 'KEY_A' });
    const encWithA = JSON.stringify(codecA.encrypt('llm_api_key', 'sk-old-AAA'));
    await pool.query('update app_settings set value = $2 where key = $1', ['llm_api_key', encWithA]);

    // 再次跑 schema 初始化:seedDefaultTocLlmConfig 读 A 的密文(用 B 解)→ 必须降级、不抛
    await assert.doesNotReject(() => ensureDatabaseSchema(pool));
  } finally {
    if (prev === undefined) delete process.env.TOC_SETTINGS_ENCRYPTION_KEY;
    else process.env.TOC_SETTINGS_ENCRYPTION_KEY = prev;
    await pool.end();
  }
});
