// 单步 dispatcher 的纯决策函数(无 I/O、无 this、无 await)。
// 取代 #finishSlotJobsSequentially 的 while(true) 跨岗长循环里"选哪个岗、打多少"的判断:
// 每次只选 position 最小且未满额的一个岗,batchSize 用保守硬上限截断(宁可欠配绝不超配)。
// 控量真值(completedGreeted)由 caller 用 candidate_actions 账本算好后塞进 item,本函数只做排序+选择。

const BATCH_HARD_CAP = 8;

// items: [{ job, allocation, targetCount, completedGreeted, position, resumeSegments, ... }]
// 返回 { action: 'run', item, batchSize } | { action: 'done' }
function pickNextSlotJob({ items, batchHardCap = BATCH_HARD_CAP } = {}) {
  const cap = Number.isFinite(Number(batchHardCap)) && Number(batchHardCap) > 0
    ? Math.floor(Number(batchHardCap))
    : BATCH_HARD_CAP;
  const ranked = (Array.isArray(items) ? items : []).slice().sort((a, b) => (
    Number(a.position || 0) - Number(b.position || 0)
    || Number(a.job?.id || 0) - Number(b.job?.id || 0)
  ));
  for (const item of ranked) {
    const target = Number.isFinite(Number(item.targetCount)) ? Number(item.targetCount) : null;
    if (target === null) {
      // 无限量岗(followup-type / 无 allocation):保留旧 unbounded 语义,batchSize=null 透传给
      // source-loop 自限(maxSkips/consecutiveSkips 等),不截断成有界小批 —— 否则对 followup slot
      // 产生行为漂移。greeting 岗 target 恒非 null,不走这条。
      return { action: 'run', item, batchSize: null };
    }
    const done = Math.max(0, Math.round(Number(item.completedGreeted) || 0));
    const remaining = Math.max(0, target - done);
    if (remaining > 0) {
      return { action: 'run', item, batchSize: Math.min(remaining, cap) };
    }
  }
  return { action: 'done' };
}

module.exports = { pickNextSlotJob, BATCH_HARD_CAP };
