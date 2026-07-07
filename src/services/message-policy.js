'use strict';

const crypto = require('node:crypto');

// BOSS 平台禁止把沟通引流到站外(微信等):这类文案发出去本身就是账号风险信号,发送前拦截。
// 列表保守,只挡最明确的引流措辞,避免误伤正常话术。
const DEFAULT_FORBIDDEN_PHRASES = ['加微信', '加我微信', '微信详聊', '私加', 'vx', 'VX'];

function stableHash(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

// 返回命中的第一个禁语(供事件取证),未命中返回 null。纯函数,便于单测。
function findForbiddenPhrase(text, phrases = DEFAULT_FORBIDDEN_PHRASES) {
  const normalized = String(text || '');
  const list = Array.isArray(phrases) ? phrases : DEFAULT_FORBIDDEN_PHRASES;
  return list.find((phrase) => phrase && normalized.includes(String(phrase))) || null;
}

module.exports = { DEFAULT_FORBIDDEN_PHRASES, stableHash, findForbiddenPhrase };
