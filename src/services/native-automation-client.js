const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 1000;

class NativeAutomationClient {
  constructor({
    url = process.env.TOC_NATIVE_AUTOMATION_BRIDGE_URL || '',
    token = process.env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN || '',
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    heartbeatIntervalMs = 20 * 1000,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval
  } = {}) {
    this.url = String(url || '').replace(/\/$/, '');
    this.token = String(token || '');
    this.fetchImpl = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
  }

  get configured() {
    return Boolean(this.url && this.token && typeof this.fetchImpl === 'function');
  }

  async acquireClipboardImage({ buffer, mimeType = 'image/png', owner = '' } = {}) {
    if (!this.configured) throw new Error('native_automation_bridge_unavailable');
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('native_clipboard_image_required');
    const result = await this.#post('/clipboard/image', {
      base64: buffer.toString('base64'),
      mimeType,
      owner
    });
    const leaseToken = String(result?.leaseToken || '');
    if (!leaseToken) throw new Error('native_clipboard_lease_missing');
    let released = false;
    return {
      ...result,
      leaseToken,
      release: async () => {
        if (released) return false;
        released = true;
        await this.#post('/clipboard/release', { leaseToken });
        return true;
      }
    };
  }

  async recoverWindowInteraction({ endpoint } = {}) {
    if (!this.configured) return { ok: true, recovered: false, skipped: 'native_automation_bridge_unavailable' };
    return this.#post('/window/recover', { endpoint });
  }

  async acquireWindowIsolation({ endpoint, owner = '' } = {}) {
    if (!this.configured) throw new Error('native_automation_bridge_unavailable');
    const result = await this.#post('/window/acquire', { endpoint, owner });
    const leaseToken = String(result?.leaseToken || '');
    if (!leaseToken) throw new Error('window_isolation_lease_missing');
    let released = false;
    const heartbeat = async () => {
      if (released) return false;
      try {
        const renewal = await this.#post('/window/heartbeat', { leaseToken });
        return renewal?.renewed === true;
      } catch (_) {
        return false;
      }
    };
    const heartbeatTimer = this.heartbeatIntervalMs > 0
      ? this.setIntervalImpl(heartbeat, this.heartbeatIntervalMs)
      : null;
    heartbeatTimer?.unref?.();
    return {
      ...result,
      leaseToken,
      heartbeat,
      release: async () => {
        if (released) return false;
        await this.#post('/window/release', { leaseToken });
        released = true;
        if (heartbeatTimer !== null && heartbeatTimer !== undefined) {
          this.clearIntervalImpl(heartbeatTimer);
        }
        return true;
      }
    };
  }

  async #post(pathname, body) {
    const response = await this.fetchImpl(`${this.url}${pathname}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-search-boss-native-token': this.token
      },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload?.message || payload?.error || `native_bridge_http_${response.status}`);
      error.code = payload?.error || 'native_automation_bridge_error';
      error.status = response.status;
      // bridge 侧「冻结失败且解冻也失败」→ 窗口滞留禁用态,透传给 runner/launcher 开硬门禁。
      if (payload?.rollbackError) {
        error.rollbackError = new Error(String(payload.rollbackError));
      }
      throw error;
    }
    return payload;
  }
}

let defaultClient = null;
let defaultClientKey = '';

function getNativeAutomationClient(env = process.env) {
  const url = String(env.TOC_NATIVE_AUTOMATION_BRIDGE_URL || '');
  const token = String(env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN || '');
  const key = `${url}\n${token}`;
  if (!defaultClient || defaultClientKey !== key) {
    defaultClient = new NativeAutomationClient({ url, token });
    defaultClientKey = key;
  }
  return defaultClient;
}

module.exports = {
  NativeAutomationClient,
  getNativeAutomationClient
};
