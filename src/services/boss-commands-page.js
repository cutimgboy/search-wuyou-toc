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

      const scopes = [];
      const seenScopes = new Set();
      const addScope = (node) => {
        if (!node || seenScopes.has(node)) return;
        seenScopes.add(node);
        scopes.push(node);
      };

      addScope(detailWrap);
      addScope(detailWrap?.closest?.('.boss-popup__wrapper, .boss-dialog__wrapper, .dialog-wrap, .resume-detail-wrap, [class*="resume"], [class*="detail"]'));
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
          similarOpen: Boolean(similarNode)
        });
      }

      const frameRect = recFrame.getBoundingClientRect();
      const rect = closeBtn.getBoundingClientRect();
      return JSON.stringify({
        ok: true,
        x: frameRect.left + rect.left + rect.width / 2,
        y: frameRect.top + rect.top + rect.height / 2,
        source: candidates[0]?.source || 'unknown'
      });

      function textOf(node) {
        return String(node?.textContent || '').replace(/\s+/g, ' ').trim();
      }

      function isVisible(node) {
        if (!node) return false;
        const style = recDoc.defaultView.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && Number(style.opacity || 1) !== 0
          && rect.width > 0
          && rect.height > 0;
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
  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildRecommendPopupCloseTargetExpression()
  });

  if (!target?.ok) return { clicked: false, reason: target?.reason || 'close_btn_not_found' };

  try {
    await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: target.x, y: target.y });
  } catch (err) {
    return { clicked: false, reason: 'click_dispatch_failed:' + (err?.message || String(err)) };
  }
  return { clicked: true, source: target.source || null };
}

module.exports = {
  inspectContextSnapshot,
  buildContextSnapshotExpression,
  waitForPageReady,
  navigateTo,
  isSameNavigationUrl,
  deriveBossReferer,
  clickAtCoords,
  tryClickPopupClose,
  buildRecommendPopupCloseTargetExpression
};
