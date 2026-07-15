// 纯函数 / 常量 helper —— 从 boss-browser-commands.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。
const { humanMouseMove, boundedRandomInt } = require('./boss-commands-anti-detection');

function randomDelay(minMs, maxMs) {
  const ms = minMs + Math.random() * (maxMs - minMs);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomDelayBetween(minMs, maxMs, random = Math.random) {
  const ms = boundedRandomInt(random, minMs, maxMs);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function realClick({ cdpClient, targetId, urlPrefix, selector, selectorAll, index = 0 }) {
  const findExpr = selectorAll
    ? `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(selectorAll)}));
        const el = els.filter(e => e.offsetWidth > 0 && e.offsetHeight > 0)[${index}];
        if (!el) return JSON.stringify({ found: false });
        const rect = el.getBoundingClientRect();
        return JSON.stringify({ found: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      })()`
    : `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.offsetWidth === 0) return JSON.stringify({ found: false });
        const rect = el.getBoundingClientRect();
        return JSON.stringify({ found: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
      })()`;

  const result = await evaluateJson({ cdpClient, targetId, urlPrefix, expression: findExpr });
  if (!result?.found) {
    throw new Error('boss_element_not_found_for_click');
  }

  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: result.x, toY: result.y });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: result.x, y: result.y });
  return { clicked: true, x: result.x, y: result.y };
}

async function realClickByText({ cdpClient, targetId, urlPrefix, text, tag = '*', extraFilter = '' }) {
  const expression = `(() => {
    const els = Array.from(document.querySelectorAll(${JSON.stringify(tag)}));
    const el = els.find(e => {
      const t = (e.textContent || '').replace(/\\s+/g, '').trim();
      return t === ${JSON.stringify(text)} && e.offsetWidth > 0 && e.offsetHeight > 0 ${extraFilter};
    });
    if (!el) return JSON.stringify({ found: false });
    const rect = el.getBoundingClientRect();
    return JSON.stringify({ found: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  })()`;

  const result = await evaluateJson({ cdpClient, targetId, urlPrefix, expression });
  if (!result?.found) {
    throw new Error(`boss_text_element_not_found:${text}`);
  }

  await humanMouseMove({ cdpClient, targetId, urlPrefix, toX: result.x, toY: result.y });
  await cdpClient.dispatchMouseClick({ targetId, urlPrefix, x: result.x, y: result.y });
  return { clicked: true, x: result.x, y: result.y };
}

async function bringToFront({ cdpClient, targetId, urlPrefix } = {}) {
  await cdpClient.bringToFront({ targetId, urlPrefix });
  return { ok: true };
}

async function setIgnoreInputEvents({ cdpClient, targetId, urlPrefix, ignore = true } = {}) {
  if (typeof cdpClient?.setIgnoreInputEvents !== 'function') {
    throw new Error('boss_set_ignore_input_events_unavailable');
  }
  return cdpClient.setIgnoreInputEvents({
    targetId,
    urlPrefix,
    ignore: Boolean(ignore)
  });
}

async function acquireInputGuard({ cdpClient, targetId, urlPrefix } = {}) {
  if (typeof cdpClient?.acquireInputGuard !== 'function') {
    throw new Error('boss_input_guard_unavailable');
  }
  return cdpClient.acquireInputGuard({ targetId, urlPrefix });
}

async function releaseInputGuards({ cdpClient } = {}) {
  if (typeof cdpClient?.releaseInputGuards !== 'function') {
    throw new Error('boss_input_guard_unavailable');
  }
  return cdpClient.releaseInputGuards();
}

async function verifyInputGuard({ cdpClient, targetId, urlPrefix } = {}) {
  if (typeof cdpClient?.verifyInputGuard !== 'function') {
    throw new Error('boss_input_guard_unavailable');
  }
  return cdpClient.verifyInputGuard({ targetId, urlPrefix });
}

// 简历 / 电话 / 微信交换都依赖「当前打开的聊天会话页」。
// 页面被切到职位列表 / 推荐页 / 其它 shell 时,继续点附件或换联系方式会假失败甚至点错。
function isBossChatConversationUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const hostname = String(parsed.hostname || '').toLowerCase();
    const isBossHost = hostname === 'zhipin.com' || hostname.endsWith('.zhipin.com');
    if (parsed.protocol !== 'https:' || !isBossHost) return false;
    return String(parsed.pathname || '').replace(/\/+$/, '') === '/web/chat/index';
  } catch (_) {
    return false;
  }
}

async function assertBossChatConversationPage({
  cdpClient,
  targetId,
  urlPrefix,
  purpose = 'chat_exchange'
} = {}) {
  const currentUrl = await getUrl({ cdpClient, targetId, urlPrefix });
  if (!isBossChatConversationUrl(currentUrl)) {
    const err = new Error(`boss_chat_page_left:${purpose}`);
    err.code = 'boss_chat_page_left';
    err.currentUrl = currentUrl || null;
    err.purpose = purpose;
    throw err;
  }
  return { ok: true, url: currentUrl };
}

async function dismissBlockingOverlays({
  cdpClient,
  targetId,
  urlPrefix,
  maxDismissAttempts = 4,
  humanMouseMoveImpl = humanMouseMove,
  settleDelayImpl = randomDelay
} = {}) {
  const dismissed = [];
  // An unrecognized visible dialog means the page is NOT safe for further
  // automation, so it is a failure result: callers that only check `ok`
  // (followup/reconcile guards) must stop instead of continuing blind.
  const buildResult = (probe = {}) => (probe.unknownOverlay
    ? {
      ok: false,
      reason: 'boss_blocking_overlay_unknown',
      dismissedCount: dismissed.length,
      dismissed,
      unknownOverlay: probe.unknownOverlay
    }
    : {
      ok: true,
      dismissedCount: dismissed.length,
      dismissed
    });
  const buildFailure = (reason, probe = {}) => {
    const overlayDiagnostic = probe.overlayDiagnostic || probe.target?.overlayDiagnostic || null;
    return {
      ok: false,
      reason,
      dismissedCount: dismissed.length,
      dismissed,
      ...(overlayDiagnostic ? { overlayDiagnostic } : {})
    };
  };
  const maxAttempts = Math.max(1, Math.floor(Number(maxDismissAttempts) || 4));
  const companionSettleAttempts = 2;
  const overlayDiagnosticKey = (diagnostic) => {
    const root = diagnostic?.root || {};
    const rect = root.rect || {};
    return [
      root.tagName || '', root.id || '', root.className || '', root.role || '',
      rect.x, rect.y, rect.width, rect.height
    ].join(':');
  };
  const probe = () => evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildDismissBlockingOverlaysExpression()
  });
  const settleCompanionOverlay = async (initialResult, expectedCompanion) => {
    let result = initialResult;
    if (!expectedCompanion
      || result?.target
      || !result?.unknownOverlay
      || result?.companionShell !== true
      || overlayDiagnosticKey(result.unknownOverlay) !== overlayDiagnosticKey(expectedCompanion)) {
      return result;
    }
    // A verified close can remove the dialog before BOSS unmounts its empty
    // companion layer. Give only that exact observed shell a short bounded
    // grace period; a different or persistent unknown overlay still fails.
    for (let settleAttempt = 0; settleAttempt < companionSettleAttempts; settleAttempt++) {
      await settleDelayImpl(120, 240);
      result = await probe();
      if (result?.target
        || !result?.unknownOverlay
        || result?.companionShell !== true
        || overlayDiagnosticKey(result.unknownOverlay) !== overlayDiagnosticKey(expectedCompanion)) {
        break;
      }
    }
    return result;
  };
  let previousTargetKey = null;
  let pendingCompanionOverlay = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let result = await probe();
    result = await settleCompanionOverlay(result, pendingCompanionOverlay);
    pendingCompanionOverlay = null;

    if (!result?.ok) {
      throw new Error(result?.reason || 'boss_dismiss_blocking_overlays_failed');
    }

    const target = result.target || null;
    if (!target) {
      return buildResult(result);
    }

    // The previous real click did not remove the same overlay. Do not keep
    // clicking a blocked coordinate: surface uncertainty so the source loop
    // can stop safely instead of producing a bot-like click storm.
    if (previousTargetKey && target.key === previousTargetKey) {
      return buildFailure('boss_dismiss_blocking_overlay_unverified', target);
    }

    await humanMouseMoveImpl({
      cdpClient,
      targetId,
      urlPrefix,
      toX: target.x,
      toY: target.y
    });

    // Mouse movement is intentionally humanized and takes time. Re-read the
    // DOM immediately before mouseDown/mouseUp so a dialog that disappeared or
    // was replaced during that movement cannot leave a stale click aimed at
    // the business UI underneath it.
    const recheck = await probe();
    if (!recheck?.ok) {
      throw new Error(recheck?.reason || 'boss_dismiss_blocking_overlays_failed');
    }
    const confirmedTarget = recheck.target || null;
    if (!confirmedTarget) {
      return buildResult(recheck);
    }
    if (confirmedTarget.key !== target.key) {
      continue;
    }
    if (confirmedTarget.hit?.matches !== true) {
      return buildFailure('boss_dismiss_blocking_overlay_target_unhittable', confirmedTarget);
    }

    await cdpClient.dispatchMouseClick({
      targetId,
      urlPrefix,
      x: confirmedTarget.x,
      y: confirmedTarget.y
    });
    dismissed.push({
      method: confirmedTarget.method || 'safe-overlay-close',
      button: confirmedTarget.button || null,
      overlay: confirmedTarget.overlay || null
    });
    previousTargetKey = confirmedTarget.key || null;
    pendingCompanionOverlay = confirmedTarget.companionOverlay || null;
    await settleDelayImpl(180, 420);
  }

  // Verify the final allowed attempt actually removed every whitelisted
  // blocker. Remaining safe overlays are an uncertain UI state, not success.
  let verification = await probe();
  verification = await settleCompanionOverlay(verification, pendingCompanionOverlay);
  if (!verification?.ok) {
    throw new Error(verification?.reason || 'boss_dismiss_blocking_overlays_failed');
  }
  if (verification.target) {
    return buildFailure('boss_dismiss_blocking_overlay_unverified', verification);
  }

  return buildResult(verification);
}

async function getUrl({ cdpClient, targetId, urlPrefix } = {}) {
  const result = await cdpClient.evaluate({
    targetId,
    urlPrefix,
    expression: 'window.location.href'
  });

  return result?.value || '';
}

async function evaluateJson({ cdpClient, targetId, expression, urlPrefix } = {}) {
  const result = await cdpClient.evaluate({
    targetId,
    urlPrefix,
    expression
  });

  const rawValue = result?.value;

  if (typeof rawValue !== 'string') {
    throw new Error('boss_browser_json_invalid');
  }

  return JSON.parse(rawValue);
}

async function bossFetch({
  cdpClient,
  targetId,
  url,
  method = 'GET',
  body = null,
  timeoutMs = 30_000,
  urlPrefix
} = {}) {
  const payload = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildBossFetchExpression({ url, method, body, timeoutMs })
  });

  if (payload?.ok === false) {
    throw normalizeBossBrowserError(resolveBossBrowserErrorCode(payload));
  }

  return payload?.data ?? null;
}

async function bossFormFetch({
  cdpClient,
  targetId,
  url,
  method = 'POST',
  body = {},
  timeoutMs = 30_000,
  urlPrefix
} = {}) {
  const payload = await evaluateJson({
    cdpClient,
    targetId,
    urlPrefix,
    expression: buildBossFormFetchExpression({ url, method, body, timeoutMs })
  });

  if (payload?.ok === false) {
    throw normalizeBossBrowserError(resolveBossBrowserErrorCode(payload));
  }

  return payload?.data ?? null;
}

function resolveBossBrowserErrorCode(payload) {
  if (payload?.error) {
    return payload.error;
  }

  if (isAuthExpiredPayload(payload)) {
    return 'AUTH_EXPIRED';
  }

  return null;
}

function isAuthExpiredPayload(payload) {
  const status = Number(payload?.status || 0);
  const data = payload?.data;
  const bodyCode = Number(data?.code || 0);
  const bodyMessage = String(data?.message || data?.msg || '');

  if (status === 401 || status === 403) {
    return true;
  }

  if (bodyCode === 401 || bodyCode === 403) {
    return true;
  }

  return /login|登录|expired/i.test(bodyMessage);
}

function buildBossFetchExpression({ url, method, body, timeoutMs }) {
  const serializedUrl = JSON.stringify(url);
  const serializedMethod = JSON.stringify(method);
  const serializedBody = body === null ? 'null' : JSON.stringify(JSON.stringify(body));

  return buildBossFetchRuntimeExpression({
    serializedUrl,
    serializedMethod,
    serializedBody,
    contentType: 'application/json',
    timeoutMs
  });
}

function buildBossFormFetchExpression({ url, method, body, timeoutMs }) {
  const serializedUrl = JSON.stringify(url);
  const serializedMethod = JSON.stringify(method);
  const formBody = new URLSearchParams(Object.entries(body || {})
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [key, String(value)])).toString();
  const serializedBody = JSON.stringify(formBody);

  return buildBossFetchRuntimeExpression({
    serializedUrl,
    serializedMethod,
    serializedBody,
    contentType: 'application/x-www-form-urlencoded',
    timeoutMs
  });
}

function buildBossFetchRuntimeExpression({ serializedUrl, serializedMethod, serializedBody, contentType, timeoutMs }) {
  return `(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ${timeoutMs});
    const headers = {
      'Content-Type': ${JSON.stringify(contentType)},
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': window.location.href,
      'Accept': 'application/json, text/plain, */*'
    };

    return fetch(${serializedUrl}, {
      method: ${serializedMethod},
      credentials: 'include',
      headers,
      body: ${serializedBody},
      signal: controller.signal
    })
      .then(async (response) => {
        clearTimeout(timer);
        const data = await response.json();
        return JSON.stringify({
          ok: response.ok,
          status: response.status,
          data
        });
      })
      .catch((error) => {
        clearTimeout(timer);
        if (error && error.name === 'AbortError') {
          return JSON.stringify({ ok: false, error: 'TIMEOUT' });
        }

        const message = String(error && error.message ? error.message : error || '');
        if (/login|登录|401|expired/i.test(message)) {
          return JSON.stringify({ ok: false, error: 'AUTH_EXPIRED' });
        }

        return JSON.stringify({ ok: false, error: message || 'UNKNOWN' });
      });
  })()`;
}

function normalizeBossBrowserError(errorCode) {
  if (errorCode === 'AUTH_EXPIRED') {
    return new Error('boss_api_auth_expired');
  }

  if (errorCode === 'TIMEOUT') {
    return new Error('boss_api_timeout');
  }

  return new Error(`boss_api_request_failed:${errorCode || 'unknown'}`);
}

function buildDismissBlockingOverlaysExpression() {
  return `(() => {
    try {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      const textOf = (el) => (el?.innerText || el?.textContent || el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || '')
        .replace(/\\s+/g, ' ')
        .trim();
      const visible = (el) => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 4
          && rect.height > 4
          && rect.bottom > 0
          && rect.right > 0
          && rect.left < vw
          && rect.top < vh
          && style.display !== 'none'
          && style.visibility !== 'hidden'
          && Number(style.opacity || 1) > 0.05;
      };
      const rectOf = (el) => {
        const rect = el.getBoundingClientRect();
        return {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
      };
      // el.className on SVG elements is an SVGAnimatedString object, so every
      // class read in this probe must go through the attribute instead.
      const classTextOf = (el) => String(el?.getAttribute?.('class') || '');
      const describe = (el) => ({
        id: el.id || '',
        className: classTextOf(el).slice(0, 120),
        text: textOf(el).slice(0, 160),
        rect: rectOf(el)
      });
      const diagnosticHash = (value) => {
        const text = String(value || '');
        let hash = 2166136261;
        for (let index = 0; index < text.length; index += 1) {
          hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
        }
        return (hash >>> 0).toString(36);
      };
      const redactSensitiveDiagnosticText = (value) => String(value || '')
        .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/gi, '[email]')
        .replace(/(?:\\+?86[\\s-]?)?1[3-9](?:[\\s-]?\\d){9}/g, '[phone]')
        .replace(/[\\u3400-\\u9fff]{2,}/g, '[text]')
        .replace(/\\d{6,}/g, '[number]');
      const diagnosticStructuralParts = new Set([
        'boss', 'iboss', 'dialog', 'dynamic', 'modal', 'popup', 'overlay', 'mask', 'layer',
        'wrap', 'wrapper', 'container', 'content', 'close', 'dismiss', 'cancel', 'button',
        'btn', 'icon', 'campaign', 'marketing', 'promo', 'guide', 'notice', 'ad', 'active',
        'hunter', 'recall', 'sheet', 'root', 'hollow', 'current', 'new'
      ]);
      const isStructuralToken = (token) => {
        const parts = String(token || '').split(/[^a-zA-Z0-9]+/).filter(Boolean);
        return parts.length > 0 && parts.every((part) => {
          const lower = part.toLowerCase();
          return diagnosticStructuralParts.has(lower)
            || /^(dialog|modal|popup|layer|wrap|icon|btn)\\d+$/.test(lower);
        });
      };
      const sanitizeDiagnosticAttribute = (value, kind) => {
        const raw = String(value || '').trim();
        if (!raw) return '';
        if (kind === 'role') {
          return /^(dialog|alertdialog|button|presentation|none)$/i.test(raw)
            ? raw.toLowerCase()
            : '[hash:' + diagnosticHash(raw) + ']';
        }
        if (kind === 'class') {
          return raw.split(/\\s+/).slice(0, 16).map((token) => (
            isStructuralToken(token)
              ? redactSensitiveDiagnosticText(token)
              : '[hash:' + diagnosticHash(token) + ']'
          )).join(' ').slice(0, 240);
        }
        return isStructuralToken(raw)
          ? redactSensitiveDiagnosticText(raw).slice(0, 160)
          : '[hash:' + diagnosticHash(raw) + ']';
      };
      const diagnosticTextMarkers = [
        '关闭', '取消', '稍后', '知道了', '确认', '提示', '免费', '申请', '下载',
        '登录', '验证', '授权', '配额', '权益', '购买', '充值', '开通'
      ];
      const textMarkersOf = (text) => diagnosticTextMarkers.filter((marker) => String(text || '').includes(marker));
      const diagnosticNode = (el) => ({
        tagName: String(el?.tagName || '').toLowerCase(),
        id: sanitizeDiagnosticAttribute(el?.id || '', 'id'),
        className: sanitizeDiagnosticAttribute(classTextOf(el), 'class'),
        role: sanitizeDiagnosticAttribute(el?.getAttribute?.('role') || '', 'role'),
        rect: rectOf(el)
      });
      const diagnosticTree = (root) => {
        let remaining = 48;
        const walk = (node, depth) => {
          if (!node || remaining <= 0 || depth > 4) return null;
          remaining -= 1;
          const summary = diagnosticNode(node);
          const children = [];
          for (const child of Array.from(node.children || [])) {
            const childSummary = walk(child, depth + 1);
            if (childSummary) children.push(childSummary);
            if (remaining <= 0) break;
          }
          return { ...summary, children };
        };
        return walk(root, 0);
      };
      const diagnosticImageUrl = (value) => {
        const raw = String(value || '').trim();
        if (!raw) return '';
        if (/^(data:|blob:)/i.test(raw)) return '[inline-image]';
        // Avatar/CDN paths can embed user ids in digit runs, so the pathname
        // goes through the same redaction as text before it is persisted.
        try {
          const parsed = new URL(raw, window.location?.href || 'https://www.zhipin.com/');
          return (parsed.origin + redactSensitiveDiagnosticText(parsed.pathname)).slice(0, 320);
        } catch (_) {
          return redactSensitiveDiagnosticText(raw.split('?')[0]).slice(0, 320);
        }
      };
      const buildUnknownOverlayDiagnostic = (overlay, closeCandidates) => {
        const style = window.getComputedStyle(overlay);
        const overlayText = textOf(overlay);
        return {
          reason: 'unrecognized_visible_dialog',
          root: {
            ...diagnosticNode(overlay),
            position: String(style.position || ''),
            zIndex: String(style.zIndex || ''),
            textLength: overlayText.length,
            textMarkers: textMarkersOf(overlayText)
          },
          tree: diagnosticTree(overlay),
          closeCandidates: closeCandidates.slice(0, 8).map(diagnosticNode),
          images: Array.from(overlay.querySelectorAll?.('img') || []).slice(0, 8).map((image) => ({
            ...diagnosticNode(image),
            src: diagnosticImageUrl(image.getAttribute?.('src') || image.src || '')
          }))
        };
      };
      // Hard risk and protected business surfaces are NEVER auto-closed, no
      // matter which shell contains them. Only confirmed hunter marketing
      // words may be overridden by the exact marketing shell.
      const hasHardRiskText = (text) => /安全验证|滑动验证|请完成验证|验证码|登录|扫码|账号异常|对方想发送附件简历|是否同意|同意接收|授权|确认发送|实名认证|申诉/i.test(text || '');
      const hasProtectedBusinessText = (text) => /配额|额度|打招呼|权益不足|购买|充值/i.test(text || '');
      const hasHunterMarketingText = (text) => /牛人权益|账号权益|开通|会员/i.test(text || '');
      const hasRiskOrBusinessText = (text) => hasHardRiskText(text)
        || hasProtectedBusinessText(text)
        || hasHunterMarketingText(text);
      const hasSafeDismissText = (text) => /BOSS直聘\\s*(Mac|Windows)?\\s*客户端|客户端下载|下载客户端|Mac客户端|Windows客户端|立即下载/i.test(text || '');
      const targetOf = (button, overlay, method, overlayDiagnostic = null) => {
        const buttonRect = button.getBoundingClientRect();
        const overlayRect = overlay.getBoundingClientRect();
        const x = buttonRect.x + buttonRect.width / 2;
        const y = buttonRect.y + buttonRect.height / 2;
        let hitNode = null;
        try { hitNode = document.elementFromPoint?.(x, y) || null; } catch (_) { /* fail closed below */ }
        const hitMatches = hitNode === button || Boolean(hitNode && button.contains?.(hitNode));
        return {
          key: [
            method,
            overlay.id || '',
            classTextOf(overlay),
            Math.round(overlayRect.x),
            Math.round(overlayRect.y),
            Math.round(overlayRect.width),
            Math.round(overlayRect.height),
            classTextOf(button)
          ].join(':'),
          x,
          y,
          method,
          hit: {
            matches: hitMatches,
            tagName: String(hitNode?.tagName || '').toLowerCase()
          },
          button: describe(button),
          overlay: describe(overlay),
          ...(overlayDiagnostic ? { overlayDiagnostic } : {})
        };
      };

      // Full-screen dialogs have priority over the independent sidebar ad. Scan
      // every candidate before returning a click target so an unknown blocker
      // always wins over a simultaneously visible whitelisted campaign.
      const overlayRootSelector = [
        '.dialog-wrap',
        '.dialog-container',
        '.modal',
        '.modal-wrap',
        '[role="dialog"]',
        '[aria-modal="true"]',
        '[id^="boss-dynamic-dialog"]',
        '.boss-popup__wrapper.boss-dialog__wrapper',
        '.boss-layer__wrapper'
      ].join(',');
      const closeSelector = [
        '.boss-popup__close',
        '.boss-dialog__close',
        '.boss-modal__close',
        '.icon-close',
        '.iboss-close',
        '.iboss-close-hollow',
        '.recall-close',
        '[class*="close"]',
        '[class*="dismiss"]',
        '[class*="cancel"]',
        '[data-action*="close"]',
        '[aria-label*="关闭"]',
        '[title*="关闭"]',
        '[role="button"]',
        'button',
        'a',
        'i',
        'span',
        'svg'
      ].join(',');
      const isCloseCandidate = (el) => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width > 96 || rect.height > 96) return false;
        const compactText = textOf(el).replace(/\\s+/g, '');
        const meta = [
          classTextOf(el),
          el.id || '',
          el.getAttribute?.('aria-label') || '',
          el.getAttribute?.('title') || '',
          el.getAttribute?.('data-action') || ''
        ].join(' ');
        return /关闭|取消|我知道|知道了|稍后|暂不|跳过|close|dismiss|cancel|icon-close|iboss-close|boss-popup__close/i.test(meta + ' ' + compactText)
          || /^[×✕✖xX]$/.test(compactText);
      };
      const closeCandidatesOf = (overlay) => Array.from(overlay.querySelectorAll?.(closeSelector) || [])
        .filter(isCloseCandidate);
      const inferOverlayRootFromClose = (button) => {
        const buttonRect = button.getBoundingClientRect();
        let current = button.parentElement;
        for (let depth = 0; current && depth < 10; depth += 1, current = current.parentElement) {
          if (!visible(current)) continue;
          const rect = current.getBoundingClientRect();
          const style = window.getComputedStyle(current);
          const semantic = /dialog|modal|popup|overlay|mask|layer|campaign|marketing|promo|guide|notice/i.test([
            current.id || '',
            classTextOf(current),
            current.getAttribute?.('role') || ''
          ].join(' '));
          const positioned = /fixed|absolute|sticky/i.test(style.position || '');
          const largeEnough = rect.width * rect.height >= Math.max(24_000, vw * vh * 0.025);
          const nearTopRight = buttonRect.x + buttonRect.width / 2 >= rect.x + rect.width * 0.58
            && buttonRect.y + buttonRect.height / 2 <= rect.y + rect.height * 0.35;
          if (largeEnough && nearTopRight && (semantic || positioned)) return current;
        }
        return null;
      };

      const rawOverlays = Array.from(document.querySelectorAll([
        overlayRootSelector,
        '.hunter-recall-user-dialog'
      ].join(',')));
      const globalCloseCandidates = Array.from(document.querySelectorAll(closeSelector))
        .filter(isCloseCandidate)
        .filter((button) => !button.closest?.('.c-menu-bottom-ad, .ad-banner-content'));
      const overlayEntries = [];
      const seen = new Set();
      const addOverlay = (rawOverlay) => {
        if (!rawOverlay) return;
        const overlay = rawOverlay.closest?.(overlayRootSelector) || rawOverlay;
        if (seen.has(overlay) || !visible(overlay)) return;
        seen.add(overlay);
        overlayEntries.push({ overlay, rawOverlay });
      };
      rawOverlays.forEach(addOverlay);
      globalCloseCandidates.map(inferOverlayRootFromClose).forEach(addOverlay);

      const safeTargets = [];
      let unknownOverlay = null;
      let emptyBossLayerShell = null;
      let protectedOverlaySeen = false;
      for (const { overlay, rawOverlay } of overlayEntries) {
        const overlayText = textOf(overlay);
        const isHunterRecallMarketing = [overlay, rawOverlay]
          .some((node) => /(^|\\s)hunter-recall-user-dialog(\\s|$)/.test(classTextOf(node)))
          || Boolean(overlay.querySelector?.('.hunter-recall-user-dialog'));
        // Known business/risk surfaces remain untouched and are handled by
        // their dedicated auth/quota/consent probes instead of this cleaner.
        // The exact hunter-recall-user-dialog marketing shell only overrides
        // confirmed marketing words (开通/会员/牛人权益/账号权益). Hard risk and
        // protected business text (配额/购买/充值…) always wins.
        const overlayProtected = isHunterRecallMarketing
          ? hasHardRiskText(overlayText) || hasProtectedBusinessText(overlayText)
          : hasRiskOrBusinessText(overlayText);
        if (overlayProtected) {
          protectedOverlaySeen = true;
          continue;
        }

        const closeCandidates = closeCandidatesOf(overlay);
        const safeToDismiss = hasSafeDismissText(overlayText) || isHunterRecallMarketing;
        if (safeToDismiss && closeCandidates[0]) {
          const overlayDiagnostic = buildUnknownOverlayDiagnostic(overlay, closeCandidates);
          overlayDiagnostic.reason = 'recognized_dialog_target';
          safeTargets.push(targetOf(closeCandidates[0], overlay, 'safe-dialog-close', overlayDiagnostic));
          continue;
        }

        // BOSS mounts an empty full-screen boss-layer shell beside the actual
        // client-download dialog. Defer only that exact inert shell so the
        // whitelisted sibling can close; if no safe sibling exists, the shell
        // remains unknown and the command still fails closed.
        const isEmptyBossLayerShell = String(overlay.tagName || '').toLowerCase() === 'div'
          && classTextOf(overlay).trim() === 'boss-layer__wrapper'
          && !overlay.id
          && !overlay.getAttribute?.('role')
          && String(overlay.getAttribute?.('aria-modal') || '').toLowerCase() !== 'true'
          && !overlayText
          && closeCandidates.length === 0
          && Number(overlay.children?.length || 0) === 0;
        if (isEmptyBossLayerShell) {
          if (!emptyBossLayerShell) emptyBossLayerShell = buildUnknownOverlayDiagnostic(overlay, closeCandidates);
          continue;
        }

        if (!unknownOverlay) {
          unknownOverlay = buildUnknownOverlayDiagnostic(overlay, closeCandidates);
          if (safeToDismiss) unknownOverlay.reason = 'recognized_dialog_close_not_found';
        }
      }

      if (unknownOverlay) {
        return JSON.stringify({ ok: true, target: null, unknownOverlay });
      }
      if (protectedOverlaySeen) {
        if (emptyBossLayerShell) {
          return JSON.stringify({
            ok: true,
            target: null,
            unknownOverlay: emptyBossLayerShell,
            companionShell: true
          });
        }
        return JSON.stringify({ ok: true, target: null });
      }
      if (safeTargets[0]) {
        return JSON.stringify({
          ok: true,
          target: {
            ...safeTargets[0],
            ...(emptyBossLayerShell ? { companionOverlay: emptyBossLayerShell } : {})
          }
        });
      }
      if (emptyBossLayerShell) {
        return JSON.stringify({
          ok: true,
          target: null,
          unknownOverlay: emptyBossLayerShell,
          companionShell: true
        });
      }

      // Bottom-left/sidebar promotional ad. This is independent from modal
      // dialogs and safe to close because it is visually outside the core BOSS
      // workflow. Return coordinates only; Node performs a trusted CDP click.
      const adButton = Array.from(document.querySelectorAll('.c-menu-bottom-ad .ad-banner-close, .ad-banner-close'))
        .find((button) => {
          if (!visible(button)) return false;
          const ad = button.closest('.c-menu-bottom-ad, .ad-banner-content') || button;
          return visible(ad);
        });
      if (adButton) {
        const ad = adButton.closest('.c-menu-bottom-ad, .ad-banner-content') || adButton;
        return JSON.stringify({ ok: true, target: targetOf(adButton, ad, 'ad-banner-close') });
      }

      return JSON.stringify({ ok: true, target: null });
    } catch (err) {
      return JSON.stringify({ ok: false, reason: 'boss_dismiss_blocking_overlays_error:' + (err && err.message || String(err)) });
    }
  })()`;
}

module.exports = {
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
  buildBossFormFetchExpression,
  normalizeBossBrowserError,
  buildDismissBlockingOverlaysExpression
};
