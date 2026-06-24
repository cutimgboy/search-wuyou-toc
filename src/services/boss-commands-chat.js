const fs = require('node:fs/promises');

const {
  randomDelay,
  realClick,
  realClickByText,
  evaluateJson
} = require('./boss-commands-core');

const {
  humanMouseMove,
  jitterPointInsideRect
} = require('./boss-commands-anti-detection');

async function openChatThread({
  cdpClient,
  targetId,
  urlPrefix,
  uid,
  friendName,
  jobName,
  lastTime,
  lastMessage
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildOpenChatThreadExpression({ uid, friendName, jobName, lastTime, lastMessage })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_thread_open_failed');
  }

  return result;
}

async function inspectChatThreadState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildChatThreadStateExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_thread_state_unavailable');
  }

  return result;
}

function buildOpenChatThreadExpression({ uid, friendName, jobName, lastTime, lastMessage }) {
  return `(() => {
    try {
      const targetUid = ${JSON.stringify(uid || '')};
      const targetName = ${JSON.stringify(friendName || '')};
      const targetJobName = ${JSON.stringify(jobName || '')};
      const targetLastTime = ${JSON.stringify(lastTime || '')};
      const targetLastMessage = ${JSON.stringify(lastMessage || '')};
      const rows = Array.from(document.querySelectorAll('.geek-item, .user-item, .dialog-item, .chat-item'));
      const normalizeText = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      let row = rows.find((node) => {
        const domValue = node.getAttribute('data-uid')
          || node.getAttribute('data-encrypt-uid')
          || node.dataset?.uid
          || node.dataset?.encryptUid
          || '';
        if (domValue === targetUid) return true;
        // Check Vue component data for real encryptUid
        const wrap = (node.closest ? node.closest('.geek-item-wrap') : null) || node;
        const vue = wrap.__vue__ || node.__vue__;
        const vueUid = vue?.$props?.source?.encryptUid || vue?.$data?.source?.encryptUid || '';
        return vueUid && vueUid === targetUid;
      });

      if (!row && (targetName || targetJobName || targetLastTime || targetLastMessage)) {
        let bestScore = 0;
        for (const candidate of rows) {
          const text = normalizeText(candidate.textContent);
          let score = 0;
          if (targetName && text.includes(targetName)) score += 4;
          if (targetJobName && text.includes(targetJobName)) score += 3;
          if (targetLastTime && text.includes(targetLastTime)) score += 2;
          if (targetLastMessage && text.includes(targetLastMessage)) score += 1;
          if (score > bestScore) {
            bestScore = score;
            row = candidate;
          }
        }

        if (bestScore < 4) {
          row = null;
        }
      }

      if (!row) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_thread_not_found' });
      }

      row.click();

      return JSON.stringify({
        ok: true,
        uid: targetUid,
        opened: true
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_thread_open_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildChatThreadStateExpression() {
  return `(() => {
    try {
      const active = document.querySelector('.geek-item.selected, .geek-item.active, .user-item.active, .dialog-item.active, .chat-item.active');
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      const threadText = (threadPane?.innerText || '').replace(/\\s+/g, ' ').trim();
      const attachmentButton = threadPane
        ? Array.from(threadPane.querySelectorAll('button, a, span, div'))
          .find((node) => /附件简历|附件|PDF/i.test((node.textContent || '').trim()))
        : null;

      // Extract real encryptUid from Vue component data (DOM attributes are empty on chat page)
      let vueEncryptUid = '';
      let vueUid = '';
      if (active) {
        const wrap = (active.closest ? active.closest('.geek-item-wrap') : null) || active;
        const vue = wrap.__vue__ || active.__vue__;
        vueEncryptUid = vue?.$props?.source?.encryptUid || vue?.$data?.source?.encryptUid || '';
        vueUid = vue?.$props?.source?.uid || vue?.$data?.source?.uid || vue?.$data?.currentData?.uid || vue?.$props?.geek?.uid || vue?.$data?.geek?.uid || '';
      }
      // Fallback: extract from slide-content or message-list Vue component in the conversation panel
      if ((!vueEncryptUid || !vueUid) && threadPane) {
        const walkForThreadIdentity = (el) => {
          if (el.__vue__) {
            const v = el.__vue__;
            const d = v.$data?.currentData || v.$data?.geek || v.$props?.geek || v.$props?.source || v.$data?.source;
            if (d?.encryptUid || d?.uid) {
              return {
                encryptUid: d?.encryptUid || '',
                uid: d?.uid || ''
              };
            }
          }
          for (const child of el.children || []) {
            const found = walkForThreadIdentity(child);
            if (found) return found;
          }
          return null;
        };
        const identity = walkForThreadIdentity(threadPane);
        if (!vueEncryptUid) {
          vueEncryptUid = identity?.encryptUid || '';
        }
        if (!vueUid) {
          vueUid = identity?.uid || '';
        }
      }

      const domUid = active?.getAttribute('data-uid') || active?.getAttribute('data-encrypt-uid') || active?.dataset?.uid || active?.dataset?.encryptUid || '';
      const fallbackId = active?.getAttribute('data-id') || active?.id?.replace(/^_/, '') || '';
      const fallbackPlainUid = /^\d+(?:-\d+)?$/.test(fallbackId) ? fallbackId.split('-')[0] : '';

      return JSON.stringify({
        ok: true,
        threadOpen: Boolean(active) && Boolean(threadPane),
        activeUid: vueEncryptUid || domUid || fallbackId,
        encryptUid: vueEncryptUid || domUid || '',
        uid: vueUid || fallbackPlainUid || '',
        threadId: fallbackId,
        activeThread: active ? {
          name: (active.querySelector('.geek-name, .name')?.textContent || '').trim(),
          jobName: (active.querySelector('.source-job, .job-name')?.textContent || '').trim(),
          lastTime: (active.querySelector('.time, .time-shadow')?.textContent || '').trim()
        } : null,
        attachmentPresent: Boolean(attachmentButton),
        threadText: threadText.slice(0, 500)
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_thread_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function selectChatJobFilter({
  cdpClient,
  targetId,
  urlPrefix,
  jobName,
  maxRetries = 5,
  retryInterval = 1_500
} = {}) {
  let result;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    result = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildSelectChatJobFilterExpression({ jobName })
    });

    if (result?.ok) break;

    if ((result?.reason === 'boss_chat_job_dropdown_not_found' || result?.reason === 'boss_chat_job_not_in_filter') && attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, retryInterval));
      continue;
    }

    const reason = result?.reason || 'boss_chat_job_filter_failed';
    const details = result?.diagnostic || null;
    const message = details ? `${reason}|details=${JSON.stringify(details)}` : reason;
    const err = new Error(message);
    if (details) err.details = details;
    throw err;
  }

  await randomDelay(500, 1_200);
  return result;
}

function buildSelectChatJobFilterExpression({ jobName }) {
  return `(async () => {
    try {
      const chatTopJob = document.querySelector('.chat-top-job');
      if (!chatTopJob) {
        const onLogin = !!document.querySelector('.sign-form, .btn-login, [data-ka*="login"], .login-page, #wrap-login, .login-wrap, .login-dialog');
        const path = (location.pathname || '') + ' ' + (document.title || '');
        const onSafe = /safe|verify|captcha|risk|滑块|验证/i.test(path);
        const bodySample = (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
        // 风控验证有时是模态弹框，URL 仍停留在 chat 页；DOM/文案兜底识别。
        const onSafeModal = !!document.querySelector('.dialog-wrap.safe, .safe-dialog, [class*="safe-verify"], [class*="captcha-modal"], .verify-mask')
          || /安全验证|完成验证|滑动验证|请完成以下验证/.test(bodySample);
        const chatShellHints = {
          hasConversation: !!document.querySelector('.chat-conversation, .chat-conversation-list, .chat-im-frame'),
          hasFrame: !!document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]')
        };
        return JSON.stringify({
          ok: false,
          reason: 'boss_chat_job_dropdown_not_found',
          diagnostic: {
            href: location.href,
            title: document.title,
            visibility: document.visibilityState,
            readyState: document.readyState,
            onLogin,
            onSafe,
            onSafeModal,
            chatShell: chatShellHints,
            bodySample
          }
        });
      }

      const label = chatTopJob.querySelector('.ui-dropmenu-label');
      if (label) label.click();

      const targetJobName = ${JSON.stringify(jobName || '')};

      // Poll for dropdown items to render (up to 2s after click)
      let items = [];
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 200));
        items = Array.from(chatTopJob.querySelectorAll('.ui-dropmenu-list li'));
        if (items.length > 0) break;
      }

      const match = items.find((li) => {
        const text = (li.textContent || '').replace(/\\s+/g, ' ').trim();
        return targetJobName && text.includes(targetJobName);
      });

      if (!match) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_job_not_in_filter', available: items.map(li => (li.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)) });
      }

      match.click();

      let verified = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const currentLabel = (label?.textContent || chatTopJob.querySelector('.ui-dropmenu-label')?.textContent || '').replace(/\\s+/g, ' ').trim();
        const selectedItem = Array.from(chatTopJob.querySelectorAll('.ui-dropmenu-list li')).find((li) => {
          const cls = li.className || '';
          return /active|curr|selected/.test(cls) && (li.textContent || '').replace(/\\s+/g, ' ').trim().includes(targetJobName);
        });
        if ((targetJobName && currentLabel.includes(targetJobName)) || selectedItem) {
          verified = true;
          break;
        }
      }

      if (!verified) {
        return JSON.stringify({
          ok: false,
          reason: 'boss_chat_job_filter_unverified',
          selected: (match.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
          label: (label?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80)
        });
      }

      return JSON.stringify({ ok: true, selected: (match.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60), verified: true });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_job_filter_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function peekChatUnreadCount({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildPeekChatUnreadCountExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_unread_peek_failed');
  }

  return result;
}

function buildPeekChatUnreadCountExpression() {
  return `(() => {
    try {
      const badge = document.querySelector('.menu-chat-badge');
      if (!badge) {
        // 徽标未渲染 → 当作 0 未读(BOSS 在 0 时不渲染数字)
        return JSON.stringify({ ok: true, count: 0, probe: 'menu-chat-badge', raw: null });
      }
      const raw = (badge.textContent || '').trim();
      if (!raw) {
        return JSON.stringify({ ok: true, count: 0, probe: 'menu-chat-badge', raw: '' });
      }
      // "99+" / "999+" 等 → 解析为 99(只需要"有/没有"的语义,大小不敏感)
      if (/\\+\\s*$/.test(raw)) {
        const n = parseInt(raw, 10);
        return JSON.stringify({ ok: true, count: Number.isFinite(n) ? Math.max(99, n) : 99, probe: 'menu-chat-badge', raw });
      }
      const n = parseInt(raw, 10);
      return JSON.stringify({ ok: true, count: Number.isFinite(n) ? n : 0, probe: 'menu-chat-badge', raw });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_unread_peek_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function selectChatUnreadFilter({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildSelectChatUnreadFilterExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_unread_filter_failed');
  }

  await randomDelay(400, 1_000);
  return result;
}

function buildSelectChatUnreadFilterExpression() {
  return `(async () => {
    try {
      const filterLeft = document.querySelector('.chat-message-filter-left');
      if (!filterLeft) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_filter_area_not_found' });
      }

      const spans = Array.from(filterLeft.querySelectorAll('span'));
      const unreadSpan = spans.find((s) => (s.textContent || '').trim() === '未读');
      if (!unreadSpan) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_unread_tab_not_found' });
      }

      if (unreadSpan.classList.contains('active')) {
        return JSON.stringify({ ok: true, alreadyActive: true });
      }

      unreadSpan.click();
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (unreadSpan.classList.contains('active')) {
          return JSON.stringify({ ok: true, alreadyActive: false, verified: true });
        }
      }
      return JSON.stringify({ ok: false, reason: 'boss_chat_unread_filter_unverified' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_unread_filter_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function selectChatAllFilter({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildSelectChatAllFilterExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_all_filter_failed');
  }

  await randomDelay(400, 1_000);
  return result;
}

async function selectChatLabelFilter({
  cdpClient,
  targetId,
  urlPrefix,
  labelText
} = {}) {
  if (!labelText || typeof labelText !== 'string') {
    throw new Error('boss_chat_label_filter_label_required');
  }
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildSelectChatLabelFilterExpression({ labelText })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_label_filter_failed');
  }

  await randomDelay(600, 1_200);
  return result;
}

function buildSelectChatLabelFilterExpression({ labelText }) {
  return `(async () => {
    try {
      const target = ${JSON.stringify(labelText)};
      const items = Array.from(document.querySelectorAll('.chat-label-item'));
      // 不做 trim/whitespace 容错: BOSS 文案稳定,严格匹配反而能让上游早发现误传。
      const match = items.find((el) => (el.textContent || '').trim() === target);
      if (!match) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_label_not_found', label: target });
      }
      if (match.classList && match.classList.contains('selected')) {
        return JSON.stringify({ ok: true, alreadyActive: true, label: target });
      }
      match.click();
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (match.classList && match.classList.contains('selected')) {
          return JSON.stringify({ ok: true, alreadyActive: false, label: target, verified: true });
        }
      }
      return JSON.stringify({ ok: false, reason: 'boss_chat_label_filter_unverified', label: target });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_label_filter_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildSelectChatAllFilterExpression() {
  return `(async () => {
    try {
      const filterLeft = document.querySelector('.chat-message-filter-left');
      if (!filterLeft) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_filter_area_not_found' });
      }

      const spans = Array.from(filterLeft.querySelectorAll('span'));
      const allSpan = spans.find((s) => (s.textContent || '').trim() === '全部');
      if (!allSpan) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_all_tab_not_found' });
      }

      if (allSpan.classList.contains('active')) {
        return JSON.stringify({ ok: true, alreadyActive: true });
      }

      allSpan.click();
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (allSpan.classList.contains('active')) {
          return JSON.stringify({ ok: true, alreadyActive: false, verified: true });
        }
      }
      return JSON.stringify({ ok: false, reason: 'boss_chat_all_filter_unverified' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_all_filter_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectVisibleChatList({
  cdpClient,
  targetId,
  urlPrefix,
  limit = 30
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildInspectVisibleChatListExpression({ limit })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_visible_list_failed');
  }

  return result;
}

function buildInspectVisibleChatListExpression({ limit }) {
  return `(() => {
    try {
      const rows = Array.from(document.querySelectorAll('.geek-item'));
      const visible = rows.filter((r) => r.offsetHeight > 0).slice(0, ${limit});
      const threads = visible.map((row, index) => {
        const nameEl = row.querySelector('.geek-name, .name');
        const jobEl = row.querySelector('.source-job, .job-name');
        const timeEl = row.querySelector('.time, .time-shadow');
        const msgEl = row.querySelector('.last-msg, .message, .msg');
        const unreadEl = row.querySelector('.unread, .unread-count, [class*="unread"]');
        const domUid = row.getAttribute('data-uid') || row.getAttribute('data-encrypt-uid') || row.dataset?.uid || row.dataset?.encryptUid || '';
        const dataId = row.getAttribute('data-id') || row.id || '';
        // Extract real encryptUid from Vue component data
        let vueEncryptUid = '';
        const wrap = (row.closest ? row.closest('.geek-item-wrap') : null) || row;
        const vue = wrap.__vue__ || row.__vue__;
        vueEncryptUid = vue?.$props?.source?.encryptUid || vue?.$data?.source?.encryptUid || '';
        return {
          index,
          dataId,
          name: (nameEl?.textContent || '').trim(),
          jobName: (jobEl?.textContent || '').trim(),
          lastTime: (timeEl?.textContent || '').trim(),
          lastMessage: (msgEl?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          encryptUid: vueEncryptUid || domUid,
          hasUnread: Boolean(unreadEl && unreadEl.offsetWidth > 0)
        };
      });
      return JSON.stringify({ ok: true, threads, total: visible.length });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_list_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function clickChatRow({
  cdpClient,
  targetId,
  urlPrefix,
  index,
  dataId,
  random = Math.random
} = {}) {
  // Step 1: Find the row element and get its coordinates
  const locateExpr = `(() => {
    try {
      const rows = Array.from(document.querySelectorAll('.geek-item')).filter((r) => r.offsetHeight > 0);
      let target = null;
      const targetDataId = ${JSON.stringify(dataId || '')};
      const targetIndex = ${Number.isFinite(index) ? index : -1};

      if (targetDataId) {
        target = rows.find((r) => (r.getAttribute('data-id') || r.id || '') === targetDataId);
      }
      if (!target && targetIndex >= 0 && targetIndex < rows.length) {
        target = rows[targetIndex];
      }
      if (!target) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_row_not_found' });
      }

      const rect = target.getBoundingClientRect();
      const nameEl = target.querySelector('.geek-name, .name');
      return JSON.stringify({
        ok: true,
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        width: rect.width,
        height: rect.height,
        name: (nameEl?.textContent || '').trim(),
        dataId: target.getAttribute('data-id') || ''
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_row_click_error:' + (err && err.message || String(err)) });
    }
  })()`;

  const result = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: locateExpr });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_row_click_failed');
  }

  // Step 2: Human-like mouse move then click at a varied point inside the row, not the exact center.
  const point = jitterPointInsideRect({
    x: result.x,
    y: result.y,
    width: result.width,
    height: result.height,
    random
  });
  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: point.x, toY: point.y });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: point.x, y: point.y });

  await randomDelay(500, 1_200);
  return { ok: true, clicked: true, name: result.name, dataId: result.dataId, x: point.x, y: point.y };
}

// 文本剪贴板粘贴路径:写纯文本到剪贴板再模拟 Ctrl/Cmd+V。复用本文件图片粘贴的
// 同款 CDP 范式(Browser.grantPermissions → navigator.clipboard.writeText →
// Input.dispatchKeyEvent commands:['Paste'])。任一步失败抛错,由调用方降级。
async function pasteTextIntoChatEditor({ cdpClient, targetId, urlPrefix, text } = {}) {
  const focusResult = await evaluateJson({
    cdpClient, targetId, urlPrefix,
    expression: `(() => {
      const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
      if (!editor || editor.offsetParent === null) return JSON.stringify({ ok: false, reason: 'boss_chat_editor_not_found' });
      editor.focus();
      return JSON.stringify({ ok: true });
    })()`
  });
  if (!focusResult?.ok) {
    throw new Error(focusResult?.reason || 'boss_chat_editor_not_found');
  }

  try {
    await cdpClient.sendCommand({
      targetId, urlPrefix,
      method: 'Browser.grantPermissions',
      params: {
        origin: 'https://www.zhipin.com',
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
      }
    });
  } catch (_) {
    // 部分目标不允许在此 grant;已登录浏览器通常已有剪贴板权限。
  }

  const clipResult = await evaluateJson({
    cdpClient, targetId, urlPrefix,
    expression: `(async () => {
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) {
          return JSON.stringify({ ok: false, reason: 'clipboard_api_unavailable' });
        }
        await navigator.clipboard.writeText(${JSON.stringify(text)});
        return JSON.stringify({ ok: true });
      } catch (error) {
        return JSON.stringify({ ok: false, reason: error.message || String(error) });
      }
    })()`
  });
  if (!clipResult?.ok) {
    throw new Error(clipResult?.reason || 'clipboard_write_failed');
  }

  await cdpClient.sendCommand({
    targetId, urlPrefix,
    method: 'Input.dispatchKeyEvent',
    params: { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2, commands: ['Paste'] }
  });
  await cdpClient.sendCommand({
    targetId, urlPrefix,
    method: 'Input.dispatchKeyEvent',
    params: { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 }
  });

  return { ok: true, mode: 'clipboard_paste' };
}

// 聚焦聊天编辑器并全选其现有内容,使后续插入为"替换"而非"追加",同时作为
// "编辑器是否存在"的门禁。每条降级插入路径进入前都要调用一次:拟人 composition
// 若中途失败会留下半截已 commit 文本且光标折叠到末尾,不重新全选就直接 insertText
// 会在半截后追加,发出 "你好你好世界…" 这类损坏文本。
async function focusAndSelectChatEditor({ cdpClient, targetId, urlPrefix } = {}) {
  return evaluateJson({
    cdpClient, targetId, urlPrefix,
    expression: `(() => {
      const selectors = [
        '.boss-chat-editor-input[contenteditable="true"]',
        '.boss-chat-editor-input',
        '.chat-editor [contenteditable="true"]',
        '.chat-input [contenteditable="true"]',
        '.message-editor [contenteditable="true"]',
        '.chat-conversation [contenteditable="true"]',
        '[contenteditable="true"]',
        'textarea',
      ];
      let editor = null;
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) { editor = el; break; }
      }
      if (!editor) return JSON.stringify({ ok: false, reason: 'boss_chat_editor_not_found' });
      editor.focus();
      if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
        if (typeof editor.select === 'function') {
          editor.select();
        }
      } else {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return JSON.stringify({ ok: true, tagName: editor.tagName });
    })()`
  });
}

async function sendChatMessage({
  cdpClient,
  targetId,
  urlPrefix,
  text
} = {}) {
  if (!text || typeof text !== 'string') {
    throw new Error('boss_chat_message_text_required');
  }

  let beforeMessages = [];
  try {
    const beforeState = await readOpenThreadMessages({
      cdpClient,
      targetId,
      urlPrefix,
      limit: 20
    });
    beforeMessages = Array.isArray(beforeState?.messages) ? beforeState.messages : [];
  } catch (_) {
    // best-effort verification only
  }

  // Step 1: 聚焦编辑器并全选现有内容(使首次插入为"替换"),同时作为"编辑器存在"门禁。
  const insertResult = await focusAndSelectChatEditor({ cdpClient, targetId, urlPrefix });
  if (!insertResult?.ok) {
    throw new Error(insertResult?.reason || 'boss_chat_editor_not_found');
  }

  // 拟人中文输入 + 安全降级链。无论走哪条路径,结束时编辑器内都应是完整文本;
  // 后续 composerState 会校验 editorTextLength>0,不通过则照常抛
  // boss_chat_message_insert_failed,发送可靠性不受拟人化影响。
  const chars = Array.from(text);
  let inserted = false;
  // 标记编辑器是否可能已被某条降级路径写入(成功或半截失败)。Step 1 已全选,只要后续
  // 没有任何插入尝试动过编辑器,该全选选区仍有效,无需重复全选(也省一次 CDP 往返);
  // 一旦有路径动过,后续路径插入前必须重新全选,保证"替换而非追加"。
  let editorMaybeDirty = false;

  // ① 长文本按概率改用剪贴板粘贴(真人长消息常粘贴),失败静默落到下一档。
  if (!inserted && chars.length >= 60 && Math.random() < 0.55) {
    editorMaybeDirty = true;
    try {
      await pasteTextIntoChatEditor({ cdpClient, targetId, urlPrefix, text });
      inserted = true;
    } catch (_) {
      // 粘贴失败 → 落到拟人/整段插入
    }
  }

  // ② 拟人 composition 逐字输入(中文走输入法模拟)。
  if (!inserted && typeof cdpClient.dispatchHumanizedText === 'function') {
    try {
      // 上一档若动过编辑器,进入前重新全选替换其残留;否则沿用 Step 1 的全选。
      if (editorMaybeDirty) await focusAndSelectChatEditor({ cdpClient, targetId, urlPrefix });
      editorMaybeDirty = true;
      await cdpClient.dispatchHumanizedText({ targetId, urlPrefix, text });
      inserted = true;
    } catch (_) {
      // 拟人输入任一步失败/超时 → 回退整段插入,绝不让发送卡死
    }
  }

  // ③ 整段 Input.insertText(原行为,安全降级主力)。
  if (!inserted && typeof cdpClient.dispatchInsertText === 'function') {
    // 关键:拟人 composition 可能已 commit 半截文本并把光标折叠到末尾;若上一档动过
    // 编辑器,这里不重新全选就 insertText 会在半截后【追加】成损坏文本,务必先全选替换。
    if (editorMaybeDirty) await focusAndSelectChatEditor({ cdpClient, targetId, urlPrefix });
    await cdpClient.dispatchInsertText({ targetId, urlPrefix, text });
    inserted = true;
  }

  // ④ 最后兜底:页内 execCommand 插入(无 CDP Input 能力时)。
  if (!inserted) {
    const fallbackInsert = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
        if (!editor) return JSON.stringify({ ok: false, reason: 'boss_chat_editor_not_found' });
        if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
          editor.value = ${JSON.stringify(text)};
        } else {
          editor.textContent = '';
          document.execCommand('insertText', false, ${JSON.stringify(text)});
        }
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return JSON.stringify({ ok: true });
      })()`
    });
    if (!fallbackInsert?.ok) {
      throw new Error(fallbackInsert?.reason || 'boss_chat_editor_insert_failed');
    }
  }

  // 期望长度(UTF-16):正常插入后编辑器文本长度应与之相近;>2x 必是重复/损坏文本
  // (归一化差异远不到 2x),宁可判失败也绝不把损坏内容发给候选人。
  const expectedLen = text.length;
  let composerState = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    composerState = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
        const btn = document.querySelector('.conversation-editor .submit')
                 || document.querySelector('.submit-content .submit')
                 || document.querySelector('.conversation-operate .submit');
        if (!editor) return JSON.stringify({ ok: false, reason: 'boss_chat_editor_not_found' });
        const editorText = editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT'
          ? (editor.value || '')
          : (editor.textContent || '');
        return JSON.stringify({
          ok: true,
          editorTextLength: editorText.length,
          submitActive: Boolean(btn && btn.classList.contains('active')),
          submitVisible: Boolean(btn && btn.offsetParent !== null)
        });
      })()`
    });

    if (composerState?.ok
        && composerState.editorTextLength > 0
        && composerState.editorTextLength <= expectedLen * 2) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (!composerState?.ok
      || composerState.editorTextLength === 0
      || composerState.editorTextLength > expectedLen * 2) {
    throw new Error('boss_chat_message_insert_failed');
  }

  await randomDelay(300, 700);

  // Step 2: Send via click on send button (more reliable than Enter key)
  let sent = false;
  let method = 'all_methods_failed';
  try {
    const clickResult = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const btn = document.querySelector('.conversation-editor .submit')
                 || document.querySelector('.submit-content .submit')
                 || document.querySelector('.conversation-operate .submit');
        if (btn && btn.offsetParent !== null && btn.classList.contains('active')) {
          btn.click();
          return JSON.stringify({ clicked: true });
        }
        return JSON.stringify({ clicked: false });
      })()`
    });
    if (clickResult?.clicked) {
      sent = true;
      method = 'button_click';
    }
  } catch (_) {
    // button click failed, will try fallback
  }

  // Step 2b: Fallback — real mouse click on send button
  if (!sent) {
    try {
      await realClick({ cdpClient, targetId, urlPrefix, selector: '.conversation-editor .submit, .submit-content .submit, .conversation-operate .submit' });
      sent = true;
      method = 'real_click';
    } catch (_) {
      // real click also failed
    }
  }

  // Step 2c: Fallback — click by text "发送"
  if (!sent) {
    try {
      await realClickByText({ cdpClient, targetId, urlPrefix, text: '发送' });
      sent = true;
      method = 'text_click';
    } catch (_) {
      // text click also failed
    }
  }

  // Step 3: Last resort — Enter key
  if (!sent) {
    try {
      await cdpClient.dispatchKeyDown({ targetId, urlPrefix, key: 'Enter', code: 'Enter', keyCode: 13, type: 'rawKeyDown' });
      await cdpClient.dispatchKeyDown({ targetId, urlPrefix, key: 'Enter', code: 'Enter', keyCode: 13, type: 'char', text: '\n' });
      await cdpClient.dispatchKeyDown({ targetId, urlPrefix, key: 'Enter', code: 'Enter', keyCode: 13, type: 'keyUp' });
      sent = true;
      method = 'enter_key';
    } catch (_) {
      // Enter key dispatch failed
    }
  }

  if (!sent) {
    return { ok: true, sent: false, verified: false, textLength: text.length, method };
  }

  await randomDelay(600, 1_200);

  let editorCleared = false;
  let messageAppeared = false;

  for (let attempt = 0; attempt < 12; attempt++) {
    const postCheck = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
        const btn = document.querySelector('.conversation-editor .submit')
                 || document.querySelector('.submit-content .submit')
                 || document.querySelector('.conversation-operate .submit');
        if (!editor) return JSON.stringify({ ok: false, reason: 'boss_chat_editor_not_found' });
        const editorText = editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT'
          ? (editor.value || '')
          : (editor.textContent || '');
        return JSON.stringify({
          ok: true,
          len: editorText.length,
          submitActive: Boolean(btn && btn.classList.contains('active'))
        });
      })()`
    });

    editorCleared = postCheck?.ok && postCheck?.len === 0 && postCheck?.submitActive === false;

    try {
      const afterState = await readOpenThreadMessages({
        cdpClient,
        targetId,
        urlPrefix,
        limit: 20
      });
      const afterMessages = Array.isArray(afterState?.messages) ? afterState.messages : [];
      messageAppeared = didOpenThreadSendMessage({
        beforeMessages,
        afterMessages,
        text
      });
    } catch (_) {
      // best-effort verification only
    }

    if (messageAppeared) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return {
    ok: true,
    sent: true,
    verified: messageAppeared,
    editorCleared,
    textLength: text.length,
    method: messageAppeared ? method : `${method}_unverified`
  };
}

async function sendChatImage({
  cdpClient,
  targetId,
  urlPrefix,
  imagePath,
  mimeType = 'image/png'
} = {}) {
  if (!imagePath) {
    throw new Error('boss_chat_image_path_required');
  }
  const buffer = await fs.readFile(imagePath);
  const base64 = buffer.toString('base64');
  const normalizedMimeType = String(mimeType || 'image/png').split(';')[0].trim().toLowerCase();

  let beforeMessages = [];
  try {
    const beforeState = await readOpenThreadMessages({
      cdpClient,
      targetId,
      urlPrefix,
      limit: 20
    });
    beforeMessages = Array.isArray(beforeState?.messages) ? beforeState.messages : [];
  } catch (_) {
    // best-effort verification only
  }

  const focusResult = await evaluateJson({
    cdpClient, targetId, urlPrefix,
    expression: `(() => {
      const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
      if (!editor || editor.offsetParent === null) return JSON.stringify({ ok: false, reason: 'boss_chat_editor_not_found' });
      editor.focus();
      return JSON.stringify({ ok: true });
    })()`
  });
  if (!focusResult?.ok) {
    throw new Error(focusResult?.reason || 'boss_chat_editor_not_found');
  }

  try {
    await cdpClient.sendCommand({
      targetId,
      urlPrefix,
      method: 'Browser.grantPermissions',
      params: {
        origin: 'https://www.zhipin.com',
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
      }
    });
  } catch (_) {
    // Some CDP targets do not allow Browser.grantPermissions here; the page
    // may still already have clipboard permission in the logged-in browser.
  }

  const clipboardResult = await evaluateJson({
    cdpClient, targetId, urlPrefix,
    expression: `(async () => {
      try {
        if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
          return JSON.stringify({ ok: false, reason: 'clipboard_api_unavailable' });
        }
        const binary = atob(${JSON.stringify(base64)});
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const blob = new Blob([bytes], { type: ${JSON.stringify(normalizedMimeType)} });
        await navigator.clipboard.write([new ClipboardItem({ [${JSON.stringify(normalizedMimeType)}]: blob })]);
        return JSON.stringify({ ok: true, bytes: bytes.length, mimeType: ${JSON.stringify(normalizedMimeType)} });
      } catch (error) {
        return JSON.stringify({ ok: false, reason: error.message || String(error) });
      }
    })()`
  });
  if (!clipboardResult?.ok) {
    return {
      ok: true,
      sent: false,
      clickedSend: false,
      verified: false,
      messageType: 'image',
      method: 'clipboard_paste_send',
      reason: clipboardResult?.reason || 'clipboard_write_failed',
      evidence: { clipboard: clipboardResult || null }
    };
  }

  await cdpClient.sendCommand({
    targetId,
    urlPrefix,
    method: 'Input.dispatchKeyEvent',
    params: {
      type: 'rawKeyDown',
      key: 'v',
      code: 'KeyV',
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: 86,
      modifiers: 2,
      commands: ['Paste']
    }
  });
  await cdpClient.sendCommand({
    targetId,
    urlPrefix,
    method: 'Input.dispatchKeyEvent',
    params: {
      type: 'keyUp',
      key: 'v',
      code: 'KeyV',
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: 86,
      modifiers: 2
    }
  });

  let pasteReady = false;
  let pasteState = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    pasteState = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
        const btn = document.querySelector('.conversation-editor .submit')
                 || document.querySelector('.submit-content .submit')
                 || document.querySelector('.conversation-operate .submit');
        const hasImage = Boolean(editor && (editor.querySelector('img') || editor.querySelector('[class*="image"], [class*="upload"], [class*="pic"]')) );
        return JSON.stringify({
          ok: Boolean(editor),
          hasImage,
          submitActive: Boolean(btn && btn.classList.contains('active')),
          submitVisible: Boolean(btn && btn.offsetParent !== null)
        });
      })()`
    });
    if (pasteState?.hasImage || pasteState?.submitActive) {
      pasteReady = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  if (!pasteReady) {
    return {
      ok: true,
      sent: false,
      clickedSend: false,
      verified: false,
      messageType: 'image',
      method: 'clipboard_paste_send',
      reason: 'image_paste_not_detected',
      evidence: { clipboard: clipboardResult, pasteState }
    };
  }

  let clickedSend = false;
  let clickMethod = 'all_methods_failed';
  try {
    const clickResult = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const btn = document.querySelector('.conversation-editor .submit')
                 || document.querySelector('.submit-content .submit')
                 || document.querySelector('.conversation-operate .submit');
        if (btn && btn.offsetParent !== null && btn.classList.contains('active')) {
          btn.click();
          return JSON.stringify({ clicked: true });
        }
        return JSON.stringify({ clicked: false });
      })()`
    });
    if (clickResult?.clicked) {
      clickedSend = true;
      clickMethod = 'button_click';
    }
  } catch (_) {
    // fallback below
  }
  if (!clickedSend) {
    try {
      await realClick({ cdpClient, targetId, urlPrefix, selector: '.conversation-editor .submit, .submit-content .submit, .conversation-operate .submit' });
      clickedSend = true;
      clickMethod = 'real_click';
    } catch (_) {
      // fallback below
    }
  }
  if (!clickedSend) {
    return {
      ok: true,
      sent: false,
      clickedSend: false,
      verified: false,
      messageType: 'image',
      method: 'clipboard_paste_send',
      reason: 'send_button_not_clicked',
      evidence: { clipboard: clipboardResult, pasteState }
    };
  }

  await randomDelay(600, 1_200);

  let verified = false;
  let editorCleared = false;
  let afterMessagesCount = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const postCheck = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const editor = document.querySelector('.boss-chat-editor-input[contenteditable="true"], .boss-chat-editor-input, .chat-editor [contenteditable="true"], .chat-input [contenteditable="true"], .message-editor [contenteditable="true"], .chat-conversation [contenteditable="true"], [contenteditable="true"], textarea');
        const btn = document.querySelector('.conversation-editor .submit')
                 || document.querySelector('.submit-content .submit')
                 || document.querySelector('.conversation-operate .submit');
        const text = editor && (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') ? (editor.value || '') : (editor?.textContent || '');
        const hasImage = Boolean(editor && (editor.querySelector('img') || editor.querySelector('[class*="image"], [class*="upload"], [class*="pic"]')) );
        return JSON.stringify({ ok: Boolean(editor), len: text.length, hasImage, submitActive: Boolean(btn && btn.classList.contains('active')) });
      })()`
    });
    editorCleared = postCheck?.ok && postCheck.len === 0 && postCheck.hasImage === false && postCheck.submitActive === false;
    try {
      const afterState = await readOpenThreadMessages({ cdpClient, targetId, urlPrefix, limit: 20 });
      const afterMessages = Array.isArray(afterState?.messages) ? afterState.messages : [];
      afterMessagesCount = afterMessages.length;
      verified = afterMessages.length > beforeMessages.length;
    } catch (_) {
      // A cleared editor is useful evidence that the click may have submitted,
      // but it is not proof that BOSS accepted an outbound image message.
      // The service layer records clicked-but-unverified sends as
      // unknown_after_click to avoid duplicate automatic retries.
      verified = false;
    }
    if (verified) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  return {
    ok: true,
    sent: true,
    clickedSend: true,
    verified,
    messageType: 'image',
    method: 'clipboard_paste_send',
    evidence: {
      clipboard: clipboardResult,
      pasteReady,
      clickMethod,
      editorCleared,
      beforeMessagesCount: beforeMessages.length,
      afterMessagesCount
    }
  };
}

function normalizeChatMessageText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function didOpenThreadSendMessage({ beforeMessages = [], afterMessages = [], text }) {
  const expected = normalizeChatMessageText(text);
  if (!expected || !Array.isArray(afterMessages) || afterMessages.length === 0) {
    return false;
  }

  const beforeMatches = beforeMessages.filter((message) =>
    message?.from === 'me' && normalizeChatMessageText(message?.text) === expected
  ).length;
  const afterMatches = afterMessages.filter((message) =>
    message?.from === 'me' && normalizeChatMessageText(message?.text) === expected
  ).length;

  return afterMatches > beforeMatches;
}

async function readOpenThreadMessages({
  cdpClient,
  targetId,
  urlPrefix,
  limit = 20
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildReadOpenThreadMessagesExpression({ limit })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_read_messages_failed');
  }

  return result;
}

function buildReadOpenThreadMessagesExpression({ limit }) {
  return `(() => {
    try {
      const msgList = document.querySelector('.chat-message-list, .conversation-message, .message-list');
      if (!msgList) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_message_list_not_found' });
      }

      const items = Array.from(msgList.querySelectorAll('.item-myself, .item-friend'));
      const messages = items.slice(-${limit}).map((item) => {
        const isSelf = item.classList.contains('item-myself');
        const textSpan = item.querySelector('.text span');
        const textDiv = item.querySelector('.text');
        const rawText = (textSpan?.textContent || '').replace(/\\s+/g, ' ').trim()
          || (textDiv?.textContent || '').trim();
        let readStatus = '';
        if (isSelf && rawText) {
          const statusMatch = rawText.match(/(已读|送达|未读)/);
          if (statusMatch) readStatus = statusMatch[1];
        }
        const text = rawText.replace(/(送达|已读|未读)/g, '').replace(/\\s+/g, ' ').trim();
        const parentItem = item.closest('.message-item') || item;
        const timeEl = parentItem.querySelector('.message-time .time, .time');
        const time = (timeEl?.textContent || '').trim();
        const keyNodes = [item, parentItem];
        const keyAttrs = ['data-mid', 'data-message-id', 'data-msgid', 'data-id', 'data-key'];
        let domKey = '';
        for (const node of keyNodes) {
          if (!node || domKey) continue;
          for (const attr of keyAttrs) {
            const value = node.getAttribute && node.getAttribute(attr);
            if (value) {
              domKey = String(value).trim();
              break;
            }
          }
        }
        return {
          from: isSelf ? 'me' : 'other',
          text,
          time,
          type: 'text',
          domKey,
          readStatus: readStatus || undefined
        };
      }).filter((m) => m.text.length > 0);

      return JSON.stringify({
        ok: true,
        messages,
        total: messages.length
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_read_messages_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildChatDialogUnfitButtonExpression() {
  // chat 不在 iframe，直接在 main document 查。实地验证（127.0.0.1:9223 BOSS 真实
  // 页面）DOM 结构：.toolbar-box .toolbar-box-right .operate-exchange-right
  // .not-fit-wrap .operate-icon-item .operate-btn → SPAN "不合适"。
  //
  // 关键陷阱：.more-label > li 下拉菜单里也有"不合适"文字，rect 是 0×0×0×0 不可见，
  // 必须用 offsetWidth/offsetHeight + getBoundingClientRect width/height 双校验剔除，
  // 否则会派发到 (0,0) 误点。
  //
  // selector 链按特异性递减（优先匹配最具体的）：
  //   1. '.toolbar-box .not-fit-wrap .operate-btn'  - 主选择器，限定 toolbar 上下文
  //   2. '.not-fit-wrap .operate-btn'                - 次选，去掉 toolbar 限定
  //   3. '.not-fit-wrap'                             - 兜底，整个 wrap 也可点
  //   4. 文案兜底 '.toolbar-box' 内 textContent === '不合适'  - 防 BOSS 改 class
  //   5. 旧的 .btn-quxiao / .btn-text 文案兜底（chat shell 不该命中，最后兜底）
  return `(() => {
    try {
      function isVisible(el) {
        if (!el) return false;
        if (!(el.offsetWidth > 0 && el.offsetHeight > 0)) return false;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        return true;
      }
      const candidates = [
        { sel: '.toolbar-box .not-fit-wrap .operate-btn', label: '.toolbar-box .not-fit-wrap .operate-btn' },
        { sel: '.not-fit-wrap .operate-btn', label: '.not-fit-wrap .operate-btn' },
        { sel: '.not-fit-wrap', label: '.not-fit-wrap' }
      ];
      for (const c of candidates) {
        const nodes = document.querySelectorAll(c.sel);
        for (const el of nodes) {
          if (!isVisible(el)) continue;
          const rect = el.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            matchedSelector: c.label,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
          });
        }
      }
      // Fallback A: 文案匹配 "不合适"，但必须落在 .toolbar-box 内（避免选到
      // .more-label 下拉里的隐藏 li，那个 rect 是 0×0）
      const toolbarTextNodes = Array.from(document.querySelectorAll('.toolbar-box *'));
      const toolbarHit = toolbarTextNodes.find((el) => {
        const t = (el.textContent || '').trim();
        return t === '不合适' && isVisible(el) && el.closest('.toolbar-box');
      });
      if (toolbarHit) {
        const target = toolbarHit.closest('.not-fit-wrap') || toolbarHit.closest('.operate-btn') || toolbarHit;
        const rect = target.getBoundingClientRect();
        return JSON.stringify({
          ok: true,
          matchedSelector: '.toolbar-box *:contains("不合适")',
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        });
      }
      // Fallback B（最低优先级，旧 chat shell 兜底；新 toolbar 不会命中）
      const legacyCandidates = [
        { sel: '.dialog-footer .btn-quxiao', label: '.dialog-footer .btn-quxiao' },
        { sel: '.btn-quxiao', label: '.btn-quxiao' }
      ];
      for (const c of legacyCandidates) {
        const el = document.querySelector(c.sel);
        if (isVisible(el)) {
          const rect = el.getBoundingClientRect();
          return JSON.stringify({
            ok: true,
            matchedSelector: c.label,
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
          });
        }
      }
      const textEls = Array.from(document.querySelectorAll('.btn-text'));
      const legacyHit = textEls.find((el) => {
        const t = (el.textContent || '').trim();
        return t === '不合适' && isVisible(el);
      });
      if (legacyHit) {
        const target = legacyHit.closest('.btn-quxiao') || legacyHit.parentElement || legacyHit;
        const rect = target.getBoundingClientRect();
        return JSON.stringify({
          ok: true,
          matchedSelector: '.btn-text:contains("不合适")',
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2
        });
      }
      return JSON.stringify({ ok: false, reason: 'no_unfit_button_found' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'chat_unfit_locate_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function scrollChatList({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildScrollChatListExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_list_scroll_failed');
  }

  return result;
}

function buildScrollChatListExpression() {
  return `(() => {
    try {
      const container = document.querySelector('.user-list.b-scroll-stable')
        || document.querySelector('.user-list')
        || document.querySelector('.geek-list');
      if (!container) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_list_container_not_found' });
      }

      // BOSS uses a Vue virtual list with overflow:hidden — need to dispatch
      // wheel events so the virtual list component processes the scroll internally
      const randomInt = (min, max) => {
        const lo = Math.ceil(min);
        const hi = Math.floor(max);
        return lo + Math.floor(Math.max(0, Math.min(0.999999, Math.random())) * (hi - lo + 1));
      };
      const scrollAmount = randomInt(360, 760);
      const evt = new WheelEvent('wheel', {
        deltaY: scrollAmount,
        bubbles: true,
        cancelable: true
      });
      container.dispatchEvent(evt);

      return JSON.stringify({
        ok: true,
        scrolled: true,
        method: 'wheel_event',
        scrollAmount
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_list_scroll_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectFullChatDataSources({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildInspectFullChatDataSourcesExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_datasources_unavailable');
  }

  return result;
}

function buildInspectFullChatDataSourcesExpression() {
  return `(() => {
    try {
      const userList = document.querySelector('.user-list');
      const vl = userList?.__vue__;
      const sources = vl?.$props?.dataSources;

      if (!Array.isArray(sources) || sources.length === 0) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_datasources_empty' });
      }

      const threads = sources.map((s, i) => ({
        index: i,
        encryptUid: s.encryptUid || '',
        uniqueId: s.uniqueId || '',
        name: s.friendName || s.name || '',
        jobName: s.jobName || '',
        // 实拍 BOSS 沟通页 dataSources 稳定提供 encryptJobId（值即我们 jobs.boss_encrypt_job_id）。
        // inbox_drain 模式靠这个字段把跨 job 的未读 thread 路由到正确的 jobContext，
        // 避免再切 BOSS 的 per-job filter。兜底读 jobId/encryptId/encJobId 是历史命名容错。
        encryptJobId: s.encryptJobId || s.jobId || s.encryptId || s.encJobId || '',
        lastTs: s.lastTS || s.lastTs || s.updateTime || 0,
        unreadCount: s.newMsgCount || s.unreadCount || 0
      }));

      const range = vl?.$data?.range || {};

      return JSON.stringify({
        ok: true,
        total: sources.length,
        renderedRange: { start: range.start || 0, end: range.end || 0 },
        threads
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_datasources_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function scrollChatListToUid({
  cdpClient,
  targetId,
  urlPrefix,
  encryptUid
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildScrollChatListToUidExpression({ encryptUid })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_scroll_to_uid_failed');
  }

  return result;
}

function buildScrollChatListToUidExpression({ encryptUid }) {
  return `(() => {
    try {
      const userList = document.querySelector('.user-list');
      const vl = userList?.__vue__;
      const sources = vl?.$props?.dataSources;

      if (!Array.isArray(sources) || !vl) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_virtual_list_not_found' });
      }

      const targetUid = ${JSON.stringify(encryptUid || '')};
      const idx = sources.findIndex(s => s.encryptUid === targetUid);
      if (idx < 0) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_uid_not_in_datasources' });
      }

      const randomInt = (min, max) => {
        const lo = Math.ceil(min);
        const hi = Math.floor(max);
        return lo + Math.floor(Math.max(0, Math.min(0.999999, Math.random())) * (hi - lo + 1));
      };
      const dispatchWheel = (deltaY) => {
        const evt = new WheelEvent('wheel', {
          deltaY,
          bubbles: true,
          cancelable: true
        });
        userList.dispatchEvent(evt);
      };
      const settle = () => {
        const delta = randomInt(-45, 75);
        if (Math.abs(delta) >= 20) dispatchWheel(delta);
        return delta;
      };

      // Use the virtual list's scrollToIndex if available; keep the exact
      // positioning for reliability, then add a tiny bounded wheel settle so
      // repeated UID jumps do not look like identical programmatic teleports.
      if (typeof vl.scrollToIndex === 'function') {
        vl.scrollToIndex(idx);
        const settleDelta = settle();
        return JSON.stringify({ ok: true, method: 'scrollToIndex', index: idx, settleDelta });
      }

      // Fallback: compute the scroll offset and set it
      const estimateSize = vl.$props?.estimateSize || 78;
      const offset = idx * estimateSize;
      if (typeof vl.scrollToOffset === 'function') {
        vl.scrollToOffset(offset);
        const settleDelta = settle();
        return JSON.stringify({ ok: true, method: 'scrollToOffset', index: idx, offset, settleDelta });
      }

      // Last resort: dispatch bounded wheel events instead of one exact delta.
      const container = userList;
      const currentStart = vl.$data?.range?.start || 0;
      const delta = (idx - currentStart) * estimateSize;
      let remaining = delta;
      let dispatched = 0;
      if (Math.abs(delta) > 10) {
        while (Math.abs(remaining) > 10 && dispatched < 4) {
          const direction = remaining > 0 ? 1 : -1;
          const magnitude = Math.min(Math.abs(remaining), randomInt(360, 760));
          const stepDelta = direction * magnitude;
          const evt = new WheelEvent('wheel', {
            deltaY: stepDelta,
            bubbles: true,
            cancelable: true
          });
          container.dispatchEvent(evt);
          remaining -= stepDelta;
          dispatched += 1;
        }
      }

      return JSON.stringify({ ok: true, method: 'wheel_fallback', index: idx, delta, dispatched });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_scroll_to_uid_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

module.exports = {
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
};
