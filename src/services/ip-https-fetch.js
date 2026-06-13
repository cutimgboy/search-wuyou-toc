// IP 直连 HTTPS 的 fetch-like 实现。
//
// 背景:portal ingest 推送网关用 IP(如 101.201.72.152)直连 HTTPS,但其证书是给
// 域名(*.resultscloud.com)签发的,SAN 不含该 IP。Node 全局 fetch(undici)做严格
// TLS 校验会报 ERR_TLS_CERT_ALTNAME_INVALID,握手即失败,请求根本发不出去。
//
// 这里基于 node:https 实现一个最小 fetch-like:对 IP+HTTPS 关闭证书校验
// (rejectUnauthorized:false)直接推。仅供 IP 主机使用——域名仍走正常 fetch 保留校验。
// 关闭校验存在中间人风险,务必只在可信内网/专线链路上使用。

const https = require('https');

// keepAlive 关闭:低频推送下复用的长连接可能已被服务端悄悄关闭,复用陈旧 socket 会触发
// "Client network socket disconnected before secure TLS connection was established"。
// 每次新建连接,握手开销在低频场景可忽略。
const insecureAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });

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

// 目标是否为「IP 主机 + HTTPS」——满足才需要放宽证书校验。
function isIpHttpsUrl(urlStr) {
  let url;
  try { url = new URL(urlStr); } catch (_) { return false; }
  return url.protocol === 'https:' && isIpHost(url.hostname);
}

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers || {}).some((k) => k.toLowerCase() === target);
}

// 最小 fetch-like(单次):返回 { ok, status, headers, text(), json() }。
// 支持 method/headers/body/signal(AbortSignal),够 portal-ingest-push 使用。
function ipHttpsFetchOnce(urlStr, options = {}) {
  const { method = 'GET', headers = {}, body, signal } = options;
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(urlStr); } catch (error) { reject(error); return; }

    if (signal && signal.aborted) { reject(new Error('aborted')); return; }

    const reqHeaders = { ...headers };
    let payload = null;
    if (body != null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
      if (!hasHeader(reqHeaders, 'content-length')) reqHeaders['Content-Length'] = payload.length;
    }

    const req = https.request(url, { method, headers: reqHeaders, agent: insecureAgent }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: res.headers,
          text: async () => text,
          json: async () => JSON.parse(text)
        });
      });
    });

    req.on('error', reject);

    if (signal) {
      signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }

    if (payload) req.write(payload);
    req.end();
  });
}

// 对外入口:网络层失败(TLS 握手前 socket 断开、连接重置等「请求未送达」错误)递增退避重试。
// 实测独立进程(系统/Electron node、串行/并发)对该网关都 100% 稳定,失败只出现在 app
// 进程繁忙时段(启动初期 + Chrome/CDP/消红点并发)——事件循环被占,node https 的 IP 直连
// 在 TLS 握手前 socket 被断。递增退避(0.5s/1.5s/3s)等事件循环空闲再试,避开繁忙窗口。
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
