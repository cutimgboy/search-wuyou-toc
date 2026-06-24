const { cdpFetch, cdpConnectWebSocket, alignCdpWebSocketUrl } = require('./cdp-fetch');

class BossCdpClient {
  constructor({
    endpoint = 'http://127.0.0.1:9222',
    requestImpl = cdpFetch,
    connectImpl = cdpConnectWebSocket
  } = {}) {
    this.endpoint = endpoint.replace(/\/+$/, '');
    this.requestImpl = requestImpl;
    this.connectImpl = connectImpl;
    this.nextMessageId = 1;
    // 反风控:记录最近一次指针落点,作为下一次贝塞尔移动轨迹的起点(瞬移→连续移动)。
    this._lastPointer = null;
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

  async evaluate({ targetId, expression, urlPrefix } = {}) {
    return this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Runtime.evaluate',
      params: {
        expression,
        awaitPromise: true,
        returnByValue: true
      }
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
          const rawMessage = await Promise.race([
            connection.waitForMessage(),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('boss_cdp_command_timeout')), timeoutMs)
            )
          ]);

          const message = JSON.parse(rawMessage);

          if (message.id !== messageId) {
            continue;
          }

          if (message.error) {
            throw new Error(message.error.message || 'boss_cdp_evaluate_failed');
          }

          return message.result?.result ?? message.result ?? null;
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

  async _resolveFirstPage({ endpoint } = {}) {
    const cdpEndpoint = endpoint || this.endpoint;
    const response = await this.requestImpl(`${cdpEndpoint}/json`);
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

  // ── 反检测:鼠标贝塞尔移动轨迹(自实现,无新依赖) ─────────────────────────
  // BOSS 700061 的一个检测点是"指针瞬移到落点"——只有 mouseMoved(落点)而无移动过程,
  // 或移动轨迹过于均匀。这里在 mousePressed 之前沿三次贝塞尔曲线分多步发 mouseMoved,
  // 步数/控制点/步间延时均有界随机,速度用 ease-in-out 做成非匀速。全程 best-effort,
  // 任何异常都被吞掉,不影响后续 press/release 点击本身。

  _mouseTrajectoryEnabled(override) {
    if (override === false) return false;
    if (override === true) return true;
    // 默认开启;与 BOSS_BROWSER_FOCUS_EMULATION 一致用 !== '0' 作 opt-out。
    return process.env.BOSS_MOUSE_TRAJECTORY !== '0';
  }

  // 生成从 (fromX,fromY) 到 (toX,toY) 的三次贝塞尔采样点(不含起点,含终点附近若干步)。
  _buildMouseTrajectory(fromX, fromY, toX, toY) {
    const dx = toX - fromX;
    const dy = toY - fromY;
    const dist = Math.hypot(dx, dy);

    // 步数:随距离温和增长但有界,避免长距离拖慢吞吐。
    const steps = Math.max(
      6,
      Math.min(14, Math.round(6 + dist / 60 + Math.random() * 3))
    );

    // 控制点:在连线"前/后段"附近,沿法线方向加有界随机弓背,让曲线自然弯而非直线。
    const rnd = (a, b) => a + Math.random() * (b - a);
    const len = dist || 1;
    const nx = -dy / len; // 单位法向量
    const ny = dx / len;
    // 弓背幅度:距离的一个有界比例,叠加一个小绝对量;随机左右偏。
    const bow1 = (rnd(0.08, 0.22) * dist + rnd(2, 10)) * (Math.random() < 0.5 ? -1 : 1);
    const bow2 = (rnd(0.08, 0.22) * dist + rnd(2, 10)) * (Math.random() < 0.5 ? -1 : 1);
    const t1 = rnd(0.20, 0.40);
    const t2 = rnd(0.60, 0.80);
    const p1x = fromX + dx * t1 + nx * bow1;
    const p1y = fromY + dy * t1 + ny * bow1;
    const p2x = fromX + dx * t2 + nx * bow2;
    const p2y = fromY + dy * t2 + ny * bow2;

    // ease-in-out:慢起步→中段快→慢收尾;对参数 u 做缓动后再代入贝塞尔,
    // 使空间步距非匀速(这正是规避"轨迹过均匀"的关键)。
    const ease = (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
    const bezier = (t, a, b, c, d) => {
      const mt = 1 - t;
      return mt * mt * mt * a + 3 * mt * mt * t * b + 3 * mt * t * t * c + t * t * t * d;
    };

    const points = [];
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      let px = bezier(t, fromX, p1x, p2x, toX);
      let py = bezier(t, fromY, p1y, p2y, toY);
      if (i < steps) {
        // 中途像素级微抖(手部不稳),终点不抖以保证精确落点。
        px += Math.random() * 1.2 - 0.6;
        py += Math.random() * 1.2 - 0.6;
      } else {
        px = toX;
        py = toY;
      }
      points.push({ x: px, y: py });
    }
    return points;
  }

  // emitFn(x, y) 必须发一条 mouseMoved(button:'none');由调用方按各自连接语义闭包传入。
  async _emitMouseTrajectory(emitFn, toX, toY, { trajectory, pointerKey = 'default' } = {}) {
    if (!this._mouseTrajectoryEnabled(trajectory)) {
      this._lastPointer = { key: pointerKey, x: toX, y: toY };
      return;
    }
    try {
      // 仅当上一落点属于同一 target 时才作为轨迹起点;跨页/跨 target 复用旧坐标会拼出
      // 一条横跨视口的不自然长轨迹(指针"记得"上个页面的位置),反成弱指纹——换页时
      // 视作无历史,从目标点附近随机起步。
      let start = (this._lastPointer
        && this._lastPointer.key === pointerKey
        && Number.isFinite(this._lastPointer.x)
        && Number.isFinite(this._lastPointer.y))
        ? this._lastPointer
        : null;
      if (!start) {
        // 首次/换页无历史:从目标点附近一个有界随机偏移起步,模拟指针本就在页面别处。
        const ang = Math.random() * Math.PI * 2;
        const r = 40 + Math.random() * 120;
        start = { x: toX + Math.cos(ang) * r, y: toY + Math.sin(ang) * r };
      }
      const points = this._buildMouseTrajectory(start.x, start.y, toX, toY);
      for (const p of points) {
        await emitFn(p.x, p.y);
        // 步间有界随机延时;整体几十~两百毫秒级,不拖累吞吐。
        const gap = 6 + Math.floor(Math.random() * 12);
        await new Promise((resolve) => setTimeout(resolve, gap));
      }
    } catch {
      // best-effort:轨迹失败绝不影响后续 press/release。
    } finally {
      this._lastPointer = { key: pointerKey, x: toX, y: toY };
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

  async clickOnAnyPage({ x, y, endpoint, trajectory } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);
    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }

    const target = await this._resolveFirstPage({ endpoint });
    const connection = await this.connectImpl(this._alignWsUrl(target.webSocketDebuggerUrl));
    try {
      // 反检测:复用同一条持久连接,先沿贝塞尔曲线走到目标点再按下。
      await this._emitMouseTrajectory(
        (mx, my) => this._sendRaw(connection, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: mx, y: my, button: 'none' }),
        normalizedX,
        normalizedY,
        { trajectory, pointerKey: target.id }
      );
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

  async dispatchInsertText({ targetId, urlPrefix, text } = {}) {
    await this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.insertText',
      params: { text }
    });
  }

  // 拟人中文输入:用 Input.imeSetComposition 逐字推进 composition(让页面收到
  // compositionstart/compositionupdate/compositionend + input 的真实事件流),再
  // commit。imeSetComposition 的 text 是「当前 composition 缓冲区的完整文本」,直接
  // 喂中文字符即可——风控脚本能观测到的只有事件序列与最终文本,无法区分缓冲区里是拼音
  // 还是汉字,故无需引入 pinyin/jieba 分词依赖(零新依赖)。
  //
  // 关键:任一步失败/超时都直接抛错,由调用方(sendChatMessage)catch 后回退到
  // 整段 Input.insertText,绝不让发送流程因为拟人化而卡死或失败。
  // 不改 dispatchInsertText 的签名/返回,本方法是纯新增。
  async dispatchHumanizedText({
    targetId,
    urlPrefix,
    text,
    stepTimeoutMs = 4_000,
    random = Math.random
  } = {}) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('boss_text_required');
    }

    // 按 code point 切分,避免把 emoji / 代理对(surrogate pair)从中间切半。
    const chars = Array.from(text);
    let committed = '';
    let composing = '';

    const step = (method, params) =>
      this.sendCommand({ targetId, urlPrefix, method, params, timeoutMs: stepTimeoutMs });
    const sleep = (min, max) =>
      new Promise((resolve) => setTimeout(resolve, min + Math.floor(random() * (max - min))));

    let i = 0;
    while (i < chars.length) {
      // 真人一次 composition 通常输入 1~4 个字(一个词)后回车上屏。这里把整段
      // 拆成若干个 composition 段,每段内逐字推进 imeSetComposition。
      const segLen = 1 + Math.floor(random() * 4);
      const seg = chars.slice(i, i + segLen);
      composing = '';

      for (let k = 0; k < seg.length; k++) {
        composing += seg[k];
        const caret = composing.length;
        // imeSetComposition:text=当前缓冲区全文,selectionStart/End=光标(置于末尾)。
        // 首次调用触发 compositionstart,后续触发 compositionupdate。
        await step('Input.imeSetComposition', {
          text: composing,
          selectionStart: caret,
          selectionEnd: caret
        });
        // 偶发「错别字 + 退格」修正(低概率 ~7%,且不在段首,保证有内容可回删)。
        if (k > 0 && random() < 0.07) {
          const typo = composing + pickTypoChar(random);
          await step('Input.imeSetComposition', {
            text: typo,
            selectionStart: typo.length,
            selectionEnd: typo.length
          });
          await sleep(120, 320);
          // 退格回到正确缓冲区。
          await step('Input.imeSetComposition', {
            text: composing,
            selectionStart: caret,
            selectionEnd: caret
          });
        }
        // 字符间有界随机延时,贴近真人手速。
        await sleep(45, 160);
      }

      // commit 当前 composition 段:composition 激活时 Input.insertText 会以这段文本
      // 触发 compositionend + input(而非一次性整段 input),完成上屏。
      await step('Input.insertText', { text: composing });
      committed += composing;
      i += seg.length;
      // 词间停顿(真人选词/思考)。
      await sleep(80, 260);
    }

    return { ok: true, textLength: committed.length, mode: 'composition' };
  }

  async dispatchKeyDown({ targetId, urlPrefix, key, code, keyCode, nativeVirtualKeyCode, windowsVirtualKeyCode, type = 'keyDown', text } = {}) {
    const params = {
      type,
      key,
      code,
      nativeVirtualKeyCode: nativeVirtualKeyCode || keyCode || 0,
      windowsVirtualKeyCode: windowsVirtualKeyCode || keyCode || 0
    };
    if (type === 'char' && text !== undefined) {
      params.text = text;
    }
    await this.sendCommand({
      targetId,
      urlPrefix,
      method: 'Input.dispatchKeyEvent',
      params
    });
  }

  async dispatchMouseClick({ targetId, x, y, urlPrefix, trajectory } = {}) {
    const normalizedX = Number(x);
    const normalizedY = Number(y);

    if (!Number.isFinite(normalizedX) || !Number.isFinite(normalizedY)) {
      throw new Error('boss_mouse_coordinates_required');
    }

    // 反检测:在落点 mouseMoved/press 之前先沿贝塞尔曲线"走"到目标点,消除指针瞬移指纹。
    await this._emitMouseTrajectory(
      (mx, my) => this.sendCommand({
        targetId,
        urlPrefix,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: mx, y: my, button: 'none' }
      }),
      normalizedX,
      normalizedY,
      { trajectory, pointerKey: targetId || 'boss-default' }
    );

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
  }
}

// 错别字修正用的零依赖候选字池(常见高频中文字),供 dispatchHumanizedText 复用。
// 用内联常量池避免引入分词/拼音库。
const TYPO_POOL = Array.from('的了是在我有和就不人都一个上也很到说要去你会着没看好自这');
function pickTypoChar(random = Math.random) {
  return TYPO_POOL[Math.floor(random() * TYPO_POOL.length)] || '的';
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
