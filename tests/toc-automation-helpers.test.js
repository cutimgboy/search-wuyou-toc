const test = require('node:test');
const assert = require('node:assert/strict');

const {
  deterministicUnitFloat,
  computeSlotWarmupOffsetMinutes
} = require('../src/services/toc-automation/helpers');

const FIRST = { id: 1, start_minute: 9 * 60, end_minute: 11 * 60 };
const SECOND = { id: 2, start_minute: 14 * 60, end_minute: 16 * 60 };
const TODAYS = [FIRST, SECOND];

test('deterministicUnitFloat: 落在 [0,1) 且对同一种子恒定,跨种子不同', () => {
  const a = deterministicUnitFloat('1:2026-06-02');
  assert.equal(a, deterministicUnitFloat('1:2026-06-02'));
  assert.equal(a >= 0 && a < 1, true);
  assert.notEqual(deterministicUnitFloat('1:2026-06-02'), deterministicUnitFloat('1:2026-06-03'));
});

test('computeSlotWarmupOffsetMinutes: 三量级全 0 时零侵入(恒 0)', () => {
  assert.equal(computeSlotWarmupOffsetMinutes(FIRST, TODAYS, '2026-06-02', {
    firstMinMinutes: 0, firstMaxMinutes: 0, subsequentMaxMinutes: 0
  }), 0);
});

test('computeSlotWarmupOffsetMinutes: 同 (slotId, 当天) 确定性,首个 slot 落在 first 区间', () => {
  const warmup = { firstMinMinutes: 5, firstMaxMinutes: 25, subsequentMaxMinutes: 8 };
  const a = computeSlotWarmupOffsetMinutes(FIRST, TODAYS, '2026-06-02', warmup);
  assert.equal(a, computeSlotWarmupOffsetMinutes(FIRST, TODAYS, '2026-06-02', warmup));
  assert.equal(a >= 5 && a <= 25, true);
});

test('computeSlotWarmupOffsetMinutes: 首个 slot 用 first 区间,后续 slot 用 subsequent 区间', () => {
  const warmup = { firstMinMinutes: 30, firstMaxMinutes: 30, subsequentMaxMinutes: 0 };
  assert.equal(computeSlotWarmupOffsetMinutes(FIRST, TODAYS, '2026-06-02', warmup), 30);
  assert.equal(computeSlotWarmupOffsetMinutes(SECOND, TODAYS, '2026-06-02', warmup), 0);
});

test('computeSlotWarmupOffsetMinutes: clamp 不越过 slot 自身窗口(留 1min 余量)', () => {
  const shortSlot = { id: 1, start_minute: 600, end_minute: 610 };
  assert.equal(computeSlotWarmupOffsetMinutes(shortSlot, [shortSlot], '2026-06-02', {
    firstMinMinutes: 999, firstMaxMinutes: 999, subsequentMaxMinutes: 0
  }), 9);
});

test('computeSlotWarmupOffsetMinutes: slot 为空时返回 0', () => {
  assert.equal(computeSlotWarmupOffsetMinutes(null, TODAYS, '2026-06-02', {
    firstMinMinutes: 5, firstMaxMinutes: 25, subsequentMaxMinutes: 8
  }), 0);
});
