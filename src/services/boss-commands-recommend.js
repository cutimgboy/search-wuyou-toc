const {
  randomDelay,
  getUrl,
  evaluateJson
} = require('./boss-commands-core');

const {
  humanMouseMove,
  jitterPointInsideRect
} = require('./boss-commands-anti-detection');

const {
  navigateTo,
  tryClickPopupClose
} = require('./boss-commands-page');

const {
  checkResumeDetailOpen,
  waitResumeDetailClosed
} = require('./boss-commands-resume');

const {
  TOP_PAGE_AUTH_PROBE_SNIPPET,
  inspectTopPageAuthState
} = require('./boss-commands-auth-probe');
const { classifyBossQuotaSignal } = require('./boss-quota-signal-classifier');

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

function buildRecommendPagerTargetExpression({ direction }) {
  const selector = `.turn-btn.${direction}`;

  return `(() => {
    try {
    const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    const recDoc = recFrame?.contentDocument;
    if (!recFrame || !recDoc) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });
    }

    // A residual detail shell plus a page/similar-candidate pager is not an
    // actionable detail. Reuse the same strong detail predicate as state reads
    // before returning any click coordinates.
    const detailState = JSON.parse(${buildRecommendStateExpression()});
    if (!detailState?.ok) {
      return JSON.stringify({
        ok: false,
        reason: detailState?.reason || 'boss_recommend_state_unavailable'
      });
    }
    if (!detailState.detailOpen) {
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

    const detailWrap = Array.from(recDoc.querySelectorAll('.resume-detail-wrap')).find((node) => isVisible(recDoc, node))
      || recDoc.querySelector('.resume-detail-wrap');
    const nextPager = recDoc.querySelector('.turn-btn.next');
    const prevPager = recDoc.querySelector('.turn-btn.prev');
    const detailFrame = detailWrap?.querySelector('iframe[src*="/web/frame/c-resume/"]');
    const detailAction = findDetailActionText();
    // Page-level .turn-btn controls also appear in similar-candidate carousels that can
    // survive after the real detail closes. Only detail-owned content proves the
    // detail is still open; pagers remain diagnostic fields below.
    const detailOpen = Boolean(
      detailWrap
      && (
        isVisible(recDoc, detailFrame)
        || detailAction
      )
    );

    // BOSS 新版推荐页在关闭详情后可能留下「为你推荐/相似牛人」内嵌区域，且
    // 这块区域也可能复用 .resume-detail-wrap。similar 只能作为独立诊断信号，
    // 不能再反推 detailOpen，否则会把已关闭详情误判为还开着。
    let similarCandidatesVisible = false;
    const similarNode = Array.from(recDoc.querySelectorAll(
      '.similar-candidate, .similar-candidate-wrap, .similar-wrap, [class*="similar-candidate"], [class*="similar-wrap"], [class*="recommend-similar"]'
    )).find((node) => isVisible(recDoc, node));
    if (similarNode) {
      similarCandidatesVisible = true;
    } else {
      const scopes = [detailWrap?.parentElement, detailWrap, recDoc.body].filter(Boolean);
      similarCandidatesVisible = scopes.some((scope) => {
        const scopedText = ((scope.textContent || '').replace(/\\s+/g, ' ').trim()).slice(0, 4000);
        return scopedText.includes('为你推荐') && scopedText.includes('相似');
      });
    }

    return JSON.stringify({
      ok: true,
      detailOpen,
      nextVisible: isVisible(recDoc, nextPager),
      prevVisible: isVisible(recDoc, prevPager),
      similarCandidatesVisible,
      currentActionText: detailOpen ? detailAction : null
    });

    function findDetailActionText() {
      const buttons = [];
      if (detailWrap) buttons.push(...Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2')));
      buttons.push(...Array.from(recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2')));
      const hit = buttons.find((node) => {
        if (!isVisible(recDoc, node) || isRecommendCardNode(node)) return false;
        const text = (node.textContent || '').replace(/\\s+/g, '').trim();
        return /^(立即沟通|打招呼|继续沟通|已沟通|已打招呼)$/.test(text);
      });
      return hit ? (hit.textContent || '').trim() : null;
    }

    function isRecommendCardNode(node) {
      return Boolean(node?.closest?.('.candidate-card-wrap, .card-inner, .card-list-item, [class*="candidate-card"], [class*="recommend-card"], [class*="similar-candidate"]'));
    }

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
    // Look for greet/action button inside detailWrap first, then fallback to detail panel button.
    // Exclude list/similar-card buttons: after BOSS closes the real detail it may leave a
    // "为你推荐" block that still lives under .resume-detail-wrap and contains many 打招呼 buttons.
    let currentActionText = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'))
      .filter((node) => !isRecommendCardNode(node))
      .map((node) => (node.textContent || '').trim())
      .find((t) => t === '立即沟通' || t === '打招呼' || t === '继续沟通') || null;
    if (!currentActionText) {
      const panelBtn = Array.from(recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2'))
        .find((btn) => !isRecommendCardNode(btn));
      currentActionText = panelBtn ? (panelBtn.textContent || '').trim() : null;
    }

    function isRecommendCardNode(node) {
      return Boolean(node?.closest?.('.candidate-card-wrap, .card-inner, .card-list-item, [class*="candidate-card"], [class*="recommend-card"], [class*="similar-candidate"]'));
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

async function clickRecommendGreet({
  cdpClient,
  targetId,
  urlPrefix,
  random = Math.random,
  settleTimeoutMs = 10_000,
  pollDelay = randomDelay
} = {}) {
  // 先查登录/风控验证：顶层安全验证浮层一旦出现，继续找按钮 / 移动鼠标 / 点击
  // 都是在撞墙。命中即停手上抛，让外层暂停账号，而不是等 10s timeout 后才发现。
  const preTargetAuthState = await inspectTopPageAuthState({
    cdpClient,
    targetId,
    urlPrefix
  }).catch(() => null);
  if (preTargetAuthState?.blocked) {
    return {
      ok: false,
      greeted: false,
      resultText: '',
      alreadyChatting: false,
      quotaExhausted: false,
      riskBlocked: true,
      reason: preTargetAuthState.reason || 'boss_risk_verify_blocked',
      diagnostic: preTargetAuthState.diagnostic || null
    };
  }

  // 再查 quota：付费拦截弹框一旦出现，会让 iframe 里的详情按钮消失/不可见，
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
    // target 拿不到时优先补一次 auth 探测：安全验证浮层可能遮住按钮，但 iframe
    // 仍可访问；若不前置识别会被误报成按钮找不到并继续下一个候选人。
    const postTargetAuthState = await inspectTopPageAuthState({
      cdpClient,
      targetId,
      urlPrefix
    }).catch(() => null);
    if (postTargetAuthState?.blocked) {
      return {
        ok: false,
        greeted: false,
        resultText: '',
        alreadyChatting: false,
        quotaExhausted: false,
        riskBlocked: true,
        reason: postTargetAuthState.reason || 'boss_risk_verify_blocked',
        diagnostic: postTargetAuthState.diagnostic || null
      };
    }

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

  // 反水合竞态双读:详情按钮文本可能异步补水(先渲染「打招呼」,关系数据到位后才翻成
  // 「继续沟通」)。只读一次就点击的话,点后轮询会把这次补水翻转误判成"本次点击打成了
  // 招呼"——本地多记一笔,BOSS 却不扣沟通权益(老会话)。隔一小段抖动后重读:翻成
  // 「继续沟通」→ 按已沟通跳过;仍是可打招呼态 → 用新读的坐标点击(顺带防布局漂移)。
  let clickTarget = target;
  await pollDelay(220, 480);
  let rereadTarget = null;
  let rereadTransportFailed = false;
  try {
    rereadTarget = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildRecommendGreetTargetExpression()
    });
  } catch (_) {
    // 仅传输层异常(CDP 抖动)才回退首读结果继续:按钮大概率原地未动,误伤正常流程
    // 的代价高于少一层防护。语义失败(下方 else-if)则绝不回退。
    rereadTransportFailed = true;
  }
  if (rereadTarget?.ok) {
    if (rereadTarget.alreadyChatting) {
      return {
        ok: true,
        greeted: false,
        resultText: rereadTarget.buttonText || '继续沟通',
        alreadyChatting: true,
        preClickText: target.buttonText || ''
      };
    }
    if (Number.isFinite(Number(rereadTarget.x)) && Number.isFinite(Number(rereadTarget.y))) {
      clickTarget = rereadTarget;
    }
  } else if (!rereadTransportFailed) {
    // 双读语义失败:弹窗已关/按钮消失/被禁用——绝不能按首读旧坐标盲点。点空处后
    // 结果表达式会因 detailWrap 不存在返回 detail_closed,记出一笔根本没发出的低置信
    // 招呼(候选人 lifecycle 变 greeted、配额+1、防扰缓存命中)。与首读 !target.ok
    // 同一处理:先补探风控/权益(竞态下拦截层可能恰在此刻弹出),双双未命中才按
    // reason 失败上抛,让上层按 greet 失败跳过该候选人。
    const postRereadAuthState = await inspectTopPageAuthState({
      cdpClient,
      targetId,
      urlPrefix
    }).catch(() => null);
    if (postRereadAuthState?.blocked) {
      return {
        ok: false,
        greeted: false,
        resultText: '',
        alreadyChatting: false,
        quotaExhausted: false,
        riskBlocked: true,
        reason: postRereadAuthState.reason || 'boss_risk_verify_blocked',
        diagnostic: postRereadAuthState.diagnostic || null
      };
    }
    const postRereadQuotaState = await inspectRecommendQuotaState({
      cdpClient,
      targetId,
      urlPrefix
    });
    if (postRereadQuotaState?.blocked) {
      return {
        ok: false,
        greeted: false,
        resultText: postRereadQuotaState.dialogText || '',
        alreadyChatting: false,
        quotaExhausted: true,
        reason: postRereadQuotaState.reason || 'boss_chat_quota_exhausted'
      };
    }
    throw new Error(rereadTarget?.reason || 'boss_recommend_greet_reread_failed');
  }

  const clickPoint = jitterPointInsideRect({
    x: clickTarget.x,
    y: clickTarget.y,
    width: clickTarget.width,
    height: clickTarget.height,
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
  const timeoutMs = Number.isFinite(Number(settleTimeoutMs)) && Number(settleTimeoutMs) >= 0
    ? Number(settleTimeoutMs)
    : 10_000;
  let settled = false;
  let pendingReason = 'boss_recommend_greet_result_pending';
  while (!settled && Date.now() - clickedAt < timeoutMs) {
    // 轮询节拍抖动:固定 200ms 等间隔 evaluate 会在页面上留下可被频域识别的脚本探测
    // 节奏。围绕 200ms 抖动打散,既不显著拉长 10s 窗口内的探测密度,又消除规律节拍。
    await pollDelay(140, 320);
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
        // evidence 透传给上层做置信分级:button_flip/toast 是强证据;detail_closed
        // (弹窗消失)是弱证据——弹窗被误点关闭/页面导航也会出现同样现象。
        return {
          ok: true,
          greeted: true,
          resultText: state.resultText || '',
          alreadyChatting: false,
          evidence: state.evidence || 'button_flip',
          preClickText: clickTarget.buttonText || ''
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
    const riskState = await inspectTopPageAuthState({ cdpClient, targetId, urlPrefix });
    if (riskState?.blocked) {
      return {
        ok: false,
        greeted: false,
        resultText: '',
        alreadyChatting: false,
        quotaExhausted: false,
        riskBlocked: true,
        reason: riskState.reason || 'boss_risk_verify_blocked',
        diagnostic: riskState.diagnostic || null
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
    reason: pendingReason,
    // pending 超时后上层会走 state 二次确认兜底并记账;带上点击前按钮文本,
    // 让那类行的留证(preClickText)不缺失,方便事后与 BOSS 权益对账。
    preClickText: clickTarget.buttonText || ''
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
  // 防御红线(defense-in-depth):.business-block-wrap class 已判定 blocked 后,再用弹窗
  // 文案正则细分是沟通/查看/简历哪种配额墙。class 一旦改版,文案匹配仍能
  // 给出贴切的停排理由(否则回退到泛泛的 chat 口径)。signalClass 与 QUOTA_EXHAUSTED_REASONS
  // 对齐,下游 isQuotaExhaustedReason 认得。
  if (result.blocked && result.dialogText) {
    const quotaSignal = classifyBossQuotaSignal(result.dialogText);
    if (quotaSignal) {
      return {
        ...result,
        reason: quotaSignal.signalClass,
        quotaSignal: quotaSignal.evidence
      };
    }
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
      const FALLBACK_KEYWORD_PATTERN = /今日沟通(?:权益)?数已达上限|沟通权益数已达上限|今日.*?(沟通|打招呼|招呼).*?(上限|已达|用完|额度不足)|(沟通|打招呼).*?次数.*?(已用完|已达上限|达到上限)|您今日.*?已达上限|今日免费.*?已用完|今日已达打招呼上限|需付费购买|付费解锁上限|购买聊天加油包/;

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

      // Search inside detailWrap first, then fallback to detail-panel greet button outside detailWrap.
      // Similar-candidate cards can remain after the real detail closes and also contain 打招呼
      // buttons, so every candidate must exclude list-card ancestors.
      let buttons = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'));
      let greetBtn = buttons.find((btn) => {
        if (isRecommendCardNode(btn)) return false;
        const text = (btn.textContent || '').replace(/\\s+/g, '').trim();
        return text === '立即沟通' || text === '打招呼' || text === '继续沟通';
      });

      // Fallback: look for the detail panel greet button (btn-sure-v2/btn-greet) that is NOT inside a card
      if (!greetBtn) {
        const allBtns = Array.from(recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2'));
        greetBtn = allBtns.find((btn) => {
          const text = (btn.textContent || '').replace(/\\s+/g, '').trim();
          return !isRecommendCardNode(btn) && (text === '立即沟通' || text === '打招呼' || text === '继续沟通');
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

      function isRecommendCardNode(node) {
        return Boolean(node?.closest?.('.candidate-card-wrap, .card-inner, .card-list-item, [class*="candidate-card"], [class*="recommend-card"], [class*="similar-candidate"]'));
      }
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

      // 弹窗消失只是弱证据(误点关闭/页面导航也会消失),打上 detail_closed 证据标记
      // 由上层降级为低置信,不再与按钮翻转/toast 混同为同等成功。
      const detailWrap = recDoc.querySelector('.resume-detail-wrap');
      if (!detailWrap) {
        return JSON.stringify({ ok: true, resultText: 'detail_closed_after_greet', alreadyChatting: false, evidence: 'detail_closed' });
      }

      // 1) Search inside detailWrap for an indicator button. Exclude list/similar-card
      // buttons; those can remain after the real detail closes and would otherwise turn
      // a card-level「继续沟通」into false greet success evidence.
      const detailButtons = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'));
      const detailHit = detailButtons.find((btn) => !isRecommendCardNode(btn) && postGreetTextPattern.test(normalize(btn.textContent)));
      if (detailHit) {
        return JSON.stringify({
          ok: true,
          resultText: normalize(detailHit.textContent),
          alreadyChatting: /(继续沟通|已沟通|已打招呼)/.test(normalize(detailHit.textContent)),
          evidence: 'button_flip'
        });
      }

      // 2) Fallback: detail-panel greet button outside detailWrap (mirrors target selector fallback)
      const fallbackButtons = Array.from(
        recDoc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2, .btn, button')
      );
      const fallbackHit = fallbackButtons.find((btn) => {
        if (isRecommendCardNode(btn)) return false;
        return postGreetTextPattern.test(normalize(btn.textContent));
      });
      if (fallbackHit) {
        return JSON.stringify({
          ok: true,
          resultText: normalize(fallbackHit.textContent),
          alreadyChatting: /(继续沟通|已沟通|已打招呼)/.test(normalize(fallbackHit.textContent)),
          evidence: 'button_flip'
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
          alreadyChatting: true,
          evidence: 'toast'
        });
      }

      return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_result_pending' });

      function isRecommendCardNode(node) {
        return Boolean(node?.closest?.('.candidate-card-wrap, .card-inner, .card-list-item, [class*="candidate-card"], [class*="recommend-card"], [class*="similar-candidate"]'));
      }
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_greet_result_error:' + (err && err.message || String(err)) });
    }
  })()`;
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
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const randomInt = (min, max) => {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    return lo + Math.floor(Math.min(0.999999, Math.max(0, Math.random())) * (hi - lo + 1));
  };

  const measure = async () => {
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
  };

  const before = await measure();

  // 用 CDP 真实滚轮在推荐 iframe 内向下滚动一段，取代旧实现「页内合成 WheelEvent +
  // 直接写 scroller.scrollTop」的双合成（isTrusted=false + scrollTop 瞬跳，是高判别度
  // 机器特征）。落点取 iframe 矩形内偏中下、带抖动的一点;真实滚轮原生驱动 iframe 文档
  // 滚动并触发懒加载，与真人滚动「加载更多」一致。frameRect 由 getBoundingClientRect
  // 给出，是顶层视口坐标，正好与 CDP Input.dispatchMouseEvent 的坐标系一致。
  const rect = before.frameRect;
  if (rect && rect.width > 8 && rect.height > 8 && typeof cdpClient.humanWheelScroll === 'function') {
    const px = rect.x + rect.width * (0.35 + Math.random() * 0.3);
    const py = rect.y + rect.height * (0.45 + Math.random() * 0.35);
    const segments = Math.random() < 0.65 ? 1 : 2;
    for (let i = 0; i < segments; i += 1) {
      try {
        await cdpClient.humanWheelScroll({
          targetId,
          urlPrefix,
          x: px,
          y: py,
          totalDeltaY: randomInt(900, 1700)
        });
      } catch (_) {
        // 滚动失败不致命:下方轮询若无新卡会如实返回 grew=false。
      }
      if (i < segments - 1) await sleep(randomInt(260, 680));
    }
  }

  // 在 Node 侧轮询等待新卡片渲染(原实现是在页内一次性 evaluate 里轮询)。
  // 退出条件与下方 grew 判定一致:卡片数增加 或 末尾 geekId 变化(列表整体刷新但条数
  // 不变也算加载到新内容),命中即停,不空等满 8 轮。
  const grewSince = (snap) => snap.cardCount > before.cardCount
    || (!!snap.lastGeekId && snap.lastGeekId !== before.lastGeekId);

  let after = before;
  for (let i = 0; i < 8; i += 1) {
    await sleep(randomInt(350, 750));
    try {
      after = await measure();
    } catch (_) {
      // 保留上一次成功测量,继续轮询。
    }
    if (grewSince(after)) break;
  }

  const grew = grewSince(after);

  return {
    ok: true,
    beforeTotal: before.cardCount,
    afterTotal: after.cardCount,
    beforeScrollTop: before.scrollTop,
    afterScrollTop: after.scrollTop,
    beforeScrollHeight: before.scrollHeight,
    afterScrollHeight: after.scrollHeight,
    beforeLastGeekId: before.lastGeekId,
    afterLastGeekId: after.lastGeekId,
    grew
  };
}

// 仅【测量】推荐 iframe 的滚动状态与卡片快照,供 loadMoreRecommendCandidates 在
// CDP 真实滚轮前后对比。实际滚动已上移到 cdpClient.humanWheelScroll(CDP 层真实滚轮),
// 这里不再做任何页内合成 WheelEvent 或直接写 scroller.scrollTop。
// frameRect 用 getBoundingClientRect(顶层视口坐标),给 CDP 滚轮落点用。
function buildLoadMoreRecommendCandidatesExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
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

      const cards = getCards();
      const scroller = recDoc.scrollingElement || recDoc.documentElement || recDoc.body;
      const lastInner = cards[cards.length - 1]
        ?.querySelector('.card-inner[data-geekid], .card-inner[data-geek]');
      const lastGeekId = (lastInner && (lastInner.getAttribute('data-geekid') || lastInner.getAttribute('data-geek'))) || '';
      const fr = recFrame.getBoundingClientRect();

      return JSON.stringify({
        ok: true,
        frameRect: { x: fr.left, y: fr.top, width: fr.width, height: fr.height },
        scrollTop: scroller?.scrollTop || 0,
        scrollHeight: scroller?.scrollHeight || 0,
        clientHeight: scroller?.clientHeight || 0,
        cardCount: cards.length,
        lastGeekId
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

        // 遮挡检测(纯诊断,不阻断点击):落点最上层应是 recommendFrame 本身;是别的元素
        // 说明推荐视图被顶层页面/弹层盖住 —— 坐标点击必然落空,把盖住它的元素记下来,
        // popup_not_opened 事件据此能直接区分"被遮挡"和"卡片重排/坐标漂移"。
        let coveredBy = null;
        try {
          const topHit = document.elementFromPoint(x, y);
          if (topHit && topHit !== recFrame && !recFrame.contains(topHit)) {
            coveredBy = { tag: topHit.tagName || '', className: String(topHit.className || '').slice(0, 80) };
          }
        } catch (_) {}

        return JSON.stringify({
          ok: true,
          cardIndex: ${safeCardIndex},
          x,
          y,
          cardTop: Math.round(frameRect.top + rect.top),
          cardHeight: Math.round(rect.height),
          method: 'recomputed_after_scroll',
          coveredBy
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

async function closeRecommendPopup({
  cdpClient,
  targetId,
  urlPrefix,
  waitResumeDetailClosedImpl = waitResumeDetailClosed,
  // ESC 连击的击间停顿。生产走 200-350ms 随机;单测传 0 免真实 sleep。
  escComboPauseMs = null
} = {}) {
  const initiallyOpen = await checkResumeDetailOpen({ cdpClient, targetId, urlPrefix });
  if (!initiallyOpen) {
    return { ok: true, closed: true, alreadyClosed: true };
  }

  const waitForClosed = (timeoutMs) => waitResumeDetailClosedImpl({ cdpClient, targetId, urlPrefix, timeoutMs });
  // 每招一条诊断:tactic/是否点出/命中信息/招后是否验证关闭。现场只有 attempts:N 时
  // 无法区分"没找到关闭键"和"点了没关掉",这份明细就是为下次 RCA 留的。
  const diagnostics = [];
  const recordTactic = (tactic, info, closedAfter) => {
    diagnostics.push({ tactic, ...info, closedAfter });
  };
  const clickDiagnostic = (click) => ({
    clicked: Boolean(click?.clicked),
    reason: click?.reason || null,
    source: click?.source || null,
    button: click?.button || null,
    hit: click?.hit || null,
    ...(click?.firstHit ? { firstHit: click.firstHit } : {}),
    detailState: click?.detailState || null,
    reprobed: Boolean(click?.reprobed)
  });
  const dispatchEsc = async () => {
    await cdpClient.dispatchKeyDown({
      targetId, urlPrefix, type: 'rawKeyDown', key: 'Escape', code: 'Escape', keyCode: 27
    });
    await cdpClient.dispatchKeyDown({
      targetId, urlPrefix, type: 'keyUp', key: 'Escape', code: 'Escape', keyCode: 27
    });
  };

  // 第 1 招：点 .boss-popup__close。每轮重算坐标，避免 humanMouseMove 期间 reflow 导致落点偏。
  const click1 = await tryClickPopupClose({ cdpClient, targetId, urlPrefix });
  // 目标重探会跨过一次异步重绘窗口：即使最终没有可点击目标，弹层也可能已经自行
  // 关闭。先验证真实状态，不能把 clicked=false 当作“仍然开启”并向正常推荐页发 ESC。
  let closedNow = await waitForClosed(1000);
  recordTactic('close-button', clickDiagnostic(click1), closedNow);
  if (closedNow) {
    return {
      ok: true,
      closed: true,
      attempts: 1,
      method: click1.clicked ? 'close-button' : 'state-recheck',
      diagnostics
    };
  }

  // 第 2 招：ESC 键。键盘事件路径不依赖 hit-test 坐标，对前一次坐标失效更稳。
  let escDispatched = true;
  try {
    await dispatchEsc();
  } catch (_) {
    escDispatched = false;
  }
  closedNow = await waitForClosed(800);
  recordTactic('esc', { clicked: escDispatched }, closedNow);
  if (closedNow) {
    return { ok: true, closed: true, attempts: 2, method: 'esc', diagnostics };
  }

  // 第 3 招：再点一次 close 按钮（重新探测坐标）。BOSS 的 popup 容器有时被 mask 遮挡 100-300ms，
  // 第一次 click 被 mask 吃掉后，第二次往往能命中。
  const click2 = await tryClickPopupClose({ cdpClient, targetId, urlPrefix });
  // 同样先验证重探期间是否已关闭，再决定是否发送最后一组 ESC。
  closedNow = await waitForClosed(800);
  recordTactic('close-button-retry', clickDiagnostic(click2), closedNow);
  if (closedNow) {
    return {
      ok: true,
      closed: true,
      attempts: 3,
      method: click2.clicked ? 'close-button-retry' : 'state-recheck',
      diagnostics
    };
  }

  // 第 4 招：ESC 连击(两次带间隔)。BOSS 叠层态下第一次 ESC 会被 tooltip/相似浮层等
  // 上层吃掉,第二次才轮到详情本体;单次 ESC(第 2 招)覆盖不了这种层级。
  let escComboDispatched = true;
  try {
    await dispatchEsc();
    if (Number.isFinite(escComboPauseMs)) {
      if (escComboPauseMs > 0) await new Promise((resolve) => setTimeout(resolve, escComboPauseMs));
    } else {
      await randomDelay(200, 350);
    }
    await dispatchEsc();
  } catch (_) {
    escComboDispatched = false;
  }
  closedNow = await waitForClosed(900);
  recordTactic('esc-double', { clicked: escComboDispatched }, closedNow);
  if (closedNow) {
    return { ok: true, closed: true, attempts: 4, method: 'esc-double', diagnostics };
  }

  // 四招都失败：上层 ensurePopupClosed 会接住，记录截图诊断 + 跳过本轮候选人。
  // ok=false 让 try/catch 形式的旧调用点不受影响（不抛错），但 closed 字段供精确判断。
  return {
    ok: false,
    closed: false,
    attempts: 4,
    reason: click1?.reason || 'boss_recommend_popup_close_unverified',
    closeButtonFound: Boolean(click1?.clicked || click2?.clicked),
    diagnostics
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
    // details 既保留 frame_unavailable 的鉴权探针(diagnostic),也带上 available ——
    // 推荐页实际可选岗位列表。原实现只转发 diagnostic,把 available 丢了,导致选岗失败时
    // 上层无从判断"目标岗位是否根本不在推荐位下拉里"(本案 217 次失败的核心盲区)。
    const details = result?.diagnostic ? { ...result.diagnostic } : {};
    if (Array.isArray(result?.available)) details.available = result.available;
    const hasDetails = Object.keys(details).length > 0;
    const message = hasDetails ? `${reason}|details=${JSON.stringify(details)}` : reason;
    const err = new Error(message);
    if (hasDetails) err.details = details;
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

  try {
    return await applyRecommendFiltersWithPanel({ cdpClient, targetId, urlPrefix, filters });
  } catch (error) {
    // A normal filter failure is non-fatal to SourceLoopService only after the
    // business panel is verified closed. An unverified cleanup gets a distinct
    // error so the loop can stop before clicking candidate cards through it.
    const cleanup = await closeRecommendFilterPanelBestEffort({ cdpClient, targetId, urlPrefix })
      .catch(() => ({ ok: false }));
    if (!cleanup?.ok) {
      throw new Error(`recommend_filter_cleanup_unverified:${error.message}`);
    }
    throw error;
  }
}

async function applyRecommendFiltersWithPanel({
  cdpClient,
  targetId,
  urlPrefix,
  filters
}) {
  // Step 1: Make opening idempotent. On the real BOSS page .filter-label is a
  // toggle: clicking it while .filter-panel is already visible closes the panel
  // and removes every .filter-item, which used to trigger
  // recommend_filter_panel_not_expanded on the next probe.
  const initialPanelState = await inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix });
  const alreadyExpanded = !!(initialPanelState?.ok && initialPanelState.expanded);
  let openPanelState = initialPanelState;
  let ready = !!(initialPanelState?.ok && initialPanelState.ready);
  let openRetryUsed = false;
  let openResult = null;

  if (!alreadyExpanded) {
    openResult = await evaluateJson({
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
  }

  // Hydration speed varies by BOSS account/page state. Keep "expanded" (the
  // shell can block card clicks) separate from "ready" (filter rows are usable),
  // so a slow but visible shell is never mistaken for a closed panel.
  if (!ready) {
    openPanelState = await waitForRecommendFilterPanelReady({ cdpClient, targetId, urlPrefix });
    ready = !!(openPanelState?.ok && openPanelState.ready);
  }

  // A trusted CDP click can occasionally no-op on a background BOSS tab. Retry
  // exactly once, but only after the state probe proves the panel is still
  // closed. Never toggle again when a visible shell is merely hydrating.
  if (!ready && !alreadyExpanded && openPanelState?.ok && !openPanelState.expanded) {
    openRetryUsed = true;
    await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: openResult.x, y: openResult.y });
    openPanelState = await waitForRecommendFilterPanelReady({ cdpClient, targetId, urlPrefix });
    ready = !!(openPanelState?.ok && openPanelState.ready);
  }

  if (!ready) {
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
    throw new Error('recommend_filter_confirm_unverified');
  }

  // Wait for candidate list to refresh after filter apply.
  await randomDelay(1700, 2800);

  return {
    ok: true,
    applied: true,
    filters: applied,
    open: {
      alreadyExpanded,
      retryUsed: openRetryUsed
    },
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
      const view = recDoc.defaultView || window;
      const rect = confirm.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2);
      const clientY = Math.round(rect.top + rect.height / 2);
      const screenOffsetX = Number.isFinite(view.screenX) ? view.screenX : 0;
      const screenOffsetY = Number.isFinite(view.screenY) ? view.screenY : 0;
      const baseMouseEvent = {
        bubbles: true,
        cancelable: true,
        view,
        button: 0,
        clientX,
        clientY,
        screenX: Math.round(screenOffsetX + clientX),
        screenY: Math.round(screenOffsetY + clientY)
      };
      confirm.dispatchEvent(new MouseEvent('mouseover', baseMouseEvent));
      confirm.dispatchEvent(new MouseEvent('mousemove', baseMouseEvent));
      confirm.dispatchEvent(new MouseEvent('mousedown', baseMouseEvent));
      confirm.dispatchEvent(new MouseEvent('mouseup', baseMouseEvent));
      confirm.dispatchEvent(new MouseEvent('click', baseMouseEvent));
      return JSON.stringify({ ok: true, clicked: true });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'recommend_filter_confirm_dom_click_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function waitForRecommendFilterPanelReady({ cdpClient, targetId, urlPrefix } = {}) {
  let panelState = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    await randomDelay(attempt === 0 ? 800 : 250, attempt === 0 ? 1200 : 450);
    panelState = await inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix });
    if (panelState?.ok && panelState.ready) break;
  }
  return panelState;
}

async function waitForRecommendFilterPanelClosed({ cdpClient, targetId, urlPrefix } = {}) {
  let panelState = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    await randomDelay(attempt === 0 ? 300 : 250, attempt === 0 ? 500 : 450);
    panelState = await inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix });
    if (panelState?.ok && !panelState.expanded) break;
  }
  return panelState;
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
        if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'frame_unavailable', expanded: false, ready: false });
        const visible = (el) => !!(el && el.offsetWidth > 0 && el.offsetHeight > 0
          && recDoc.defaultView.getComputedStyle(el).display !== 'none'
          && recDoc.defaultView.getComputedStyle(el).visibility !== 'hidden');
        const panel = recDoc.querySelector('.filter-panel');
        const labelWrap = recDoc.querySelector('.filter-label-wrap');
        const items = Array.from(recDoc.querySelectorAll('.filter-item'));
        const visibleItemCount = items.filter(visible).length;
        const panelVisible = visible(panel);
        const labelExpanded = !!(labelWrap && labelWrap.classList.contains('expand'));
        const expanded = panelVisible || labelExpanded;
        const ready = expanded && visibleItemCount > 0;
        return JSON.stringify({
          ok: true,
          expanded,
          ready,
          panelVisible,
          labelExpanded,
          itemCount: items.length,
          visibleItemCount
        });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'recommend_filter_panel_state_error:' + (err && err.message || String(err)), expanded: false, ready: false });
      }
    })()`
  });
}

async function closeRecommendFilterPanelBestEffort({ cdpClient, targetId, urlPrefix } = {}) {
  let panelState;
  try {
    panelState = await inspectRecommendFilterPanelState({ cdpClient, targetId, urlPrefix });
  } catch (_) {
    return { ok: false };
  }
  if (panelState?.ok && !panelState.expanded) {
    return { ok: true, alreadyClosed: true, verifiedClosed: true };
  }
  if (!panelState?.ok) {
    return { ok: false, reason: panelState?.reason || 'recommend_filter_panel_state_unavailable' };
  }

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
          const label = recDoc.querySelector('.filter-label');
          if (!label || label.offsetWidth <= 0 || label.offsetHeight <= 0) return JSON.stringify({ ok: false, reason: 'filter_label_not_found' });
          const frameRect = recFrame.getBoundingClientRect();
          const labelRect = label.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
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

  if (closePoint?.ok && Number.isFinite(closePoint.x) && Number.isFinite(closePoint.y)) {
    try {
      await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: closePoint.x, y: closePoint.y });
      let closedState = await waitForRecommendFilterPanelClosed({ cdpClient, targetId, urlPrefix });
      let retryUsed = false;

      // Retry only when all live signals still describe a stable, fully-open
      // panel. If the expand class already dropped while the panel remains
      // visible, it is in a close transition: keep the first result and never
      // risk toggling it open again.
      if (
        closedState?.ok
        && closedState.expanded
        && closedState.panelVisible
        && closedState.labelExpanded
        && closedState.ready
      ) {
        retryUsed = true;
        await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: closePoint.x, y: closePoint.y });
        closedState = await waitForRecommendFilterPanelClosed({ cdpClient, targetId, urlPrefix });
      }

      const verifiedClosed = !!(closedState?.ok && !closedState.expanded);
      return { ok: verifiedClosed, clicked: true, retryUsed, verifiedClosed };
    } catch (_) {
      return { ok: false };
    }
  }
  return { ok: false, reason: closePoint?.reason || 'recommend_filter_panel_close_point_unavailable' };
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
};
