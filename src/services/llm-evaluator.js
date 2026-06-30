class LlmEvaluator {
  constructor({
    apiBase = null,
    apiKey,
    model = null,
    maxTokens = 1024,
    temperature = 0.3,
    requestImpl = fetch,
    requestTimeoutMs = 60_000
  } = {}) {
    this.apiBase = typeof apiBase === 'string' && apiBase.trim()
      ? apiBase.replace(/\/+$/, '')
      : null;
    this.apiKey = apiKey;
    this.model = typeof model === 'string' && model.trim() ? model.trim() : null;
    this.maxTokens = maxTokens;
    this.temperature = temperature;
    this.requestImpl = requestImpl;
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs
      : 0;
  }

  async evaluateCandidate({ jobRequirement, candidateDetail, customRequirement, enterpriseKnowledge }) {
    const systemPrompt = [
      '你是一个招聘专家，负责判断候选人与岗位的匹配度。',
      '只输出纯 JSON，不要添加任何解释文字。'
    ].join('\n');

    const userPrompt = buildCandidateEvalPrompt({
      jobRequirement,
      candidateDetail,
      customRequirement,
      enterpriseKnowledge
    });

    const raw = await this.chat({ systemPrompt, userPrompt });
    return parseCandidateDecision(raw);
  }

  async chat({ systemPrompt, userPrompt }) {
    if (!this.apiBase || !this.apiKey || !this.model) {
      throw new Error('llm_not_configured');
    }
    const url = `${this.apiBase}/chat/completions`;
    const body = buildChatCompletionsRequestBody({
      apiBase: this.apiBase,
      model: this.model,
      maxTokens: this.maxTokens,
      temperature: this.temperature,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    });

    const fetchOptions = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
        'User-Agent': 'search-boss/source-loop'
      },
      body: JSON.stringify(body)
    };

    if (this.requestTimeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOptions.signal = AbortSignal.timeout(this.requestTimeoutMs);
    }

    let response;
    try {
      response = await this.requestImpl(url, fetchOptions);
    } catch (error) {
      const name = error?.name || '';
      const message = error?.message || String(error);
      if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout/i.test(message)) {
        throw new Error(`llm_request_timeout:${this.requestTimeoutMs}ms`);
      }
      throw error;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`llm_request_failed:${response.status}:${text.slice(0, 200)}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error('llm_empty_response');
    }

    return content.trim();
  }
}


function isVolcengineArkApiBase(apiBase) {
  if (!apiBase || typeof apiBase !== 'string') return false;
  try {
    const url = new URL(apiBase);
    return /(^|\.)volces\.com$/i.test(url.hostname)
      || /(^|\.)byteplus\.com$/i.test(url.hostname)
      || /(^|\.)volcengineapi\.com$/i.test(url.hostname);
  } catch (_error) {
    return /ark|volces|volcengine|byteplus/i.test(apiBase);
  }
}

function buildChatCompletionsRequestBody({
  apiBase,
  model,
  maxTokens = 1024,
  temperature = 0.3,
  messages = []
} = {}) {
  const body = {
    model,
    max_tokens: maxTokens,
    temperature,
    messages
  };

  if (isVolcengineArkApiBase(apiBase)) {
    body.thinking = { type: 'disabled' };
  }

  return body;
}

function buildCandidateEvalPrompt({ jobRequirement, candidateDetail, customRequirement, enterpriseKnowledge }) {
  const lines = [
    '## 岗位信息',
    jobRequirement || '(无详细岗位信息)',
    ''
  ];

  if (customRequirement) {
    lines.push('## 岗位定制要求', customRequirement, '');
  }

  if (enterpriseKnowledge) {
    lines.push('## 企业知识库', enterpriseKnowledge, '');
  }

  lines.push(
    '## 候选人信息',
    `姓名：${candidateDetail.name || '未知'}`,
    ''
  );

  // 结构化字段直接来自推荐卡片的 DOM（不是 canvas 还原文本，也不是 LLM 二次抽取），
  // 是该候选人最可信的事实层。先把它渲染成独立段，让模型把后面的简历原文当作补充语境，
  // 避免再去文本里猜城市/经验/学校/学历这种已经定死的字段。
  const profileLines = renderProfileLines(candidateDetail.profile);
  if (profileLines.length) {
    lines.push('## 候选人画像（已结构化采集，权威字段，请优先信任）');
    lines.push(...profileLines);
    lines.push('');
  }

  if (candidateDetail.detailText) {
    lines.push('## 候选人简历原文（补充上下文）');
    lines.push(candidateDetail.detailText.slice(0, 2000), '');
  }

  lines.push(
    '## 判断要求',
    '根据岗位要求和候选人信息，判断是否应该打招呼。',
    '硬性约束优先：城市、工作经验年限、学历、目标职能方向、明显不匹配项。',
    '返回纯 JSON（不要 markdown 代码块）：',
    '{"action":"greet"|"skip","tier":"A"|"B"|"C","reason":"简要原因","facts":{"city":"...","experience":"...","education":"...","matchPoints":["..."],"redFlags":["..."]}}'
  );

  return lines.join('\n');
}

function renderProfileLines(profile) {
  if (!profile || typeof profile !== 'object') return [];
  const lines = [];
  const push = (label, value) => {
    const v = typeof value === 'string' ? value.trim() : value;
    if (v) lines.push(`- ${label}：${v}`);
  };

  push('年龄', profile.age);
  push('工作经验', profile.experience);
  push('学历', profile.education);
  push('在职状态', profile.workStatus);
  push('性别', profile.gender);
  push('期望城市', profile.city);
  push('期望职位', profile.expectedPosition);
  push('期望薪资', profile.salary);
  push('活跃度', profile.activeText);
  push('最高学历就读院校', profile.school);

  if (Array.isArray(profile.tags) && profile.tags.length) {
    push('标签', profile.tags.filter(Boolean).join('、'));
  }

  if (Array.isArray(profile.workHistory) && profile.workHistory.length) {
    lines.push('- 工作经历：');
    for (const item of profile.workHistory) {
      const time = (item?.time || '').trim();
      const content = (item?.content || '').trim();
      if (time || content) lines.push(`  - ${[time, content].filter(Boolean).join('  ')}`);
    }
  }

  if (Array.isArray(profile.eduHistory) && profile.eduHistory.length) {
    lines.push('- 教育经历：');
    for (const item of profile.eduHistory) {
      const time = (item?.time || '').trim();
      const content = (item?.content || '').trim();
      if (time || content) lines.push(`  - ${[time, content].filter(Boolean).join('  ')}`);
    }
  }

  if (typeof profile.advantages === 'string' && profile.advantages.trim()) {
    push('个人优势', profile.advantages.trim().slice(0, 600));
  }

  return lines;
}

function parseCandidateDecision(raw) {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    const decision = JSON.parse(cleaned);
    const action = String(decision.action || '').toLowerCase();

    if (action !== 'greet' && action !== 'skip') {
      return {
        action: 'skip',
        tier: 'C',
        reason: 'llm_invalid_action',
        facts: decision.facts || {},
        raw: cleaned
      };
    }

    return {
      action,
      tier: String(decision.tier || 'C').toUpperCase(),
      reason: String(decision.reason || ''),
      facts: decision.facts || {},
      raw: cleaned
    };
  } catch (error) {
    return {
      action: 'skip',
      tier: 'C',
      reason: `llm_parse_failed:${error.message}`,
      facts: {},
      raw: cleaned
    };
  }
}

module.exports = {
  LlmEvaluator,
  buildChatCompletionsRequestBody,
  buildCandidateEvalPrompt,
  parseCandidateDecision
};
