// PRD V3 §6.3.2 4 层筛选 D 层 — AI 精筛（让 LLM 对简历做语义判断）。
//
// 时机：C 层未命中或 C 层未配置时进入；只在简历到手后调用（resumeText 为空直接
// fail-open，避免 race）。
//
// LLM 合约：systemPrompt 限制 LLM 只输出纯 JSON：
//   { "is_unfit": true|false, "confidence": 0..1, "reason": "..." }
// 解析容错：
//   - 允许 ```json ... ``` markdown fence 包裹
//   - JSON.parse 失败 -> fail-open（不误杀）
//   - 字段缺失：is_unfit 缺则视为 false，confidence 缺则视为 0，reason 缺则空串
//
// min_confidence 边界（spec）：confidence >= min_confidence 才视为命中，严格小于
// 视为 low_confidence -> fail-open。默认 0.7，constructor 接受 override。
//
// fail-open 列表：disabled / no_resume_text / low_confidence / llm_error /
// llm_parse_failed —— 任何"不确定"都按"keep"处理，宁缺毋滥。
//
// runId 透传：本期没接 hook，不写 sourcing_run event；保留入参以备 P1-4b 集成。

const DEFAULT_MIN_CONFIDENCE = 0.7;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function buildSystemPrompt() {
  return [
    '你是一个招聘专家，根据 HR 给定的淘汰标准判断候选人是否应当被淘汰。',
    '只输出纯 JSON（不要 markdown 代码块、不要解释文字），格式：',
    '{"is_unfit": true|false, "confidence": 0~1的数字, "reason": "简要理由"}',
    'is_unfit=true 表示应当淘汰；confidence 是你对该判断的置信度。'
  ].join('\n');
}

function buildUserPrompt({ resumeText, candidate, criteria }) {
  const lines = [
    '## 淘汰标准',
    criteria || '(HR 未提供淘汰标准)',
    ''
  ];

  if (candidate && typeof candidate === 'object') {
    const meta = [];
    if (isNonEmptyString(candidate.name)) meta.push(`姓名：${candidate.name}`);
    if (isNonEmptyString(candidate.education)) meta.push(`学历：${candidate.education}`);
    if (isNonEmptyString(candidate.experience)) meta.push(`工作经验：${candidate.experience}`);
    if (isNonEmptyString(candidate.city)) meta.push(`城市：${candidate.city}`);
    if (meta.length > 0) {
      lines.push('## 候选人资料');
      lines.push(...meta);
      lines.push('');
    }
  }

  lines.push(
    '## 简历正文',
    String(resumeText).slice(0, 4000),
    '',
    '## 输出',
    '请严格按 JSON schema 输出，不要任何额外文字。'
  );

  return lines.join('\n');
}

function parseDecision(raw) {
  const cleaned = String(raw || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('llm_parse_failed:not_object');
  }

  return {
    isUnfit: parsed.is_unfit === true,
    confidence: isFiniteNumber(parsed.confidence) ? parsed.confidence : 0,
    reason: typeof parsed.reason === 'string' ? parsed.reason : ''
  };
}

class AiFilterEvaluator {
  constructor({ llmEvaluator, defaultMinConfidence = DEFAULT_MIN_CONFIDENCE } = {}) {
    this.llmEvaluator = llmEvaluator || null;
    this.defaultMinConfidence = isFiniteNumber(defaultMinConfidence)
      ? defaultMinConfidence
      : DEFAULT_MIN_CONFIDENCE;
  }

  async evaluate({ resumeText, candidate, config, runId } = {}) {
    // runId 透传保留：未来 P1-4b 接 hook 后用于写 sourcing_run event
    void runId;

    // 未跑 LLM 的 fail-open 路径用 confidence=1：表达"我 100% 确信不需要评估"。
    // 与 llm_error/llm_parse_failed 的 confidence=0 区分：那些是"想评估但失败"。
    // 下游若按 confidence 排序，disabled/no_resume_text 排在 high-confidence 桶，
    // llm_error 排在 low-confidence 桶，便于 audit 区分。
    if (!config || typeof config !== 'object' || config.enabled !== true) {
      return { skip: false, reason: 'disabled', confidence: 1 };
    }

    if (!isNonEmptyString(resumeText)) {
      return { skip: false, reason: 'no_resume_text', confidence: 1 };
    }

    if (!this.llmEvaluator || typeof this.llmEvaluator.chat !== 'function') {
      return { skip: false, reason: 'llm_error:no_evaluator', confidence: 0 };
    }

    const minConfidence = isFiniteNumber(config.min_confidence)
      ? config.min_confidence
      : this.defaultMinConfidence;

    const systemPrompt = buildSystemPrompt();
    const userPrompt = buildUserPrompt({
      resumeText,
      candidate,
      criteria: config.criteria || ''
    });

    let raw;
    try {
      raw = await this.llmEvaluator.chat({ systemPrompt, userPrompt });
    } catch (error) {
      const msg = error && error.message ? error.message : String(error);
      return { skip: false, reason: `llm_error:${msg}`, confidence: 0 };
    }

    let decision;
    try {
      decision = parseDecision(raw);
    } catch (error) {
      const msg = error && error.message ? error.message : String(error);
      return {
        skip: false,
        reason: msg.startsWith('llm_parse_failed') ? msg : `llm_parse_failed:${msg}`,
        confidence: 0
      };
    }

    if (!decision.isUnfit) {
      return {
        skip: false,
        reason: decision.reason || 'fit',
        confidence: decision.confidence
      };
    }

    if (decision.confidence < minConfidence) {
      return {
        skip: false,
        reason: 'low_confidence',
        confidence: decision.confidence
      };
    }

    return {
      skip: true,
      reason: decision.reason || 'unfit',
      confidence: decision.confidence
    };
  }
}

module.exports = {
  AiFilterEvaluator,
  DEFAULT_MIN_CONFIDENCE,
  buildSystemPrompt,
  buildUserPrompt,
  parseDecision
};
