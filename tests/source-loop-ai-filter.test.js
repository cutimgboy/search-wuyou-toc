const test = require('node:test');
const assert = require('node:assert/strict');

const { AiFilterEvaluator } = require('../src/services/source-loop-ai-filter');

function makeStubLlm(handler) {
  let callCount = 0;
  const calls = [];
  return {
    async chat(args) {
      callCount += 1;
      calls.push(args);
      return handler(args);
    },
    get callCount() {
      return callCount;
    },
    get calls() {
      return calls;
    }
  };
}

test('config 缺失 -> skip=false, reason=disabled, llm 不被调用', async () => {
  const llm = makeStubLlm(() => {
    throw new Error('llm should not be called');
  });
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: 'some text',
    candidate: {},
    config: null,
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(result.confidence, 1);
  assert.equal(llm.callCount, 0);
});

test('config.enabled=false -> skip=false, reason=disabled', async () => {
  const llm = makeStubLlm(() => {
    throw new Error('should not be called');
  });
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: 'some text',
    candidate: {},
    config: { enabled: false, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'disabled');
  assert.equal(llm.callCount, 0);
});

test('resumeText 为空 -> skip=false, reason=no_resume_text', async () => {
  const llm = makeStubLlm(() => {
    throw new Error('should not be called');
  });
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'no_resume_text');
  assert.equal(llm.callCount, 0);
});

test('resumeText=null -> skip=false, reason=no_resume_text', async () => {
  const llm = makeStubLlm(() => {
    throw new Error('should not be called');
  });
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: null,
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'no_resume_text');
  assert.equal(llm.callCount, 0);
});

test('llm 返回 is_unfit=true 高置信 -> skip=true', async () => {
  const llm = makeStubLlm(() => JSON.stringify({
    is_unfit: true,
    confidence: 0.9,
    reason: '应届生'
  }));
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历内容：应届生',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰', min_confidence: 0.7 },
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.confidence, 0.9);
  assert.match(result.reason, /应届生/);
  assert.equal(llm.callCount, 1);
});

test('llm 返回 is_unfit=true 低置信 -> skip=false, reason=low_confidence', async () => {
  const llm = makeStubLlm(() => JSON.stringify({
    is_unfit: true,
    confidence: 0.5,
    reason: '看起来像应届生'
  }));
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰', min_confidence: 0.7 },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'low_confidence');
  assert.equal(result.confidence, 0.5);
});

test('llm 返回 is_unfit=false -> skip=false', async () => {
  const llm = makeStubLlm(() => JSON.stringify({
    is_unfit: false,
    confidence: 0.95,
    reason: '匹配'
  }));
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.confidence, 0.95);
});

test('llm chat 抛错 -> skip=false, reason 含 llm_error (fail-open)', async () => {
  const llm = makeStubLlm(() => {
    throw new Error('network down');
  });
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /^llm_error:/);
  assert.equal(result.confidence, 0);
});

test('llm 返回非 JSON 文本 -> fail-open', async () => {
  const llm = makeStubLlm(() => 'not a json at all');
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.match(result.reason, /llm_parse_failed|llm_error/);
});

test('llm 返回部分字段缺失 confidence -> 视为 0, low_confidence', async () => {
  const llm = makeStubLlm(() => JSON.stringify({
    is_unfit: true,
    reason: '应届生'
  }));
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰', min_confidence: 0.7 },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'low_confidence');
  assert.equal(result.confidence, 0);
});

test('min_confidence 边界: confidence=0.7 阈值=0.7 -> skip=true (>=)', async () => {
  const llm = makeStubLlm(() => JSON.stringify({
    is_unfit: true,
    confidence: 0.7,
    reason: '应届生'
  }));
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰', min_confidence: 0.7 },
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.confidence, 0.7);
});

test('min_confidence 默认 0.7: 不传 min_confidence, confidence=0.69 -> low_confidence', async () => {
  const llm = makeStubLlm(() => JSON.stringify({
    is_unfit: true,
    confidence: 0.69,
    reason: '应届生'
  }));
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'low_confidence');
});

test('llm 返回带 markdown code fence 的 JSON -> 也能解析', async () => {
  const llm = makeStubLlm(() => '```json\n{"is_unfit": true, "confidence": 0.9, "reason": "应届生"}\n```');
  const evaluator = new AiFilterEvaluator({ llmEvaluator: llm });
  const result = await evaluator.evaluate({
    resumeText: '简历',
    candidate: {},
    config: { enabled: true, criteria: '应届生淘汰' },
    runId: 'r1'
  });
  assert.equal(result.skip, true);
  assert.equal(result.confidence, 0.9);
});
