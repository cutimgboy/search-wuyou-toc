'use strict';

// RiskPacer:统一的反风控节奏决策 seam。把"候选人间隔"与"疲劳微休息"两条拟人节奏
// 集中在一处,让 source / followup 等各 loop 只调用、不各自散写。刻意保留两个反检测属性:
//   1) 候选人间隔是**右偏 + 偶发长停顿**,不是 uniform —— BOSS 对均匀分布间隔的方差特征
//      有高可信检测,退化成 uniform 是明确回归;
//   2) 疲劳休息是**非周期、概率驱动**(见 source-loop-pure.sampleFatigueBreakMs),不做
//      "每 N 次必停"的固定节律 —— 规律周期本身即行为指纹。
// 本模块为纯函数(随机源可注入),不负责 sleep/心跳;调用方拿到 ms 后自行编排。

const { sampleFatigueBreakMs } = require('./source-loop-pure');

// 右偏候选人间隔:多数偏短的连续浏览 + ~12% 概率的偶发长停顿。期望值与原 [min,max]
// 均匀分布基本一致(≈min+span/3),吞吐不受影响,但形状更像真人。
function computeCandidateBoundaryDelayMs({ candidateDelayMin, candidateDelayMax, random = Math.random } = {}) {
  const rand = typeof random === 'function' ? random : Math.random;
  const min = Math.max(0, Number(candidateDelayMin) || 0);
  const max = Math.max(min, Number(candidateDelayMax) || min);
  const span = max - min;
  const base = min + Math.min(rand(), rand()) * span; // 取小值 → 偏向短端
  const pause = rand() < 0.12 ? span * (0.5 + rand() * 2) : 0;
  return Math.round(Math.min(base + pause, max + span * 3)); // 硬顶 max+3*span
}

// 统一 pacing 决策:右偏间隔 + 非周期疲劳休息(仅在已有实际动作后才可能触发)。
// actionCount 传累计打招呼数;gate actionCount>0 保持"打过招呼才会疲劳"的既有语义。
function computeCandidatePacing({
  candidateDelayMin,
  candidateDelayMax,
  fatigueBreakEnabled = false,
  actionCount = 0,
  sessionElapsedMs = 0,
  random = Math.random
} = {}) {
  const rand = typeof random === 'function' ? random : Math.random;
  const candidateDelayMs = computeCandidateBoundaryDelayMs({ candidateDelayMin, candidateDelayMax, random: rand });
  const fatigueBreakMs = fatigueBreakEnabled && Math.floor(Number(actionCount) || 0) > 0
    ? sampleFatigueBreakMs({ actionCount, sessionElapsedMs, random: rand })
    : 0;
  return { candidateDelayMs, fatigueBreakMs, totalMs: candidateDelayMs + fatigueBreakMs };
}

module.exports = { computeCandidateBoundaryDelayMs, computeCandidatePacing };
