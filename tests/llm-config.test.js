const test = require('node:test');
const assert = require('node:assert/strict');

const { testOpenAiCompatibleLlmConnection } = require('../src/services/llm-config');

test('testOpenAiCompatibleLlmConnection sends OpenAI-compatible chat completion request', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({ model: 'ep-test' })
    };
  };

  const result = await testOpenAiCompatibleLlmConnection({
    apiBase: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: 'ark-test-key',
    model: 'ep-test',
    fetchImpl
  });

  assert.equal(result.ok, true);
  assert.equal(result.model, 'ep-test');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer ark-test-key');

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'ep-test');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'ping' }]);
  assert.deepEqual(body.thinking, { type: 'disabled' });
});
