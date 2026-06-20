const fs = require('node:fs/promises');

const {
  randomDelay,
  randomDelayBetween,
  realClick,
  realClickByText,
  bringToFront,
  dismissBlockingOverlays,
  getUrl,
  evaluateJson,
  bossFetch,
  resolveBossBrowserErrorCode,
  isAuthExpiredPayload,
  buildBossFetchExpression,
  normalizeBossBrowserError,
  buildDismissBlockingOverlaysExpression
} = require('./boss-commands-core');

// 在浏览器里探测顶层页面是否被打回登录页 / 风控验证页。
// 任何"iframe / 关键节点缺失"型失败的诊断块都内联这段代码，
// 让 boss-auth-state 服务能根据 onLogin/onSafe 判停摆。
const {
  TOP_PAGE_AUTH_PROBE_SNIPPET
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


async function clickRecommendPager({
  cdpClient,
  targetId,
  direction = 'next',
  urlPrefix
} = {}) {
  const normalizedDirection = direction === 'prev' ? 'prev' : 'next';
  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendPagerTargetExpression({ direction: normalizedDirection })
  });

  if (!target?.ok) {
    throw new Error(target?.reason || 'boss_recommend_pager_not_found');
  }

  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: target.x, toY: target.y });
  await cdpClient.dispatchMouseClick({
    targetId,
    urlPrefix,
    x: target.x,
    y: target.y
  });

  // Wait for the page to stabilize after click before returning.
  // Polls inspectRecommendState until detailOpen changes or timeout (2s).
  const clickedAt = Date.now();
  let settled = false;
  while (!settled && Date.now() - clickedAt < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      const state = await evaluateJson({
        cdpClient,
        targetId,
        urlPrefix,
        expression: buildRecommendStateExpression()
      });
      if (state?.ok) {
        settled = true;
      }
    } catch (_) {
      // ignore transient errors during stabilization
    }
  }

  return {
    ok: true,
    direction: normalizedDirection,
    x: target.x,
    y: target.y
  };
}

async function inspectRecommendState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const state = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendStateExpression()
  });

  if (!state?.ok) {
    throw new Error(state?.reason || 'boss_recommend_state_unavailable');
  }

  return state;
}

async function inspectRecommendDetail({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const detail = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendDetailExpression()
  });

  if (!detail?.ok) {
    throw new Error(detail?.reason || 'boss_recommend_detail_unavailable');
  }

  const hasMeaningfulDetail = Boolean(
    detail.name
    || detail.currentActionText
    || detail.hasExperienceSection
    || detail.hasEducationSection
    || (detail.detailText && detail.detailText.trim())
  );

  if (!hasMeaningfulDetail) {
    throw new Error('boss_recommend_detail_empty');
  }

  return detail;
}

async function inspectContextSnapshot({
  cdpClient,
  targetId,
  urlPrefix,
  jobId = null
} = {}) {
  const snapshot = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildContextSnapshotExpression({ jobId })
  });

  if (!snapshot?.ok) {
    throw new Error(snapshot?.reason || 'boss_context_snapshot_unavailable');
  }

  return snapshot;
}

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





function buildRecommendPagerTargetExpression({ direction }) {
  const selector = `.turn-btn.${direction}`;

  return `(() => {
    try {
    const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    const recDoc = recFrame?.contentDocument;
    if (!recFrame || !recDoc) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
    }

    const detailWrap = recDoc.querySelector('.resume-detail-wrap');
    if (!detailWrap) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_detail_not_open' });
    }

    const pager = recDoc.querySelector(${JSON.stringify(selector)});
    if (!pager) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_pager_not_found' });
    }

    const style = recDoc.defaultView.getComputedStyle(pager);
    const frameRect = recFrame.getBoundingClientRect();
    const pagerRect = pager.getBoundingClientRect();
    const visible = style.display !== 'none'
      && style.visibility !== 'hidden'
      && Number(style.opacity || 1) !== 0
      && pagerRect.width > 0
      && pagerRect.height > 0;

    if (!visible) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_pager_not_visible' });
    }

    return JSON.stringify({
      ok: true,
      x: frameRect.left + pagerRect.left + pagerRect.width / 2,
      y: frameRect.top + pagerRect.top + pagerRect.height / 2
    });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_pager_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildRecommendStateExpression() {
  return `(() => {
    try {
    const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    const recDoc = recFrame?.contentDocument;
    if (!recFrame || !recDoc) {
      return JSON.stringify({
        ok: false,
        reason: 'boss_recommend_frame_unavailable',
        diagnostic: ${TOP_PAGE_AUTH_PROBE_SNIPPET}
      });
    }

    const detailWrap = recDoc.querySelector('.resume-detail-wrap');
    const nextPager = recDoc.querySelector('.turn-btn.next');
    const prevPager = recDoc.querySelector('.turn-btn.prev');
    const detailAction = detailWrap
      ? Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'))
        .map((node) => (node.textContent || '').trim())
        .find(Boolean) || null
      : null;
    // Avoid recDoc.body.innerText: once recommend list accumulates 200+ cards
    // (40k+ DOM nodes) the full-body text dump forces a synchronous layout that
    // blows past our 10s poll window and starves other probes. Scope the
    // "为你推荐/相似" detection to the detail subtree only; when detail is closed
    // there is no similar-candidate section anyway.
    let similarCandidatesVisible = false;
    if (detailWrap) {
      const scope = detailWrap.parentElement || detailWrap;
      const similarNode = scope.querySelector(
        '.similar-candidate, .similar-candidate-wrap, .similar-wrap, [class*="similar-candidate"], [class*="similar-wrap"], [class*="recommend-similar"]'
      );
      if (similarNode && isVisible(recDoc, similarNode)) {
        similarCandidatesVisible = true;
      } else {
        // Scoped textual fallback: limit to detailWrap subtree (a few hundred
        // nodes) instead of the full body (tens of thousands of nodes).
        const scopedText = ((scope.textContent || '').replace(/\\s+/g, ' ').trim()).slice(0, 4000);
        similarCandidatesVisible = scopedText.includes('为你推荐') && scopedText.includes('相似');
      }
    }

    return JSON.stringify({
      ok: true,
      detailOpen: Boolean(detailWrap),
      nextVisible: isVisible(recDoc, nextPager),
      prevVisible: isVisible(recDoc, prevPager),
      similarCandidatesVisible,
      currentActionText: detailAction
    });

    function isVisible(doc, node) {
      if (!node) {
        return false;
      }

      const style = doc.defaultView.getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && Number(style.opacity || 1) !== 0
        && rect.width > 0
        && rect.height > 0;
    }
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildRecommendDetailExpression() {
  return `(() => {
    try {
    const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    const recDoc = recFrame?.contentDocument;
    if (!recFrame || !recDoc) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
    }

    const detailWrap = recDoc.querySelector('.resume-detail-wrap');
    if (!detailWrap) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_detail_not_open' });
    }

    const detailFrame = detailWrap.querySelector('iframe[src*="/web/frame/c-resume/"]');
    const detailDoc = detailFrame?.contentDocument || null;
    const detailRoot = detailDoc?.body || detailWrap;
    const detailText = (detailRoot?.innerText || '').replace(/\\s+/g, ' ').trim();
    const directIdNode = detailWrap.querySelector('[encrypt-geek-id]');
    const detailFrameSrc = detailFrame?.getAttribute('src') || '';
    const identityHints = collectIdentityHints({
      detailSrc: detailFrameSrc,
      directId: directIdNode?.getAttribute('encrypt-geek-id') || ''
    });
    const detailName = findFirstText(detailRoot, [
      '.resume-name',
      '.geek-name',
      '.base-name',
      '[class*="geek-name"]',
      '[class*="resume-name"]',
      'h1',
      'h2'
    ]);
    // Look for greet/action button inside detailWrap first, then fallback to detail panel button
    let currentActionText = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'))
      .map((node) => (node.textContent || '').trim())
      .find((t) => t === '立即沟通' || t === '打招呼' || t === '继续沟通') || null;
    if (!currentActionText) {
      const panelBtn = Array.from(recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2'))
        .find((btn) => !btn.closest('.candidate-card-wrap, .card-inner'));
      currentActionText = panelBtn ? (panelBtn.textContent || '').trim() : null;
    }

    // selectedCardName 之前在这里通过"找列表里 '继续沟通' 按钮的卡片"来回填身份——
    // 但这等价于"上一个已 greet 的候选"，而不是"当前 detail 显示的候选"，
    // 在 greet 完任何一个候选后会持续把 detail 误报成那张已 greet 的卡 → mismatch 误警。
    // canvas 渲染下身份本来就拿不到，老实返回空，让上层把"无身份信号"当不可判定就好。
    return JSON.stringify({
      ok: true,
      bossEncryptGeekId: identityHints[0] || null,
      name: detailName,
      detailFrameSrc,
      identityHints,
      currentActionText,
      hasExperienceSection: detailText.includes('工作经历'),
      hasEducationSection: detailText.includes('教育经历'),
      detailText: detailText.slice(0, 2000)
    });

    function findFirstText(root, selectors) {
      for (const selector of selectors) {
        const node = root.querySelector(selector);
        const text = (node?.textContent || '').trim();
        if (text) {
          return text;
        }
      }

      return null;
    }

    function collectIdentityHints({ detailSrc, directId }) {
      const hints = [];
      if (directId) {
        hints.push(directId);
      }
      const patterns = [
        /encryptGeekId=([^&#]+)/ig,
        /geekId=([^&#]+)/ig,
        /gid=([^&#]+)/ig,
        /resumeid=([^&#]+)/ig
      ];

      for (const pattern of patterns) {
        for (const match of detailSrc.matchAll(pattern)) {
          if (match[1]) {
            hints.push(match[1]);
          }
        }
      }

      return [...new Set(hints)];
    }
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_detail_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildContextSnapshotExpression({ jobId = null } = {}) {
  return `(() => {
    try {
      const currentUrl = window.location.href || '';
      const title = document.title || '';
      const shell = currentUrl.includes('/web/chat/recommend')
        ? 'recommend'
        : currentUrl.includes('/web/chat/index')
          ? 'chat'
          : 'other';
      const expectedJobId = ${JSON.stringify(jobId || '')};
      const jobIdMatch = currentUrl.match(/[?&]jobid=([^&#]+)/i);
      const pageJobId = jobIdMatch ? decodeURIComponent(jobIdMatch[1]) : '';
      const recommendFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recommendDoc = recommendFrame?.contentDocument || null;
      const detailWrap = recommendDoc?.querySelector('.resume-detail-wrap') || null;
      const detailText = (detailWrap?.innerText || '').replace(/\\s+/g, ' ').trim();
      const geekIdNode = detailWrap?.querySelector('[encrypt-geek-id]') || null;
      const nameNode = detailWrap?.querySelector('.resume-name, .geek-name, .base-name, h1, h2') || null;
      const activeChatItem = document.querySelector('.geek-item.selected, .geek-item.active, .user-item.active, .dialog-item.active, .chat-item.active');
      const activeThread = activeChatItem
        ? {
          name: (activeChatItem.querySelector('.geek-name, .name')?.textContent || '').trim(),
          jobName: (activeChatItem.querySelector('.source-job, .job-name')?.textContent || '').trim(),
          lastTime: (activeChatItem.querySelector('.time, .time-shadow')?.textContent || '').trim()
        }
        : null;
      // Extract real encryptUid from Vue component data (chat page DOM attrs are empty)
      let chatVueEncryptUid = '';
      if (activeChatItem) {
        const wrap = (activeChatItem.closest ? activeChatItem.closest('.geek-item-wrap') : null) || activeChatItem;
        const vue = wrap.__vue__ || activeChatItem.__vue__;
        chatVueEncryptUid = vue?.$props?.source?.encryptUid || vue?.$data?.source?.encryptUid || '';
      }
      // Fallback: extract from conversation panel Vue components
      if (!chatVueEncryptUid && shell === 'chat') {
        const convPanel = document.querySelector('.chat-conversation');
        if (convPanel) {
          const walkForUid = (el) => {
            if (el.__vue__) {
              const v = el.__vue__;
              const d = v.$data?.currentData || v.$data?.geek || v.$props?.geek;
              if (d?.encryptUid) return d.encryptUid;
            }
            for (const child of el.children || []) {
              const found = walkForUid(child);
              if (found) return found;
            }
            return '';
          };
          chatVueEncryptUid = walkForUid(convPanel);
        }
      }
      const domEncryptUid = activeChatItem?.getAttribute('data-uid') || activeChatItem?.getAttribute('data-encrypt-uid') || '';
      const domActiveUid = domEncryptUid || activeChatItem?.dataset?.uid || activeChatItem?.dataset?.encryptUid || '';
      const attachmentButton = Array.from(document.querySelectorAll('button, a, span, div'))
        .find((node) => /附件简历|附件|PDF/i.test((node.textContent || '').trim()));
      const attachmentCard = Array.from(document.querySelectorAll('a, div, span'))
        .find((node) => /\\.pdf\\b/i.test((node.textContent || '').trim()));
      const attachmentVisible = Boolean(attachmentCard || attachmentButton);
      const attachmentDisabled = Boolean(
        attachmentButton
        && (
          attachmentButton.disabled
          || attachmentButton.getAttribute('aria-disabled') === 'true'
          || attachmentButton.classList.contains('disabled')
        )
      );

      return JSON.stringify({
        ok: true,
        page: {
          url: currentUrl,
          title,
          shell
        },
        job: {
          encryptJobId: pageJobId || '',
          jobName: '',
          matchesRunJob: expectedJobId ? pageJobId === expectedJobId : null
        },
        candidate: {
          bossEncryptGeekId: geekIdNode?.getAttribute('encrypt-geek-id') || chatVueEncryptUid || '',
          name: (nameNode?.textContent || '').trim(),
          inDetail: Boolean(detailWrap),
          detailText
        },
        thread: {
          encryptUid: chatVueEncryptUid || domEncryptUid || '',
          activeUid: chatVueEncryptUid || domActiveUid || '',
          isUnread: Boolean(activeChatItem?.querySelector('.unread, .unread-count, [class*="unread"]')),
          activeThread
        },
        attachment: {
          present: attachmentVisible,
          buttonEnabled: Boolean(attachmentButton) && !attachmentDisabled
        }
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_context_snapshot_error:' + (err && err.message || String(err)) });
    }
  })()`;
}






async function clickRecommendGreet({
  cdpClient,
  targetId,
  urlPrefix,
  random = Math.random
} = {}) {
  // 先查 quota：付费拦截弹框一旦出现，会让 iframe 里的详情按钮消失/不可见，
  // 若先走 target 查找会以 boss_recommend_greet_button_not_found 抛错，quota 探测永远轮不上。
  // 这里提前探一次 business-block 状态，blocked 直接返回 quotaExhausted。
  const preTargetQuotaState = await inspectRecommendQuotaState({
    cdpClient,
    targetId,
    urlPrefix
  });

  if (preTargetQuotaState?.blocked) {
    return {
      ok: false,
      greeted: false,
      resultText: preTargetQuotaState.dialogText || '',
      alreadyChatting: false,
      quotaExhausted: true,
      reason: preTargetQuotaState.reason || 'boss_chat_quota_exhausted'
    };
  }

  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendGreetTargetExpression()
  });

  if (!target?.ok) {
    // target 拿不到时再补一次 quota 探测：Boss 点击 -> 隐藏详情 -> 展示付费框之间存在竞态，
    // 第一次 pre-target 检查时可能弹框还没渲染出来。
    const postTargetQuotaState = await inspectRecommendQuotaState({
      cdpClient,
      targetId,
      urlPrefix
    });
    if (postTargetQuotaState?.blocked) {
      return {
        ok: false,
        greeted: false,
        resultText: postTargetQuotaState.dialogText || '',
        alreadyChatting: false,
        quotaExhausted: true,
        reason: postTargetQuotaState.reason || 'boss_chat_quota_exhausted'
      };
    }
    throw new Error(target?.reason || 'boss_recommend_greet_not_found');
  }

  // If button already says "继续沟通", candidate was already greeted — skip without clicking
  if (target.alreadyChatting) {
    return {
      ok: true,
      greeted: false,
      resultText: target.buttonText || '继续沟通',
      alreadyChatting: true
    };
  }

  const clickPoint = jitterPointInsideRect({
    x: target.x,
    y: target.y,
    width: target.width,
    height: target.height,
    random
  });
  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: clickPoint.x, toY: clickPoint.y });
  await cdpClient.dispatchMouseClick({
    targetId,
    urlPrefix,
    x: clickPoint.x,
    y: clickPoint.y
  });

  const clickedAt = Date.now();
  let settled = false;
  let pendingReason = 'boss_recommend_greet_result_pending';
  while (!settled && Date.now() - clickedAt < 10_000) {
    // 轮询节拍抖动:固定 200ms 等间隔 evaluate 会在页面上留下可被频域识别的脚本探测
    // 节奏。围绕 200ms 抖动打散,既不显著拉长 10s 窗口内的探测密度,又消除规律节拍。
    await randomDelay(140, 320);
    try {
      const quotaState = await inspectRecommendQuotaState({
        cdpClient,
        targetId,
        urlPrefix
      });
      if (quotaState?.blocked) {
        return {
          ok: false,
          greeted: false,
          resultText: quotaState.dialogText || '',
          alreadyChatting: false,
          quotaExhausted: true,
          reason: quotaState.reason || 'boss_chat_quota_exhausted'
        };
      }

      const state = await evaluateJson({
        cdpClient,
        targetId,
        urlPrefix,
        expression: buildRecommendGreetResultExpression()
      });
      if (state?.ok) {
        settled = true;
        // Post-click success: regardless of whether the button now says
        // "继续沟通"/"已沟通" or a toast appeared, this very click is what triggered
        // the transition, so it counts as a fresh greet. `alreadyChatting` is reserved
        // for the pre-click case (candidate was already chatting before we clicked).
        return {
          ok: true,
          greeted: true,
          resultText: state.resultText || '',
          alreadyChatting: false
        };
      }
      pendingReason = state?.reason || pendingReason;
    } catch (_) {
      // ignore transient errors during stabilization
    }
  }

  const finalQuotaState = await inspectRecommendQuotaState({
    cdpClient,
    targetId,
    urlPrefix
  });

  if (finalQuotaState?.blocked) {
    return {
      ok: false,
      greeted: false,
      resultText: finalQuotaState.dialogText || '',
      alreadyChatting: false,
      quotaExhausted: true,
      reason: finalQuotaState.reason || 'boss_chat_quota_exhausted'
    };
  }

  // 轮询超时仍未确认 greet 成功:可能是顶层风控验证浮层(登录/安全验证/滑块)挡住了
  // 按钮态翻转。探测一次顶层风控;命中则上抛 riskBlocked,让上层立即停掉当前 run、
  // 不再继续连点——避免把一次软验证喂成账号级硬封(根因①)。正常 greet 已在上面
  // settled 提前返回,不会跑到这里,故对正常路径零额外开销。
  try {
    const riskProbe = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: TOP_PAGE_AUTH_PROBE_SNIPPET_JSON
    });
    if (riskProbe && (riskProbe.onLogin || riskProbe.onSafe || riskProbe.onSafeModal)) {
      return {
        ok: false,
        greeted: false,
        resultText: '',
        alreadyChatting: false,
        quotaExhausted: false,
        riskBlocked: true,
        reason: riskProbe.onLogin ? 'boss_login_required' : 'boss_risk_verify_blocked'
      };
    }
  } catch (_) {
    // 探测失败不阻断:退回原 pending 返回,宁可漏判也不误停正常流程。
  }

  return {
    ok: false,
    greeted: false,
    resultText: '',
    alreadyChatting: false,
    quotaExhausted: false,
    reason: pendingReason
  };
}

async function inspectRecommendQuotaState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendQuotaStateExpression()
  });

  if (!result?.ok) {
    return { ok: false, blocked: false, reason: result?.reason || 'boss_recommend_quota_state_unavailable' };
  }

  return result;
}

function buildRecommendQuotaStateExpression() {
  return `(() => {
    try {
      // 以 Boss 前端的语义 class 为主判据：
      //   .business-block-wrap / .business-block-dialog 是 Boss 自己命名的"业务拦截弹窗"容器，
      //   任何付费/权益拦截（沟通上限、查看上限、下载上限等）都套这层 wrapper。
      //   这层契约比弹框文案稳得多（文案已经从"今日沟通权益数已达上限/需付费购买"
      //   改成"该职位今日沟通数已达上限/付费解锁上限"至少一次）。
      //
      // 文案关键字只做 reason 细分（用于日志 / API 反馈文案），不作为 blocked 主判据。
      // 兜底：如果哪天 Boss 改掉了 business-block class，仍然用旧文案关键字在通用 dialog
      //      容器里再扫一遍，保留最后一道防线。
      const BUSINESS_BLOCK_SELECTORS = ['.business-block-wrap', '.business-block-dialog'];
      const FALLBACK_DIALOG_SELECTORS = [
        '.dialog-wrap.active',
        '.boss-dialog__wrapper',
        '.boss-popup__wrapper',
        '.dialog-container'
      ];
      const FALLBACK_KEYWORD_PATTERN = /今日沟通(?:权益)?数已达上限|沟通权益数已达上限|需付费购买|付费解锁上限|购买聊天加油包/;

      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && Number(style.opacity || 1) !== 0
          && rect.width > 0
          && rect.height > 0;
      };

      const collectVisible = (selectors) => {
        const nodes = selectors
          .flatMap((selector) => Array.from(document.querySelectorAll(selector)))
          .filter((el, index, arr) => arr.indexOf(el) === index);
        return nodes.filter(isVisible);
      };

      const classifyReason = (text) => {
        if (/沟通|打招呼|聊天|加油包/.test(text)) return 'boss_chat_quota_exhausted';
        if (/查看|看简历/.test(text)) return 'boss_view_quota_exhausted';
        if (/下载|简历库/.test(text)) return 'boss_resume_quota_exhausted';
        // inspectRecommendQuotaState 现同时供 greet 流程与"打开详情读简历"步骤调用，
        // 看到未知付费拦截时默认仍按 chat_quota 处理，让上层走停排逻辑，总比漏掉好
        //（上层 isQuotaExhaustedReason 三类都会触发停排，归类偏差不影响"停不停"）。
        return 'boss_chat_quota_exhausted';
      };

      const pickText = (nodes) => {
        for (const el of nodes) {
          const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
          if (text) return text;
        }
        return '';
      };

      // 主判据：business-block class 可见
      const blockers = collectVisible(BUSINESS_BLOCK_SELECTORS);
      if (blockers.length > 0) {
        const text = pickText(blockers);
        return JSON.stringify({
          ok: true,
          blocked: true,
          reason: classifyReason(text),
          source: 'business_block_class',
          dialogText: text.slice(0, 200)
        });
      }

      // 兜底：通用 dialog 容器 + 已知关键字
      const fallbacks = collectVisible(FALLBACK_DIALOG_SELECTORS);
      for (const el of fallbacks) {
        const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
        if (text && FALLBACK_KEYWORD_PATTERN.test(text)) {
          return JSON.stringify({
            ok: true,
            blocked: true,
            reason: classifyReason(text),
            source: 'keyword_fallback',
            dialogText: text.slice(0, 200)
          });
        }
      }

      return JSON.stringify({ ok: true, blocked: false });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_quota_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildRecommendGreetTargetExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
      }

      const detailWrap = recDoc.querySelector('.resume-detail-wrap');
      if (!detailWrap) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_detail_not_open' });
      }

      // Search inside detailWrap first, then fallback to detail-panel greet button outside detailWrap
      let buttons = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'));
      let greetBtn = buttons.find((btn) => {
        const text = (btn.textContent || '').replace(/\\s+/g, '').trim();
        return text === '立即沟通' || text === '打招呼' || text === '继续沟通';
      });

      // Fallback: look for the detail panel greet button (btn-sure-v2/btn-greet) that is NOT inside a card
      if (!greetBtn) {
        const allBtns = Array.from(recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2'));
        greetBtn = allBtns.find((btn) => {
          const text = (btn.textContent || '').replace(/\\s+/g, '').trim();
          const inCard = btn.closest('.candidate-card-wrap, .card-inner');
          return !inCard && (text === '立即沟通' || text === '打招呼' || text === '继续沟通');
        });
      }

      if (!greetBtn) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_button_not_found' });
      }

      const style = recDoc.defaultView.getComputedStyle(greetBtn);
      const frameRect = recFrame.getBoundingClientRect();
      const btnRect = greetBtn.getBoundingClientRect();
      const visible = style.display !== 'none'
        && style.visibility !== 'hidden'
        && Number(style.opacity || 1) !== 0
        && btnRect.width > 0
        && btnRect.height > 0;

      if (!visible) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_button_not_visible' });
      }

      const disabled = greetBtn.disabled
        || greetBtn.getAttribute('aria-disabled') === 'true'
        || greetBtn.classList.contains('disabled');

      if (disabled) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_button_disabled' });
      }

      const text = (greetBtn.textContent || '').replace(/\\s+/g, '').trim();

      return JSON.stringify({
        ok: true,
        x: frameRect.left + btnRect.left + btnRect.width / 2,
        y: frameRect.top + btnRect.top + btnRect.height / 2,
        width: btnRect.width,
        height: btnRect.height,
        buttonText: text,
        alreadyChatting: text === '继续沟通'
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildRecommendGreetResultExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
      }

      const postGreetTextPattern = /(继续沟通|已沟通|已打招呼|打招呼成功|已发送|沟通中)/;
      const normalize = (t) => (t || '').replace(/\\s+/g, '').trim();

      const detailWrap = recDoc.querySelector('.resume-detail-wrap');
      if (!detailWrap) {
        return JSON.stringify({ ok: true, resultText: 'detail_closed_after_greet', alreadyChatting: false });
      }

      // 1) Search inside detailWrap for an indicator button
      const detailButtons = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'));
      const detailHit = detailButtons.find((btn) => postGreetTextPattern.test(normalize(btn.textContent)));
      if (detailHit) {
        return JSON.stringify({
          ok: true,
          resultText: normalize(detailHit.textContent),
          alreadyChatting: /(继续沟通|已沟通|已打招呼)/.test(normalize(detailHit.textContent))
        });
      }

      // 2) Fallback: detail-panel greet button outside detailWrap (mirrors target selector fallback)
      const fallbackButtons = Array.from(
        recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2, .btn, button')
      );
      const fallbackHit = fallbackButtons.find((btn) => {
        const inCard = btn.closest('.candidate-card-wrap, .card-inner');
        if (inCard) return false;
        return postGreetTextPattern.test(normalize(btn.textContent));
      });
      if (fallbackHit) {
        return JSON.stringify({
          ok: true,
          resultText: normalize(fallbackHit.textContent),
          alreadyChatting: /(继续沟通|已沟通|已打招呼)/.test(normalize(fallbackHit.textContent))
        });
      }

      // 3) Toast based success indicator (Boss commonly shows a transient "已打招呼" toast)
      const toastSelectors = [
        '.boss-toast',
        '.toast-text',
        '.boss-toast__text',
        '.bsi-toast',
        '.iui-message'
      ];
      const toastNodes = toastSelectors
        .flatMap((sel) => Array.from(recDoc.querySelectorAll(sel)))
        .concat(toastSelectors.flatMap((sel) => Array.from(document.querySelectorAll(sel))));
      const toastHit = toastNodes.find((el) => {
        if (!el) return false;
        const text = normalize(el.innerText || el.textContent);
        return text && /(打招呼成功|已打招呼|沟通已建立|招呼已发出)/.test(text);
      });
      if (toastHit) {
        return JSON.stringify({
          ok: true,
          resultText: normalize(toastHit.innerText || toastHit.textContent),
          alreadyChatting: true
        });
      }

      return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_result_pending' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_result_error:' + (err && err.message || String(err)) });
    }
  })()`;
}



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







async function waitForPageReady({
  cdpClient,
  targetId,
  urlPrefix,
  selector = null,
  timeoutMs = 8_000,
  pollIntervalMs = 200
} = {}) {
  // 轮询 readyState 到 'complete'。如果传了 selector，再额外要求该元素已渲染
  // 且可见。失败不抛异常，由调用方决定回退策略。
  const deadline = Date.now() + timeoutMs;
  const expression = selector
    ? `JSON.stringify({
        ready: document.readyState === 'complete',
        visible: !!Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
          .find((el) => el.offsetWidth > 0 && el.offsetHeight > 0)
      })`
    : `JSON.stringify({ ready: document.readyState === 'complete', visible: true })`;

  while (Date.now() < deadline) {
    try {
      const state = await evaluateJson({ cdpClient, targetId, urlPrefix, expression });
      if (state.ready && state.visible) {
        return { ok: true, waitedMs: timeoutMs - (deadline - Date.now()) };
      }
    } catch (_) {
      // 导航中文档暂不可用，下一轮再试
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return { ok: false, reason: 'navigation_ready_timeout', waitedMs: timeoutMs };
}

async function navigateTo({
  cdpClient,
  targetId,
  urlPrefix,
  url,
  timeoutMs = 30_000,
  skipIfMatches = true,
  waitForSelector = null,
  readyTimeoutMs = 8_000,
  referrer = null
} = {}) {
  if (!url) {
    throw new Error('boss_navigate_url_required');
  }

  let existingUrl = '';
  try {
    existingUrl = await getUrl({ cdpClient, targetId, urlPrefix });
  } catch (_) {
    // best-effort; navigate even if we can't read current URL
  }

  if (skipIfMatches && existingUrl && isSameNavigationUrl(existingUrl, url)) {
    return {
      ok: true,
      url: existingUrl,
      skipped: true
    };
  }

  // CDP Page.navigate 默认不发 Referer 头,这是高优先级的 bot 指纹。真实
  // 用户绝大多数 navigation 都带 Referer,缺失等于在请求里挂"我是脚本"的牌子。
  // 如果当前已经在 zhipin.com 站内,复用当前 URL 当 Referer (最贴近真实 SPA
  // 跳转的语义);否则用站内首页兜底,既避免泄露 about:blank / chrome://
  // 这类开发态 URL,也比空 Referer 自然得多。
  const navParams = { url };
  const referer = referrer || deriveBossReferer(existingUrl);
  if (referer) navParams.referrer = referer;

  await cdpClient.sendCommand({
    targetId,
    urlPrefix,
    method: 'Page.navigate',
    params: navParams,
    timeoutMs
  });

  // 等页面真正就绪：先 poll readyState（+ 可选元素可见），到位就走，超时兜底。
  // 比裸 sleep 1.5s 快得多（一般 200-800ms 就 ready），慢页面也不会被砍头。
  const ready = await waitForPageReady({
    cdpClient,
    targetId,
    urlPrefix,
    selector: waitForSelector,
    timeoutMs: readyTimeoutMs
  });

  // 加一点人化抖动；ready 失败时给稍长一点（页面还在挣扎，多等一拍降低后续 race）。
  await randomDelay(ready.ok ? 200 : 400, ready.ok ? 500 : 900);

  const currentUrl = await getUrl({ cdpClient, targetId, urlPrefix });

  return {
    ok: true,
    url: currentUrl,
    skipped: false,
    readyOk: ready.ok,
    readyWaitedMs: ready.waitedMs
  };
}

function isSameNavigationUrl(currentUrl, targetUrl) {
  try {
    const current = new URL(currentUrl);
    const target = new URL(targetUrl);

    if (current.origin !== target.origin || current.pathname !== target.pathname) {
      return false;
    }

    const targetJobId = target.searchParams.get('jobid');
    if (targetJobId) {
      return current.searchParams.get('jobid') === targetJobId;
    }

    return true;
  } catch (_) {
    return currentUrl === targetUrl;
  }
}

function deriveBossReferer(currentUrl) {
  if (!currentUrl) return 'https://www.zhipin.com/';
  try {
    const u = new URL(currentUrl);
    if (u.hostname.endsWith('zhipin.com')) {
      return currentUrl;
    }
  } catch (_) {
    // about:blank / chrome:// 之类 new URL 会丢
  }
  return 'https://www.zhipin.com/';
}











async function inspectRecommendList({
  cdpClient,
  targetId,
  urlPrefix,
  limit = 10
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildInspectRecommendListExpression({ limit })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recommend_list_unavailable');
  }

  return result;
}

async function loadMoreRecommendCandidates({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildLoadMoreRecommendCandidatesExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recommend_load_more_failed');
  }

  return result;
}

function buildLoadMoreRecommendCandidatesExpression() {
  return `(async () => {
    try {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const randomInt = (min, max) => {
        const lo = Math.ceil(min);
        const hi = Math.floor(max);
        return lo + Math.floor(Math.max(0, Math.min(0.999999, Math.random())) * (hi - lo + 1));
      };
      const dispatchWheel = (deltaY) => {
        const wheel = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
        recDoc.dispatchEvent(wheel);
        recWin?.dispatchEvent?.(wheel);
      };
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      const recWin = recFrame?.contentWindow;
      if (!recFrame || !recDoc) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
      }

      const getCards = () => {
        let wraps = Array.from(recDoc.querySelectorAll('.candidate-card-wrap'));
        if (!wraps.length) {
          const inners = recDoc.querySelectorAll('.card-inner[data-geekid], .card-inner[data-geek]');
          if (inners.length) {
            const seen = new Set();
            wraps = Array.from(inners)
              .map((inner) => inner.closest('.candidate-card-wrap, .geek-card-small, .geek-card') || inner.parentElement || inner)
              .filter((node) => {
                if (!node || seen.has(node)) return false;
                seen.add(node);
                return true;
              });
          }
        }
        return wraps.filter((wrap) => wrap.querySelector('.card-inner[data-geekid], .card-inner[data-geek]'));
      };

      const scroller = recDoc.scrollingElement || recDoc.documentElement || recDoc.body;
      const beforeCards = getCards();
      const beforeTotal = beforeCards.length;
      const beforeScrollTop = scroller?.scrollTop || 0;
      const beforeScrollHeight = scroller?.scrollHeight || 0;
      const beforeLastGeekId = beforeCards[beforeCards.length - 1]
        ?.querySelector('.card-inner[data-geekid], .card-inner[data-geek]')
        ?.getAttribute('data-geekid')
        || beforeCards[beforeCards.length - 1]
          ?.querySelector('.card-inner[data-geekid], .card-inner[data-geek]')
          ?.getAttribute('data-geek')
        || '';

      const last = beforeCards[beforeCards.length - 1];
      if (last && typeof last.scrollIntoView === 'function') {
        last.scrollIntoView({ block: 'end', behavior: 'auto' });
      }
      const wheelSteps = Math.random() < 0.65 ? 1 : 2;
      for (let i = 0; i < wheelSteps; i += 1) {
        const deltaY = randomInt(900, 1700);
        if (scroller) {
          scroller.scrollTop = Math.min(
            scroller.scrollHeight,
            (scroller.scrollTop || 0) + Math.round(deltaY * (0.55 + Math.random() * 0.45))
          );
        }
        dispatchWheel(deltaY);
        if (i < wheelSteps - 1) {
          await sleep(randomInt(260, 680));
        }
      }

      let afterCards = beforeCards;
      let afterScrollHeight = beforeScrollHeight;
      for (let i = 0; i < 8; i += 1) {
        await sleep(randomInt(350, 750));
        afterCards = getCards();
        afterScrollHeight = scroller?.scrollHeight || 0;
        if (afterCards.length > beforeTotal) break;
      }

      const afterTotal = afterCards.length;
      const afterLastGeekId = afterCards[afterCards.length - 1]
        ?.querySelector('.card-inner[data-geekid], .card-inner[data-geek]')
        ?.getAttribute('data-geekid')
        || afterCards[afterCards.length - 1]
          ?.querySelector('.card-inner[data-geekid], .card-inner[data-geek]')
          ?.getAttribute('data-geek')
        || '';

      return JSON.stringify({
        ok: true,
        beforeTotal,
        afterTotal,
        beforeScrollTop,
        afterScrollTop: scroller?.scrollTop || 0,
        beforeScrollHeight,
        afterScrollHeight,
        beforeLastGeekId,
        afterLastGeekId,
        grew: afterTotal > beforeTotal || (!!afterLastGeekId && afterLastGeekId !== beforeLastGeekId)
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_load_more_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildInspectRecommendListExpression({ limit = 10 }) {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
      }

      // 主选择器走 .candidate-card-wrap；BOSS 偶发会切到 .geek-card/.geek-card-small
      // 等变体外层（与 buildClickFirstRecommendCardExpression 已使用的并集一致），
      // 此时回退到由 .card-inner[data-geekid] 反向找 wrap，避免明明有卡片却报 no_cards。
      let wraps = Array.from(recDoc.querySelectorAll('.candidate-card-wrap'));
      if (!wraps.length) {
        const inners = recDoc.querySelectorAll('.card-inner[data-geekid], .card-inner[data-geek]');
        if (inners.length) {
          const seen = new Set();
          wraps = Array.from(inners)
            .map((inner) => inner.closest('.candidate-card-wrap, .geek-card-small, .geek-card') || inner.parentElement || inner)
            .filter((node) => {
              if (!node || seen.has(node)) return false;
              seen.add(node);
              return true;
            });
        }
      }
      if (!wraps.length) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_no_cards' });
      }

      const frameRect = recFrame.getBoundingClientRect();
      const candidates = [];
      const maxItems = Math.min(wraps.length, ${Number(limit)});

      // 直接从 wrap 的结构化 DOM 拿字段：BOSS 推荐卡片把每个字段都放在独立 <span> 里
      // （.base-info 行 4 个 span 用 <i.join-shape.line> 分隔，期望行同理用 <i.join-shape.dot> 分隔），
      // 比起 innerText + 正则切割能稳定区分"年龄/经验/学历/在职状态"和"应届生 vs 26届"这种坑。
      const trim = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      const directSpans = (root) => root
        ? Array.from(root.children).filter((c) => c.tagName === 'SPAN').map((s) => trim(s.textContent))
        : [];
      const pickByPattern = (spans, regex) => spans.find((s) => regex.test(s)) || '';
      const DEGREE_RE = /^(博士|硕士|本科|大专|高中|中专|中技|初中)$/;

      for (let i = 0; i < maxItems; i++) {
        const wrap = wraps[i];
        const inner = wrap.querySelector('.card-inner[data-geekid], .card-inner[data-geek]');
        const geekId = inner?.getAttribute('data-geekid') || inner?.getAttribute('data-geek') || '';
        const text = trim(wrap.innerText || '');

        const name = trim(wrap.querySelector('.name-wrap .name')?.textContent);
        const onlineMarker = wrap.querySelector('.name-wrap .online-marker');
        const online = Boolean(onlineMarker);
        const activeText = online
          ? '在线'
          : trim(wrap.querySelector('.name-wrap .active-text')?.textContent);
        const salary = trim(wrap.querySelector('.salary-wrap span')?.textContent);

        // 性别走 svg use 的 xlink:href（icon-icon-man / icon-icon-women），无图标时留空。
        let gender = '';
        const genderUse = wrap.querySelector('.svg-icon.gender use, .avatar-wrap svg use');
        if (genderUse) {
          const href = genderUse.getAttribute('xlink:href') || genderUse.getAttribute('href') || '';
          if (/woman|women/i.test(href)) gender = '女';
          else if (/man/i.test(href)) gender = '男';
        }

        // 基础信息行：4 个 span 按 pattern 分类（避免依赖位置顺序）
        const baseSpans = directSpans(wrap.querySelector('.join-text-wrap.base-info'));
        // age 字符串："28岁" / "28-30岁";B 层 tag 筛选需要数字,见下方 ageNum
        const age = pickByPattern(baseSpans, /\\d+岁/);
        // ageNum:数字版年龄,B 层 tag 筛选用("ageBelow"/"ageAbove" 阈值)。
        // 区间形态("28-30岁")取下界,对 ">=" / "<" 阈值判定够用;无匹配则 null
        // 让 B 层 fail-open。
        const ageMatch = (age || '').match(/(\\d+)/);
        const ageNum = ageMatch ? Number(ageMatch[1]) : null;
        let experience = pickByPattern(baseSpans, /\\d+年(?:以上)?|应届|在校/);
        if (/应届|在校/.test(experience)) experience = '应届生';
        const education = pickByPattern(baseSpans, DEGREE_RE);
        const workStatus = baseSpans.find((s) => /在职|离职|失业|应届|随时到岗/.test(s) && !DEGREE_RE.test(s) && !/\\d+岁/.test(s) && !/\\d+年/.test(s)) || '';

        // 期望行：城市 · 期望职位
        const expectSpans = directSpans(wrap.querySelector('.expect-wrap .content .join-text-wrap'));
        const city = expectSpans[0] || '';
        const expectedPosition = expectSpans[1] || '';

        const advantages = trim(wrap.querySelector('.geek-desc .content')?.textContent);
        const tags = Array.from(wrap.querySelectorAll('.tags-wrap .tag-item'))
          .map((t) => trim(t.textContent))
          .filter(Boolean);
        // BOSS 的「同事沟通进度」不是普通 .tag-item，而是右侧操作区的
        // .tooltip-wrap.chat-history 图标，hover 后 tooltip 才显示文案。这里把
        // 图标存在性归一化成一个列表 tag，让后续详情页/LLM/Portal 都能追溯。
        const hasColleagueCommunicationProgress = Boolean(wrap.querySelector('.tooltip-wrap.chat-history, .chat-history'));
        if (hasColleagueCommunicationProgress && !tags.includes('同事沟通进度')) {
          tags.push('同事沟通进度');
        }

        // 工作 / 教育经历：每条 timeline-item 含 .time 与 .content
        const readTimeline = (selector) => Array.from(wrap.querySelectorAll(selector + ' .timeline-item'))
          .map((item) => ({
            time: trim(item.querySelector('.join-text-wrap.time')?.textContent),
            content: trim(item.querySelector('.join-text-wrap.content')?.textContent)
          }))
          .filter((row) => row.time || row.content);
        const workHistory = readTimeline('.timeline-wrap.work-exps');
        const eduHistory = readTimeline('.timeline-wrap.edu-exps');

        // 学校：取最近(=第一条)教育经历，"<学校> <专业> <学位>" 把末两段切掉就是学校。
        // 极端只有 1-2 段时退化：1 段直接当学校，2 段第一段当学校。
        let school = '';
        if (eduHistory.length > 0) {
          const parts = eduHistory[0].content.split(/\\s+/).filter(Boolean);
          if (parts.length >= 3) school = parts.slice(0, parts.length - 2).join(' ');
          else if (parts.length === 2) school = parts[0];
          else if (parts.length === 1) school = parts[0];
        }

        // Find greet button in the full wrap (not just card-inner)
        const greetBtn = wrap.querySelector('button.btn-greet, .btn-greet, .button-chat .btn-doc');
        const greetBtnText = trim(greetBtn?.textContent);
        const alreadyChatting = greetBtnText === '继续沟通';
        const hasGreetBtn = Boolean(greetBtn);

        // Compute greet button coordinates for real click
        let greetX = 0, greetY = 0;
        if (greetBtn) {
          const btnRect = greetBtn.getBoundingClientRect();
          greetX = Math.round(frameRect.left + btnRect.left + btnRect.width / 2);
          greetY = Math.round(frameRect.top + btnRect.top + btnRect.height / 2);
        }

        // Compute card center coordinates for clicking to open detail popup
        const wrapRect = wrap.getBoundingClientRect();
        const cardX = Math.round(frameRect.left + wrapRect.left + wrapRect.width / 3);
        const cardY = Math.round(frameRect.top + wrapRect.top + wrapRect.height / 2);

        candidates.push({
          index: i,
          geekId,
          name,
          salary,
          gender,
          activeText,
          online,
          age,        // 字符串形态："28岁" / "28-30岁" / ""
          ageNum,     // 数字形态:B 层 ageBelow/ageAbove 阈值用,无匹配 → null
          experience,
          education,
          workStatus,
          city,
          expectedPosition,
          // alias:历史 B 层 tag 筛选用 candidate.expectPosition,这里同时透出避免下游修改
          expectPosition: expectedPosition,
          school,
          advantages,
          tags,
          workHistory,
          eduHistory,
          text: text.slice(0, 1500),
          alreadyChatting,
          hasGreetBtn,
          greetBtnText,
          greetX,
          greetY,
          cardX,
          cardY
        });
      }

      return JSON.stringify({ ok: true, total: wraps.length, candidates });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_list_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function clickRecommendGreetByCoords({
  cdpClient,
  targetId,
  urlPrefix,
  x,
  y
} = {}) {
  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: x, toY: y });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x, y });
  await randomDelay(2_000, 3_000);

  // Check for confirmation dialog or result
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendGreetResultExpression()
  });

  return {
    ok: true,
    greeted: true,
    resultText: result?.resultText || '',
    alreadyChatting: result?.alreadyChatting || false
  };
}

async function scrollRecommendCardIntoView({
  cdpClient,
  targetId,
  urlPrefix,
  cardIndex
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        const recDoc = recFrame?.contentDocument;
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
        const wraps = recDoc.querySelectorAll('.candidate-card-wrap');
        const wrap = wraps[${Number(cardIndex)}];
        if (!wrap) return JSON.stringify({ ok: false, reason: 'boss_recommend_card_not_found' });
        wrap.scrollIntoView({ block: 'center', behavior: 'auto' });
        const frameRect = recFrame.getBoundingClientRect();
        const rect = wrap.getBoundingClientRect();
        return JSON.stringify({
          ok: true,
          cardX: Math.round(frameRect.left + rect.left + rect.width / 3),
          cardY: Math.round(frameRect.top + rect.top + rect.height / 2)
        });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_scroll_error:' + (err && err.message || String(err)) });
      }
    })()`
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recommend_scroll_failed');
  }

  await randomDelay(500, 1000);
  return result;
}

async function clickRecommendCard({
  cdpClient,
  targetId,
  urlPrefix,
  cardIndex,
  yOffset = -40
} = {}) {
  const safeCardIndex = Number(cardIndex);
  if (!Number.isFinite(safeCardIndex)) {
    throw new Error('boss_recommend_card_index_required');
  }

  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(async () => {
      try {
        const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        const recDoc = recFrame?.contentDocument;
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });

        const settleAfterScroll = () => new Promise(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
        });
        const findCard = () => Array.from(recDoc.querySelectorAll('.candidate-card-wrap'))[${safeCardIndex}];

        let wrap = findCard();
        if (!wrap) return JSON.stringify({ ok: false, reason: 'boss_recommend_card_not_found' });
        wrap.scrollIntoView({ block: 'center', behavior: 'auto' });
        await settleAfterScroll();

        // Some Chromium/Linux/Xvfb combinations and slower BOSS virtual-list hydration
        // can shift the rendered card shortly after scrollIntoView. Re-acquire the
        // card and recompute the click point immediately before dispatching the CDP
        // mouse event instead of returning stale pre-settle coordinates to the caller.
        wrap = findCard() || wrap;
        const frameRect = recFrame.getBoundingClientRect();
        const rect = wrap.getBoundingClientRect();
        if (!rect.width || !rect.height) return JSON.stringify({ ok: false, reason: 'boss_recommend_card_not_visible' });

        const rawY = rect.top + rect.height / 2 + ${Number(yOffset) || 0};
        const minY = rect.top + Math.min(32, Math.max(8, rect.height / 5));
        const maxY = rect.bottom - Math.min(16, Math.max(6, rect.height / 8));
        const y = Math.round(frameRect.top + Math.max(minY, Math.min(maxY, rawY)));
        const x = Math.round(frameRect.left + rect.left + rect.width / 3);

        return JSON.stringify({
          ok: true,
          cardIndex: ${safeCardIndex},
          x,
          y,
          cardTop: Math.round(frameRect.top + rect.top),
          cardHeight: Math.round(rect.height),
          method: 'recomputed_after_scroll'
        });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_card_click_probe_error:' + (err && err.message || String(err)) });
      }
    })()`
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recommend_card_click_probe_failed');
  }

  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: result.x, toY: result.y });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: result.x, y: result.y });
  await randomDelay(300, 800);
  return result;
}

async function switchRecommendToLatest({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        const recDoc = recFrame?.contentDocument;
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
        const tabs = Array.from(recDoc.querySelectorAll('.tab-item'));
        const latestTab = tabs.find(t => (t.textContent || '').trim() === '最新');
        if (!latestTab) return JSON.stringify({ ok: false, reason: 'boss_recommend_latest_tab_not_found' });
        if (latestTab.classList.contains('curr')) return JSON.stringify({ ok: true, alreadyActive: true });
        const frameRect = recFrame.getBoundingClientRect();
        const rect = latestTab.getBoundingClientRect();
        return JSON.stringify({
          ok: true,
          alreadyActive: false,
          x: frameRect.left + rect.left + rect.width / 2,
          y: frameRect.top + rect.top + rect.height / 2
        });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_latest_tab_error:' + (err && err.message || String(err)) });
      }
    })()`
  });

  if (!target?.ok) {
    throw new Error(target?.reason || 'boss_recommend_latest_tab_failed');
  }

  if (target.alreadyActive) {
    return { ok: true, alreadyActive: true };
  }

  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: target.x, y: target.y });
  await randomDelay(500, 1_200);
  return { ok: true, alreadyActive: false };
}

async function clickAtCoords({
  cdpClient,
  targetId,
  urlPrefix,
  x,
  y
} = {}) {
  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: x, toY: y });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x, y });
  await randomDelay(300, 800);
  return { ok: true, x, y };
}

// 关闭简历详情 popup，并校验关闭结果。Linux/Xvfb 下 click 偶发打不到，
// 返回 { closed: false } 时上层应当截图 + 跳过本轮，否则会出现"幽灵 popup"
// 把同一份简历反复读给后续候选人。
async function closeRecommendPopup({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const initiallyOpen = await checkResumeDetailOpen({ cdpClient, targetId, urlPrefix });
  if (!initiallyOpen) {
    return { ok: true, closed: true, alreadyClosed: true };
  }

  // 第 1 招：点 .boss-popup__close。每轮重算坐标，避免 humanMouseMove 期间 reflow 导致落点偏。
  const click1 = await tryClickPopupClose({ cdpClient, targetId, urlPrefix });
  if (click1.clicked && await waitResumeDetailClosed({ cdpClient, targetId, urlPrefix, timeoutMs: 1000 })) {
    return { ok: true, closed: true, attempts: 1, method: 'close-button' };
  }

  // 第 2 招：ESC 键。键盘事件路径不依赖 hit-test 坐标，对前一次坐标失效更稳。
  try {
    await cdpClient.dispatchKeyDown({
      targetId, urlPrefix, type: 'rawKeyDown', key: 'Escape', code: 'Escape', keyCode: 27
    });
    await cdpClient.dispatchKeyDown({
      targetId, urlPrefix, type: 'keyUp', key: 'Escape', code: 'Escape', keyCode: 27
    });
  } catch (_) {}
  if (await waitResumeDetailClosed({ cdpClient, targetId, urlPrefix, timeoutMs: 800 })) {
    return { ok: true, closed: true, attempts: 2, method: 'esc' };
  }

  // 第 3 招：再点一次 close 按钮（重新探测坐标）。BOSS 的 popup 容器有时被 mask 遮挡 100-300ms，
  // 第一次 click 被 mask 吃掉后，第二次往往能命中。
  const click2 = await tryClickPopupClose({ cdpClient, targetId, urlPrefix });
  if (click2.clicked && await waitResumeDetailClosed({ cdpClient, targetId, urlPrefix, timeoutMs: 800 })) {
    return { ok: true, closed: true, attempts: 3, method: 'close-button-retry' };
  }

  // 三招都失败：上层 ensurePopupClosed 会接住，记录截图诊断 + 跳过本轮候选人。
  // ok=false 让 try/catch 形式的旧调用点不受影响（不抛错），但 closed 字段供精确判断。
  return {
    ok: false,
    closed: false,
    attempts: 3,
    reason: click1?.reason || 'boss_recommend_popup_close_unverified'
  };
}



async function tryClickPopupClose({ cdpClient, targetId, urlPrefix }) {
  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        const recDoc = recFrame?.contentDocument;
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
        const closeBtn = recDoc.querySelector('.boss-popup__close');
        if (!closeBtn) return JSON.stringify({ ok: false, reason: 'boss_recommend_popup_close_not_found' });
        const frameRect = recFrame.getBoundingClientRect();
        const rect = closeBtn.getBoundingClientRect();
        return JSON.stringify({
          ok: true,
          x: frameRect.left + rect.left + rect.width / 2,
          y: frameRect.top + rect.top + rect.height / 2
        });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_popup_close_error:' + (err && err.message || String(err)) });
      }
    })()`
  });

  if (!target?.ok) return { clicked: false, reason: target?.reason || 'close_btn_not_found' };

  try {
    await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: target.x, y: target.y });
  } catch (err) {
    return { clicked: false, reason: 'click_dispatch_failed:' + (err?.message || String(err)) };
  }
  return { clicked: true };
}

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
      await cdpClient.sendCommand({
        targetId,
        urlPrefix,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: target.x, y: target.y, button: 'none' }
      });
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

function buildRecommendDetailUnfitButtonExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'recommend_frame_unavailable' });
      const btn = recDoc.querySelector('.dialog-footer .btn-quxiao, .btn-quxiao');
      if (!btn || btn.offsetWidth === 0 || btn.offsetHeight === 0) {
        return JSON.stringify({ ok: false, reason: 'no_unfit_button_found' });
      }
      const frameRect = recFrame.getBoundingClientRect();
      const rect = btn.getBoundingClientRect();
      return JSON.stringify({
        ok: true,
        matchedSelector: '.btn-quxiao',
        x: frameRect.left + rect.left + rect.width / 2,
        y: frameRect.top + rect.top + rect.height / 2
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'recommend_unfit_locate_error:' + (err && err.message || String(err)) });
    }
  })()`;
}


async function switchRecommendToGridView({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildSwitchRecommendViewExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recommend_view_switch_failed');
  }

  if (!result.alreadyGrid) {
    await randomDelay(500, 1_200);
  }

  return result;
}

function buildSwitchRecommendViewExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
      }

      // Already in grid/card mode if detail-wrap exists
      const detailWrap = recDoc.querySelector('.resume-detail-wrap');
      if (detailWrap) {
        return JSON.stringify({ ok: true, alreadyGrid: true });
      }

      // .mode-switcher-wrap has two .mode-item spans: first is card/grid, second (curr) is list
      const modeItems = recDoc.querySelectorAll('.mode-switcher-wrap .mode-item');
      if (modeItems.length >= 2) {
        const gridBtn = modeItems[0];
        if (!gridBtn.classList.contains('curr')) {
          gridBtn.click();
          return JSON.stringify({ ok: true, alreadyGrid: false, method: 'mode-switcher' });
        }
        return JSON.stringify({ ok: true, alreadyGrid: true });
      }

      return JSON.stringify({ ok: false, reason: 'boss_recommend_grid_toggle_not_found' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_view_switch_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function selectRecommendJob({
  cdpClient,
  targetId,
  urlPrefix,
  jobName,
  jobId = null
} = {}) {
  if (!jobName && !jobId) {
    throw new Error('boss_recommend_job_identifier_required');
  }

  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildSelectRecommendJobExpression({ jobName, jobId })
  });

  if (!result?.ok) {
    const reason = result?.reason || 'boss_recommend_job_select_failed';
    const details = result?.diagnostic || null;
    const message = details ? `${reason}|details=${JSON.stringify(details)}` : reason;
    const err = new Error(message);
    if (details) err.details = details;
    throw err;
  }

  await randomDelay(500, 1_200);

  return result;
}

function buildSelectRecommendJobExpression({ jobName, jobId = null }) {
  return `(async () => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) {
        return JSON.stringify({
          ok: false,
          reason: 'boss_recommend_frame_unavailable',
          diagnostic: ${TOP_PAGE_AUTH_PROBE_SNIPPET}
        });
      }

      const items = recDoc.querySelectorAll('.job-list .job-item');
      if (!items.length) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_no_job_items' });
      }

      const targetName = ${JSON.stringify(jobName || '')};
      const targetJobId = ${JSON.stringify(jobId || '')};

      // 在 .job-item 上抠稳定 ID。实测 BOSS 当前版本用的是 **value** 属性（如
      // value="731184f0097284910nV83Ni9FVFU"），而不是任何 data-*。idAttrs 把 value
      // 放第一位；后面那串 data-* 候选保留是因为 BOSS 不同租户/AB 实验下 DOM 结构
      // 历史上变过，作为防御性兜底。a[href*="jobid="] 与 __vue__ 实例数据是更老的
      // 兜底路径。
      const idAttrs = ['value', 'data-jobid', 'data-job-id', 'data-encjobid', 'data-enc-job-id', 'data-encryptjobid', 'data-encrypt-job-id', 'data-encryptid', 'data-encrypt-id'];
      function extractItemId(item) {
        for (const a of idAttrs) {
          const v = item.getAttribute(a);
          if (v) return v;
        }
        const link = item.querySelector('a[href*="jobid="], a[href*="encryptId="], a[href*="encryptJobId="]');
        if (link) {
          const href = link.getAttribute('href') || '';
          const m = href.match(/[?&](?:jobid|encryptId|encryptJobId)=([^&#]+)/i);
          if (m) {
            try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
          }
        }
        try {
          const v = item.__vue__;
          if (v) {
            const job = v.$props?.job || v.$data?.job || v.$props?.item || v.$data?.item || null;
            if (job) {
              const id = job.encryptId || job.encryptJobId || job.jobId || job.encJobId || '';
              if (id) return String(id);
            }
          }
        } catch (e) {}
        return '';
      }

      const inventory = [];
      for (const item of items) {
        const text = (item.textContent || '').replace(/\\s+/g, ' ').trim();
        inventory.push({ item, text, id: extractItemId(item) });
      }
      const available = inventory.map((row) => ({ text: row.text.slice(0, 80), id: row.id || null }));

      let target = null;
      let matchedBy = '';

      // 1) 优先 jobId 精确匹配（强一致；DOM 顺序无关）
      if (targetJobId) {
        const idHit = inventory.find((row) => row.id && row.id === targetJobId);
        if (idHit) {
          target = idHit.item;
          matchedBy = 'jobId';
        }
      }

      // 2) 没拿到 ID 命中 → fallback 到 jobName 精确等值（不是 includes）；多于一个直接报 ambiguous，
      //    防止"AI全栈工程师 / 高级AI全栈工程师"这类前后缀重叠误选。
      if (!target && targetName) {
        const exact = inventory.filter((row) => row.text === targetName);
        if (exact.length === 1) {
          target = exact[0].item;
          matchedBy = 'exactText';
        } else if (exact.length > 1) {
          return JSON.stringify({
            ok: false,
            reason: 'boss_recommend_job_ambiguous_name',
            jobName: targetName,
            jobId: targetJobId || null,
            count: exact.length,
            available
          });
        }
      }

      // 3) 仍没命中 → 包含匹配，但要求**全局唯一**；多于一个仍按 ambiguous 报失败而不是覆盖式赋值。
      //    旧实现就是栽在这里：includes + 循环覆盖，"全栈工程师" 关键词命中 4 个就把最后一个当目标。
      if (!target && targetName) {
        const sub = inventory.filter((row) => row.text.includes(targetName));
        if (sub.length === 1) {
          target = sub[0].item;
          matchedBy = 'subText';
        } else if (sub.length > 1) {
          return JSON.stringify({
            ok: false,
            reason: 'boss_recommend_job_ambiguous_substring',
            jobName: targetName,
            jobId: targetJobId || null,
            count: sub.length,
            available
          });
        }
      }

      if (!target) {
        return JSON.stringify({
          ok: false,
          reason: 'boss_recommend_job_not_found',
          jobName: targetName || null,
          jobId: targetJobId || null,
          available
        });
      }

      const selectedText = (target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const selectedId = extractItemId(target) || null;

      if (target.classList.contains('curr')) {
        return JSON.stringify({ ok: true, alreadySelected: true, selected: selectedText, selectedId, matchedBy });
      }

      target.click();
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (target.classList.contains('curr')) {
          return JSON.stringify({ ok: true, alreadySelected: false, selected: selectedText, selectedId, matchedBy, verified: true });
        }
      }

      return JSON.stringify({
        ok: false,
        reason: 'boss_recommend_job_select_unverified',
        selected: selectedText,
        selectedId,
        matchedBy
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_job_select_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function clickFirstRecommendCard({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildClickFirstRecommendCardExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recommend_first_card_click_failed');
  }

  // Use real mouse click at the computed absolute coordinates
  if (result.x && result.y) {
    await cdpClient.dispatchMouseClick({
      targetId,
      urlPrefix,
      x: result.x,
      y: result.y
    });
  }

  await randomDelay(400, 1_000);

  return result;
}

function buildClickFirstRecommendCardExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
      }

      const cards = recDoc.querySelectorAll('.card-inner, .geek-card, .candidate-card-wrap, [class*="geek-card"]');
      if (!cards.length) {
        return JSON.stringify({ ok: false, reason: 'boss_recommend_no_cards' });
      }

      const frameRect = recFrame.getBoundingClientRect();

      // Find first card that is visible within the iframe viewport
      let targetCard = null;
      for (const card of cards) {
        const cr = card.getBoundingClientRect();
        if (cr.top >= 0 && cr.bottom <= frameRect.height && cr.height > 0) {
          targetCard = card;
          break;
        }
      }
      if (!targetCard) {
        targetCard = cards[0];
      }

      const cardRect = targetCard.getBoundingClientRect();
      const absX = Math.round(frameRect.left + cardRect.left + cardRect.width / 2);
      const absY = Math.round(frameRect.top + cardRect.top + cardRect.height / 2);

      return JSON.stringify({
        ok: true,
        x: absX,
        y: absY,
        cardText: (targetCard.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 100)
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_first_card_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function scrapeRecruitData({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const currentUrl = await getUrl({ cdpClient, targetId, urlPrefix });
  const isRecruitPage = currentUrl.includes('/web/chat/data-recruit');

  if (!isRecruitPage) {
    await navigateTo({ cdpClient, targetId, urlPrefix, url: 'https://www.zhipin.com/web/chat/data-recruit' });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }

  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildScrapeRecruitDataExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_recruit_data_scrape_failed');
  }

  if (!isRecruitPage) {
    await navigateTo({ cdpClient, targetId, urlPrefix, url: currentUrl });
  }

  return result;
}

function buildScrapeRecruitDataExpression() {
  return `(() => {
    try {
      const iframe = document.querySelector('iframe[src*="data-center"], iframe[src*="report"]');
      const doc = iframe?.contentDocument;
      if (!iframe || !doc) {
        return JSON.stringify({ ok: false, reason: 'boss_recruit_iframe_not_found' });
      }

      const cards = doc.querySelectorAll('.today-num');
      if (!cards.length) {
        return JSON.stringify({ ok: false, reason: 'boss_recruit_data_cards_not_found' });
      }

      const metrics = {};
      const metricKeyMap = {
        '我看过': 'viewed',
        '看过我': 'viewedMe',
        '我打招呼': 'greeted',
        '牛人新招呼': 'newGreetings',
        '我沟通': 'chatted',
        '收获简历': 'resumesReceived',
        '交换电话微信': 'contactExchanged',
        '接受面试': 'interviewAccepted'
      };

      cards.forEach(el => {
        const card = el.closest('[class*="data-card"]') || el.closest('[class*="card-item"]') || el.parentElement?.parentElement;
        const h4 = card ? card.querySelector('h4.name') : null;
        const title = h4 ? (h4.childNodes[0]?.textContent || '').trim() : '';
        const value = parseInt(el.textContent.trim(), 10) || 0;

        const trendEl = card ? card.querySelector('.trend-data') : null;
        const trendText = trendEl ? trendEl.textContent.replace(/\\s+/g, ' ').trim() : '';
        const trendMatch = trendText.match(/([+-])\\s*(\\d+)/);
        const delta = trendMatch ? parseInt(trendMatch[1] + trendMatch[2], 10) : 0;

        const key = metricKeyMap[title];
        if (key) {
          metrics[key] = { value, delta };
        }
      });

      const quotaPatterns = (doc.body?.innerText || '').match(/(\\d+)\\s*\\/\\s*(\\d+)/g) || [];
      const quotas = quotaPatterns.map(p => {
        const m = p.match(/(\\d+)\\s*\\/\\s*(\\d+)/);
        return m ? { used: parseInt(m[1], 10), total: parseInt(m[2], 10) } : null;
      }).filter(Boolean);

      return JSON.stringify({
        ok: true,
        metrics,
        quotas: {
          view: quotas[0] || null,
          chat: quotas[1] || null
        },
        scrapedAt: new Date().toISOString()
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recruit_data_scrape_error:' + (err && err.message || String(err)) });
    }
  })()`;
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


async function applyRecommendFilters({
  cdpClient,
  targetId,
  urlPrefix,
  filters = {}
} = {}) {
  const hasNonDefaultFilter = Object.entries(filters).some(([key, val]) => {
    if (key === 'ageMin') return val && Number(val) > 16;
    if (key === 'ageMax') return val && Number(val) < 99;
    if (Array.isArray(val)) return val.length > 0;
    return val && val !== '';
  });

  if (!hasNonDefaultFilter) {
    return { ok: true, applied: false, reason: 'all_defaults' };
  }

  // Step 1: Open the filter panel by clicking .filter-label
  const openResult = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        const recDoc = recFrame?.contentDocument;
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });
        const label = recDoc.querySelector('.filter-label');
        if (!label || label.offsetWidth === 0) return JSON.stringify({ ok: false, reason: 'filter_label_not_found' });
        const frameRect = recFrame.getBoundingClientRect();
        const lblRect = label.getBoundingClientRect();
        return JSON.stringify({ ok: true, x: frameRect.left + lblRect.left + lblRect.width / 2, y: frameRect.top + lblRect.top + lblRect.height / 2 });
      } catch (err) { return JSON.stringify({ ok: false, reason: err.message }); }
    })()`
  });

  if (!openResult?.ok) {
    throw new Error(openResult?.reason || 'recommend_filter_panel_open_failed');
  }

  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: openResult.x, y: openResult.y });
  await randomDelay(800, 1200);

  // Verify filter panel is now expanded (has .filter-item rows)
  const panelCheck = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      const items = recDoc?.querySelectorAll('.filter-item');
      return JSON.stringify({ ok: true, itemCount: items ? items.length : 0 });
    })()`
  });

  if (!panelCheck?.itemCount) {
    throw new Error('recommend_filter_panel_not_expanded');
  }

  // Step 2a: Apply age filter via slider if configured
  const applied = [];
  const ageMin = Number(filters.ageMin);
  const ageMax = Number(filters.ageMax);
  const hasAgeFilter = (Number.isFinite(ageMin) && ageMin > 16) || (Number.isFinite(ageMax) && ageMax < 99);

  if (hasAgeFilter) {
    const ageResult = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildApplyAgeFilterExpr(ageMin || 16, ageMax || 99)
    });
    await randomDelay(300, 500);

    if (ageResult?.ok && ageResult?.applied) {
      applied.push({ key: 'age', label: '年龄', value: `${ageResult.appliedMin}-${ageResult.appliedMax}` });
      await randomDelay(500, 800);
    }
  }

  // Step 2b: Click each configured filter option via .filter-item .option matching
  const filterMap = {
    school: '院校',
    activity: '活跃度',
    notViewed: '近期没有看过',
    notExchanged: '是否与同事交换简历',
    gender: '性别',
    jobHopFrequency: '跳槽频率',
    degree: '学历要求',
    experience: '经验要求',
    jobIntent: '求职意向',
    salary: '薪资待遇'
  };

  for (const [filterKey, filterLabel] of Object.entries(filterMap)) {
    const filterValue = filters[filterKey];
    const values = Array.isArray(filterValue)
      ? filterValue.filter((v) => v && v !== '' && v !== '不限')
      : (filterValue && filterValue !== '' && filterValue !== '不限') ? [filterValue] : [];
    if (values.length === 0) continue;

    for (const singleValue of values) {
      // scrollIntoView is called inside the expression; wait for scroll to settle
      const clickResult = await evaluateJson({
        cdpClient,
        targetId,
        urlPrefix,
        expression: buildClickFilterItemOptionExpr(filterLabel, singleValue)
      });
      await randomDelay(300, 500);

      if (clickResult?.ok && clickResult?.found) {
        await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: clickResult.x, y: clickResult.y });
        applied.push({ key: filterKey, label: filterLabel, value: singleValue });
        await randomDelay(1200, 2500);
      }
    }
  }

  // Step 2c: Toggle "只看第一学历" inside the 院校 row when requested
  const schoolValues = Array.isArray(filters.school)
    ? filters.school.filter((v) => v && v !== '' && v !== '不限')
    : (filters.school && filters.school !== '' && filters.school !== '不限') ? [filters.school] : [];
  if (filters.firstDegreeOnly === true && schoolValues.length > 0) {
    const fdResult = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildClickFirstDegreeCheckboxExpr()
    });
    await randomDelay(300, 500);
    if (fdResult?.ok && fdResult?.found && !fdResult?.alreadyChecked) {
      await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: fdResult.x, y: fdResult.y });
      applied.push({ key: 'firstDegreeOnly', label: '只看第一学历', value: 'on' });
      await randomDelay(800, 1500);
    }
  }

  // Step 3: Click "确定" button and verify the filter panel actually collapsed.
  // Production failure mode (Linux/Xvfb): the coordinate click can miss while
  // applyRecommendFilters still returned success, leaving .filter-panel over the
  // candidate list; the next candidate click then reports "popup not opened".
  const confirmResult = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildFindRecommendFilterConfirmExpr()
  });

  if (!confirmResult?.ok || !confirmResult?.found) {
    await closeRecommendFilterPanelBestEffort({ cdpClient, targetId, urlPrefix });
    throw new Error(confirmResult?.reason || 'recommend_filter_confirm_not_found');
  }

  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: confirmResult.x, y: confirmResult.y });
  await randomDelay(800, 1200);

  let panelState = await inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix });
  let confirmFallbackUsed = false;
  if (panelState?.expanded) {
    const fallbackResult = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildDomClickRecommendFilterConfirmExpr()
    });
    confirmFallbackUsed = true;
    if (fallbackResult?.ok && fallbackResult?.clicked) {
      await randomDelay(800, 1200);
      panelState = await inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix });
    }
  }

  if (panelState?.expanded) {
    await closeRecommendFilterPanelBestEffort({ cdpClient, targetId, urlPrefix });
    throw new Error('recommend_filter_confirm_unverified');
  }

  // Wait for candidate list to refresh after filter apply.
  await randomDelay(1700, 2800);

  return {
    ok: true,
    applied: true,
    filters: applied,
    confirm: {
      verifiedClosed: true,
      fallbackUsed: confirmFallbackUsed
    }
  };
}

function buildFindRecommendFilterConfirmExpr() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });
      const panel = recDoc.querySelector('.filter-panel')
        || recDoc.querySelector('.fl.recommend-filter.op-filter')
        || recDoc.querySelector('.recommend-filter');
      if (!panel) return JSON.stringify({ ok: false, found: false, reason: 'recommend_filter_confirm_panel_gone' });
      const btns = Array.from(panel.querySelectorAll('.btn'));
      const confirm = btns.find((b) => {
        const text = (b.textContent || '').replace(/\\s+/g, '').trim();
        return (text === '确定' || text === '确认') && b.offsetWidth > 0 && b.offsetHeight > 0;
      });
      if (!confirm) {
        return JSON.stringify({
          ok: false,
          found: false,
          reason: 'recommend_filter_confirm_btn_not_found',
          buttons: btns.map((b) => ({
            text: (b.textContent || '').replace(/\\s+/g, '').trim(),
            width: b.offsetWidth,
            height: b.offsetHeight,
            className: b.className || ''
          })).slice(0, 8)
        });
      }
      confirm.scrollIntoView({ behavior: 'auto', block: 'center' });
      const frameRect = recFrame.getBoundingClientRect();
      const btnRect = confirm.getBoundingClientRect();
      const x = btnRect.left + btnRect.width / 2;
      const y = btnRect.top + btnRect.height / 2;
      const hit = recDoc.elementFromPoint(x, y);
      if (hit && hit !== confirm && !confirm.contains(hit) && !hit.contains(confirm)) {
        return JSON.stringify({
          ok: false,
          found: true,
          reason: 'recommend_filter_confirm_obscured',
          hitText: (hit.textContent || '').replace(/\\s+/g, '').trim().slice(0, 80),
          hitClass: hit.className || ''
        });
      }
      return JSON.stringify({
        ok: true,
        found: true,
        x: frameRect.left + x,
        y: frameRect.top + y
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'recommend_filter_confirm_find_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildDomClickRecommendFilterConfirmExpr() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });
      const panel = recDoc.querySelector('.filter-panel')
        || recDoc.querySelector('.fl.recommend-filter.op-filter')
        || recDoc.querySelector('.recommend-filter');
      if (!panel) return JSON.stringify({ ok: false, reason: 'recommend_filter_confirm_panel_gone' });
      const confirm = Array.from(panel.querySelectorAll('.btn')).find((b) => {
        const text = (b.textContent || '').replace(/\\s+/g, '').trim();
        return (text === '确定' || text === '确认') && b.offsetWidth > 0 && b.offsetHeight > 0;
      });
      if (!confirm) return JSON.stringify({ ok: false, reason: 'recommend_filter_confirm_btn_not_found' });
      confirm.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: recDoc.defaultView }));
      confirm.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: recDoc.defaultView }));
      confirm.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: recDoc.defaultView, button: 0 }));
      confirm.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: recDoc.defaultView, button: 0 }));
      confirm.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: recDoc.defaultView, button: 0 }));
      confirm.click();
      return JSON.stringify({ ok: true, clicked: true });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'recommend_filter_confirm_dom_click_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix } = {}) {
  return evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        const recDoc = recFrame?.contentDocument;
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable', expanded: false });
        const panel = recDoc.querySelector('.filter-panel');
        const expanded = !!(panel && panel.offsetWidth > 0 && panel.offsetHeight > 0 && recDoc.querySelectorAll('.filter-item').length > 0);
        return JSON.stringify({ ok: true, expanded });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'recommend_filter_panel_state_error:' + (err && err.message || String(err)), expanded: false });
      }
    })()`
  });
}

async function closeRecommendFilterPanelBestEffort({ cdpClient, targetId, urlPrefix } = {}) {
  let closePoint = null;
  try {
    closePoint = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: `(() => {
        try {
          const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
          const recDoc = recFrame?.contentDocument;
          if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });
          const panel = recDoc.querySelector('.filter-panel');
          if (!panel || panel.offsetWidth <= 0 || panel.offsetHeight <= 0) return JSON.stringify({ ok: true, alreadyClosed: true });
          const label = recDoc.querySelector('.filter-label');
          if (!label || label.offsetWidth <= 0 || label.offsetHeight <= 0) return JSON.stringify({ ok: false, reason: 'filter_label_not_found' });
          const frameRect = recFrame.getBoundingClientRect();
          const labelRect = label.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            alreadyClosed: false,
            x: frameRect.left + labelRect.left + labelRect.width / 2,
            y: frameRect.top + labelRect.top + labelRect.height / 2
          });
        } catch (err) {
          return JSON.stringify({ ok: false, reason: 'recommend_filter_panel_close_probe_error:' + (err && err.message || String(err)) });
        }
      })()`
    });
  } catch (_) {
    return { ok: false };
  }

  if (closePoint?.ok && !closePoint.alreadyClosed && Number.isFinite(closePoint.x) && Number.isFinite(closePoint.y)) {
    try {
      await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: closePoint.x, y: closePoint.y });
      await randomDelay(300, 500);
      return { ok: true, clicked: true };
    } catch (_) {
      return { ok: false };
    }
  }
  return { ok: !!closePoint?.ok, alreadyClosed: !!closePoint?.alreadyClosed };
}

function buildApplyAgeFilterExpr(ageMin, ageMax) {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });

      const items = recDoc.querySelectorAll('.filter-item');
      let ageItem = null;
      items.forEach(item => {
        const n = item.querySelector('.name');
        if (n && (n.textContent || '').trim().includes('年龄')) ageItem = item;
      });
      if (!ageItem) return JSON.stringify({ ok: false, reason: 'age_filter_not_found' });

      const slider = ageItem.querySelector('.vue-slider');
      if (!slider) return JSON.stringify({ ok: false, reason: 'slider_not_found' });

      const vue = slider.__vue__;
      if (!vue || typeof vue.setValue !== 'function') {
        return JSON.stringify({ ok: false, reason: 'vue_instance_unavailable' });
      }

      const sliderMin = vue.min ?? 16;
      const sliderMax = vue.max ?? 46;

      const clampedMin = Math.max(sliderMin, Math.min(${ageMin}, sliderMax - 1));
      const clampedMax = ${ageMax} >= sliderMax ? sliderMax : Math.max(clampedMin, Math.min(${ageMax}, sliderMax));

      vue.setValue([clampedMin, clampedMax]);

      return JSON.stringify({ ok: true, applied: true, appliedMin: clampedMin, appliedMax: clampedMax, sliderMin, sliderMax });
    } catch (err) { return JSON.stringify({ ok: false, reason: err.message }); }
  })()`;
}

function buildClickFilterItemOptionExpr(filterLabel, optionText) {
  const safeLabel = JSON.stringify(filterLabel);
  const safeOption = JSON.stringify(optionText.replace(/\s+/g, ''));
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });
      const rows = Array.from(recDoc.querySelectorAll('.filter-item'));
      const row = rows.find(r => {
        const nameEl = r.querySelector('.name');
        if (!nameEl) return false;
        return (nameEl.textContent || '').trim().includes(${safeLabel});
      });
      if (!row) return JSON.stringify({ ok: false, found: false, reason: 'row_not_found:' + ${safeLabel} });
      row.scrollIntoView({ behavior: 'auto', block: 'center' });
      const options = Array.from(row.querySelectorAll('.option'));
      const target = options.find(o => (o.textContent || '').replace(/\\s+/g, '').trim() === ${safeOption} && o.offsetWidth > 0);
      if (!target) return JSON.stringify({ ok: false, found: false, reason: 'option_not_found:' + ${safeOption} });
      const frameRect = recFrame.getBoundingClientRect();
      const optRect = target.getBoundingClientRect();
      return JSON.stringify({ ok: true, found: true, x: frameRect.left + optRect.left + optRect.width / 2, y: frameRect.top + optRect.top + optRect.height / 2 });
    } catch (err) { return JSON.stringify({ ok: false, reason: err.message }); }
  })()`;
}

function buildClickFirstDegreeCheckboxExpr() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable' });
      const rows = Array.from(recDoc.querySelectorAll('.filter-item'));
      const row = rows.find(r => {
        const nameEl = r.querySelector('.name');
        if (!nameEl) return false;
        return (nameEl.textContent || '').trim().includes('院校');
      });
      if (!row) return JSON.stringify({ ok: false, found: false, reason: 'school_row_not_found' });
      row.scrollIntoView({ behavior: 'auto', block: 'center' });
      const wrap = row.querySelector('.first-degree-wrap');
      if (!wrap || wrap.offsetWidth === 0) return JSON.stringify({ ok: false, found: false, reason: 'first_degree_wrap_not_found' });
      const cb = wrap.querySelector('.check-box');
      if (!cb) return JSON.stringify({ ok: false, found: false, reason: 'first_degree_check_box_not_found' });
      const alreadyChecked = cb.classList.contains('checked');
      const frameRect = recFrame.getBoundingClientRect();
      const cbRect = cb.getBoundingClientRect();
      return JSON.stringify({
        ok: true,
        found: true,
        alreadyChecked,
        x: frameRect.left + cbRect.left + cbRect.width / 2,
        y: frameRect.top + cbRect.top + cbRect.height / 2
      });
    } catch (err) { return JSON.stringify({ ok: false, reason: err.message }); }
  })()`;
}




module.exports = {
  getUrl,
  evaluateJson,
  bossFetch,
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
  buildRecommendQuotaStateExpression,
  buildResumeDetailScrollPlan,
  buildDismissBlockingOverlaysExpression,
};






