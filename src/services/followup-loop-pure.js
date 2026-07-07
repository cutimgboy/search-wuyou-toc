// 纯函数 / 常量 helper —— 从 followup-loop-service.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。
const crypto = require('node:crypto');
const { cityHitsWhitelist } = require('./source-loop-list-prefilter');

const FOLLOWUP_UNSUPPORTED_FILTER_KEYS = ['notViewed', 'notExchanged', 'school', 'jobHopFrequency', 'jobIntent', 'experience'];
const ACTIVITY_RANKS = new Map([
  ['刚刚活跃', 1],
  ['今日活跃', 2],
  ['3日内活跃', 3],
  ['本周活跃', 4],
  ['本月活跃', 5]
]);
const SALARY_RANGE_PATTERN = /(\d+)\s*-\s*(\d+)\s*K/;
const SALARY_BELOW_PATTERN = /(\d+)\s*K以下/;
const SALARY_ABOVE_PATTERN = /(\d+)\s*K以上/;
const RECHAT_MAX_SCAN_DAYS = 7;
const RECHAT_CONSECUTIVE_OUTBOUND_LIMIT = 3;
const RECHAT_MAX_PER_DAY = 50;
const RECHAT_ACTIVE_MINUTES_START = 9 * 60;
const RECHAT_ACTIVE_MINUTES_END = 21 * 60;
const RECHAT_REQUIRED_INFO = ['resume'];
const RECHAT_REQUIRED_INFO_LOGIC = 'any';

// 确定性字符串 hash(FNV-1a 32-bit)→ [0,1)。用于复聊日上限的个体抖动:对"同设备 +
// 同一天"恒定(同一天多次跑 run 上限一致),跨设备/跨天自然不同,打散"全站同日精确停在
// 50"的横向指纹。与 toc-automation/helpers 同算法,内联以避免反向跨目录依赖。
function deterministicUnitFloat(seedStr) {
  let h = 2166136261;
  const s = String(seedStr);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1_000_000) / 1_000_000;
}

function buildHumanizedInteractionDelay({
  min,
  max,
  random = Math.random
} = {}) {
  const safeRandom = typeof random === 'function' ? random : Math.random;
  const lo = Math.max(0, Math.floor(Number(min) || 0));
  const hi = Math.max(lo, Math.floor(Number(max) || 0));
  if (hi <= lo) return lo;

  const span = hi - lo;
  const base = lo + Math.min(safeRandom(), safeRandom()) * span;
  const pause = safeRandom() > 0.86
    ? span * (0.6 + safeRandom() * 2.4)
    : 0;
  return Math.round(Math.min(base + pause, hi + span * 3));
}

// 纯回应词识别:候选人最后一条消息是否只是「好的 / 嗯嗯 / 谢谢 / 收到」这类
// 客套回应(无新问题、无新诉求)。命中后,配合「信息已齐全」即满足岗位回复规则2
// 「已收集信息 + 候选人已回应 → 无需回复」,本地直接短路跳过,不再发收尾句。
// 实现:去标点空白后,整条文本必须能被回应词 token 完整切分;含问号或残留
// 任何非回应词片段(如「好的,薪资能再谈谈吗」)即判否,交回 LLM 处理。
const ACK_TOKENS = [
  '谢谢您', '谢谢你', '嗯好的', '哦好的', '收到了', '没问题', '知道了',
  '好的', '好滴', '好哒', '好呢', '谢谢', '多谢', '感谢', '收到',
  '嗯嗯', '嗯呢', '嗯好', '了解', '明白', '可以', '行吧', 'okay',
  '好', '嗯', '行', '哦', 'ok'
]; // 长 token 在前,避免「谢谢您」被「谢谢」贪婪误切

function isPureAcknowledgement(text) {
  if (!text) return false;
  const raw = String(text).trim();
  if (!raw) return false;
  if (/[?？]/.test(raw)) return false; // 带问句 → 有诉求,需回复
  // 去掉空白、标点、符号(含 emoji),只留文字
  const cleaned = raw.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  if (!cleaned || cleaned.length > 12) return false;
  let rest = cleaned;
  let matched = true;
  while (rest && matched) {
    matched = false;
    for (const token of ACK_TOKENS) {
      if (rest.startsWith(token)) {
        rest = rest.slice(token.length);
        matched = true;
        break;
      }
    }
  }
  return rest.length === 0;
}

function extractJobNameShort(fullJobName) {
  if (!fullJobName) {
    return '';
  }

  const match = fullJobName.match(/^([^（(]+)/);
  return match ? match[1].trim() : fullJobName.trim();
}

const FILTER_DETAILS_SEP = '|details=';

function parseFilterErrorDetails(error) {
  if (error && error.details && typeof error.details === 'object') {
    return error.details;
  }
  const message = error?.message || '';
  const idx = message.indexOf(FILTER_DETAILS_SEP);
  if (idx === -1) return null;
  try {
    return JSON.parse(message.slice(idx + FILTER_DETAILS_SEP.length));
  } catch (_) {
    return null;
  }
}

function cleanFilterErrorMessage(error) {
  const message = error?.message || '';
  const idx = message.indexOf(FILTER_DETAILS_SEP);
  return idx === -1 ? message : message.slice(0, idx);
}

function contentHash(text) {
  return crypto.createHash('md5').update(text || '').digest('hex').slice(0, 12);
}

function normalizeContactValue(value, contactType) {
  if (value === null || value === undefined) return '';
  const raw = String(value).replace(/\s+/g, '').trim();
  if (!raw) return '';
  if (contactType === 'phone') {
    const digits = raw.replace(/\D+/g, '');
    if (digits.length >= 7 && digits.length <= 20) return digits;
    return '';
  }
  // WeChat ID: keep the raw visible token (letters/digits/hyphen/underscore), strip trailing 复制 etc.
  const cleaned = raw.replace(/复制.*$/, '').trim();
  if (!cleaned) return '';
  // BOSS 会把候选人直发的微信号打码成 ****/＊＊＊＊,这类掩码值不是真实微信,直接判空兜底。
  if (/[*＊]/.test(cleaned)) return '';
  if (cleaned.length > 64) return cleaned.slice(0, 64);
  return cleaned;
}

function resolveThreadSourceChannelId(threadState) {
  if (!threadState || typeof threadState !== 'object') {
    return '';
  }

  const directUid = normalizeIdentifier(threadState.uid);
  if (directUid) {
    return directUid;
  }

  const threadId = normalizeIdentifier(threadState.threadId);
  if (/^\d+(?:-\d+)?$/.test(threadId)) {
    return threadId.split('-')[0];
  }

  return '';
}

function normalizeIdentifier(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

function buildThreadMessageStableId({ encryptUid, direction, msg, duplicateCounters }) {
  const domKey = typeof msg?.domKey === 'string' ? msg.domKey.trim() : '';
  if (domKey) {
    return `thread:${encryptUid}:${direction}:dom:${contentHash(domKey)}`;
  }

  // Do NOT include msg.time — it is a relative display string ("刚刚", "1分钟前")
  // that changes between reads, causing duplicate DB entries.
  const signature = `${direction}:${contentHash(msg?.text || '')}`;
  const nextCount = (duplicateCounters.get(signature) || 0) + 1;
  duplicateCounters.set(signature, nextCount);
  return `thread:${encryptUid}:${signature}:${nextCount}`;
}

function buildThreadMessageOccurredAt({ syncedAt, index, total }) {
  const baseTime = syncedAt instanceof Date ? syncedAt.getTime() : Date.now();
  const remaining = Math.max(total - index, 1);
  return new Date(baseTime - remaining * 1000).toISOString();
}

function buildVisibleThreadKey(thread) {
  if (!thread || typeof thread !== 'object') {
    return '';
  }
  if (thread.encryptUid) {
    return `uid:${thread.encryptUid}`;
  }
  if (thread.dataId) {
    return `data:${thread.dataId}`;
  }
  if (thread.name) {
    return `name:${thread.name}`;
  }
  return `idx:${thread.index ?? ''}`;
}

function buildFilterProfileEvidence(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') {
    return null;
  }

  return {
    name: normalizeString(resumePanel.name),
    gender: normalizeString(resumePanel.gender),
    // expectedCity/expectedPosition/expectedSalary 是沟通右栏「期望」块的拆分字段；
    // communicatedJobName/jobChatting 是当前沟通岗位，不能混作候选人期望职位。
    city: normalizeString(resumePanel.expectedCity) || normalizeString(resumePanel.city) || extractExpectedCity(resumePanel.expect),
    age: normalizeString(resumePanel.age),
    experience: normalizeString(resumePanel.experience),
    degree: normalizeString(resumePanel.degree),
    activeTime: normalizeString(resumePanel.activeTime),
    expect: normalizeString(resumePanel.expect),
    expectedPosition: normalizeString(resumePanel.expectedPosition),
    expectedSalary: normalizeString(resumePanel.expectedSalary),
    school: extractSchoolName(resumePanel.education),
    communicatedJobName: normalizeString(resumePanel.communicatedJobName) || normalizeString(resumePanel.jobChatting),
    jobChatting: normalizeString(resumePanel.jobChatting)
  };
}

// 把 chat 右栏 resume panel 拼成纯文本，喂给 4 层筛选 C/D 评估器（C 层做关键词扫，
// D 层做 LLM 精筛）。chat 阶段没有 source-loop 那种 canvas 全文，但 panel 字段已含
// 足够多关键词（工作经历 / 教育 / 期望职位 / 活跃度）支撑大多数关键词规则命中。
// 没有任何字段时返回 null，C/D 评估器会 fail-open。
function buildResumeTextFromPanel(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') return null;
  const parts = [];
  const push = (label, value) => {
    const s = normalizeString(value);
    if (s) parts.push(`${label}: ${s}`);
  };
  push('姓名', resumePanel.name);
  push('性别', resumePanel.gender);
  push('年龄', resumePanel.age);
  push('经验', resumePanel.experience);
  push('学历', resumePanel.degree);
  push('活跃度', resumePanel.activeTime);
  push('期望', resumePanel.expect);
  push('期望城市', resumePanel.expectedCity);
  push('期望职位', resumePanel.expectedPosition);
  push('期望薪资', resumePanel.expectedSalary);
  push('沟通岗位', resumePanel.communicatedJobName || resumePanel.jobChatting);
  if (Array.isArray(resumePanel.workHistory) && resumePanel.workHistory.length > 0) {
    parts.push('工作经历:');
    for (const item of resumePanel.workHistory.slice(0, 10)) {
      const s = normalizeString(item);
      if (s) parts.push('  ' + s);
    }
  }
  if (Array.isArray(resumePanel.education) && resumePanel.education.length > 0) {
    parts.push('教育经历:');
    for (const item of resumePanel.education.slice(0, 10)) {
      const s = normalizeString(item);
      if (s) parts.push('  ' + s);
    }
  }
  if (parts.length === 0) return null;
  return parts.join('\n');
}

function buildResumePanelProfile({ resumePanel, fallbackName, fallbackCity }) {
  if (!resumePanel || typeof resumePanel !== 'object') {
    return fallbackName || fallbackCity
      ? {
        name: normalizeString(fallbackName),
        city: normalizeString(fallbackCity)
      }
      : null;
  }

  const profile = buildFilterProfileEvidence(resumePanel) || {};
  return {
    ...profile,
    name: profile.name || normalizeString(fallbackName),
    city: profile.city || normalizeString(resumePanel.city) || normalizeString(fallbackCity)
  };
}

function buildFollowupCandidateMetadata({ existing, resumePanel, resumeProfile, filterGate, followupDecision }) {
  const metadata = deepMergeObjects(
    {},
    existing?.profileMetadata,
    existing?.workflowMetadata,
    { source: 'deterministic_followup_loop' }
  );

  if (resumeProfile) {
    metadata.profile = resumeProfile;
  }

  if (resumePanel && typeof resumePanel === 'object') {
    metadata.resumePanel = {
      name: normalizeString(resumePanel.name),
      gender: normalizeString(resumePanel.gender),
      age: normalizeString(resumePanel.age),
      experience: normalizeString(resumePanel.experience),
      degree: normalizeString(resumePanel.degree),
      activeTime: normalizeString(resumePanel.activeTime),
      workHistory: Array.isArray(resumePanel.workHistory) ? resumePanel.workHistory.slice(0, 10) : [],
      education: Array.isArray(resumePanel.education) ? resumePanel.education.slice(0, 10) : [],
      jobChatting: normalizeString(resumePanel.jobChatting),
      communicatedJobName: normalizeString(resumePanel.communicatedJobName) || normalizeString(resumePanel.jobChatting),
      expectedCity: normalizeString(resumePanel.expectedCity) || normalizeString(resumePanel.city),
      expectedPosition: normalizeString(resumePanel.expectedPosition),
      expectedSalary: normalizeString(resumePanel.expectedSalary),
      expect: normalizeString(resumePanel.expect),
      resumeReadAt: new Date().toISOString()
    };
    const sourceProfile = buildChatPanelSourceProfile(resumePanel);
    if (Object.keys(sourceProfile).length > 0
      && (!metadata.sourceProfile || metadata.sourceProfileSource === 'chat_panel')) {
      metadata.sourceProfile = sourceProfile;
      metadata.sourceProfileSource = 'chat_panel';
    }
  }

  if (filterGate) {
    metadata.filterGate = {
      definitiveMismatch: Boolean(filterGate.definitiveMismatch),
      reasons: Array.isArray(filterGate.reasons) ? filterGate.reasons : [],
      unsupportedFilters: Array.isArray(filterGate.unsupportedFilters) ? filterGate.unsupportedFilters : []
    };
  }

  if (followupDecision) {
    metadata.followupDecision = followupDecision;
  }

  return metadata;
}

function buildChatPanelSourceProfile(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') return {};
  const expected = parseExpectedPositionAndSalary(resumePanel.expect);
  const profile = {
    age: normalizeString(resumePanel.age),
    experience: normalizeString(resumePanel.experience),
    education: normalizeString(resumePanel.degree),
    gender: normalizeString(resumePanel.gender),
    city: normalizeString(resumePanel.expectedCity) || expected.city || normalizeString(resumePanel.city),
    expectedPosition: normalizeString(resumePanel.expectedPosition) || expected.position,
    salary: normalizeString(resumePanel.expectedSalary) || expected.salary,
    activeText: normalizeString(resumePanel.activeTime),
    communicatedJobName: normalizeString(resumePanel.communicatedJobName) || normalizeString(resumePanel.jobChatting),
    school: extractSchoolName(resumePanel.education),
    workHistory: normalizeTimelineRows(resumePanel.workHistory),
    eduHistory: normalizeTimelineRows(resumePanel.education)
  };
  return Object.fromEntries(
    Object.entries(profile).filter(([, value]) => {
      if (Array.isArray(value)) return value.length > 0;
      return value !== null && value !== undefined && String(value).trim() !== '';
    })
  );
}

function parseExpectedPositionAndSalary(value) {
  const text = normalizeString(value);
  if (!text) return { city: '', position: '', salary: '' };
  const parts = text.split('·').map((part) => normalizeString(part)).filter(Boolean);
  const salaryPattern = /(?:\d+\s*-\s*\d+\s*K|\d+\s*K(?:以下|以上)?|面议)/i;
  if (parts.length <= 1) {
    const salaryMatch = text.match(salaryPattern);
    const salary = salaryMatch ? normalizeString(salaryMatch[0]) : '';
    const withoutSalary = normalizeString(text.replace(salaryPattern, ''));
    const tokens = withoutSalary.split(/\s+/).map(normalizeString).filter(Boolean);
    return {
      city: tokens.length > 1 ? tokens[0] : '',
      position: tokens.length > 1 ? tokens.slice(1).join(' ') : '',
      salary
    };
  }
  const city = parts[0] || '';
  let salary = '';
  const positionParts = [];
  for (const part of parts.slice(1)) {
    const match = part.match(salaryPattern);
    if (match && !salary) {
      salary = normalizeString(match[0]);
    }
    const position = normalizeString(part.replace(salaryPattern, ''));
    if (position) {
      positionParts.push(position);
    }
  }
  return {
    city,
    position: positionParts.join(' · '),
    salary
  };
}

function normalizeTimelineRows(items) {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => {
      if (item && typeof item === 'object') {
        return {
          time: normalizeString(item.time),
          content: normalizeString(item.content)
        };
      }
      const text = normalizeString(item);
      if (!text) return { time: '', content: '' };
      const match = text.match(/^([12]\d{3}(?:[./-]\d{1,2})?\s*(?:-|–|—|至)\s*(?:[12]\d{3}(?:[./-]\d{1,2})?|至今|现在|今)?)(?:\s+|$)(.*)$/);
      if (match) {
        return {
          time: normalizeString(match[1]),
          content: normalizeString(match[2])
        };
      }
      return { time: '', content: text };
    })
    .filter((item) => item.time || item.content);
}

function hasResumePanelContent(resumePanel) {
  if (!resumePanel || typeof resumePanel !== 'object') return false;
  return Boolean(
    normalizeString(resumePanel.name)
    || normalizeString(resumePanel.gender)
    || normalizeString(resumePanel.age)
    || normalizeString(resumePanel.experience)
    || normalizeString(resumePanel.degree)
    || normalizeString(resumePanel.activeTime)
    || normalizeString(resumePanel.city)
    || normalizeString(resumePanel.expectedCity)
    || normalizeString(resumePanel.expectedPosition)
    || normalizeString(resumePanel.expectedSalary)
    || normalizeString(resumePanel.communicatedJobName)
    || normalizeString(resumePanel.jobChatting)
    || normalizeString(resumePanel.expect)
    || (Array.isArray(resumePanel.workHistory) && resumePanel.workHistory.some((item) => normalizeString(item)))
    || (Array.isArray(resumePanel.education) && resumePanel.education.some((item) => normalizeString(item)))
  );
}

// treatActivityAsDefinitive:活跃度(activeTime)是随时间衰减的易变信号 —— 候选人首次打
// 招呼时“刚刚活跃”,隔天回消息自然掉到“今日活跃”。寻源打招呼阶段的活跃度门槛已由
// source-loop-list-prefilter 执行完毕;复聊回复路径(对方主动回你、且命中即点 BOSS“不
// 合适”)不应再拿活跃度反悔式淘汰。故该路径传 false,把 activity 排除出确定性淘汰理由;
// rechat 主动捞旧会话(只 skip 不发拒信)保持默认 true。
function evaluateRecommendFilters(filters, resumePanel, { treatActivityAsDefinitive = true } = {}) {
  if (!filters || typeof filters !== 'object') {
    return { definitiveMismatch: false, reasons: [], unsupportedFilters: [] };
  }

  const reasons = [];
  const unsupportedFilters = [];
  const profile = buildFilterProfileEvidence(resumePanel);

  if (!profile) {
    return { definitiveMismatch: false, reasons, unsupportedFilters };
  }

  const genderFilter = normalizeString(filters.gender);
  if (genderFilter && profile.gender && profile.gender !== genderFilter) {
    reasons.push('gender_mismatch');
  }

  const age = parseAge(profile.age);
  const ageMin = Number(filters.ageMin);
  const ageMax = Number(filters.ageMax);
  if (Number.isFinite(age) && Number.isFinite(ageMin) && ageMin > 16 && age < ageMin) {
    reasons.push('age_min_mismatch');
  }
  if (Number.isFinite(age) && Number.isFinite(ageMax) && ageMax < 99 && age > ageMax) {
    reasons.push('age_max_mismatch');
  }

  const degreeFilters = normalizeFilterArray(filters.degree);
  if (degreeFilters.length > 0 && profile.degree && !matchesDegreeFilters(profile.degree, degreeFilters)) {
    reasons.push('degree_mismatch');
  }

  const activityFilter = normalizeString(filters.activity);
  if (treatActivityAsDefinitive
      && activityFilter && profile.activeTime
      && !matchesActivityFilter(profile.activeTime, activityFilter)) {
    reasons.push('activity_mismatch');
  }

  const salaryFilter = normalizeString(filters.salary);
  if (salaryFilter && profile.expect && !matchesSalaryFilter(profile.expect, salaryFilter)) {
    reasons.push('salary_mismatch');
  }

  // 期望工作地硬排除 —— 与寻源列表初筛(source-loop-list-prefilter)语义对齐:白名单
  // 展开成 "市本身 + 该市下辖区/县级市",候选人期望城市任一命中即算匹配(多城期望
  // "杭州 & 北京" 愿去其一即放行),全不命中才 mismatch,复聊/消红点据此点"不合适"。
  // profile.city 为空 → fail-open(不因卡片缺字段误杀,交后续 C/D + LLM 兜底)。
  // 城市来自沟通页 .position-item.expect 期望行。
  const cityWhitelist = normalizeFilterArray(filters.expectCityWhitelist);
  if (cityWhitelist.length > 0 && profile.city && !cityHitsWhitelist(profile.city, cityWhitelist)) {
    reasons.push('city_mismatch');
  }

  for (const key of FOLLOWUP_UNSUPPORTED_FILTER_KEYS) {
    if (hasMeaningfulFilterValue(filters[key])) {
      unsupportedFilters.push(key);
    }
  }

  return {
    definitiveMismatch: reasons.length > 0,
    reasons,
    unsupportedFilters
  };
}

// ── 主投筛选(配置寻源第 2 步)───────────────────────────────────────────
// 本地过滤主动投递进来的候选人;是否 inbound 由调用方判定,本函数只管条件匹配。
// 与 B 层同一套 fail-open 纪律:配置为空、候选人字段缺失、文本解析不出 → 一律放行。
// reasons 用与 B 层同形的机器码(age_min_mismatch 等),归层前缀由调用方拼。

// 经验桶为半开区间 [lo, hi),与前端枚举一一对应;'在校/应届' 走独立旗标。
const INBOUND_EXPERIENCE_RANGES = new Map([
  ['1年以内', [0, 1]],
  ['1-3年', [1, 3]],
  ['3-5年', [3, 5]],
  ['5-10年', [5, 10]],
  ['10年以上', [10, Number.POSITIVE_INFINITY]]
]);

// 候选人经验自由文本 → {student} | {min,max,maxExclusive}:
// '应届生'/'在校生' → student;'8年' → 点值;'1年以内' → [0,1);'10年以上' → [10,∞);
// '1-3年' → [1,3](闭端,含边界即可能命中相邻桶,偏放行)。解析不出返回 null。
function parseExperienceYearsRange(text) {
  const s = normalizeString(text);
  if (!s) return null;
  if (/应届|在校/.test(s)) return { student: true };
  let m = s.match(/(\d+)\s*-\s*(\d+)\s*年/);
  if (m) return { min: Number(m[1]), max: Number(m[2]), maxExclusive: false };
  m = s.match(/(\d+)\s*年以内/);
  if (m) return { min: 0, max: Number(m[1]), maxExclusive: true };
  m = s.match(/(\d+)\s*年以上/);
  if (m) return { min: Number(m[1]), max: Number.POSITIVE_INFINITY, maxExclusive: false };
  m = s.match(/(\d+)\s*年/);
  if (m) return { min: Number(m[1]), max: Number(m[1]), maxExclusive: false };
  return null;
}

function matchesExperienceFilters(actualText, experienceFilters) {
  const filters = normalizeFilterArray(experienceFilters);
  if (filters.length === 0) return true;
  const actual = parseExperienceYearsRange(actualText);
  if (!actual) return true;
  if (actual.student) return filters.includes('在校/应届');
  return filters.some((filterValue) => {
    if (filterValue === '在校/应届') return false;
    const range = INBOUND_EXPERIENCE_RANGES.get(filterValue);
    if (!range) return false;
    const [lo, hi] = range;
    const upperOk = actual.maxExclusive ? actual.max > lo : actual.max >= lo;
    return actual.min < hi && upperOk;
  });
}

// 期望岗位子串匹配:白名单任一关键词是候选人期望岗位的子串即通过;候选人字段为空不过滤。
function matchesExpectPositionWhitelist(expectedPosition, whitelist) {
  const list = normalizeFilterArray(whitelist);
  if (list.length === 0) return true;
  const actual = normalizeString(expectedPosition).toLowerCase();
  if (!actual) return true;
  return list.some((keyword) => actual.includes(keyword.toLowerCase()));
}

function evaluateInboundFilters(filters, resumePanel) {
  if (!filters || typeof filters !== 'object') {
    return { definitiveMismatch: false, reasons: [] };
  }

  const reasons = [];
  const profile = buildFilterProfileEvidence(resumePanel);
  if (!profile) {
    return { definitiveMismatch: false, reasons };
  }

  const age = parseAge(profile.age);
  const ageMin = Number(filters.ageMin);
  const ageMax = Number(filters.ageMax);
  if (Number.isFinite(age) && Number.isFinite(ageMin) && ageMin > 16 && age < ageMin) {
    reasons.push('age_min_mismatch');
  }
  if (Number.isFinite(age) && Number.isFinite(ageMax) && ageMax < 99 && age > ageMax) {
    reasons.push('age_max_mismatch');
  }

  const genderFilter = normalizeString(filters.gender);
  if (genderFilter && genderFilter !== '不限' && profile.gender && profile.gender !== genderFilter) {
    reasons.push('gender_mismatch');
  }

  const degreeFilters = normalizeFilterArray(filters.degree);
  if (degreeFilters.length > 0 && profile.degree && !matchesDegreeFilters(profile.degree, degreeFilters)) {
    reasons.push('degree_mismatch');
  }

  // 期望城市与「BOSS推荐筛选→期望工作地」同一套匹配:白名单展开市+下辖区县,多城期望命中其一即过。
  const cityWhitelist = normalizeFilterArray(filters.expectCityWhitelist);
  if (cityWhitelist.length > 0 && profile.city && !cityHitsWhitelist(profile.city, cityWhitelist)) {
    reasons.push('city_mismatch');
  }

  if (!matchesExpectPositionWhitelist(profile.expectedPosition, filters.expectPositionWhitelist)) {
    reasons.push('position_mismatch');
  }

  const salaryFilter = normalizeString(filters.salary);
  const salaryEvidence = profile.expectedSalary || profile.expect;
  if (salaryFilter && salaryFilter !== '不限' && salaryEvidence && !matchesSalaryFilter(salaryEvidence, salaryFilter)) {
    reasons.push('salary_mismatch');
  }

  if (!matchesExperienceFilters(profile.experience, filters.experience)) {
    reasons.push('experience_mismatch');
  }

  return { definitiveMismatch: reasons.length > 0, reasons };
}

const HARD_REJECT_TERMS = [
  { key: 'summer_job', pattern: /暑假工|暑期工/ },
  { key: 'winter_job', pattern: /寒假工/ },
  { key: 'holiday_job', pattern: /假期工/ },
  { key: 'short_term', pattern: /短期工|短期兼职|临时工/ },
  { key: 'student_job', pattern: /学生工/ }
];

function detectHardRejectedCandidateCondition({ jobContext, messages } = {}) {
  const policyText = [
    jobContext?.customRequirement,
    jobContext?.enterpriseKnowledge,
    jobContext?.replyRulePrompt
  ].map(normalizeString).filter(Boolean).join('\n');
  if (!policyText) return null;

  const normalizedPolicy = policyText.replace(/\s+/g, '');
  const hasHardRejectPolicy = /不招(?:短期|暑假|暑期|寒假|假期|学生|临时)|不要(?:短期|暑假|暑期|寒假|假期|学生|临时)|只招长期|只要长期|只要长期工/.test(normalizedPolicy);
  if (!hasHardRejectPolicy) return null;

  const candidateTexts = (Array.isArray(messages) ? messages : [])
    .filter((message) => message && message.from !== 'me')
    .map((message) => normalizeString(message.text || message.content))
    .filter(Boolean);
  if (candidateTexts.length === 0) return null;

  const matchedTerms = [];
  for (const text of candidateTexts.slice(-12)) {
    const compact = text.replace(/\s+/g, '');
    for (const term of HARD_REJECT_TERMS) {
      if (!term.pattern.test(compact)) continue;
      if (isExplicitlyDenyingHardRejectTerm(compact, term.pattern)) continue;
      if (!matchedTerms.includes(term.key)) matchedTerms.push(term.key);
    }
  }

  if (matchedTerms.length === 0) return null;

  return {
    reason: `candidate_hard_condition_unmet:${matchedTerms.join(',')}`,
    replyText: extractConfiguredHardRejectReply(policyText) || '不好意思，咱们这个岗位目前只招长期工，短期/暑假工不太合适哈。',
    requirementEvidence: [
      '岗位规则明确不招短期/暑假/学生工',
      '候选人对话中出现短期/暑假/学生工诉求'
    ],
    matchedTerms
  };
}

function isExplicitlyDenyingHardRejectTerm(text, termPattern) {
  // 「我不是暑假工 / 不做短期」不应被当作暑假工诉求;
  // 「不是说可以要暑假工吗」不属于否认自身诉求,不会被这个窄模式吞掉。
  return new RegExp(`(?:我|本人)?(?:不是|并非|不做|不找|不当).{0,3}(?:${termPattern.source})`).test(text);
}

function extractConfiguredHardRejectReply(policyText) {
  const text = normalizeString(policyText);
  const quoted = text.match(/(?:通通)?回复[：:]\s*[“"']([^”"'\n]{2,40}不(?:太)?合适[^”"'\n]{0,20})[”"']?/);
  if (quoted) return ensureSentencePunctuation(quoted[1]);
  const fallback = text.match(/(不好意思[^。！？\n]{0,30}不(?:太)?合适[。！？]?)/);
  if (fallback) return ensureSentencePunctuation(fallback[1]);
  return '';
}

function ensureSentencePunctuation(text) {
  const s = normalizeString(text);
  if (!s) return '';
  return /[。！？~]$/.test(s) ? s : `${s}。`;
}

function normalizeFilterArray(value) {
  return Array.isArray(value)
    ? value.map(normalizeString).filter(Boolean).filter((item) => item !== '不限')
    : [];
}

function hasMeaningfulFilterValue(value) {
  if (Array.isArray(value)) {
    return value.some((item) => normalizeString(item) && normalizeString(item) !== '不限');
  }

  return Boolean(normalizeString(value) && normalizeString(value) !== '不限');
}

function normalizeString(value) {
  return String(value || '').trim();
}

function matchesDegreeFilters(actualDegree, degreeFilters) {
  return degreeFilters.some((filterValue) => matchesDegreeFilter(actualDegree, filterValue));
}

function matchesDegreeFilter(actualDegree, filterValue) {
  const actual = normalizeString(actualDegree);
  const filter = normalizeString(filterValue);
  if (!actual || !filter || filter === '不限') {
    return true;
  }
  if (actual === filter) {
    return true;
  }

  if (filter === '中专/中技') {
    return actual === '中专' || actual === '中技' || actual === '中专/中技';
  }
  if (filter === '初中及以下') {
    return ['初中及以下', '初中', '小学', '大专以下'].includes(actual);
  }

  return filter.split(/[、/]/).map(normalizeString).filter(Boolean).includes(actual);
}

function parseAge(text) {
  const match = normalizeString(text).match(/(\d{2})岁/);
  return match ? Number(match[1]) : Number.NaN;
}

function matchesActivityFilter(activeTime, filterValue) {
  const actualRank = ACTIVITY_RANKS.get(normalizeString(activeTime));
  const filterRank = ACTIVITY_RANKS.get(normalizeString(filterValue));
  if (!actualRank || !filterRank) {
    return true;
  }
  return actualRank <= filterRank;
}

function matchesSalaryFilter(expectText, filterValue) {
  const actual = parseSalaryRange(expectText);
  const filter = parseSalaryRange(filterValue);
  if (!actual || !filter) {
    return true;
  }

  return actual.min <= filter.max && actual.max >= filter.min;
}

function parseSalaryRange(text) {
  const normalized = normalizeString(text).toUpperCase();
  if (!normalized) {
    return null;
  }

  const rangeMatch = normalized.match(SALARY_RANGE_PATTERN);
  if (rangeMatch) {
    const [, min, max] = rangeMatch;
    return { min: Number(min), max: Number(max) };
  }

  const belowMatch = normalized.match(SALARY_BELOW_PATTERN);
  if (belowMatch) {
    const [, max] = belowMatch;
    return { min: 0, max: Number(max) };
  }

  const aboveMatch = normalized.match(SALARY_ABOVE_PATTERN);
  if (aboveMatch) {
    const [, min] = aboveMatch;
    return { min: Number(min), max: Number.MAX_SAFE_INTEGER };
  }

  return null;
}

function extractExpectedCity(expectText) {
  const normalized = normalizeString(expectText);
  if (!normalized) {
    return '';
  }

  // 期望行实测形如 "北京 · AI产品经理 30-50K",城市是首段。按空白或 · 切,兼容
  // "北京·xxx"(无空格)写法 —— city 现在参与硬排除,误切=误杀,切法要稳。
  return normalized.split(/[\s·•]+/)[0] || '';
}

// 解析岗位配置的自动发图触发条件(sourcing_customization.followupImageSendTriggers)。
// SQLite 读回是 JSON 字符串;未配置(undefined/null/解析失败)沿用历史默认 phone/wechat;
// 显式空数组表示用户关闭了所有触发条件。
function resolveFollowupImageSendTriggers(jobContext) {
  let customization = jobContext?.sourcing_customization ?? jobContext?.sourcingCustomization ?? null;
  if (typeof customization === 'string') {
    try {
      customization = JSON.parse(customization);
    } catch (_) {
      customization = null;
    }
  }
  const triggers = customization?.followupImageSendTriggers;
  if (!Array.isArray(triggers)) return ['phone', 'wechat'];
  return triggers.filter((t) => t === 'resume' || t === 'phone' || t === 'wechat');
}

// 把候选人来源(job_candidates.candidate_source_type)归一到跟进配置的两套桶:
//   search          → 'search'(主搜)
//   inbound         → 'inbound'(主投)
//   both            → 'search'(既被主搜又有主投信号,按主搜走)
//   unknown / 缺失   → null(按"未配置"兜底:不发新图、回复走 AI)
function normalizeFollowupSourceType(rawSourceType) {
  if (rawSourceType === 'search' || rawSourceType === 'both') return 'search';
  if (rawSourceType === 'inbound') return 'inbound';
  return null;
}

// 从 followup_image(已解析为对象)按来源取一张图片的元数据。
//   - 新结构 { search?: 元数据, inbound?: 元数据 } 按 sourceType 取对应子对象;
//   - 不兼容历史「顶层单图」(已在 schema 初始化时清空),取不到即返回 null;
//   - sourceType 为 null(未配置兜底)或最终取不到图 → 返回 null(=不发图)。
function resolveFollowupImageForSource(image, sourceType) {
  if (!image || typeof image !== 'object' || !sourceType) return null;
  const perSource = image[sourceType];
  if (perSource && typeof perSource === 'object' && perSource.storedPath) {
    return perSource;
  }
  return null;
}

// 取某来源的固定话术(sourcing_customization.followupActions[sourceType].caption)。
//   - 命中非空字符串 → 返回该固定文本(执行层直接发、跳过模型);
//   - sourceType 为 null、未配置、空串 → 返回 null(=维持现有 AI 动态回复)。
function resolveFollowupCaptionForSource(jobContext, sourceType) {
  if (!sourceType) return null;
  let customization = jobContext?.sourcing_customization ?? jobContext?.sourcingCustomization ?? null;
  if (typeof customization === 'string') {
    try {
      customization = JSON.parse(customization);
    } catch (_) {
      customization = null;
    }
  }
  const caption = customization?.followupActions?.[sourceType]?.caption;
  if (typeof caption !== 'string') return null;
  const trimmed = caption.trim();
  return trimmed ? trimmed : null;
}

function localDateKey(referenceDate = new Date()) {
  const yyyy = referenceDate.getFullYear();
  const mm = String(referenceDate.getMonth() + 1).padStart(2, '0');
  const dd = String(referenceDate.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function extractSchoolName(educationItems) {
  const items = Array.isArray(educationItems) ? educationItems : [];
  for (const item of items) {
    const normalized = normalizeString(item);
    if (!normalized) {
      continue;
    }

    const tokens = normalized.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      if (/\d{4}-\d{4}|\d{4}-至今|\d{4}/.test(token)) {
        continue;
      }
      if (['博士', '硕士', '本科', '大专', '高中', '中专', '中技', '初中'].includes(token)) {
        continue;
      }
      return token;
    }
  }

  return '';
}

function deepMergeObjects(...values) {
  const result = {};

  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      continue;
    }

    for (const [key, fieldValue] of Object.entries(value)) {
      if (Array.isArray(fieldValue)) {
        result[key] = fieldValue.slice();
        continue;
      }

      if (fieldValue && typeof fieldValue === 'object') {
        result[key] = deepMergeObjects(result[key], fieldValue);
        continue;
      }

      result[key] = fieldValue;
    }
  }

  return result;
}

// 解析 LLM 返回。新流程下只关心 replyText / reason / requirementEvidence;
// 老 fixture(含 action 字段)仍能被解析,action 字段保留但在新主路径里被忽略 ——
// 仅 #decideRechatReply 仍可能产生 action 形式的输出。
function parseChatDecision(raw) {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  try {
    const decision = JSON.parse(cleaned);
    const action = String(decision.action || '').toLowerCase();
    const replyText = String(decision.replyText || '');
    return {
      action: ['reply', 'request_resume', 'skip'].includes(action) ? action : 'reply',
      replyText,
      reason: String(decision.reason || ''),
      requirementEvidence: normalizeRequirementEvidence(decision.requirementEvidence),
      // 回复规则判定的「无需回复」标签:为 true 时调用方直接跳过该候选人。
      noReplyNeeded: decision.noReplyNeeded === true
    };
  } catch (error) {
    return { action: 'reply', replyText: '', reason: `parse_failed:${error.message}`, requirementEvidence: [], noReplyNeeded: false };
  }
}

function normalizeRequirementEvidence(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => normalizeString(item))
    .filter(Boolean)
    .slice(0, 3);
}

function parseLastTimeDaysAgo(lastTimeText) {
  const text = normalizeString(lastTimeText);
  if (!text) return -1;

  // Time like "21:26" or "12:03" = today
  if (/^\d{1,2}:\d{2}$/.test(text)) return 0;

  // "昨天" = yesterday
  if (text === '昨天') return 1;

  // "MM月DD日" format like "04月13日"
  const dateMatch = text.match(/^(\d{1,2})月(\d{1,2})日$/);
  if (dateMatch) {
    const month = parseInt(dateMatch[1], 10);
    const day = parseInt(dateMatch[2], 10);
    const now = new Date();
    const year = now.getFullYear();
    const targetDate = new Date(year, month - 1, day);
    const today = new Date(year, now.getMonth(), now.getDate());
    const diffMs = today.getTime() - targetDate.getTime();
    const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
    // Handle year boundary: if target date is in the future, it was last year
    return diffDays >= 0 ? diffDays : diffDays + 365;
  }

  return -1;
}

function hasConsecutiveUnrepliedMessages(messages, threshold = 3) {
  if (!Array.isArray(messages) || messages.length === 0) return false;

  let consecutiveOutbound = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === 'me') {
      consecutiveOutbound += 1;
    } else {
      break;
    }
  }

  return consecutiveOutbound >= threshold;
}

function buildLlmEvaluationMessage({ action, candidateName, reason, requirementEvidence }) {
  const evidence = Array.isArray(requirementEvidence) ? requirementEvidence.filter(Boolean) : [];
  const basisText = evidence.length > 0 ? ` 依据: ${evidence.join('；')}` : '';
  return `LLM ${action}: ${candidateName} ${reason}${basisText}`.trim();
}

function countConsecutiveOutbound(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === 'me') {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

function hasCandidateInboundMessage(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const from = normalizeString(message?.from);
    if (!from || from === 'me') return false;
    return !['system', '系统', 'boss'].includes(from.toLowerCase());
  });
}

function findLastOutboundMessage(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].from === 'me') return messages[i];
  }
  return null;
}

function isWithinActiveMinutes(startMinute, endMinute) {
  const now = new Date();
  const minuteOfDay = now.getHours() * 60 + now.getMinutes();
  return minuteOfDay >= startMinute && minuteOfDay < endMinute;
}

function formatMinuteRange(startMinute, endMinute) {
  const fmt = (m) => {
    const h = String(Math.floor(m / 60)).padStart(2, '0');
    const mm = String(m % 60).padStart(2, '0');
    return `${h}:${mm}`;
  };
  return `${fmt(startMinute)}-${fmt(endMinute)}`;
}

function isRequiredInfoCollected(collectedInfo, requiredInfo, logic) {
  if (!Array.isArray(requiredInfo) || requiredInfo.length === 0) return false;
  if (logic === 'all') {
    return requiredInfo.every((key) => Boolean(collectedInfo[key]));
  }
  return requiredInfo.some((key) => Boolean(collectedInfo[key]));
}

function getMissingRequiredInfo(collectedInfo, requiredInfo) {
  if (!Array.isArray(requiredInfo)) return [];
  return requiredInfo.filter((key) => !collectedInfo[key]);
}

// 把 interactionTypes 映射成对应的"线索 key",用于 rechat 判定"配置要追的
// 线索是否都已收齐"。返回去重后的 [resume?, phone?, wechat?] 子集。
function interactionTypesToRequiredInfo(interactionTypes) {
  const map = {
    request_resume: 'resume',
    exchange_phone: 'phone',
    exchange_wechat: 'wechat'
  };
  const seen = new Set();
  const result = [];
  for (const t of Array.isArray(interactionTypes) ? interactionTypes : []) {
    const key = map[t];
    if (key && !seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  return result;
}


module.exports = {
  FOLLOWUP_UNSUPPORTED_FILTER_KEYS,
  ACTIVITY_RANKS,
  SALARY_RANGE_PATTERN,
  SALARY_BELOW_PATTERN,
  SALARY_ABOVE_PATTERN,
  RECHAT_MAX_SCAN_DAYS,
  RECHAT_CONSECUTIVE_OUTBOUND_LIMIT,
  RECHAT_MAX_PER_DAY,
  RECHAT_ACTIVE_MINUTES_START,
  RECHAT_ACTIVE_MINUTES_END,
  RECHAT_REQUIRED_INFO,
  RECHAT_REQUIRED_INFO_LOGIC,
  deterministicUnitFloat,
  buildHumanizedInteractionDelay,
  ACK_TOKENS,
  isPureAcknowledgement,
  extractJobNameShort,
  FILTER_DETAILS_SEP,
  parseFilterErrorDetails,
  cleanFilterErrorMessage,
  contentHash,
  normalizeContactValue,
  resolveThreadSourceChannelId,
  normalizeIdentifier,
  buildThreadMessageStableId,
  buildThreadMessageOccurredAt,
  buildVisibleThreadKey,
  buildFilterProfileEvidence,
  buildResumeTextFromPanel,
  buildResumePanelProfile,
  buildFollowupCandidateMetadata,
  buildChatPanelSourceProfile,
  parseExpectedPositionAndSalary,
  normalizeTimelineRows,
  hasResumePanelContent,
  evaluateRecommendFilters,
  evaluateInboundFilters,
  detectHardRejectedCandidateCondition,
  parseExperienceYearsRange,
  matchesExperienceFilters,
  matchesExpectPositionWhitelist,
  normalizeFilterArray,
  hasMeaningfulFilterValue,
  normalizeString,
  matchesDegreeFilters,
  matchesDegreeFilter,
  parseAge,
  matchesActivityFilter,
  matchesSalaryFilter,
  parseSalaryRange,
  extractExpectedCity,
  resolveFollowupImageSendTriggers,
  normalizeFollowupSourceType,
  resolveFollowupImageForSource,
  resolveFollowupCaptionForSource,
  localDateKey,
  extractSchoolName,
  deepMergeObjects,
  parseChatDecision,
  normalizeRequirementEvidence,
  parseLastTimeDaysAgo,
  hasConsecutiveUnrepliedMessages,
  buildLlmEvaluationMessage,
  countConsecutiveOutbound,
  hasCandidateInboundMessage,
  findLastOutboundMessage,
  isWithinActiveMinutes,
  formatMinuteRange,
  isRequiredInfoCollected,
  getMissingRequiredInfo,
  interactionTypesToRequiredInfo
};
