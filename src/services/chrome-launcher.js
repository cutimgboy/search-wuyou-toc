const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const WebSocket = require('ws');
const { cdpFetch, cdpWebSocket, alignCdpWebSocketUrl } = require('./cdp-fetch');

const LINUX_CHROME_CANDIDATES = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/ungoogled-chromium',
  '/snap/bin/chromium',
  '/usr/lib/chromium/chromium',
  '/usr/lib/chromium-browser/chromium-browser',
  '/usr/lib64/ungoogled-chromium/ungoogled-chromium',
  '/opt/google/chrome/chrome',
  '/opt/google/chrome/google-chrome',
];

const LINUX_WHICH_NAMES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium-browser',
  'chromium',
  'ungoogled-chromium',
];

let _cachedLinuxChromePath = null;

function detectLinuxChromePath() {
  if (_cachedLinuxChromePath) return _cachedLinuxChromePath;

  for (const candidate of LINUX_CHROME_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      console.log(`[chrome-launcher] Detected Linux browser: ${candidate}`);
      _cachedLinuxChromePath = candidate;
      return candidate;
    } catch {}
  }

  for (const name of LINUX_WHICH_NAMES) {
    try {
      const resolved = execFileSync('which', [name], { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString().trim();
      if (resolved) {
        console.log(`[chrome-launcher] Detected Linux browser via which: ${resolved}`);
        _cachedLinuxChromePath = resolved;
        return resolved;
      }
    } catch {}
  }

  console.warn('[chrome-launcher] No Chrome/Chromium found on Linux, falling back to "google-chrome"');
  _cachedLinuxChromePath = 'google-chrome';
  return _cachedLinuxChromePath;
}

const DEFAULT_CHROME_PATHS = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
};

// Windows ships Chrome in several well-known spots: per-machine under either
// Program Files variant, and per-user under %LOCALAPPDATA% (the common case when
// IT never pushed Chrome). The old code hard-coded only the 64-bit Program Files
// path, so those other installs silently failed to launch. Probe the real
// locations like detectLinuxChromePath does, and keep the old path as a
// last-ditch fallback so behavior never regresses below the previous default.
const WINDOWS_CHROME_DEFAULT = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const WINDOWS_CHROME_SUBPATH = ['Google', 'Chrome', 'Application', 'chrome.exe'];

function windowsChromeCandidates() {
  const bases = [
    process.env.LOCALAPPDATA,
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ];
  const seen = new Set();
  const candidates = [];
  for (const base of bases) {
    if (!base) continue;
    // path.win32 keeps separators correct even when this resolves on a non-Windows
    // host (e.g. the unit test runner on macOS/Linux CI).
    const full = path.win32.join(base, ...WINDOWS_CHROME_SUBPATH);
    if (seen.has(full)) continue;
    seen.add(full);
    candidates.push(full);
  }
  return candidates;
}

function detectWindowsChromePath() {
  for (const candidate of windowsChromeCandidates()) {
    try {
      fs.accessSync(candidate, fs.constants.F_OK);
      console.log(`[chrome-launcher] Detected Windows browser: ${candidate}`);
      return candidate;
    } catch {}
  }
  console.warn('[chrome-launcher] No Chrome found on Windows, falling back to default Program Files path');
  return WINDOWS_CHROME_DEFAULT;
}

// netstat -ano on Windows prints "<proto> <local> <foreign> LISTENING <pid>".
// Pull the PIDs whose LISTEN socket is bound to our debugging port. Kept pure so
// the parsing — the only fragile part of the Windows reap path — is unit-testable
// without a live OS.
function parseWindowsNetstatPids(output, port) {
  const pids = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.match(/:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
    if (match && Number(match[1]) === Number(port)) {
      pids.add(match[2]);
    }
  }
  return [...pids];
}

function needsVirtualDisplay() {
  if (os.platform() !== 'linux') return false;
  if (process.env.DISPLAY) return false;
  return true;
}

function isXvfbInstalled() {
  try {
    execFileSync('which', ['Xvfb'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Module-level claim set: when several launchers race to allocate a display in
// the same Node process (e.g. parallel restart() during health-check), the
// /tmp/.X11-unix socket isn't visible until Xvfb has actually bound, so two
// callers can both pick :99 and the second Xvfb spawn fails. Claim the number
// in-memory the moment we decide to use it.
const _claimedDisplays = new Set();

// 编号池上限分析：display N 只映射到 /tmp/.X11-unix/X<N> 这个 socket 文件名 + 文件
// 系统无限制；Xvfb 自身是 `int` 类型；项目所有 Xvfb spawn 都带 -nolisten tcp，
// 不占 TCP 6000+N 端口，所以 ephemeral port range 不构成约束。SSH X11 转发用
// X11DisplayOffset=10 起的一段，避开 :0-:10 即可。这里把默认池放宽到 :99-:9999
// （9901 个），实际同时活跃 Xvfb 数仍由 ulimit/RAM 限制，编号池只是地址空间。
// 想进一步收窄/放宽，用 XVFB_DISPLAY_START / XVFB_DISPLAY_END 环境变量覆盖。
const DEFAULT_DISPLAY_START = 99;
const DEFAULT_DISPLAY_END = 9999;
const ABSOLUTE_MIN_DISPLAY = 1;     // :0 留给真实 X server
const ABSOLUTE_MAX_DISPLAY = 65535; // 远超任何实际部署需求

function parseDisplayEnv(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (n < ABSOLUTE_MIN_DISPLAY || n > ABSOLUTE_MAX_DISPLAY) return fallback;
  return n;
}

function getDefaultDisplayRange() {
  let start = parseDisplayEnv(process.env.XVFB_DISPLAY_START, DEFAULT_DISPLAY_START);
  let end = parseDisplayEnv(process.env.XVFB_DISPLAY_END, DEFAULT_DISPLAY_END);
  if (start > end) {
    // env 配错（start > end）就忽略两端，回退默认，避免空池静默扼杀 Chrome
    start = DEFAULT_DISPLAY_START;
    end = DEFAULT_DISPLAY_END;
  }
  return { start, end };
}

function findFreeDisplay(start, end) {
  const range = (start == null && end == null) ? getDefaultDisplayRange() : { start, end };
  const lo = range.start ?? DEFAULT_DISPLAY_START;
  const hi = range.end ?? DEFAULT_DISPLAY_END;
  // 旧实现用 execFileSync('test','-e',...) 探每个 X 槽 → 每次 spawn 子进程 5-10ms。
  // 池扩到 9901 后，最坏情况扫满要 50-100s。改 fs.existsSync 每次 ~10μs，整体 ~100ms。
  for (let n = lo; n <= hi; n++) {
    if (_claimedDisplays.has(n)) continue;
    if (!fs.existsSync(`/tmp/.X11-unix/X${n}`)) {
      return n;
    }
  }
  return null;
}

class ChromeLauncher {
  constructor({
    cdpEndpoint,
    chromePath,
    userDataDir,
    downloadDir,
    proxyPacUrl,
    proxyServer,
    proxyBypassList,
    remoteDebuggingAddress,
    fetchImpl,
    cdpWebSocketImpl
  } = {}) {
    this.cdpEndpoint = cdpEndpoint || 'http://127.0.0.1:9222';
    this._fetch = fetchImpl || cdpFetch;
    // 注入点:让 focus emulation 的 CDP 往返在单测里可 mock(覆盖 error/超时路径)。
    this._cdpWebSocket = cdpWebSocketImpl || cdpWebSocket;
    this.chromePath = chromePath
      || DEFAULT_CHROME_PATHS[os.platform()]
      || (os.platform() === 'linux'
        ? detectLinuxChromePath()
        : os.platform() === 'win32'
          ? detectWindowsChromePath()
          : 'google-chrome');
    this.userDataDir = userDataDir || path.join(os.homedir(), '.chrome-boss-profile');
    this.downloadDir = downloadDir || path.join(os.homedir(), '.chrome-boss-downloads');
    this.proxyPacUrl = proxyPacUrl || null;
    this.proxyServer = proxyServer || null;
    this.proxyBypassList = proxyBypassList || null;
    this.remoteDebuggingAddress = remoteDebuggingAddress || process.env.CHROME_REMOTE_DEBUGGING_ADDRESS || '';
    this._process = null;
    this._xvfbProcess = null;
    // 该 launcher 私有的 X display（":99" 等）。仅在没有外部 DISPLAY 且
    // 走 Xvfb 路径时设置；不写回 process.env，避免被同进程内的其它
    // launcher 继承导致多个 Chrome 共享同一个虚拟桌面、bringToFront 互相抢焦。
    this._display = null;
    this._displayNum = null;
    // 已经注册过 Page.addScriptToEvaluateOnNewDocument 的 target id 集合。
    // CDP 不去重，重复注册会让脚本在每次 navigation 上跑 N 遍。
    this._stealthRegisteredTargets = new Set();
    // 运行期新-target 自动补注:轮询 /json 发现 _stealthRegisteredTargets 未覆盖的
    // 新 target(新 tab/popup/frame/worker),补 addScriptToEvaluateOnNewDocument +
    // Runtime.evaluate。复用同一个去重集合,天然兼容启动期已注册的 id。
    this._stealthWatchTimer = null;
    this._lastStealthScript = null;

    const parsed = new URL(this.cdpEndpoint);
    this.host = parsed.hostname;
    this.port = Number(parsed.port) || 9222;
  }

  async isRunning() {
    try {
      const response = await this._fetch(`${this.cdpEndpoint}/json/version`, {
        signal: AbortSignal.timeout(3000)
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async _attachToRunning() {
    console.log(`[chrome-launcher] Chrome already running at ${this.cdpEndpoint}`);
    await this._injectStealthScripts();
    await this._applyFocusEmulation();
    await this._ensureBossPage();
    return { started: false, alreadyRunning: true };
  }

  async connectExisting() {
    const running = await this.isRunning();
    if (!running) {
      throw new Error(`Chrome is not running at ${this.cdpEndpoint}`);
    }
    return this._attachToRunning();
  }

  async ensureRunning() {
    const running = await this.isRunning();
    if (running) {
      return this._attachToRunning();
    }

    console.log(`[chrome-launcher] Chrome not detected at ${this.cdpEndpoint}, starting...`);
    this._ensureDisplay();
    return this._launch();
  }

  async restart() {
    console.log(`[chrome-launcher] Restarting Chrome at ${this.cdpEndpoint}...`);
    await this._killViaCdp();
    // Hard assertion: if Chrome is still answering on the port, _launch
    // below will short-circuit into "already running" via _waitForReady
    // and we'll silently keep the stale proxy args. Better to fail loudly.
    if (await this.isRunning()) {
      throw new Error(`restart: Chrome on port ${this.port} did not shut down`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    this._ensureDisplay();
    return this._launch();
  }

  // Tries multiple strategies in order until the DevTools port stops responding.
  // Historical bug: /json/close is not a Chrome API, only closed individual
  // tabs, and _process was always null on a fresh launcher instance — so
  // restart() silently kept reusing the same Chrome with stale args.
  async _killViaCdp() {
    // Chrome 被杀前停掉轮询器,避免对死端口持续 fetch 报错并泄漏 interval 句柄。
    // restart 会再次 _launch -> _injectStealthScripts -> _startStealthTargetWatcher 重新拉起。
    this._stopStealthTargetWatcher();
    // Strategy 1: Browser.close via DevTools WebSocket (graceful)
    try {
      const resp = await this._fetch(`${this.cdpEndpoint}/json/version`, {
        signal: AbortSignal.timeout(2000)
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        const wsUrl = data.webSocketDebuggerUrl;
        if (wsUrl) {
          await this._sendBrowserClose(alignCdpWebSocketUrl(wsUrl, this.cdpEndpoint)).catch(() => {});
        }
      }
    } catch {}

    // Strategy 2: kill the child process we spawned (if any)
    if (this._process) {
      const pid = this._process.pid;
      try { this._process.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }, 2000).unref?.();
      this._process = null;
    }

    // Wait a bit to see if Chrome exits gracefully
    if (await this._waitForPortDown(3000)) return;

    // Strategy 3: force kill by port (handles case where Chrome was started
    // by a previous process so we have no PID handle)
    await this._forceKillByPort();

    // Final wait — if Chrome is still up after all this, throw so the caller
    // doesn't think restart succeeded when it actually didn't.
    if (!(await this._waitForPortDown(8000))) {
      throw new Error(`Failed to kill Chrome on port ${this.port}`);
    }
  }

  async _sendBrowserClose(wsUrl) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      let ws;
      try { ws = cdpWebSocket(wsUrl); } catch { return finish(); }
      const t = setTimeout(finish, 3000);
      ws.on('open', () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        } catch {}
      });
      ws.on('close', () => { clearTimeout(t); finish(); });
      ws.on('error', () => { clearTimeout(t); finish(); });
    });
  }

  async _waitForPortDown(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.isRunning())) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return !(await this.isRunning());
  }

  async _forceKillByPort() {
    const { execFileSync } = require('node:child_process');
    const platform = os.platform();
    try {
      if (platform === 'linux') {
        // fuser -k sends SIGKILL to processes holding the TCP port
        try { execFileSync('fuser', ['-k', '-n', 'tcp', String(this.port)], { stdio: 'ignore', timeout: 3000 }); } catch {}
        // Belt-and-suspenders: match by command line
        try { execFileSync('pkill', ['-9', '-f', `remote-debugging-port=${this.port}\\b`], { stdio: 'ignore', timeout: 3000 }); } catch {}
      } else if (platform === 'darwin') {
        // lsof -> pid list -> kill -9
        let pids = '';
        try {
          pids = execFileSync('lsof', ['-t', `-iTCP:${this.port}`, '-sTCP:LISTEN'], {
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 3000
          }).toString().trim();
        } catch {}
        for (const pid of pids.split(/\s+/).filter(Boolean)) {
          try { process.kill(Number(pid), 'SIGKILL'); } catch {}
        }
        try { execFileSync('pkill', ['-9', '-f', `remote-debugging-port=${this.port}`], { stdio: 'ignore', timeout: 3000 }); } catch {}
      } else if (platform === 'win32') {
        // No fuser/pkill on Windows: netstat -ano lists the PID holding each
        // socket, then taskkill /T /F reaps that PID and its renderer/child tree.
        let out = '';
        try {
          out = execFileSync('netstat', ['-ano', '-p', 'tcp'], {
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 3000
          }).toString();
        } catch {}
        for (const pid of parseWindowsNetstatPids(out, this.port)) {
          try { execFileSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore', timeout: 3000 }); } catch {}
        }
      }
    } catch {}
  }

  _ensureDisplay() {
    if (os.platform() !== 'linux') return;

    // 如果当前 launcher 已经拥有一份活着的 Xvfb，重用即可（restart() 时走这里）。
    if (this._display && this._xvfbProcess) {
      return;
    }

    // 宿主已经有真实 X server（开发机 / 桌面 Linux）：直接继承，不起 Xvfb。
    // 注意：这里不写 this._display，让 _launch() 走 process.env.DISPLAY 兜底。
    if (process.env.DISPLAY) {
      console.log(`[chrome-launcher] Inheriting external DISPLAY=${process.env.DISPLAY} for port ${this.port}`);
      return;
    }

    if (!isXvfbInstalled()) {
      console.warn('[chrome-launcher] No DISPLAY and Xvfb not installed — Chrome may fail to start');
      console.warn('[chrome-launcher] Install with: sudo apt install -y xvfb');
      return;
    }

    // 每个实例分配独立 display：跨 Chrome 进程不再共享同一个 X server，
    // Page.bringToFront 不会再跨实例抢焦，HR-A 的 insertText 不会因为
    // HR-B 把窗口顶到上层而丢焦。
    const range = getDefaultDisplayRange();
    const displayNum = findFreeDisplay(range.start, range.end);
    if (displayNum == null) {
      console.warn(`[chrome-launcher] No free Xvfb display in :${range.start}-:${range.end}; Chrome will share host DISPLAY`);
      return;
    }
    _claimedDisplays.add(displayNum);
    const display = `:${displayNum}`;
    console.log(`[chrome-launcher] Starting private Xvfb on ${display} for port ${this.port}`);

    this._xvfbProcess = spawn('Xvfb', [
      display,
      '-screen', '0', '1920x1080x24',
      '-ac',
      '-nolisten', 'tcp'
    ], {
      stdio: 'ignore',
      detached: true
    });

    this._xvfbProcess.unref();

    const releaseClaim = () => {
      if (this._displayNum != null) {
        _claimedDisplays.delete(this._displayNum);
        this._displayNum = null;
      }
      this._display = null;
      this._xvfbProcess = null;
    };

    this._xvfbProcess.on('error', (err) => {
      console.error(`[chrome-launcher] Xvfb on ${display} error: ${err.message}`);
      releaseClaim();
    });

    this._xvfbProcess.on('exit', (code) => {
      console.log(`[chrome-launcher] Xvfb on ${display} exited with code ${code}`);
      releaseClaim();
    });

    this._display = display;
    this._displayNum = displayNum;
    console.log(`[chrome-launcher] Xvfb on ${display} started (pid ${this._xvfbProcess.pid})`);
  }

  _buildLaunchArgs() {
    const platform = os.platform();
    const args = [
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-allow-origins=*',
      // 注意：刻意不加 --disable-blink-features=AutomationControlled。
      // Chrome 在最新版本里会把它当 "unsupported flag"，启动后弹一条黄色提
      // 示条（"您使用的是不受支持的命令行标记"），HR 能直接看到，且提示条
      // 本身可能成为风控信号。AutomationControlled 这个 blink 特性的主要
      // 副作用 (navigator.webdriver=true) 已经在 _injectStealthScripts
      // 里通过 Page.addScriptToEvaluateOnNewDocument 显式 patch 掉，
      // 这里不再重复加 flag。
      // 让 Accept-Language 与 navigator.languages 一致；不一致是常见指纹漏点。
      // accept-lang 必须是干净的 language tag 列表（无 q-weight）：Chrome 会自己
      // 衰减出 'zh-CN,zh;q=0.9,en;q=0.8'。如果传入已带 q-weight 的串，Chrome 会
      // 在已有权重上再叠一层，发出 'zh-CN,zh;q=0.9,zh;q=0.9;q=0.8,...' 这种
      // 非法语法，反而成强指纹信号。
      '--lang=zh-CN',
      '--accept-lang=zh-CN,en'
    ];

    if (platform === 'linux') {
      args.push(
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // 禁用崩溃上报：容器/服务器环境连不通 clients2.google.com 时，
        // crashpad 会无限重试烧 CPU；桌面真实浏览器默认不再携带这些自动化味
        // 较重的参数，让 Windows/macOS 更接近真人打开的 Chrome。
        '--disable-breakpad',
        '--disable-crash-reporter',
        '--no-crash-upload',
        // 禁用对外的遥测/更新检查，减少服务器后台网络阻塞；桌面端保留 Chrome
        // 默认行为，避免首登时出现不必要的指纹差异。
        '--disable-component-update',
        '--disable-domain-reliability',
        '--metrics-recording-only'
      );
    }

    if (this.remoteDebuggingAddress) {
      args.push(`--remote-debugging-address=${this.remoteDebuggingAddress}`);
    }

    if (this.proxyPacUrl) {
      args.push(`--proxy-pac-url=${this.proxyPacUrl}`);
    } else if (this.proxyServer) {
      args.push(`--proxy-server=${this.proxyServer}`);
      if (this.proxyBypassList) {
        args.push(`--proxy-bypass-list=${this.proxyBypassList}`);
      }
    }

    // WebRTC IP 泄露防护：RTCPeerConnection 经 STUN 能拿到本机真实公网/局域 IP，
    // 风控可把它和 HTTP 出口 IP 比对——一旦不一致即坐实代理/异常网络。走代理时
    // 禁止非代理 UDP（STUN 只能走代理通道，拿不到真实 IP）；裸出口时只暴露默认
    // 公网接口（不枚举所有本地候选，藏掉内网网段拓扑）。这是隐私浏览器的常见
    // 形态，不引入新指纹，优于在 JS 层伪造 RTCPeerConnection（伪造更易露馅）。
    if (this.proxyServer || this.proxyPacUrl) {
      args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    } else {
      args.push('--force-webrtc-ip-handling-policy=default_public_interface_only');
    }

    if (platform === 'linux') {
      // 注意：刻意不再加 --disable-gpu。它会让 WebGL 落到 SwiftShader，
      // 真实用户机几乎都是硬件渲染（ANGLE/Intel/NVIDIA），SwiftShader 是
      // 风控指纹的高优先级红旗。容器里需要软件渲染时由 ANGLE 自动 fallback。
      // --no-sandbox 仍保留：以 root 运行 Chrome 必需；非 root 部署设
      // CHROME_LINUX_USE_SANDBOX=1 即可启用沙盒（不再加 --no-sandbox）。
      if (process.env.CHROME_LINUX_USE_SANDBOX !== '1') {
        args.push('--no-sandbox', '--disable-setuid-sandbox');
      }
      args.push(
        '--disable-dev-shm-usage',
        '--start-maximized',
        '--window-size=1920,1080'
      );
    }

    // 启动空白页：先让 stealth 通过 Page.addScriptToEvaluateOnNewDocument
    // 注册到位，再 _ensureBossPage 跳转到 zhipin.com，那次 navigation 才是
    // BOSS 风控脚本第一次执行的时机。
    args.push('about:blank');
    return args;
  }

  // 子进程环境：优先用 launcher 私有的 DISPLAY（Xvfb 路径分配的那份）。
  // 不影响 process.env，因此其它 launcher 的 _ensureDisplay 仍能正确判定
  // 要不要再起一份新的 Xvfb。
  _buildChildEnv() {
    const childEnv = { ...process.env };
    if (this._display) {
      childEnv.DISPLAY = this._display;
    }
    return childEnv;
  }

  async _launch() {
    const args = this._buildLaunchArgs();
    const childEnv = this._buildChildEnv();

    try {
      this._process = spawn(this.chromePath, args, {
        stdio: 'ignore',
        detached: true,
        env: childEnv
      });

      this._process.unref();

      this._process.on('error', (err) => {
        console.error(`[chrome-launcher] Chrome process error: ${err.message}`);
        this._process = null;
      });

      this._process.on('exit', (code) => {
        console.log(`[chrome-launcher] Chrome process exited with code ${code}`);
        this._process = null;
      });

      await this._waitForReady();
      console.log(`[chrome-launcher] Chrome started successfully on port ${this.port}`);
      await this._injectStealthScripts();
      await this._applyFocusEmulation();
      await this._ensureBossPage();
      return { started: true, alreadyRunning: false, pid: this._process?.pid };
    } catch (err) {
      console.error(`[chrome-launcher] Failed to start Chrome: ${err.message}`);
      if (this._process) {
        this._process.kill();
        this._process = null;
      }
      throw err;
    }
  }

  async _injectStealthScripts() {
    try {
      const response = await this._fetch(`${this.cdpEndpoint}/json`);
      if (!response.ok) return;
      const targets = await response.json();
      const pages = (Array.isArray(targets) ? targets : []).filter((t) => t.type === 'page');
      // Stealth patches.
      // 设计原则：只改最少的属性，且每一项都用真实 Chrome 仍合法的形态。
      // 故意不动 navigator.plugins（任何"伪造的 PluginArray"都比真实空列表更
      // 可疑），不动 window.chrome.runtime（设 undefined 是 puppeteer-extra
      // 早期招牌的自爆点）。
      const stealthScript = `
        (() => {
          'use strict';
          // 当前全局:window(主线程/iframe)或 self(各类 worker)。worker 里没有
          // window/document/Notification/navigator.permissions/MouseEvent,全部做存在性
          // 判断,任何一处缺失都不得抛错——抛错会让整段补丁中断、留下半 patch 态。
          const G = (typeof globalThis !== 'undefined') ? globalThis : self;
          const nav = (typeof navigator !== 'undefined') ? navigator : (G && G.navigator);
          if (!nav) return;

          // ---- toString 伪装基础设施(同时充当幂等守卫)----
          // 用一个 Symbol 标记探测 Function.prototype.toString 是否已被我们换成 Proxy。
          // 已装:复用同一份 overrides(把本轮新 getter/函数继续登记进去),实现幂等
          // 重入而不重复嵌套 Proxy;未装:新建。Symbol 是不可枚举、外部拿不到引用的
          // 探针,不像具名全局属性那样成为新的指纹检测点。
          const MARK = Symbol.for('__bz_native_ts__');
          let overrides;
          let proxiedToString = Function.prototype.toString;
          if (proxiedToString[MARK]) {
            overrides = proxiedToString[MARK];
          } else {
            const nativeToString = Function.prototype.toString;
            overrides = new WeakMap();
            proxiedToString = new Proxy(nativeToString, {
              apply(target, thisArg, args) {
                if (overrides.has(thisArg)) return overrides.get(thisArg);
                return Reflect.apply(target, thisArg, args);
              },
              get(target, prop, recv) {
                if (prop === MARK) return overrides;
                return Reflect.get(target, prop, recv);
              }
            });
            overrides.set(proxiedToString, 'function toString() { [native code] }');
            Function.prototype.toString = proxiedToString;
          }
          const maskNative = (fn, src) => { try { overrides.set(fn, src); } catch (_) {} return fn; };

          // ---- navigator.webdriver = false,贴近原生形态 ----
          // 原生 Chrome:getter 在 Navigator.prototype(window)/WorkerNavigator.prototype
          // (worker)上,返回 false,且是访问器属性。打在 prototype 上而非实例:
          //   * getOwnPropertyNames(navigator) 不含 'webdriver'(实例 own 属性会露馅);
          //   * 'webdriver' in Navigator.prototype === true 与原生一致;
          //   * getOwnPropertyDescriptor(Navigator.prototype,'webdriver') 命中,符合预期。
          // 实例 own 属性形态(旧实现)反而是已知检测点。
          // 幂等:由上面的 toString-Proxy Symbol 标记统一守卫——已装则复用同一 overrides,
          // 不会重复嵌套 Proxy;webdriver 自身再用"原生已返回 false 则不打补丁"二次去重。
          try {
            const NavProto = (typeof Navigator !== 'undefined') ? Navigator.prototype
              : (typeof WorkerNavigator !== 'undefined') ? WorkerNavigator.prototype
              : Object.getPrototypeOf(nav);
            const desc = Object.getOwnPropertyDescriptor(NavProto, 'webdriver');
            // 仅当原生返回非 false(真机几乎都是 false;CDP/AutomationControlled 下可能
            // 是 true 或 own-undefined)时才打补丁,避免无谓 redefine。
            if (!desc || typeof desc.get !== 'function' || NavProto.webdriver !== false) {
              const wdGetter = maskNative(function webdriver() { return false; }, 'function get webdriver() { [native code] }');
              // 若旧实现曾在实例上写过 own 'webdriver',先抹掉,回到 prototype-only 形态。
              try { if (Object.getOwnPropertyDescriptor(nav, 'webdriver')) delete nav.webdriver; } catch (_) {}
              Object.defineProperty(NavProto, 'webdriver', { get: wdGetter, configurable: true, enumerable: true });
            }
          } catch (_) { /* non-fatal */ }

          // ---- MouseEvent screenX/screenY 自洽(仅 window 有 MouseEvent;worker 跳过)----
          // CDP Input.dispatchMouseEvent 合成的事件 screenX/screenY 恒为 0,与 clientX/Y
          // 对不上,是经典机器人破绽。真机 screen = client + 固定窗口偏移(标题栏/边框/
          // 任务栏/多屏位移)。偏移在脚本内算一次后固定,同一会话内所有事件共享同一窗口
          // 几何,不每次随机(随机的偏移本身又是新破绽)。
          try {
            if (typeof MouseEvent !== 'undefined' && typeof G !== 'undefined') {
              const proto = MouseEvent.prototype;
              const sxDesc = Object.getOwnPropertyDescriptor(proto, 'screenX');
              const syDesc = Object.getOwnPropertyDescriptor(proto, 'screenY');
              // 幂等:重入时 sxDesc.get 已是我们登记进 overrides 的 getter → 跳过,
              // 避免 watcher 每拍重跑 Runtime.evaluate 时逐层嵌套 getter(无界增长)。
              if (sxDesc && sxDesc.get && syDesc && syDesc.get && !overrides.has(sxDesc.get)) {
                const nativeSX = sxDesc.get, nativeSY = syDesc.get;
                const cxDesc = Object.getOwnPropertyDescriptor(proto, 'clientX');
                const cyDesc = Object.getOwnPropertyDescriptor(proto, 'clientY');
                const nativeCX = cxDesc && cxDesc.get, nativeCY = cyDesc && cyDesc.get;
                // 固定窗口偏移:用真实屏幕几何派生一次。screenX/Y 表示窗口内容区相对
                // 整个虚拟屏幕左上角的位移;window.screenX/Y(内容区左上)+ 视口滚动外的
                // chrome 高度近似即可。缺省回退到一组合理常量(非 0)。
                const offX = (typeof G.screenX === 'number' ? G.screenX : 0)
                  + ((typeof G.outerWidth === 'number' && typeof G.innerWidth === 'number')
                      ? Math.max(0, (G.outerWidth - G.innerWidth)) >> 1 : 0);
                const offY = (typeof G.screenY === 'number' ? G.screenY : 0)
                  + ((typeof G.outerHeight === 'number' && typeof G.innerHeight === 'number')
                      ? Math.max(0, (G.outerHeight - G.innerHeight)) : 74);
                // 仅修正"本进程经 CDP 注入的合成事件"的坐标缺失,绝不碰页面自有事件:
                //   * isTrusted!==true → 页面用 new MouseEvent({screenX:0}) 自造的事件,透传;
                //   * screenX 或 screenY 任一非 0 → 已带屏幕坐标(含真机贴边的合法单轴 0),透传;
                //   * clientX/Y 全 0 → 无落点可派生,透传。
                // 仅当"isTrusted 真事件 + screen 双轴=0 + client 非 0"同时成立才补偿——这正是
                // CDP dispatchMouseEvent 的合成特征;真机双轴恰好同时为 0 只发生在点击主屏
                // (0,0) 像素,极罕见,且补偿值仍自洽,可接受。
                const needsFix = (ev) => {
                  if (ev.isTrusted !== true) return false;
                  if (nativeSX.call(ev) || nativeSY.call(ev)) return false;
                  const cx = nativeCX ? nativeCX.call(ev) : 0;
                  const cy = nativeCY ? nativeCY.call(ev) : 0;
                  return Boolean(cx || cy);
                };
                const sxGetter = maskNative(function screenX() {
                  if (!needsFix(this)) return nativeSX.call(this);
                  return (nativeCX ? nativeCX.call(this) : 0) + offX;
                }, 'function get screenX() { [native code] }');
                const syGetter = maskNative(function screenY() {
                  if (!needsFix(this)) return nativeSY.call(this);
                  return (nativeCY ? nativeCY.call(this) : 0) + offY;
                }, 'function get screenY() { [native code] }');
                Object.defineProperty(proto, 'screenX', { get: sxGetter, configurable: true, enumerable: true });
                Object.defineProperty(proto, 'screenY', { get: syGetter, configurable: true, enumerable: true });
              }
            }
          } catch (_) { /* non-fatal */ }

          // languages / language 刻意【不】再 defineProperty 覆盖。
          // 原因:(1) 硬写 ['zh-CN','zh','en'] 与 Chrome 从 --accept-lang=zh-CN,en
          //     原生派生的 navigator.languages(['zh-CN','en'])及对应 Accept-Language
          //     HTTP 头成员不一致,本身就是跨层指纹漏点。
          // (2) defineProperty 的箭头 getter 没注册进上面 Function.prototype.toString
          //     的 overrides WeakMap,getOwnPropertyDescriptor(navigator,'languages')
          //     .get.toString() 会直接吐出 "() => [...]" 注入源码——比不改更糟。
          // 改为完全依赖 --lang=zh-CN + --accept-lang=zh-CN,en 让 Chrome 原生派生,
          // navigator.language / languages / Accept-Language 三层天然自洽且 getter 是 native。

          // ---- permissions.query 修正(仅 window;worker 无 navigator.permissions)----
          // Notification.permission='default' 时原生 query() 返回 'prompt',
          // headless/异常环境会返回 'denied',是经典指纹检测项。
          try {
            // 幂等:patchedQuery 经 maskNative 登记进 overrides;重入时若当前 query 已在
            // overrides 中即说明上一轮已 patch,直接跳过——否则 watcher 每拍 bind 再包一层,
            // query 包裹链会无界增长(内存/调用栈),且嵌套 bind 链理论上可被深度探测。
            if (nav.permissions && typeof nav.permissions.query === 'function'
                && typeof Notification !== 'undefined'
                && !overrides.has(nav.permissions.query)) {
              const originalQuery = nav.permissions.query.bind(nav.permissions);
              const patchedQuery = maskNative(function query(parameters) {
                return parameters && parameters.name === 'notifications'
                  ? Promise.resolve({ state: Notification.permission })
                  : originalQuery(parameters);
              }, 'function query() { [native code] }');
              nav.permissions.query = patchedQuery;
            }
          } catch (_) { /* non-fatal */ }
        })();
      `;

      this._lastStealthScript = stealthScript;
      for (const page of pages) {
        await this._injectStealthIntoTarget(page, stealthScript);
      }
      this._startStealthTargetWatcher();
      console.log('[chrome-launcher] Stealth scripts injected');
    } catch (err) {
      console.warn(`[chrome-launcher] Stealth injection failed: ${err.message}`);
    }
  }

  async _injectStealthIntoTarget(page, stealthScript) {
    const wsUrl = page.webSocketDebuggerUrl;
    if (!wsUrl) return;
    // addScriptToEvaluateOnNewDocument 是 per-target 且 CDP 不去重；同一 target
    // 反复调用会让脚本在每次 navigation 上跑 N 遍。Runtime.evaluate 在当前
    // realm 里跑一遍，靠脚本头部的幂等守卫保证重复调用不叠加。
    const alreadyRegistered = this._stealthRegisteredTargets.has(page.id);
    let ws;
    try {
      ws = cdpWebSocket(alignCdpWebSocketUrl(wsUrl, this.cdpEndpoint));
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('ws_error')), { once: true });
        setTimeout(() => reject(new Error('ws_timeout')), 3000);
      });

      if (!alreadyRegistered) {
        let addScriptOk = false;
        ws.send(JSON.stringify({
          id: 1,
          method: 'Page.addScriptToEvaluateOnNewDocument',
          params: { source: stealthScript }
        }));
        await new Promise((resolve) => {
          ws.addEventListener('message', (event) => {
            let msg; try { msg = JSON.parse(event.data); } catch { return; }
            if (msg.id === 1) { addScriptOk = !msg.error; resolve(); }
          });
          setTimeout(resolve, 2000);
        });
        // 仅 Page 域接受了 addScript(page/iframe)才记进去重集合;worker 等无 Page 域的
        // target 会返回 error,不记入——这样轮询器下一拍仍会重跑 Runtime.evaluate,
        // 让 self/WorkerNavigator 分支在 worker realm 持续生效。
        if (addScriptOk) this._stealthRegisteredTargets.add(page.id);
      }

      ws.send(JSON.stringify({
        id: 2,
        method: 'Runtime.evaluate',
        params: {
          expression: stealthScript,
          awaitPromise: true
        }
      }));
      await new Promise((resolve) => {
        ws.addEventListener('message', (event) => {
          let msg; try { msg = JSON.parse(event.data); } catch { return; }
          if (msg.id === 2) resolve();
        });
        setTimeout(resolve, 2000);
      });

      ws.close();
    } catch (err) {
      if (ws) try { ws.close(); } catch (_) {}
    }
  }

  // ---- 运行期新-target 自动补注 ----
  // 现状只在启动/_ensureBossPage 注入一次,覆盖不到运行期新开的 tab/popup/frame/worker。
  // 选型:轮询 /json 比 CDP Target.setAutoAttach + setDiscoverTargets 改动量小得多——
  // 后者要常驻一条 browser-level WebSocket、处理 attachedToTarget/detached 事件流、用
  // flatten sessionId 路由,且 worker 的 Page 域不可用(要走 Runtime+addBinding),与现有
  // 每-target 短连模型不兼容,改动面大。轮询复用现成的 _injectStealthIntoTarget 与
  // _stealthRegisteredTargets 去重集合,新 target 在下一个 navigation 前被补上脚本,
  // 对 BOSS 风控首次执行时机足够。注:dedicated worker 不在 /json 列表里,需 setAutoAttach
  // 才能拿到——这一维度由主线程脚本里对 WorkerNavigator.prototype 的 prototype 级补丁
  // 随 worker 启动执行兜底(脚本已自适应 self/WorkerNavigator 分支),已是已知边界。
  _stealthWatchIntervalMs() {
    const v = Number(process.env.BOSS_STEALTH_WATCH_INTERVAL_MS);
    return Number.isFinite(v) && v > 0 ? v : 4000;
  }

  _startStealthTargetWatcher() {
    if (process.env.BOSS_STEALTH_TARGET_WATCH === '0') return;
    if (this._stealthWatchTimer) return; // 已在跑,幂等
    const tick = async () => {
      try {
        if (!this._lastStealthScript) return;
        const response = await this._fetch(`${this.cdpEndpoint}/json`);
        if (!response.ok) return;
        const targets = await response.json();
        const list = Array.isArray(targets) ? targets : [];
        for (const t of list) {
          if (!this._isStealthInjectableTarget(t)) continue;
          if (this._stealthRegisteredTargets.has(t.id)) continue; // 复用既有去重集合
          await this._injectStealthIntoTarget(t, this._lastStealthScript);
        }
      } catch (_) { /* 静默:轮询失败不致命,下一拍重试 */ }
    };
    const timer = setInterval(() => { tick(); }, this._stealthWatchIntervalMs());
    timer.unref?.();
    this._stealthWatchTimer = timer;
  }

  _stopStealthTargetWatcher() {
    if (this._stealthWatchTimer) {
      clearInterval(this._stealthWatchTimer);
      this._stealthWatchTimer = null;
    }
  }

  // 可注入 = /json 列出且带 webSocketDebuggerUrl 的非 browser target。
  // page/iframe/webview 走 Page.addScriptToEvaluateOnNewDocument;
  // service_worker/shared_worker 没有 Page 域,_injectStealthIntoTarget 的
  // addScript 调用会被 CDP 拒绝(返回 error),但其后的 Runtime.evaluate 仍会在
  // worker realm 跑一遍我们的脚本(脚本已自适应 self/WorkerNavigator),且失败也只是
  // 记不进去重集合、下一拍重试——不抛错。
  _isStealthInjectableTarget(t) {
    if (!t || !t.webSocketDebuggerUrl) return false;
    return t.type === 'page' || t.type === 'iframe' || t.type === 'webview'
      || t.type === 'service_worker' || t.type === 'shared_worker' || t.type === 'worker';
  }

  // 让自动化标签即使不在 OS 前台 / 被其它窗口遮挡 / 最小化,也始终"自认为聚焦+激活":
  //   - Emulation.setFocusEmulationEnabled 让 document.hasFocus()、:focus-within 为真,
  //     并把 document.visibilityState 钉在 'visible'。否则窗口进后台会变 hidden,触发
  //     requestAnimationFrame 暂停和页面自身的 visibilitychange 分支,自动化节奏会乱。
  //   - Page.setWebLifecycleState('active') 锁住页面生命周期,防止被 freeze/降级。
  // 这两条共同接管原先靠 Page.bringToFront 防后台节流的职责,但不会把窗口顶到前台抢走
  // 用户正在使用的其它应用焦点——这正是 toC 个人电脑场景需要的"后台静默"。
  // 设 BOSS_BROWSER_FOCUS_EMULATION=0 整体关闭,回退到 bringToFront 老行为
  // (配套 boss-cli-runner.bringToFront 也会随之改回 Page.bringToFront)。
  _focusEmulationEnabled() {
    return process.env.BOSS_BROWSER_FOCUS_EMULATION !== '0';
  }

  async _applyFocusEmulation() {
    if (!this._focusEmulationEnabled()) return;
    try {
      const response = await this._fetch(`${this.cdpEndpoint}/json`);
      if (!response.ok) return;
      const targets = await response.json();
      const pages = (Array.isArray(targets) ? targets : []).filter((t) => t.type === 'page');
      let applied = 0;
      let failed = 0;
      for (const page of pages) {
        if (await this._applyFocusEmulationToTarget(page)) applied += 1;
        else failed += 1;
      }
      if (failed === 0) {
        console.log(`[chrome-launcher] Focus emulation applied on ${applied} target(s) (background tab kept active without stealing foreground)`);
      } else {
        // 有 target 没真正 emulated(CDP 返回 error / 超时 / 无 ws):防后台节流可能降级,
        // 尤其 hidden 态的 requestAnimationFrame。bringToFront 已默认 no-op,所以这里必须
        // 显式 warn,而不是假报成功——否则线上节流回潮时无从排查。
        console.warn(`[chrome-launcher] Focus emulation incomplete: ${applied} ok / ${failed} failed. Background-throttling protection may be degraded; set BOSS_BROWSER_FOCUS_EMULATION=0 to restore Page.bringToFront.`);
      }
    } catch (err) {
      console.warn(`[chrome-launcher] Focus emulation failed: ${err.message}`);
    }
  }

  // 返回 true 仅当两条 CDP 命令都被目标真正接受。任何失败(连不上 / 超时 / CDP 返回
  // error)都返回 false,交给 _applyFocusEmulation 据实 warn,绝不静默当成功。
  async _applyFocusEmulationToTarget(page) {
    const wsUrl = page.webSocketDebuggerUrl;
    if (!wsUrl) return false;
    let ws;
    try {
      ws = this._cdpWebSocket(alignCdpWebSocketUrl(wsUrl, this.cdpEndpoint));
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('ws_error')), { once: true });
        setTimeout(() => reject(new Error('ws_timeout')), 3000);
      });

      // setFocusEmulationEnabled 是 emulation override,跨同一 target 的后续 navigation
      // 持续生效;setWebLifecycleState 是一次性状态切换。两者都幂等,重复调用安全。
      // 关键:必须区分"CDP 返回 error / 超时"与"真正成功"。老/受管控 Chrome 可能拒绝
      // 这两条命令,若按 id 命中就当成功,会把失败误记为已生效。
      const sendAndWait = (id, method, params) =>
        new Promise((resolve) => {
          let settled = false;
          const done = (result) => { if (!settled) { settled = true; resolve(result); } };
          ws.addEventListener('message', (event) => {
            let msg;
            try { msg = JSON.parse(event.data); } catch { return; }
            if (msg.id === id) done({ ok: !msg.error, error: msg.error || null });
          });
          ws.send(JSON.stringify({ id, method, params }));
          setTimeout(() => done({ ok: false, error: { message: 'timeout' } }), 2000);
        });

      const r1 = await sendAndWait(1, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      const r2 = await sendAndWait(2, 'Page.setWebLifecycleState', { state: 'active' });
      ws.close();
      if (!r1.ok || !r2.ok) {
        const reason = (r1.error || r2.error || {}).message || 'unknown';
        console.warn(`[chrome-launcher] Focus emulation rejected on ${page.url || page.id || 'target'}: ${reason}`);
        return false;
      }
      return true;
    } catch (err) {
      if (ws) try { ws.close(); } catch (_) {}
      return false;
    }
  }

  async _ensureBossPage() {
    const bossUrl = 'https://www.zhipin.com/';
    try {
      const response = await this._fetch(`${this.cdpEndpoint}/json`);
      if (!response.ok) return;
      const targets = await response.json();
      const pages = (Array.isArray(targets) ? targets : []).filter(
        (t) => t.type === 'page'
      );
      const hasBoss = pages.some(
        (t) => t.url && t.url.startsWith(bossUrl)
      );
      if (hasBoss) {
        console.log('[chrome-launcher] BOSS page already open');
        return;
      }

      const blank = pages.find((t) => t.url === 'about:blank' || t.url === 'chrome://newtab/');
      let target = blank || pages[0];
      if (!target) {
        // 没有任何 page target——先开 about:blank（不是 bossUrl），让 stealth
        // 在 BOSS 风控脚本第一次执行前注册到这个新 target 上，再 navigate。
        // 直接 /json/new?bossUrl 会让新 tab 在未注入 stealth 的状态下加载 BOSS。
        console.log('[chrome-launcher] No page target, creating about:blank tab');
        const newRes = await this._fetch(`${this.cdpEndpoint}/json/new?about:blank`);
        if (!newRes.ok) return;
        target = await newRes.json();
        await this._injectStealthScripts();
      }

      const wsUrl = target.webSocketDebuggerUrl;
      if (!wsUrl) return;
      const ws = cdpWebSocket(alignCdpWebSocketUrl(wsUrl, this.cdpEndpoint));
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', () => reject(new Error('ws_connect_failed')), { once: true });
        setTimeout(() => reject(new Error('ws_connect_timeout')), 5000);
      });
      ws.send(JSON.stringify({
        id: 1,
        method: 'Page.navigate',
        params: { url: bossUrl }
      }));
      await new Promise((resolve) => {
        ws.addEventListener('message', (event) => {
          const msg = JSON.parse(event.data);
          if (msg.id === 1) resolve();
        });
        setTimeout(resolve, 5000);
      });
      ws.close();
      console.log(`[chrome-launcher] Navigated to ${bossUrl}`);
      // BOSS target 此刻刚 navigate 完成(或上面新建),对它补一次 focus emulation,
      // 覆盖"新建 target"路径——_attachToRunning/_launch 早先那次只覆盖到当时的 target。
      await this._applyFocusEmulation();
    } catch (err) {
      console.warn(`[chrome-launcher] Failed to open BOSS page: ${err.message}`);
    }
  }

  async _waitForReady(maxAttempts = 15, intervalMs = 1000) {
    for (let i = 0; i < maxAttempts; i++) {
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      if (await this.isRunning()) {
        return;
      }
    }
    throw new Error(`Chrome did not become ready at ${this.cdpEndpoint} after ${maxAttempts} attempts`);
  }
}

module.exports = {
  ChromeLauncher,
  needsVirtualDisplay,
  isXvfbInstalled,
  findFreeDisplay,
  getDefaultDisplayRange,
  detectLinuxChromePath,
  detectWindowsChromePath,
  parseWindowsNetstatPids
};
