#!/usr/bin/env node

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const {
  buildTocAppPaths,
  buildBackendEnv,
  buildBackendSpawnOptions
} = require('../src/toc-app/bootstrap');

const ROOT = path.resolve(__dirname, '..');

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function readText(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function checkPackageContract() {
  const pkg = JSON.parse(readText('package.json'));
  assert(pkg.scripts['toc:electron'] === 'electron src/toc-app/electron-main.js', 'missing toc:electron script');
  assert(pkg.scripts['toc:server']?.includes('DATABASE_URL=sqlite:'), 'toc:server must start SQLite backend');
  assert(pkg.scripts['toc:package']?.includes('electron-builder.toc.yml'), 'missing toc:package builder config');
  assert(pkg.scripts['toc:package:dir']?.includes('--dir'), 'missing unpacked package script');
  assert(pkg.scripts['toc:packaged-smoke'] === 'node scripts/toc-packaged-smoke.js', 'missing packaged smoke script');
  assert(pkg.scripts['toc:package:win:dir']?.includes('--win --x64 --ia32 --dir'), 'missing Windows x64/ia32 unpacked package script');
  assert(pkg.scripts['toc:package:win']?.includes('--win --x64 --ia32'), 'missing Windows x64/ia32 installer package script');
  assert(pkg.scripts['toc:packaged-smoke:win:markers']?.includes('--markers-only'), 'missing Windows marker smoke script');
  assert(pkg.devDependencies?.electron, 'electron devDependency missing');
  assert(pkg.devDependencies?.['electron-builder'], 'electron-builder devDependency missing');
}

function checkBuilderContract() {
  const config = readText('electron-builder.toc.yml');
  assert(!config.includes('electronDist:'), 'desktop package must let electron-builder resolve platform-specific Electron');
  assert(/extraMetadata:\s*\n\s+main: src\/toc-app\/electron-main\.js/.test(config), 'packaged app main must be Electron main');
  assert(config.includes('public/toc-app/**'), 'TOC app assets must be bundled');
  assert(config.includes('scripts/boss-cli.js'), 'boss-cli.js must be bundled');
  assert(config.includes('src/**'), 'backend source must be bundled');
  assert(config.includes('hardenedRuntime: true'), 'mac hardened runtime must be enabled');
  assert(config.includes('build-resources/安装说明.txt'), 'DMG must include install instructions');
  assert(config.includes('path: /Applications'), 'DMG must include Applications shortcut');
  assert(/publish:\s*\n\s+provider: generic\s*\n\s+url: "https:\/\/aihr-storage-br\.oss-cn-beijing\.aliyuncs\.com\/search-boss-toc\/stable"/.test(config), 'desktop package must generate generic update metadata for OSS');
}

function checkAssetContract() {
  const installGuide = readText('build-resources/安装说明.txt');
  assert(installGuide.includes('寻源助手 安装说明'), 'install guide must have a clear title');
  assert(installGuide.includes('sudo xattr -rd com.apple.quarantine /Applications/寻源助手.app'), 'install guide must include quarantine removal command');
  for (const page of ['onboarding', 'home', 'jobs', 'candidates', 'candidate-detail', 'plan', 'logs', 'settings', 'account']) {
    const pagePath = path.join(ROOT, 'public', 'toc-app', 'pages', `${page}.html`);
    assert(fs.existsSync(pagePath), `missing TOC page ${page}.html`);
    assert(fs.readFileSync(pagePath, 'utf8').includes('../assets/toc-api.js'), `${page}.html must load toc-api.js`);
  }
  const api = readText('public/toc-app/assets/toc-api.js');
  for (const endpoint of [
    '/api/toc/status',
    '/api/toc/jobs/sync',
    '/api/toc/source/run-once',
    '/api/setup/boss-login/start',
    '/api/setup/activate-sourcing',
    '/api/plans/me',
    '/api/runs'
  ]) {
    assert(api.includes(endpoint), `toc-api.js missing ${endpoint}`);
  }
}


function checkPackagedSmokeContract() {
  const script = readText('scripts/toc-packaged-smoke.js');
  assert(script.includes('assertPackagedMarkers'), 'packaged smoke must verify app.asar markers');
  assert(script.includes('smokePackagedBackend'), 'packaged smoke must start the packaged backend');
  assert(script.includes('/api/toc/status'), 'packaged smoke must verify TOC status endpoint');
  assert(script.includes('candidate-detail.html'), 'packaged smoke must verify TOC static pages');
  assert(script.includes('ELECTRON_RUN_AS_NODE'), 'packaged smoke must run Electron binary as Node');
  assert(script.includes('detectPackagedLayout'), 'packaged smoke must support macOS and Windows layouts');
  assert(script.includes('--markers-only'), 'packaged smoke must support marker-only cross-platform checks');
}

function checkBootstrapContract() {
  const paths = buildTocAppPaths({ userDataPath: '/tmp/search-boss-toc-preflight', repoRoot: ROOT });
  const env = buildBackendEnv({
    baseEnv: { DATABASE_URL: 'postgres://wrong', AGENT_TOKEN: 'old', PORT: '1' },
    paths,
    port: 45999,
    agentToken: 'preflight-token',
    bossCdpEndpoint: 'http://127.0.0.1:9223'
  });
  const spawnOptions = buildBackendSpawnOptions({ paths, env });
  assert(env.DATABASE_URL.startsWith('sqlite:'), 'backend env must force SQLite');
  assert(env.BOSS_CLI_ENABLED === 'true', 'backend env must enable BOSS CLI path');
  assert(env.BOSS_CLI_SESSION_DIR === paths.bossCliSessionDir, 'backend env must keep BOSS CLI sessions in writable userData');
  assert(env.DIAGNOSTIC_ROOT === paths.diagnosticRoot, 'backend env must keep diagnostics in writable userData');
  assert(!env.BOSS_CLI_SESSION_DIR.includes('app.asar'), 'BOSS CLI session dir must not point inside app.asar');
  assert(!env.DIAGNOSTIC_ROOT.includes('app.asar'), 'diagnostic root must not point inside app.asar');
  assert(env.SOURCE_LOOP_ENABLED === 'true', 'backend env must enable source loop path');
  assert(env.CHROME_AUTO_START === 'true', 'backend env must auto-start active BOSS account browser instances');
  assert(spawnOptions.args[0].endsWith(path.join('src', 'server.js')), 'backend must run existing server entry');
  assert(spawnOptions.options.env.ELECTRON_RUN_AS_NODE === '1', 'packaged backend must run Electron as Node');
}

async function checkFirstLaunchServerContract() {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: {
        validate: () => ({ valid: false, error: 'license_file_not_found', message: '未找到授权文件' }),
        getFingerprintInfo: () => ({ fingerprintVersion: 'preflight' }),
        getLicenseProof: () => ''
      }
    }
  });
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetchText(`${base}/toc-app/pages/onboarding.html`);
    assert(page.includes('../assets/toc-api.js'), 'onboarding page must render without legacy license');
    const status = await fetchJson(`${base}/api/toc/status`);
    assert(status.mode === 'toc-sqlite', 'status endpoint must report toc-sqlite');
    assert(status.bossAccount?.id === 1, 'status endpoint must expose single BOSS account');
    assert(status.browserInstance?.id === 1, 'status endpoint must expose single browser instance');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
}

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function fetchText(url) {
  const response = await fetch(url);
  assert(response.ok, `${url} returned ${response.status}`);
  return response.text();
}

async function fetchJson(url) {
  const text = await fetchText(url);
  return JSON.parse(text);
}

async function main() {
  const checks = [
    ['package contract', () => checkPackageContract()],
    ['electron-builder contract', () => checkBuilderContract()],
    ['TOC asset contract', () => checkAssetContract()],
    ['desktop bootstrap contract', () => checkBootstrapContract()],
    ['packaged smoke contract', () => checkPackagedSmokeContract()],
    ['first-launch server contract', () => checkFirstLaunchServerContract()]
  ];

  for (const [label, fn] of checks) {
    await fn();
    console.log(`✓ ${label}`);
  }
  console.log('TOC delivery preflight passed.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`TOC delivery preflight failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  checkPackageContract,
  checkBuilderContract,
  checkAssetContract,
  checkBootstrapContract,
  checkPackagedSmokeContract,
  checkFirstLaunchServerContract
};
