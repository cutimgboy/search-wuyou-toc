const http = require('node:http');
const crypto = require('node:crypto');

const { setBrowserWindowFrozenByEndpoint } = require('../services/windows-window-opacity');
const { BossCdpClient } = require('../services/boss-cdp-client');

const DEFAULT_CLIPBOARD_LEASE_TIMEOUT_MS = 60 * 1000;
const DEFAULT_WINDOW_OPERATION_TIMEOUT_MS = 10 * 1000;
const WINDOW_OPERATION_RETRY_AFTER_MS = 10 * 1000;
const CDP_INPUT_RECOVERY_TIMEOUT_MS = 3 * 1000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BODY_BYTES = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 64 * 1024;

function createNativeError(code, message, status = 500) {
  return Object.assign(new Error(message), { code, status });
}

async function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function windowEndpointKey(endpoint) {
  try {
    const parsed = new URL(String(endpoint || ''));
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return `cdp-port:${port}`;
  } catch (_) {
    return String(endpoint || '').trim().toLowerCase();
  }
}

function createNativeAutomationBridge({
  clipboard,
  nativeImage,
  windowIsolationImpl = setBrowserWindowFrozenByEndpoint,
  cdpInputRecoveryImpl = null,
  leaseTimeoutMs = DEFAULT_CLIPBOARD_LEASE_TIMEOUT_MS,
  windowOperationTimeoutMs = DEFAULT_WINDOW_OPERATION_TIMEOUT_MS,
  randomUUID = crypto.randomUUID,
  logger = console
} = {}) {
  if (!clipboard?.writeImage || !nativeImage?.createFromBuffer) {
    throw createNativeError('native_clipboard_unavailable', 'Electron native clipboard is unavailable', 503);
  }

  let currentClipboardLease = null;
  let closed = false;
  const clipboardQueue = [];
  const windowLeases = new Map();
  const windowLeaseByEndpoint = new Map();
  const windowOperationsInFlight = new Set();
  const windowOperationPromises = new Set();

  async function runWindowOperation(action) {
    const operation = Promise.resolve().then(action);
    windowOperationPromises.add(operation);
    try {
      return await operation;
    } finally {
      windowOperationPromises.delete(operation);
    }
  }

  function armClipboardExpiry(lease) {
    lease.timer = setTimeout(() => {
      if (currentClipboardLease?.token !== lease.token) return;
      logger.warn?.(`[toc-native] clipboard lease expired for ${lease.owner || 'unknown owner'}`);
      releaseClipboard(lease.token);
    }, leaseTimeoutMs);
    lease.timer.unref?.();
  }

  function drainClipboardQueue() {
    if (closed || currentClipboardLease || clipboardQueue.length === 0) return;
    const request = clipboardQueue.shift();
    if (request.cancelled) {
      request.cleanup?.();
      queueMicrotask(drainClipboardQueue);
      return;
    }
    request.cleanup?.();
    try {
      const buffer = decodeImage(request.payload.base64);
      const image = nativeImage.createFromBuffer(buffer);
      if (!image || image.isEmpty?.()) {
        throw createNativeError('native_clipboard_invalid_image', 'Unable to decode clipboard image', 400);
      }
      clipboard.writeImage(image);
      const lease = {
        token: randomUUID(),
        owner: String(request.payload.owner || ''),
        timer: null
      };
      currentClipboardLease = lease;
      armClipboardExpiry(lease);
      request.resolve({
        ok: true,
        leaseToken: lease.token,
        bytes: buffer.length,
        mimeType: normalizeImageMimeType(request.payload.mimeType)
      });
    } catch (error) {
      request.reject(error);
      queueMicrotask(drainClipboardQueue);
    }
  }

  function writeClipboardImage(payload = {}, { signal = null } = {}) {
    if (closed) {
      return Promise.reject(createNativeError('native_bridge_closed', 'Native automation bridge is closed', 503));
    }
    if (signal?.aborted) {
      return Promise.reject(createNativeError('native_clipboard_request_cancelled', 'Clipboard request was cancelled', 499));
    }
    return new Promise((resolve, reject) => {
      const request = { payload, resolve, reject, cancelled: false, cleanup: null };
      const onAbort = () => {
        if (request.cancelled) return;
        request.cancelled = true;
        const index = clipboardQueue.indexOf(request);
        if (index >= 0) clipboardQueue.splice(index, 1);
        request.cleanup?.();
        reject(createNativeError('native_clipboard_request_cancelled', 'Clipboard request was cancelled', 499));
        queueMicrotask(drainClipboardQueue);
      };
      request.cleanup = () => signal?.removeEventListener?.('abort', onAbort);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      clipboardQueue.push(request);
      drainClipboardQueue();
    });
  }

  function releaseClipboard(leaseToken) {
    const token = String(leaseToken || '');
    if (!currentClipboardLease || currentClipboardLease.token !== token) {
      return { ok: true, released: false };
    }
    clearTimeout(currentClipboardLease.timer);
    currentClipboardLease = null;
    queueMicrotask(drainClipboardQueue);
    return { ok: true, released: true };
  }

  function armWindowExpiry(lease) {
    clearTimeout(lease.timer);
    lease.expiresAt = Date.now() + leaseTimeoutMs;
    lease.timer = setTimeout(() => {
      if (!windowLeases.has(lease.token) || lease.state !== 'active') return;
      logger.warn?.(`[toc-native] window isolation lease expired for ${lease.owner || lease.endpoint}`);
      releaseWindowIsolation(lease.token).catch((error) => {
        logger.warn?.(`[toc-native] fail-safe window unfreeze failed: ${error.message}`);
      });
    }, leaseTimeoutMs);
    lease.timer.unref?.();
  }

  function activeWindowLeaseError(endpointKey, code, message) {
    const token = windowLeaseByEndpoint.get(endpointKey);
    const lease = token ? windowLeases.get(token) : null;
    const retryAfterMs = Math.max(
      WINDOW_OPERATION_RETRY_AFTER_MS,
      Number(lease?.expiresAt || 0) - Date.now()
    );
    return Object.assign(createNativeError(code, message, 409), { retryAfterMs });
  }

  function windowOperationBusyError() {
    return Object.assign(
      createNativeError('window_operation_busy', 'Browser window operation is already in progress', 409),
      { retryAfterMs: WINDOW_OPERATION_RETRY_AFTER_MS }
    );
  }

  // 冻结失败(含部分窗口失败/中途抛错)时部分窗口可能已被 EnableWindow(false),此时尚无租约、
  // 过期定时器不会兜底,必须立即 best-effort 解冻,否则窗口会滞留禁用态直到下一次成功的租约周期。
  // 返回 { ok } 让调用方把「解冻也失败」这一硬故障沿错误上抛,launcher 才能开安全门禁——
  // 只 warn 会让残留禁用态无声吞掉(P1)。
  async function rollbackWindowFreeze(targetEndpoint) {
    try {
      const result = await runWindowOperation(
        () => windowIsolationImpl({
          endpoint: targetEndpoint,
          frozen: false,
          timeoutMs: windowOperationTimeoutMs
        })
      );
      if (result?.ok === false) {
        logger.warn?.(`[toc-native] freeze rollback incomplete for ${targetEndpoint}: ${result.error || 'unknown_error'}`);
        return { ok: false, error: result.error || 'freeze_rollback_incomplete' };
      }
      return { ok: true };
    } catch (error) {
      logger.warn?.(`[toc-native] freeze rollback failed for ${targetEndpoint}: ${error.message}`);
      return { ok: false, error: error.message || 'freeze_rollback_failed' };
    }
  }

  // 冻结失败后若解冻(回滚)也失败,窗口滞留禁用态:抛出的错误带上 rollbackError,经 HTTP →
  // client → runner 透传到 launcher 的 hard gate。回滚成功则不带,launcher 正常重试即可。
  function throwFreezeFailure(rollback, message) {
    const error = createNativeError('window_isolation_failed', message || 'Unable to freeze browser window', 409);
    if (rollback && rollback.ok === false) {
      error.rollbackError = rollback.error || 'freeze_rollback_failed';
    }
    throw error;
  }

  async function acquireWindowIsolation({ endpoint, owner = '' } = {}) {
    if (closed) throw createNativeError('native_bridge_closed', 'Native automation bridge is closed', 503);
    const targetEndpoint = String(endpoint || '').trim();
    if (!targetEndpoint) throw createNativeError('window_isolation_endpoint_required', 'Browser endpoint is required', 400);
    const endpointKey = windowEndpointKey(targetEndpoint);
    if (windowLeaseByEndpoint.has(endpointKey)) {
      throw activeWindowLeaseError(endpointKey, 'window_isolation_busy', 'Browser window is already isolated');
    }
    if (windowOperationsInFlight.has(endpointKey)) {
      throw windowOperationBusyError();
    }
    windowOperationsInFlight.add(endpointKey);
    try {
      let result;
      try {
        result = await runWindowOperation(
          () => windowIsolationImpl({
            endpoint: targetEndpoint,
            frozen: true,
            timeoutMs: windowOperationTimeoutMs
          })
        );
      } catch (error) {
        const rollback = await rollbackWindowFreeze(targetEndpoint);
        if (rollback.ok === false) {
          error.rollbackError = rollback.error;
        }
        throw error;
      }
      if (result?.ok === false) {
        const rollback = await rollbackWindowFreeze(targetEndpoint);
        throwFreezeFailure(rollback, result.error || 'Unable to freeze browser window');
      }
      if (closed) {
        const rollback = await rollbackWindowFreeze(targetEndpoint);
        const error = createNativeError('native_bridge_closed', 'Native automation bridge is closed', 503);
        if (rollback.ok === false) error.rollbackError = rollback.error;
        throw error;
      }
      const lease = {
        token: randomUUID(),
        endpoint: targetEndpoint,
        endpointKey,
        owner: String(owner || ''),
        state: 'active',
        expiresAt: 0,
        timer: null
      };
      windowLeases.set(lease.token, lease);
      windowLeaseByEndpoint.set(endpointKey, lease.token);
      armWindowExpiry(lease);
      return { ok: true, frozen: true, leaseToken: lease.token, endpoint: targetEndpoint, result };
    } finally {
      windowOperationsInFlight.delete(endpointKey);
    }
  }

  async function recoverWindowInteraction({ endpoint } = {}) {
    if (closed) throw createNativeError('native_bridge_closed', 'Native automation bridge is closed', 503);
    const targetEndpoint = String(endpoint || '').trim();
    if (!targetEndpoint) throw createNativeError('window_isolation_endpoint_required', 'Browser endpoint is required', 400);
    const endpointKey = windowEndpointKey(targetEndpoint);
    if (windowLeaseByEndpoint.has(endpointKey)) {
      throw activeWindowLeaseError(endpointKey, 'window_recovery_busy', 'Browser window is actively isolated');
    }
    if (windowOperationsInFlight.has(endpointKey)) {
      throw windowOperationBusyError();
    }
    windowOperationsInFlight.add(endpointKey);
    try {
      const result = await runWindowOperation(
        () => windowIsolationImpl({
          endpoint: targetEndpoint,
          frozen: false,
          timeoutMs: windowOperationTimeoutMs
        })
      );
      if (result?.ok === false) {
        throw createNativeError('window_recovery_failed', result.error || 'Unable to recover browser window', 409);
      }
      return { ok: true, recovered: true, frozen: false, endpoint: targetEndpoint, result };
    } finally {
      windowOperationsInFlight.delete(endpointKey);
    }
  }

  function heartbeatWindowIsolation(leaseToken) {
    const lease = windowLeases.get(String(leaseToken || ''));
    if (!lease || lease.state !== 'active') return { ok: true, renewed: false };
    armWindowExpiry(lease);
    return { ok: true, renewed: true };
  }

  async function releaseWindowIsolation(leaseToken) {
    const token = String(leaseToken || '');
    const lease = windowLeases.get(token);
    if (!lease) return { ok: true, released: false };
    if (lease.state === 'releasing' || windowOperationsInFlight.has(lease.endpointKey)) {
      throw windowOperationBusyError();
    }
    // Mark releasing before awaiting Win32. A heartbeat already queued by the backend can no
    // longer extend a lease whose owner has started relinquishing it.
    lease.state = 'releasing';
    clearTimeout(lease.timer);
    windowOperationsInFlight.add(lease.endpointKey);
    try {
      const result = await runWindowOperation(
        () => windowIsolationImpl({
          endpoint: lease.endpoint,
          frozen: false,
          timeoutMs: windowOperationTimeoutMs
        })
      );
      if (result?.ok === false) throw new Error(result.error || 'window_unfreeze_failed');
      windowLeases.delete(token);
      windowLeaseByEndpoint.delete(lease.endpointKey);
      return { ok: true, released: true, frozen: false, endpoint: lease.endpoint, result };
    } catch (error) {
      lease.state = 'active';
      armWindowExpiry(lease);
      throw error;
    } finally {
      windowOperationsInFlight.delete(lease.endpointKey);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    if (currentClipboardLease) clearTimeout(currentClipboardLease.timer);
    currentClipboardLease = null;
    const error = createNativeError('native_bridge_closed', 'Native automation bridge is closed', 503);
    while (clipboardQueue.length) {
      const request = clipboardQueue.shift();
      request.cancelled = true;
      request.cleanup?.();
      request.reject(error);
    }
    while (windowOperationPromises.size > 0) {
      await Promise.allSettled([...windowOperationPromises]);
    }
    if (typeof cdpInputRecoveryImpl === 'function') {
      const endpoints = [...new Set([...windowLeases.values()].map((lease) => lease.endpoint).filter(Boolean))];
      const recoveries = await Promise.allSettled(
        endpoints.map((endpoint) => withTimeout(
          Promise.resolve().then(() => cdpInputRecoveryImpl({ endpoint })),
          CDP_INPUT_RECOVERY_TIMEOUT_MS,
          'cdp_input_recovery_timeout'
        ))
      );
      recoveries.forEach((result, index) => {
        if (result.status === 'rejected') {
          logger.warn?.(`[toc-native] CDP input recovery failed for ${endpoints[index]}: ${result.reason?.message || result.reason}`);
        }
      });
    }
    await Promise.allSettled([...windowLeases.keys()].map((token) => releaseWindowIsolation(token)));
  }

  return {
    writeClipboardImage,
    releaseClipboard,
    acquireWindowIsolation,
    recoverWindowInteraction,
    heartbeatWindowIsolation,
    releaseWindowIsolation,
    close,
    getStatus() {
      return {
        ok: true,
        clipboard: {
          leased: Boolean(currentClipboardLease),
          owner: currentClipboardLease?.owner || null,
          queued: clipboardQueue.length
        },
        windows: {
          leased: windowLeases.size,
          endpoints: [...windowLeases.values()].map((lease) => lease.endpoint)
        }
      };
    }
  };
}

function normalizeImageMimeType(value) {
  const mimeType = String(value || 'image/png').split(';')[0].trim().toLowerCase();
  if (!/^image\/(png|jpeg|jpg|webp|gif|bmp)$/.test(mimeType)) {
    throw createNativeError('native_clipboard_invalid_mime_type', 'Unsupported clipboard image type', 400);
  }
  return mimeType === 'image/jpg' ? 'image/jpeg' : mimeType;
}

function decodeImage(value) {
  const encoded = String(value || '').trim();
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw createNativeError('native_clipboard_invalid_image', 'Invalid base64 clipboard image', 400);
  }
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw createNativeError('native_clipboard_image_too_large', 'Clipboard image is empty or too large', 413);
  }
  return buffer;
}

async function recoverCdpInputForEndpoint({ endpoint } = {}) {
  const client = new BossCdpClient({ endpoint: String(endpoint || '') });
  const targets = await client.listTargets();
  const bossTargets = targets.filter((target) => {
    if (target?.type && target.type !== 'page') return false;
    try {
      const hostname = new URL(String(target?.url || '')).hostname.toLowerCase();
      return hostname === 'zhipin.com' || hostname.endsWith('.zhipin.com');
    } catch (_) {
      return false;
    }
  });
  const results = await Promise.allSettled(bossTargets.map((target) => client.setIgnoreInputEvents({
    targetId: target.id,
    urlPrefix: 'https://www.zhipin.com/',
    ignore: false
  })));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return { ok: true, recoveredTargets: bossTargets.length };
}

async function startNativeAutomationBridgeServer(options = {}) {
  const bridge = options.bridge || createNativeAutomationBridge({
    ...options,
    cdpInputRecoveryImpl: options.cdpInputRecoveryImpl || recoverCdpInputForEndpoint
  });
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    handleBridgeRequest({ req, res, bridge, token }).catch((error) => {
      writeJson(res, error.status || 500, {
        error: error.code || 'native_automation_bridge_error',
        message: error.message,
        // 冻结+解冻双失败时携带,供 client → runner → launcher 开安全门禁。
        ...(error.rollbackError ? { rollbackError: String(error.rollbackError) } : {}),
        ...(Number.isFinite(Number(error.retryAfterMs)) && Number(error.retryAfterMs) > 0
          ? { retryAfterMs: Number(error.retryAfterMs) }
          : {})
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    enabled: true,
    url: `http://127.0.0.1:${address.port}`,
    token,
    bridge,
    close: async () => {
      await bridge.close?.();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
  };
}

async function handleBridgeRequest({ req, res, bridge, token }) {
  if (req.headers['x-search-boss-native-token'] !== token) {
    writeJson(res, 401, { error: 'unauthorized', message: 'unauthorized' });
    return;
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/status') {
    writeJson(res, 200, bridge.getStatus());
    return;
  }
  if (req.method === 'POST' && url.pathname === '/clipboard/image') {
    const body = await readJsonBody(req);
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    try {
      writeJson(res, 201, await bridge.writeClipboardImage(body, { signal: controller.signal }));
    } finally {
      req.off('aborted', abort);
      res.off('close', abort);
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/clipboard/release') {
    const body = await readJsonBody(req);
    writeJson(res, 200, bridge.releaseClipboard(body.leaseToken));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/window/acquire') {
    const body = await readJsonBody(req);
    writeJson(res, 201, await bridge.acquireWindowIsolation(body));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/window/recover') {
    const body = await readJsonBody(req);
    writeJson(res, 200, await bridge.recoverWindowInteraction(body));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/window/heartbeat') {
    const body = await readJsonBody(req);
    writeJson(res, 200, bridge.heartbeatWindowIsolation(body.leaseToken));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/window/release') {
    const body = await readJsonBody(req);
    writeJson(res, 200, await bridge.releaseWindowIsolation(body.leaseToken));
    return;
  }
  writeJson(res, 404, { error: 'not_found', message: 'not found' });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      raw += chunk;
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
        settled = true;
        reject(createNativeError('request_body_too_large', 'request body too large', 413));
      }
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(createNativeError('invalid_json', 'invalid json', 400));
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function writeJson(res, status, payload) {
  if (res.destroyed || res.headersSent || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(`${JSON.stringify(payload)}\n`);
}

module.exports = {
  createNativeAutomationBridge,
  startNativeAutomationBridgeServer,
  normalizeImageMimeType,
  decodeImage
};
