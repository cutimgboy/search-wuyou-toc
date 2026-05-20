const test = require('node:test');
const assert = require('node:assert/strict');

const { CHINA_PROVINCES } = require('../public/china-cities');
const {
  resolveCanonicalCityInput,
  getCityInputHint,
  shouldCommitCityInputKey
} = require('../public/city-match-helper');

test('city matcher canonicalizes Chinese fuzzy input only when one city matches', () => {
  assert.deepEqual(resolveCanonicalCityInput('上海市', CHINA_PROVINCES), {
    status: 'unique',
    city: '上海',
    matches: ['上海']
  });

  assert.deepEqual(resolveCanonicalCityInput('深', CHINA_PROVINCES), {
    status: 'unique',
    city: '深圳',
    matches: ['深圳']
  });

  const ambiguous = resolveCanonicalCityInput('南', CHINA_PROVINCES);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.city, '');
  assert.ok(ambiguous.matches.includes('南京'));
  assert.ok(ambiguous.matches.includes('南昌'));

  const ambiguousShortName = resolveCanonicalCityInput('宁', CHINA_PROVINCES);
  assert.equal(ambiguousShortName.status, 'ambiguous');
  assert.equal(ambiguousShortName.city, '');

  assert.deepEqual(resolveCanonicalCityInput('不存在城市', CHINA_PROVINCES), {
    status: 'none',
    city: '',
    matches: []
  });
});

test('city input hint shows enter-to-add only for a canonical unique city', () => {
  assert.equal(getCityInputHint('深', CHINA_PROVINCES), '按 Enter 添加：深圳');
  assert.match(getCityInputHint('南', CHINA_PROVINCES), /^匹配到多个城市：/);
  assert.equal(getCityInputHint('不存在城市', CHINA_PROVINCES), '未匹配城市库，请输入城市名');
});


test('city input enter handler ignores IME composition confirmation keys', () => {
  assert.equal(shouldCommitCityInputKey({ key: 'Enter', isComposing: true }), false);
  assert.equal(shouldCommitCityInputKey({ key: 'Enter', keyCode: 229 }), false);
  assert.equal(shouldCommitCityInputKey({ key: 'Enter' }), true);
  assert.equal(shouldCommitCityInputKey({ key: 'a' }), false);
});
