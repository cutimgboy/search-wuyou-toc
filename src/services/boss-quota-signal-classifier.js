'use strict';

function normalizeQuotaText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

const QUOTA_PATTERNS = [
  {
    signalClass: 'boss_chat_quota_exhausted',
    matchedPatternGroup: 'chat_quota',
    patterns: [
      /今日沟通(?:人数|数|权益数)?已(?:达上限|用完|耗尽)/,
      /沟通(?:人数|数|权益数).*(?:已达上限|已用完|用尽|耗尽)/,
      /该职位今日沟通数已达上限/
    ]
  },
  {
    signalClass: 'boss_view_quota_exhausted',
    matchedPatternGroup: 'view_quota',
    patterns: [
      /今日查看牛人次数已用完/,
      /今日查看牛人的次数已经用完/,
      /查看牛人(?:次数|数).*(?:已用完|已经用完|用尽|耗尽|达上限)/
    ]
  },
  {
    signalClass: 'boss_resume_quota_exhausted',
    matchedPatternGroup: 'resume_quota',
    patterns: [
      /简历下载次数已用完/,
      /下载简历(?:次数|数).*(?:已用完|已经用完|用尽|耗尽|达上限)/,
      /简历(?:下载|查看)(?:次数|数).*(?:已用完|已经用完|用尽|耗尽|达上限)/
    ]
  }
];

function classifyBossQuotaSignal(text) {
  const normalizedText = normalizeQuotaText(text);
  if (!normalizedText) return null;
  // 配额墙弹窗文本一般很短;超长几乎必是误传的整页文本,此时模式里的 .* 有跨段误匹配风险,
  // 直接放弃分类(交由上游 .business-block-wrap 的 blocked 判定兜底)。
  if (normalizedText.length > 200) return null;

  for (const group of QUOTA_PATTERNS) {
    if (group.patterns.some((pattern) => pattern.test(normalizedText))) {
      return {
        signalClass: group.signalClass,
        evidence: {
          normalizedText,
          matchedPatternGroup: group.matchedPatternGroup
        }
      };
    }
  }

  return null;
}

module.exports = { classifyBossQuotaSignal, normalizeQuotaText };
