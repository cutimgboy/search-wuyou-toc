// PRD V3 §6.3.2 4 层筛选 B 层 — 推荐列表标签初筛。
//
// 用法：候选人卡片解析出来后（含 age / city / expectPosition），用 per-job 的
// jobs.tag_filters JSONB 与之匹配。命中即"系统内跳过"——不消耗 BOSS 配额、
// 不打开 detail popup、不点不合适按钮（推荐列表 UI 没有该按钮，硬规则）。
//
// 设计原则：
// - 纯函数，无 IO，无副作用，方便测试和 hook 接入
// - fail-open：候选人字段缺失时该规则跳过判定（不误杀真候选人）
// - 多规则之间是 AND 短路：命中任一即返回 skip=true，但仍把全部命中项收齐放进
//   hits 用于事件追踪 / 日志诊断
// - 返回 hits 是规则名，方便在 source-loop 事件 payload 里直接展示，也便于将来
//   做"哪条规则把人拦得最多"的统计
//
// 运维 / 配置入口：
// 当前没有 UI 编辑入口（P1-2 暂未排），运维方式是直接对 jobs.tag_filters JSONB
// 字段做 SQL 写入。schema 字段名见下方 RULE_NAMES 常量，业务定义见 PRD V3 §6.3.2。
// 示例：
//   update jobs
//   set tag_filters = '{
//     "exclude_age_above": 40,
//     "exclude_age_below": 22,
//     "exclude_expect_city_not_in": ["北京", "上海"],
//     "exclude_expect_position_keywords": ["实习", "兼职"]
//   }'::jsonb
//   where job_key = '...';
// 把字段设为 NULL 或 {} 即等价于"关闭 B 层"。

const RULE_NAMES = {
  AGE_ABOVE: 'exclude_age_above',
  AGE_BELOW: 'exclude_age_below',
  CITY_NOT_IN: 'exclude_expect_city_not_in',
  POSITION_KEYWORDS: 'exclude_expect_position_keywords'
};

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function evaluateTagFilters(candidate, tagFilters) {
  const hits = [];

  if (!tagFilters || typeof tagFilters !== 'object') {
    return { skip: false, hits };
  }
  if (!candidate || typeof candidate !== 'object') {
    return { skip: false, hits };
  }

  // Rule 1: exclude_age_above —— 候选人年龄 >= 阈值则跳过
  const ageAbove = tagFilters[RULE_NAMES.AGE_ABOVE];
  if (isFiniteNumber(ageAbove) && isFiniteNumber(candidate.age)) {
    if (candidate.age >= ageAbove) {
      hits.push(RULE_NAMES.AGE_ABOVE);
    }
  }

  // Rule 2: exclude_age_below —— 候选人年龄 < 阈值则跳过
  const ageBelow = tagFilters[RULE_NAMES.AGE_BELOW];
  if (isFiniteNumber(ageBelow) && isFiniteNumber(candidate.age)) {
    if (candidate.age < ageBelow) {
      hits.push(RULE_NAMES.AGE_BELOW);
    }
  }

  // Rule 3: exclude_expect_city_not_in —— 期望工作城市不在白名单则跳过
  // 候选人卡片把"期望工作地"放到 candidate.city（沿用现有字段，不动）
  // 城市用 exact match：BOSS 卡片上的城市名是原子值（"北京" / "上海" / "南京"），
  // 不存在"南京-江苏"这种带后缀的复合写法，substring 匹配反而会让"南京" 误命
  // 中"济南京区"之类边界情况，所以坚持 trim+全等。
  const cityWhitelist = tagFilters[RULE_NAMES.CITY_NOT_IN];
  if (Array.isArray(cityWhitelist) && cityWhitelist.length > 0 && isNonEmptyString(candidate.city)) {
    const candidateCity = candidate.city.trim();
    const matched = cityWhitelist.some((entry) => {
      return isNonEmptyString(entry) && entry.trim() === candidateCity;
    });
    if (!matched) {
      hits.push(RULE_NAMES.CITY_NOT_IN);
    }
  }

  // Rule 4: exclude_expect_position_keywords —— 期望职位文本含任一关键词则跳过
  // 期望职位用 substring：候选人填的是自由文本（"Java 实习生" / "前端开发实习" /
  // "暑期实习生"），HR 想拦的是"实习" 这个关键词概念，不可能枚举所有写法，所以
  // 走子串匹配，由配置者保证关键词足够特异（"实习" 是合理的，"开发" 就过宽了）。
  const positionKeywords = tagFilters[RULE_NAMES.POSITION_KEYWORDS];
  if (Array.isArray(positionKeywords) && positionKeywords.length > 0 && isNonEmptyString(candidate.expectPosition)) {
    const positionText = candidate.expectPosition;
    const hit = positionKeywords.some((keyword) => {
      return isNonEmptyString(keyword) && positionText.includes(keyword);
    });
    if (hit) {
      hits.push(RULE_NAMES.POSITION_KEYWORDS);
    }
  }

  return { skip: hits.length > 0, hits };
}

module.exports = {
  evaluateTagFilters,
  RULE_NAMES
};
