'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  computeCandidateBoundaryDelayMs,
  computeCandidatePacing
} = require('../src/services/risk-pacer');

function queuedRandom(values) {
  let i = 0;
  return () => (i < values.length ? values[i++] : 0.999999);
}

test('候选人间隔在 [min, max+3*span] 区间内且随机源可注入', () => {
  const min = 1_500;
  const max = 4_000;
  for (let n = 0; n < 200; n += 1) {
    const ms = computeCandidateBoundaryDelayMs({ candidateDelayMin: min, candidateDelayMax: max });
    assert.ok(ms >= min, `>= min: ${ms}`);
    assert.ok(ms <= max + 3 * (max - min), `<= 硬顶: ${ms}`);
  }
});

test('候选人间隔是右偏而非 uniform:base 取 min(rand,rand) 偏向短端', () => {
  // 两个 rand 都给 0.9,但取小值 → 仍是 0.9(相等);给 0.2 和 0.8 → 取 0.2 偏短端。
  // 第三个 rand=0.5 >=0.12 → 无长停顿。
  const ms = computeCandidateBoundaryDelayMs({
    candidateDelayMin: 1_000,
    candidateDelayMax: 5_000,
    random: queuedRandom([0.2, 0.8, 0.5])
  });
  // base = 1000 + min(0.2,0.8)*4000 = 1000 + 800 = 1800
  assert.equal(ms, 1_800);
});

test('12% 长停顿分支:rand<0.12 时叠加长停顿', () => {
  // base: min(0,0)*span = 下界；pause 检查 rand=0.05<0.12 命中；pause 幅度 rand=0。
  const ms = computeCandidateBoundaryDelayMs({
    candidateDelayMin: 1_000,
    candidateDelayMax: 5_000,
    random: queuedRandom([0, 0, 0.05, 0])
  });
  // base=1000, pause = span*(0.5+0*2)=4000*0.5=2000 → 3000
  assert.equal(ms, 3_000);
});

test('computeCandidatePacing:fatigue 关闭时只出候选人间隔、无休息', () => {
  const r = computeCandidatePacing({
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    fatigueBreakEnabled: false,
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.5, 0.5, 0.5])
  });
  assert.equal(r.fatigueBreakMs, 0);
  assert.equal(r.totalMs, r.candidateDelayMs);
});

test('computeCandidatePacing:actionCount=0(未打招呼)不触发疲劳休息', () => {
  const r = computeCandidatePacing({
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    fatigueBreakEnabled: true,
    actionCount: 0,
    sessionElapsedMs: 999_999,
    random: queuedRandom([0.001, 0.001, 0.001])
  });
  assert.equal(r.fatigueBreakMs, 0);
});

test('computeCandidatePacing:开启且已打招呼时,命中即叠加非周期疲劳休息', () => {
  // candidateDelay=0(span=0)会消耗 rand:base 2 个 + pause 判定 1 个 = 3 个 → 都被 span=0 吃掉不影响。
  // 随后疲劳采样:fatigue(actionCount=40)=1,tier1.p=0.03,rand=0.01 命中,时长 rand=0 → 60_000。
  const r = computeCandidatePacing({
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    fatigueBreakEnabled: true,
    actionCount: 40,
    sessionElapsedMs: 0,
    random: queuedRandom([0.5, 0.5, 0.5, 0.01, 0])
  });
  assert.equal(r.candidateDelayMs, 0);
  assert.equal(r.fatigueBreakMs, 60_000);
  assert.equal(r.totalMs, 60_000);
});

test('非周期性:相同 actionCount 高随机值下始终不休息(无"每 N 次必停")', () => {
  for (let n = 1; n <= 20; n += 1) {
    const r = computeCandidatePacing({
      candidateDelayMin: 0,
      candidateDelayMax: 0,
      fatigueBreakEnabled: true,
      actionCount: n,
      sessionElapsedMs: 0,
      random: queuedRandom([0.5, 0.5, 0.5, 0.99, 0.99, 0.99])
    });
    assert.equal(r.fatigueBreakMs, 0, `actionCount=${n} 高随机值不应触发周期休息`);
  }
});
