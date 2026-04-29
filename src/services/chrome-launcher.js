const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const WebSocket = require('ws');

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
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
};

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

function findFreeDisplay(start = 99, end = 199) {
  for (let n = start; n <= end; n++) {
    try {
      execFileSync('test', ['-e', `/tmp/.X11-unix/X${n}`], { stdio: 'ignore' });
    } catch {
      return n;
    }
  }
  return start;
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
    remoteDebuggingAddress
  } = {}) {
    this.cdpEndpoint = cdpEndpoint || 'http://127.0.0.1:9222';
    this.chromePath = chromePath || DEFAULT_CHROME_PATHS[os.platform()]
      || (os.platform() === 'linux' ? detectLinuxChromePath() : 'google-chrome');
    this.userDataDir = userDataDir || path.join(os.homedir(), '.chrome-boss-profile');
    this.downloadDir = downloadDir || path.join(os.homedir(), '.chrome-boss-downloads');
    this.proxyPacUrl = proxyPacUrl || null;
    this.proxyServer = proxyServer || null;
    this.proxyBypassList = proxyBypassList || null;
    this.remoteDebuggingAddress = remoteDebuggingAddress || process.env.CHROME_REMOTE_DEBUGGING_ADDRESS || '';
    this._process = null;
    this._xvfbProcess = null;

    const parsed = new URL(this.cdpEndpoint);
    this.host = parsed.hostname;
    this.port = Number(parsed.port) || 9222;
  }

  async isRunning() {
    try {
      const response = await fetch(`${this.cdpEndpoint}/json/version`, {
        signal: AbortSignal.timeout(3000)
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async ensureRunning() {
    const running = await this.isRunning();
    if (running) {
      console.log(`[chrome-launcher] Chrome already running at ${this.cdpEndpoint}`);
      await this._injectStealthScripts();
      await this._ensureBossPage();
      return { started: false, alreadyRunning: true };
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
    // Strategy 1: Browser.close via DevTools WebSocket (graceful)
    try {
      const resp = await fetch(`${this.cdpEndpoint}/json/version`, {
        signal: AbortSignal.timeout(2000)
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        const wsUrl = data.webSocketDebuggerUrl;
        if (wsUrl) {
          await this._sendBrowserClose(wsUrl).catch(() => {});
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
      try { ws = new WebSocket(wsUrl); } catch { return finish(); }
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
      }
    } catch {}
  }

  _ensureDisplay() {
    if (!needsVirtualDisplay()) {
      if (os.platform() === 'linux' && process.env.DISPLAY) {
        console.log(`[chrome-launcher] DISPLAY=${process.env.DISPLAY}, skipping Xvfb`);
      }
      return;
    }

    if (!isXvfbInstalled()) {
      console.warn('[chrome-launcher] No DISPLAY and Xvfb not installed — Chrome may fail to start');
      console.warn('[chrome-launcher] Install with: sudo apt install -y xvfb');
      return;
    }

    const displayNum = findFreeDisplay();
    const display = `:${displayNum}`;
    console.log(`[chrome-launcher] No DISPLAY detected, starting Xvfb on ${display}`);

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

    this._xvfbProcess.on('error', (err) => {
      console.error(`[chrome-launcher] Xvfb error: ${err.message}`);
      this._xvfbProcess = null;
    });

    this._xvfbProcess.on('exit', (code) => {
      console.log(`[chrome-launcher] Xvfb exited with code ${code}`);
      this._xvfbProcess = null;
    });

    process.env.DISPLAY = display;
    console.log(`[chrome-launcher] Xvfb started, DISPLAY=${display} (pid ${this._xvfbProcess.pid})`);
  }

  _buildLaunchArgs() {
    const args = [
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      '--remote-allow-origins=*',
      // 禁用崩溃上报：国内连不通 clients2.google.com，crashpad 会无限重试烧 CPU
      '--disable-breakpad',
      '--disable-crash-reporter',
      '--no-crash-upload',
      // 禁用对外的遥测/更新检查，减少后台网络阻塞
      '--disable-component-update',
      '--disable-domain-reliability',
      '--metrics-recording-only'
    ];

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

    if (os.platform() === 'linux') {
      args.push(
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--start-maximized',
        '--window-size=1920,1080'
      );
    }

    args.push('https://www.zhipin.com/');
    return args;
  }

  async _launch() {
    const args = this._buildLaunchArgs();

    try {
      this._process = spawn(this.chromePath, args, {
        stdio: 'ignore',
        detached: true,
        env: { ...process.env }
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
      const response = await fetch(`${this.cdpEndpoint}/json`);
      if (!response.ok) return;
      const targets = await response.json();
      const pages = (Array.isArray(targets) ? targets : []).filter((t) => t.type === 'page');
      const stealthScript = `
        (() => {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          if (window.chrome && window.chrome.runtime) {
            window.chrome.runtime = undefined;
          }
          Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] });
          Object.defineProperty(navigator, 'plugins', {
            get: () => [1, 2, 3, 4, 5]
          });
          const originalQuery = window.navigator.permissions.query.bind(window.navigator.permissions);
          window.navigator.permissions.query = (parameters) =>
            parameters.name === 'notifications'
              ? Promise.resolve({ state: Notification.permission })
              : originalQuery(parameters);
        })();
      `;

      for (const page of pages) {
        const wsUrl = page.webSocketDebuggerUrl;
        if (!wsUrl) continue;
        let ws;
        try {
          ws = new WebSocket(wsUrl);
          await new Promise((resolve, reject) => {
            ws.addEventListener('open', resolve, { once: true });
            ws.addEventListener('error', () => reject(new Error('ws_error')), { once: true });
            setTimeout(() => reject(new Error('ws_timeout')), 3000);
          });

          ws.send(JSON.stringify({
            id: 1,
            method: 'Page.addScriptToEvaluateOnNewDocument',
            params: { source: stealthScript }
          }));

          await new Promise((resolve) => {
            ws.addEventListener('message', (event) => {
              const msg = JSON.parse(event.data);
              if (msg.id === 1) resolve();
            });
            setTimeout(resolve, 2000);
          });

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
              const msg = JSON.parse(event.data);
              if (msg.id === 2) resolve();
            });
            setTimeout(resolve, 2000);
          });

          ws.close();
        } catch (err) {
          if (ws) try { ws.close(); } catch (_) {}
        }
      }
      console.log('[chrome-launcher] Stealth scripts injected');
    } catch (err) {
      console.warn(`[chrome-launcher] Stealth injection failed: ${err.message}`);
    }
  }

  async _ensureBossPage() {
    const bossUrl = 'https://www.zhipin.com/';
    try {
      const response = await fetch(`${this.cdpEndpoint}/json`);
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
      const targetId = blank?.id || pages[0]?.id;
      if (!targetId) {
        console.log('[chrome-launcher] No page target to navigate, creating new tab');
        await fetch(`${this.cdpEndpoint}/json/new?${bossUrl}`);
        console.log(`[chrome-launcher] Opened ${bossUrl} in new tab`);
        return;
      }

      const wsUrl = (blank || pages[0]).webSocketDebuggerUrl;
      if (!wsUrl) return;
      const ws = new WebSocket(wsUrl);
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

module.exports = { ChromeLauncher, needsVirtualDisplay, isXvfbInstalled, findFreeDisplay, detectLinuxChromePath };
