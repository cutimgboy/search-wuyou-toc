const fs = require('node:fs/promises');

const { getNativeAutomationClient } = require('./native-automation-client');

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
const { THIRD_PARTY_TOOL_WARNING_PROBE_SNIPPET } = require('./boss-commands-auth-probe');

async function openChatThread({
  cdpClient,
  targetId,
  urlPrefix,
  uid,
  friendName,
  jobName,
  lastTime,
  lastMessage,
  random = Math.random
} = {}) {
  let lastState = null;
  let lastReason = '';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const target = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildOpenChatThreadExpression({ uid, friendName, jobName, lastTime, lastMessage })
    });

    if (!target?.ok) {
      throw new Error(target?.reason || 'boss_chat_thread_open_failed');
    }

    const point = jitterPointInsideRect({
      x: target.clickX ?? target.x,
      y: target.clickY ?? target.y,
      width: target.clickWidth ?? target.width,
      height: target.clickHeight ?? target.height,
      random
    });
    await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: point.x, toY: point.y });
    await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: point.x, y: point.y });
    await randomDelay(attempt === 0 ? 650 : 900, attempt === 0 ? 1400 : 1900);

    try {
      lastState = await inspectChatThreadState({ cdpClient, targetId, urlPrefix });
    } catch (error) {
      lastState = null;
      lastReason = error?.message || String(error);
    }

    const activeUid = lastState?.encryptUid || lastState?.activeUid || '';
    if (lastState?.threadOpen && (!uid || activeUid === uid)) {
      return {
        ok: true,
        uid: uid || activeUid,
        opened: true,
        verified: true,
        clickMode: 'cdp_mouse',
        attempt: attempt + 1,
        rowName: target.name || '',
        dataId: target.dataId || '',
        x: point.x,
        y: point.y
      };
    }

    lastReason = lastState?.threadOpen
      ? `uid_mismatch:${activeUid || 'empty'}`
      : (lastReason || 'thread_not_open');
  }

  throw new Error(`boss_chat_thread_not_open_after_click:${lastReason || 'unknown'}`);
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
      const targetJobName = ${JSON.stringify(jobName || '')}.replace(/\\s+/g, ' ').trim();
      const targetLastTime = ${JSON.stringify(lastTime || '')};
      const targetLastMessage = ${JSON.stringify(lastMessage || '')};
      const normalizeText = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const normalizeRect = (rect, node) => {
        const x = Number(rect?.x ?? rect?.left ?? 0);
        const y = Number(rect?.y ?? rect?.top ?? 0);
        const width = Number(rect?.width ?? node?.offsetWidth ?? 0);
        const height = Number(rect?.height ?? node?.offsetHeight ?? 0);
        return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
      };
      const isVisible = (node) => {
        if (!node) return false;
        const rect = normalizeRect(node.getBoundingClientRect?.(), node);
        return rect.width > 20 && rect.height > 16;
      };
      const resolveClickRect = (node) => {
        const rect = normalizeRect(node.getBoundingClientRect?.(), node);
        const leftInset = Math.min(82, Math.max(42, rect.width * 0.14));
        const rightInset = Math.min(96, Math.max(58, rect.width * 0.22));
        const topInset = Math.min(18, Math.max(8, rect.height * 0.18));
        const bottomInset = Math.min(18, Math.max(8, rect.height * 0.18));
        let left = rect.left + leftInset;
        let right = rect.right - rightInset;
        let top = rect.top + topInset;
        let bottom = rect.bottom - bottomInset;
        if (!(right - left > 24)) {
          left = rect.left + Math.min(24, rect.width * 0.2);
          right = rect.right - Math.min(24, rect.width * 0.2);
        }
        if (!(bottom - top > 12)) {
          top = rect.top + Math.min(8, rect.height * 0.2);
          bottom = rect.bottom - Math.min(8, rect.height * 0.2);
        }
        return {
          x: (left + right) / 2,
          y: (top + bottom) / 2,
          width: Math.max(8, right - left),
          height: Math.max(8, bottom - top),
          row: rect
        };
      };
      const rows = Array.from(document.querySelectorAll('.geek-item, .user-item, .dialog-item, .chat-item')).filter(isVisible);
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

      const clickRect = resolveClickRect(row);
      const nameEl = row.querySelector?.('.geek-name, .name');

      return JSON.stringify({
        ok: true,
        uid: targetUid,
        opened: false,
        clickX: clickRect.x,
        clickY: clickRect.y,
        clickWidth: clickRect.width,
        clickHeight: clickRect.height,
        rowRect: clickRect.row,
        name: (nameEl?.textContent || '').trim(),
        dataId: row.getAttribute('data-id') || row.id || ''
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_thread_open_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildChatThreadStateExpression() {
  return `(() => {
    try {
      const active = document.querySelector([
        '.geek-item.selected',
        '.geek-item.active',
        '.geek-item.is-active',
        '.geek-item[class*="active"]',
        '.geek-item[class*="selected"]',
        '.user-item.active',
        '.dialog-item.active',
        '.chat-item.active'
      ].join(', '));
      const threadPane = document.querySelector([
        '.chat-conversation',
        '.conversation-box',
        '.chat-message-list',
        '.conversation-message',
        '.message-list',
        '.conversation-content',
        '.chat-main'
      ].join(', '));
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

      const readRightPaneJob = () => {
        const normalizeText = (value) => String(value || '').replace(/\s+/g, ' ').trim();
        let name = '';
        let encryptJobId = '';
        let jobId = '';

        const messageListVue = threadPane?.querySelector?.('.conversation-message')?.__vue__;
        const messageGeek = messageListVue?.$data?.geek || {};
        if (messageGeek && typeof messageGeek === 'object') {
          name = normalizeText(messageGeek.jobName || messageGeek.positionName || '');
          encryptJobId = String(messageGeek.encryptJobId || messageGeek.encryptId || messageGeek.encJobId || '').trim();
          jobId = String(messageGeek.jobId || '').trim();
        }

        const jobContentVue = threadPane?.querySelector?.('.job-content')?.__vue__;
        const currentData = jobContentVue?.$props?.currentData || jobContentVue?.$data?.currentData || {};
        if (currentData && typeof currentData === 'object') {
          if (!name) name = normalizeText(currentData.toPosition || currentData.positionName || currentData.jobName || '');
          if (!encryptJobId) encryptJobId = String(currentData.toPositionId || currentData.encryptJobId || currentData.encryptId || currentData.encJobId || '').trim();
          if (!jobId) jobId = String(currentData.jobId || currentData.positionId || '').trim();
        }

        if (!name) {
          name = normalizeText(threadPane?.querySelector?.('.position-content .position-name, .position-name')?.textContent || '');
        }

        const resumeNodes = Array.from(threadPane?.querySelectorAll?.('.item-resume, .message-item') || []);
        for (const node of resumeNodes) {
          const message = node.__vue__?.$props?.message || node.__vue__?.$data?.message || null;
          const resume = message?.resume || message?.body?.resume || null;
          if (!resume || typeof resume !== 'object') continue;
          if (!jobId) jobId = String(resume.jobId || '').trim();
          if (!name) name = normalizeText(resume.positionCategory || message?.text || resume.bottomText || '');
          if (name && jobId) break;
        }

        return { name, encryptJobId, jobId };
      };
      const rightPaneJob = readRightPaneJob();

      const domUid = active?.getAttribute('data-uid') || active?.getAttribute('data-encrypt-uid') || active?.dataset?.uid || active?.dataset?.encryptUid || '';
      const fallbackId = active?.getAttribute('data-id') || active?.id?.replace(/^_/, '') || '';
      const fallbackPlainUid = /^\d+(?:-\d+)?$/.test(fallbackId) ? fallbackId.split('-')[0] : '';
      const paneIdentityUid = vueEncryptUid || domUid || '';
      const threadOpen = Boolean(threadPane) && (Boolean(active) || Boolean(paneIdentityUid));

      return JSON.stringify({
        ok: true,
        threadOpen,
        activeUid: vueEncryptUid || domUid || fallbackId,
        encryptUid: vueEncryptUid || domUid || '',
        uid: vueUid || fallbackPlainUid || '',
        threadId: fallbackId,
        activeThread: active ? {
          name: (active.querySelector('.geek-name, .name')?.textContent || '').trim(),
          jobName: (active.querySelector('.source-job, .job-name')?.textContent || '').trim(),
          lastTime: (active.querySelector('.time, .time-shadow')?.textContent || '').trim()
        } : null,
        communicatedJobName: rightPaneJob.name || '',
        communicatedEncryptJobId: rightPaneJob.encryptJobId || '',
        communicatedJobId: rightPaneJob.jobId || '',
        job: {
          name: rightPaneJob.name || '',
          encryptJobId: rightPaneJob.encryptJobId || '',
          jobId: rightPaneJob.jobId || ''
        },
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
  jobId = null,
  maxRetries = 5,
  retryInterval = 1_500
} = {}) {
  let result;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    result = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildSelectChatJobFilterExpression({ jobName, jobId })
    });

    if (result?.ok) break;

    if ((result?.reason === 'boss_chat_job_dropdown_not_found' || result?.reason === 'boss_chat_job_not_in_filter') && attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, retryInterval));
      continue;
    }

    const reason = result?.reason || 'boss_chat_job_filter_failed';
    const details = result?.diagnostic ? { ...result.diagnostic } : {};
    if (Array.isArray(result?.available)) details.available = result.available;
    if (result?.target) details.target = result.target;
    const hasDetails = Object.keys(details).length > 0;
    const message = hasDetails ? `${reason}|details=${JSON.stringify(details)}` : reason;
    const err = new Error(message);
    if (hasDetails) err.details = details;
    throw err;
  }

  await randomDelay(500, 1_200);
  return result;
}

function buildSelectChatJobFilterExpression({ jobName, jobId = null }) {
  return `(async () => {
    try {
      const chatTopJob = document.querySelector('.chat-top-job');
      if (!chatTopJob) {
        const onLogin = !!document.querySelector('.sign-form, .btn-login, [data-ka*="login"], .login-page, #wrap-login, .login-wrap, .login-dialog');
        const path = (location.pathname || '') + ' ' + (document.title || '');
        const onSafe = /safe|verify|captcha|risk|滑块|验证/i.test(path);
        const bodyText = document.body && document.body.innerText || '';
        const bodySample = bodyText.replace(/\\s+/g, ' ').trim().slice(0, 240);
        const onThirdPartyToolWarning = ${THIRD_PARTY_TOOL_WARNING_PROBE_SNIPPET};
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
            onThirdPartyToolWarning,
            chatShell: chatShellHints,
            bodySample
          }
        });
      }

      const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const itemValue = (li) => String(li?.getAttribute?.('value') || li?.dataset?.value || '').trim();
      const targetJobName = normalizeText(${JSON.stringify(jobName || '')});
      const targetEncryptJobId = String(${JSON.stringify(jobId || '')} || '').trim();

      let chatJobMap = [];
      if (targetEncryptJobId) {
        try {
          const response = await fetch('/wapi/zpjob/job/chatted/jobList', { credentials: 'include' });
          const data = await response.json();
          const rows = Array.isArray(data?.zpData)
            ? data.zpData
            : Array.isArray(data?.zpData?.data)
              ? data.zpData.data
              : [];
          chatJobMap = rows.map((row) => ({
            chatJobId: String(row.jobId || row.id || row.value || '').trim(),
            encryptJobId: String(row.encryptJobId || row.encryptId || row.encJobId || '').trim(),
            text: normalizeText(row.jobName || row.name || row.text || row.label || '')
          })).filter((row) => row.chatJobId || row.encryptJobId || row.text);
        } catch (e) {
          chatJobMap = [];
        }
      }

      const targetChatJob = targetEncryptJobId
        ? chatJobMap.find((row) => row.encryptJobId && row.encryptJobId === targetEncryptJobId)
        : null;
      const targetChatJobId = targetChatJob?.chatJobId || '';

      const label = chatTopJob.querySelector('.ui-dropmenu-label');
      if (label) label.click();

      // Poll for dropdown items to render (up to 2s after click)
      let items = [];
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 200));
        items = Array.from(chatTopJob.querySelectorAll('.ui-dropmenu-list li'));
        if (items.length > 0) break;
      }

      const inventory = items.map((li) => {
        const value = itemValue(li);
        const mapped = chatJobMap.find((row) => row.chatJobId && row.chatJobId === value) || null;
        return {
          li,
          text: normalizeText(li.textContent),
          value,
          encryptJobId: mapped?.encryptJobId || ''
        };
      });
      const available = inventory.map((row) => ({
        text: row.text.slice(0, 60),
        value: row.value || null,
        encryptJobId: row.encryptJobId || null
      }));

      let matchRow = null;
      let matchedBy = '';
      if (targetChatJobId) {
        matchRow = inventory.find((row) => row.value && row.value === targetChatJobId) || null;
        if (matchRow) matchedBy = 'chatJobId';
      }
      if (!matchRow && targetEncryptJobId) {
        matchRow = inventory.find((row) => row.value === targetEncryptJobId || row.encryptJobId === targetEncryptJobId) || null;
        if (matchRow) matchedBy = 'encryptJobId';
      }
      if (!matchRow && targetJobName) {
        matchRow = inventory.find((row) => row.text.includes(targetJobName)) || null;
        if (matchRow) matchedBy = 'jobName';
      }

      if (!matchRow) {
        return JSON.stringify({
          ok: false,
          reason: 'boss_chat_job_not_in_filter',
          target: { jobName: targetJobName || null, encryptJobId: targetEncryptJobId || null, chatJobId: targetChatJobId || null },
          available
        });
      }

      const match = matchRow.li;
      match.click();

      let verified = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const currentLabel = normalizeText(label?.textContent || chatTopJob.querySelector('.ui-dropmenu-label')?.textContent || '');
        const selectedItem = Array.from(chatTopJob.querySelectorAll('.ui-dropmenu-list li')).find((li) => {
          const cls = li.className || '';
          if (!/active|curr|selected/.test(cls)) return false;
          const value = itemValue(li);
          const text = normalizeText(li.textContent);
          return (matchRow.value && value === matchRow.value)
            || (targetChatJobId && value === targetChatJobId)
            || (targetJobName && text.includes(targetJobName));
        });
        if (selectedItem || (targetJobName && currentLabel.includes(targetJobName)) || (matchRow.text && currentLabel.includes(matchRow.text))) {
          verified = true;
          break;
        }
      }

      if (!verified) {
        return JSON.stringify({
          ok: false,
          reason: 'boss_chat_job_filter_unverified',
          selected: matchRow.text.slice(0, 60),
          selectedValue: matchRow.value || null,
          selectedEncryptJobId: matchRow.encryptJobId || null,
          matchedBy,
          label: normalizeText(label?.textContent || '').slice(0, 80)
        });
      }

      return JSON.stringify({
        ok: true,
        selected: matchRow.text.slice(0, 60),
        selectedValue: matchRow.value || null,
        selectedEncryptJobId: matchRow.encryptJobId || null,
        matchedBy,
        verified: true
      });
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
      // BOSS 沟通页是异步 hydrate 的 SPA。URL/readyState 已就绪时筛选栏仍可能晚约 4s
      // 挂载，不能把首次 querySelector 的空结果直接当成页面结构变化。
      const deadline = Date.now() + 8_000;
      let filterLeft = null;
      let unreadSpan = null;
      while (Date.now() < deadline) {
        filterLeft = document.querySelector('.chat-message-filter-left');
        if (filterLeft) {
          const spans = Array.from(filterLeft.querySelectorAll('span'));
          unreadSpan = spans.find((s) => (s.textContent || '').trim() === '未读') || null;
          if (unreadSpan) break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!filterLeft) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_filter_area_not_found' });
      }
      if (!unreadSpan) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_unread_tab_not_found' });
      }

      if (unreadSpan.classList.contains('active')) {
        return JSON.stringify({ ok: true, alreadyActive: true });
      }

      unreadSpan.click();
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const activeUnreadSpan = Array.from(document.querySelectorAll('.chat-message-filter-left span'))
          .find((s) => (s.textContent || '').trim() === '未读');
        if (activeUnreadSpan?.classList.contains('active')) {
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
      // 强刷后的 BOSS 沟通页会先完成 document.readyState，再异步挂载筛选栏。
      // 等真实 DOM 条件成立，不用固定 sleep 猜 SPA hydrate 时长。
      const deadline = Date.now() + 8_000;
      let filterLeft = null;
      let allSpan = null;
      while (Date.now() < deadline) {
        filterLeft = document.querySelector('.chat-message-filter-left');
        if (filterLeft) {
          const spans = Array.from(filterLeft.querySelectorAll('span'));
          allSpan = spans.find((s) => (s.textContent || '').trim() === '全部') || null;
          if (allSpan) break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!filterLeft) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_filter_area_not_found' });
      }
      if (!allSpan) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_all_tab_not_found' });
      }

      if (allSpan.classList.contains('active')) {
        return JSON.stringify({ ok: true, alreadyActive: true });
      }

      allSpan.click();
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const activeAllSpan = Array.from(document.querySelectorAll('.chat-message-filter-left span'))
          .find((s) => (s.textContent || '').trim() === '全部');
        if (activeAllSpan?.classList.contains('active')) {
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
        const unreadEl = row.querySelector('.unread, .unread-count, [class*="unread"], .badge-count, [class*="badge-count"]');
        const unreadText = (unreadEl?.textContent || '').replace(/\s+/g, '').trim();
        const domUid = row.getAttribute('data-uid') || row.getAttribute('data-encrypt-uid') || row.dataset?.uid || row.dataset?.encryptUid || '';
        const dataId = row.getAttribute('data-id') || row.id || '';
        // Extract real encryptUid / unread count from Vue component data.
        // BOSS 当前 DOM 使用 .badge-count 展示红点数字；老 selector 只看 unread class 会全部误判已读。
        let vueEncryptUid = '';
        const wrap = (row.closest ? row.closest('.geek-item-wrap') : null) || row;
        const vue = wrap.__vue__ || row.__vue__;
        const source = vue?.$props?.source || vue?.$data?.source || {};
        vueEncryptUid = source.encryptUid || '';
        const vueUnread = Number(source.newMsgCount || source.unreadCount || 0) || 0;
        const domUnread = unreadText ? Number(unreadText.replace(/\D/g, '') || 1) : 0;
        const unreadCount = Math.max(vueUnread, domUnread);
        return {
          index,
          dataId,
          name: (nameEl?.textContent || '').trim(),
          jobName: (jobEl?.textContent || '').trim(),
          lastTime: (timeEl?.textContent || '').trim(),
          lastMessage: (msgEl?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          encryptUid: vueEncryptUid || domUid,
          unreadCount,
          hasUnread: unreadCount > 0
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
      const normalizeRect = (rect, node) => {
        const x = Number(rect?.x ?? rect?.left ?? 0);
        const y = Number(rect?.y ?? rect?.top ?? 0);
        const width = Number(rect?.width ?? node?.offsetWidth ?? 0);
        const height = Number(rect?.height ?? node?.offsetHeight ?? 0);
        return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
      };
      const rows = Array.from(document.querySelectorAll('.geek-item')).filter((r) => {
        const rect = normalizeRect(r.getBoundingClientRect?.(), r);
        return rect.width > 20 && rect.height > 16;
      });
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

      const rect = normalizeRect(target.getBoundingClientRect?.(), target);
      const leftInset = Math.min(82, Math.max(42, rect.width * 0.14));
      const rightInset = Math.min(96, Math.max(58, rect.width * 0.22));
      const topInset = Math.min(18, Math.max(8, rect.height * 0.18));
      const bottomInset = Math.min(18, Math.max(8, rect.height * 0.18));
      let left = rect.left + leftInset;
      let right = rect.right - rightInset;
      let top = rect.top + topInset;
      let bottom = rect.bottom - bottomInset;
      if (!(right - left > 24)) {
        left = rect.left + Math.min(24, rect.width * 0.2);
        right = rect.right - Math.min(24, rect.width * 0.2);
      }
      if (!(bottom - top > 12)) {
        top = rect.top + Math.min(8, rect.height * 0.2);
        bottom = rect.bottom - Math.min(8, rect.height * 0.2);
      }
      const nameEl = target.querySelector('.geek-name, .name');
      return JSON.stringify({
        ok: true,
        x: (left + right) / 2,
        y: (top + bottom) / 2,
        width: Math.max(8, right - left),
        height: Math.max(8, bottom - top),
        rowRect: rect,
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

  // Step 1: Focus editor and select existing content before inserting native text events
  const insertResult = await evaluateJson({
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

  if (!insertResult?.ok) {
    throw new Error(insertResult?.reason || 'boss_chat_editor_not_found');
  }

  if (typeof cdpClient.dispatchInsertText === 'function') {
    // 一次性整段插入。BOSS 聊天的提交模型是"用户点 Send 后把最终文本一次发到
    // /wapi/zpchat/..."，服务器不接收 keystroke 流；客户端 SDK 关心的是"有没
    // 有 input 事件触发"而非节奏分布，Input.insertText 已经会触发一次真实
    // input 事件足以满足。逐字循环每条消息白等 6-20s，没有可识别的风控收益。
    // 顺带：整段插入不存在 surrogate pair 被切半的风险，比按 code point 循环
    // 还安全（emoji 在 CDP 协议里完整传输）。
    await cdpClient.dispatchInsertText({ targetId, urlPrefix, text });
  } else {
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

    if (composerState?.ok && composerState.editorTextLength > 0) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  if (!composerState?.ok || composerState.editorTextLength === 0) {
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
  mimeType = 'image/png',
  nativeAutomationClient = getNativeAutomationClient()
} = {}) {
  if (!imagePath) {
    throw new Error('boss_chat_image_path_required');
  }
  const buffer = await fs.readFile(imagePath);
  const base64 = buffer.toString('base64');
  const normalizedMimeType = String(mimeType || 'image/png').split(';')[0].trim().toLowerCase();

  let beforeMessages = [];
  let beforeMessagesReadOk = false;
  try {
    const beforeState = await readOpenThreadMessages({
      cdpClient,
      targetId,
      urlPrefix,
      limit: 20
    });
    beforeMessages = Array.isArray(beforeState?.messages) ? beforeState.messages : [];
    beforeMessagesReadOk = true;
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

  let nativeClipboardLease = null;
  let clipboardResult = null;
  if (nativeAutomationClient?.configured === true) {
    try {
      nativeClipboardLease = await nativeAutomationClient.acquireClipboardImage({
        buffer,
        mimeType: normalizedMimeType,
        owner: String(targetId || urlPrefix || 'boss-chat-image')
      });
      clipboardResult = {
        ok: true,
        mode: 'native',
        bytes: nativeClipboardLease.bytes || buffer.length,
        mimeType: nativeClipboardLease.mimeType || normalizedMimeType
      };
    } catch (error) {
      clipboardResult = { ok: false, mode: 'native', reason: error?.message || 'native_clipboard_write_failed' };
    }
  } else {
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
      // Development/non-Electron fallback only. Packaged desktop builds use
      // Electron's native clipboard bridge and never require document focus.
    }

    clipboardResult = await evaluateJson({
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
          return JSON.stringify({ ok: true, mode: 'page', bytes: bytes.length, mimeType: ${JSON.stringify(normalizedMimeType)} });
        } catch (error) {
          return JSON.stringify({ ok: false, mode: 'page', reason: error.message || String(error) });
        }
      })()`
    });
  }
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

  try {
  const dispatchPasteKey = (params) => typeof cdpClient.dispatchKeyDown === 'function'
    ? cdpClient.dispatchKeyDown({ targetId, urlPrefix, ...params })
    : cdpClient.sendCommand({ targetId, urlPrefix, method: 'Input.dispatchKeyEvent', params });
  await dispatchPasteKey({
    type: 'rawKeyDown',
    key: 'v',
    code: 'KeyV',
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers: 2,
    commands: ['Paste']
  });
  await dispatchPasteKey({
    type: 'keyUp',
    key: 'v',
    code: 'KeyV',
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers: 2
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

  const countOwnImages = (messages) => (Array.isArray(messages) ? messages : []).filter(
    (message) => message?.from === 'me' && (message?.type === 'image' || message?.messageType === 'image')
  ).length;
  const beforeOwnImages = beforeMessagesReadOk ? countOwnImages(beforeMessages) : null;

  let verified = false;
  let editorCleared = false;
  let editorStillHasImage = false;
  let afterMessagesCount = null;
  let afterOwnImages = null;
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
    editorStillHasImage = postCheck?.ok === true && postCheck.hasImage === true;
    try {
      const afterState = await readOpenThreadMessages({ cdpClient, targetId, urlPrefix, limit: 20 });
      const afterMessages = Array.isArray(afterState?.messages) ? afterState.messages : [];
      afterMessagesCount = afterMessages.length;
      afterOwnImages = countOwnImages(afterMessages);
      // 目标锚定校验(对齐文本路径的 didOpenThreadSendMessage):只认「新增了一条自己发出的图片」。
      // 老逻辑用 afterMessages.length > beforeMessages.length 裸计数,会被轮询窗口内牛人发来的
      // 消息误判为发送成功;且 readOpenThreadMessages 此前读不到自己的图片,真发成功也数不到。
      verified = beforeMessagesReadOk && afterOwnImages > beforeOwnImages;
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

  // 图片仍卡在输入框 = 铁证没发出去:标出来让服务层走可重试的 markFailed,
  // 而不是把它扔进永不重抢的终态 unknown_after_click。editor 已清空却读不到自己图片的
  // 「真·不确定」态仍保持 verified=false 且不置此标志。
  const provablyNotSent = !verified && editorStillHasImage;

  return {
    ok: true,
    sent: true,
    clickedSend: true,
    verified,
    editorStillHasImage: provablyNotSent,
    reason: verified ? undefined : (provablyNotSent ? 'image_still_in_editor' : 'clicked_but_unverified'),
    messageType: 'image',
    method: 'clipboard_paste_send',
    evidence: {
      clipboard: clipboardResult,
      pasteReady,
      clickMethod,
      editorCleared,
      beforeMessagesReadOk,
      beforeMessagesCount: beforeMessages.length,
      afterMessagesCount,
      beforeOwnImages,
      afterOwnImages
    }
  };
  } finally {
    if (nativeClipboardLease?.release) {
      await nativeClipboardLease.release().catch(() => {});
    }
  }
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
  return `(async () => {
    try {
      const selectors = [
        '.chat-message-list',
        '.conversation-message',
        '.message-list',
        '.chat-conversation',
        '.conversation-box'
      ];
      const findMsgList = () => {
        const direct = document.querySelector(selectors.join(', '));
        if (direct) return direct;
        const pane = document.querySelector('.conversation-main, .chat-main');
        if (pane && pane.querySelector('.item-myself, .item-friend')) return pane;
        return null;
      };
      let msgList = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        msgList = findMsgList();
        if (msgList) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!msgList) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_message_list_not_found' });
      }

      const normalizeText = (value) => (value || '').replace(/\\s+/g, ' ').trim();
      const readNodeText = (node) => normalizeText(node?.textContent || node?.innerText || '');
      const readDomKey = (nodes) => {
        const keyAttrs = ['data-mid', 'data-message-id', 'data-msgid', 'data-id', 'data-key'];
        for (const node of nodes) {
          if (!node) continue;
          for (const attr of keyAttrs) {
            const value = node.getAttribute && node.getAttribute(attr);
            if (value) return String(value).trim();
          }
        }
        return '';
      };
      const readTime = (node) => {
        const timeEl = node?.querySelector?.('.message-time .time, .time');
        return readNodeText(timeEl);
      };

      const hasClass = (node, className) => String(node?.className || '').split(/\\s+/).includes(className);
      const closestByClass = (node, className) => {
        if (!node) return null;
        if (typeof node.closest === 'function') {
          try {
            const closest = node.closest('.' + className);
            if (closest) return closest;
          } catch (_) { /* fall back to parent walk */ }
        }
        let current = node;
        while (current && current !== msgList) {
          if (hasClass(current, className)) return current;
          current = current.parentElement || current.parentNode || null;
        }
        return null;
      };
      const normalizeCardNode = (node) => (
        closestByClass(node, 'message-card-wrap')
        || closestByClass(node, 'message-card')
        || node
      );
      // 只取消息气泡里的图片,排除头像 <img> —— 否则每条消息都会被误判成图片。
      const findMessageImage = (item) => {
        const scoped = item.querySelector('.text img, .image img, .message-content img, .chat-image img, .item-image img, [class*="image-content"] img, [class*="img-content"] img, [class*="msg-image"] img');
        if (scoped) return scoped;
        const imgs = Array.from(item.querySelectorAll('img'));
        return imgs.find((img) => !(img.closest && img.closest('.avatar, .chat-avatar, .item-avatar, [class*="avatar"]'))) || null;
      };
      const readTextMessage = (item) => {
        const isSelf = item.classList.contains('item-myself');
        const textSpan = item.querySelector('.text span');
        const textDiv = item.querySelector('.text');
        const rawText = normalizeText(textSpan?.textContent || '') || normalizeText(textDiv?.textContent || '');
        let readStatus = '';
        if (isSelf && rawText) {
          const statusMatch = rawText.match(/(已读|送达|未读)/);
          if (statusMatch) readStatus = statusMatch[1];
        }
        const text = rawText.replace(/(送达|已读|未读)/g, '').replace(/\\s+/g, ' ').trim();
        const parentItem = (item.closest && item.closest('.message-item')) || item;
        // 图片消息气泡没有文字,老逻辑 text='' 会被下游 length>0 门控丢弃 ——
        // 导致自己发出的图片永远读不到,发图校验无从确认。识别为 image 类型并给占位文案保留它。
        if (!text && findMessageImage(item)) {
          return {
            from: isSelf ? 'me' : 'other',
            text: '[图片]',
            time: readTime(parentItem),
            type: 'image',
            messageType: 'image',
            domKey: readDomKey([item, parentItem]),
            readStatus: readStatus || undefined
          };
        }
        return {
          from: isSelf ? 'me' : 'other',
          text,
          time: readTime(parentItem),
          type: 'text',
          messageType: 'text',
          domKey: readDomKey([item, parentItem]),
          readStatus: readStatus || undefined
        };
      };
      const readCardMessage = (card) => {
        const className = String(card.className || '');
        const titleNode = card.querySelector('.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap');
        const titleText = readNodeText(titleNode);
        const fullText = titleText || readNodeText(card);
        const compactText = fullText.replace(/\\s+/g, '');
        const contact = {};
        const phoneMatch = compactText.match(/(?:\\+?86)?(1[3-9]\\d{9})/);
        if (phoneMatch) {
          contact.phone = phoneMatch[1];
        } else {
          const maskedPhoneMatch = compactText.match(/(1[3-9]\\d[\\d*＊xX]{4,8}\\d{2,4})/);
          if (maskedPhoneMatch) {
            contact.phoneDisplay = maskedPhoneMatch[1];
            contact.phoneMasked = true;
          }
        }
        const wechatMatch = compactText.match(/微信(?:号|ID)?[：:]?([A-Za-z][A-Za-z0-9_-]{4,63})/i);
        if (wechatMatch) contact.wechat = wechatMatch[1];

        let messageType = 'card';
        if (/\\bboss-green\\b/.test(className) || /附件简历|\\.pdf\\b/i.test(fullText)) {
          messageType = 'resume_attachment';
        } else if (contact.wechat || /微信/.test(fullText)) {
          messageType = 'contact_wechat';
        } else if (contact.phone || contact.phoneMasked || /手机号|电话/.test(fullText)) {
          messageType = 'contact_phone';
        } else if (/\\bgreen\\b/.test(className)) {
          messageType = 'contact_phone';
        } else if (/\\bblue\\b/.test(className) || /沟通的职位|沟通职位/.test(fullText)) {
          messageType = 'job_card';
        }
        const attachment = {};
        const fileMatch = fullText.match(/([^\\s，,。；;：:]+\\.pdf)\\b/i);
        if (fileMatch) attachment.fileName = fileMatch[1];

        const parentItem = (card.closest && card.closest('.message-item')) || card;
        return {
          from: 'system',
          text: fullText,
          time: readTime(parentItem),
          type: 'card',
          messageType,
          domKey: readDomKey([card, parentItem]),
          contact,
          attachment
        };
      };
      const collectAll = (selector) => Array.from(msgList.querySelectorAll(selector));
      const orderedNodes = collectAll('.item-myself, .item-friend, .message-card-wrap, .message-card');
      const fallbackNodes = orderedNodes.length > 0 ? [] : [
        ...collectAll('.item-myself, .item-friend'),
        ...collectAll('.message-card-wrap'),
        ...collectAll('.message-item .message-card-wrap'),
        ...collectAll('.message-card'),
        ...collectAll('.message-item .message-card')
      ];
      const seenTextItems = new Set();
      const seenCards = new Set();
      const allMessages = [];
      for (const node of (orderedNodes.length > 0 ? orderedNodes : fallbackNodes)) {
        if (!node) continue;
        if (hasClass(node, 'message-card-wrap') || hasClass(node, 'message-card')) {
          const card = normalizeCardNode(node);
          if (!card || seenCards.has(card)) continue;
          seenCards.add(card);
          const message = readCardMessage(card);
          if (message.text.length > 0) allMessages.push(message);
          continue;
        }
        if ((hasClass(node, 'item-myself') || hasClass(node, 'item-friend')) && !seenTextItems.has(node)) {
          seenTextItems.add(node);
          const message = readTextMessage(node);
          if (message.text.length > 0) allMessages.push(message);
        }
      }

      const messages = allMessages.slice(-${limit});
      const contacts = {};
      const attachments = [];
      for (const message of messages) {
        if (message.contact?.phone && !contacts.phone) contacts.phone = message.contact.phone;
        if (message.contact?.wechat && !contacts.wechat) contacts.wechat = message.contact.wechat;
        if (message.attachment?.fileName) attachments.push(message.attachment);
      }

      return JSON.stringify({
        ok: true,
        messages,
        contacts,
        attachments,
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
  const randomInt = (min, max) => {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    return lo + Math.floor(Math.min(0.999999, Math.max(0, Math.random())) * (hi - lo + 1));
  };

  const measure = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildScrollChatListExpression()
  });

  if (!measure?.ok) {
    throw new Error(measure?.reason || 'boss_chat_list_scroll_failed');
  }

  const rect = measure.rect;
  const scrollAmount = randomInt(360, 760);

  // BOSS 沟通页用 Vue 虚拟列表(overflow:hidden),靠 wheel 事件监听做内部虚拟滚动。
  // 旧实现用页内 new WheelEvent(isTrusted=false)直接 dispatch 到容器;改为 CDP 真实
  // 滚轮在容器矩形内一点派发(isTrusted=true)——同样命中虚拟列表的 wheel 监听,但事件
  // 可信。容器拿不到时按旧行为抛错,不回退合成事件。
  if (rect && rect.width > 8 && rect.height > 8 && typeof cdpClient.humanWheelScroll === 'function') {
    const px = rect.x + rect.width * (0.4 + Math.random() * 0.2);
    const py = rect.y + rect.height * (0.4 + Math.random() * 0.3);
    await cdpClient.humanWheelScroll({
      targetId,
      urlPrefix,
      x: px,
      y: py,
      totalDeltaY: scrollAmount
    });
    return { ok: true, scrolled: true, method: 'cdp_wheel', scrollAmount };
  }

  return { ok: true, scrolled: false, method: 'no_scrollable_rect', scrollAmount };
}

// 仅【测量】聊天列表容器的视口矩形,供 scrollChatList 用 CDP 真实滚轮在其上滚动。
function buildScrollChatListExpression() {
  return `(() => {
    try {
      const container = document.querySelector('.user-list.b-scroll-stable')
        || document.querySelector('.user-list')
        || document.querySelector('.geek-list');
      if (!container) {
        return JSON.stringify({ ok: false, reason: 'boss_chat_list_container_not_found' });
      }
      const r = container.getBoundingClientRect();
      return JSON.stringify({
        ok: true,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height }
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

      const threads = sources.map((s, i) => {
        const uid = s.uid || s.friendId || '';
        const friendSource = s.friendSource ?? '';
        const dataId = uid ? String(uid) + '-' + (friendSource === '' ? 0 : friendSource) : (s.uniqueId || '');
        return {
          index: i,
          uid,
          friendId: s.friendId || '',
          friendSource,
          dataId,
          encryptUid: s.encryptUid || '',
          uniqueId: s.uniqueId || '',
          name: s.friendName || s.name || '',
          jobName: s.jobName || '',
          // 实拍 BOSS 沟通页 dataSources 稳定提供 encryptJobId（值即我们 jobs.boss_encrypt_job_id）。
          // inbox_drain 模式靠这个字段把跨 job 的未读 thread 路由到正确的 jobContext，
          // 避免再切 BOSS 的 per-job filter。兜底读 jobId/encryptId/encJobId 是历史命名容错。
          encryptJobId: s.encryptJobId || s.jobId || s.encryptId || s.encJobId || '',
          lastText: s.lastText || '',
          lastMsgId: s.lastMsgId || '',
          lastTs: s.lastTS || s.lastTs || s.updateTime || 0,
          formateTime: s.formateTime || '',
          unreadCount: s.newMsgCount || s.unreadCount || 0,
          unreadMidArr: Array.isArray(s.unreadMidArr) ? s.unreadMidArr : [],
          relationLabelList: Array.isArray(s.relationLabelList) ? s.relationLabelList : [],
          sourceTitle: s.sourceTitle || '',
          lastIsSelf: Boolean(s.lastIsSelf)
        };
      });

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
