const fs = require('node:fs/promises');

const {
  randomDelay,
  randomDelayBetween,
  realClick,
  realClickByText,
  bringToFront,
  setIgnoreInputEvents,
  acquireInputGuard,
  releaseInputGuards,
  verifyInputGuard,
  isBossChatConversationUrl,
  assertBossChatConversationPage,
  dismissBlockingOverlays,
  getUrl,
  evaluateJson,
  bossFetch,
  bossFormFetch,
  resolveBossBrowserErrorCode,
  isAuthExpiredPayload,
  buildBossFetchExpression,
  normalizeBossBrowserError,
  buildDismissBlockingOverlaysExpression
} = require('./boss-commands-core');

// 在浏览器里探测顶层页面是否被打回登录页 / 风控验证页。
const {
  inspectTopPageAuthState
} = require('./boss-commands-auth-probe');

const {
  humanMouseMove,
  jitterPointInsideRect,
  DETAIL_SCROLL_STEP_MIN,
  DETAIL_SCROLL_STEP_MAX,
  DETAIL_SCROLL_SMALL_STEP_MIN,
  DETAIL_SCROLL_SMALL_STEP_MAX,
  DETAIL_SCROLL_SMALL_STEP_PROBABILITY,
  DETAIL_SCROLL_BACKTRACK_PROBABILITY,
  DETAIL_SCROLL_BACKTRACK_MIN,
  DETAIL_SCROLL_BACKTRACK_MAX,
  DETAIL_SCROLL_WAIT_MIN,
  DETAIL_SCROLL_WAIT_MAX,
  DETAIL_SCROLL_LONG_WAIT_MIN,
  DETAIL_SCROLL_LONG_WAIT_MAX,
  DETAIL_SCROLL_LONG_WAIT_PROBABILITY,
  MAX_SCROLL_STEPS,
  MAX_EMPTY_STREAK,
  boundedRandomInt,
  buildResumeDetailScrollPlan
} = require('./boss-commands-anti-detection');


const {
  clickRecommendPager,
  inspectRecommendState,
  inspectRecommendDetail,
  buildRecommendPagerTargetExpression,
  buildRecommendStateExpression,
  buildRecommendDetailExpression,
  clickRecommendGreet,
  inspectRecommendQuotaState,
  buildRecommendQuotaStateExpression,
  buildRecommendGreetTargetExpression,
  buildRecommendGreetResultExpression,
  inspectRecommendList,
  loadMoreRecommendCandidates,
  buildLoadMoreRecommendCandidatesExpression,
  buildInspectRecommendListExpression,
  clickRecommendGreetByCoords,
  scrollRecommendCardIntoView,
  clickRecommendCard,
  switchRecommendToLatest,
  closeRecommendPopup,
  buildRecommendDetailUnfitButtonExpression,
  switchRecommendToGridView,
  buildSwitchRecommendViewExpression,
  selectRecommendJob,
  buildSelectRecommendJobExpression,
  clickFirstRecommendCard,
  buildClickFirstRecommendCardExpression,
  scrapeRecruitData,
  buildScrapeRecruitDataExpression,
  applyRecommendFilters,
  buildFindRecommendFilterConfirmExpr,
  buildDomClickRecommendFilterConfirmExpr,
  inspectRecommendFilterPanelState,
  closeRecommendFilterPanelBestEffort,
  buildApplyAgeFilterExpr,
  buildClickFilterItemOptionExpr,
  buildClickFirstDegreeCheckboxExpr
} = require('./boss-commands-recommend');




const {
  inspectContextSnapshot,
  buildContextSnapshotExpression,
  waitForPageReady,
  clearBossLoginState,
  navigateTo,
  isSameNavigationUrl,
  deriveBossReferer,
  clickAtCoords,
  tryClickPopupClose
} = require('./boss-commands-page');


const {
  openChatThread,
  inspectChatThreadState,
  buildOpenChatThreadExpression,
  buildChatThreadStateExpression,
  selectChatJobFilter,
  buildSelectChatJobFilterExpression,
  peekChatUnreadCount,
  buildPeekChatUnreadCountExpression,
  selectChatUnreadFilter,
  buildSelectChatUnreadFilterExpression,
  selectChatAllFilter,
  selectChatLabelFilter,
  buildSelectChatLabelFilterExpression,
  buildSelectChatAllFilterExpression,
  inspectVisibleChatList,
  buildInspectVisibleChatListExpression,
  clickChatRow,
  sendChatMessage,
  sendChatImage,
  normalizeChatMessageText,
  didOpenThreadSendMessage,
  readOpenThreadMessages,
  buildReadOpenThreadMessagesExpression,
  buildChatDialogUnfitButtonExpression,
  scrollChatList,
  buildScrollChatListExpression,
  inspectFullChatDataSources,
  buildInspectFullChatDataSourcesExpression,
  scrollChatListToUid,
  buildScrollChatListToUidExpression
} = require('./boss-commands-chat');



const {
  inspectAttachmentState,
  inspectResumePreviewMeta,
  downloadResumeAttachment,
  buildAttachmentStateExpression,
  buildResumePreviewMetaExpression,
  buildResumeDownloadExpression,
  clickRequestResume,
  clickExchangeAction,
  inspectResumeRequestState,
  buildInspectResumeRequestStateExpression,
  checkResumeDetailOpen,
  waitResumeDetailClosed,
  closeResumeDetail,
  buildCloseResumeDetailExpression,
  inspectResumeConsentState,
  buildResumeConsentStateExpression,
  acceptResumeConsent,
  buildAcceptResumeConsentTargetExpression,
  inspectContactRequestConsentState,
  buildContactRequestConsentStateExpression,
  acceptContactRequestConsent,
  buildAcceptContactRequestConsentTargetExpression,
  setupResumeCanvasCapture,
  resetResumeCanvasCapture,
  scrollAndReadResumeDetail,
  inspectContactExchangeState,
  buildInspectContactExchangeStateExpression,
  inspectExchangedContactValue
} = require('./boss-commands-resume');





















// 读取 BOSS 全局 nav 上"沟通"菜单项的未读徽标(`.menu-chat-badge` 内的数字)。
// 该徽标在所有页面常驻(包括 source loop 跑的 recommend 页),不需要切 tab。
// 用途:source loop 在每个候选人切换边界轻量探测,有未读则 break + 让 dispatcher
// 转去做 inbox drain(PRD §6.4.5 红点抢占)。
//
// 返回:
//   { ok: true, count: number, raw?: string, probe: 'menu-chat-badge' }
//   - count: 未读会话数;徽标不存在视为 0(BOSS 习惯:0 时不渲染徽标)
//   - "99+" 之类的 sentinel 文本解析为 99(够大触发抢占即可)
//   { ok: false, reason: '...' }  // 仅在 evaluate 本身抛错时





// BOSS 沟通页顶部除「全部 / 未读」之外，还有一行 .chat-label-item 标签:
// 「全部 / 新招呼 / 沟通中 / 已约面 / 已获取简历 / 已交换电话 / 已交换微信 / ...」
// 末段查漏补缺需要逐个进入「已获取简历 / 已交换电话 / 已交换微信」这三个二级标签,
// 把当日新获取的简历 / 手机号 / 微信号回写到数据库。
// labelText 必须与 BOSS UI 文案完全一致 (不能去空白也不能改成员)。点中后 BOSS 会在
// .chat-label-item 上加 selected class；已经处于该状态会快速 short-circuit 返回。






























// 关闭简历详情 popup，并校验关闭结果。Linux/Xvfb 下 click 偶发打不到，
// 返回 { closed: false } 时上层应当截图 + 跳过本轮，否则会出现"幽灵 popup"
// 把同一份简历反复读给后续候选人。




// 4 层筛选 C/D 命中后调用 BOSS 推荐详情 popup / 聊天对话框里的"不合适"按钮，
// 把候选人从推荐列表 / chat 里清出去（PRD V3 §6.3.2）。
//
// context:
//   - 'recommend_detail': 必查 recommendFrame iframe 内的 .btn-quxiao（详情 popup footer）
//   - 'chat_dialog':       chat 不在 iframe，是 main document。实地验证（127.0.0.1:9223
//                          BOSS chat 真实页面）确认 toolbar 不合适按钮 DOM 结构为
//                          .toolbar-box .toolbar-box-right .operate-exchange-right
//                            .not-fit-wrap .operate-icon-item .operate-btn → "不合适"。
//                          注意 .more-label > li 下拉菜单里也有"不合适"文字但 rect 是
//                          0×0 不可见——必须用 visibility 校验剔除，否则会误点。
//
// 失败时返回 { ok:false, reason:'no_unfit_button_found' | 'click_dispatch_failed:...' }
// 而不是抛错——上游 C/D 已决定 skip，让点击失败级联成 run failure 不合理。
async function markCandidateUnfit({
  cdpClient,
  targetId,
  urlPrefix,
  context = 'recommend_detail'
} = {}) {
  const isChat = context === 'chat_dialog';

  // Step 1: 定位按钮，拿中心坐标（含 frame offset）
  const findExpression = isChat
    ? buildChatDialogUnfitButtonExpression()
    : buildRecommendDetailUnfitButtonExpression();

  let target;
  try {
    target = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: findExpression
    });
  } catch (err) {
    return { ok: false, reason: 'evaluate_failed:' + (err?.message || String(err)) };
  }

  if (!target?.ok) {
    return { ok: false, reason: target?.reason || 'no_unfit_button_found' };
  }

  // Step 2: 派发点击
  // chat_dialog 模式下,BOSS 的 .not-fit-wrap 是 hover-展开的二次面板(实地探测:
  // 内层 .not-fit-wrap[style="display:none"] 在 mouseenter 后才 transition 出可点击
  // 区域)。dispatchMouseClick 把 mouseMoved + mousePressed + mouseReleased 背靠背
  // 发出去,Vue 的 @mouseenter handler 还没跑完 click 就来了,实测候选人不会被标。
  // 解决:hover 后等 700ms 让 Vue transition 完成,再 dispatchMouseClick。
  // recommend_detail 不需要这步:那是个静态 dialog,btn-quxiao 在 .dialog-footer 上一直
  // 可点,加 hover delay 只会拖慢推荐流。
  if (isChat) {
    try {
      if (typeof cdpClient.dispatchMouseMove === 'function') {
        await cdpClient.dispatchMouseMove({
          targetId,
          urlPrefix,
          x: target.x,
          y: target.y
        });
      } else {
        await cdpClient.sendCommand({
          targetId,
          urlPrefix,
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseMoved', x: target.x, y: target.y, button: 'none' }
        });
      }
      await randomDelayBetween(550, 1_050);
    } catch (_) { /* hover 失败不阻塞,继续按 best-effort 点 */ }
  }

  try {
    await cdpClient.dispatchMouseClick({
      targetId,
      urlPrefix,
      x: target.x,
      y: target.y
    });
  } catch (err) {
    return { ok: false, reason: 'click_dispatch_failed:' + (err?.message || String(err)) };
  }

  // Step 3: 等 UI 反应（popup 关闭 / 候选人卡片消失）
  await randomDelayBetween(650, 1_250);

  // Step 4: 验证（best-effort；recommend_detail 模式查 popup 是否消失，chat_dialog
  // 模式没有同等通用 indicator，验证不强制）
  let verified = null;
  if (!isChat) {
    try {
      verified = !(await checkResumeDetailOpen({ cdpClient, targetId, urlPrefix }));
    } catch (_) {
      verified = null;
    }
  }

  return {
    ok: true,
    clicked: true,
    context,
    matchedSelector: target.matchedSelector || null,
    verified
  };
}

















// 候选人通过 BOSS"换电话/换微信"协议主动发起交换请求时,招聘方端会出现:
//   (a) 底部 .notice-list 横条:"我想要和您交换联系方式，您是否同意 拒绝 同意"
//   (b) 聊天历史里 .message-card-wrap.boss-green 绿色卡片:"我想要和您交换微信，您是否同意"
//                                                       或 "...电话..." (同意/拒绝按钮)
// 跟简历 consent 形态完全对称。代码原本只处理简历,这里补"电话/微信"的双向检测,
// 让 inbox_drain 主流程能自动点同意,而不是让 LLM 误把"同意"作为聊天文本发出去。
//
// 返回:
//   { ok: true, consentPending: false }                                  // 没卡片
//   { ok: true, consentPending: true,                                    // 找到 pending
//     contactType: 'phone' | 'wechat' | 'unknown',                       // 卡片明确为微信/电话;
//                                                                        // 注:'联系方式' 在 BOSS 上等于 phone(见 deriveContactType),
//                                                                        // 'unknown' 仅在 BOSS 未来改文案时才出现
//     source: 'notice_bar' | 'message_card' }






// 详情页滚动不再使用固定 800px / 200ms 节奏。BOSS 详情 iframe 若监控 scrollTop
// 序列，等差位置 + 固定等待会形成明显行为指纹；这里用有边界的随机步长、随机阅读
// 停顿和低概率回看来保留吞吐，同时降低固定节拍。













module.exports = {
  getUrl,
  evaluateJson,
  bossFetch,
  bossFormFetch,
  // 反风控指纹纯函数导出,供 golden 快照测试锁定(零行为变更,additive)。
  jitterPointInsideRect,
  randomDelay,
  randomDelayBetween,
  boundedRandomInt,
  selectChatJobFilter,
  peekChatUnreadCount,
  selectChatUnreadFilter,
  selectChatAllFilter,
  selectChatLabelFilter,
  inspectVisibleChatList,
  clickChatRow,
  clearBossLoginState,
  navigateTo,
  waitForPageReady,
  clickRecommendPager,
  clickRecommendGreet,
  inspectRecommendState,
  inspectRecommendDetail,
  inspectContextSnapshot,
  openChatThread,
  inspectChatThreadState,
  inspectAttachmentState,
  inspectResumeConsentState,
  acceptResumeConsent,
  inspectContactRequestConsentState,
  acceptContactRequestConsent,
  inspectResumePreviewMeta,
  downloadResumeAttachment,
  bringToFront,
  setIgnoreInputEvents,
  acquireInputGuard,
  releaseInputGuards,
  verifyInputGuard,
  isBossChatConversationUrl,
  assertBossChatConversationPage,
  dismissBlockingOverlays,
  realClick,
  realClickByText,
  sendChatMessage,
  sendChatImage,
  clickRequestResume,
  clickExchangeAction,
  inspectResumeRequestState,
  inspectContactExchangeState,
  inspectExchangedContactValue,
  readOpenThreadMessages,
  selectRecommendJob,
  clickFirstRecommendCard,
  switchRecommendToGridView,
  inspectRecommendList,
  loadMoreRecommendCandidates,
  buildInspectRecommendListExpression,
  clickRecommendGreetByCoords,
  closeRecommendPopup,
  clickAtCoords,
  clickRecommendCard,
  switchRecommendToLatest,
  scrollRecommendCardIntoView,
  closeResumeDetail,
  scrapeRecruitData,
  setupResumeCanvasCapture,
  resetResumeCanvasCapture,
  scrollAndReadResumeDetail,
  applyRecommendFilters,
  markCandidateUnfit,
  humanMouseMove,
  scrollChatList,
  inspectFullChatDataSources,
  scrollChatListToUid,
  inspectRecommendQuotaState,
  inspectTopPageAuthState,
  buildRecommendQuotaStateExpression,
  buildResumeDetailScrollPlan,
  buildDismissBlockingOverlaysExpression,
};






