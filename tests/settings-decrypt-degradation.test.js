const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { createSecureSettingsCodec } = require('../src/services/secure-settings-codec');
const { decodeSettingValue } = require('../src/services/app-settings-store');
const { ensureSettingsEncryptionKey } = require('../src/toc-app/electron-main');

// 回归:加密密钥轮换(典型诱因:macOS safeStorage 因代码签名身份变化解不开 settings-key.safe →
// ensureSettingsEncryptionKey 换了新密钥)后,存量加密配置无法解密。后端启动期解密【必须降级为
// "未配置"而非抛错】,否则 start() 在 app.listen() 之前 reject → 后端崩 → Electron 等不到
// /health 超时退出 → 用户"装完打不开"。

test('decodeSettingValue 在密钥不匹配解密失败时降级为 null(不抛)', () => {
  const codecA = createSecureSettingsCodec({ secret: 'KEY_A' });
  const codecB = createSecureSettingsCodec({ secret: 'KEY_B_DIFFERENT' });
  // llm_api_key 是唯一仍加密的用户私密项
  const storedWithA = JSON.stringify(codecA.encrypt('llm_api_key', 'sk-real-AAA'));

  // 用错误密钥(B)解 A 的密文:不抛、返回 null(按未配置处理)
  assert.equal(decodeSettingValue('llm_api_key', storedWithA, codecB), null);

  // 同密钥仍能正常解密(降级不影响正常路径)
  assert.equal(decodeSettingValue('llm_api_key', storedWithA, codecA), 'sk-real-AAA');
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

test('ensureSettingsEncryptionKey 跨重复调用返回稳定密钥(模拟重装/更新不丢)', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'toc-stable-key-'));
  // 首次:生成并落到明文 settings.key
  const k1 = await ensureSettingsEncryptionKey({ dataDir: tmp });
  // 再次(模拟下次启动/重装后 userData 仍在):必须返回同一把密钥
  const k2 = await ensureSettingsEncryptionKey({ dataDir: tmp });
  assert.ok(k1 && k1.length >= 32);
  assert.equal(k2, k1);
  const stored = await fsp.readFile(path.join(tmp, 'settings.key'), 'utf8');
  // 文件带 v1 版本前缀(防截断/污染被误当有效密钥)
  assert.equal(stored.trim(), `toc-settings-key:v1:${k1}`);
});

test('ensureSettingsEncryptionKey 从旧 safeStorage 密钥一次性迁移(保住存量加密配置)', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'toc-key-migrate-'));
  const oldKey = require('node:crypto').randomBytes(32).toString('base64');
  await fsp.writeFile(path.join(tmp, 'settings-key.safe'), Buffer.from(`sealed:${oldKey}`));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    decryptString: (buf) => String(buf).replace(/^sealed:/, '')
  };
  const k = await ensureSettingsEncryptionKey({ dataDir: tmp, safeStorage: fakeSafeStorage });
  assert.equal(k, oldKey); // 迁移出旧密钥(存量 LLM Key 仍可解)
  const stored = await fsp.readFile(path.join(tmp, 'settings.key'), 'utf8');
  assert.equal(stored.trim(), `toc-settings-key:v1:${oldKey}`); // 落入稳定文件 + 补 v1 前缀
});

test('ensureSettingsEncryptionKey 旧裸 base64 密钥被接受并补写 v1 前缀', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'toc-key-legacy-'));
  const raw = require('node:crypto').randomBytes(32).toString('base64');
  await fsp.writeFile(path.join(tmp, 'settings.key'), raw); // 上一版无前缀写入
  const k = await ensureSettingsEncryptionKey({ dataDir: tmp });
  assert.equal(k, raw); // 接受旧密钥(不丢存量配置)
  const stored = await fsp.readFile(path.join(tmp, 'settings.key'), 'utf8');
  assert.equal(stored.trim(), `toc-settings-key:v1:${raw}`); // 自动补前缀
});

test('ensureSettingsEncryptionKey 在 settings.key 被污染/截断时进入恢复分支(不当作有效密钥)', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'toc-key-corrupt-'));
  await fsp.writeFile(path.join(tmp, 'settings.key'), 'garbage-not-a-key!!!'); // 污染内容
  const k = await ensureSettingsEncryptionKey({ dataDir: tmp });
  assert.notEqual(k, 'garbage-not-a-key!!!');
  assert.match(k, /^[A-Za-z0-9+/]{32,}={0,2}$/); // 生成了新的合法密钥
  const stored = await fsp.readFile(path.join(tmp, 'settings.key'), 'utf8');
  assert.ok(stored.startsWith('toc-settings-key:v1:')); // 文件被重写为合法 v1 格式
});
