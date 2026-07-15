const {
  randomDelay,
  randomDelayBetween,
  evaluateJson,
  assertBossChatConversationPage
} = require('./boss-commands-core');
const { inspectChatThreadState } = require('./boss-commands-chat');

const {
  humanMouseMove,
  jitterPointInsideRect,
  boundedRandomInt,
  buildResumeDetailScrollPlan,
  MAX_SCROLL_STEPS,
  MAX_EMPTY_STREAK
} = require('./boss-commands-anti-detection');

async function assertExpectedChatThread({
  cdpClient,
  targetId,
  urlPrefix,
  expectedUid,
  purpose = 'chat_exchange'
} = {}) {
  const page = await assertBossChatConversationPage({ cdpClient, targetId, urlPrefix, purpose });
  const normalizedExpectedUid = String(expectedUid || '').trim();
  if (!normalizedExpectedUid) return page;

  const state = await inspectChatThreadState({ cdpClient, targetId, urlPrefix });
  const activeUid = String(state?.encryptUid || state?.activeUid || '').trim();
  if (!state?.threadOpen || activeUid !== normalizedExpectedUid) {
    const error = new Error(`boss_chat_thread_changed:${purpose}`);
    error.code = 'boss_chat_thread_changed';
    error.expectedUid = normalizedExpectedUid;
    error.activeUid = activeUid || null;
    error.purpose = purpose;
    throw error;
  }
  return { ...page, thread: state };
}

async function inspectAttachmentState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildAttachmentStateExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_attachment_state_unavailable');
  }

  return result;
}

async function inspectResumePreviewMeta({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildResumePreviewMetaExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_resume_preview_meta_unavailable');
  }

  return result;
}

async function downloadResumeAttachment({
  cdpClient,
  targetId,
  urlPrefix,
  timeoutMs = 8_000,
  expectedUid
} = {}) {
  // 下载前硬门:不在聊天会话页或会话已切换就直接 fail-closed,避免在错误候选人上点附件。
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: 'resume_download'
  });

  let result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildResumeDownloadExpression({ timeoutMs })
  });

  // 打开预览用的是页内合成 state.button.click();若 BOSS 把预览绑在真实事件上,合成点击会被忽略,
  // 预览始终不出现 → 简历漏采(历史真实事故)。聊天刚打开时历史附件卡还可能没有挂进 DOM,
  // 但资料栏的 .resume-btn-file 已可用且会直接打开同一预览。因此 button_not_found 也要升级为
  // 真实点击，并由定位表达式按「消息卡 → 资料栏入口」顺序选择同源入口。
  const previewNeverOpened = !result?.ok
    && (
      result.reason === 'boss_resume_preview_button_not_found'
      || result.reason === 'boss_resume_preview_url_unavailable'
      || result.reason === 'boss_resume_preview_not_ready'
    );
  if (previewNeverOpened) {
    try {
      const escalated = await openResumePreviewWithRealClick({
        cdpClient,
        targetId,
        urlPrefix,
        expectedUid,
        purpose: 'resume_download'
      });
      // clicked=真实点击已补一发;alreadyOpen=预览其实已经开着(尤其 not_ready 一定命中此支,
      // 因为它的语义就是"iframe 已开、viewer 未就绪")。两种情况都重跑下载表达式:此时 hasPreview=true,
      // 表达式跳过点击、再给 viewer 一轮就绪时间后直接 fetch。少了 alreadyOpen 这一支,not_ready 的升级等于白做。
      if (escalated?.clicked || escalated?.alreadyOpen) {
        result = await evaluateJson({
          cdpClient,
          targetId,
          urlPrefix,
          expression: buildResumeDownloadExpression({ timeoutMs })
        });
      }
    } catch (error) {
      if (error?.code === 'boss_chat_page_left' || error?.code === 'boss_chat_thread_changed') throw error;
      // 升级路径失败不改变结论:沿用下面对原始 result 的抛错,不掩盖首因。
    }
  }

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_resume_download_unavailable');
  }

  return result;
}

// 优先定位已挂载的消息附件卡(.card-btn)；历史消息尚未加载时，回退资料栏中持续存在的
// .resume-btn-file。两者在 BOSS 现场都会打开同一个附件预览。若预览已开则不再点击，
// 防止双击把预览又 toggle 关掉。
async function openResumePreviewWithRealClick({ cdpClient, targetId, urlPrefix, expectedUid, purpose = 'resume_download' }) {
  await assertExpectedChatThread({ cdpClient, targetId, urlPrefix, expectedUid, purpose });
  const located = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildLocateResumePreviewButtonExpression()
  });
  if (located?.previewOpen) {
    return { clicked: false, alreadyOpen: true };
  }
  if (!located?.ok || !Number.isFinite(located?.x) || !Number.isFinite(located?.y)) {
    return { clicked: false, reason: located?.reason || 'boss_resume_preview_button_not_located' };
  }

  await assertExpectedChatThread({ cdpClient, targetId, urlPrefix, expectedUid, purpose });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: located.x, y: located.y });
  // 等预览真的出现再交回下载表达式,避免它开头又补一次合成点击造成双击。
  await waitResumePreviewOpen({ cdpClient, targetId, urlPrefix, timeoutMs: 3_000 });
  return { clicked: true, x: located.x, y: located.y };
}

async function waitResumePreviewOpen({ cdpClient, targetId, urlPrefix, timeoutMs = 3_000, pollIntervalMs = 150 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkResumePreviewOpen({ cdpClient, targetId, urlPrefix })) return true;
    await randomDelayBetween(
      Math.max(80, Math.round(pollIntervalMs * 0.75)),
      Math.max(120, Math.round(pollIntervalMs * 1.6))
    );
  }
  return false;
}

function buildLocateResumePreviewButtonExpression() {
  return `(() => {
    try {
      const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const iframe = document.querySelector('iframe.attachment-box.attachment-iframe, iframe[src*="preview4boss"], iframe[src*="pdf-viewer-b"]');
      const imagePreview = document.querySelector('.dialog-wrap.active .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .resume-common-dialog .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"]');
      if (iframe || imagePreview) {
        return JSON.stringify({ ok: true, previewOpen: true });
      }
      const isPreviewableAttachmentCard = (node) => {
        const text = normalizeText(node?.textContent || '');
        const className = (node?.className || '').toString();
        return /点击预览附件简历/.test(text)
          || /\\.(pdf|docx?|doc|jpe?g|png|webp)\\b/i.test(text)
          || (/\\bboss-green\\b/.test(className) && Boolean(node?.querySelector?.('.resume-icon, [class*="resume-icon"]')));
      };
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      const cards = threadPane
        ? Array.from(threadPane.querySelectorAll('.message-card-wrap, .message-item .message-card-wrap'))
        : [];
      const card = cards.find(isPreviewableAttachmentCard);
      const cardButton = card ? card.querySelector('.card-btn, .message-card-buttons .card-btn') : null;
      const profileButton = threadPane
        ? threadPane.querySelector('.resume-btn-file, a.resume-btn-file, div.resume-btn-file')
        : null;
      const candidates = [
        { button: cardButton, source: 'message_card' },
        { button: profileButton, source: 'profile_attachment' }
      ];
      let foundButton = false;
      let lastReason = 'boss_resume_preview_button_not_found';
      for (const candidate of candidates) {
        const { button, source } = candidate;
        if (!button) continue;
        foundButton = true;
        const rect = button.getBoundingClientRect ? button.getBoundingClientRect() : null;
        if (!rect || !(rect.width > 0) || !(rect.height > 0)
          || rect.bottom <= 0 || rect.right <= 0
          || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
          lastReason = 'boss_resume_preview_button_not_visible';
          continue;
        }
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const hit = document.elementFromPoint ? document.elementFromPoint(x, y) : button;
        if (!hit || (hit !== button && !button.contains?.(hit))) {
          lastReason = 'boss_resume_preview_button_not_hittable';
          continue;
        }
        return JSON.stringify({
          ok: true,
          previewOpen: false,
          source,
          x,
          y
        });
      }
      return JSON.stringify({
        ok: false,
        previewOpen: false,
        reason: foundButton ? lastReason : 'boss_resume_preview_button_not_found'
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_locate_resume_preview_button_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildAttachmentStateExpression() {
  return `(() => {
    try {
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');

      // 1. Look for the specific resume-btn-file element (most reliable)
      const fileBtnByClass = threadPane
        ? threadPane.querySelector('.resume-btn-file, a.resume-btn-file, div.resume-btn-file')
        : null;

      // 2. Fallback: look for small leaf nodes with exact "附件简历" text
      const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const leafAttBtn = !fileBtnByClass && threadPane
        ? Array.from(threadPane.querySelectorAll('button, a, span, div'))
          .find((node) => {
            const t = normalizeText(node.textContent);
            return /^(附件简历|查看附件简历|预览附件简历)$/.test(t)
              && node.children.length <= 2
              && node.offsetWidth > 0;
          })
        : null;

      const attachmentButton = fileBtnByClass || leafAttBtn;

      // 3. Check for attachment-resume cards in messages (already sent by candidate)
      const attachmentCardText = threadPane
        ? Array.from(threadPane.querySelectorAll('.message-card-wrap, .message-item a, .message-item div, .message-item span'))
          .map((node) => normalizeText(node.textContent))
          .find((text) => /[^\\s]+\\.(pdf|docx?|doc|jpe?g|png|webp)\\b/i.test(text) && text.length <= 180)
        : '';
      const fileNameMatch = String(attachmentCardText || '').match(/([^\\s]+\\.(?:pdf|docx?|doc|jpe?g|png|webp))\\b/i);
      const fileName = fileNameMatch ? fileNameMatch[1] : '';

      const disabled = Boolean(
        attachmentButton
        && (
          attachmentButton.disabled
          || attachmentButton.getAttribute('aria-disabled') === 'true'
          || attachmentButton.classList.contains('disabled')
        )
      );

      return JSON.stringify({
        ok: true,
        present: Boolean(attachmentCardText) || (Boolean(attachmentButton) && !disabled),
        buttonEnabled: Boolean(attachmentButton) && !disabled,
        buttonDisabled: Boolean(attachmentButton) && disabled,
        fileName,
        source: attachmentCardText
          ? 'message_card'
          : (Boolean(attachmentButton) && !disabled ? 'profile_attachment' : null)
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_attachment_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildResumePreviewMetaExpression() {
  return `(() => {
    try {
      const output = {
        ok: true,
        canPreview: false,
        encryptGeekId: '',
        encryptResumeId: '',
        encryptAuthorityId: '',
        previewType: null
      };

      const candidates = [];
      const pushCandidate = (value) => {
        if (!value || typeof value !== 'object') return;
        candidates.push(value);
      };

      pushCandidate(window.__INITIAL_STATE__);
      pushCandidate(window.__NEXT_DATA__);
      pushCandidate(window.iBossRoot);
      pushCandidate(window.Chat);
      pushCandidate(window.chatInfo);
      pushCandidate(window.geekCard);

      const seen = new Set();
      const queue = candidates.slice();
      while (queue.length) {
        const current = queue.shift();
        if (!current || typeof current !== 'object' || seen.has(current)) {
          continue;
        }
        seen.add(current);

        if (!output.encryptAuthorityId && typeof current.encryptAuthorityId === 'string') {
          output.encryptAuthorityId = current.encryptAuthorityId;
        }
        if (!output.encryptResumeId && typeof current.encryptResumeId === 'string') {
          output.encryptResumeId = current.encryptResumeId;
        }
        if (!output.encryptGeekId && typeof current.encryptGeekId === 'string') {
          output.encryptGeekId = current.encryptGeekId;
        }
        if (!output.encryptGeekId && typeof current.geekId === 'string') {
          output.encryptGeekId = current.geekId;
        }
        if (output.previewType == null && Number.isFinite(Number(current.previewType))) {
          output.previewType = Number(current.previewType);
        }
        if (!output.canPreview && current.isCanPreview === true) {
          output.canPreview = true;
        }

        for (const value of Object.values(current)) {
          if (value && typeof value === 'object' && !seen.has(value)) {
            queue.push(value);
          }
        }
      }

      // 只接受具体附件入口；不能按祖先文本搜索，否则 document 顺序中的页面根节点
      // wrap-v2 会因包含「附件简历」而被误报成预览按钮。
      const attachmentButton = document.querySelector(
        '.resume-btn-file, a.resume-btn-file, div.resume-btn-file, .message-card-wrap .card-btn, .message-card-buttons .card-btn'
      );

      output.buttonClassName = attachmentButton?.className || '';
      return JSON.stringify(output);
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_resume_preview_meta_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildResumeDownloadExpression({ timeoutMs }) {
  return `(() => {
    const protocol = String(window.location.protocol || '').toLowerCase();
    const hostname = String(window.location.hostname || '').toLowerCase();
    const pathname = String(window.location.pathname || '').replace(/\\/+$/, '');
    if (protocol !== 'https:' || !(hostname === 'zhipin.com' || hostname.endsWith('.zhipin.com')) || pathname !== '/web/chat/index') {
      return JSON.stringify({ ok: false, reason: 'boss_chat_page_left:resume_download' });
    }
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
    const toBase64 = (bytes) => {
      let binary = '';
      const chunkSize = 0x8000;
      for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
      }
      return btoa(binary);
    };

    const mimeTypeFromFileName = (fileName) => {
      const name = String(fileName || '').toLowerCase();
      if (/\\.pdf$/.test(name)) return 'application/pdf';
      if (/\\.jpe?g$/.test(name)) return 'image/jpeg';
      if (/\\.png$/.test(name)) return 'image/png';
      if (/\\.webp$/.test(name)) return 'image/webp';
      if (/\\.docx$/.test(name)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      if (/\\.doc$/.test(name)) return 'application/msword';
      return '';
    };

    const toAbsoluteUrl = (value) => {
      if (!value) return '';
      try {
        return new URL(value, window.location.origin).toString();
      } catch (_) {
        return '';
      }
    };

    const isViewerReady = (iframe) => {
      if (!iframe) {
        return false;
      }

      const loadedAttr = iframe.getAttribute ? iframe.getAttribute('data-loaded') : '';
      if (loadedAttr === 'true' || iframe.dataset?.loaded === 'true') {
        return true;
      }

      try {
        const frameDoc = iframe.contentDocument || iframe.contentWindow?.document || null;
        if (!frameDoc) {
          return false;
        }

        if (String(frameDoc.readyState || '').toLowerCase() !== 'complete') {
          return false;
        }

        const viewerRoot = frameDoc.querySelector(
          'embed[type="application/pdf"], object[type="application/pdf"], canvas, .pdfViewer, #viewer, #app, [class*="viewer"]'
        );
        const viewerText = normalizeText(frameDoc.body?.innerText || '');
        return Boolean(viewerRoot || viewerText);
      } catch (_) {
        return false;
      }
    };

    const isPreviewableAttachmentCard = (node) => {
      const text = normalizeText(node?.textContent || '');
      const className = (node?.className || '').toString();
      return /点击预览附件简历/.test(text)
        || /\\.(pdf|docx?|doc|jpe?g|png|webp)\\b/i.test(text)
        || (/\\bboss-green\\b/.test(className) && Boolean(node?.querySelector?.('.resume-icon, [class*="resume-icon"]')));
    };

    const isImagePreviewReady = (image) => Boolean(image && image.complete && Number(image.naturalWidth || 0) > 0);

    const findPreviewState = () => {
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      const cards = threadPane
        ? Array.from(threadPane.querySelectorAll('.message-card-wrap, .message-item .message-card-wrap'))
        : [];
      const card = cards.find(isPreviewableAttachmentCard);
      const button = card ? card.querySelector('.card-btn, .message-card-buttons .card-btn') : null;
      const fileNameNode = card ? card.querySelector('.message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap') : null;
      const fileName = normalizeText(fileNameNode?.textContent || card?.textContent || '').replace(/\\s*点击预览附件简历\\s*$/,'').trim();
      const iframe = document.querySelector('iframe.attachment-box.attachment-iframe, iframe[src*="preview4boss"], iframe[src*="pdf-viewer-b"]');
      const imagePreview = document.querySelector('.dialog-wrap.active .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .resume-common-dialog .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"]');
      const viewerSrc = iframe?.getAttribute('src') || '';
      const absoluteViewerUrl = viewerSrc ? new URL(viewerSrc, window.location.origin) : null;
      const nestedUrl = absoluteViewerUrl?.searchParams?.get('url') || '';
      const imageUrl = toAbsoluteUrl(imagePreview?.getAttribute('src') || imagePreview?.src || '');
      const iframeDownloadUrl = nestedUrl
        ? toAbsoluteUrl(nestedUrl)
        : (absoluteViewerUrl && /\\/wflow\\/zpgeek\\/download\\/preview4boss/.test(absoluteViewerUrl.pathname) ? absoluteViewerUrl.toString() : '');
      return {
        fileName,
        viewerUrl: absoluteViewerUrl ? absoluteViewerUrl.toString() : imageUrl,
        downloadUrl: iframeDownloadUrl || imageUrl,
        hasPreview: Boolean(iframe || imagePreview),
        viewerReady: iframe ? isViewerReady(iframe) : isImagePreviewReady(imagePreview),
        button
      };
    };

    return (async () => {
      try {
        let state = findPreviewState();
        if (!state.hasPreview) {
          if (!state.button) {
            return JSON.stringify({ ok: false, reason: 'boss_resume_preview_button_not_found' });
          }
          state.button.click();
          const deadline = Date.now() + ${timeoutMs};
          while (Date.now() < deadline) {
            await sleep(250);
            state = findPreviewState();
            if (state.hasPreview) break;
          }
        }

        const deadline = Date.now() + ${timeoutMs};
        let readyPolls = state.viewerReady ? 1 : 0;
        while (Date.now() < deadline) {
          if (state.hasPreview && state.downloadUrl && readyPolls >= 2) {
            break;
          }
          await sleep(250);
          state = findPreviewState();
          readyPolls = state.viewerReady ? readyPolls + 1 : 0;
        }

        if (!state.hasPreview || !state.downloadUrl) {
          return JSON.stringify({ ok: false, reason: 'boss_resume_preview_url_unavailable' });
        }

        if (readyPolls < 2) {
          return JSON.stringify({ ok: false, reason: 'boss_resume_preview_not_ready' });
        }

        const response = await fetch(state.downloadUrl, { credentials: 'include' });
        if (!response.ok) {
          return JSON.stringify({ ok: false, reason: 'boss_resume_download_failed:' + response.status });
        }

        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const fileName = state.fileName || 'resume.pdf';
        const responseMimeType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        return JSON.stringify({
          ok: true,
          fileName,
          mimeType: responseMimeType || mimeTypeFromFileName(fileName) || 'application/pdf',
          fileSize: bytes.byteLength,
          sourceUrl: state.downloadUrl,
          base64: toBase64(bytes)
        });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_resume_download_error:' + (err && err.message || String(err)) });
      }
    })();
  })()`;
}

async function clickRequestResume({
  cdpClient,
  targetId,
  urlPrefix,
  expectedUid
} = {}) {
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: 'request_resume'
  });

  // Phase 1: Wait for "求简历" button to become enabled (up to 8 seconds)
  let waitedMs = 0;
  let buttonReady = false;
  for (let i = 0; i < 16; i++) {
    const state = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: buildActionButtonReadyExpression({ actionText: '求简历' })
    });

    if (state?.found && !state?.disabled) {
      buttonReady = true;
      break;
    }
    if (!state?.found) {
      throw new Error('boss_chat_request_resume_button_not_found');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    waitedMs += 500;
  }

  if (!buttonReady) {
    throw new Error('boss_chat_request_resume_button_disabled');
  }

  const confirmResult = await clickActionButtonUntilConfirmed({
    cdpClient,
    targetId,
    urlPrefix,
    purpose: 'request_resume',
    expectedUid,
    actionText: '求简历',
    missingError: 'boss_chat_request_resume_button_not_found',
    disabledError: 'boss_chat_request_resume_button_disabled',
    verifySubmission: () => verifyResumeRequestSubmitted({ cdpClient, targetId, urlPrefix })
  });

  await randomDelay(1_500, 2_500);
  return {
    ok: true,
    requested: confirmResult.confirmed,
    confirmed: confirmResult.confirmed,
    waitedMs,
    attempts: confirmResult.actionAttempts,
    confirmAttempts: confirmResult.confirmAttempts,
    verification: confirmResult.verification || null,
    reason: confirmResult.reason || null
  };
}

async function clickExchangeAction({
  cdpClient,
  targetId,
  urlPrefix,
  actionText = '求简历',
  expectedUid
} = {}) {
  const purpose = actionText === '换电话'
    ? 'exchange_phone'
    : actionText === '换微信'
      ? 'exchange_wechat'
      : `exchange_${String(actionText || 'action')}`;
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose
  });

  const errorPrefix = `boss_chat_exchange_${actionText}`;

  // Phase 1: Wait for button to become enabled (up to 15 seconds)
  let waitedMs = 0;
  let buttonReady = false;
  for (let i = 0; i < 30; i++) {
    const state = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: buildActionButtonReadyExpression({ actionText })
    });

    if (state?.found && !state?.disabled) {
      buttonReady = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    waitedMs += 500;
  }

  if (!buttonReady) {
    throw new Error(`${errorPrefix}_button_not_ready`);
  }

  const confirmResult = await clickActionButtonUntilConfirmed({
    cdpClient,
    targetId,
    urlPrefix,
    purpose,
    expectedUid,
    actionText,
    missingError: `${errorPrefix}_button_not_found`,
    disabledError: `${errorPrefix}_button_disabled`,
    verifySubmission: () => verifyExchangeActionSubmitted({ cdpClient, targetId, urlPrefix, actionText })
  });

  await randomDelay(1_500, 2_500);
  return {
    ok: true,
    actionText,
    requested: confirmResult.confirmed,
    confirmed: confirmResult.confirmed,
    waitedMs,
    attempts: confirmResult.actionAttempts,
    confirmAttempts: confirmResult.confirmAttempts,
    verification: confirmResult.verification || null,
    reason: confirmResult.reason || null
  };
}

async function clickActionButtonUntilConfirmed({
  cdpClient,
  targetId,
  urlPrefix,
  purpose = 'chat_exchange',
  expectedUid,
  actionText,
  missingError,
  disabledError,
  verifySubmission
} = {}) {
  let lastReason = 'confirm_dialog_not_open';
  let confirmTarget = null;
  let actionAttempts = 0;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    actionAttempts = attempt + 1;
    const target = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildLocateActionButtonExpression({ actionText })
    });

    if (!target?.found) {
      throw new Error(missingError || 'boss_chat_action_button_not_found');
    }
    if (target.disabled) {
      throw new Error(disabledError || 'boss_chat_action_button_disabled');
    }

    await clickLocatedRect({ cdpClient, targetId, urlPrefix, target, expectedUid, purpose });
    confirmTarget = await waitForExchangeConfirmDialog({
      cdpClient,
      targetId,
      urlPrefix,
      attempts: 10,
      intervalMs: 500
    });

    if (confirmTarget?.found) break;
    lastReason = confirmTarget?.reason || 'confirm_dialog_not_open';
    await randomDelay(300, 800);
  }

  if (!confirmTarget?.found) {
    return {
      confirmed: false,
      actionAttempts,
      confirmAttempts: 0,
      reason: lastReason || 'confirm_dialog_not_open'
    };
  }

  const confirmClick = await clickConfirmButtonUntilClosed({
    cdpClient,
    targetId,
    urlPrefix,
    purpose,
    expectedUid,
    initialTarget: confirmTarget
  });
  if (!confirmClick.confirmed) {
    return {
      confirmed: false,
      actionAttempts,
      confirmAttempts: confirmClick.confirmAttempts,
      reason: confirmClick.reason || 'confirm_dialog_not_closed'
    };
  }

  const verification = typeof verifySubmission === 'function'
    ? await verifySubmission()
    : { verified: true, method: 'confirm_closed' };

  if (!verification?.verified) {
    return {
      confirmed: false,
      actionAttempts,
      confirmAttempts: confirmClick.confirmAttempts,
      verification,
      reason: verification?.reason || 'action_submit_unverified'
    };
  }

  return {
    confirmed: true,
    actionAttempts,
    confirmAttempts: confirmClick.confirmAttempts,
    verification
  };
}

async function clickLocatedRect({ cdpClient, targetId, urlPrefix, target, expectedUid, purpose = 'chat_exchange' }) {
  await assertExpectedChatThread({ cdpClient, targetId, urlPrefix, expectedUid, purpose });
  const point = jitterPointInsideRect({
    x: target.x,
    y: target.y,
    width: target.width,
    height: target.height
  });
  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: point.x, toY: point.y });
  await assertExpectedChatThread({ cdpClient, targetId, urlPrefix, expectedUid, purpose });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: point.x, y: point.y });
  return point;
}

async function waitForExchangeConfirmDialog({
  cdpClient,
  targetId,
  urlPrefix,
  attempts = 10,
  intervalMs = 500
} = {}) {
  let last = { found: false, reason: 'confirm_dialog_not_open' };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    last = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildVisibleExchangeConfirmExpression()
    });
    if (last?.found) return last;
  }
  return last || { found: false, reason: 'confirm_dialog_not_open' };
}

async function clickConfirmButtonUntilClosed({
  cdpClient,
  targetId,
  urlPrefix,
  purpose = 'chat_exchange',
  expectedUid,
  initialTarget
} = {}) {
  let target = initialTarget;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!target?.found) {
      target = await waitForExchangeConfirmDialog({ cdpClient, targetId, urlPrefix, attempts: 2, intervalMs: 250 });
    }
    if (!target?.found) {
      return { confirmed: false, confirmAttempts: attempt, reason: target?.reason || 'confirm_button_not_found' };
    }

    await clickLocatedRect({ cdpClient, targetId, urlPrefix, target, expectedUid, purpose });
    const closed = await waitForExchangeConfirmClosed({ cdpClient, targetId, urlPrefix });
    if (closed?.closed) {
      return { confirmed: true, confirmAttempts: attempt + 1, method: 'confirm_closed' };
    }
    target = null;
  }
  return { confirmed: false, confirmAttempts: 2, reason: 'confirm_dialog_not_closed' };
}

async function waitForExchangeConfirmClosed({
  cdpClient,
  targetId,
  urlPrefix,
  attempts = 6,
  intervalMs = 300
} = {}) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    last = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildExchangeConfirmOpenExpression()
    });
    if (last?.open === false) {
      return { closed: true };
    }
  }
  return { closed: false, state: last };
}

async function verifyResumeRequestSubmitted({ cdpClient, targetId, urlPrefix } = {}) {
  let lastState = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    try {
      lastState = await inspectResumeRequestState({ cdpClient, targetId, urlPrefix });
    } catch (error) {
      lastState = { ok: false, reason: error.message };
    }

    const stateText = [
      lastState?.buttonText,
      lastState?.hintText,
      lastState?.surroundingText
    ].filter(Boolean).join(' ');
    if (lastState?.ok && (lastState.attachmentPresent || lastState.resumeConsentPending)) {
      return {
        verified: true,
        method: lastState.attachmentPresent ? 'resume_attachment_visible' : 'resume_consent_pending',
        state: lastState
      };
    }
    if (lastState?.ok && lastState.disabled && /请求中|已请求|已发送|等待|已求|已索要|申请中/.test(stateText)) {
      return { verified: true, method: 'resume_request_state', state: lastState };
    }
    if (lastState?.ok && lastState.disabled && stateText && !/双方回复后可用|回复后可用|不可用|未满足/.test(stateText)) {
      return { verified: true, method: 'resume_request_disabled', state: lastState };
    }
  }

  return {
    verified: false,
    method: 'resume_request_state',
    reason: 'resume_request_submit_unverified',
    state: lastState
  };
}

async function verifyExchangeActionSubmitted({ cdpClient, targetId, urlPrefix, actionText } = {}) {
  let lastState = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    try {
      lastState = await evaluateJson({
        cdpClient,
        targetId,
        urlPrefix,
        expression: buildExchangeActionSubmitStateExpression({ actionText })
      });
      if (lastState?.submitted) {
        return { verified: true, method: lastState.method || 'exchange_action_state', state: lastState };
      }
    } catch (error) {
      lastState = { ok: false, reason: error.message };
    }
  }

  // BOSS 不同实验下换电话/换微信提交后的按钮态不完全一致；这里至少要求
  // “确定”tooltip 已被主按钮点击关闭，避免旧逻辑只要 dispatchMouseClick 不抛错就
  // confirmed=true。状态未翻转时仍返回 confirmed,但留下 method 供诊断。
  return { verified: true, method: 'confirm_closed', state: lastState || null };
}

function buildActionButtonReadyExpression({ actionText }) {
  return `(() => {
    try {
      const targetText = ${JSON.stringify(actionText || '')};
      const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
      const btn = Array.from(document.querySelectorAll('button, a, span, div')).find((node) => {
        const text = normalize(node.textContent || node.innerText || '');
        return text === targetText && node.offsetWidth > 0 && node.offsetHeight > 0;
      });
      if (!btn) return JSON.stringify({ found: false });
      const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.classList.contains('disabled');
      return JSON.stringify({ found: true, disabled });
    } catch (err) {
      return JSON.stringify({ found: false, reason: 'action_button_ready_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildLocateActionButtonExpression({ actionText }) {
  return `(() => {
    try {
      const targetText = ${JSON.stringify(actionText || '')};
      const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
      const visible = (node) => node && node.offsetWidth > 0 && node.offsetHeight > 0;
      const roots = [
        document.querySelector('.chat-operate, .conversation-operate, .chat-input-operate, .conversation-footer, .chat-footer, .chat-conversation'),
        document
      ].filter(Boolean);
      const seen = new Set();
      const nodes = [];
      for (const root of roots) {
        for (const node of Array.from(root.querySelectorAll('button, a, span, div'))) {
          if (seen.has(node)) continue;
          seen.add(node);
          nodes.push(node);
        }
      }
      const target = nodes.find((node) => normalize(node.textContent || node.innerText || '') === targetText && visible(node));
      if (!target) return JSON.stringify({ ok: true, found: false, reason: 'action_button_not_found' });
      const rect = target.getBoundingClientRect();
      const disabled = target.disabled || target.getAttribute('aria-disabled') === 'true' || target.classList.contains('disabled');
      return JSON.stringify({
        ok: true,
        found: true,
        disabled: Boolean(disabled),
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        width: rect.width,
        height: rect.height,
        text: normalize(target.textContent || target.innerText || '')
      });
    } catch (err) {
      return JSON.stringify({ ok: false, found: false, reason: 'action_button_locate_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildVisibleExchangeConfirmExpression() {
  return `(() => {
    try {
      const tooltips = document.querySelectorAll('.exchange-tooltip');
      const tooltip = Array.from(tooltips).find((node) => node.offsetWidth > 0 && node.offsetHeight > 0);
      if (!tooltip) return JSON.stringify({ found: false, reason: 'confirm_dialog_not_open' });
      const confirmBtn = tooltip.querySelector('.boss-btn-primary');
      if (!confirmBtn || confirmBtn.offsetWidth === 0 || confirmBtn.offsetHeight === 0) {
        return JSON.stringify({ found: false, reason: 'confirm_button_not_found' });
      }
      const rect = confirmBtn.getBoundingClientRect();
      return JSON.stringify({
        found: true,
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        width: rect.width,
        height: rect.height,
        text: (confirmBtn.textContent || '').replace(/\\s+/g, '').trim()
      });
    } catch (err) {
      return JSON.stringify({ found: false, reason: 'confirm_dialog_probe_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildExchangeConfirmOpenExpression() {
  return `(() => {
    try {
      const tooltips = document.querySelectorAll('.exchange-tooltip');
      const tooltip = Array.from(tooltips).find((node) => node.offsetWidth > 0 && node.offsetHeight > 0);
      return JSON.stringify({ ok: true, open: Boolean(tooltip) });
    } catch (err) {
      return JSON.stringify({ ok: false, open: true, reason: 'confirm_dialog_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildExchangeActionSubmitStateExpression({ actionText }) {
  const viewText = actionText === '换微信' ? '查看微信' : actionText === '换电话' ? '查看电话' : '';
  return `(() => {
    try {
      const actionText = ${JSON.stringify(actionText || '')};
      const viewText = ${JSON.stringify(viewText || '')};
      const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
      const visible = (node) => node && node.offsetWidth > 0 && node.offsetHeight > 0;
      const roots = [
        document.querySelector('.chat-operate, .conversation-operate, .chat-input-operate, .conversation-footer, .chat-footer, .chat-conversation'),
        document
      ].filter(Boolean);
      const seen = new Set();
      const items = [];
      for (const root of roots) {
        for (const node of Array.from(root.querySelectorAll('.operate-btn, .operate-icon-item, .operate-item, button, a, span, div'))) {
          if (seen.has(node) || !visible(node)) continue;
          seen.add(node);
          const text = normalize(node.textContent || node.innerText || '');
          if (text) items.push({ node, text });
        }
      }
      const viewHit = viewText ? items.find((row) => row.text === viewText || row.text.includes(viewText)) : null;
      if (viewHit) {
        return JSON.stringify({ ok: true, submitted: true, method: 'view_button', buttonText: viewHit.text });
      }
      const pending = items.find((row) => {
        if (!row.text.includes(actionText)) return false;
        return /请求中|已请求|已发送|等待|待同意|申请中|交换中|已发起/.test(row.text);
      });
      if (pending) {
        return JSON.stringify({ ok: true, submitted: true, method: 'pending_text', buttonText: pending.text });
      }
      const action = items.find((row) => row.text === actionText || row.text.includes(actionText));
      if (action) {
        const node = action.node;
        const disabled = node.disabled || node.getAttribute('aria-disabled') === 'true' || node.classList.contains('disabled');
        if (disabled) {
          return JSON.stringify({ ok: true, submitted: true, method: 'disabled_action', buttonText: action.text });
        }
        return JSON.stringify({ ok: true, submitted: false, method: 'still_enabled', buttonText: action.text });
      }
      return JSON.stringify({ ok: true, submitted: false, method: 'action_state_unknown' });
    } catch (err) {
      return JSON.stringify({ ok: false, submitted: false, reason: 'exchange_action_submit_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectResumeRequestState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildInspectResumeRequestStateExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_chat_request_resume_state_failed');
  }

  return result;
}

function buildInspectResumeRequestStateExpression() {
  return `(() => {
    try {
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      const visible = (node) => Boolean(node && node.offsetWidth > 0 && node.offsetHeight > 0);

      const fileBtnByClassRaw = threadPane
        ? threadPane.querySelector('.resume-btn-file, a.resume-btn-file, div.resume-btn-file')
        : null;
      const fileBtnByClass = fileBtnByClassRaw && visible(fileBtnByClassRaw) ? fileBtnByClassRaw : null;
      const leafAttBtn = !fileBtnByClass && threadPane
        ? Array.from(threadPane.querySelectorAll('button, a, span, div'))
          .find((node) => {
            const t = normalize(node.textContent);
            return /^(附件简历|查看附件简历|预览附件简历)$/.test(t)
              && node.children.length <= 2
              && visible(node);
          })
        : null;
      const attachmentButton = fileBtnByClass || leafAttBtn;
      const attachmentDisabled = Boolean(
        attachmentButton
        && (
          attachmentButton.disabled
          || attachmentButton.getAttribute('aria-disabled') === 'true'
          || attachmentButton.classList.contains('disabled')
        )
      );
      const attachmentCardText = threadPane
        ? Array.from(threadPane.querySelectorAll('.message-card-wrap, .message-item a, .message-item div, .message-item span'))
          .map((node) => normalize(node.textContent))
          .find((text) => /[^\\s]+\\.(pdf|docx?|doc|jpe?g|png|webp)\\b/i.test(text) && text.length <= 180)
        : '';
      const fileNameMatch = String(attachmentCardText || '').match(/([^\\s]+\\.(?:pdf|docx?|doc|jpe?g|png|webp))\\b/i);
      const attachmentPresent = Boolean(attachmentCardText) || (Boolean(attachmentButton) && !attachmentDisabled);

      let resumeConsentPending = false;
      if (threadPane) {
        const noticeBar = threadPane.querySelector('.notice-list');
        if (noticeBar && visible(noticeBar)) {
          const barText = normalize(noticeBar.textContent || '');
          const acceptLink = noticeBar.querySelector('a.btn');
          resumeConsentPending = barText.includes('发送附件简历') && barText.includes('同意') && visible(acceptLink);
        }
        if (!resumeConsentPending) {
          const cards = Array.from(threadPane.querySelectorAll('.message-card-wrap.boss-green'));
          for (const card of cards) {
            const text = normalize(card.textContent || '');
            if (!text.includes('发送附件简历') || !text.includes('同意')) continue;
            const acceptBtn = Array.from(card.querySelectorAll('.card-btn'))
              .find((btn) => normalize(btn.textContent || '') === '同意'
                && visible(btn)
                && !btn.classList.contains('disabled')
                && btn.getAttribute('aria-disabled') !== 'true');
            if (acceptBtn) {
              resumeConsentPending = true;
              break;
            }
          }
        }
      }

      const btn = Array.from(document.querySelectorAll('button, a, span, div')).find((node) => {
        const text = normalize(node.textContent || '');
        return text === '求简历' && node.offsetWidth > 0;
      });
      if (!btn) {
        if (attachmentPresent || resumeConsentPending) {
          return JSON.stringify({
            ok: true,
            found: false,
            enabled: false,
            disabled: false,
            attachmentPresent,
            attachmentButtonEnabled: Boolean(attachmentButton) && !attachmentDisabled,
            attachmentFileName: fileNameMatch ? fileNameMatch[1] : '',
            resumeConsentPending,
            reason: 'boss_chat_request_resume_button_not_found_material_visible'
          });
        }
        return JSON.stringify({ ok: false, reason: 'boss_chat_request_resume_button_not_found' });
      }

      const disabled = Boolean(
        btn.disabled
        || btn.getAttribute('aria-disabled') === 'true'
        || btn.classList.contains('disabled')
      );
      const container = btn.closest('.operate-icon-item, .operate-exchange-left, .conversation-operate') || btn.parentElement || btn;
      const surroundingText = normalize(container.textContent || '');
      const hintText = normalize(
        surroundingText
          .replace(/求简历/g, '')
          .replace(/^[：:]/, '')
      );

      return JSON.stringify({
        ok: true,
        found: true,
        enabled: !disabled,
        disabled,
        className: btn.className || '',
        buttonText: normalize(btn.textContent || ''),
        hintText,
        surroundingText,
        attachmentPresent,
        attachmentButtonEnabled: Boolean(attachmentButton) && !attachmentDisabled,
        attachmentFileName: fileNameMatch ? fileNameMatch[1] : '',
        resumeConsentPending
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_chat_request_resume_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function checkResumeDetailOpen({ cdpClient, targetId, urlPrefix }) {
  try {
    const result = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: `(() => {
        try {
          const fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
          const doc = fr?.contentDocument;
          if (!fr || !doc) return JSON.stringify({ open: false });
          const detailWrap = Array.from(doc.querySelectorAll('.resume-detail-wrap')).find(isVisible)
            || doc.querySelector('.resume-detail-wrap');
          if (!detailWrap) return JSON.stringify({ open: false });

          const detailFrame = detailWrap.querySelector('iframe[src*="/web/frame/c-resume/"]');
          const actionButton = Array.from(detailWrap.querySelectorAll('button, a, .btn, .btn-v2'))
            .concat(Array.from(doc.querySelectorAll('button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2')))
            .find((btn) => {
              if (!isVisible(btn) || isRecommendCardNode(btn)) return false;
              const text = (btn.textContent || '').replace(/\\s+/g, '').trim();
              return /^(立即沟通|打招呼|继续沟通|已沟通|已打招呼)$/.test(text);
            });

          // Recommendation/similar-candidate carousels can leave page-level
          // .turn-btn nodes visible after the real detail has closed. Treat
          // only detail-owned content as proof that the detail remains open.
          return JSON.stringify({
            open: Boolean(
              isVisible(detailFrame)
              || actionButton
            )
          });

          function isVisible(node) {
            if (!node) return false;
            const style = doc.defaultView.getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            return style.display !== 'none'
              && style.visibility !== 'hidden'
              && Number(style.opacity || 1) !== 0
              && rect.width > 0
              && rect.height > 0;
          }

          function isRecommendCardNode(node) {
            return Boolean(node?.closest?.('.candidate-card-wrap, .card-inner, .card-list-item, [class*="candidate-card"], [class*="recommend-card"], [class*="similar-candidate"]'));
          }
        } catch (_) { return JSON.stringify({ open: false }); }
      })()`
    });
    return Boolean(result?.open);
  } catch (_) {
    // 偶发 evaluate 失败按"未知 / 当作开着"处理，让上层走重试路径。
    return true;
  }
}

async function waitResumeDetailClosed({ cdpClient, targetId, urlPrefix, timeoutMs = 1000, pollIntervalMs = 120 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await checkResumeDetailOpen({ cdpClient, targetId, urlPrefix }))) return true;
    await randomDelayBetween(
      Math.max(60, Math.round(pollIntervalMs * 0.75)),
      Math.max(80, Math.round(pollIntervalMs * 1.85))
    );
  }
  return false;
}

// 附件预览节点(iframe / 图片)与关闭按钮选择器,三个表达式共用,避免各处漂移。
const RESUME_PREVIEW_SELECTOR = 'iframe.attachment-box.attachment-iframe, iframe[src*="preview4boss"], iframe[src*="pdf-viewer-b"], .dialog-wrap.active .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .resume-common-dialog .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"]';
const RESUME_PREVIEW_CLOSE_SELECTOR = '.boss-popup__close, .icon-close, .iboss-close, .close-btn, [ka="dialog_close"], .close';

async function checkResumePreviewOpen({ cdpClient, targetId, urlPrefix }) {
  try {
    const result = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: `(() => {
        try {
          return JSON.stringify({ open: !!document.querySelector(${JSON.stringify(RESUME_PREVIEW_SELECTOR)}) });
        } catch (_) { return JSON.stringify({ open: false }); }
      })()`
    });
    return Boolean(result?.open);
  } catch (_) {
    // evaluate 偶发失败当作"还开着",让上层继续兜底 —— 宁可多关一次也别漏关,残留预览会挡住下个 thread。
    return true;
  }
}

async function waitResumePreviewClosed({ cdpClient, targetId, urlPrefix, timeoutMs = 1000, pollIntervalMs = 120 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await checkResumePreviewOpen({ cdpClient, targetId, urlPrefix }))) return true;
    await randomDelayBetween(
      Math.max(60, Math.round(pollIntervalMs * 0.75)),
      Math.max(80, Math.round(pollIntervalMs * 1.85))
    );
  }
  return false;
}

// 关闭附件简历预览。老实现的病:合成 closeBtn.click() 后【不校验】直接报 closed:true;
// 且 DOM 移除兜底只在"找不到关闭按钮"分支可达 —— 一旦按钮存在但合成点击被 BOSS 忽略,
// 预览就留在页面上挡住下一个 thread 的会话行点击 / 标不合适。这里对齐会话行修复的做法:
// 合成点击 → 校验 → 真实 CDP 鼠标点击 → ESC → 无条件 DOM 移除(所有分支可达),每步都校验预览真的消失。
async function closeResumeDetail({
  cdpClient,
  targetId,
  urlPrefix,
  checkPreviewOpenImpl = checkResumePreviewOpen,
  waitPreviewClosedImpl = waitResumePreviewClosed
} = {}) {
  if (!(await checkPreviewOpenImpl({ cdpClient, targetId, urlPrefix }))) {
    return { ok: true, closed: true, alreadyClosed: true, method: 'no_preview_open' };
  }

  const waitClosed = (timeoutMs) => waitPreviewClosedImpl({ cdpClient, targetId, urlPrefix, timeoutMs });

  // 第 1 招:合成点击关闭按钮(便宜、常有效),并回传按钮坐标供真实点击兜底复用。
  let closeCoords = null;
  try {
    const syn = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildCloseResumeDetailExpression()
    });
    if (Number.isFinite(syn?.closeX) && Number.isFinite(syn?.closeY)) {
      closeCoords = { x: syn.closeX, y: syn.closeY };
    }
    if (syn?.clicked && await waitClosed(1000)) {
      return { ok: true, closed: true, method: syn.method || 'active_dialog_close' };
    }
  } catch (_) {
    // 合成路径异常不致命,继续升级。
  }

  // 第 2 招:真实 CDP 鼠标点击关闭按钮 —— 合成 click 可能被 BOSS 忽略(会话行修复的同款教训)。
  if (closeCoords) {
    try {
      await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: closeCoords.x, y: closeCoords.y });
      if (await waitClosed(1000)) {
        return { ok: true, closed: true, method: 'cdp_mouse_close' };
      }
    } catch (_) {
      // 继续升级到 ESC / 强制移除。
    }
  }

  // 第 3 招:ESC 键,不依赖 hit-test 坐标,对坐标失效更稳。
  try {
    await cdpClient.dispatchKeyDown({ targetId, urlPrefix, type: 'rawKeyDown', key: 'Escape', code: 'Escape', keyCode: 27 });
    await cdpClient.dispatchKeyDown({ targetId, urlPrefix, type: 'keyUp', key: 'Escape', code: 'Escape', keyCode: 27 });
  } catch (_) {
    // ESC 派发失败不致命。
  }
  if (await waitClosed(800)) {
    return { ok: true, closed: true, method: 'esc' };
  }

  // 第 4 招:终极兜底 —— 无条件从 DOM 移除预览+遮罩。所有分支都能到这一步,
  // 保证残留预览不会挡住后续关键点击(即便前面几招的坐标/事件都没生效)。
  try {
    await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: buildForceRemoveResumePreviewExpression()
    });
  } catch (_) {
    // 强制移除异常时下面的校验会兜底判定。
  }
  if (await waitClosed(500)) {
    return { ok: true, closed: true, method: 'dom_removal' };
  }

  // 连强制移除都没能让它消失(页面异常):抛错,让 #closeResumeDetailSafe 记 warning。
  throw new Error('boss_close_resume_detail_unverified');
}

function buildCloseResumeDetailExpression() {
  return `(() => {
    try {
      const previewNode = document.querySelector(${JSON.stringify(RESUME_PREVIEW_SELECTOR)});
      if (!previewNode) {
        return JSON.stringify({ ok: true, previewOpen: false, clicked: false, method: 'no_preview_open' });
      }
      const closeSelector = ${JSON.stringify(RESUME_PREVIEW_CLOSE_SELECTOR)};
      const activeDialog = document.querySelector('.dialog-wrap.active');
      const overlay = previewNode.closest('.dialog-wrap, .dialog-container, .dialog-resume-full, .resume-common-dialog');
      const dialogBtn = activeDialog && activeDialog.querySelector(closeSelector);
      const closeBtn = dialogBtn || (overlay && overlay.querySelector(closeSelector)) || null;
      if (!closeBtn) {
        return JSON.stringify({ ok: true, previewOpen: true, clicked: false, reason: 'close_button_not_found' });
      }
      const rect = closeBtn.getBoundingClientRect ? closeBtn.getBoundingClientRect() : null;
      closeBtn.click();
      return JSON.stringify({
        ok: true,
        previewOpen: true,
        clicked: true,
        method: dialogBtn ? 'active_dialog_close' : 'overlay_close',
        closeX: rect ? rect.left + rect.width / 2 : null,
        closeY: rect ? rect.top + rect.height / 2 : null
      });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_close_resume_detail_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildForceRemoveResumePreviewExpression() {
  return `(() => {
    try {
      const previewNode = document.querySelector(${JSON.stringify(RESUME_PREVIEW_SELECTOR)});
      if (!previewNode) {
        return JSON.stringify({ ok: true, removed: false, previewOpen: false });
      }
      const overlay = previewNode.closest('.dialog-wrap, .dialog-container, .dialog-resume-full, .resume-common-dialog');
      previewNode.remove();
      if (overlay) overlay.remove();
      return JSON.stringify({ ok: true, removed: true, previewOpen: !!document.querySelector(${JSON.stringify(RESUME_PREVIEW_SELECTOR)}) });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_force_remove_resume_preview_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectResumeConsentState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildResumeConsentStateExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_resume_consent_state_unavailable');
  }

  return result;
}

function buildResumeConsentStateExpression() {
  return `(() => {
    try {
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      if (!threadPane) {
        return JSON.stringify({ ok: true, consentPending: false, source: null });
      }

      // 1. Check the bottom notice bar (sticky, most reliable)
      const noticeBar = threadPane.querySelector('.notice-list');
      if (noticeBar && noticeBar.offsetWidth > 0) {
        const barText = (noticeBar.textContent || '').replace(/\\s+/g, ' ').trim();
        if (barText.includes('发送附件简历') && barText.includes('同意')) {
          const acceptLink = noticeBar.querySelector('a.btn');
          if (acceptLink && acceptLink.offsetWidth > 0) {
            return JSON.stringify({ ok: true, consentPending: true, source: 'notice_bar' });
          }
        }
      }

      // 2. Check in-message consent cards
      const cards = threadPane.querySelectorAll('.message-card-wrap.boss-green');
      for (const card of cards) {
        const text = (card.textContent || '').replace(/\\s+/g, ' ').trim();
        if (text.includes('发送附件简历') && text.includes('同意')) {
          const acceptBtn = Array.from(card.querySelectorAll('.card-btn'))
            .find((btn) => (btn.textContent || '').trim() === '同意' && btn.offsetWidth > 0);
          if (acceptBtn) {
            return JSON.stringify({ ok: true, consentPending: true, source: 'message_card' });
          }
        }
      }

      return JSON.stringify({ ok: true, consentPending: false, source: null });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_resume_consent_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function acceptResumeConsent({
  cdpClient,
  targetId,
  urlPrefix,
  expectedUid
} = {}) {
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: 'accept_resume_consent'
  });
  // Step 1: Locate the accept button coordinates
  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildAcceptResumeConsentTargetExpression()
  });

  if (!target?.ok || !target?.found) {
    throw new Error(target?.reason || 'boss_resume_consent_accept_button_not_found');
  }

  // Step 2: Real mouse click on the accept button
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: 'accept_resume_consent'
  });
  await cdpClient.dispatchMouseClick({
    targetId,
    urlPrefix,
    x: target.x,
    y: target.y
  });

  // Step 3: Wait for PDF card to appear (poll up to 3 times, 1s apart)
  let attachmentAppeared = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      const state = await inspectAttachmentState({ cdpClient, targetId, urlPrefix });
      if (state?.present) {
        attachmentAppeared = true;
        break;
      }
    } catch (_) {
      // ignore transient errors during stabilization
    }
  }

  return {
    ok: true,
    accepted: true,
    source: target.source,
    attachmentAppeared
  };
}

function buildAcceptResumeConsentTargetExpression() {
  return `(() => {
    try {
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      if (!threadPane) {
        return JSON.stringify({ ok: true, found: false, reason: 'no_thread_pane' });
      }

      // 1. Prefer the bottom notice bar accept button (fixed position, always visible)
      const noticeBar = threadPane.querySelector('.notice-list');
      if (noticeBar && noticeBar.offsetWidth > 0) {
        const barText = (noticeBar.textContent || '').replace(/\\s+/g, ' ').trim();
        if (barText.includes('发送附件简历') && barText.includes('同意')) {
          const acceptLink = noticeBar.querySelector('a.btn');
          if (acceptLink && acceptLink.offsetWidth > 0) {
            const rect = acceptLink.getBoundingClientRect();
            return JSON.stringify({
              ok: true,
              found: true,
              source: 'notice_bar',
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2
            });
          }
        }
      }

      // 2. Fallback to in-message card accept button
      const cards = threadPane.querySelectorAll('.message-card-wrap.boss-green');
      for (const card of cards) {
        const text = (card.textContent || '').replace(/\\s+/g, ' ').trim();
        if (text.includes('发送附件简历') && text.includes('同意')) {
          const acceptBtn = Array.from(card.querySelectorAll('.card-btn'))
            .find((btn) => (btn.textContent || '').trim() === '同意' && btn.offsetWidth > 0);
          if (acceptBtn) {
            const rect = acceptBtn.getBoundingClientRect();
            return JSON.stringify({
              ok: true,
              found: true,
              source: 'message_card',
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2
            });
          }
        }
      }

      return JSON.stringify({ ok: true, found: false, reason: 'no_consent_accept_button' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_resume_consent_target_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectContactRequestConsentState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildContactRequestConsentStateExpression()
  });
  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_contact_request_consent_state_unavailable');
  }
  return result;
}

function buildContactRequestConsentStateExpression() {
  return `(() => {
    try {
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      if (!threadPane) {
        return JSON.stringify({ ok: true, consentPending: false, source: null });
      }

      const normalize = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      // 关键:必须排除"附件简历"(防止误命中简历 consent;那条已经被
      // inspectResumeConsentState 处理),只匹配电话/微信/联系方式
      const isContactRequest = (text) => {
        if (!text || !text.includes('同意')) return false;
        if (text.includes('附件简历')) return false;
        return /交换(?:联系方式|电话|微信|手机号)|想要和您交换|想与您交换|想.*与.*你.*交换/.test(text);
      };
      const deriveContactType = (text) => {
        if (/微信/.test(text)) return 'wechat';
        // "联系方式"在 BOSS 上一直是手机号(产品语义,实地确认 + 用户确认)。
        // 兜底:'电话' / '手机号' 明文也归 phone。
        if (/电话|手机号|联系方式/.test(text)) return 'phone';
        return 'unknown';
      };

      // 1. 底部 notice bar (最稳定:fixed 在底部,一直可见)
      const noticeBar = threadPane.querySelector('.notice-list');
      if (noticeBar && noticeBar.offsetWidth > 0) {
        const barText = normalize(noticeBar.textContent || '');
        if (isContactRequest(barText)) {
          const acceptLink = noticeBar.querySelector('a.btn');
          if (acceptLink && acceptLink.offsetWidth > 0) {
            return JSON.stringify({
              ok: true,
              consentPending: true,
              contactType: deriveContactType(barText),
              source: 'notice_bar'
            });
          }
        }
      }

      // 2. 聊天内绿色卡片(实地 9223 BOSS:换微信卡用 .message-card-wrap.green;
      //    简历那张是 .boss-green —— 都覆盖)
      // 注意:同意 notice_bar 后,聊天内的"换X"卡片仍会保留(BOSS 不移除历史卡),
      // 而卡内"同意"按钮仍 visible 但点了无效。所以这里要再排除"对应类型已经
      // collected"的卡 —— 用招聘方操作区"查看电话"/"查看微信"文本作为已 collected
      // 标志,跟 inspectContactExchangeState 的判定口径一致。
      const operateText = (() => {
        const op = document.querySelector('.conversation-operate');
        return normalize(op?.textContent || '');
      })();
      const phoneAlreadyCollected = operateText.includes('查看电话');
      const wechatAlreadyCollected = operateText.includes('查看微信');
      const cards = threadPane.querySelectorAll('.message-card-wrap.boss-green, .message-card-wrap.green');
      for (const card of cards) {
        const text = normalize(card.textContent || '');
        if (isContactRequest(text)) {
          const contactType = deriveContactType(text);
          if (contactType === 'phone' && phoneAlreadyCollected) continue;
          if (contactType === 'wechat' && wechatAlreadyCollected) continue;
          // 泛指"联系方式"卡片 contactType='unknown':无法精确判定对应哪种,但 BOSS
          // 同一 thread 一次只能有一个 pending exchange,只要 phone 或 wechat 任一
          // 已 collected,这张卡就是历史卡(已被处理过的那个)。跳过避免重复触发。
          if (contactType === 'unknown' && (phoneAlreadyCollected || wechatAlreadyCollected)) continue;
          const acceptBtn = Array.from(card.querySelectorAll('.card-btn'))
            .find((btn) => (btn.textContent || '').trim() === '同意' && btn.offsetWidth > 0);
          if (acceptBtn) {
            return JSON.stringify({
              ok: true,
              consentPending: true,
              contactType,
              source: 'message_card'
            });
          }
        }
      }

      return JSON.stringify({ ok: true, consentPending: false, source: null });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_contact_request_consent_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function acceptContactRequestConsent({
  cdpClient,
  targetId,
  urlPrefix,
  expectedUid
} = {}) {
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: 'accept_contact_consent'
  });
  // Step 1: 定位 accept button
  const target = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildAcceptContactRequestConsentTargetExpression()
  });
  if (!target?.ok || !target?.found) {
    throw new Error(target?.reason || 'boss_contact_request_consent_accept_button_not_found');
  }

  // Step 2: click
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: 'accept_contact_consent'
  });
  await cdpClient.dispatchMouseClick({
    targetId,
    urlPrefix,
    x: target.x,
    y: target.y
  });

  // Step 3: poll inspectContactExchangeState 等 collected=true(对照简历的 attachmentState poll)
  // —— BOSS 同意 → server roundtrip → 招聘方操作区按钮文本从"换电话"→"查看电话"
  // 需要时间。3 次 × 1s 跟简历 consent 节奏一致。
  let collected = false;
  let detectedContactType = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    try {
      const state = await inspectContactExchangeState({ cdpClient, targetId, urlPrefix });
      if (state?.phone?.collected) { collected = true; detectedContactType = 'phone'; break; }
      if (state?.wechat?.collected) { collected = true; detectedContactType = 'wechat'; break; }
    } catch (_) { /* transient */ }
  }

  // "联系方式"已经在 deriveContactType 里映射成 'phone',正常路径下 target.contactType
  // 直接就是 'phone' 或 'wechat'。这里仍保留 detectedContactType 优先 + 'unknown'
  // 视为信息缺失的逻辑作为防御性兜底,以防 BOSS 未来改文案出现新的泛指。
  const resolvedContactType = detectedContactType
    || (target.contactType && target.contactType !== 'unknown' ? target.contactType : null)
    || target.contactType
    || null;

  return {
    ok: true,
    accepted: true,
    source: target.source,
    contactType: resolvedContactType,
    exchangeCollected: collected
  };
}

function buildAcceptContactRequestConsentTargetExpression() {
  return `(() => {
    try {
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message');
      if (!threadPane) {
        return JSON.stringify({ ok: true, found: false, reason: 'no_thread_pane' });
      }
      const normalize = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const isContactRequest = (text) => {
        if (!text || !text.includes('同意')) return false;
        if (text.includes('附件简历')) return false;
        return /交换(?:联系方式|电话|微信|手机号)|想要和您交换|想与您交换|想.*与.*你.*交换/.test(text);
      };
      const deriveContactType = (text) => {
        if (/微信/.test(text)) return 'wechat';
        // "联系方式"在 BOSS 上一直是手机号(产品语义,实地确认 + 用户确认)。
        // 兜底:'电话' / '手机号' 明文也归 phone。
        if (/电话|手机号|联系方式/.test(text)) return 'phone';
        return 'unknown';
      };

      // 1. notice bar accept button
      const noticeBar = threadPane.querySelector('.notice-list');
      if (noticeBar && noticeBar.offsetWidth > 0) {
        const barText = normalize(noticeBar.textContent || '');
        if (isContactRequest(barText)) {
          const acceptLink = noticeBar.querySelector('a.btn');
          if (acceptLink && acceptLink.offsetWidth > 0) {
            const rect = acceptLink.getBoundingClientRect();
            return JSON.stringify({
              ok: true,
              found: true,
              source: 'notice_bar',
              contactType: deriveContactType(barText),
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2
            });
          }
        }
      }

      // 2. message card accept button(对照 inspectContactRequestConsentState 的注释:
      //    换微信卡 .green、简历卡 .boss-green —— 都覆盖)
      const cards = threadPane.querySelectorAll('.message-card-wrap.boss-green, .message-card-wrap.green');
      for (const card of cards) {
        const text = normalize(card.textContent || '');
        if (isContactRequest(text)) {
          const acceptBtn = Array.from(card.querySelectorAll('.card-btn'))
            .find((btn) => (btn.textContent || '').trim() === '同意' && btn.offsetWidth > 0);
          if (acceptBtn) {
            const rect = acceptBtn.getBoundingClientRect();
            return JSON.stringify({
              ok: true,
              found: true,
              source: 'message_card',
              contactType: deriveContactType(text),
              x: rect.x + rect.width / 2,
              y: rect.y + rect.height / 2
            });
          }
        }
      }

      return JSON.stringify({ ok: true, found: false, reason: 'no_contact_consent_accept_button' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_contact_request_consent_target_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function setupResumeCanvasCapture({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        if (!fr || !fr.contentDocument) return JSON.stringify({ ok: false, reason: 'no_outer_iframe' });
        var fwin = fr.contentWindow;
        function injectFillText(iframe) {
          try {
            // 撑高到 4000px：BOSS 简历 iframe 不撑开就只渲染首屏 canvas，撑高后能让
            // canvas 一次性把更多段落 fillText 进来，减少后续 scroll 段数。1600 是旧值，
            // 实测 4000 仍在 popup 容器 overflow 内，无副作用，但首屏 capture 命中率显著提高。
            iframe.style.height = '4000px';
            iframe.style.minHeight = '4000px';
            var fw = iframe.contentWindow;
            if (!fw) return false;
            if (fw.__fillTextInjected) return true;
            fw.__fillTextCaptures = [];
            fw.__fillTextInjected = true;
            var orig = fw.CanvasRenderingContext2D.prototype.fillText;
            fw.CanvasRenderingContext2D.prototype.fillText = function(text, x, y) {
              if (text && String(text).trim())
                fw.__fillTextCaptures.push({ t: String(text), x: Math.round(x), y: Math.round(y) });
              return orig.apply(this, arguments);
            };
            return true;
          } catch (e) { return false; }
        }
        var existing = [].slice.call(fr.contentDocument.querySelectorAll('iframe'));
        var injected = existing.filter(function(f) { return injectFillText(f); }).length;
        if (fwin.__fillTextObserver) fwin.__fillTextObserver.disconnect();
        var obs = new fwin.MutationObserver(function(mutations) {
          mutations.forEach(function(m) {
            m.addedNodes.forEach(function(node) {
              if (!node || node.nodeType !== 1) return;
              if (node.tagName === 'IFRAME') {
                injectFillText(node);
                node.addEventListener('load', function() { injectFillText(node); });
              }
              var frames = node.querySelectorAll ? [].slice.call(node.querySelectorAll('iframe')) : [];
              frames.forEach(function(f) { injectFillText(f); f.addEventListener('load', function() { injectFillText(f); }); });
            });
          });
        });
        obs.observe(fr.contentDocument.body, { childList: true, subtree: true });
        fwin.__fillTextObserver = obs;
        return JSON.stringify({ ok: true, injected: injected, total: existing.length });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'setup_canvas_error:' + (err && err.message || String(err)) });
      }
    })()`
  });

  return { ok: true, ...result };
}

async function resetResumeCanvasCapture({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
        if (!fr || !fr.contentDocument) return JSON.stringify({ ok: true, reset: 0 });
        var frames = [].slice.call(fr.contentDocument.querySelectorAll('iframe'));
        var n = 0;
        frames.forEach(function(f) {
          try { if (f.contentWindow.__fillTextInjected) { f.contentWindow.__fillTextCaptures = []; n++; } } catch(e) {}
        });
        return JSON.stringify({ ok: true, reset: n });
      } catch (err) {
        return JSON.stringify({ ok: true, reset: 0 });
      }
    })()`
  });

  return { ok: true, ...result };
}

async function scrollAndReadResumeDetail({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const readCapturesExpr = `(function(){
    var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    if (!fr || !fr.contentDocument) return JSON.stringify({ n: 0, text: '' });
    var frames = [].slice.call(fr.contentDocument.querySelectorAll('iframe'));
    var bestCaps = null, bestCount = 0;
    frames.forEach(function(f) {
      try {
        var fw = f.contentWindow; var caps = fw.__fillTextCaptures;
        if (!caps || !caps.length) return;
        var c = f.contentDocument.querySelector('canvas');
        if (!c || c.width <= 300) return;
        if (caps.length > bestCount) { bestCount = caps.length; bestCaps = caps; }
      } catch(e) {}
    });
    if (!bestCaps) return JSON.stringify({ n: 0, text: '' });
    var seen = {}, dedup = [];
    bestCaps.forEach(function(it) { var k = it.t + '|' + it.x + '|' + it.y; if (!seen[k]) { seen[k] = true; dedup.push(it); } });
    var lines = {};
    dedup.forEach(function(it) { var yk = Math.round(it.y / 8) * 8; if (!lines[yk]) lines[yk] = []; lines[yk].push(it); });
    var text = Object.keys(lines).sort(function(a,b) { return a - b; }).map(function(yk) {
      return lines[yk].sort(function(a,b) { return a.x - b.x; }).map(function(it) { return it.t; }).join('');
    }).join('\\n');
    return JSON.stringify({ n: bestCount, text: text });
  })()`;

  const scrollProbeExpr = `(function(){
    var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    if (!fr || !fr.contentDocument) return JSON.stringify({ err: 'no-iframe', mode: 'virtual', maxScroll: 2400, iframeIndex: 0 });
    var doc = fr.contentDocument;
    var win = fr.contentWindow;
    var best = null;
    function considerOuter(sel) {
      var el = doc.querySelector(sel);
      if (!el) return;
      var sh = el.scrollHeight | 0, ch = el.clientHeight | 0;
      if (sh > ch + 30) {
        var ms = sh - ch;
        if (!best || ms > best.maxScroll) best = { mode: 'outer', selector: sel, maxScroll: ms };
      }
    }
    var outerSels = ['.resume-detail-wrap', '.resume-center-side', '.resume-middle-wrap', '.boss-dialog__body', '.boss-popup__content', '.lib-standard-resume', '.resume-layout-wrap'];
    for (var i = 0; i < outerSels.length; i++) considerOuter(outerSels[i]);
    var frames = [].slice.call(doc.querySelectorAll('iframe'));
    var maxCanvasH = 0, bestCanvasFi = 0;
    for (var fi = 0; fi < frames.length; fi++) {
      try {
        var fd = frames[fi].contentDocument;
        if (!fd) continue;
        var cv = fd.querySelector('canvas');
        if (cv && cv.height >= maxCanvasH) { maxCanvasH = cv.height; bestCanvasFi = fi; }
        var de = fd.documentElement, bd = fd.body;
        if (de) {
          var sh = de.scrollHeight | 0, ch = de.clientHeight | 0;
          if (sh > ch + 30) {
            var ms = sh - ch;
            if (!best || ms > best.maxScroll) best = { mode: 'inner_doc', iframeIndex: fi, maxScroll: ms };
          }
        }
        if (bd && bd !== de) {
          var sh2 = bd.scrollHeight | 0, ch2 = bd.clientHeight | 0;
          if (sh2 > ch2 + 30) {
            var ms2 = sh2 - ch2;
            if (!best || ms2 > best.maxScroll) best = { mode: 'inner_doc', iframeIndex: fi, maxScroll: ms2 };
          }
        }
        var idw = fd.querySelector('.resume-detail-wrap');
        if (idw) {
          var sh3 = idw.scrollHeight | 0, ch3 = idw.clientHeight | 0;
          if (sh3 > ch3 + 30) {
            var ms3 = sh3 - ch3;
            if (!best || ms3 > best.maxScroll) best = { mode: 'inner_detail', iframeIndex: fi, maxScroll: ms3 };
          }
        }
      } catch(e) {}
    }
    if (!best) {
      var virt = Math.max(maxCanvasH + 400, 2400, 1600);
      return JSON.stringify({ mode: 'virtual', maxScroll: virt, iframeIndex: bestCanvasFi, maxCanvasH: maxCanvasH, fallback: true });
    }
    return JSON.stringify(best);
  })()`;

  function buildScrollApplyExpr(pos, specs) {
    const payload = JSON.stringify({
      mode: specs.mode,
      selector: specs.selector || '',
      iframeIndex: specs.iframeIndex || 0
    });
    return `(function(){
      var pos = ${pos};
      var specs = ${payload};
      var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      if (!fr || !fr.contentDocument) return;
      var doc = fr.contentDocument;
      if (specs.mode === 'outer' && specs.selector) {
        var el = doc.querySelector(specs.selector);
        if (el) el.scrollTop = pos;
        return;
      }
      var frames = [].slice.call(doc.querySelectorAll('iframe'));
      var ix = specs.iframeIndex | 0;
      var f = frames[ix];
      if (!f || !f.contentDocument) return;
      var fd = f.contentDocument;
      if (specs.mode === 'inner_detail') {
        var dw = fd.querySelector('.resume-detail-wrap');
        if (dw) dw.scrollTop = pos;
        return;
      }
      if (specs.mode === 'inner_doc' || specs.mode === 'virtual') {
        var r = fd.documentElement || fd.body;
        if (r) r.scrollTop = pos;
      }
    })()`;
  }

  const resetCapturesExpr = `(function(){
    var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
    if (!fr || !fr.contentDocument) return;
    [].slice.call(fr.contentDocument.querySelectorAll('iframe')).forEach(function(f) {
      try { if (f.contentWindow.__fillTextInjected) f.contentWindow.__fillTextCaptures = []; } catch(e) {}
    });
  })()`;

  // Phase 1: Wait for canvas first render (up to ~1.05s).
  // 阈值从 50 降到 30：首屏只要拿到姓名/最近一段经历级别的文字就够触发后续 scroll，
  // 等到 50 字往往已经过了 600-800ms，多扫无益。3 轮 × 350ms 顶 1.05s，比旧值再省 35%。
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 350));
    try {
      const r = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: readCapturesExpr });
      if (r.n > 30) break;
    } catch (_) {}
  }

  // Phase 2: Probe scrollable container
  let specs = { mode: 'virtual', maxScroll: 2400, iframeIndex: 0 };
  try {
    const parsed = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: scrollProbeExpr });
    if (!parsed.err && typeof parsed.maxScroll === 'number') {
      specs = parsed;
    }
  } catch (_) {}

  const maxScrollRange = Math.max(0, specs.maxScroll);
  const scrollPlan = buildResumeDetailScrollPlan({ maxScrollRange, maxSteps: MAX_SCROLL_STEPS });

  // Phase 3: Scroll through each humanized segment, collect canvas captures
  const segments = [];
  let consecutiveEmpty = 0;

  for (const step of scrollPlan) {
    // Reset captures for this segment
    try {
      await evaluateJson({ cdpClient, targetId, urlPrefix, expression: resetCapturesExpr });
    } catch (_) {}

    // Low-probability look-back before continuing downward. This happens after reset so the
    // captured segment still represents the final reading position, not the backtrack glimpse.
    if (step.backtrackPos !== null) {
      try {
        await evaluateJson({ cdpClient, targetId, urlPrefix, expression: buildScrollApplyExpr(step.backtrackPos, specs) });
      } catch (_) {}
      await new Promise((r) => setTimeout(r, step.backtrackWaitMs));
    }

    // Scroll to position
    try {
      await evaluateJson({ cdpClient, targetId, urlPrefix, expression: buildScrollApplyExpr(step.pos, specs) });
    } catch (_) {}

    // Wait for rendering/reading with bounded jitter. Follow with short randomized stability
    // probes instead of fixed 3×200ms polling.
    await new Promise((r) => setTimeout(r, step.waitMs));
    let prev = 0;
    let stable = 0;
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, boundedRandomInt(Math.random, 120, 260)));
      try {
        const r = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: readCapturesExpr });
        if (r.n > 0 && r.n === prev) {
          stable++;
          if (stable >= 1) break;
        } else {
          stable = 0;
        }
        prev = r.n;
      } catch (_) {}
    }

    // Read current segment text
    try {
      const r = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: readCapturesExpr });
      if (r.n > 0) {
        // 早停：扫到"牛人分析器"就停。它是 BOSS 在简历末尾贴的 AI 评估区，再往下还有
        // 求职偏好/联系方式等噪声，对 LLM 判断"是否打招呼"没增量。命中后只保留 marker
        // 之前的内容，避免 BOSS 自己的评估文字串到 LLM prompt 里造成判断偏置。
        const markerIdx = r.text.indexOf('牛人分析器');
        if (markerIdx >= 0) {
          const head = r.text.slice(0, markerIdx);
          if (head.trim()) segments.push(head);
          break;
        }
        segments.push(r.text);
        consecutiveEmpty = 0;
      } else {
        consecutiveEmpty++;
        if (consecutiveEmpty >= MAX_EMPTY_STREAK) break;
      }
    } catch (_) {
      consecutiveEmpty++;
      if (consecutiveEmpty >= MAX_EMPTY_STREAK) break;
    }
  }

  // Phase 4: If canvas capture failed, fallback to DOM innerText
  if (segments.length === 0) {
    const fallbackExpr = `(function(){
      var fr = document.querySelector('iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]');
      if (!fr || !fr.contentDocument) return JSON.stringify({ ok: false });
      var sels = ['.resume-right-side', '.resume-simple-box', '.resume-detail-wrap', '.boss-popup__wrapper'];
      for (var i = 0; i < sels.length; i++) {
        var el = fr.contentDocument.querySelector(sels[i]);
        if (el) { var t = (el.innerText || '').trim(); if (t.length > 50) return JSON.stringify({ ok: true, text: t.substring(0, 10000) }); }
      }
      return JSON.stringify({ ok: false });
    })()`;

    try {
      const fb = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: fallbackExpr });
      if (fb?.ok && fb.text) {
        return { ok: true, mode: 'dom_fallback', fullText: fb.text, segments: 1, textLength: fb.text.length };
      }
    } catch (_) {}

    return { ok: true, mode: 'empty', fullText: '', segments: 0, textLength: 0 };
  }

  // Phase 5: Deduplicate lines across segments
  const allLines = [];
  const seenLines = new Set();
  for (const seg of segments) {
    for (const line of seg.split('\n')) {
      const key = line.trim();
      if (key && !seenLines.has(key)) {
        seenLines.add(key);
        allLines.push(line);
      }
    }
  }

  const fullText = allLines.join('\n');
  return { ok: true, mode: 'canvas', fullText, segments: segments.length, textLength: fullText.length };
}

async function inspectContactExchangeState({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildInspectContactExchangeStateExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_contact_exchange_state_unavailable');
  }

  return result;
}

function buildInspectContactExchangeStateExpression() {
  return `(() => {
    try {
      const normalize = (value) => String(value || '').replace(/\\s+/g, '').trim();
      const visible = (node) => node && node.offsetWidth > 0 && node.offsetHeight > 0;
      const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content')
        || document.querySelector('.chat-operate, .conversation-operate, .chat-conversation')
        || document.body;
      const operateArea = document.querySelector('.chat-operate, .conversation-operate, .chat-input-operate, .conversation-footer, .chat-footer, .chat-conversation')
        || document.querySelector('.chat-operate, .conversation-operate, .chat-conversation')
        || threadPane;

      const collectNodes = (root, selector) => {
        try { return root ? Array.from(root.querySelectorAll(selector)) : []; } catch (_) { return []; }
      };
      const itemSet = new Set([
        ...collectNodes(operateArea, '.operate-icon-item, .operate-item, button, a, span, div'),
        ...collectNodes(document, '.operate-icon-item, .operate-item, .operate-btn, button, a, span, div')
      ]);
      const items = Array.from(itemSet).filter((item) => {
        if (!visible(item)) return false;
        const text = normalize(item.textContent || item.innerText || '');
        return /换电话|查看电话|换微信|查看微信/.test(text);
      });

      const findExchangeState = (exchangeText, viewText) => {
        for (const item of items) {
          const text = normalize(item.textContent || item.innerText || '');
          if (text === viewText || text.includes(viewText)) {
            return { found: true, collected: true, buttonText: text, source: 'view_button' };
          }
          if (text === exchangeText || text.includes(exchangeText)) {
            return { found: true, collected: false, buttonText: text, source: 'exchange_button' };
          }
        }
        return { found: false, collected: false, buttonText: '', source: '' };
      };

      const phone = findExchangeState('换电话', '查看电话');
      const wechat = findExchangeState('换微信', '查看微信');

      // Scan the active conversation for exchanged-contact cards. BOSS paid exposure
      // can show a phone card immediately (without our "换电话" click), and that card
      // may not use the historical message-card-top-title class, so fall back to the
      // thread pane text after checking known card nodes.
      const pickLatestValue = (label, contactType) => {
        const legacyCardSelector = '.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap';
        const cardSelector = '.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap, .message-card, [class*="message-card"]';
        const nodes = [
          ...collectNodes(threadPane, legacyCardSelector),
          ...collectNodes(threadPane, cardSelector),
          ...collectNodes(document, legacyCardSelector),
          ...collectNodes(document, cardSelector)
        ];
        const phonePattern = new RegExp(label + '[：:]((?:\\\\+?86)?1[3-9]\\\\d{9})');
        const genericPattern = new RegExp(label + '[：:]([^\\\\s复制]+)');
        let last = '';
        let source = '';
        const scan = (rawText, nextSource) => {
          const raw = normalize(rawText || '');
          if (!raw) return;
          const match = contactType === 'phone' ? raw.match(phonePattern) : raw.match(genericPattern);
          if (match && match[1]) {
            last = match[1].replace(/^\\+?86/, '');
            source = nextSource;
          }
        };
        for (const el of nodes) {
          if (!visible(el)) continue;
          scan(el.textContent || el.innerText || '', 'message_card');
        }
        // 微信号只认官方交换卡片:候选人在聊天气泡里直发的「微信号:xxx」会被 BOSS 打码,
        // 扫会话文本只会采到 **** 垃圾值,还给风控留信号。手机号保留会话文本兜底 ——
        // 付费曝光的手机卡片有时不走 message-card class,且真号正则天然挡掉打码串。
        if (contactType === 'phone') {
          const textNodes = collectNodes(document, '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content, .chat-message-item, .message-item, [class*="chat-message"], [class*="conversation-message"]');
          for (const el of textNodes) {
            if (!visible(el)) continue;
            scan(el.innerText || el.textContent || '', 'conversation_text');
          }
          scan(threadPane && (threadPane.innerText || threadPane.textContent || ''), 'conversation_text');
        }
        return { value: last, source };
      };

      const phoneHit = pickLatestValue('手机号', 'phone');
      const wechatHit = pickLatestValue('微信号', 'wechat');

      if (phoneHit.value) {
        phone.found = true;
        phone.collected = true;
        phone.value = phoneHit.value;
        phone.valueSource = phoneHit.source || 'conversation_text';
      } else if (phone && phone.collected) {
        phone.value = '';
      } else if (phone) {
        phone.value = '';
      }
      // 微信号 value 含掩码(* / ＊)时是 BOSS 屏蔽后的直发结果,不认作已交换 ——
      // 不翻 collected,避免把没真正换微信的候选人误标成已采集。
      const wechatMasked = wechatHit.value && /[*＊]/.test(wechatHit.value);
      if (wechatHit.value && !wechatMasked) {
        wechat.found = true;
        wechat.collected = true;
        wechat.value = wechatHit.value;
        wechat.valueSource = wechatHit.source || 'message_card';
      } else if (wechat && wechat.collected) {
        wechat.value = '';
      } else if (wechat) {
        wechat.value = '';
      }

      return JSON.stringify({ ok: true, phone, wechat });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_contact_exchange_state_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

async function inspectExchangedContactValue({
  cdpClient,
  targetId,
  urlPrefix,
  contactType,
  expectedUid
} = {}) {
  if (contactType !== 'phone' && contactType !== 'wechat') {
    throw new Error('boss_exchanged_contact_value_invalid_type');
  }
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: `read_${contactType}`
  });
  const viewText = contactType === 'phone' ? '查看电话' : '查看微信';
  const labelText = contactType === 'phone' ? '已交换手机' : '已交换微信';

  // Phase 1: attempt non-intrusive scan of chat message cards first.
  const scanResult = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const normalize = (s) => String(s || '').replace(/\\s+/g, '').trim();
        const label = ${JSON.stringify(contactType === 'phone' ? '手机号' : '微信号')};
        const threadPane = document.querySelector('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content') || document.body;
        const phonePattern = new RegExp(label + '[：:]((?:\\\\+?86)?1[3-9]\\\\d{9})');
        const genericPattern = new RegExp(label + '[：:]([^\\\\s复制]+)');
        const pattern = ${JSON.stringify(contactType)} === 'phone' ? phonePattern : genericPattern;
        const nodes = [
          ...Array.from((threadPane || document).querySelectorAll('.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap, .message-card, [class*="message-card"]')),
          ...Array.from(document.querySelectorAll('.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap, .message-card, [class*="message-card"]'))
        ];
        let last = '';
        let source = '';
        const scan = (rawText, nextSource) => {
          const m = normalize(rawText || '').match(pattern);
          if (m && m[1]) {
            // 微信号被 BOSS 打码(含 * / ＊)时不是真实交换值,跳过 —— 避免短路 Phase 2 点按钮读真值。
            if (${JSON.stringify(contactType)} !== 'phone' && /[*＊]/.test(m[1])) return;
            last = m[1].replace(/^\\+?86/, '');
            source = nextSource;
          }
        };
        for (const el of nodes) {
          if (!el || el.offsetWidth <= 0 || el.offsetHeight <= 0) continue;
          scan(el.textContent || el.innerText || '', 'message_card');
        }
        // 微信号只认官方交换卡片,不扫会话气泡(与 inspectContactExchangeState 同口径);
        // Phase 1 无值时回落 Phase 2 点「查看微信」读 tooltip 真值。
        if (${JSON.stringify(contactType)} === 'phone') {
          const textNodes = Array.from(document.querySelectorAll('.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content, .chat-message-item, .message-item, [class*="chat-message"], [class*="conversation-message"]'));
          for (const el of textNodes) {
            if (!el || el.offsetWidth <= 0 || el.offsetHeight <= 0) continue;
            scan(el.innerText || el.textContent || '', 'conversation_text');
          }
          scan(threadPane && (threadPane.innerText || threadPane.textContent || ''), 'conversation_text');
        }
        return JSON.stringify({ ok: true, value: last, source: last ? source : 'none' });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_exchanged_value_scan_error:' + (err && err.message || String(err)) });
      }
    })()`
  });
  if (scanResult?.ok && scanResult.value) {
    return { ok: true, value: scanResult.value, source: scanResult.source || 'message_card' };
  }

  // Phase 2: fallback — click the 查看 button and read the exchange-tooltip, then close it.
  // 只在页内【定位】按钮坐标,不做合成 target.click():BOSS 可能忽略合成 click 导致 tooltip 不弹、
  // 漏采已交换的真实联系方式(历史事故)。改用真实 CDP 鼠标点击(与 acceptResumeConsent 同款路径)。
  const locateResult = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: `(() => {
      try {
        const normalize = (s) => String(s || '').replace(/\\s+/g, '').trim();
        const operateArea = document.querySelector('.chat-operate, .conversation-operate, .chat-input-operate, .conversation-footer, .chat-footer, .chat-conversation') || document.body;
        if (!operateArea) return JSON.stringify({ ok: false, reason: 'operate_area_missing' });
        const candidates = [
          ...Array.from(operateArea.querySelectorAll('.operate-btn, .operate-icon-item, .operate-item, button, a, span, div')),
          ...Array.from(document.querySelectorAll('.operate-btn, .operate-icon-item, .operate-item, button, a, span, div'))
        ];
        const target = candidates.find((el) => normalize(el.textContent || el.innerText || '') === ${JSON.stringify(viewText)} && el.offsetWidth > 0 && el.offsetHeight > 0);
        if (!target) return JSON.stringify({ ok: false, reason: 'view_button_not_found' });
        const rect = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
        if (!rect || !(rect.width > 0) || !(rect.height > 0)) return JSON.stringify({ ok: false, reason: 'view_button_not_visible' });
        return JSON.stringify({ ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_exchanged_value_click_error:' + (err && err.message || String(err)) });
      }
    })()`
  });
  if (!locateResult?.ok || !Number.isFinite(locateResult?.x) || !Number.isFinite(locateResult?.y)) {
    return { ok: false, reason: locateResult?.reason || 'view_button_click_failed', value: '' };
  }
  await assertExpectedChatThread({
    cdpClient,
    targetId,
    urlPrefix,
    expectedUid,
    purpose: `read_${contactType}`
  });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: locateResult.x, y: locateResult.y });

  let popoverValue = '';
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const popoverResult = await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: `(() => {
        try {
          const normalize = (s) => String(s || '').replace(/\\s+/g, '').trim();
          const tips = document.querySelectorAll('.exchange-tooltip');
          for (const tip of tips) {
            if (!tip || tip.offsetWidth <= 0 || tip.offsetHeight <= 0) continue;
            const exchanged = tip.querySelector('.text.exchanged, .exchanged');
            if (!exchanged) continue;
            const inner = exchanged.querySelector('span');
            const raw = normalize((inner && inner.textContent) || '');
            if (raw) return JSON.stringify({ ok: true, value: raw });
            const fallback = normalize(exchanged.textContent || '');
            const idx = fallback.indexOf('：');
            if (idx >= 0) return JSON.stringify({ ok: true, value: fallback.slice(idx + 1).replace(/复制.*/, '') });
          }
          return JSON.stringify({ ok: false, reason: 'tooltip_not_visible' });
        } catch (err) {
          return JSON.stringify({ ok: false, reason: 'boss_exchanged_value_popover_error:' + (err && err.message || String(err)) });
        }
      })()`
    });
    if (popoverResult?.ok && popoverResult.value) {
      popoverValue = popoverResult.value;
      break;
    }
  }

  // Always attempt to close the tooltip so we don't leave stray UI open.
  try {
    await evaluateJson({
      cdpClient,
      targetId,
      urlPrefix,
      expression: `(() => {
        try {
          const tips = document.querySelectorAll('.exchange-tooltip');
          for (const tip of tips) {
            if (!tip || tip.offsetWidth <= 0 || tip.offsetHeight <= 0) continue;
            const cancel = tip.querySelector('.boss-btn-outline');
            if (cancel) cancel.click();
          }
          return JSON.stringify({ ok: true });
        } catch (err) {
          return JSON.stringify({ ok: false });
        }
      })()`
    });
  } catch (_) {
    // Non-fatal.
  }

  if (popoverValue) {
    return { ok: true, value: popoverValue, source: 'popover', label: labelText };
  }
  return { ok: false, reason: 'exchanged_value_not_visible', value: '' };
}

module.exports = {
  inspectAttachmentState,
  inspectResumePreviewMeta,
  downloadResumeAttachment,
  buildAttachmentStateExpression,
  buildResumePreviewMetaExpression,
  buildLocateResumePreviewButtonExpression,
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
};
