'use strict';

// 成组风控档位:把一组风险参数作为整体切换,避免运营逐个裸调 env 把某一维调歪。
// 覆盖两类风控旋钮:
//   1) RiskPacer 消费的候选人间隔 [min,max] + 疲劳休息开关;
//   2) 调度器消费的单 run 批量硬上限 sourceBatchHardCap + 日目标回撤 tocDailyTargetPullbackRatio
//      —— 这两维是"少触达 = 更低风险"的直接手段(小批 + 回撤日目标),比单纯"慢一点"更硬。
//
// legacy = 现网基线:候选人间隔/批量/日回撤与上线前一致(1500-4000 / 8 / 0)。注意它**并非**与
// 上线前字节级等价:非周期疲劳微休息 fatigueBreakEnabled 在 legacy 也**默认开**(本特性的
// 既定目标=默认发货,而非隐藏在非 legacy 档后)。RiskPacer 无论哪个档位都照常运行,
// 档位只调参数、不作"开不开 pacer"的开关,切档不会退化 base 分布。

// 安全下限/上限:再"激进"也不越界。间隔不低于 floor;批量不超过 8(宁可欠配绝不超配)。
const SAFETY_FLOOR_MIN_MS = 1_500;
const SAFETY_FLOOR_MAX_MS = 4_000;
const BATCH_HARD_CAP_CEIL = 8; // 单 run 批量上限的天花板,custom 不得超过
const PULLBACK_RATIO_CEIL = 0.95;

const PROFILES = {
  // legacy / aggressive = 最快节奏(间隔贴下限、批量满 8、日目标不回撤);疲劳微休息仍默认开(反检测基线)
  legacy: { candidateDelayMin: 1_500, candidateDelayMax: 4_000, fatigueBreakEnabled: true, sourceBatchHardCap: 8, tocDailyTargetPullbackRatio: 0 },
  aggressive: { candidateDelayMin: 1_500, candidateDelayMax: 4_000, fatigueBreakEnabled: true, sourceBatchHardCap: 8, tocDailyTargetPullbackRatio: 0 },
  standard: { candidateDelayMin: 4_000, candidateDelayMax: 10_000, fatigueBreakEnabled: true, sourceBatchHardCap: 5, tocDailyTargetPullbackRatio: 0.15 },
  conservative: { candidateDelayMin: 8_000, candidateDelayMax: 16_000, fatigueBreakEnabled: true, sourceBatchHardCap: 3, tocDailyTargetPullbackRatio: 0.30 }
};

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// custom(对象)入参:按安全边界 clamp。间隔不低于 floor 且 min<=max;批量落 [1,8];回撤落 [0,0.95]。
function clampCustomProfile(input) {
  const min = Math.max(SAFETY_FLOOR_MIN_MS, Math.floor(numberOr(input.candidateDelayMin, PROFILES.standard.candidateDelayMin)));
  const max = Math.max(SAFETY_FLOOR_MAX_MS, min, Math.floor(numberOr(input.candidateDelayMax, PROFILES.standard.candidateDelayMax)));
  const batch = Math.min(BATCH_HARD_CAP_CEIL, Math.max(1, Math.floor(numberOr(input.sourceBatchHardCap, PROFILES.standard.sourceBatchHardCap))));
  const pullback = Math.min(PULLBACK_RATIO_CEIL, Math.max(0, numberOr(input.tocDailyTargetPullbackRatio, PROFILES.standard.tocDailyTargetPullbackRatio)));
  return {
    riskProfile: 'custom',
    candidateDelayMin: min,
    candidateDelayMax: max,
    fatigueBreakEnabled: input.fatigueBreakEnabled !== false,
    sourceBatchHardCap: batch,
    tocDailyTargetPullbackRatio: pullback
  };
}

// 解析档位:字符串命中预设(未知回落 legacy),对象走 custom clamp。始终返回同形状对象。
function resolveRiskProfile(profile = 'legacy') {
  if (profile && typeof profile === 'object' && !Array.isArray(profile)) {
    return clampCustomProfile(profile);
  }
  const name = String(profile || 'legacy').trim().toLowerCase();
  const preset = PROFILES[name] || PROFILES.legacy;
  return { riskProfile: PROFILES[name] ? name : 'legacy', ...preset };
}

module.exports = {
  resolveRiskProfile,
  PROFILES,
  SAFETY_FLOOR_MIN_MS,
  SAFETY_FLOOR_MAX_MS,
  BATCH_HARD_CAP_CEIL,
  PULLBACK_RATIO_CEIL
};
