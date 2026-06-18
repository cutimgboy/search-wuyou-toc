// 列表初筛 — 在打开候选人详情 popup 前对推荐卡片做"是否值得打开"的决断。
// 流程（参考 docs/prds/recommend-filter-pipeline/v4.zh.md §②a / §②b）:
//   1) Tag whitelist: candidate.city ∈ expectCityWhitelist
//      AND candidate.expectPosition 包含 expectPositionWhitelist 任一关键词 → pass
//      → 直接 open detail, 不调 LLM。
//   2) Tag 未命中 + 已配置 LLM prompt → 调单卡 LLM, verdict-first JSON。
//   3) Tag 未命中 + 未配置 LLM → fall-pass（招聘场景宁放过等下游 AI 精筛/人工兜底）。
//   4) LLM 调用 / 解析失败 → fall-pass + 标记 reason 供日志诊断。
//
// 返回 { skip, source, verdict, reason, raw?, tagDetails? }
// - skip=true 表示"不要打开 detail popup，直接跳过该候选人"
// - source: 'pass-through'(完全未启用) | 'tag'(whitelist 命中) | 'llm'(LLM 决定) |
//           'fall-open'(规则不齐 / LLM 失败时的安全网放行)
//
// 设计原则:
// - 纯异步函数，只有 LLM 调用一个外部副作用，方便测试注入 stub
// - fail-open: 任何"想判但判不动"的路径都返回 skip=false（招聘误杀不可逆）
// - 不依赖 source-loop 内部 state, 不写 DB / 事件; 调用方负责落 sourcing_run event

const DEFAULT_SYSTEM_PROMPT = [
  '你是一个招聘专家，根据 HR 给定的初筛标准判断列表页候选人卡片是否值得打开详情页。',
  '只输出纯 JSON（不要 markdown 代码块、不要解释文字），格式：',
  '{"verdict":"pass"|"reject","reason":"简要理由"}',
  'verdict=pass 表示应当打开详情页继续评估；verdict=reject 表示明显不匹配可直接跳过。',
  '重要：当卡片字段缺失或证据不足时，输出 verdict=pass —— 下游 AI 精筛 / 人工会兜底。'
].join('\n');

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v !== '');
}

const CANDIDATE_ACTIVITY_VALUES = new Set(['在线', '刚刚活跃', '今日活跃']);

function normalizeCandidateActivityWhitelist(value) {
  return normalizeStringList(value)
    .filter((v) => CANDIDATE_ACTIVITY_VALUES.has(v));
}

function pickCandidateActivity(candidate) {
  if (candidate?.online === true) return '在线';
  const activeText = typeof candidate?.activeText === 'string' ? candidate.activeText.trim() : '';
  if (activeText === '在线') return '在线';
  if (activeText === '刚刚活跃') return '刚刚活跃';
  if (activeText === '今日活跃') return '今日活跃';
  return activeText;
}

function evaluateActivityMatch(candidate, whitelist) {
  if (!Array.isArray(whitelist) || whitelist.length === 0) {
    return { ruled: false, matched: false, candidateActivity: '' };
  }
  const candidateActivity = pickCandidateActivity(candidate);
  return {
    ruled: true,
    matched: candidateActivity !== '' && whitelist.includes(candidateActivity),
    candidateActivity
  };
}

function buildActivityRejectVerdict(activityMatch) {
  return {
    skip: true,
    source: 'activity',
    verdict: 'reject',
    reason: 'activity_not_in_whitelist',
    tagDetails: {
      candidateActivity: activityMatch?.candidateActivity || ''
    }
  };
}

function pickExpectPosition(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  if (isNonEmptyString(candidate.expectPosition)) return candidate.expectPosition;
  if (isNonEmptyString(candidate.expectedPosition)) return candidate.expectedPosition;
  return '';
}

// 把白名单条目展开成一个"可命中候选人 city 的集合":
//   - 条目本身始终保留(自身 exact match)
//   - 如果条目恰好是 CHINA_PROVINCES 里的一个市,把它下辖的区/县级市也加进来,
//     这样 HR 只选"北京"就能覆盖候选人 city="西城区"的情形
// (反向不成立: 选"西城区"不会覆盖"北京",因为父市不是子区的下属)
let _cityDistrictsMapCache = null;
function getCityDistrictsMap() {
  if (_cityDistrictsMapCache) return _cityDistrictsMapCache;
  let provinces = [];
  try {
    // 复用前端 picker 用的同一份地理数据,避免 server/client 两份分叉。
    // public/ 目录虽然语义上是前端静态文件,但这份文件用 dual-export 模式(同时
    // module.exports + window 赋值),Node 直接 require() 能拿到。后续若有人觉得
    // 这个路径不漂亮,可以把数据搬到 src/data/ 然后让 public/ 那份从中生成。
    ({ CHINA_PROVINCES: provinces } = require('../../public/china-cities.js'));
  } catch (_) {
    provinces = [];
  }
  const map = new Map();
  if (Array.isArray(provinces)) {
    for (const prov of provinces) {
      for (const city of (prov.cities || [])) {
        if (city && typeof city.city === 'string') {
          map.set(city.city, Array.isArray(city.districts) ? city.districts : []);
        }
      }
    }
  }
  _cityDistrictsMapCache = map;
  return map;
}

function buildCityMatchSet(whitelist) {
  const districtsMap = getCityDistrictsMap();
  const set = new Set();
  for (const entry of whitelist) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    set.add(trimmed);
    const districts = districtsMap.get(trimmed);
    if (districts) {
      for (const d of districts) set.add(d);
    }
  }
  return set;
}

// 候选人期望城市可能是多城 —— 沟通页简历面板里用 " & " 连接(也可能见到 、/ , ，),
// 例如 "杭州 & 北京"。语义:任一期望城市命中白名单即算城市匹配(候选人愿意去其中一座
// 白名单城市,就不该被拦)。单城市时 split 后仍是一个,行为不变。注意 '·' 是城市↔职位
// 的分隔符,不在这里拆。
function cityHitsWhitelist(cityRaw, whitelist) {
  const set = buildCityMatchSet(whitelist);
  return String(cityRaw || '')
    .split(/\s*[&、,，/]\s*/)
    .map((c) => c.trim())
    .filter(Boolean)
    .some((c) => set.has(c));
}

function evaluateTagMatch(candidate, cityWhitelist, positionKeywords) {
  const hasCityRule = cityWhitelist.length > 0;
  const hasPositionRule = positionKeywords.length > 0;
  if (!hasCityRule && !hasPositionRule) {
    return { ruled: false, matched: false };
  }

  const candidateCity = isNonEmptyString(candidate?.city) ? candidate.city.trim() : '';
  const candidateExpectPosition = pickExpectPosition(candidate);

  // 城市:把白名单展开成 "市本身 + 该市下辖区/县级市" 的集合,与候选人 city
  // 做 exact match。这样 HR 只选"北京"也能覆盖 candidate.city="西城区"。
  // 字段为空 → fail-open(不误杀)。
  let cityPass = !hasCityRule;
  if (hasCityRule) {
    if (!candidateCity) {
      cityPass = true; // fail-open
    } else {
      cityPass = cityHitsWhitelist(candidateCity, cityWhitelist);
    }
  }

  // 期望岗位：候选人填的是自由文本（"前端开发" / "Java 工程师"），用 substring 包含。
  // 大小写不敏感：HR 配 "java" 也要命中候选人写的 "Java" / "JAVA"（实测 BOSS 卡
  // 上大多数英文岗位名是首字母大写如 "Java/AI/Golang"，但 HR 配置时大小写常不固
  // 定，应由匹配层吸收这种差异而不是把负担甩给 HR）。字段为空时 fail-open。
  let positionPass = !hasPositionRule;
  if (hasPositionRule) {
    if (!candidateExpectPosition) {
      positionPass = true; // fail-open
    } else {
      const candidateLc = candidateExpectPosition.toLowerCase();
      positionPass = positionKeywords.some((kw) => {
        if (typeof kw !== 'string') return false;
        const kwLc = kw.trim().toLowerCase();
        return kwLc !== '' && candidateLc.includes(kwLc);
      });
    }
  }

  return {
    ruled: true,
    matched: cityPass && positionPass,
    cityPass,
    positionPass,
    candidateCity,
    candidateExpectPosition
  };
}

// 方案 A —— 期望工作地硬排除。
// 列表初筛里"城市白名单"原本只是"命中即免 LLM 的快速通过通道",不命中会 fall
// through 到 LLM / fall-open,导致期望工作地不符的候选人照样被打招呼。这里把城市
// 升级为硬规则:候选人期望工作地存在且不在白名单(cityPass===false)→ 直接 reject,
// 不再送 LLM、不 fall-open。
// 边界:仅当"配了城市白名单 且 候选人 city 非空 且 不命中"时 evaluateTagMatch 才
// 返回 cityPass=false;候选人卡片没解析出期望工作地(city 为空)时仍是 cityPass=true,
// 即保留 fail-open —— 不因卡片缺字段而误杀,这类候选人继续走详情复筛与 LLM 兜底。
// 期望岗位关键词维持原"软"语义(不命中仍交 LLM / fall-open),本次只动城市。
function isCityHardReject(tagMatch) {
  return Boolean(tagMatch && tagMatch.ruled && tagMatch.cityPass === false);
}

function buildCityRejectVerdict(tagMatch) {
  return {
    skip: true,
    source: 'tag',
    verdict: 'reject',
    reason: 'city_not_in_whitelist',
    tagDetails: {
      cityPass: tagMatch.cityPass,
      positionPass: tagMatch.positionPass,
      candidateCity: tagMatch.candidateCity,
      candidateExpectPosition: tagMatch.candidateExpectPosition
    }
  };
}

function buildUserPrompt({ candidate, criteria, enterpriseKnowledge }) {
  const lines = [];

  if (isNonEmptyString(criteria)) {
    lines.push('## 初筛标准', criteria.trim(), '');
  }
  if (isNonEmptyString(enterpriseKnowledge)) {
    lines.push('## 企业知识库（背景上下文）', enterpriseKnowledge.trim(), '');
  }

  lines.push('## 候选人卡片');
  const push = (label, value) => {
    if (isNonEmptyString(value)) lines.push(`- ${label}：${String(value).trim()}`);
  };
  push('姓名', candidate?.name);
  push('期望工作地', candidate?.city);
  push('期望岗位', pickExpectPosition(candidate));
  push('年龄', candidate?.age);
  push('工作经验', candidate?.experience);
  push('学历', candidate?.education);
  push('在职状态', candidate?.workStatus);
  push('期望薪资', candidate?.salary);
  push('活跃度', candidate?.activeText);
  push('就读院校', candidate?.school);
  push('个人优势', candidate?.advantages);

  if (Array.isArray(candidate?.tags) && candidate.tags.length) {
    const flat = candidate.tags.filter(Boolean).join('、');
    if (flat) push('标签', flat);
  }

  if (Array.isArray(candidate?.workHistory) && candidate.workHistory.length) {
    lines.push('- 工作经历：');
    for (const item of candidate.workHistory.slice(0, 4)) {
      const time = (item?.time || '').trim();
      const content = (item?.content || '').trim();
      if (time || content) lines.push(`  - ${[time, content].filter(Boolean).join('  ')}`);
    }
  }

  if (Array.isArray(candidate?.eduHistory) && candidate.eduHistory.length) {
    lines.push('- 教育经历：');
    for (const item of candidate.eduHistory.slice(0, 3)) {
      const time = (item?.time || '').trim();
      const content = (item?.content || '').trim();
      if (time || content) lines.push(`  - ${[time, content].filter(Boolean).join('  ')}`);
    }
  }

  lines.push('', '## 输出', '请严格按 JSON schema 输出，不要任何额外文字。');
  return lines.join('\n');
}

function parseListPrefilterVerdict(raw) {
  const cleaned = String(raw || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('llm_parse_failed:not_object');
  }
  const verdict = String(parsed.verdict || '').toLowerCase();
  if (verdict !== 'pass' && verdict !== 'reject') {
    throw new Error('llm_parse_failed:invalid_verdict');
  }
  return {
    verdict,
    reason: typeof parsed.reason === 'string' ? parsed.reason : ''
  };
}

async function evaluateListPrefilter({
  candidate,
  config,
  llmEvaluator,
  runId,
  systemPrompt: systemPromptOverride
} = {}) {
  void runId; // 调用方负责写事件; runId 入参保留供未来注入 hook

  const cityWhitelist = normalizeStringList(config?.expectCityWhitelist);
  const positionWhitelist = normalizeStringList(config?.expectPositionWhitelist);
  const activityWhitelist = normalizeCandidateActivityWhitelist(config?.candidateActivityWhitelist);
  const llmPrompt = isNonEmptyString(config?.llmPrompt) ? config.llmPrompt.trim() : '';
  const enterpriseKnowledge = isNonEmptyString(config?.enterpriseKnowledge)
    ? config.enterpriseKnowledge.trim()
    : '';

  const anyConfigured = cityWhitelist.length > 0
    || positionWhitelist.length > 0
    || activityWhitelist.length > 0
    || llmPrompt !== '';

  if (!anyConfigured) {
    return { skip: false, source: 'pass-through', verdict: 'pass', reason: 'disabled' };
  }

  const activityMatch = evaluateActivityMatch(candidate, activityWhitelist);
  if (activityMatch.ruled && !activityMatch.matched) {
    return buildActivityRejectVerdict(activityMatch);
  }

  if (activityMatch.ruled && cityWhitelist.length === 0 && positionWhitelist.length === 0 && !llmPrompt) {
    return {
      skip: false,
      source: 'activity',
      verdict: 'pass',
      reason: 'activity_match',
      tagDetails: {
        candidateActivity: activityMatch.candidateActivity
      }
    };
  }

  const tagMatch = evaluateTagMatch(candidate, cityWhitelist, positionWhitelist);
  if (tagMatch.ruled && tagMatch.matched) {
    return {
      skip: false,
      source: 'tag',
      verdict: 'pass',
      reason: 'tag_match',
      tagDetails: {
        cityPass: tagMatch.cityPass,
        positionPass: tagMatch.positionPass,
        candidateCity: tagMatch.candidateCity,
        candidateExpectPosition: tagMatch.candidateExpectPosition
      }
    };
  }

  // 期望工作地硬排除:不命中白名单直接 reject,不依赖是否配 LLM、不 fall-open。
  if (isCityHardReject(tagMatch)) {
    return buildCityRejectVerdict(tagMatch);
  }

  if (!llmPrompt) {
    return {
      skip: false,
      source: 'fall-open',
      verdict: 'pass',
      reason: tagMatch.ruled ? 'tag_fail_no_llm_fall_open' : 'no_rule_no_llm',
      tagDetails: tagMatch.ruled
        ? { cityPass: tagMatch.cityPass, positionPass: tagMatch.positionPass }
        : null
    };
  }

  if (!llmEvaluator || typeof llmEvaluator.chat !== 'function') {
    return {
      skip: false,
      source: 'fall-open',
      verdict: 'pass',
      reason: 'llm_unavailable_fall_open'
    };
  }

  const systemPrompt = isNonEmptyString(systemPromptOverride) ? systemPromptOverride : DEFAULT_SYSTEM_PROMPT;
  const userPrompt = buildUserPrompt({
    candidate,
    criteria: llmPrompt,
    enterpriseKnowledge
  });

  let raw;
  try {
    raw = await llmEvaluator.chat({ systemPrompt, userPrompt });
  } catch (error) {
    const msg = error && error.message ? error.message : String(error);
    return {
      skip: false,
      source: 'fall-open',
      verdict: 'pass',
      reason: `llm_error:${msg}`
    };
  }

  let decision;
  try {
    decision = parseListPrefilterVerdict(raw);
  } catch (error) {
    const msg = error && error.message ? error.message : String(error);
    return {
      skip: false,
      source: 'fall-open',
      verdict: 'pass',
      reason: msg.startsWith('llm_parse_failed') ? msg : `llm_parse_failed:${msg}`,
      raw
    };
  }

  return {
    skip: decision.verdict === 'reject',
    source: 'llm',
    verdict: decision.verdict,
    reason: decision.reason || (decision.verdict === 'pass' ? 'llm_pass' : 'llm_reject'),
    raw
  };
}

// ============================================================================
// Batch evaluator — 整页"一次性 LLM 评" 模式
// ============================================================================
//
// 调用方语义:每次 inspectRecommendList 拿到一页候选人后,把"还没评过"的子集
// 一次性丢进来 → 内部按 tag/LLM 两条路径出 verdict map(geekId -> result)→
// 上层维护一个跨轮 verdict 缓存,处理候选人时直接查表,免去 per-card LLM 调用。
//
// 设计点:
// - 只调一次 LLM, 候选人按数组序号 [1]..[N] 喂进去, response 也按 index 对齐
// - LLM 失败(throw / parse fail / 缺 entry / 非法 verdict)→ 该 entry fall-pass
// - Tag 命中的候选人不参与 LLM 调用(已经 pass), 节省 token
// - 不维护跨调用状态: 上层负责合并 map(本函数只看本次入参的子集)

const BATCH_SYSTEM_PROMPT = [
  '你是一个招聘专家，根据 HR 给定的初筛标准判断列表页候选人卡片是否值得打开详情页。',
  '我会一次性给你 N 张候选人卡片，请对每张独立评估，只输出 JSON 数组。',
  '严格要求：',
  '- 输出长度严格等于输入的 N',
  '- 数组顺序与输入序号 [1]..[N] 严格对应',
  '- 每项格式：{"index": <1..N>, "verdict": "pass"|"reject", "reason": "简要理由"}',
  '- 卡片信息不足以判断时输出 verdict=pass（下游 AI 精筛 / 人工会兜底）',
  '- 不要 markdown 代码块，不要任何额外解释文字'
].join('\n');

function renderCandidateForBatch(candidate, index) {
  const lines = [`[${index}]`];
  const push = (label, value) => {
    if (isNonEmptyString(value)) lines.push(`  ${label}：${String(value).trim()}`);
  };
  push('姓名', candidate?.name);
  push('期望工作地', candidate?.city);
  push('期望岗位', pickExpectPosition(candidate));
  push('年龄', candidate?.age);
  push('工作经验', candidate?.experience);
  push('学历', candidate?.education);
  push('在职状态', candidate?.workStatus);
  push('期望薪资', candidate?.salary);
  push('活跃度', candidate?.activeText);
  push('就读院校', candidate?.school);
  if (Array.isArray(candidate?.tags) && candidate.tags.length) {
    const t = candidate.tags.filter(Boolean).join('、');
    if (t) push('标签', t);
  }
  if (Array.isArray(candidate?.workHistory) && candidate.workHistory.length) {
    const wh = candidate.workHistory.slice(0, 3)
      .map((it) => [(it?.time || '').trim(), (it?.content || '').trim()].filter(Boolean).join(' '))
      .filter(Boolean)
      .join(' / ');
    if (wh) push('工作经历', wh);
  }
  const adv = (candidate?.advantages || '').trim();
  if (adv) push('个人优势', adv.slice(0, 300));
  return lines.join('\n');
}

function buildBatchUserPrompt({ candidates, criteria, enterpriseKnowledge }) {
  const lines = [];
  if (isNonEmptyString(criteria)) {
    lines.push('## 初筛标准', criteria.trim(), '');
  }
  if (isNonEmptyString(enterpriseKnowledge)) {
    lines.push('## 企业知识库（背景上下文）', enterpriseKnowledge.trim(), '');
  }
  lines.push(`## 候选人卡片列表（共 ${candidates.length} 张）`);
  for (let i = 0; i < candidates.length; i += 1) {
    lines.push(renderCandidateForBatch(candidates[i], i + 1));
  }
  lines.push('',
    '## 输出',
    `请按 JSON schema 输出长度严格为 ${candidates.length} 的数组，按序号 1..${candidates.length} 排列。`);
  return lines.join('\n');
}

function parseBatchVerdicts(raw, expectedN) {
  const cleaned = String(raw || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const parsed = JSON.parse(cleaned);
  if (!Array.isArray(parsed)) {
    throw new Error('llm_parse_failed:not_array');
  }
  // 按 index(1-based) 收齐 verdict; 容忍乱序 / 多余 / 缺失
  const byIndex = new Map();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const idx = Number(entry.index);
    if (!Number.isInteger(idx) || idx < 1 || idx > expectedN) continue;
    const v = String(entry.verdict || '').toLowerCase();
    if (v !== 'pass' && v !== 'reject') continue;
    byIndex.set(idx, {
      verdict: v,
      reason: typeof entry.reason === 'string' ? entry.reason : ''
    });
  }
  return byIndex;
}

async function evaluateListPrefilterPage({
  candidates,
  config,
  llmEvaluator,
  runId,
  systemPrompt: systemPromptOverride
} = {}) {
  void runId;

  const map = new Map();
  const stats = {
    total: 0,
    tagPass: 0,
    tagCityReject: 0,
    activityReject: 0,
    llmPass: 0,
    llmReject: 0,
    fallOpen: 0,
    skippedNoGeekId: 0
  };

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { map, stats };
  }

  const cityWhitelist = normalizeStringList(config?.expectCityWhitelist);
  const positionWhitelist = normalizeStringList(config?.expectPositionWhitelist);
  const activityWhitelist = normalizeCandidateActivityWhitelist(config?.candidateActivityWhitelist);
  const llmPrompt = isNonEmptyString(config?.llmPrompt) ? config.llmPrompt.trim() : '';
  const enterpriseKnowledge = isNonEmptyString(config?.enterpriseKnowledge)
    ? config.enterpriseKnowledge.trim()
    : '';
  const anyConfigured = cityWhitelist.length > 0
    || positionWhitelist.length > 0
    || activityWhitelist.length > 0
    || llmPrompt !== '';

  // 没有任何规则:所有候选人 pass-through, 不调 LLM
  if (!anyConfigured) {
    for (const c of candidates) {
      if (!c?.geekId) { stats.skippedNoGeekId += 1; continue; }
      map.set(c.geekId, { skip: false, source: 'pass-through', verdict: 'pass', reason: 'disabled' });
      stats.total += 1;
    }
    return { map, stats };
  }

  // Step 1: per-card tag whitelist 检查(同步、纯函数)
  const tagMiss = []; // 待 LLM 评估的子集
  for (const c of candidates) {
    if (!c?.geekId) { stats.skippedNoGeekId += 1; continue; }
    stats.total += 1;
    const activityMatch = evaluateActivityMatch(c, activityWhitelist);
    if (activityMatch.ruled && !activityMatch.matched) {
      map.set(c.geekId, buildActivityRejectVerdict(activityMatch));
      stats.activityReject += 1;
      continue;
    }
    if (activityMatch.ruled && cityWhitelist.length === 0 && positionWhitelist.length === 0 && !llmPrompt) {
      map.set(c.geekId, {
        skip: false,
        source: 'activity',
        verdict: 'pass',
        reason: 'activity_match',
        tagDetails: { candidateActivity: activityMatch.candidateActivity }
      });
      stats.tagPass += 1;
      continue;
    }
    const tagMatch = evaluateTagMatch(c, cityWhitelist, positionWhitelist);
    if (tagMatch.ruled && tagMatch.matched) {
      map.set(c.geekId, {
        skip: false,
        source: 'tag',
        verdict: 'pass',
        reason: 'tag_match',
        tagDetails: {
          cityPass: tagMatch.cityPass,
          positionPass: tagMatch.positionPass,
          candidateCity: tagMatch.candidateCity,
          candidateExpectPosition: tagMatch.candidateExpectPosition
        }
      });
      stats.tagPass += 1;
    } else if (isCityHardReject(tagMatch)) {
      // 期望工作地硬排除:不命中白名单直接 reject,不进 tagMiss(不送 LLM)。
      map.set(c.geekId, buildCityRejectVerdict(tagMatch));
      stats.tagCityReject += 1;
    } else {
      tagMiss.push({ candidate: c, tagMatch });
    }
  }

  // 无 tag-miss 或 没 LLM prompt → 剩下的都 fall-pass
  if (tagMiss.length === 0) {
    return { map, stats };
  }

  if (!llmPrompt) {
    for (const { candidate, tagMatch } of tagMiss) {
      map.set(candidate.geekId, {
        skip: false,
        source: 'fall-open',
        verdict: 'pass',
        reason: tagMatch.ruled ? 'tag_fail_no_llm_fall_open' : 'no_rule_no_llm'
      });
      stats.fallOpen += 1;
    }
    return { map, stats };
  }

  if (!llmEvaluator || typeof llmEvaluator.chat !== 'function') {
    for (const { candidate } of tagMiss) {
      map.set(candidate.geekId, {
        skip: false,
        source: 'fall-open',
        verdict: 'pass',
        reason: 'llm_unavailable_fall_open'
      });
      stats.fallOpen += 1;
    }
    return { map, stats };
  }

  // Step 2: 一次性 batch LLM 调用
  const systemPrompt = isNonEmptyString(systemPromptOverride) ? systemPromptOverride : BATCH_SYSTEM_PROMPT;
  const userPrompt = buildBatchUserPrompt({
    candidates: tagMiss.map((x) => x.candidate),
    criteria: llmPrompt,
    enterpriseKnowledge
  });

  let raw;
  try {
    raw = await llmEvaluator.chat({ systemPrompt, userPrompt });
  } catch (error) {
    const msg = error?.message || String(error);
    for (const { candidate } of tagMiss) {
      map.set(candidate.geekId, {
        skip: false,
        source: 'fall-open',
        verdict: 'pass',
        reason: `llm_error:${msg}`
      });
      stats.fallOpen += 1;
    }
    return { map, stats, llmError: msg };
  }

  let byIndex;
  try {
    byIndex = parseBatchVerdicts(raw, tagMiss.length);
  } catch (error) {
    const msg = error?.message || String(error);
    for (const { candidate } of tagMiss) {
      map.set(candidate.geekId, {
        skip: false,
        source: 'fall-open',
        verdict: 'pass',
        reason: msg.startsWith('llm_parse_failed') ? msg : `llm_parse_failed:${msg}`
      });
      stats.fallOpen += 1;
    }
    return { map, stats, llmParseError: msg, raw };
  }

  for (let i = 0; i < tagMiss.length; i += 1) {
    const { candidate } = tagMiss[i];
    const decision = byIndex.get(i + 1);
    if (!decision) {
      map.set(candidate.geekId, {
        skip: false,
        source: 'fall-open',
        verdict: 'pass',
        reason: 'llm_missing_entry_fall_open'
      });
      stats.fallOpen += 1;
    } else {
      map.set(candidate.geekId, {
        skip: decision.verdict === 'reject',
        source: 'llm',
        verdict: decision.verdict,
        reason: decision.reason || (decision.verdict === 'pass' ? 'llm_pass' : 'llm_reject')
      });
      if (decision.verdict === 'pass') stats.llmPass += 1;
      else stats.llmReject += 1;
    }
  }

  return { map, stats, raw };
}

module.exports = {
  evaluateListPrefilter,
  evaluateListPrefilterPage,
  evaluateTagMatch,
  buildCityMatchSet,
  cityHitsWhitelist,
  buildUserPrompt,
  buildBatchUserPrompt,
  parseListPrefilterVerdict,
  parseBatchVerdicts,
  DEFAULT_SYSTEM_PROMPT,
  BATCH_SYSTEM_PROMPT
};
