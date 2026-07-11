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
  assert.equal(paths.logDir, path.join(paths.dataDir, 'diag', 'logs'));
  assert.equal(paths.electronLogPath, path.join(paths.logDir, 'toc-electron.log'));
  assert.equal(paths.backendLogPath, path.join(paths.logDir, 'toc-backend.log'));
  assert.equal(paths.chromeUserDataDir, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'chrome-profile'));
  assert.equal(paths.downloadDir, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'downloads'));
  assert.equal(paths.resumesRoot, path.join('/Users/test/Library/Application Support/SearchBossTOC', 'resumes'));
  assert.equal(paths.backendEntry, path.join('/repo/search-boss', 'src', 'server.js'));
  assert.equal(paths.tocHomePath, path.join('/repo/search-boss', 'public', 'toc-app', 'pages', 'home.html'));
});

test('TOC desktop backend env enables SQLite and original BOSS CLI flow', () => {
  const env = buildBackendEnv({
    baseEnv: { KEEP_ME: 'yes', DATABASE_URL: 'sqlite:old.sqlite', PORT: '3000' },
    paths: buildTocAppPaths({ userDataPath: '/tmp/search-boss-user-data', repoRoot: '/repo/search-boss' }),
    port: 45871,
    bossCdpEndpoint: 'http://127.0.0.1:9223',
    nativeAutomationBridge: {
      enabled: true,
      url: 'http://127.0.0.1:54323',
      token: 'native-token'
    }
  });

  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(env.DATABASE_URL, `sqlite:${path.join('/tmp/search-boss-user-data', 'data', 'search-boss-toc.sqlite')}`);
  assert.equal(env.PORT, '45871');
  assert.equal(env.HOST, '127.0.0.1');
  assert.equal(env.BOSS_CLI_ENABLED, 'true');
  assert.equal(env.SOURCE_LOOP_ENABLED, 'true');
  assert.equal(env.CHROME_AUTO_START, 'true');
  assert.equal(env.BOSS_CDP_ENDPOINT, 'http://127.0.0.1:9223');
  assert.equal(env.BOSS_CLI_SESSION_DIR, path.join('/tmp/search-boss-user-data', 'data', 'boss-cli-sessions'));
  assert.equal(env.DIAGNOSTIC_ROOT, path.join('/tmp/search-boss-user-data', 'data', 'diag'));
  assert.equal(env.TOC_LOG_DIR, path.join('/tmp/search-boss-user-data', 'data', 'diag', 'logs'));
  assert.equal(env.TOC_BACKEND_LOG_PATH, path.join('/tmp/search-boss-user-data', 'data', 'diag', 'logs', 'toc-backend.log'));
  assert.equal(env.CHROME_USER_DATA_DIR, path.join('/tmp/search-boss-user-data', 'chrome-profile'));
  assert.equal(env.CHROME_DOWNLOAD_DIR, path.join('/tmp/search-boss-user-data', 'downloads'));
  assert.equal(env.FOLLOWUP_IMAGE_ROOT, path.join('/tmp/search-boss-user-data', 'followup-images'));
  // 简历必须落 userData 可写目录,否则打包后 mkdir 落进 app.asar 报 ENOTDIR
  assert.equal(env.RESUMES_ROOT, path.join('/tmp/search-boss-user-data', 'resumes'));
  assert.equal(env.TOC_NATIVE_AUTOMATION_BRIDGE_URL, 'http://127.0.0.1:54323');
  assert.equal(env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN, 'native-token');
});

test('TOC desktop backend env enables self-upgrade only through the Electron bridge and scrubs OSS secrets', () => {
  const env = buildBackendEnv({
    baseEnv: {
      OSS_ACCESS_KEY_ID: 'should-not-leak',
      OSS_ACCESS_KEY_SECRET: 'should-not-leak',
      ALIYUN_OSS_ACCESS_KEY_ID: 'should-not-leak',
      UPDATE_CHANNEL: 'stable'
    },
    paths: buildTocAppPaths({ userDataPath: '/tmp/search-boss-user-data', repoRoot: '/repo/search-boss' }),
    port: 45871,
    bossCdpEndpoint: 'http://127.0.0.1:9223',
    appVersion: '1.2.3',
    updateCheckUrl: 'https://updates.example.com/toc/stable/mac/arm64',
    updateBridge: {
      enabled: true,
      url: 'http://127.0.0.1:54321',
      token: 'bridge-token'
    }
  });

  assert.equal(env.SELF_UPGRADE_ENABLED, 'true');
  assert.equal(env.APP_VERSION, '1.2.3');
  assert.equal(env.UPDATE_CHECK_URL, 'https://updates.example.com/toc/stable/mac/arm64');
  assert.equal(env.UPDATE_CHANNEL, 'stable');
  assert.equal(env.TOC_ELECTRON_UPDATE_BRIDGE_URL, 'http://127.0.0.1:54321');
  assert.equal(env.TOC_ELECTRON_UPDATE_BRIDGE_TOKEN, 'bridge-token');
  assert.equal(Object.hasOwn(env, 'OSS_ACCESS_KEY_ID'), false);
  assert.equal(Object.hasOwn(env, 'OSS_ACCESS_KEY_SECRET'), false);
  assert.equal(Object.hasOwn(env, 'ALIYUN_OSS_ACCESS_KEY_ID'), false);
});

test('TOC desktop spawn options run existing server entry as Node even inside Electron', () => {
  const paths = buildTocAppPaths({ userDataPath: '/tmp/search-boss-user-data', repoRoot: '/repo/search-boss' });
  const options = buildBackendSpawnOptions({ paths, env: { PORT: '4999' } });

  assert.equal(options.command, process.execPath);
  assert.deepEqual(options.args, [paths.backendEntry]);
  assert.equal(options.options.cwd, '/repo/search-boss');
  assert.deepEqual(options.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(options.backendLogPath, paths.backendLogPath);
  assert.equal(options.mirrorStdio, true);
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
  assert.equal(buildTocAppUrl({ port: 45871, page: 'jobs' }), 'http://127.0.0.1:45871/toc-app/pages/jobs.html');
});
