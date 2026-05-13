const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateResumeStageFilters } = require('../src/services/resume-stage-evaluator');
const { AiFilterEvaluator } = require('../src/services/source-loop-ai-filter');

function makeStubLlm(handler = () => JSON.stringify({ is_unfit: false, confidence: 0.9, reason: 'ok' })) {
  let callCount = 0;
  return {
    async chat(args) {
      callCount += 1;
      return handler(args);
    },
    get callCount() {
      return callCount;
    }
  };
}

test('C 命中 -> 不调 D, layer=C', async () => {
  const llm = makeStubLlm();
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: '本人是 2026 届应届生',
    candidate: {},
    jobContext: {
      resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] },
      aiFilterConfig: { enabled: true, criteria: '应届生淘汰' }
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.layer, 'C');
  assert.ok(Array.isArray(result.hits));
  assert.equal(llm.callCount, 0, 'C 命中后不应调用 D 层 llm');
});

test('C 未命中 + D 配置 -> 调 D, D 命中 -> layer=D', async () => {
  const llm = makeStubLlm(() => JSON.stringify({ is_unfit: true, confidence: 0.9, reason: '转行候选人' }));
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: '5年Java经验',
    candidate: {},
    jobContext: {
      resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] },
      aiFilterConfig: { enabled: true, criteria: '转行候选人淘汰' }
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.layer, 'D');
  assert.equal(result.confidence, 0.9);
  assert.equal(llm.callCount, 1);
});

test('C 未配置 + D 配置 -> 调 D', async () => {
  const llm = makeStubLlm(() => JSON.stringify({ is_unfit: true, confidence: 0.85, reason: 'reason' }));
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: '5年Java经验',
    candidate: {},
    jobContext: {
      resumeKeywordFilters: null,
      aiFilterConfig: { enabled: true, criteria: '转行淘汰' }
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.layer, 'D');
  assert.equal(llm.callCount, 1);
});

test('C 未配置 + D 未配置 -> keep, layer=null', async () => {
  const llm = makeStubLlm();
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: '简历内容',
    candidate: {},
    jobContext: {
      resumeKeywordFilters: null,
      aiFilterConfig: null
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.layer, null);
  assert.equal(llm.callCount, 0);
});

test('C 未命中 + D 未命中 -> keep, layer=null', async () => {
  const llm = makeStubLlm(() => JSON.stringify({ is_unfit: false, confidence: 0.95, reason: '匹配' }));
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: '5年Java经验',
    candidate: {},
    jobContext: {
      resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] },
      aiFilterConfig: { enabled: true, criteria: '应届生淘汰' }
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.layer, null);
  assert.equal(llm.callCount, 1);
});

test('C 配置但 resumeText=null -> C skip(fail-open), 仍走 D（D 也因 no_resume_text fail-open）', async () => {
  const llm = makeStubLlm();
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: null,
    candidate: { education: '本科' },
    jobContext: {
      resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] },
      aiFilterConfig: { enabled: true, criteria: '应届生淘汰' }
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.layer, null);
});

test('C 命中其他规则 (education) -> 不调 D, hits 含 exclude_education', async () => {
  const llm = makeStubLlm();
  const aiEvaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluateResumeStageFilters({
    resumeText: '简历正文',
    candidate: { education: '大专以下' },
    jobContext: {
      resumeKeywordFilters: { exclude_education: ['大专以下'] },
      aiFilterConfig: { enabled: true, criteria: '应届生淘汰' }
    },
    aiFilterEvaluator: aiEvaluator,
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.layer, 'C');
  assert.ok(result.hits.includes('exclude_education'));
  assert.equal(llm.callCount, 0);
});
