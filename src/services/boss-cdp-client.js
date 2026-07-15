const { cdpFetch, cdpConnectWebSocket, alignCdpWebSocketUrl } = require('./cdp-fetch');
const { setBrowserWindowOpacityByEndpoint } = require('./windows-window-opacity');

class BossCdpClient {
  constructor({
    endpoint = 'http://127.0.0.1:9222',
    requestImpl = cdpFetch,
    connectImpl = cdpConnectWebSocket,
    windowOpacityImpl = setBrowserWindowOpacityByEndpoint,
    inputGuard = false
  } = {}) {
    this.endpoint = endpoint.replace(/\/+$/, '');
    this.requestImpl = requestImpl;
    this.connectImpl = connectImpl;
    this.windowOpacityImpl = windowOpacityImpl;
    this.nextMessageId = 1;
    this.inputGuardEnabled = Boolean(inputGuard);
    this._inputGuards = new Map();
    this._inputGuardAcquisitions = new Map();
    this._inputGuardDrops = [];
    this._inputGateChain = Promise.resolve();
  }

  _alignWsUrl(wsUrl) {
    return alignCdpWebSocketUrl(wsUrl, this.endpoint);
  }

  async listTargets() {
    const response = await this.requestImpl(`${this.endpoint}/json`);

    if (!response.ok) {
      throw new Error(`boss_cdp_list_targets_failed:${response.status || 'unknown'}`);
    }

    const targets = await response.json();
    return Array.isArray(targets) ? targets : [];
  }

  async createTarget(url) {
    if (!url) throw new Error('boss_target_url_required');
    const response = await this.requestImpl(
      `${this.endpoint}/json/new?${encodeURIComponent(String(url))}`,
      { method: 'PUT' }
    );
    if (!response.ok) {
      throw new Error(`boss_cdp_create_target_failed:${response.status || 'unknown'}`);
    }
    const target = await response.json();
    if (!target?.id) throw new Error('boss_cdp_create_target_invalid');
    return target;
  }

  async resolveBossTarget({ targetId = null, urlPrefix = 'https://www.zhipin.com/', preferUrl = null } = {}) {
    const targets = await this.listTargets();

    if (targetId) {
      const target = targets.find((candidate) => candidate?.id === targetId);

      if (isBossPageTarget(target, urlPrefix)) {
        return target;
      }

      // targetId is stale (tab closed/refreshed) — fall through to URL-based discovery
    }

    const bossTabs = targets.filter((candidate) => isBossPageTarget(candidate, urlPrefix));

    if (preferUrl) {
      const preferred = bossTabs.find((t) => t.url && t.url.includes(preferUrl));
      if (preferred) {
        return preferred;
      }
    }

    const target = bossTabs.sort(compareBossTargets).at(0);

    if (!target) {
      throw new Error('boss_target_not_found');
    }

    return target;
  }

  async evaluate({ targetId, expression, urlPrefix, timeoutMs, retries } = {}) {
    return this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Runtime.evaluate',
      params: {
        expression,
        awaitPromise: true,
        returnByValue: true
      },
      timeoutMs,
      retries
    });
  }

  async sendCommand({ targetId, method, params = {}, urlPrefix, timeoutMs = 15_000, retries = 3 } = {}) {
    if (!targetId) {
      throw new Error('boss_target_id_required');
    }

    if (!method || typeof method !== 'string') {
      throw new Error('boss_cdp_method_required');
    }

    if (method === 'Runtime.evaluate') {
      if (!params.expression || typeof params.expression !== 'string') {
        throw new Error('boss_expression_required');
      }
    }

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** (attempt - 1)));
      }

      let connection;
      try {
        const target = await this.resolveBossTarget({ targetId, urlPrefix });
        const websocketUrl = target.webSocketDebuggerUrl;

        if (!websocketUrl) {
          throw new Error('boss_target_websocket_missing');
        }

        connection = await this.connectImpl(this._alignWsUrl(websocketUrl));
        const messageId = this.nextMessageId;
        this.nextMessageId += 1;

        await connection.send(JSON.stringify({ id: messageId, method, params }));

        while (true) {
          let timeoutHandle = null;
          try {
            const timeoutPromise = new Promise((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new Error('boss_cdp_command_timeout')),
                timeoutMs
              );
            });
            const rawMessage = await Promise.race([
              connection.waitForMessage(),
              timeoutPromise
            ]);

            const message = JSON.parse(rawMessage);

            if (message.id !== messageId) {
              continue;
            }

            if (message.error) {
              throw new Error(message.error.message || 'boss_cdp_evaluate_failed');
            }

            return message.result?.result ?? message.result ?? null;
          } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
          }
        }
      } catch (err) {
        lastError = err;
        if (connection) {
          await connection.close().catch(() => {});
          connection = null;
        }
        if (!isTransientCdpError(err)) {
          throw err;
        }
      } finally {
        if (connection) {
          await connection.close().catch(() => {});
        }
      }
    }

    throw lastError;
  }

  async captureScreenshot({ targetId, urlPrefix, format = 'jpeg', quality = 70 } = {}) {
    const target = await this.resolveBossTarget({
      targetId,
      urlPrefix: urlPrefix || 'https://www.zhipin.com/'
    });

    const result = await this.sendCommand({
      targetId: target.id,
      urlPrefix,
      method: 'Page.captureScreenshot',
      params: { format, quality }
    });

    if (!result?.data) {
      throw new Error('boss_screenshot_empty');
    }

    return { data: result.data, format };
  }

  async _resolveFirstPage({ endpoint, signal } = {}) {
    const cdpEndpoint = endpoint || this.endpoint;
    const response = await this.requestImpl(`${cdpEndpoint}/json`, { signal });
    if (!response.ok) {
      throw new Error('boss_cdp_list_targets_failed');
    }
    const targets = await response.json();
    const pages = (Array.isArray(targets) ? targets : []).filter(
      (t) => t.type === 'page' && t.url !== 'about:blank'
        && !t.url.startsWith('devtools://')
        && !t.url.startsWith('chrome://')
        && !t.url.startsWith('chrome-extension://')
    );
    if (!pages.length) {
      throw new Error('boss_no_page_target');
    }
    // 优先 BOSS 域名（zhipin.com）—— 同一个 Chrome 实例可能同时开着 search-boss
    // 自己的 UI（http://localhost:3000）；如果按 Chrome /json 默认顺序取 [0]，
    // 会把自己的 UI 截给「查看」用户看，导致画中画无限递归。
    const bossPage = pages.find((p) => /zhipin\.com/i.test(p.url));
    return bossPage || pages[0];
  }

  async _sendRaw(connection, method, params, timeoutMs = 15000) {
    const messageId = this.nextMessageId;
    this.nextMessageId += 1;
    await connection.send(JSON.stringify({ id: messageId, method, params }));
    while (true) {
      let timeoutHandle = null;
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('boss_cdp_command_timeout')), timeoutMs);
        });
        const raw = await Promise.race([
          connection.waitForMessage(),
          timeoutPromise
        ]);
        const msg = JSON.parse(raw);
        if (msg.id !== messageId) continue;
        if (msg.error) throw new Error(msg.error.message || 'boss_cdp_command_failed');
        return msg.result?.result ?? msg.result ?? null;
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    }
  }

  async captureAnyScreenshot({ endpoint, format = 'jpeg', quality = 60, includeViewport = false } = {}) {
    const target = await this._resolveFirstPage({ endpoint });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      const result = await this._sendRaw(connection, 'Page.captureScreenshot', { format, quality });
      if (!result?.data) {
        throw new Error('boss_screenshot_empty');
      }

      let viewport = null;
      if (includeViewport) {
        try {
          const sizeResult = await this._sendRaw(connection, 'Runtime.evaluate', {
            expression: 'JSON.stringify({width:window.innerWidth,height:window.innerHeight,dpr:window.devicePixelRatio})',
            returnByValue: true
          });
          viewport = JSON.parse(sizeResult?.value || '{}');
        } catch {
          // best-effort
        }
      }

      return { data: result.data, format, url: target.url, title: target.title, viewport };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  // 优雅关闭整个浏览器(Browser.close,走浏览器级 websocket)。用于放弃新增/移除招聘号时,
  // 不留孤儿 Chrome。只关 endpoint 实际答应的那个浏览器,不按端口强杀,绝不误伤别的 Chrome。
  // Browser.close 会让浏览器退出并断开连接,通常拿不到响应——发出即可,短超时容错。
  async closeBrowser({ endpoint } = {}) {
    const cdpEndpoint = (endpoint || this.endpoint).replace(/\/+$/, '');
    const versionResp = await this.requestImpl(`${cdpEndpoint}/json/version`);
    if (!versionResp.ok) {
      throw new Error('boss_cdp_version_failed');
    }
    const version = await versionResp.json();
    const browserWs = version.webSocketDebuggerUrl;
    if (!browserWs) {
      throw new Error('boss_cdp_no_browser_ws');
    }
    const connection = await this.connectImpl(this._alignWsUrl(browserWs));
    try {
      await Promise.race([
        this._sendRaw(connection, 'Browser.close', {}, 3000).catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
      return { ok: true };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async getBrowserDisplayState({ endpoint, timeoutMs = 2500 } = {}) {
    const cdpEndpoint = (endpoint || this.endpoint).replace(/\/+$/, '');
    const normalizedTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : 2500;
    const startedAt = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const remainingMs = () => Math.max(1, normalizedTimeoutMs - (Date.now() - startedAt));
    const connect = async (url) => {
      const pending = Promise.resolve(this.connectImpl(this._alignWsUrl(url), { signal: controller.signal }));
      const connection = await pending;
      if (timedOut) {
        try { await connection?.close?.(); } catch (_) { /* noop */ }
        throw new Error('browser_display_probe_timeout');
      }
      return connection;
    };

    const workPromise = (async () => {
      const page = await this._resolveFirstPage({ endpoint: cdpEndpoint, signal: controller.signal });
      const targetsResponse = await this.requestImpl(`${cdpEndpoint}/json`, { signal: controller.signal });
      const targets = targetsResponse.ok ? await targetsResponse.json() : [];
      const bossPageCount = (Array.isArray(targets) ? targets : []).filter(
        (target) => target?.type === 'page' && /(^|\.)zhipin\.com$/i.test(safeHostname(target.url))
      ).length;

      let pageGeometry = {};
      const pageConnection = await connect(page.webSocketDebuggerUrl);
      try {
        const result = await this._sendRaw(pageConnection, 'Runtime.evaluate', {
          expression: `JSON.stringify({
            screenWidth: window.screen?.width ?? null,
            screenHeight: window.screen?.height ?? null,
            availWidth: window.screen?.availWidth ?? null,
            availHeight: window.screen?.availHeight ?? null,
            outerWidth: window.outerWidth ?? null,
            outerHeight: window.outerHeight ?? null,
            innerWidth: window.innerWidth ?? null,
            innerHeight: window.innerHeight ?? null,
            devicePixelRatio: window.devicePixelRatio ?? null,
            visualViewportScale: window.visualViewport?.scale ?? null,
            visibilityState: document.visibilityState || null
          })`,
          returnByValue: true
        }, remainingMs());
        pageGeometry = JSON.parse(result?.value || '{}');
      } finally {
        await pageConnection.close().catch(() => {});
      }

      const versionResp = await this.requestImpl(`${cdpEndpoint}/json/version`, { signal: controller.signal });
      if (!versionResp.ok) throw new Error('boss_cdp_version_failed');
      const version = await versionResp.json();
      if (!version.webSocketDebuggerUrl) throw new Error('boss_cdp_no_browser_ws');
      const browserConnection = await connect(version.webSocketDebuggerUrl);
      try {
        const win = await this._sendRaw(
          browserConnection,
          'Browser.getWindowForTarget',
          { targetId: page.id },
          remainingMs()
        );
        if (win?.windowId == null) throw new Error('boss_cdp_no_window');
        const result = await this._sendRaw(
          browserConnection,
          'Browser.getWindowBounds',
          { windowId: win.windowId },
          remainingMs()
        );
        const bounds = result?.bounds || {};
        return {
          ok: true,
          endpoint: cdpEndpoint,
          targetId: page.id,
          url: page.url,
          bossPageCount,
          windowId: win.windowId,
          windowState: bounds.windowState || null,
          bounds,
          ...pageGeometry
        };
      } finally {
        await browserConnection.close().catch(() => {});
      }
    })();

    let timeoutHandle = null;
    try {
      return await Promise.race([
        workPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error('browser_display_probe_timeout'));
          }, normalizedTimeoutMs);
        })
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      workPromise.catch(() => {});
    }
  }

  // 设置整个浏览器窗口状态:state='maximized' 最大化并置前(显示),兼容 'normal'。
  // 不再用 state='minimized' 做隐藏;Windows 隐藏对齐网招精灵,走窗口透明度而不是最小化。
  // Browser 域命令必须走浏览器级 websocket
  // (/json/version 的 webSocketDebuggerUrl),用任一页面 target 定位其所属窗口 id。
  async setBrowserWindowState({ endpoint, state, activate = true } = {}) {
    if (state !== 'normal' && state !== 'maximized' && state !== 'minimized') {
      throw new Error('boss_cdp_invalid_window_state');
    }
    const cdpEndpoint = (endpoint || this.endpoint).replace(/\/+$/, '');
    const page = await this._resolveFirstPage({ endpoint: cdpEndpoint });
    const versionResp = await this.requestImpl(`${cdpEndpoint}/json/version`);
    if (!versionResp.ok) {
      throw new Error('boss_cdp_version_failed');
    }
    const version = await versionResp.json();
    const browserWs = version.webSocketDebuggerUrl;
    if (!browserWs) {
      throw new Error('boss_cdp_no_browser_ws');
    }
    const connection = await this.connectImpl(this._alignWsUrl(browserWs));
    try {
      const win = await this._sendRaw(connection, 'Browser.getWindowForTarget', { targetId: page.id });
      const windowId = win?.windowId;
      if (windowId == null) {
        throw new Error('boss_cdp_no_window');
      }
      // Chrome CDP 不允许从 minimized/fullscreen 直接切到 maximized：必须先恢复 normal。
      // getWindowForTarget 在 macOS 最小化后仍可能回报上次 maximized,所以这里不依赖回报状态。
      if (state === 'maximized') {
        await this._sendRaw(connection, 'Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      await this._sendRaw(connection, 'Browser.setWindowBounds', { windowId, bounds: { windowState: state } });
      if (activate && (state === 'normal' || state === 'maximized')) {
        // 显示后把该标签/窗口激活到最前(best-effort,失败不影响已还原/最大化)。
        try { await this._sendRaw(connection, 'Target.activateTarget', { targetId: page.id }); } catch (_) { /* noop */ }
      }
      return { ok: true, windowId, windowState: state };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async setBrowserWindowOpacity({ endpoint, alpha } = {}) {
    return this.windowOpacityImpl({ endpoint: endpoint || this.endpoint, alpha });
  }

  async clickOnAnyPage({ x, y, endpoint } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);
    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }

    const target = await this._resolveFirstPage({ endpoint });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      await this._sendRaw(connection, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: normalizedX, y: normalizedY, button: 'none' });
      await this._sendRaw(connection, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: normalizedX, y: normalizedY, button: 'left', clickCount: 1 });
      await this._sendRaw(connection, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: normalizedX, y: normalizedY, button: 'left', clickCount: 1 });
      return { ok: true, x: normalizedX, y: normalizedY, url: target.url };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async typeTextOnAnyPage({ text, endpoint } = {}) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('boss_text_required');
    }

    const target = await this._resolveFirstPage({ endpoint });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      await this._sendRaw(connection, 'Page.bringToFront', {});
      await this._sendRaw(connection, 'Input.insertText', { text });
      return { ok: true, textLength: text.length, url: target.url };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async pressKeyOnAnyPage({ key, code, keyCode, text, endpoint } = {}) {
    if (!key || !code || !Number.isFinite(Number(keyCode))) {
      throw new Error('boss_key_required');
    }

    const normalizedKeyCode = Number(keyCode);
    const target = await this._resolveFirstPage({ endpoint });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      await this._sendRaw(connection, 'Page.bringToFront', {});
      await this._sendRaw(connection, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key,
        code,
        nativeVirtualKeyCode: normalizedKeyCode,
        windowsVirtualKeyCode: normalizedKeyCode
      });
      if (text !== undefined) {
        await this._sendRaw(connection, 'Input.dispatchKeyEvent', {
          type: 'char',
          key,
          code,
          text,
          nativeVirtualKeyCode: normalizedKeyCode,
          windowsVirtualKeyCode: normalizedKeyCode
        });
      }
      await this._sendRaw(connection, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code,
        nativeVirtualKeyCode: normalizedKeyCode,
        windowsVirtualKeyCode: normalizedKeyCode
      });
      return { ok: true, key, url: target.url };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async scrollOnAnyPage({ x, y, deltaX = 0, deltaY = 0, endpoint } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);
    const normalizedDeltaX = Number(deltaX) || 0;
    const normalizedDeltaY = Number(deltaY) || 0;

    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }
    if (!Number.isFinite(normalizedDeltaX) || !Number.isFinite(normalizedDeltaY) || (!normalizedDeltaX && !normalizedDeltaY)) {
      throw new Error('boss_mouse_wheel_delta_required');
    }

    const target = await this._resolveFirstPage({ endpoint });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      await this._sendRaw(connection, 'Page.bringToFront', {});
      await this._sendRaw(connection, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: normalizedX,
        y: normalizedY,
        deltaX: normalizedDeltaX,
        deltaY: normalizedDeltaY,
        button: 'none'
      });
      return { ok: true, x: normalizedX, y: normalizedY, deltaX: normalizedDeltaX, deltaY: normalizedDeltaY, url: target.url };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async bringToFront({ targetId, urlPrefix } = {}) {
    await this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Page.bringToFront',
      params: {}
    });
  }

  // 注意:Input.setIgnoreInputEvents 是 DevTools 会话作用域——设置它的连接一断开,Chrome
  // 立即复位该状态。经短连接 sendCommand 发送等于没设。此方法仅保留两个用途:
  // 1) ignore=false 清除其他(含已死)会话可能滞留的禁用态(孤儿恢复的双保险);
  // 2) 测试/诊断。执行期真正的禁手走下方 input guard(持久连接 + dispatch 门控)。
  async setIgnoreInputEvents({ targetId, urlPrefix, ignore = true } = {}) {
    await this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.setIgnoreInputEvents',
      params: { ignore: Boolean(ignore) }
    });
    return { ok: true, ignore: Boolean(ignore) };
  }

  // ---- 执行期禁手(页级 input guard) ----
  // 实测语义(见 docs/plans/protect-browser-exchange.md):
  // 1) ignore 状态随设置它的 DevTools 连接断开而复位 → 守卫必须是贯穿整个 run 的持久
  //    连接;runner 进程/连接死亡自动放开(fail-open),不会把浏览器滞留在禁用态。
  // 2) ignore=true 同时屏蔽所有连接的 CDP 合成输入,无同连接豁免 → 自动化自身的每次输入
  //    dispatch 必须在守卫连接上 false→dispatch→true,全程串行化,放行窗口为毫秒级。
  _dropInputGuard(guardKey, { phase = 'unknown', error = null } = {}) {
    const guard = this._inputGuards.get(guardKey);
    this._inputGuards.delete(guardKey);
    if (guard?.connection) {
      guard.connection.close().catch(() => {});
    }
    // 掉守卫必须在 run 事件里可见,console.warn 在客户真机上无人能看到。
    this._inputGuardDrops.push({
      targetId: guardKey,
      phase,
      error: error?.message || null,
      droppedAt: new Date().toISOString()
    });
    if (this._inputGuardDrops.length > 50) {
      this._inputGuardDrops.splice(0, this._inputGuardDrops.length - 50);
    }
  }

  drainInputGuardDrops() {
    return this._inputGuardDrops.splice(0, this._inputGuardDrops.length);
  }

  async _ensureInputGuard({ targetId, urlPrefix }) {
    const guardKey = targetId;
    const existing = this._inputGuards.get(guardKey);
    if (existing) {
      return existing;
    }
    // 同一 target 的并发 acquire 必须共用同一次建连,否则后写者覆盖前者,被覆盖的
    // 连接无人持有、release 找不到,会把浏览器长期滞留在禁手态。
    const pending = this._inputGuardAcquisitions.get(guardKey);
    if (pending) {
      return pending;
    }
    const acquisition = (async () => {
      const target = await this.resolveBossTarget({ targetId, urlPrefix });
      const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
      try {
        await this._sendRaw(connection, 'Input.setIgnoreInputEvents', { ignore: true }, 5000);
      } catch (error) {
        await connection.close().catch(() => {});
        throw error;
      }
      const guard = { connection, targetId: target.id };
      this._inputGuards.set(guardKey, guard);
      return guard;
    })();
    this._inputGuardAcquisitions.set(guardKey, acquisition);
    try {
      return await acquisition;
    } finally {
      this._inputGuardAcquisitions.delete(guardKey);
    }
  }

  // 守卫是保护层不是功能层:任何守卫环节失败都不阻断自动化本身(页面守卫与补偿链路
  // 负责兜底后果),但必须可见(warn)。
  async _withInputGate({ targetId, urlPrefix }, fn) {
    if (!this.inputGuardEnabled || !targetId) {
      return fn();
    }
    const run = async () => {
      // 只有 run 级 acquireInputGuard 明确取得的 guard 才参与门控。禁止在普通命令里
      // 懒创建,否则登录/设置等非 run 操作会留下无人持有、无法按 lease 释放的禁手连接。
      const guard = this._inputGuards.get(targetId);
      if (!guard) return fn();
      let lowered = false;
      try {
        await this._sendRaw(guard.connection, 'Input.setIgnoreInputEvents', { ignore: false }, 5000);
        lowered = true;
      } catch (error) {
        // 守卫连接已死 → Chrome 侧 ignore 会随断连复位。先关闭并移除,本次 dispatch
        // fail-open 交给页面/UID 守卫兜底;后续 run 必须重新 acquire。
        this._dropInputGuard(targetId, { phase: 'lower', error });
        console.warn(`[boss-cdp-client] input guard lower failed for ${targetId}: ${error.message}`);
      }
      try {
        return await fn();
      } finally {
        if (lowered) {
          await this._sendRaw(guard.connection, 'Input.setIgnoreInputEvents', { ignore: true }, 5000)
            .catch((error) => {
              this._dropInputGuard(targetId, { phase: 're_raise', error });
              console.warn(`[boss-cdp-client] input guard re-raise failed for ${targetId}: ${error.message}`);
            });
        }
      }
    };
    const chained = this._inputGateChain.then(run, run);
    this._inputGateChain = chained.then(() => {}, () => {});
    return chained;
  }

  // run 级真实 acquire:连接保持到对应 isolation lease release,覆盖同一 runner 的所有
  // Boss CLI 命令及命令间等待。BOSS_INPUT_GUARD=0 时不能伪装成有效隔离层。
  async acquireInputGuard({ targetId, urlPrefix } = {}) {
    if (!this.inputGuardEnabled) throw new Error('boss_input_guard_disabled');
    const guard = await this._ensureInputGuard({ targetId, urlPrefix });
    return { ok: true, mechanism: 'cdp_session_guard', targetId: guard.targetId };
  }

  // 诊断能力探针,不持有 lease。
  async verifyInputGuard({ targetId, urlPrefix } = {}) {
    if (!this.inputGuardEnabled) throw new Error('boss_input_guard_disabled');
    const target = await this.resolveBossTarget({ targetId, urlPrefix });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      await this._sendRaw(connection, 'Input.setIgnoreInputEvents', { ignore: true }, 5000);
      await this._sendRaw(connection, 'Input.setIgnoreInputEvents', { ignore: false }, 5000);
      return { ok: true, mechanism: 'cdp_session_guard', targetId: target.id };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  async releaseInputGuards() {
    let released = 0;
    const releaseErrors = [];
    for (const [guardKey, guard] of this._inputGuards.entries()) {
      let resetError = null;
      let closeError = null;
      try {
        await this._sendRaw(guard.connection, 'Input.setIgnoreInputEvents', { ignore: false }, 3000);
      } catch (error) {
        resetError = error;
      }
      try {
        await guard.connection.close();
      } catch (error) {
        closeError = error;
      }

      // false 命令确认成功或连接确认关闭,任一条件都足以证明 Chrome 不再禁手。
      if (!resetError || !closeError) {
        this._inputGuards.delete(guardKey);
        released += 1;
        continue;
      }

      // 两条释放路径都失败时状态不确定:保留 guard 供 lease.release 重试并向上报错。
      releaseErrors.push(new AggregateError(
        [resetError, closeError],
        `boss_input_guard_release_failed:${guardKey}`
      ));
    }
    if (releaseErrors.length > 0) {
      throw releaseErrors.length === 1
        ? releaseErrors[0]
        : new AggregateError(releaseErrors, 'boss_input_guard_release_failed');
    }
    return { ok: true, released };
  }

  async dispatchInsertText({ targetId, urlPrefix, text } = {}) {
    await this._withInputGate({ targetId, urlPrefix }, () => this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.insertText',
      params: { text }
    }));
  }

  async dispatchKeyDown({
    targetId,
    urlPrefix,
    key,
    code,
    keyCode,
    nativeVirtualKeyCode,
    windowsVirtualKeyCode,
    type = 'keyDown',
    text,
    modifiers,
    commands
  } = {}) {
    const params = {
      type,
      key,
      code,
      nativeVirtualKeyCode: nativeVirtualKeyCode || keyCode || 0,
      windowsVirtualKeyCode: windowsVirtualKeyCode || keyCode || 0
    };
    if (type === 'char' && text !== undefined) params.text = text;
    if (Number.isFinite(Number(modifiers))) params.modifiers = Number(modifiers);
    if (Array.isArray(commands) && commands.length > 0) params.commands = commands;
    await this._withInputGate({ targetId, urlPrefix }, () => this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.dispatchKeyEvent',
      params
    }));
  }

  async dispatchMouseMove({ targetId, urlPrefix, x, y } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);
    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }
    await this._withInputGate({ targetId, urlPrefix }, () => this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mouseMoved', x: normalizedX, y: normalizedY, button: 'none' }
    }));
  }

  // press→dwell→release 全程一个门控窗口:按压期间守卫保持放行,不会在真人化 dwell
  // 中途重新拉闸吞掉 mouseReleased。
  async dispatchMouseClick({ targetId, x, y, urlPrefix } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);

    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }

    await this._withInputGate({ targetId, urlPrefix }, async () => {
      await this.sendCommand({
        targetId,
        urlPrefix,
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          x: normalizedX,
          y: normalizedY,
          button: 'none'
        }
      });

      await this.sendCommand({
        targetId,
        urlPrefix,
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mousePressed',
          x: normalizedX,
          y: normalizedY,
          button: 'left',
          clickCount: 1
        }
      });

      // 真人点击 mousedown→mouseup 有 ~60-150ms 的按压时长，且手指会有像素级微动；
      // CDP 三连背靠背发出会让 press→release 的 dwell≈0、落点完全重合，是单次即可
      // 定性的合成点击指纹。补一段有界随机 dwell + release 落点 ±1px 微抖贴近真人。
      const dwellMs = 60 + Math.floor(Math.random() * 90);
      await new Promise((resolve) => setTimeout(resolve, dwellMs));
      const releaseX = normalizedX + (Math.random() * 2 - 1);
      const releaseY = normalizedY + (Math.random() * 2 - 1);

      await this.sendCommand({
        targetId,
        urlPrefix,
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseReleased',
          x: releaseX,
          y: releaseY,
          button: 'left',
          clickCount: 1
        }
      });
    });
  }

  // 底层真实滚轮原语:走 sendCommand({targetId,urlPrefix}) 路由到具体 BOSS 目标页
  // （与 dispatchMouseClick 同款定位方式，而非 scrollOnAnyPage 的 _resolveFirstPage
  // 选第一页——后者会落到错误的页/iframe）。Input.dispatchMouseEvent type=mouseWheel
  // 生成的是内核级 trusted wheel 事件（isTrusted=true），取代页面内 new WheelEvent
  // 合成事件（isTrusted=false）与直接写 scrollTop 这两种高判别度的机器特征。
  async dispatchMouseWheel({ targetId, urlPrefix, x, y, deltaX = 0, deltaY = 0 } = {}) {
    await this._withInputGate({ targetId, urlPrefix }, () => this._dispatchMouseWheelUngated({
      targetId, urlPrefix, x, y, deltaX, deltaY
    }));
  }

  async _dispatchMouseWheelUngated({ targetId, urlPrefix, x, y, deltaX = 0, deltaY = 0 } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);
    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }
    await this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.dispatchMouseEvent',
      params: {
        type: 'mouseWheel',
        x: normalizedX,
        y: normalizedY,
        deltaX: Number(deltaX) || 0,
        deltaY: Number(deltaY) || 0,
        button: 'none'
      }
    });
  }

  // 拟人化滚动:把一段总位移拆成多个 280-500px 的滚轮 tick（对标网招精灵的
  // mac 触控板 delta 序列），逐 tick 真实滚轮派发，垂直滚动时叠加 ±2px 水平漂移，
  // tick 间隔 3-16ms 高精度停顿。绝对位置无关的「向下滚一段加载更多 / 翻列表」场景用它。
  async humanWheelScroll({ targetId, urlPrefix, x, y, totalDeltaY = 0, totalDeltaX = 0 } = {}) {
    const baseX = Number(x);
    const baseY = Number(y);
    if (!Number.isFinite(baseX) || !Number.isFinite(baseY)) {
      throw new Error('boss_mouse_coordinates_required');
    }

    let remainingY = Number(totalDeltaY) || 0;
    let remainingX = Number(totalDeltaX) || 0;
    if (!remainingY && !remainingX) {
      throw new Error('boss_mouse_wheel_delta_required');
    }

    const dirY = remainingY >= 0 ? 1 : -1;
    const dirX = remainingX >= 0 ? 1 : -1;
    let ticks = 0;

    // 整段滚动一个门控窗口(tick 间隔仅 3-16ms,逐 tick 开关闸只会放大放行窗口),
    // 因此 tick 内部走 ungated 原语,避免嵌套门控在串行链上自锁。
    await this._withInputGate({ targetId, urlPrefix }, async () => {
      // guard 上限防御性兜底:最坏 64 个 tick（>10k px 单段滚动也够），避免异常 delta 死循环。
      while ((Math.abs(remainingY) > 0.5 || Math.abs(remainingX) > 0.5) && ticks < 64) {
        ticks += 1;

        let tickY = 0;
        if (Math.abs(remainingY) > 0.5) {
          const chunkY = Math.min(Math.abs(remainingY), 280 + Math.random() * 220);
          tickY = dirY * Math.round(chunkY);
          remainingY -= tickY;
        }

        let tickX = 0;
        if (Math.abs(remainingX) > 0.5) {
          const chunkX = Math.min(Math.abs(remainingX), 120 + Math.random() * 160);
          tickX = dirX * Math.round(chunkX);
          remainingX -= tickX;
        } else if (tickY !== 0) {
          // 真人滚动鼠标会带轻微横向抖动,纯垂直滚也叠 ±2px。
          tickX = Math.round(Math.random() * 4 - 2);
        }

        await this._dispatchMouseWheelUngated({ targetId, urlPrefix, x: baseX, y: baseY, deltaX: tickX, deltaY: tickY });
        await new Promise((resolve) => setTimeout(resolve, 3 + Math.floor(Math.random() * 13)));
      }
    });

    return { ok: true, x: baseX, y: baseY, totalDeltaY: Number(totalDeltaY) || 0, ticks };
  }
}

function safeHostname(value) {
  try {
    return new URL(String(value || '')).hostname;
  } catch (_) {
    return '';
  }
}

function isBossPageTarget(target, urlPrefix) {
  if (!target || target.type !== 'page' || typeof target.url !== 'string') {
    return false;
  }

  if (target.url === 'about:blank' || target.url.startsWith('devtools://')) {
    return false;
  }

  return target.url.startsWith(urlPrefix);
}

function compareBossTargets(left, right) {
  return scoreBossTarget(right) - scoreBossTarget(left);
}

function scoreBossTarget(target) {
  const url = String(target?.url || '');

  if (url.includes('/web/chat/recommend')) {
    return 500;
  }

  if (url.includes('/web/chat/index')) {
    return 400;
  }

  if (url.includes('/web/geek/')) {
    return 300;
  }

  if (url.includes('/web/user/')) {
    return 50;
  }

  return 100;
}

async function connectWebSocket(url) {
  const socket = new WebSocket(url);
  const messageQueue = [];
  const waiters = [];

  const flushWaiter = (payload) => {
    const waiter = waiters.shift();

    if (waiter) {
      waiter.resolve(payload);
      return true;
    }

    return false;
  };

  socket.addEventListener('message', (event) => {
    if (!flushWaiter(event.data)) {
      messageQueue.push(event.data);
    }
  });

  socket.addEventListener('error', () => {
    const error = new Error('boss_cdp_socket_error');
    while (waiters.length > 0) {
      waiters.shift().reject(error);
    }
  });

  socket.addEventListener('close', () => {
    const error = new Error('boss_cdp_socket_closed');
    while (waiters.length > 0) {
      waiters.shift().reject(error);
    }
  });
  await waitForSocketOpen(socket);

  return {
    send(message) {
      socket.send(message);
    },
    waitForMessage() {
      if (messageQueue.length > 0) {
        return Promise.resolve(messageQueue.shift());
      }

      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    close() {
      if (
        socket.readyState === WebSocket.CLOSING ||
        socket.readyState === WebSocket.CLOSED
      ) {
        return Promise.resolve();
      }

      socket.close();
      return Promise.resolve();
    }
  };
}

function waitForSocketOpen(socket) {
  if (socket.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.removeEventListener('open', handleOpen);
      socket.removeEventListener('error', handleError);
      socket.removeEventListener('close', handleClose);
    };

    const handleOpen = () => {
      cleanup();
      resolve();
    };

    const handleError = () => {
      cleanup();
      reject(new Error('boss_cdp_socket_error'));
    };

    const handleClose = () => {
      cleanup();
      reject(new Error('boss_cdp_socket_closed'));
    };

    socket.addEventListener('open', handleOpen, { once: true });
    socket.addEventListener('error', handleError, { once: true });
    socket.addEventListener('close', handleClose, { once: true });
  });
}

function isTransientCdpError(err) {
  const msg = String(err?.message || '');
  return (
    msg.includes('boss_cdp_socket_error') ||
    msg.includes('boss_cdp_socket_closed') ||
    msg.includes('boss_cdp_list_targets_failed') ||
    msg.includes('boss_target_not_found') ||
    msg.includes('boss_cdp_command_timeout')
  );
}

module.exports = {
  BossCdpClient,
  connectWebSocket
};
