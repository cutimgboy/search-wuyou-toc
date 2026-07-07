'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyBossQuotaSignal } = require('../src/services/boss-quota-signal-classifier');

test('classifyBossQuotaSignal maps BOSS quota wall phrases to stop reasons with evidence', () => {
  const cases = [
    {
      name: 'daily communication headcount cap',
      text: '  今日沟通人数已达上限\n请明日再试  ',
      signalClass: 'boss_chat_quota_exhausted',
      matchedPatternGroup: 'chat_quota',
      normalizedText: '今日沟通人数已达上限 请明日再试'
    },
    {
      name: 'candidate profile view count used up',
      text: '今日查看牛人次数已用完，开通权益后可继续查看',
      signalClass: 'boss_view_quota_exhausted',
      matchedPatternGroup: 'view_quota',
      normalizedText: '今日查看牛人次数已用完，开通权益后可继续查看'
    },
    {
      name: 'similar candidate profile view wording',
      text: '您今日查看牛人的次数已经用完，请明天再来',
      signalClass: 'boss_view_quota_exhausted',
      matchedPatternGroup: 'view_quota',
      normalizedText: '您今日查看牛人的次数已经用完，请明天再来'
    },
    {
      name: 'resume download count used up',
      text: '简历下载次数已用完，请明日再试',
      signalClass: 'boss_resume_quota_exhausted',
      matchedPatternGroup: 'resume_quota',
      normalizedText: '简历下载次数已用完，请明日再试'
    }
  ];

  for (const item of cases) {
    const result = classifyBossQuotaSignal(item.text);

    assert.equal(result.signalClass, item.signalClass, item.name);
    assert.equal(result.evidence.normalizedText, item.normalizedText, item.name);
    assert.equal(result.evidence.matchedPatternGroup, item.matchedPatternGroup, item.name);
  }
});

test('classifyBossQuotaSignal ignores generic VIP rights copy without an exhausted quota phrase', () => {
  const result = classifyBossQuotaSignal('开通VIP权益，获得更多曝光、沟通机会和专属服务');

  assert.equal(result, null);
});

test('classifyBossQuotaSignal 对超长文本(疊整页误传)直接放弃,避免 .* 跨段误匹配', () => {
  // 弹窗真实短句嵌在大段无关正文里:未守卫时 /沟通.*已达上限/ 会跨段误命中。
  const longNoise = '沟通从来不是问题' + '正文'.repeat(120) + '该职位已达上限';
  assert.ok(longNoise.length > 200);
  assert.equal(classifyBossQuotaSignal(longNoise), null);
});
