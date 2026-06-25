// PRD V3 §6.3.2 4 层筛选 — "简历到手后" 阶段编排器（C 层 + D 层）。
//
// 调用方时机：候选人简历下载到手 / 候选人详情解析完成后。
//
// 顺序（PRD §6.7.3 边界原则）：
//   1. C 层（关键词规则）：命中 -> 立即返回 skip=true, layer='C'，**不进 D**
//   2. C 未命中或未配置 -> 进入 D 层（LLM 精筛）
//      - D 命中 -> skip=true, layer='D'
//      - D 未命中 -> { skip:false, layer:null }
//   3. C/D 都未配置 -> 永远 keep
//
// runId 透传保留给 P1-4b（接 sourcing_run event hook）使用，本期不调 recordEvent。
//
// jobContext 形态：
//   {
//     resumeKeywordFilters: { ... } | null,   // C 层规则
//     aiFilterConfig:       { ... } | null    // D 层规则
//   }
// 由 agentService.getJobAutomationContext 从 jobs 表 JSONB 列直接吐出。

const {
  evaluateResumeKeywordFilters
} = require('./source-loop-resume-keyword-filter');

async function evaluateResumeStageFilters({
  resumeText,
  candidate,
  jobContext,
  aiFilterEvaluator,
  runId
} = {}) {
  const ctx = jobContext && typeof jobContext === 'object' ? jobContext : {};

  // C 层：纯函数，先跑
  const cResult = evaluateResumeKeywordFilters({
    resumeText,
    candidate,
    filters: ctx.resumeKeywordFilters || null
  });

  if (cResult.skip) {
    return {
      skip: true,
      layer: 'C',
      hits: cResult.hits,
      reason: cResult.reason || (cResult.hits || []).join(', ')
    };
  }

  // D 层：可选；没配 evaluator / 没配 aiFilterConfig 都直接 keep
  if (!aiFilterEvaluator || typeof aiFilterEvaluator.evaluate !== 'function') {
    return { skip: false, layer: null };
  }

  const aiConfig = ctx.aiFilterConfig || null;
  if (!aiConfig || aiConfig.enabled !== true) {
    return { skip: false, layer: null };
  }

  const dResult = await aiFilterEvaluator.evaluate({
    resumeText,
    candidate,
    config: aiConfig,
    runId
  });

  if (dResult.skip) {
    return {
      skip: true,
      layer: 'D',
      hits: [], // shape 与 layer=C 对齐：下游 result.hits.length 解构永不崩
      reason: dResult.reason,
      confidence: dResult.confidence
    };
  }

  return { skip: false, layer: null };
}

module.exports = {
  evaluateResumeStageFilters
};
