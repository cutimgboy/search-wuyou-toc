// PRD V3 §6.3.2 4 层筛选 C 层 — 简历关键词初筛（纯函数，不调 LLM）。
//
// 时机：候选人简历文本和资料字段已经到手（resume downloaded / candidate detail
// loaded）后调用。本期支持三类规则：
//
//   1. exclude_resume_text_keywords: string[]
//      简历正文 substring 匹配任一关键词 -> 命中
//   2. exclude_education: string[]
//      候选人 education 字段 trim 后与白名单做精确匹配 -> 命中
//   3. exclude_experience_below_years: number
//      candidate.experience 文本提取数字（正则 (\d+)\s*年），低于阈值 -> 命中
//
// 设计原则：
// - 纯函数；fail-open：候选人字段缺失或简历未到手 -> 该规则跳过判定，绝不误杀
// - 多规则不短路：命中任一即 skip=true，但仍把全部命中规则名收齐进 hits，便于
//   诊断（哪条规则把人拦下来）
// - 关键词匹配统一用 String.prototype.includes（与 B 层 expectPosition 一致）
// - 显式过滤掉数组里非字符串/空字符串元素，配置容错
//
// 边界（PRD §6.7.3）：能用规则判的就不调 LLM；C 层命中后调用方应直接淘汰，
// 不再进入 D 层（编排逻辑见 resume-stage-evaluator.js）。

const RULE_NAMES = {
  RESUME_TEXT_KEYWORDS: 'exclude_resume_text_keywords',
  EDUCATION: 'exclude_education',
  EXPERIENCE_BELOW_YEARS: 'exclude_experience_below_years'
};

const EXPERIENCE_YEARS_RE = /(\d+)\s*年/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function extractYears(experienceText) {
  if (!isNonEmptyString(experienceText)) return null;
  const match = experienceText.match(EXPERIENCE_YEARS_RE);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) ? num : null;
}

function evaluateResumeKeywordFilters({ resumeText, candidate, filters } = {}) {
  const hits = [];

  if (!filters || typeof filters !== 'object') {
    return { skip: false, hits };
  }

  // PRD §6.3.2 / §6.7.3：简历未到手不评估（fail-open，避免 race）。
  // resumeText 是"简历到手"的标志，未到手就把整个 C 层短路掉，连候选人字段
  // （education / experience）规则也不跑——保持"C 层只在简历到手后启用"语义。
  // 但允许 candidate=null 时，如果 resumeText 已到手，依旧能跑 resume_text 规则。
  if (!isNonEmptyString(resumeText)) {
    return { skip: false, hits };
  }

  // Rule 1: exclude_resume_text_keywords —— 简历正文 substring 命中
  const textKeywords = filters[RULE_NAMES.RESUME_TEXT_KEYWORDS];
  if (Array.isArray(textKeywords) && textKeywords.length > 0) {
    const text = resumeText;
    const hit = textKeywords.some((kw) => isNonEmptyString(kw) && text.includes(kw));
    if (hit) {
      hits.push(RULE_NAMES.RESUME_TEXT_KEYWORDS);
    }
  }

  // Rule 2: exclude_education —— 候选人 education 字段精确匹配
  // candidate=null 或缺字段 -> fail-open
  const eduList = filters[RULE_NAMES.EDUCATION];
  if (
    Array.isArray(eduList) &&
    eduList.length > 0 &&
    candidate &&
    typeof candidate === 'object' &&
    isNonEmptyString(candidate.education)
  ) {
    const candidateEdu = candidate.education.trim();
    const matched = eduList.some(
      (entry) => isNonEmptyString(entry) && entry.trim() === candidateEdu
    );
    if (matched) {
      hits.push(RULE_NAMES.EDUCATION);
    }
  }

  // Rule 3: exclude_experience_below_years —— 候选人经验年数 < 阈值
  // 提取失败（无年数文本 / 字段缺失） -> fail-open
  const expThreshold = filters[RULE_NAMES.EXPERIENCE_BELOW_YEARS];
  if (
    isFiniteNumber(expThreshold) &&
    candidate &&
    typeof candidate === 'object'
  ) {
    const years = extractYears(candidate.experience);
    if (years !== null && years < expThreshold) {
      hits.push(RULE_NAMES.EXPERIENCE_BELOW_YEARS);
    }
  }

  return {
    skip: hits.length > 0,
    hits,
    reason: hits.length > 0 ? hits.join(', ') : undefined
  };
}

module.exports = {
  evaluateResumeKeywordFilters,
  RULE_NAMES
};
