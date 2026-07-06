const {
  randomDelay,
  randomDelayBetween,
  realClickByText,
  evaluateJson
} = require('./boss-commands-core');

const {
  boundedRandomInt,
  buildResumeDetailScrollPlan,
  MAX_SCROLL_STEPS,
  MAX_EMPTY_STREAK
} = require('./boss-commands-anti-detection');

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
  timeoutMs = 8_000
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildResumeDownloadExpression({ timeoutMs })
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_resume_download_unavailable');
  }

  return result;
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

      // 3. Check for PDF card in messages (attachment already sent by candidate)
      const attachmentCardText = threadPane
        ? Array.from(threadPane.querySelectorAll('.message-card-wrap, .message-item a, .message-item div, .message-item span'))
          .map((node) => normalizeText(node.textContent))
          .find((text) => /[^\\s]+\\.pdf\\b/i.test(text) && text.length <= 160)
        : '';
      const fileNameMatch = String(attachmentCardText || '').match(/([^\\s]+\\.pdf)\\b/i);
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
        fileName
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

      const attachmentButton = Array.from(document.querySelectorAll('button, a, span, div'))
        .find((node) => (node.className || '').toString().includes('resume-btn-file') || /附件简历|附件|PDF/i.test((node.textContent || '').trim()));

      output.buttonClassName = attachmentButton?.className || '';
      return JSON.stringify(output);
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_resume_preview_meta_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

function buildResumeDownloadExpression({ timeoutMs }) {
  return `(() => {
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
  urlPrefix
} = {}) {
  // Phase 1: Wait for "求简历" button to become enabled (up to 8 seconds)
  let waitedMs = 0;
  let buttonReady = false;
  for (let i = 0; i < 16; i++) {
    const state = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const btn = Array.from(document.querySelectorAll('button, a, span, div')).find(n => {
          const t = (n.textContent || '').replace(/\\s+/g, '').trim();
          return t === '求简历' && n.offsetWidth > 0;
        });
        if (!btn) return JSON.stringify({ found: false });
        const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.classList.contains('disabled');
        return JSON.stringify({ found: true, disabled });
      })()`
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

  // Phase 2: Real mouse click on "求简历"
  try {
    await realClickByText({ cdpClient, targetId, urlPrefix, text: '求简历' });
  } catch (error) {
    throw new Error('boss_chat_request_resume_button_disabled');
  }

  // Phase 3: Wait for visible exchange-tooltip confirm dialog and real-click "确定" (up to 5 seconds)
  // Multiple .exchange-tooltip elements exist (one per action button); only the active one is visible
  let confirmed = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));

    const dialogState = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const tooltips = document.querySelectorAll('.exchange-tooltip');
        const tooltip = Array.from(tooltips).find(t => t.offsetWidth > 0 && t.offsetHeight > 0);
        if (!tooltip) return JSON.stringify({ found: false });
        const confirmBtn = tooltip.querySelector('.boss-btn-primary');
        if (!confirmBtn || confirmBtn.offsetWidth === 0) return JSON.stringify({ found: false });
        const rect = confirmBtn.getBoundingClientRect();
        return JSON.stringify({ found: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      })()`
    });

    if (dialogState?.found) {
      await cdpClient.dispatchMouseClick({
        targetId, urlPrefix,
        x: dialogState.x, y: dialogState.y
      });
      confirmed = true;
      break;
    }
  }

  await randomDelay(1_500, 2_500);
  return { ok: true, requested: confirmed, confirmed, waitedMs };
}

async function clickExchangeAction({
  cdpClient,
  targetId,
  urlPrefix,
  actionText = '求简历'
} = {}) {
  const errorPrefix = `boss_chat_exchange_${actionText}`;

  // Phase 1: Wait for button to become enabled (up to 15 seconds)
  let waitedMs = 0;
  let buttonReady = false;
  for (let i = 0; i < 30; i++) {
    const escapedText = actionText.replace(/'/g, "\\'");
    const state = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const btn = Array.from(document.querySelectorAll('button, a, span, div')).find(n => {
          const t = (n.textContent || '').replace(/\\s+/g, '').trim();
          return t === '${escapedText}' && n.offsetWidth > 0;
        });
        if (!btn) return JSON.stringify({ found: false });
        const disabled = btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.classList.contains('disabled');
        return JSON.stringify({ found: true, disabled });
      })()`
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

  // Phase 2: Real mouse click on the button
  try {
    await realClickByText({ cdpClient, targetId, urlPrefix, text: actionText });
  } catch (error) {
    throw new Error(`${errorPrefix}_button_disabled`);
  }

  // Phase 3: Wait for visible exchange-tooltip confirm dialog and real-click "确定" (up to 5 seconds)
  // Multiple .exchange-tooltip elements exist (one per action button); only the active one is visible
  let confirmed = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));

    const dialogState = await evaluateJson({
      cdpClient, targetId, urlPrefix,
      expression: `(() => {
        const tooltips = document.querySelectorAll('.exchange-tooltip');
        const tooltip = Array.from(tooltips).find(t => t.offsetWidth > 0 && t.offsetHeight > 0);
        if (!tooltip) return JSON.stringify({ found: false });
        const confirmBtn = tooltip.querySelector('.boss-btn-primary');
        if (!confirmBtn || confirmBtn.offsetWidth === 0) return JSON.stringify({ found: false });
        const rect = confirmBtn.getBoundingClientRect();
        return JSON.stringify({ found: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      })()`
    });

    if (dialogState?.found) {
      await cdpClient.dispatchMouseClick({
        targetId, urlPrefix,
        x: dialogState.x, y: dialogState.y
      });
      confirmed = true;
      break;
    }
  }

  await randomDelay(1_500, 2_500);
  return { ok: true, actionText, requested: confirmed, confirmed, waitedMs };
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
      const btn = Array.from(document.querySelectorAll('button, a, span, div')).find((node) => {
        const text = normalize(node.textContent || '');
        return text === '求简历' && node.offsetWidth > 0;
      });
      if (!btn) {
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
        hintText,
        surroundingText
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
          return JSON.stringify({ open: !!doc.querySelector('.resume-detail-wrap') });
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

async function closeResumeDetail({
  cdpClient,
  targetId,
  urlPrefix
} = {}) {
  const result = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildCloseResumeDetailExpression()
  });

  if (!result?.ok) {
    throw new Error(result?.reason || 'boss_close_resume_detail_failed');
  }

  return result;
}

function buildCloseResumeDetailExpression() {
  return `(() => {
    try {
      const iframe = document.querySelector('iframe.attachment-box.attachment-iframe, iframe[src*="preview4boss"], iframe[src*="pdf-viewer-b"]');
      const imagePreview = document.querySelector('.dialog-wrap.active .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .resume-common-dialog .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"], .attachment-view img[src*="/wflow/zpgeek/download/preview4boss"]');
      const previewNode = iframe || imagePreview;
      if (!previewNode) {
        return JSON.stringify({ ok: true, closed: false, reason: 'no_preview_open' });
      }

      const closeSelector = '.boss-popup__close, .icon-close, .iboss-close, .close-btn, [ka="dialog_close"], .close';
      const activeDialog = document.querySelector('.dialog-wrap.active');
      if (activeDialog) {
        const closeBtn = activeDialog.querySelector(closeSelector);
        if (closeBtn) {
          closeBtn.click();
          return JSON.stringify({ ok: true, closed: true, method: 'active_dialog_close' });
        }
      }

      const overlay = previewNode.closest('.dialog-wrap, .dialog-container, .dialog-resume-full, .resume-common-dialog');
      if (overlay) {
        const closeBtn = overlay.querySelector(closeSelector);
        if (closeBtn) {
          closeBtn.click();
          return JSON.stringify({ ok: true, closed: true, method: 'overlay_close' });
        }
      }

      previewNode.remove();
      if (overlay) {
        overlay.remove();
      }
      return JSON.stringify({ ok: true, closed: true, method: 'dom_removal' });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_close_resume_detail_error:' + (err && err.message || String(err)) });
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
  urlPrefix
} = {}) {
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
  urlPrefix
} = {}) {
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
  contactType
} = {}) {
  if (contactType !== 'phone' && contactType !== 'wechat') {
    throw new Error('boss_exchanged_contact_value_invalid_type');
  }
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
  const clickResult = await evaluateJson({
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
        target.click();
        return JSON.stringify({ ok: true });
      } catch (err) {
        return JSON.stringify({ ok: false, reason: 'boss_exchanged_value_click_error:' + (err && err.message || String(err)) });
      }
    })()`
  });
  if (!clickResult?.ok) {
    return { ok: false, reason: clickResult?.reason || 'view_button_click_failed', value: '' };
  }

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
