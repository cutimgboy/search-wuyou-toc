// IP 直连 HTTPS 的 fetch-like 实现(基于 undici)。
//
// 背景:portal ingest 推送网关用 IP(如 101.201.72.152)直连 HTTPS,证书是给域名
// (*.resultscloud.com)签发的、SAN 不含该 IP 且校验不过,且网关按 HTTP Host 头做虚拟
// 主机路由。所以需要:IP 直连 + 关证书校验 + 自定义 Host 头。
//
// 为什么用 undici 而非 node https:实测 node https 的 IP 直连在 app 进程繁忙时段
// (寻源/消红点全程重度操作 Chrome,事件循环被占)会在 TLS 握手前 socket 被断
// ("Client network socket disconnected before secure TLS connection was established"),
// 而同一时刻走 undici 的智聊推送从不断。undici(连接池 + 内部调度)对事件循环压力更
// 鲁棒,故 portal 也改走 undici.request(底层 API 允许设 Host 头,fetch 则会忽略它)。

const { spawn } = require('node:child_process');
const { Agent, request } = require('undici');

// 关证书校验的 dispatcher:仅用于 Portal 网关 HTTPS 场景。
// 这个网关既有 IP 直连 + Host 路由，也有 resultscloud.com 域名入口；默认走
// undici.request；Electron-as-Node 下再降级到系统 curl，避开 Electron TLS ECONNRESET。
const insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } });

function stripBrackets(hostname) {
  return String(hostname || '').replace(/^\[/, '').replace(/\]$/, '');
}

// 主机名是否为 IP 字面量(IPv4 或 IPv6),而非域名。
function isIpHost(hostname) {
  const h = stripBrackets(hostname);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true; // IPv4
  if (h.includes(':')) return true;                    // IPv6
  return false;
}

// 目标是否为「IP 主机 + HTTPS」——满足才需要走 ip-https-fetch(关校验)。
function isIpHttpsUrl(urlStr) {
  let url;
  try { url = new URL(urlStr); } catch (_) { return false; }
  return url.protocol === 'https:' && isIpHost(url.hostname);
}

// Portal 网关 HTTPS：IP 直连或 resultscloud.com 域名都统一走 undici.request。
// 之前只按 IP 判断，若实际配置成 baicai.resultscloud.com 会回落到 fetch，仍可能报：
// Client network socket disconnected before secure TLS connection was established。
function isPortalGatewayHttpsUrl(urlStr) {
  let url;
  try { url = new URL(urlStr); } catch (_) { return false; }
  if (url.protocol !== 'https:') return false;
  const hostname = stripBrackets(url.hostname).toLowerCase();
  return isIpHost(hostname) || hostname === 'resultscloud.com' || hostname.endsWith('.resultscloud.com');
}

// 单次请求:返回 fetch-like { ok, status, headers, text(), json() }。
// Electron 自带 Node 对该 Portal 网关的 TLS 会在握手前 ECONNRESET；同机系统 curl
// 可稳定拿到服务端 HTTP 响应。因此 Electron-as-Node 后台用 curl 作为传输层，普通
// node 仍走 undici.request。
async function ipHttpsFetchOnce(urlStr, options = {}) {
  if (process.versions && process.versions.electron) {
    return curlFetchOnce(urlStr, options);
  }
  const { method = 'GET', headers = {}, body, signal } = options;
  const res = await request(urlStr, { method, headers, body, dispatcher: insecureDispatcher, signal });
  const text = await res.body.text(); // 必须消费 body,否则连接泄漏
  const status = res.statusCode || 0;
  return makeFetchLikeResponse({ status, headers: res.headers, text });
}

function makeFetchLikeResponse({ status, headers = {}, text = '' }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

function curlFetchOnce(urlStr, options = {}) {
  const { method = 'GET', headers = {}, body, signal } = options;
  if (signal && signal.aborted) {
    const error = new Error('This operation was aborted');
    error.name = 'AbortError';
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    const args = [
      '-k',
      '-sS',
      '--http1.1',
      '--max-time', '30',
      '-w', '\n__SEARCH_BOSS_HTTP_STATUS__:%{http_code}',
      '-X', method
    ];
    for (const [key, value] of Object.entries(headers || {})) {
      if (value === undefined || value === null) continue;
      args.push('-H', `${key}: ${String(value)}`);
    }
    if (body !== undefined && body !== null) {
      args.push('--data-binary', '@-');
    }
    args.push(urlStr);

    const child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch (_) {}
      const error = new Error('This operation was aborted');
      error.name = 'AbortError';
      finish(() => reject(error));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => {
      if (settled) return;
      const marker = '\n__SEARCH_BOSS_HTTP_STATUS__:';
      const markerIndex = stdout.lastIndexOf(marker);
      const responseText = markerIndex >= 0 ? stdout.slice(0, markerIndex) : stdout;
      const statusText = markerIndex >= 0 ? stdout.slice(markerIndex + marker.length).trim() : '';
      const status = Number(statusText) || 0;
      if (code !== 0 && status === 0) {
        const error = new Error((stderr || `curl exited with code ${code}`).trim());
        error.code = `CURL_EXIT_${code}`;
        finish(() => reject(error));
        return;
      }
      finish(() => resolve(makeFetchLikeResponse({ status, text: responseText })));
    });

    if (body !== undefined && body !== null) {
      child.stdin.end(String(body));
    } else {
      child.stdin.end();
    }
  });
}

// 对外入口:网络层失败(「请求未送达」错误)递增退避重试,作为 undici 之外的兜底。
// 超时/主动取消(AbortSignal 已触发)不重试;收到 HTTP 响应(含 4xx/5xx)走 resolve 不重试。
function ipHttpsFetch(urlStr, options = {}) {
  const backoffs = [500, 1500, 3000];
  const attempt = (i) => ipHttpsFetchOnce(urlStr, options).catch((error) => {
    const signal = options.signal;
    if ((signal && signal.aborted) || (error && error.name === 'AbortError')) throw error;
    if (i >= backoffs.length) throw error;
    return new Promise((resolve) => setTimeout(resolve, backoffs[i])).then(() => attempt(i + 1));
  });
  return attempt(0);
}

module.exports = { ipHttpsFetch, isIpHttpsUrl, isIpHost, isPortalGatewayHttpsUrl };
