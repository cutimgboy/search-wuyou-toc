const test = require('node:test');
const assert = require('node:assert/strict');

const {
  deterministicUnitFloat,
  computeSlotWarmupOffsetMinutes,
  computeDailyTargetCount,
  isDailySkipDay,
  computeInboxReplyDelayMs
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


test('computeDailyTargetCount: 按 runDate/job/slot 确定性回撤每日目标且不低于 minRatio', () => {
  const jitter = { pullbackRatio: 0.3, minRatio: 0.7 };
  const a = computeDailyTargetCount(10, { slotId: 1, jobId: 7, runDate: '2026-06-02', jitter });
  const b = computeDailyTargetCount(10, { slotId: 1, jobId: 7, runDate: '2026-06-02', jitter });
  const c = computeDailyTargetCount(10, { slotId: 1, jobId: 7, runDate: '2026-06-03', jitter });

  assert.equal(a, b);
  assert.equal(a >= 7 && a <= 10, true);
  assert.notEqual(a, c);
});

test('computeDailyTargetCount: 周末降频在每日回撤后继续降低但至少保留 1 个', () => {
  const weekday = computeDailyTargetCount(10, {
    slotId: 1,
    jobId: 7,
    runDate: '2026-06-02',
    dayOfWeek: 2,
    jitter: { pullbackRatio: 0, minRatio: 1, weekendRatio: 0.5 }
  });
  const weekend = computeDailyTargetCount(10, {
    slotId: 1,
    jobId: 7,
    runDate: '2026-06-06',
    dayOfWeek: 6,
    jitter: { pullbackRatio: 0, minRatio: 1, weekendRatio: 0.5 }
  });

  assert.equal(weekday, 10);
  assert.equal(weekend, 5);
  assert.equal(computeDailyTargetCount(1, {
    slotId: 1,
    jobId: 7,
    runDate: '2026-06-06',
    dayOfWeek: 6,
    jitter: { pullbackRatio: 0, minRatio: 1, weekendRatio: 0.1 }
  }), 1);
});

test('isDailySkipDay: 只在周末按确定性概率偶发跳过', () => {
  const jitter = { weekendSkipRatio: 1 };
  assert.equal(isDailySkipDay({ slotId: 1, jobId: 7, runDate: '2026-06-02', dayOfWeek: 2, jitter }), false);
  assert.equal(isDailySkipDay({ slotId: 1, jobId: 7, runDate: '2026-06-06', dayOfWeek: 6, jitter }), true);
  assert.equal(isDailySkipDay({ slotId: 1, jobId: 7, runDate: '2026-06-06', dayOfWeek: 6, jitter }), true);
});

// 对标网招精灵 delayPointRule:idle>门槛 l 才插罚站 g(7-60s),否则秒回(0)。时段只翻转 l。
test('computeInboxReplyDelayMs: 高峰门槛高→久空闲仍秒回;n<.01 高峰门槛压到 2min', () => {
  const peak = new Date('2026-06-02T10:05:00+08:00'); // 1005 高峰
  // 70% 档(n≥0.3):高峰 l=2h,idle 10min 远小于 l → 秒回。
  assert.equal(computeInboxReplyDelayMs({ idleMs: 600_000, now: peak, random: () => 0.5 }), 0);
  // n<0.01(1%)档:高峰 l=2min,idle 5min>l → 插 g≈10s。
  assert.equal(computeInboxReplyDelayMs({ idleMs: 300_000, now: peak, random: () => 0.005 }), 10_000);
});

test('computeInboxReplyDelayMs: 非高峰门槛低→稍空闲就插几十秒;idle 小于门槛仍秒回', () => {
  const off = new Date('2026-06-02T22:05:00+08:00'); // 2205 非高峰
  // 70% 档:非高峰 l=2min,idle 5min>l → g≈35s(上限 60s)。
  const g = computeInboxReplyDelayMs({ idleMs: 300_000, now: off, random: () => 0.5 });
  assert.ok(g >= 25_000 && g <= 60_000, `g=${g} 应在 25-60s`);
  // idle 30s < l(2min) → 秒回。
  assert.equal(computeInboxReplyDelayMs({ idleMs: 30_000, now: off, random: () => 0.5 }), 0);
});
