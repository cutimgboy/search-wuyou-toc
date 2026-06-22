const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SchedulerService,
  computeNextTickDelayMs
} = require('../src/services/scheduler-service');
const { TaskLock } = require('../src/services/task-lock');
const { reloadConfig } = require('../src/config');















test('computeNextTickDelayMs 把固定 60s tick 散到 base±jitter 区间', () => {
  // 反 BOSS 风控的核心：让 setInterval 风格的整分钟节奏失去固定秒数对齐。
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 20_000, rng: () => 0 }), 40_000);
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 20_000, rng: () => 0.5 }), 60_000);
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 20_000, rng: () => 1 }), 80_000);

  // jitter=0 → 退化为旧的固定 baseMs，单元测试兼容路径
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, jitterMs: 0, rng: () => 0 }), 60_000);
  assert.equal(computeNextTickDelayMs({ baseMs: 60_000, rng: () => 0 }), 60_000);

  // jitter 抖到下限被钳到 1_000，避免极端值搞出 0/负数 delay
  assert.equal(computeNextTickDelayMs({ baseMs: 5_000, jitterMs: 10_000, rng: () => 0 }), 1_000);

  // 非法入参：返回 0（不调度）
  assert.equal(computeNextTickDelayMs({ baseMs: 0, jitterMs: 1_000, rng: () => 0.5 }), 0);
  assert.equal(computeNextTickDelayMs({ baseMs: NaN, jitterMs: 1_000, rng: () => 0.5 }), 0);
});
