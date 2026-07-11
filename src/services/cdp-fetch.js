'use strict';

// Chrome 的 CDP HTTP / WebSocket 端口会拒绝 Host header 既不是 IP 也不是 "localhost" 的请求。
// 在 local-arm-dev 走 host.docker.internal:9222 时,默认 Host 就是 host.docker.internal,
// 会被 Chrome 拒掉。这里强制 Host: localhost,Chrome 把它视为 loopback 放行。
// server-amd64-prod 走 127.0.0.1:9222 时也 OK —— 127.0.0.1 和 localhost 都在白名单。
//
// Node 22 的全局 fetch (undici) 会强制把 Host header 设为 URL 的 host,无法用 init.headers
// 覆盖,所以这里走原生 http 模块,自己重新拼一个 fetch-like 返回值。

const http = require('node:http');
const WsModule = require('ws');
const WsWebSocket = WsModule.WebSocket || WsModule;

function cdpFetch(input, init = {}) {
  const url = typeof input === 'string' ? new URL(input) : new URL(input.url || input);
  const headers = {};
  const inputHeaders = init.headers instanceof Headers
    ? Object.fromEntries(init.headers.entries())
    : { ...(init.headers || {}) };
  for (const [k, v] of Object.entries(inputHeaders)) {
    if (k.toLowerCase() === 'host') continue;
    headers[k] = v;
  }
  headers.Host = 'localhost';

  return new Promise((resolve, reject) => {
    const req = http.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: init.method || 'GET',
      headers,
      signal: init.signal
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const status = res.statusCode || 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: res.statusMessage || '',
          headers: res.headers,
          text: async () => buffer.toString('utf8'),
          json: async () => JSON.parse(buffer.toString('utf8'))
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (init.body !== undefined && init.body !== null) {
      req.write(typeof init.body === 'string' ? init.body : Buffer.from(init.body));
    }
    req.end();
  });
}

function cdpWebSocket(url) {
  return new WsWebSocket(url, { headers: { Host: 'localhost' } });
}

// Chrome 会把 Host header 回显进 webSocketDebuggerUrl —— 我们用 Host: localhost 之后,
// 返回的 URL 形如 "ws://localhost/devtools/..."(端口被省掉),从容器再 dial 这个 URL
// 会落到容器自身 loopback。这里把 host:port 部分换回我们最初连过去的 endpoint。
function alignCdpWebSocketUrl(wsUrl, anchorEndpoint) {
  try {
    const ws = new URL(wsUrl);
    const anchor = new URL(anchorEndpoint);
    ws.host = anchor.host;
    return ws.toString();
  } catch {
    return wsUrl;
  }
}

async function cdpConnectWebSocket(url, { signal = null } = {}) {
  const socket = cdpWebSocket(url);
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('open', onOpen);
      socket.off('error', onError);
      socket.off('close', onClose);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onOpen = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error('boss_cdp_socket_error')); };
    const onClose = () => { cleanup(); reject(new Error('boss_cdp_socket_closed')); };
    const onAbort = () => {
      cleanup();
      try { socket.terminate(); } catch (_) { /* noop */ }
      reject(new Error('boss_cdp_socket_aborted'));
    };
    if (signal?.aborted) return onAbort();
    socket.once('open', onOpen);
    socket.once('error', onError);
    socket.once('close', onClose);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

  const messageQueue = [];
  const waiters = [];
  const flushWaiter = (payload) => {
    const waiter = waiters.shift();
    if (waiter) { waiter.resolve(payload); return true; }
    return false;
  };

  socket.on('message', (data) => {
    const payload = typeof data === 'string' ? data : data.toString('utf8');
    if (!flushWaiter(payload)) messageQueue.push(payload);
  });
  socket.on('error', () => {
    const error = new Error('boss_cdp_socket_error');
    while (waiters.length > 0) waiters.shift().reject(error);
  });
  socket.on('close', () => {
    const error = new Error('boss_cdp_socket_closed');
    while (waiters.length > 0) waiters.shift().reject(error);
  });

  return {
    send(message) { socket.send(message); },
    waitForMessage() {
      if (messageQueue.length > 0) return Promise.resolve(messageQueue.shift());
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    close() {
      if (socket.readyState === WsWebSocket.CLOSING || socket.readyState === WsWebSocket.CLOSED) {
        return Promise.resolve();
      }
      socket.close();
      return Promise.resolve();
    }
  };
}

module.exports = { cdpFetch, cdpWebSocket, cdpConnectWebSocket, alignCdpWebSocketUrl };
