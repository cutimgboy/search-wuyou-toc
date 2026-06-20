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

module.exports = {
  inspectContextSnapshot,
  buildContextSnapshotExpression,
  waitForPageReady,
  navigateTo,
  isSameNavigationUrl,
  deriveBossReferer,
  clickAtCoords,
  tryClickPopupClose
};
