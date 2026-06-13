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

const { Agent, request } = require('undici');

// 关证书校验的 dispatcher:仅用于 IP 直连这一种场景。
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

// 单次请求:undici.request,返回 fetch-like { ok, status, headers, text(), json() }。
// 支持 method/headers(含 Host)/body/signal,够 portal-ingest-push 使用。
async function ipHttpsFetchOnce(urlStr, options = {}) {
  const { method = 'GET', headers = {}, body, signal } = options;
  const res = await request(urlStr, { method, headers, body, dispatcher: insecureDispatcher, signal });
  const text = await res.body.text(); // 必须消费 body,否则连接泄漏
  const status = res.statusCode || 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: res.headers,
    text: async () => text,
    json: async () => JSON.parse(text)
  };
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

module.exports = { ipHttpsFetch, isIpHttpsUrl, isIpHost };
