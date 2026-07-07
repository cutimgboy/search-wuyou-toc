'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  findForbiddenPhrase,
  stableHash,
  DEFAULT_FORBIDDEN_PHRASES
} = require('../src/services/message-policy');

test('findForbiddenPhrase 命中站外引流措辞并返回第一个命中项', () => {
  assert.equal(findForbiddenPhrase('方便的话加微信详聊'), '加微信');
  assert.equal(findForbiddenPhrase('我的vx是 abc123'), 'vx');
  assert.equal(findForbiddenPhrase('私加我一下'), '私加');
});

test('findForbiddenPhrase 对正常话术不误伤', () => {
  assert.equal(findForbiddenPhrase('您好，看到您的简历很匹配我们的岗位，方便在平台聊聊吗？'), null);
  assert.equal(findForbiddenPhrase(''), null);
  assert.equal(findForbiddenPhrase(null), null);
});

test('findForbiddenPhrase 支持自定义禁语表', () => {
  assert.equal(findForbiddenPhrase('转钉钉沟通', ['钉钉']), '钉钉');
  assert.equal(findForbiddenPhrase('加微信', ['钉钉']), null); // 自定义表未含默认项时不命中
});

test('stableHash 对同一文本稳定、对不同文本相异', () => {
  const a = stableHash('加微信详聊');
  assert.equal(a, stableHash('加微信详聊'));
  assert.notEqual(a, stableHash('别的内容'));
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('DEFAULT_FORBIDDEN_PHRASES 覆盖大小写 vx 变体', () => {
  assert.ok(DEFAULT_FORBIDDEN_PHRASES.includes('vx'));
  assert.ok(DEFAULT_FORBIDDEN_PHRASES.includes('VX'));
  assert.equal(findForbiddenPhrase('我的VX：xxx'), 'VX');
});
