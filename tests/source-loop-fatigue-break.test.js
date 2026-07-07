'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computeFatigueLevel,
  sampleFatigueBreakMs
} = require('../src/services/source-loop-pure');

// 依次返回队列里的值的伪随机源，用来精确驱动级联判定 —— 让"命中/未命中/时长"完全可控。
function queuedRandom(values) {
  let i = 0;
  return () => (i < values.length ? values[i++] : 0.999999);
}

test('computeFatigueLevel 随动作数与在线时长单调上升且封顶 1', () => {
  assert.equal(computeFatigueLevel({ actionCount: 0, sessionElapsedMs: 0 }), 0);
  // 40 次动作即达上限项 1.0；再叠时长仍封顶 1。
  assert.equal(computeFatigueLevel({ actionCount: 40, sessionElapsedMs: 0 }), 1);
  assert.equal(computeFatigueLevel({ actionCount: 200, sessionElapsedMs: 999_999 }), 1);
  const low = computeFatigueLevel({ actionCount: 4, sessionElapsedMs: 0 }); // 4/40 = 0.1
  assert.ok(Math.abs(low - 0.1) < 1e-9);
  const withTime = computeFatigueLevel({ actionCount: 4, sessionElapsedMs: 8 * 60_000 }); // +8/80=0.1
  assert.ok(Math.abs(withTime - 0.2) < 1e-9);
});

test('零疲劳(未打招呼、无时长)不休息', () => {
  const ms = sampleFatigueBreakMs({ actionCount: 0, sessionElapsedMs: 0, random: queuedRandom([0]) });
  assert.equal(ms, 0);
});

test('命中最长档(伸懒腰)返回 60-90s', () => {
  // fatigue=1 → tier1.p=0.03；第一个随机 0.01 < 0.03 命中，第二个随机决定时长(0→下界)
  const ms = sampleFatigueBreakMs({
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.01, 0])
  });
  assert.equal(ms, 60_000);
  const msHigh = sampleFatigueBreakMs({
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.01, 0.999999])
  });
  assert.ok(msHigh >= 60_000 && msHigh <= 90_000);
});

test('级联跳过前两档、命中第三档(看手机)返回 18-35s', () => {
  // fatigue=1 → p 分别 0.03 / 0.06 / 0.10。前两次随机 0.5 均未命中，第三次 0.05 命中。
  const ms = sampleFatigueBreakMs({
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.5, 0.5, 0.05, 0])
  });
  assert.equal(ms, 18_000);
});

test('三档全未命中则不休息', () => {
  const ms = sampleFatigueBreakMs({
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.5, 0.5, 0.5])
  });
  assert.equal(ms, 0);
});

test('非周期性:相同动作数下休息与否只由随机源决定,不存在"每 N 次必触发"', () => {
  // 同一 actionCount 连续多次采样:全部喂高随机值应全部不休息(周期分支会在此暴露)。
  for (let n = 1; n <= 20; n += 1) {
    const ms = sampleFatigueBreakMs({
      actionCount: n,
      sessionElapsedMs: 0,
      random: queuedRandom([0.99, 0.99, 0.99])
    });
    assert.equal(ms, 0, `actionCount=${n} 在高随机值下不应触发周期休息`);
  }
});

test('疲劳越高、命中概率越大(低疲劳同样随机值不命中,高疲劳命中)', () => {
  // 随机值 0.04:低疲劳(actionCount=1,fatigue≈0.025 → tier1.p≈0.00075)三档 p 都 < 0.04 附近?
  // tier3.p = 0.05 + 0.025*0.05 ≈ 0.05125 > 0.04 → 低疲劳其实会命中第三档。
  // 为干净对比,用能明确拉开差距的随机值 0.055:
  //   低疲劳 tier3.p≈0.05125 < 0.055 → 不命中；高疲劳(fatigue=1) tier3.p=0.10 > 0.055 → 命中。
  const lowFatigue = sampleFatigueBreakMs({
    actionCount: 1,
    sessionElapsedMs: 0,
    random: queuedRandom([0.9, 0.9, 0.055])
  });
  assert.equal(lowFatigue, 0);
  const highFatigue = sampleFatigueBreakMs({
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.9, 0.9, 0.055, 0])
  });
  assert.ok(highFatigue > 0);
});

test('默认 random 缺省时不抛错(退化到 Math.random)', () => {
  const ms = sampleFatigueBreakMs({ actionCount: 40, sessionElapsedMs: 0 });
  assert.ok(ms === 0 || (ms >= 18_000 && ms <= 90_000));
});
