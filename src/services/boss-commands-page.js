const {
  randomDelay,
  getUrl,
  evaluateJson
} = require('./boss-commands-core');

const { humanMouseMove } = require('./boss-commands-anti-detection');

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

async function clearBossLoginState({ cdpClient, targetId, urlPrefix } = {}) {
  // 先清页面存储再清 Cookie；Cookie 清除可能立刻触发 BOSS 跳转并销毁执行上下文。
  await cdpClient.sendCommand({
    targetId,
    urlPrefix,
    method: 'Runtime.evaluate',
    params: {
      expression: `(() => {
        try { window.localStorage && window.localStorage.clear(); } catch (_) {}
        try { window.sessionStorage && window.sessionStorage.clear(); } catch (_) {}
        return true;
      })()`,
      awaitPromise: true,
      returnByValue: true
    }
  });
  await cdpClient.sendCommand({
    targetId,
    urlPrefix,
    method: 'Network.clearBrowserCookies'
  });
  return { ok: true, cookiesCleared: true, storageCleared: true };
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

function buildRecommendPopupCloseTargetExpression() {
  return `(() => {
    try {
      const recFrame = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      const recDoc = recFrame?.contentDocument;
      if (!recFrame || !recDoc) return JSON.stringify({ ok: false, reason: 'boss_recommend_frame_unavailable' });

      const closeSelector = [
        '.boss-popup__close',
        '.boss-dialog__close',
        '.boss-modal__close',
        '.icon-close',
        '.iboss-close',
        '.close-btn',
        '[ka="dialog_close"]',
        '[aria-label*="关闭"]',
        '[title*="关闭"]',
        '[class*="close"]'
      ].join(',');

      const detailWrap = recDoc.querySelector('.resume-detail-wrap');
      const similarNode = Array.from(recDoc.querySelectorAll([
        '.similar-candidate',
        '.similar-candidate-wrap',
        '.similar-wrap',
        '[class*="similar-candidate"]',
        '[class*="similar-wrap"]',
        '[class*="recommend-similar"]'
      ].join(','))).find(isVisible) || Array.from(recDoc.querySelectorAll('section, div')).find((node) => {
        if (!isVisible(node)) return false;
        const text = textOf(node).slice(0, 200);
        return text.includes('为你推荐') && text.includes('相似');
      });

      const detailShell = detailWrap?.closest?.('.boss-popup__wrapper, .boss-dialog__wrapper, .dialog-wrap') || null;
      const scopes = [];
      const seenScopes = new Set();
      const addScope = (node) => {
        if (!node || seenScopes.has(node)) return;
        seenScopes.add(node);
        scopes.push(node);
      };

      // 当前活动详情弹层优先。真实 BOSS 页面中底层候选卡也有大量 icon iboss-close，
      // 先从承载 resume-detail-wrap 的弹层壳查找，避免被底层卡片关闭图标污染。
      addScope(detailShell);
      addScope(detailWrap);
      addScope(detailWrap?.parentElement);
      addScope(detailWrap?.parentElement?.parentElement);
      addScope(similarNode);
      addScope(similarNode?.parentElement);
      addScope(similarNode?.parentElement?.parentElement);
      recDoc.querySelectorAll('.boss-popup__wrapper, .boss-dialog__wrapper, .dialog-wrap.active').forEach(addScope);

      const candidates = [];
      const seenCandidates = new Set();
      const pushCandidate = (button, scopeIndex, source) => {
        if (!button || seenCandidates.has(button) || !isVisible(button)) return;
        seenCandidates.add(button);
        const score = scoreCloseButton(button, scopeIndex, source);
        if (score <= 0) return;
        candidates.push({ button, score, source });
      };

      scopes.forEach((scope, scopeIndex) => {
        Array.from(scope.querySelectorAll(closeSelector)).forEach((button) => pushCandidate(button, scopeIndex, 'scoped'));
      });

      // 新版 BOSS 推荐详情不是传统 popup，关闭 X 可能挂在详情卡片的兄弟节点上。
      // 因此 scoped 查不到时再做一次全 iframe 搜索，但必须靠近详情/相似推荐区域，
      // 避免误点筛选器、广告或页面级其他 X。
      Array.from(recDoc.querySelectorAll(closeSelector)).forEach((button) => {
        if (seenCandidates.has(button)) return;
        if (!isNearRecommendDetail(button) && !isLegacyPopupClose(button)) return;
        pushCandidate(button, scopes.length + 1, 'near-detail');
      });

      candidates.sort((a, b) => b.score - a.score);
      const closeBtn = candidates[0]?.button || null;
      if (!closeBtn) {
        return JSON.stringify({
          ok: false,
          reason: 'boss_recommend_popup_close_not_found',
          detailWrapPresent: Boolean(detailWrap),
          similarOpen: Boolean(similarNode),
          detailState: buildDetailState()
        });
      }

      const frameRect = recFrame.getBoundingClientRect();
      const rect = closeBtn.getBoundingClientRect();
      const x = frameRect.left + rect.left + rect.width / 2;
      const y = frameRect.top + rect.top + rect.height / 2;

      // 命中校验:按坐标点击前先看落点最上层到底是谁。顶层命中应是 recommendFrame 本身
      // (被顶层弹层/遮罩盖住时不是),iframe 内命中应是选中按钮或其子节点(被 iframe 内
      // mask 盖住时不是)。matches=false 时调用方重探一次再点,并把命中信息落进诊断。
      const hit = { matches: false, topTag: '', topClass: '', innerTag: '', innerClass: '' };
      try {
        const topHit = document.elementFromPoint(x, y);
        hit.topTag = topHit?.tagName || '';
        hit.topClass = String(topHit?.className || '').slice(0, 80);
        if (topHit === recFrame) {
          const inner = recDoc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          hit.innerTag = inner?.tagName || '';
          hit.innerClass = String(inner?.className || '').slice(0, 80);
          hit.matches = inner === closeBtn || (inner && closeBtn.contains(inner));
        }
      } catch (_) { /* elementFromPoint 异常按不匹配处理,只影响诊断不阻断点击 */ }

      return JSON.stringify({
        ok: true,
        x,
        y,
        source: candidates[0]?.source || 'unknown',
        button: {
          text: textOf(closeBtn).slice(0, 40),
          className: String(closeBtn.className || '').slice(0, 80),
          ka: closeBtn.getAttribute?.('ka') || '',
          rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
        },
        hit,
        detailState: buildDetailState()
      });

      function buildDetailState() {
        // 空壳判别用纯诊断字段:wrap 是否可见 / c-resume 简历体是否加载。不参与关闭判定。
        const resumeIframe = recDoc.querySelector('.resume-detail-wrap iframe[src*="/web/frame/c-resume/"]');
        return {
          wrapPresent: Boolean(detailWrap),
          wrapVisible: isVisible(detailWrap),
          resumeIframeVisible: isVisible(resumeIframe),
          similarOpen: Boolean(similarNode)
        };
      }

      function textOf(node) {
        return String(node?.textContent || '').replace(/\s+/g, ' ').trim();
      }

      function isVisible(node) {
        if (!node || node.isConnected === false) return false;
        const style = recDoc.defaultView.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        const view = recDoc.defaultView;
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && Number(style.opacity || 1) !== 0
          && style.pointerEvents !== 'none'
          && rect.width > 0
          && rect.height > 0
          // getBoundingClientRect 有宽高不代表能点：详情滚动后旧关闭键可能在 top=-375。
          && rect.bottom > 0
          && rect.right > 0
          && rect.top < view.innerHeight
          && rect.left < view.innerWidth;
      }

      function closeMeta(button) {
        return [
          textOf(button),
          button.className || '',
          button.id || '',
          button.getAttribute?.('aria-label') || '',
          button.getAttribute?.('title') || '',
          button.getAttribute?.('ka') || ''
        ].join(' ');
      }

      function isCloseLike(button) {
        const text = textOf(button);
        const meta = closeMeta(button);
        return /关闭|close|cancel|icon-close|iboss-close|boss-popup__close|boss-dialog__close|boss-modal__close|close-btn|dialog_close/i.test(meta)
          || text === '×'
          || text === 'x'
          || text === 'X';
      }

      function isLegacyPopupClose(button) {
        return /boss-popup__close|boss-dialog__close|boss-modal__close/i.test(closeMeta(button));
      }

      function isNear(button, anchor, padding = 140) {
        if (!anchor || !isVisible(anchor)) return false;
        const rect = button.getBoundingClientRect();
        const anchorRect = anchor.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        return cx >= anchorRect.left - padding
          && cx <= anchorRect.right + padding
          && cy >= anchorRect.top - padding
          && cy <= anchorRect.bottom + padding;
      }

      function isNearRecommendDetail(button) {
        return isNear(button, detailWrap, 180) || isNear(button, similarNode, 180);
      }

      function scoreCloseButton(button, scopeIndex, source) {
        if (!isCloseLike(button)) return 0;
        let score = 100 - Math.min(scopeIndex, 8) * 4;
        const meta = closeMeta(button);
        if (/boss-popup__close|boss-dialog__close|boss-modal__close/i.test(meta)) score += 50;
        if (/icon-close|iboss-close|close-btn|dialog_close/i.test(meta)) score += 35;
        if (source === 'near-detail') score += 10;
        if (isNear(button, detailWrap, 80)) score += 20;
        if (isNear(button, similarNode, 80)) score += 10;
        return score;
      }
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_recommend_popup_close_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function tryClickPopupClose({ cdpClient, targetId, urlPrefix }) {
  let target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendPopupCloseTargetExpression()
  });

  if (!target?.ok) {
    return {
      clicked: false,
      reason: target?.reason || 'close_btn_not_found',
      ...(target?.detailState ? { detailState: target.detailState } : {})
    };
  }

  // 落点命中校验失败(按钮被 mask/顶层弹层盖住,或重绘后坐标已失效):等一拍重探一次。
  // 若重探后仍未命中，禁止发送点击。历史现场正是 top=-375 且两次 hit=false，继续点只会
  // 重复无效坐标并把真正的右上角 .close-btn 留在页面上。
  let reprobed = false;
  if (target.hit && target.hit.matches === false) {
    await randomDelay(200, 350);
    const retry = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildRecommendPopupCloseTargetExpression()
    });
    if (retry?.ok) {
      retry.firstHit = target.hit;
      target = retry;
      reprobed = true;
    }
  }

  if (target.hit?.matches === false) {
    return {
      clicked: false,
      reason: 'boss_recommend_popup_close_target_unhittable',
      source: target.source || null,
      button: target.button || null,
      hit: target.hit || null,
      ...(target.firstHit ? { firstHit: target.firstHit } : {}),
      detailState: target.detailState || null,
      reprobed
    };
  }

  try {
    await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: target.x, y: target.y });
  } catch (err) {
    return { clicked: false, reason: 'click_dispatch_failed:' + (err?.message || String(err)) };
  }
  return {
    clicked: true,
    source: target.source || null,
    button: target.button || null,
    hit: target.hit || null,
    ...(target.firstHit ? { firstHit: target.firstHit } : {}),
    detailState: target.detailState || null,
    reprobed
  };
}

module.exports = {
  inspectContextSnapshot,
  buildContextSnapshotExpression,
  waitForPageReady,
  clearBossLoginState,
  navigateTo,
  isSameNavigationUrl,
  deriveBossReferer,
  clickAtCoords,
  tryClickPopupClose,
  buildRecommendPopupCloseTargetExpression
};
