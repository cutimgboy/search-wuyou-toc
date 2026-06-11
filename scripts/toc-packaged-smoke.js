#!/usr/bin/env node

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const asar = require('@electron/asar');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_APP_PATH = path.join(ROOT, 'release', 'toc', 'mac-arm64', '寻源助手.app');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const options = { appPath: process.env.TOC_PACKAGED_APP_PATH || '', markersOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--markers-only') {
      options.markersOnly = true;
      continue;
    }
    if (arg === '--app' || arg === '--app-path') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      options.appPath = value;
      i += 1;
      continue;
    }
    throw new Error(`Unexpected argument: ${arg}`);
  }
  return options;
}

function resolvePackagedAppPath(value = process.env.TOC_PACKAGED_APP_PATH) {
  return path.resolve(value || DEFAULT_APP_PATH);
}

function detectPackagedLayout(appPath) {
  const resolved = resolvePackagedAppPath(appPath);
  if (resolved.endsWith('.app')) {
    return {
      platform: 'darwin',
      appPath: resolved,
      archive: path.join(resolved, 'Contents', 'Resources', 'app.asar'),
      executable: path.join(resolved, 'Contents', 'MacOS', path.basename(resolved, '.app'))
    };
  }
  if (/\.exe$/i.test(resolved)) {
    return {
      platform: 'win32',
      appPath: resolved,
      archive: path.join(path.dirname(resolved), 'resources', 'app.asar'),
      executable: resolved
    };
  }
  return {
    platform: process.platform,
    appPath: resolved,
    archive: path.join(resolved, 'resources', 'app.asar'),
    executable: resolved
  };
}

function resolveAsarPath(appPath) {
  return detectPackagedLayout(appPath).archive;
}

function resolveExecutablePath(appPath) {
  return detectPackagedLayout(appPath).executable;
}

function assertPackagedMarkers({ appPath = resolvePackagedAppPath() } = {}) {
  const layout = detectPackagedLayout(appPath);
  const archive = layout.archive;
  assert(fs.existsSync(archive), `missing app.asar at ${archive}`);

  const tocApi = asar.extractFile(archive, 'public/toc-app/assets/toc-api.js').toString('utf8');
  for (const marker of [
    'wireSettingsBossConnection',
    'wireCandidateDetailResumeActions',
    'function collectPlanSlotPayload',
    '__tocGetJobAllocationOrder',
    'orderedActiveJobs'
  ]) {
    assert(tocApi.includes(marker), `packaged toc-api.js missing marker: ${marker}`);
  }

  const bootstrap = asar.extractFile(archive, 'src/toc-app/bootstrap.js').toString('utf8');
  assert(bootstrap.includes('BOSS_CLI_SESSION_DIR'), 'packaged bootstrap missing BOSS_CLI_SESSION_DIR');
  assert(bootstrap.includes('DIAGNOSTIC_ROOT'), 'packaged bootstrap missing DIAGNOSTIC_ROOT');

  const scheduler = asar.extractFile(archive, 'src/services/scheduler-service.js').toString('utf8');
  assert(scheduler.includes('getConfiguredWorkHours'), 'packaged scheduler-service.js missing work-hours guard');

  return layout;
}

async function smokePackagedBackend({
  appPath = resolvePackagedAppPath(),
  markersOnly = false,
  port = Number(process.env.TOC_PACKAGED_SMOKE_PORT || 0),
  timeoutMs = Number(process.env.TOC_PACKAGED_SMOKE_TIMEOUT_MS || 12_000)
} = {}) {
  const layout = assertPackagedMarkers({ appPath });
  if (markersOnly) {
    return { ok: true, markersOnly: true, appPath: layout.appPath, platform: layout.platform };
  }
  assert(layout.platform === process.platform, `cannot execute ${layout.platform} packaged app on ${process.platform}; rerun with --markers-only for cross-platform checks`);
  assert(fs.existsSync(layout.executable), `missing packaged executable at ${layout.executable}`);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toc-packaged-smoke-'));
  const chosenPort = port > 0 ? port : await getFreePort();
  const dbPath = path.join(tempDir, 'toc.sqlite');
  const logPath = path.join(tempDir, 'server.log');
  const log = fs.openSync(logPath, 'w');
  const child = spawn(layout.executable, [path.join(layout.archive, 'src', 'server.js')], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(chosenPort),
      DATABASE_URL: `sqlite:${dbPath}`,
      AGENT_TOKEN: 'packaged-smoke-agent-token',
      SEARCH_BOSS_AGENT_TOKEN: 'packaged-smoke-agent-token',
      BOSS_CLI_ENABLED: 'true',
      BOSS_CLI_SESSION_DIR: path.join(tempDir, 'boss-cli-sessions'),
      DIAGNOSTIC_ROOT: path.join(tempDir, 'diag'),
      SOURCE_LOOP_ENABLED: 'true',
      CHROME_AUTO_START: 'false',
      BOSS_CDP_ENDPOINT: process.env.BOSS_CDP_ENDPOINT || 'http://127.0.0.1:9223'
    },
    stdio: ['ignore', log, log]
  });

  try {
    await waitForStatus({ port: chosenPort, child, timeoutMs, logPath });
    const page = await fetchText(`http://127.0.0.1:${chosenPort}/toc-app/pages/candidate-detail.html`);
    assert(page.includes('toc-api.js'), 'packaged backend did not serve TOC candidate detail page');
    const status = JSON.parse(await fetchText(`http://127.0.0.1:${chosenPort}/api/toc/status`));
    assert(status.mode === 'toc-sqlite', 'packaged backend status did not report toc-sqlite');
    return { ok: true, port: chosenPort, appPath: layout.appPath, platform: layout.platform };
  } finally {
    child.kill();
    fs.closeSync(log);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForStatus({ port, child, timeoutMs, logPath }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`packaged backend exited early with code ${child.exitCode}: ${readLog(logPath)}`);
    }
    try {
      const text = await fetchText(`http://127.0.0.1:${port}/api/toc/status`, { timeoutMs: 500 });
      const status = JSON.parse(text);
      if (status.mode === 'toc-sqlite') return;
    } catch (_) {
      // keep polling until timeout
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`packaged backend did not become ready on port ${port}: ${readLog(logPath)}`);
}

function readLog(logPath) {
  try { return fs.readFileSync(logPath, 'utf8').slice(-4000); } catch { return ''; }
}

function fetchText(url, { timeoutMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${url} returned ${res.statusCode}: ${body.slice(0, 500)}`));
          return;
        }
        resolve(body);
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${url} timed out`)));
    req.on('error', reject);
  });
}

async function main() {
  const options = parseCliArgs();
  const result = await smokePackagedBackend({ appPath: options.appPath || undefined, markersOnly: options.markersOnly });
  const mode = result.markersOnly ? 'marker smoke' : 'smoke';
  console.log(`TOC packaged ${mode} passed: ${result.appPath} (${result.platform}${result.port ? ` port ${result.port}` : ''})`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`TOC packaged smoke failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  assertPackagedMarkers,
  smokePackagedBackend,
  resolvePackagedAppPath,
  resolveAsarPath,
  resolveExecutablePath,
  detectPackagedLayout,
  parseCliArgs
};
