const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// toc-api.js 是页面 IIFE,不导出;按标记区间抽出运行事件格式化函数段做行为测试。
// 区间 = RUN_EVENT_TYPE_LABELS 起、updateLogTypeCounts 止,内含 formatRunEventForTimeline
// 及其全部依赖(summarize/humanize/firstText 等),不触碰 document/fetch。
function loadFormatter() {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const start = src.indexOf('const RUN_EVENT_TYPE_LABELS');
  const end = src.indexOf('function updateLogTypeCounts');
  assert.ok(start >= 0 && end > start, 'run event formatter block not found in toc-api.js');
  const code = src.slice(start, end);
  return new Function(`${code}; return { formatRunEventForTimeline, RUN_EVENT_TYPE_LABELS };`)();
}

test('TOC run event timeline renders Chinese titles for backend event types', () => {
  const { formatRunEventForTimeline, RUN_EVENT_TYPE_LABELS } = loadFormatter();

  // 映射表本身全中文(标题不含 ASCII 字母拼出的英文单词主体)
  for (const [type, [stage, title]] of Object.entries(RUN_EVENT_TYPE_LABELS)) {
    assert.ok(/[一-鿿]/.test(title), `title for ${type} should be Chinese, got: ${title}`);
    assert.ok(/[一-鿿]/.test(stage) || stage === 'AI', `stage for ${type} should be Chinese, got: ${stage}`);
  }

  // 截图回归 1:recordAction 直写事件(message=actionType,payload 带 source 标识)
  const exchange = formatRunEventForTimeline({
    event_type: 'exchange_phone_sent',
    message: 'exchange_phone_sent',
    payload: { candidateName: '王松彬', action_type: 'exchange_phone', source: 'deterministic_loop' }
  });
  assert.equal(exchange.title, '已发起换电话');
  assert.equal(exchange.stage, '动作');
  assert.ok(exchange.subtitle.includes('来源：自动流程'));
  assert.ok(!exchange.subtitle.includes('exchange_phone_sent'));
  assert.ok(!exchange.subtitle.includes('deterministic_loop'));

  // 截图回归 2:`X sent to Y` 模式翻译
  const confirmed = formatRunEventForTimeline({
    event_type: 'exchange_phone_sent',
    message: '换电话 sent to 王松彬',
    payload: { candidateName: '王松彬', actionType: 'exchange_phone' }
  });
  assert.ok(confirmed.subtitle.includes('已向「王松彬」发起换电话'));

  // 截图回归 3:followup checkpoint
  const checkpoint = formatRunEventForTimeline({
    event_type: 'followup_checkpoint',
    message: 'checkpoint after thread 1',
    payload: {}
  });
  assert.equal(checkpoint.title, '处理进行中');
  assert.equal(checkpoint.stage, '处理新回复');
  assert.equal(checkpoint.subtitle, '已处理 1 个会话');

  const forceRefresh = formatRunEventForTimeline({
    event_type: 'followup_thread_open_force_refresh',
    message: 'force refresh chat page before reopening 张三',
    payload: { candidateName: '张三' }
  });
  assert.equal(forceRefresh.title, '刷新沟通页并重试打开会话');
  assert.equal(forceRefresh.stage, '浏览器');

  const refreshUnverified = formatRunEventForTimeline({
    event_type: 'followup_thread_open_force_refresh_unverified',
    message: 'force refresh chat page not fully verified before reopening 张三',
    payload: { candidateName: '张三', url: '', readyOk: true }
  });
  assert.equal(refreshUnverified.title, '沟通页刷新状态未确认');
  assert.equal(refreshUnverified.stage, '浏览器');
});

test('TOC run event timeline labels auto soft-stop distinctly from a manual stop', () => {
  const { formatRunEventForTimeline } = loadFormatter();

  // 自动软停(关闭弹层受阻)不能落到 `*stopped` 兜底的「已手动停止」——那会误导 HR 以为是人工停的。
  const softStop = formatRunEventForTimeline({
    event_type: 'source_loop_popup_close_soft_stopped',
    message: 'popup close failed (streak 1/3), soft-stopping run without locking account: boss_recommend_popup_close_not_found',
    payload: { softStopped: true, closeFailureStreak: 1 }
  });
  assert.equal(softStop.stage, '寻源');
  assert.notEqual(softStop.title, '已手动停止');
  assert.ok(softStop.title.includes('弹层'));

  // 账号级不可判定停摆同样不是「已手动停止」,应显式标为异常停止。
  const suspicious = formatRunEventForTimeline({
    event_type: 'source_loop_suspicious_stopped',
    message: 'source stopped after uncertain BOSS automation state: source_automation_uncertain',
    payload: {}
  });
  assert.equal(suspicious.stage, '寻源');
  assert.notEqual(suspicious.title, '已手动停止');
});

test('TOC run event timeline renders run_stopped by stop reason instead of a blanket manual-stop label', () => {
  const { formatRunEventForTimeline } = loadFormatter();

  // 软停落库形态(客户库实录):run_stopped 的 message/payload.reason 携带软停原因。
  // 旧渲染一律「已手动停止」,客户看到会以为是自己停的(真实工单)。
  const closeSoftStop = formatRunEventForTimeline({
    event_type: 'run_stopped',
    message: 'source_popup_close_uncertain',
    payload: { reason: 'source_popup_close_uncertain', softStopped: true }
  });
  assert.notEqual(closeSoftStop.title, '已手动停止');
  assert.ok(closeSoftStop.title.includes('稍后自动重试'));

  const hijackSoftStop = formatRunEventForTimeline({
    event_type: 'run_stopped',
    message: 'source_page_hijacked',
    payload: { reason: 'source_page_hijacked', softStopped: true, hijackCount: 2 }
  });
  assert.notEqual(hijackSoftStop.title, '已手动停止');
  assert.ok(hijackSoftStop.title.includes('手动操作'));

  // 仅 message 携带 reason(payload 缺 reason 字段)也要能识别。
  const messageOnly = formatRunEventForTimeline({
    event_type: 'run_stopped',
    message: 'source_popup_open_uncertain',
    payload: {}
  });
  assert.notEqual(messageOnly.title, '已手动停止');

  // 未知 reason 但带 softStopped 标记 → 通用自动暂停文案。
  const genericSoft = formatRunEventForTimeline({
    event_type: 'run_stopped',
    message: 'some_future_soft_stop',
    payload: { softStopped: true }
  });
  assert.equal(genericSoft.title, '已自动暂停（稍后自动重试）');

  // 真正的人工停止保持原文案。
  const manual = formatRunEventForTimeline({
    event_type: 'run_stopped',
    message: 'stopped by user',
    payload: {}
  });
  assert.equal(manual.title, '已手动停止');

  // 新的页面守卫事件族有独立中文文案。
  const hijacked = formatRunEventForTimeline({
    event_type: 'source_loop_page_hijacked',
    message: 'top page navigated away from recommend (https://www.zhipin.com/web/chat/index), hijack 1/2',
    payload: { href: 'https://www.zhipin.com/web/chat/index', hijackCount: 1 }
  });
  assert.equal(hijacked.stage, '寻源');
  assert.ok(hijacked.title.includes('恢复'));

  const hijackStopEvent = formatRunEventForTimeline({
    event_type: 'source_loop_page_hijack_soft_stopped',
    message: 'browser page repeatedly navigated away externally (x2), soft-stopping run without locking account',
    payload: { softStopped: true, hijackCount: 2 }
  });
  assert.equal(hijackStopEvent.stage, '寻源');
  assert.ok(hijackStopEvent.title.includes('手动操作'));
  assert.notEqual(hijackStopEvent.title, '已手动停止');

  const popupOpenStopEvent = formatRunEventForTimeline({
    event_type: 'source_loop_popup_open_soft_stopped',
    message: 'detail popup failed to open 4 candidates in a row with page ownership intact, soft-stopping run without locking account',
    payload: { softStopped: true, popupNotOpenedStreak: 4 }
  });
  assert.equal(popupOpenStopEvent.stage, '寻源');
  assert.ok(popupOpenStopEvent.title.includes('打不开'));
});

test('TOC run event timeline translates frequent backend message patterns', () => {
  const { formatRunEventForTimeline } = loadFormatter();

  const rechat = formatRunEventForTimeline({
    event_type: 'rechat_checkpoint',
    message: 're-chat checkpoint after thread 3/12',
    payload: {}
  });
  assert.equal(rechat.subtitle, '复聊进度 3/12 个会话');

  const image = formatRunEventForTimeline({
    event_type: 'followup_image_sent',
    message: 'followup image sent to 王松彬',
    payload: { candidateName: '王松彬' }
  });
  assert.equal(image.title, '已发送跟进图片');
  assert.ok(image.subtitle.includes('已向「王松彬」发送跟进图片'));

  const failure = formatRunEventForTimeline({
    event_type: 'followup_loop_warning',
    message: '换电话 failed for 王松彬: timeout',
    payload: {}
  });
  assert.ok(failure.subtitle.includes('对「王松彬」执行换电话失败：timeout'));

  const overlay = formatRunEventForTimeline({
    event_type: 'boss_overlay_dismissed',
    message: 'dismissed 2 blocking BOSS overlay(s)',
    payload: {}
  });
  assert.equal(overlay.subtitle, '已关闭 2 个 BOSS 弹层');

  // 未知新类型:不报错,message 原样保留兜底
  const future = formatRunEventForTimeline({
    event_type: 'some_future_event',
    message: 'whatever new thing',
    payload: {}
  });
  assert.equal(future.subtitle, 'whatever new thing');
});
