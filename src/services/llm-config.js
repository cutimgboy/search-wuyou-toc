// LLM 配置判定与连通性测试。从 app.js 抽离(P2),打破 server.js↔app.js 经 hasTocLlmConfig 的概念环。
// 配置真值优先级:config(env) > system_config(runtime) > app_settings(saved)。
const { normalizeNonEmptyString } = require('../utils/strings');
const { createPublicError } = require('../errors/app-error');
const { createSecureSettingsCodec } = require('./secure-settings-codec');
const { buildChatCompletionsRequestBody } = require('./llm-evaluator');
const { getAppSetting, decodeRuntimeConfigValue } = require('./app-settings-store');

function hasCompleteLlmConfig(values = {}) {
  return Boolean(
    normalizeNonEmptyString(values.apiBase)
    && normalizeNonEmptyString(values.apiKey)
    && normalizeNonEmptyString(values.model)
  );
}

async function hasTocLlmConfig({ pool, config = {}, settingsCodec = createSecureSettingsCodec() } = {}) {
  if (hasCompleteLlmConfig({
    apiBase: config.llmApiBase,
    apiKey: config.llmApiKey,
    model: config.llmModel
  })) {
    return true;
  }

  if (!pool?.query) return false;

  try {
    const result = await pool.query(
      "select key, value from system_config where key in ('llm_api_base','llm_api_key','llm_model')"
    );
    const runtimeConfig = Object.fromEntries(result.rows.map((row) => [
      row.key,
      decodeRuntimeConfigValue(row.key, row.value, settingsCodec)
    ]));
    if (hasCompleteLlmConfig({
      apiBase: runtimeConfig.llm_api_base,
      apiKey: runtimeConfig.llm_api_key,
      model: runtimeConfig.llm_model
    })) {
      return true;
    }
  } catch (_error) {}

  try {
    const [savedBase, savedKey, savedModel] = await Promise.all([
      getAppSetting(pool, 'llm_base_url', settingsCodec),
      getAppSetting(pool, 'llm_api_key', settingsCodec),
      getAppSetting(pool, 'llm_model', settingsCodec)
    ]);
    return hasCompleteLlmConfig({
      apiBase: savedBase,
      apiKey: savedKey,
      model: savedModel
    });
  } catch (_error) {
    return false;
  }
}

function buildOpenAiCompatibleChatCompletionsUrl(apiBase) {
  const url = new URL(apiBase);
  const pathName = url.pathname.replace(/\/+$/, '');
  if (!/\/chat\/completions$/i.test(pathName)) {
    url.pathname = `${pathName || ''}/chat/completions`;
  }
  url.search = '';
  return url.toString();
}

async function testOpenAiCompatibleLlmConnection({ apiBase, apiKey, model, fetchImpl = global.fetch }) {
  if (!fetchImpl) {
    throw createPublicError('llm_fetch_unavailable', '当前运行时不支持 fetch，无法测试 LLM 连通性。', 500);
  }

  let url;
  try {
    url = buildOpenAiCompatibleChatCompletionsUrl(apiBase);
  } catch (_error) {
    throw createPublicError('invalid_llm_api_base', 'LLM 接口地址格式不正确。', 400);
  }

  const started = Date.now();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(buildChatCompletionsRequestBody({
        apiBase,
        model,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
        temperature: 0
      })),
      signal: controller?.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw createPublicError('llm_test_timeout', 'LLM 连通性测试超时。', 504);
    }
    throw createPublicError('llm_test_failed', `LLM 连通性测试失败：${error.message}`, 502);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) {
    let text = '';
    try { text = await response.text(); } catch {}
    throw createPublicError('llm_test_failed', `LLM 连通性测试失败：${response.status}${text ? ` ${text.slice(0, 200)}` : ''}`, 502);
  }

  let payload = {};
  try { payload = await response.json(); } catch {}
  return {
    ok: true,
    model: payload.model || model,
    latencyMs: Date.now() - started,
    endpoint: url
  };
}

module.exports = {
  hasCompleteLlmConfig,
  hasTocLlmConfig,
  buildOpenAiCompatibleChatCompletionsUrl,
  testOpenAiCompatibleLlmConnection
};
