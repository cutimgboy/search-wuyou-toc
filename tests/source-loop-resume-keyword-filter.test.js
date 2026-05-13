const test = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateResumeKeywordFilters,
  RULE_NAMES
} = require('../src/services/source-loop-resume-keyword-filter');

test('filters=null -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: 'some resume text',
    candidate: { education: '本科', experience: '5年' },
    filters: null
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('filters={} -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: 'some resume text',
    candidate: { education: '本科', experience: '5年' },
    filters: {}
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('resumeText=null with non-empty filters -> skip=false (fail-open: 简历未到手不评估)', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: null,
    candidate: { education: '本科', experience: '1年' },
    filters: {
      exclude_resume_text_keywords: ['应届生'],
      exclude_education: ['大专以下'],
      exclude_experience_below_years: 3
    }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('resumeText=undefined with filters -> skip=false (fail-open)', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: undefined,
    candidate: { education: '本科' },
    filters: { exclude_resume_text_keywords: ['应届生'] }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_resume_text_keywords 命中 -> skip=true, hits 列出', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '本人是 2026 届应届生，求实习机会。',
    candidate: {},
    filters: { exclude_resume_text_keywords: ['应届生', '实习'] }
  });
  assert.equal(result.skip, true);
  assert.ok(result.hits.includes(RULE_NAMES.RESUME_TEXT_KEYWORDS));
});

test('exclude_resume_text_keywords 未命中 -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '5年Java后端开发经验，曾在某大厂主导高并发系统。',
    candidate: {},
    filters: { exclude_resume_text_keywords: ['应届生', '实习'] }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_education 精确匹配命中 -> skip=true', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: { education: '大专以下' },
    filters: { exclude_education: ['大专以下'] }
  });
  assert.equal(result.skip, true);
  assert.ok(result.hits.includes(RULE_NAMES.EDUCATION));
});

test('exclude_education 学历不匹配 -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: { education: '本科' },
    filters: { exclude_education: ['大专以下', '高中'] }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_education 候选人 education 字段缺失 -> fail-open', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: {},
    filters: { exclude_education: ['大专以下'] }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_experience_below_years: 候选人 5年 + 阈值 3 -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: { experience: '5年' },
    filters: { exclude_experience_below_years: 3 }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_experience_below_years: 候选人 1年 + 阈值 3 -> skip=true', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: { experience: '1年' },
    filters: { exclude_experience_below_years: 3 }
  });
  assert.equal(result.skip, true);
  assert.ok(result.hits.includes(RULE_NAMES.EXPERIENCE_BELOW_YEARS));
});

test('exclude_experience_below_years: 候选人 "5年以上" 字段提取数字 -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: { experience: '5年以上' },
    filters: { exclude_experience_below_years: 3 }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_experience_below_years: 候选人缺 experience 字段 -> fail-open', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: {},
    filters: { exclude_experience_below_years: 3 }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_experience_below_years: experience 文本无年数 -> fail-open', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: { experience: '应届' },
    filters: { exclude_experience_below_years: 3 }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('多规则同时命中 -> hits 包含全部命中项', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '本人是应届生，找实习机会',
    candidate: { education: '大专以下', experience: '0年' },
    filters: {
      exclude_resume_text_keywords: ['应届生'],
      exclude_education: ['大专以下'],
      exclude_experience_below_years: 3
    }
  });
  assert.equal(result.skip, true);
  assert.equal(result.hits.length, 3);
  assert.ok(result.hits.includes(RULE_NAMES.RESUME_TEXT_KEYWORDS));
  assert.ok(result.hits.includes(RULE_NAMES.EDUCATION));
  assert.ok(result.hits.includes(RULE_NAMES.EXPERIENCE_BELOW_YEARS));
});

test('exclude_resume_text_keywords 数组中混合空字符串 / 非字符串 -> 不崩, 仍可命中有效 keyword', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '本人是 2026 届应届生',
    candidate: {},
    filters: { exclude_resume_text_keywords: ['', null, 123, '应届生', undefined] }
  });
  assert.equal(result.skip, true);
  assert.ok(result.hits.includes(RULE_NAMES.RESUME_TEXT_KEYWORDS));
});

test('exclude_resume_text_keywords 数组只有非法值 -> skip=false', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '本人是 2026 届应届生',
    candidate: {},
    filters: { exclude_resume_text_keywords: ['', null, 123] }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('exclude_resume_text_keywords 空数组 -> skip=false (无规则)', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '应届生',
    candidate: {},
    filters: { exclude_resume_text_keywords: [] }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('candidate=null with filters that need candidate fields -> fail-open', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '一些简历正文',
    candidate: null,
    filters: {
      exclude_education: ['大专以下'],
      exclude_experience_below_years: 3
    }
  });
  assert.equal(result.skip, false);
  assert.deepEqual(result.hits, []);
});

test('candidate=null with resumeText keyword rule still applies', () => {
  const result = evaluateResumeKeywordFilters({
    resumeText: '应届生',
    candidate: null,
    filters: { exclude_resume_text_keywords: ['应届生'] }
  });
  assert.equal(result.skip, true);
  assert.ok(result.hits.includes(RULE_NAMES.RESUME_TEXT_KEYWORDS));
});
