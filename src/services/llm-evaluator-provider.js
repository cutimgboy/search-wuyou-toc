const { LlmEvaluator } = require('./llm-evaluator');

// LLM evaluator 懒加载 provider(P6 从 server.js 抽出)。
// 配置优先级:env(config)> system_config(DB,经 settingsCodec 解密)。
// 设置变更经 resetLlmEvaluator 清缓存,下次 getLlmEvaluator 重新装载。
// llmEvaluatorProxy 注入 source/followup loop:每次调用都走最新 evaluator(支持热切换)。
function createLlmEvaluatorProvider({ pool, config = {}, settingsCodec = null } = {}) {
  async function getDbConfig(key) {
    try {
      const result = await pool.query('select value from system_config where key = $1', [key]);
      const value = result.rows[0]?.value || null;
      return settingsCodec && typeof settingsCodec.decrypt === 'function'
        ? settingsCodec.decrypt(key, value)
        : value;
    } catch { return null; }
  }

  function createLlmEvaluator({ apiBase, apiKey, model }) {
    if (!apiBase || !apiKey || !model) {
      return null;
    }
    return new LlmEvaluator({ apiBase, apiKey, model });
  }

  let _llmEvaluator = createLlmEvaluator({
    apiBase: config.llmApiBase,
    apiKey: config.llmApiKey,
    model: config.llmModel
  });

  async function getLlmEvaluator() {
    if (_llmEvaluator) return _llmEvaluator;
    const apiBase = await getDbConfig('llm_api_base');
    const apiKey = await getDbConfig('llm_api_key');
    const model = await getDbConfig('llm_model');
    _llmEvaluator = createLlmEvaluator({ apiBase, apiKey, model });
    return _llmEvaluator;
  }

  function resetLlmEvaluator() { _llmEvaluator = null; }

  const llmEvaluatorProxy = {
    async evaluateCandidate(...args) {
      const evaluator = await getLlmEvaluator();
      if (!evaluator) throw new Error('LLM 未配置，请在系统设置中配置 LLM 接口');
      return evaluator.evaluateCandidate(...args);
    },
    async chat(...args) {
      const evaluator = await getLlmEvaluator();
      if (!evaluator) throw new Error('LLM 未配置');
      return evaluator.chat(...args);
    }
  };

  return { getLlmEvaluator, resetLlmEvaluator, llmEvaluatorProxy };
}

module.exports = {
  createLlmEvaluatorProvider
};
