const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  buildTocAppPaths,
  buildBackendEnv,
  buildBackendSpawnOptions,
  buildTocAppUrl
} = require('../src/toc-app/bootstrap');

test('TOC desktop bootstrap derives SQLite, Chrome and asset paths from userData', () => {
  const paths = buildTocAppPaths({
    userDataPath: '/Users/test/Library/Application Support/SearchBossTOC',
    repoRoot: '/repo/search-boss'
  });

  assert.equal(paths.dataDir, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'data'));
  assert.equal(paths.sqlitePath, path.join(paths.dataDir, 'search-boss-toc.sqlite'));
  assert.equal(paths.bossCliSessionDir, path.join(paths.dataDir, 'boss-cli-sessions'));
  assert.equal(paths.diagnosticRoot, path.join(paths.dataDir, 'diag'));
  assert.equal(paths.chromeUserDataDir, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'chrome-profile'));
  assert.equal(paths.downloadDir, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'downloads'));
  assert.equal(paths.resumesRoot, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'resumes'));
  assert.equal(paths.backendEntry, path.join('/repo/search-boss', 'src', 'server.js'));
  assert.equal(paths.tocHomePath, path.join('/repo/search-boss', 'public', 'toc-app', 'pages', 'home.html'));
});

test('TOC desktop backend env enables SQLite and original BOSS CLI flow', () => {
  const env = buildBackendEnv({
    baseEnv: { KEEP_ME: 'yes', DATABASE_URL: 'postgres://old', PORT: '3000' },
    paths: buildTocAppPaths({ userDataPath: '/tmp/search-boss-user-data', repoRoot: '/repo/search-boss' }),
    port: 45871,
    agentToken: 'agent-token',
    bossCdpEndpoint: 'http://127.0.0.1:9223'
  });

  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(env.DATABASE_URL, `sqlite:${path.join('/tmp/search-boss-user-data', 'data', 'search-boss-toc.sqlite')}`);
  assert.equal(env.PORT, '45871');
  assert.equal(env.AGENT_TOKEN, 'agent-token');
  assert.equal(env.BOSS_CLI_ENABLED, 'true');
  assert.equal(env.SOURCE_LOOP_ENABLED, 'true');
  assert.equal(env.CHROME_AUTO_START, 'false');
  assert.equal(env.BOSS_CDP_ENDPOINT, 'http://127.0.0.1:9223');
  assert.equal(env.BOSS_CLI_SESSION_DIR, path.join('/tmp/search-boss-user-data', 'data', 'boss-cli-sessions'));
  assert.equal(env.DIAGNOSTIC_ROOT, path.join('/tmp/search-boss-user-data', 'data', 'diag'));
  assert.equal(env.CHROME_USER_DATA_DIR, path.join('/tmp/search-boss-user-data', 'chrome-profile'));
  assert.equal(env.CHROME_DOWNLOAD_DIR, path.join('/tmp/search-boss-user-data', 'downloads'));
  assert.equal(env.FOLLOWUP_IMAGE_ROOT, path.join('/tmp/search-boss-user-data', 'followup-images'));
  // 简历必须落 userData 可写目录,否则打包后 mkdir 落进 app.asar 报 ENOTDIR
  assert.equal(env.RESUMES_ROOT, path.join('/tmp/search-boss-user-data', 'resumes'));
});

test('TOC desktop spawn options run existing server entry as Node even inside Electron', () => {
  const paths = buildTocAppPaths({ userDataPath: '/tmp/search-boss-user-data', repoRoot: '/repo/search-boss' });
  const options = buildBackendSpawnOptions({ paths, env: { PORT: '4999' } });

  assert.equal(options.command, process.execPath);
  assert.deepEqual(options.args, [paths.backendEntry]);
  assert.equal(options.options.cwd, '/repo/search-boss');
  assert.equal(options.options.stdio, 'inherit');
  assert.equal(options.options.env.PORT, '4999');
  assert.equal(options.options.env.ELECTRON_RUN_AS_NODE, '1');
});

test('TOC desktop spawn options use a real cwd when packaged inside app.asar', () => {
  const repoRoot = '/Applications/寻源助手.app/Contents/Resources/app.asar';
  const paths = buildTocAppPaths({ userDataPath: '/tmp/search-boss-user-data', repoRoot });
  const options = buildBackendSpawnOptions({ paths, env: { PORT: '4999' } });

  assert.equal(options.args[0], path.join(repoRoot, 'src', 'server.js'));
  assert.equal(options.options.cwd, '/Applications/寻源助手.app/Contents/Resources');
});

test('TOC desktop URL points BrowserWindow at the local TOC app', () => {
  assert.equal(buildTocAppUrl({ port: 45871 }), 'http://127.0.0.1:45871/toc-app/pages/home.html');
  assert.equal(buildTocAppUrl({ port: 45871, page: 'onboarding' }), 'http://127.0.0.1:45871/toc-app/pages/onboarding.html');
});
