'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resolveRiskProfile,
  SAFETY_FLOOR_MIN_MS,
  SAFETY_FLOOR_MAX_MS,
  BATCH_HARD_CAP_CEIL
} = require('../src/services/risk-profile');

test('legacy(默认)严格等于现网既有节奏:1500/4000 + 疲劳开 + 批量8 + 无回撤', () => {
  const legacy = resolveRiskProfile('legacy');
  assert.deepEqual(legacy, {
    riskProfile: 'legacy',
    candidateDelayMin: 1_500,
    candidateDelayMax: 4_000,
    fatigueBreakEnabled: true,
    sourceBatchHardCap: 8,
    tocDailyTargetPullbackRatio: 0
  });
  // 缺省参数与未知档位都回落 legacy
  assert.deepEqual(resolveRiskProfile(), legacy);
  assert.deepEqual(resolveRiskProfile('nonsense'), legacy);
});

test('预设档位:conservative 最慢、standard 居中、aggressive 贴安全下限', () => {
  const conservative = resolveRiskProfile('conservative');
  const standard = resolveRiskProfile('standard');
  const aggressive = resolveRiskProfile('AGGRESSIVE'); // 大小写不敏感
  assert.ok(conservative.candidateDelayMin > standard.candidateDelayMin);
  assert.ok(standard.candidateDelayMin > aggressive.candidateDelayMin);
  assert.equal(aggressive.candidateDelayMin, SAFETY_FLOOR_MIN_MS);
  assert.equal(aggressive.candidateDelayMax, SAFETY_FLOOR_MAX_MS);
  assert.equal(aggressive.riskProfile, 'aggressive');
});

test('批量硬上限与日回撤按档位收紧:conservative 批3/回撤0.30、standard 批5/0.15、aggressive 批8/0', () => {
  const conservative = resolveRiskProfile('conservative');
  const standard = resolveRiskProfile('standard');
  const aggressive = resolveRiskProfile('aggressive');
  assert.equal(conservative.sourceBatchHardCap, 3);
  assert.equal(conservative.tocDailyTargetPullbackRatio, 0.30);
  assert.equal(standard.sourceBatchHardCap, 5);
  assert.equal(standard.tocDailyTargetPullbackRatio, 0.15);
  assert.equal(aggressive.sourceBatchHardCap, 8);
  assert.equal(aggressive.tocDailyTargetPullbackRatio, 0);
  // 越保守批量越小(少触达)、回撤越大(压日目标)
  assert.ok(conservative.sourceBatchHardCap < standard.sourceBatchHardCap);
  assert.ok(conservative.tocDailyTargetPullbackRatio > standard.tocDailyTargetPullbackRatio);
});

test('custom 的批量 clamp 到 [1,8]、回撤 clamp 到 [0,0.95]', () => {
  const tooBig = resolveRiskProfile({ sourceBatchHardCap: 999, tocDailyTargetPullbackRatio: 5 });
  assert.equal(tooBig.sourceBatchHardCap, BATCH_HARD_CAP_CEIL); // 不得超过 8(宁可欠配绝不超配)
  assert.equal(tooBig.tocDailyTargetPullbackRatio, 0.95);
  const tooSmall = resolveRiskProfile({ sourceBatchHardCap: 0, tocDailyTargetPullbackRatio: -1 });
  assert.equal(tooSmall.sourceBatchHardCap, 1);
  assert.equal(tooSmall.tocDailyTargetPullbackRatio, 0);
});

test('custom 对象按安全下限 clamp:低于 floor 被抬到 floor', () => {
  const custom = resolveRiskProfile({ candidateDelayMin: 200, candidateDelayMax: 300 });
  assert.equal(custom.riskProfile, 'custom');
  assert.equal(custom.candidateDelayMin, SAFETY_FLOOR_MIN_MS);
  assert.equal(custom.candidateDelayMax, SAFETY_FLOOR_MAX_MS); // max 被抬到 floor
  assert.ok(custom.candidateDelayMax >= custom.candidateDelayMin);
});

test('custom 保证 min<=max,且尊重高于 floor 的值', () => {
  const custom = resolveRiskProfile({ candidateDelayMin: 6_000, candidateDelayMax: 5_000 });
  assert.equal(custom.candidateDelayMin, 6_000);
  assert.ok(custom.candidateDelayMax >= 6_000); // max 被抬到 >= min
});

test('custom 可显式关闭疲劳休息', () => {
  assert.equal(resolveRiskProfile({ fatigueBreakEnabled: false }).fatigueBreakEnabled, false);
  assert.equal(resolveRiskProfile({}).fatigueBreakEnabled, true);
});
