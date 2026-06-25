const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeFollowupSourceType,
  resolveFollowupImageForSource,
  resolveFollowupCaptionForSource
} = require('../src/services/followup-loop-pure');

test('normalizeFollowupSourceType maps candidate_source_type onto search/inbound buckets', () => {
  assert.equal(normalizeFollowupSourceType('search'), 'search');
  assert.equal(normalizeFollowupSourceType('inbound'), 'inbound');
  // both(既主搜又有主投信号)按主搜走
  assert.equal(normalizeFollowupSourceType('both'), 'search');
  // unknown / 缺失 → null(=按未配置兜底,不发图/话术)
  assert.equal(normalizeFollowupSourceType('unknown'), null);
  assert.equal(normalizeFollowupSourceType(undefined), null);
  assert.equal(normalizeFollowupSourceType(null), null);
  assert.equal(normalizeFollowupSourceType(''), null);
});

const SEARCH_IMG = { storedPath: 'job/search.png', mimeType: 'image/png', sha256: 's1' };
const INBOUND_IMG = { storedPath: 'job/inbound.png', mimeType: 'image/png', sha256: 'i1' };
const LEGACY_IMG = { storedPath: 'job/legacy.png', mimeType: 'image/png', sha256: 'l1' };

test('resolveFollowupImageForSource picks the per-source image', () => {
  const image = { search: SEARCH_IMG, inbound: INBOUND_IMG };
  assert.deepEqual(resolveFollowupImageForSource(image, 'search'), SEARCH_IMG);
  assert.deepEqual(resolveFollowupImageForSource(image, 'inbound'), INBOUND_IMG);
});

test('resolveFollowupImageForSource does NOT fall back to legacy top-level single image', () => {
  // 不兼容历史单图(已在 schema 初始化清空):顶层单图任一来源都取不到 → null
  assert.equal(resolveFollowupImageForSource(LEGACY_IMG, 'search'), null);
  assert.equal(resolveFollowupImageForSource(LEGACY_IMG, 'inbound'), null);
  // 残留顶层旧字段也不回退:只认 search/inbound 子键
  const mixed = { ...LEGACY_IMG, search: SEARCH_IMG };
  assert.deepEqual(resolveFollowupImageForSource(mixed, 'search'), SEARCH_IMG);
  assert.equal(resolveFollowupImageForSource(mixed, 'inbound'), null);
});

test('resolveFollowupImageForSource returns null when nothing applies', () => {
  // 只配了主搜:主投取不到 → null
  assert.equal(resolveFollowupImageForSource({ search: SEARCH_IMG }, 'inbound'), null);
  // sourceType 为 null(未配置兜底)→ 不发图
  assert.equal(resolveFollowupImageForSource({ search: SEARCH_IMG }, null), null);
  assert.equal(resolveFollowupImageForSource(null, 'search'), null);
  assert.equal(resolveFollowupImageForSource({}, 'search'), null);
});

test('resolveFollowupCaptionForSource returns the configured fixed caption', () => {
  const jobContext = {
    sourcingCustomization: {
      followupActions: { search: { caption: '主搜话术' }, inbound: { caption: '  主投话术  ' } }
    }
  };
  assert.equal(resolveFollowupCaptionForSource(jobContext, 'search'), '主搜话术');
  // 两端 trim
  assert.equal(resolveFollowupCaptionForSource(jobContext, 'inbound'), '主投话术');
});

test('resolveFollowupCaptionForSource handles string customization and missing/empty captions', () => {
  // sourcing_customization 可能是 SQLite 读回的 JSON 字符串
  const stringCtx = {
    sourcing_customization: JSON.stringify({ followupActions: { search: { caption: '字符串里的话术' } } })
  };
  assert.equal(resolveFollowupCaptionForSource(stringCtx, 'search'), '字符串里的话术');
  // 未配置该来源 → null(走 AI 回复)
  assert.equal(resolveFollowupCaptionForSource(stringCtx, 'inbound'), null);
  // 空串/空白 → null
  assert.equal(resolveFollowupCaptionForSource({ sourcingCustomization: { followupActions: { search: { caption: '   ' } } } }, 'search'), null);
  // sourceType 为 null → null
  assert.equal(resolveFollowupCaptionForSource({ sourcingCustomization: { followupActions: { search: { caption: 'x' } } } }, null), null);
  // 无 followupActions → null
  assert.equal(resolveFollowupCaptionForSource({ sourcingCustomization: {} }, 'search'), null);
  assert.equal(resolveFollowupCaptionForSource({}, 'search'), null);
});
