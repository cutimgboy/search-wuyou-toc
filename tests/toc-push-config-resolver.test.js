const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TOC_PUSH_SETTING_KEYS,
  normalizeDbBoolean,
  normalizeDbNumber,
  reloadTocPushSettings
} = require('../src/services/cloud-push/toc-push-config-resolver');

// isSqlitePool 认 pool.db.constructor.name === 'DatabaseSync',用同名 fake 类绕过
class DatabaseSync {}
function makeSqlitePool(settings = {}) {
  const rows = Object.entries(settings).map(([key, value]) => ({ key, value: JSON.stringify(value) }));
  return {
    db: new DatabaseSync(),
    async query() { return { rows }; }
  };
}
function makeService() {
  const calls = [];
  return { configure(opts) { calls.push(opts); }, calls };
}

test('TOC_PUSH_SETTING_KEYS 固定 17 个 key', () => {
  assert.equal(TOC_PUSH_SETTING_KEYS.length, 17);
  assert.ok(TOC_PUSH_SETTING_KEYS.includes('data_upload_enabled'));
  assert.ok(TOC_PUSH_SETTING_KEYS.includes('compute_use_push_authorization'));
  assert.ok(TOC_PUSH_SETTING_KEYS.includes('portal_ingest_push_authorization'));
});

test('normalizeDbBoolean 处理 SQLite 存储的布尔/字符串/空值', () => {
  assert.equal(normalizeDbBoolean(true), true);
  assert.equal(normalizeDbBoolean('true'), true);
  assert.equal(normalizeDbBoolean('1'), true);
  assert.equal(normalizeDbBoolean('on'), true);
  assert.equal(normalizeDbBoolean(0), false);
  assert.equal(normalizeDbBoolean('', true), true);   // 空值取 fallback
  assert.equal(normalizeDbBoolean(undefined, false), false);
});

test('normalizeDbNumber 仅接受正有限数,否则取 fallback', () => {
  assert.equal(normalizeDbNumber('5000', 10000), 5000);
  assert.equal(normalizeDbNumber('0', 10000), 10000);
  assert.equal(normalizeDbNumber('abc', 10000), 10000);
});

test('总闸 data_upload_enabled 关时强制两个服务 enabled=false(即便 perService 开)', async () => {
  const compute = makeService();
  const portal = makeService();
  const pool = makeSqlitePool({
    data_upload_enabled: false,
    compute_use_push_enabled: true,
    portal_ingest_push_enabled: true
  });
  await reloadTocPushSettings({
    pool,
    config: { computeUsePushEnabled: true, portalIngestPushEnabled: true },
    settingsCodec: null,
    computeUsePushService: compute,
    portalIngestPushService: portal
  });
  assert.equal(compute.calls[0].enabled, false);
  assert.equal(portal.calls[0].enabled, false);
});

test('总闸开时 enabled = 总闸 && perService;saved 覆盖 env,saved 缺失回退 config', async () => {
  const compute = makeService();
  const portal = makeService();
  const pool = makeSqlitePool({
    data_upload_enabled: true,
    compute_use_push_enabled: true,
    compute_use_push_api_base: 'http://saved-compute',
    portal_ingest_push_enabled: false
    // portal_ingest_push_api_base 故意缺失 -> 回退 config
  });
  await reloadTocPushSettings({
    pool,
    config: {
      computeUsePushEnabled: false,
      computeUsePushApiBase: 'http://env-compute',
      portalIngestPushEnabled: true,
      portalIngestPushApiBase: 'http://env-portal'
    },
    settingsCodec: null,
    computeUsePushService: compute,
    portalIngestPushService: portal
  });
  assert.equal(compute.calls[0].enabled, true);                 // true && true
  assert.equal(compute.calls[0].apiBase, 'http://saved-compute'); // saved 覆盖
  assert.equal(portal.calls[0].enabled, false);                 // saved perService=false
  assert.equal(portal.calls[0].apiBase, 'http://env-portal');   // saved 缺失 -> config
});

test('非 SQLite pool 时整体 no-op(不调用 configure)', async () => {
  const compute = makeService();
  const portal = makeService();
  const pgLikePool = { async query() { return { rows: [] }; } };
  await reloadTocPushSettings({
    pool: pgLikePool,
    config: {},
    computeUsePushService: compute,
    portalIngestPushService: portal
  });
  assert.equal(compute.calls.length, 0);
  assert.equal(portal.calls.length, 0);
});
