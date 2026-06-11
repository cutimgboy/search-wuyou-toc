const test = require('node:test');
const assert = require('node:assert/strict');

const { LlmEvaluator, buildCandidateEvalPrompt, parseCandidateDecision } = require('../src/services/llm-evaluator');

test('parseCandidateDecision parses valid greet decision', () => {
  const result = parseCandidateDecision(
    '{"action":"greet","tier":"A","reason":"城市匹配，经验丰富","facts":{"city":"北京","experience":"5年"}}'
  );

  assert.equal(result.action, 'greet');
  assert.equal(result.tier, 'A');
  assert.equal(result.reason, '城市匹配，经验丰富');
  assert.deepEqual(result.facts, { city: '北京', experience: '5年' });
});

test('parseCandidateDecision parses valid skip decision', () => {
  const result = parseCandidateDecision(
    '{"action":"skip","tier":"C","reason":"城市不匹配","facts":{"city":"上海","redFlags":["城市不符"]}}'
  );

  assert.equal(result.action, 'skip');
  assert.equal(result.tier, 'C');
});

test('parseCandidateDecision strips markdown code fences', () => {
  const result = parseCandidateDecision(
    '```json\n{"action":"greet","tier":"B","reason":"ok","facts":{}}\n```'
  );

  assert.equal(result.action, 'greet');
  assert.equal(result.tier, 'B');
});

test('parseCandidateDecision defaults to skip on invalid action', () => {
  const result = parseCandidateDecision('{"action":"maybe","tier":"B","reason":"unsure","facts":{}}');

  assert.equal(result.action, 'skip');
  assert.equal(result.reason, 'llm_invalid_action');
});

test('parseCandidateDecision defaults to skip on invalid JSON', () => {
  const result = parseCandidateDecision('this is not json');

  assert.equal(result.action, 'skip');
  assert.match(result.reason, /llm_parse_failed/);
});

test('buildCandidateEvalPrompt includes job and candidate info', () => {
  const prompt = buildCandidateEvalPrompt({
    jobRequirement: '岗位名称：健康顾问',
    candidateDetail: { name: '张三', detailText: '5年健康管理经验，本科学历' },
    customRequirement: '需要有营养师资格证'
  });

  assert.match(prompt, /健康顾问/);
  assert.match(prompt, /张三/);
  assert.match(prompt, /5年健康管理经验/);
  assert.match(prompt, /营养师资格证/);
});

test('buildCandidateEvalPrompt includes structured profile block when profile is provided', () => {
  // 这条契约：DOM 已经结构化拿到的字段必须以"权威字段"形式出现在 prompt 里，
  // 不能让 LLM 再去 detailText 里二次抽取——那样既低效，也会复活"26届应届被读成26年"这种坑。
  const prompt = buildCandidateEvalPrompt({
    jobRequirement: '岗位名称：销售',
    candidateDetail: {
      name: '朱沛',
      detailText: '简历正文……',
      profile: {
        age: '22岁',
        experience: '应届生',
        education: '本科',
        workStatus: '应届生',
        city: '大连',
        expectedPosition: '销售',
        salary: '6-7K',
        school: '某大学',
        tags: ['名企大厂经历'],
        workHistory: [{ time: '2025.02 至今', content: '某公司 销售实习生' }],
        eduHistory: [{ time: '2022 2026', content: '某大学 工商管理 本科' }]
      }
    },
    customRequirement: null
  });

  assert.match(prompt, /候选人画像/);
  assert.match(prompt, /权威字段/);
  assert.match(prompt, /22岁/);
  assert.match(prompt, /应届生/);
  assert.match(prompt, /大连/);
  assert.match(prompt, /某大学/);
  assert.match(prompt, /6-7K/);
  // 工作经历 / 教育经历应渲染成可读的 bullet
  assert.match(prompt, /2025\.02 至今/);
  assert.match(prompt, /某大学 工商管理 本科/);
  // 简历原文还要在，作为补充上下文
  assert.match(prompt, /简历原文/);
});

test('buildCandidateEvalPrompt omits profile section when profile is missing', () => {
  // 没有 profile 时不能凭空写一个空段，否则 prompt 会带误导性的"权威"标题。
  const prompt = buildCandidateEvalPrompt({
    jobRequirement: '岗位',
    candidateDetail: { name: '张三', detailText: '简历内容' },
    customRequirement: null
  });
  assert.ok(!prompt.includes('候选人画像'));
});

test('buildCandidateEvalPrompt works without custom requirement', () => {
  const prompt = buildCandidateEvalPrompt({
    jobRequirement: '岗位名称：前端工程师',
    candidateDetail: { name: '李四', detailText: 'React专家' },
    customRequirement: null
  });

  assert.match(prompt, /前端工程师/);
  assert.match(prompt, /李四/);
  assert.ok(!prompt.includes('岗位定制要求'));
});

test('LlmEvaluator evaluateCandidate calls API and parses response', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: '{"action":"greet","tier":"A","reason":"good match","facts":{"city":"北京"}}'
          }
        }]
      })
    };
  };

  const evaluator = new LlmEvaluator({
    apiBase: 'https://example.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    requestImpl: mockFetch
  });

  const result = await evaluator.evaluateCandidate({
    jobRequirement: '岗位名称：测试',
    candidateDetail: { name: '王五', detailText: '测试工程师' },
    customRequirement: null
  });

  assert.equal(result.action, 'greet');
  assert.equal(result.tier, 'A');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /example\.com\/v1\/chat\/completions/);

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'test-model');
  assert.equal(body.messages.length, 2);
});



test('LlmEvaluator disables Volcengine ARK thinking mode by default', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"action":"skip","tier":"C","reason":"ok","facts":{}}' } }]
      })
    };
  };

  const evaluator = new LlmEvaluator({
    apiBase: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: 'test-key',
    model: 'ep-test-thinking-model',
    requestImpl: mockFetch
  });

  await evaluator.evaluateCandidate({
    jobRequirement: '测试',
    candidateDetail: { name: '测试', detailText: '' },
    customRequirement: null
  });

  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.thinking, { type: 'disabled' });
});

test('LlmEvaluator does not send ARK thinking parameter to generic OpenAI-compatible endpoints', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"action":"skip","tier":"C","reason":"ok","facts":{}}' } }]
      })
    };
  };

  const evaluator = new LlmEvaluator({
    apiBase: 'https://example.com/v1',
    apiKey: 'test-key',
    model: 'generic-model',
    requestImpl: mockFetch
  });

  await evaluator.evaluateCandidate({
    jobRequirement: '测试',
    candidateDetail: { name: '测试', detailText: '' },
    customRequirement: null
  });

  const body = JSON.parse(calls[0].options.body);
  assert.equal(Object.hasOwn(body, 'thinking'), false);
});
test('LlmEvaluator wraps fetch abort/timeout errors into llm_request_timeout', async () => {
  const mockFetch = async () => {
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    throw error;
  };

  const evaluator = new LlmEvaluator({
    apiBase: 'https://example.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    requestImpl: mockFetch,
    requestTimeoutMs: 50
  });

  await assert.rejects(
    () => evaluator.evaluateCandidate({
      jobRequirement: '测试',
      candidateDetail: { name: '测试', detailText: '' },
      customRequirement: null
    }),
    /llm_request_timeout/
  );
});

test('LlmEvaluator passes AbortSignal to fetch when timeout is configured', async () => {
  const calls = [];
  const mockFetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: '{"action":"skip","tier":"C","reason":"ok","facts":{}}' } }]
      })
    };
  };

  const evaluator = new LlmEvaluator({
    apiBase: 'https://example.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    requestImpl: mockFetch,
    requestTimeoutMs: 5_000
  });

  await evaluator.evaluateCandidate({
    jobRequirement: '测试',
    candidateDetail: { name: '测试', detailText: '' },
    customRequirement: null
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].options.signal, 'fetch should receive an AbortSignal when timeout configured');
});

test('LlmEvaluator throws on API error', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 429,
    text: async () => 'rate limited'
  });

  const evaluator = new LlmEvaluator({
    apiBase: 'https://example.com/v1',
    apiKey: 'test-key',
    model: 'test-model',
    requestImpl: mockFetch
  });

  await assert.rejects(
    () => evaluator.evaluateCandidate({
      jobRequirement: '测试',
      candidateDetail: { name: '测试', detailText: '' },
      customRequirement: null
    }),
    /llm_request_failed:429/
  );
});
