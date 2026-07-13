// 纯函数 / 常量 helper —— 从 source-loop-service.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。

// 与 followup-loop 同款：错误消息里追加的 |details=<json> 段是诊断 payload，
// 用来把"页面已被打回登录页 / 风控验证页"的信号回送给上层失败收口。
const RECOMMEND_DETAILS_SEP = '|details=';

function parseRecommendErrorDetails(error) {
  if (error && error.details && typeof error.details === 'object') {
    return error.details;
  }
  const message = error?.message || '';
  const idx = message.indexOf(RECOMMEND_DETAILS_SEP);
  if (idx === -1) return null;
  try {
    return JSON.parse(message.slice(idx + RECOMMEND_DETAILS_SEP.length));
  } catch (_) {
    return null;
  }
}

function cleanRecommendErrorMessage(error) {
  const message = error?.message || '';
  const idx = message.indexOf(RECOMMEND_DETAILS_SEP);
  return idx === -1 ? message : message.slice(0, idx);
}

function buildJitteredPollDelay({ baseMs, random = Math.random } = {}) {
  const base = Math.max(0, Math.floor(Number(baseMs) || 0));
  if (base <= 0) return 0;
  const safeRandom = typeof random === 'function' ? random : Math.random;
  const min = Math.max(1, Math.round(base * 0.7));
  const max = Math.max(min, Math.round(base * 1.4));
  return min + Math.floor(Math.max(0, Math.min(0.999999, safeRandom())) * (max - min + 1));
}

// jobContext.recommendFilters JSONB 里挂着 V4 列表初筛配置:
//   - candidateListSource: 候选列表来源（recommend=推荐 / latest=最新）
//   - candidateActivityWhitelist: 候选人列表活跃状态白名单（在线 / 刚刚活跃 / 今日活跃）
//   - expectCityWhitelist: 期望工作地白名单（字符串数组，exact match BOSS 城市）
//   - expectPositionWhitelist: 期望岗位关键词白名单（substring match）
//   - listPrefilterLlmPrompt: HR 自由文本，描述初筛标准（留空 = 不启用 LLM 兜底）
// recommend_filters 同时还存 BOSS 推荐筛选条件（年龄 / 学历 / 经验等），所以这里
// 只挑列表初筛相关的字段，并把企业知识库一并塞进来，作为 LLM systemPrompt 的背景。
function buildListPrefilterConfig(jobContext) {
  const rf = jobContext?.recommendFilters;
  if (!rf || typeof rf !== 'object') return null;
  const candidateListSource = rf.candidateListSource === 'latest' ? 'latest' : 'recommend';
  const candidateActivityWhitelist = Array.isArray(rf.candidateActivityWhitelist)
    ? rf.candidateActivityWhitelist.filter((v) => {
        if (typeof v !== 'string') return false;
        const t = v.trim();
        if (!['在线', '刚刚活跃', '今日活跃'].includes(t)) return false;
        return candidateListSource !== 'latest' || t !== '在线';
      })
    : [];
  return {
    candidateListSource,
    candidateActivityWhitelist,
    expectCityWhitelist: Array.isArray(rf.expectCityWhitelist) ? rf.expectCityWhitelist : [],
    expectPositionWhitelist: Array.isArray(rf.expectPositionWhitelist) ? rf.expectPositionWhitelist : [],
    llmPrompt: typeof rf.listPrefilterLlmPrompt === 'string' ? rf.listPrefilterLlmPrompt : '',
    enterpriseKnowledge: typeof jobContext.enterpriseKnowledge === 'string' ? jobContext.enterpriseKnowledge : ''
  };
}

function normalizeRecommendTab(value) {
  return value === 'latest' ? 'latest' : 'default';
}

function parseCardText(text) {
  const result = { name: '', city: '', education: '', experience: '', school: '' };
  if (!text) return result;

  // Name: after optional salary prefix like "5-7K"
  const nameMatch = text.replace(/^\d+-\d+K\s*/, '').split(/\s/)[0];
  if (nameMatch) result.name = nameMatch;

  // Experience: "4年" or "10年以上".
  // 如果卡片里出现"应届"/"在校"，那 "26年" 之类大概率是 "26届" 应届生（毕业年份），
  // 而不是工作年限——直接归一为 "应届生"，避免毕业年被当成工作年。
  if (/应届|在校/.test(text)) {
    result.experience = '应届生';
  } else {
    const expMatch = text.match(/(\d+年(?:以上)?)/);
    if (expMatch) result.experience = expMatch[1];
  }

  // Education: 本科/大专/硕士/博士 (first occurrence in the header area)
  const eduMatch = text.match(/(?:^[^期]*?)(本科|大专|硕士|博士)/);
  if (eduMatch) result.education = eduMatch[1];

  // City: after "期望" keyword
  const cityMatch = text.match(/期望\s+(\S+)/);
  if (cityMatch) result.city = cityMatch[1];

  // School: last education entry pattern "YYYY YYYY <school> <major> <degree>"
  // Education entries look like: "2020 2024 贵州中医药大学时珍学院 健康服务与管理 本科"
  const schoolMatches = [...text.matchAll(/(?:^|\s)(\d{4})\s+(\d{4})\s+(\S+)\s+\S+\s+(?:本科|大专|硕士|博士)/g)];
  if (schoolMatches.length > 0) {
    result.school = schoolMatches[schoolMatches.length - 1][3];
  }

  return result;
}

function buildJobRequirementText(jobContext) {
  const parts = [];

  if (jobContext.jobName) {
    parts.push(`岗位名称：${jobContext.jobName}`);
  }
  if (jobContext.city) {
    parts.push(`工作城市：${jobContext.city}`);
  }
  if (jobContext.salary) {
    parts.push(`薪资范围：${jobContext.salary}`);
  }
  if (jobContext.jdText) {
    parts.push(`岗位描述：${jobContext.jdText.slice(0, 500)}`);
  }
  if (jobContext.customRequirement) {
    parts.push(`特殊要求：${jobContext.customRequirement}`);
  }
  if (jobContext.enterpriseKnowledge) {
    parts.push(`企业知识库：${jobContext.enterpriseKnowledge}`);
  }

  return parts.join('\n') || '(无岗位信息)';
}

function buildRecommendInitialUrl(jobId) {
  if (!jobId) {
    return 'https://www.zhipin.com/web/chat/recommend';
  }

  return `https://www.zhipin.com/web/chat/recommend?jobid=${encodeURIComponent(jobId)}`;
}


function isBossHostname(hostname) {
  return hostname === 'zhipin.com' || hostname.endsWith('.zhipin.com');
}

// 推荐页 URL 判定的唯一权威定义。BOSS 有两个合法推荐路由(/web/chat/recommend 与
// /web/boss/recommend),寻源页面归属守卫与 followup 的停靠判定都必须认全 —— 历史上
// 两处各写一份导致守卫漏认备用路由、把合法推荐页误判成"被人工切走"。
// 刻意只做 hostname + pathname 精确匹配、不摸 query:安全验证页有独立 pathname,
// 精确匹配已天然排除;而 query 里的 jobid 是随机 encrypt 串,旧版 /verify|safe/i
// 正则扫 search 会被偶发含 "safe" 子串的 id 误杀(守卫侧误杀=该岗位反复软停)。
function isRecommendPageUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return isBossHostname(url.hostname)
      && (url.pathname === '/web/chat/recommend' || url.pathname === '/web/boss/recommend');
  } catch (_) {
    return false;
  }
}

function nextLocalDayStartIso(referenceDate = new Date()) {
  const next = new Date(referenceDate);
  next.setHours(24, 0, 0, 0);
  return next.toISOString();
}

// BOSS 付费/权益拦截弹层会被 classifyReason 细分成三类:沟通(打招呼)、查看(看简历)、
// 下载(简历库)。三者都意味着"今日某项权益已耗尽,继续点只会撞墙",都应触发停排。
// 历史上只认 boss_chat_quota_exhausted,导致详情页"查看/下载"墙被漏判 —— 这里集中收口。
const QUOTA_EXHAUSTED_REASONS = new Set([
  'boss_chat_quota_exhausted',
  'boss_view_quota_exhausted',
  'boss_resume_quota_exhausted'
]);

function isQuotaExhaustedReason(reason) {
  return QUOTA_EXHAUSTED_REASONS.has(reason);
}

const BOSS_THIRD_PARTY_TOOL_WARNING = 'boss_third_party_tool_warning';

const AUTH_BLOCKED_REASONS = new Set([
  'boss_login_required',
  'boss_risk_verify_blocked',
  BOSS_THIRD_PARTY_TOOL_WARNING
]);

function isAuthBlockedReason(reason) {
  return AUTH_BLOCKED_REASONS.has(reason);
}

// 确定性"选岗失败":目标岗位在 BOSS 推荐页岗位下拉里选不中 —— 已下线 / 不在该账号名下 /
// 同名歧义。这类失败重试再多也不会变好(DOM 不会凭空多出该岗位),必须在 slot_run 内熔断,
// 否则 ~60s 的 plan ticker 会对一个永远选不中的岗位无限重试(线上实测单日 217 次/5h,
// 反复开浏览器导航截图拖垮客户端)。与 quota/auth 停摆同构,只是收口在 slot_run 内、不写账号级停摆。
const DETERMINISTIC_JOB_FAILURE_REASONS = new Set([
  'boss_recommend_job_not_found',
  'boss_recommend_job_ambiguous_name',
  'boss_recommend_job_ambiguous_substring'
]);

function isDeterministicJobFailureReason(reason) {
  return DETERMINISTIC_JOB_FAILURE_REASONS.has(reason);
}

// 按 reason 给出贴切的停排文案。view/resume 场景沿用"沟通权益数已达上限"会误导运营,
// 故分别给"查看权益/下载权益"措辞;真实弹层文本(dialogText)优先,这只是兜底默认。
function quotaMessageForReason(reason) {
  switch (reason) {
    case 'boss_view_quota_exhausted':
      return '今日查看候选人权益数已达上限';
    case 'boss_resume_quota_exhausted':
      return '今日简历下载权益数已达上限';
    case 'boss_chat_quota_exhausted':
    default:
      return '今日沟通权益数已达上限';
  }
}

function authMessageForReason(reason) {
  switch (reason) {
    case 'boss_login_required':
      return 'BOSS 登录状态失效，请先重新登录';
    case BOSS_THIRD_PARTY_TOOL_WARNING:
      return 'BOSS 提示禁止使用第三方招聘辅助工具，已停止自动化';
    case 'boss_risk_verify_blocked':
    default:
      return 'BOSS 触发安全验证，请先人工完成验证';
  }
}

function accountSafetyGateForBlockedReason(reason) {
  if (reason === 'boss_login_required') {
    return {
      signalClass: 'auth_required',
      hrMessage: 'BOSS 登录已失效，已停止该账号自动化。',
      recoveryHint: '请在 Chrome 中重新登录 BOSS 后，再人工恢复自动化。'
    };
  }
  if (reason === BOSS_THIRD_PARTY_TOOL_WARNING) {
    return {
      signalClass: 'third_party_tool_warning',
      hrMessage: 'BOSS 检测到第三方招聘辅助工具风险警告，已停止该账号自动化。',
      recoveryHint: '请人工确认 BOSS 账号状态并评估合规风险后，再决定是否恢复自动化。'
    };
  }
  return {
    signalClass: 'verification_required',
    hrMessage: 'BOSS 出现安全验证，已停止该账号自动化。',
    recoveryHint: '请在 Chrome 中完成安全验证后，再人工恢复自动化。'
  };
}

function buildCandidateSourceProfile(candidate = {}) {
  const profile = {
    age: candidate.age,
    experience: candidate.experience,
    education: candidate.education,
    workStatus: candidate.workStatus,
    gender: candidate.gender,
    city: candidate.city,
      expectedPosition: candidate.expectedPosition || candidate.expectPosition,
      salary: candidate.salary,
      activeText: candidate.activeText,
      online: candidate.online === true ? true : undefined,
      school: candidate.school,
    tags: Array.isArray(candidate.tags) ? candidate.tags.filter(Boolean) : [],
    workHistory: normalizeTimeline(candidate.workHistory),
    eduHistory: normalizeTimeline(candidate.eduHistory),
    advantages: candidate.advantages
  };

  return Object.fromEntries(
    Object.entries(profile).filter(([, value]) => {
      if (Array.isArray(value)) return value.length > 0;
      return value !== null && value !== undefined && String(value).trim() !== '';
    })
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeTimeline(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => ({
      time: typeof item?.time === 'string' ? item.time.trim() : '',
      content: typeof item?.content === 'string' ? item.content.trim() : ''
    }))
    .filter((item) => item.time || item.content);
}

function normalizeFullResumeText(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return '';

  const cutMarkers = [
    /\n\s*其他[^\n]*毕业的牛人\s*(?:\n|$)/,
    /\n\s*相似候选人\s*(?:\n|$)/,
    /\n\s*推荐候选人\s*(?:\n|$)/
  ];

  let cutAt = raw.length;
  for (const marker of cutMarkers) {
    const match = marker.exec(raw);
    if (match && match.index >= 0) {
      cutAt = Math.min(cutAt, match.index);
    }
  }

  return raw
    .slice(0, cutAt)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line && !isResumeChromeNoiseLine(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeGreetPreemptInterval({ min, max }) {
  const parsedMin = Math.floor(Number(min));
  const parsedMax = Math.floor(Number(max));
  if (!Number.isFinite(parsedMin) || parsedMin <= 0) return null;
  if (!Number.isFinite(parsedMax) || parsedMax <= 0) return { min: parsedMin, max: parsedMin };
  return {
    min: Math.min(parsedMin, parsedMax),
    max: Math.max(parsedMin, parsedMax)
  };
}

function randomIntInclusive(min, max) {
  const lo = Math.ceil(Number(min));
  const hi = Math.floor(Number(max));
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function isResumeChromeNoiseLine(line) {
  return /^(收藏|转发|举报|不合适|打招呼)$/.test(line)
    || /^为妥善保护牛人在BOSS直聘平台/.test(line)
    || /^未经BOSS直聘及牛人本人书面授权/.test(line);
}

// 会话级"疲劳"水平 ∈ [0,1]:随本次会话累计动作数与在线时长单调升高。
// 形状对标插件版 microBreak:actionCount/40 + minutes/80,两者各自约 40 次 /
// 80 分钟触顶。用来把"越干越久越容易分神离开"这一真人特征喂给下面的概率采样。
function computeFatigueLevel({ actionCount, sessionElapsedMs } = {}) {
  const actions = Math.max(0, Math.floor(Number(actionCount) || 0));
  const minutes = Math.max(0, Number(sessionElapsedMs) || 0) / 60_000;
  return Math.min(1, actions / 40 + minutes / 80);
}

// 会话级"疲劳微休息"采样:返回本次是否要插入一次较长"人离开了一下"的停顿(毫秒),
// 不休息则返回 0。三档"离开"(伸懒腰 / 接杯水 / 看手机)概率随疲劳升高,级联判定、
// 最长档优先、命中即返回。
//
// 关键红线:全部为**概率驱动**,刻意不做"每 N 次 +固定停顿"的周期分支——规律性的
// 周期 stall 本身就是行为指纹(本仓库候选人间隔早已因此弃用固定周期 idle)。本函数只
// 是叠在候选人间隔之上的附加层,期望注入频率低,用来补"长会话全程零离开"这个机器特征。
function sampleFatigueBreakMs({ actionCount, sessionElapsedMs, random = Math.random } = {}) {
  const rand = typeof random === 'function' ? random : Math.random;
  const fatigue = computeFatigueLevel({ actionCount, sessionElapsedMs });
  if (fatigue <= 0) return 0;
  const tiers = [
    { p: fatigue * 0.03, min: 60_000, max: 90_000 }, // 伸懒腰
    { p: 0.02 + fatigue * 0.04, min: 35_000, max: 70_000 }, // 去接杯水
    { p: 0.05 + fatigue * 0.05, min: 18_000, max: 35_000 } // 看一眼手机
  ];
  for (const tier of tiers) {
    if (rand() < tier.p) {
      const unit = Math.max(0, Math.min(0.999999, rand()));
      return Math.round(tier.min + unit * (tier.max - tier.min));
    }
  }
  return 0;
}


module.exports = {
  RECOMMEND_DETAILS_SEP,
  parseRecommendErrorDetails,
  cleanRecommendErrorMessage,
  buildJitteredPollDelay,
  buildListPrefilterConfig,
  normalizeRecommendTab,
  parseCardText,
  buildJobRequirementText,
  buildRecommendInitialUrl,
  isBossHostname,
  isRecommendPageUrl,
  nextLocalDayStartIso,
  QUOTA_EXHAUSTED_REASONS,
  isQuotaExhaustedReason,
  BOSS_THIRD_PARTY_TOOL_WARNING,
  AUTH_BLOCKED_REASONS,
  isAuthBlockedReason,
  DETERMINISTIC_JOB_FAILURE_REASONS,
  isDeterministicJobFailureReason,
  quotaMessageForReason,
  authMessageForReason,
  accountSafetyGateForBlockedReason,
  buildCandidateSourceProfile,
  delay,
  normalizeTimeline,
  normalizeFullResumeText,
  normalizeGreetPreemptInterval,
  randomIntInclusive,
  isResumeChromeNoiseLine,
  computeFatigueLevel,
  sampleFatigueBreakMs
};
