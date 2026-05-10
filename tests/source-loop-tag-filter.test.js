const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateTagFilters } = require('../src/services/source-loop-tag-filter');

test('tagFilters=null returns skip=false with no hits', () => {
  const result = evaluateTagFilters({ age: 35, city: '北京', expectPosition: '后端工程师' }, null);
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('tagFilters=undefined returns skip=false with no hits', () => {
  const result = evaluateTagFilters({ age: 35 }, undefined);
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('tagFilters={} returns skip=false with no hits', () => {
  const result = evaluateTagFilters({ age: 35, city: '北京', expectPosition: 'Java' }, {});
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('age=45 with exclude_age_above=40 -> skip=true, hits=[exclude_age_above]', () => {
  const result = evaluateTagFilters({ age: 45 }, { exclude_age_above: 40 });
  assert.equal(result.skip, true);
  assert.deepEqual(result.hits, ['exclude_age_above']);
});

test('age exactly equals exclude_age_above threshold -> skip=true (>=)', () => {
  const result = evaluateTagFilters({ age: 40 }, { exclude_age_above: 40 });
  assert.equal(result.skip, true);
  assert.deepEqual(result.hits, ['exclude_age_above']);
});

test('age below exclude_age_above threshold -> skip=false', () => {
  const result = evaluateTagFilters({ age: 39 }, { exclude_age_above: 40 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('age=null with exclude_age_above=40 -> skip=false (fail-open)', () => {
  const result = evaluateTagFilters({ age: null }, { exclude_age_above: 40 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('age missing entirely with exclude_age_above=40 -> skip=false (fail-open)', () => {
  const result = evaluateTagFilters({}, { exclude_age_above: 40 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('age=15 with exclude_age_below=18 -> skip=true', () => {
  const result = evaluateTagFilters({ age: 15 }, { exclude_age_below: 18 });
  assert.equal(result.skip, true);
  assert.deepEqual(result.hits, ['exclude_age_below']);
});

test('age exactly equals exclude_age_below threshold -> skip=false (strict <)', () => {
  const result = evaluateTagFilters({ age: 18 }, { exclude_age_below: 18 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('age=null with exclude_age_below=18 -> skip=false (fail-open)', () => {
  const result = evaluateTagFilters({ age: null }, { exclude_age_below: 18 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectCity=上海 with exclude_expect_city_not_in=[北京] -> skip=true', () => {
  const result = evaluateTagFilters({ city: '上海' }, { exclude_expect_city_not_in: ['北京'] });
  assert.equal(result.skip, true);
  assert.deepEqual(result.hits, ['exclude_expect_city_not_in']);
});

test('expectCity in whitelist -> skip=false', () => {
  const result = evaluateTagFilters({ city: '北京' }, { exclude_expect_city_not_in: ['北京', '上海'] });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectCity missing with whitelist -> skip=false (fail-open)', () => {
  const result = evaluateTagFilters({}, { exclude_expect_city_not_in: ['北京'] });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectCity empty string with whitelist -> skip=false (fail-open)', () => {
  const result = evaluateTagFilters({ city: '' }, { exclude_expect_city_not_in: ['北京'] });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectCity whitelist empty array -> skip=false (no rule)', () => {
  const result = evaluateTagFilters({ city: '上海' }, { exclude_expect_city_not_in: [] });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectPosition=Java 实习生 with keywords=[实习] -> skip=true (substring match)', () => {
  const result = evaluateTagFilters(
    { expectPosition: 'Java 实习生' },
    { exclude_expect_position_keywords: ['实习'] }
  );
  assert.equal(result.skip, true);
  assert.deepEqual(result.hits, ['exclude_expect_position_keywords']);
});

test('expectPosition no keyword match -> skip=false', () => {
  const result = evaluateTagFilters(
    { expectPosition: 'Java 高级工程师' },
    { exclude_expect_position_keywords: ['实习', '兼职'] }
  );
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectPosition missing with keywords -> skip=false (fail-open)', () => {
  const result = evaluateTagFilters({}, { exclude_expect_position_keywords: ['实习'] });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('expectPosition keywords empty array -> skip=false (no rule)', () => {
  const result = evaluateTagFilters(
    { expectPosition: 'Java 实习生' },
    { exclude_expect_position_keywords: [] }
  );
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('multiple rules hit simultaneously -> hits contains all', () => {
  const result = evaluateTagFilters(
    { age: 50, city: '上海', expectPosition: 'Java 实习生' },
    {
      exclude_age_above: 40,
      exclude_expect_city_not_in: ['北京'],
      exclude_expect_position_keywords: ['实习']
    }
  );
  assert.equal(result.skip, true);
  assert.equal(result.hits.length, 3);
  assert.ok(result.hits.includes('exclude_age_above'));
  assert.ok(result.hits.includes('exclude_expect_city_not_in'));
  assert.ok(result.hits.includes('exclude_expect_position_keywords'));
});

test('candidate=null -> skip=false (defensive)', () => {
  const result = evaluateTagFilters(null, { exclude_age_above: 40 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('candidate=undefined -> skip=false (defensive)', () => {
  const result = evaluateTagFilters(undefined, { exclude_age_above: 40 });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});
