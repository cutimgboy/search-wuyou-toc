'use strict';

// 成组风控档位:把"候选人间隔 [min,max] + 疲劳休息开关"作为一组切换,避免运营逐个裸调
// env 把某一维调歪。只覆盖 RiskPacer 消费的参数;batch cap / daily pullback 属调度器职责,
// 不放进本档位(避免跨模块耦合)。
//
// legacy = 现网默认,严格保持既有节奏不变(渐进上线基线);RiskPacer 无论哪个档位都照常运行,
// 档位只调参数,不作为"开不开 pacer"的开关 —— 这样默认即发货、且切档不会退化 base 分布。

// 安全下限:再"激进"也不低于此,防止运营把间隔调到明显机器化。
const SAFETY_FLOOR_MIN_MS = 1_500;
const SAFETY_FLOOR_MAX_MS = 4_000;

const PROFILES = {
  legacy: { candidateDelayMin: 1_500, candidateDelayMax: 4_000, fatigueBreakEnabled: true },
  aggressive: { candidateDelayMin: SAFETY_FLOOR_MIN_MS, candidateDelayMax: SAFETY_FLOOR_MAX_MS, fatigueBreakEnabled: true },
  standard: { candidateDelayMin: 4_000, candidateDelayMax: 10_000, fatigueBreakEnabled: true },
  conservative: { candidateDelayMin: 8_000, candidateDelayMax: 16_000, fatigueBreakEnabled: true }
};

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// custom(对象)入参:按安全下限 clamp,保证 min<=max 且都不低于 floor。
function clampCustomProfile(input) {
  const min = Math.max(SAFETY_FLOOR_MIN_MS, Math.floor(numberOr(input.candidateDelayMin, PROFILES.standard.candidateDelayMin)));
  const max = Math.max(SAFETY_FLOOR_MAX_MS, min, Math.floor(numberOr(input.candidateDelayMax, PROFILES.standard.candidateDelayMax)));
  return {
    riskProfile: 'custom',
    candidateDelayMin: min,
    candidateDelayMax: max,
    fatigueBreakEnabled: input.fatigueBreakEnabled !== false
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

module.exports = { resolveRiskProfile, PROFILES, SAFETY_FLOOR_MIN_MS, SAFETY_FLOOR_MAX_MS };
