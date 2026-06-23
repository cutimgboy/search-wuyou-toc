const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { buildConfig, loadConfig } = require('../src/config');
const repoRoot = path.resolve(__dirname, '..');

test('buildConfig reads required runtime settings from env without machine defaults', () => {
  const runtimeEnv = {
    PORT: '4010',
    HOST: '127.0.0.1',
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'windows-agent-token',
    BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9333',
    BOSS_CDP_TARGET_URL_PREFIX: 'https://www.zhipin.com/web/chat/',
    BOSS_CLI_SESSION_DIR: 'C:\\temp\\boss-cli',
    DIAGNOSTIC_ROOT: 'C:\\temp\\search-boss-diag',
    BOSS_CLI_ENABLED: 'true'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.port, 4010);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.databaseUrl, runtimeEnv.DATABASE_URL);
  assert.equal(config.agentToken, runtimeEnv.AGENT_TOKEN);
  assert.equal(Object.hasOwn(config, 'nanobotConfigPath'), false);
  assert.equal(config.bossCdpEndpoint, runtimeEnv.BOSS_CDP_ENDPOINT);
  assert.equal(config.bossCdpTargetUrlPrefix, runtimeEnv.BOSS_CDP_TARGET_URL_PREFIX);
  assert.equal(config.bossCliSessionDir, runtimeEnv.BOSS_CLI_SESSION_DIR);
  assert.equal(config.diagnosticRoot, runtimeEnv.DIAGNOSTIC_ROOT);
  assert.equal(config.bossCliEnabled, true);
});

test('buildConfig throws when required runtime settings are missing', () => {
  assert.throws(
    () =>
      buildConfig({
        PORT: '3000'
      }),
    /Missing required environment variables: DATABASE_URL, AGENT_TOKEN/
  );
});

test('buildConfig applies default BOSS CLI settings when optional env vars are absent', () => {
  const runtimeEnv = {
    PORT: '4010',
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'windows-agent-token'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.bossCdpEndpoint, 'http://127.0.0.1:9222');
  assert.equal(config.bossCdpTargetUrlPrefix, 'https://www.zhipin.com/');
  assert.equal(config.bossCliSessionDir, path.join(repoRoot, 'tmp'));
  assert.equal(config.bossCliEnabled, false);
  assert.equal(config.diagnosticRoot, null);
  assert.equal(config.periodicInboxDrainIntervalMs, 60 * 1000);
  assert.equal(config.workHoursStart, null);
  assert.equal(config.workHoursEnd, null);
  assert.equal(config.llmApiBase, null);
  assert.equal(config.llmApiKey, null);
  assert.equal(config.llmModel, null);
  assert.equal(config.licenseActivationServerUrl, null);
});

test('buildConfig reads periodic inbox drain interval overrides', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token'
  };

  assert.equal(
    buildConfig({ ...baseEnv, PERIODIC_INBOX_DRAIN_INTERVAL_MINUTES: '2' }).periodicInboxDrainIntervalMs,
    2 * 60 * 1000
  );
  assert.equal(
    buildConfig({ ...baseEnv, PERIODIC_INBOX_DRAIN_INTERVAL_MS: '30000' }).periodicInboxDrainIntervalMs,
    30_000
  );
});

test('buildConfig reads TOC single-step dispatch flag (default on, env opt-out)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token'
  };
  // 默认开:单步串行 dispatcher,职位按 position 串行轮转、消除横跳
  assert.equal(buildConfig(baseEnv).tocSingleStepDispatch, true);
  // 显式 0/false/no/off 一键回退旧 #finishSlotJobsSequentially 路径
  assert.equal(buildConfig({ ...baseEnv, TOC_SINGLE_STEP_DISPATCH: '0' }).tocSingleStepDispatch, false);
  assert.equal(buildConfig({ ...baseEnv, TOC_SINGLE_STEP_DISPATCH: 'false' }).tocSingleStepDispatch, false);
  assert.equal(buildConfig({ ...baseEnv, TOC_SINGLE_STEP_DISPATCH: '1' }).tocSingleStepDispatch, true);
});

test('buildConfig reads TOC daily target anti-risk defaults and overrides', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token'
  };

  const defaults = buildConfig(baseEnv);
  assert.equal(defaults.tocDailyTargetPullbackRatio, 0.15);
  assert.equal(defaults.tocDailyTargetMinRatio, 0.7);
  assert.equal(defaults.tocDailyTargetWeekendRatio, 0.6);
  assert.equal(defaults.tocDailyTargetWeekendSkipRatio, 0.08);

  const configured = buildConfig({
    ...baseEnv,
    TOC_DAILY_TARGET_PULLBACK_RATIO: '0.25',
    TOC_DAILY_TARGET_MIN_RATIO: '0.65',
    TOC_DAILY_TARGET_WEEKEND_RATIO: '0.4',
    TOC_DAILY_TARGET_WEEKEND_SKIP_RATIO: '0.12'
  });
  assert.equal(configured.tocDailyTargetPullbackRatio, 0.25);
  assert.equal(configured.tocDailyTargetMinRatio, 0.65);
  assert.equal(configured.tocDailyTargetWeekendRatio, 0.4);
  assert.equal(configured.tocDailyTargetWeekendSkipRatio, 0.12);
});

test('buildConfig reads TOC inbox preempt greet interval defaults and overrides', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token'
  };

  const defaults = buildConfig(baseEnv);
  assert.equal(defaults.tocInboxPreemptGreetIntervalMin, 2);
  assert.equal(defaults.tocInboxPreemptGreetIntervalMax, 5);

  const configured = buildConfig({
    ...baseEnv,
    TOC_INBOX_PREEMPT_GREET_INTERVAL_MIN: '3',
    TOC_INBOX_PREEMPT_GREET_INTERVAL_MAX: '8'
  });
  assert.equal(configured.tocInboxPreemptGreetIntervalMin, 3);
  assert.equal(configured.tocInboxPreemptGreetIntervalMax, 8);
});


test('buildConfig reads TOC auto inbox drain safety limit defaults and overrides', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token'
  };

  assert.equal(buildConfig(baseEnv).tocAutoInboxDrainLimit, 8);
  assert.equal(
    buildConfig({ ...baseEnv, TOC_AUTO_INBOX_DRAIN_LIMIT: '6' }).tocAutoInboxDrainLimit,
    6
  );
});

test('buildConfig ignores vendor license-server environment settings in customer repo', () => {
  const config = buildConfig({
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token',
    LICENSE_SERVER_ENABLED: 'true',
    LICENSE_SERVER_STORE_FILE: '/tmp/vendor-store.json',
    LICENSE_SERVER_ADMIN_TOKEN: 'vendor-admin-token',
    LICENSE_SERVER_PRIVATE_KEY_FILE: '/tmp/vendor-private.pem',
    LICENSE_SERVER_PRIVATE_KEY: 'private-key-material'
  });

  assert.equal(Object.hasOwn(config, 'licenseServerEnabled'), false);
  assert.equal(Object.hasOwn(config, 'licenseServerStoreFile'), false);
  assert.equal(Object.hasOwn(config, 'licenseServerAdminToken'), false);
  assert.equal(Object.hasOwn(config, 'licenseServerPrivateKeyFile'), false);
  assert.equal(Object.hasOwn(config, 'licenseServerPrivateKey'), false);
});

test('buildConfig reads optional customer license activation settings', () => {
  const runtimeEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token',
    LICENSE_ACTIVATION_SERVER_URL: 'https://license.example.com',
    SEARCH_BOSS_MACHINE_ID: 'host-stable-id'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.licenseActivationServerUrl, 'https://license.example.com');
  assert.equal(config.searchBossMachineId, 'host-stable-id');
});

test('buildConfig reads optional product update settings for page upgrade center', () => {
  const runtimeEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token',
    APP_VERSION: '1.2.3',
    UPDATE_CHANNEL: 'beta',
    UPDATE_CHECK_URL: 'https://updates.example.com/search-boss',
    SELF_UPGRADE_ENABLED: 'true',
    TOC_ELECTRON_UPDATE_BRIDGE_URL: 'http://127.0.0.1:54321',
    TOC_ELECTRON_UPDATE_BRIDGE_TOKEN: 'bridge-token'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.productVersion, '1.2.3');
  assert.equal(config.updateChannel, 'beta');
  assert.equal(config.updateCheckUrl, 'https://updates.example.com/search-boss');
  assert.equal(config.selfUpgradeEnabled, true);
  assert.equal(config.electronUpdateBridgeUrl, 'http://127.0.0.1:54321');
  assert.equal(config.electronUpdateBridgeToken, 'bridge-token');
});


test('buildConfig derives update check URL from license activation server when explicit update URL is absent', () => {
  const config = buildConfig({
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token',
    LICENSE_ACTIVATION_SERVER_URL: 'https://license.example.com/api/license-server/activate'
  });

  assert.equal(config.updateCheckUrl, 'https://license.example.com/api/updates/search-boss');
});

test('buildConfig keeps page self-upgrade disabled by default', () => {
  const config = buildConfig({
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token'
  });

  assert.equal(config.updateChannel, 'stable');
  assert.equal(config.updateCheckUrl, null);
  assert.equal(config.selfUpgradeEnabled, false);
});

test('buildConfig keeps compute_use push fail-closed until api base is explicitly opted in', () => {
  const runtimeEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'runtime-agent-token',
    COMPUTE_USE_PUSH_ENABLED: 'true'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.computeUsePushEnabled, true);
  assert.equal(config.computeUsePushApiBase, null);
  assert.equal(config.computeUsePushPath, '/api/boss/capture/compute_use');
});

test('buildConfig ignores legacy NANOBOT_CONFIG_PATH settings', () => {
  const runtimeEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'relative-agent-token',
    NANOBOT_CONFIG_PATH: '.nanobot-boss'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(Object.hasOwn(config, 'nanobotConfigPath'), false);
});

test('loadConfig reads runtime settings from .env file when process env is empty', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-config-'));
  const envFilePath = path.join(tempDir, '.env');

  await fs.writeFile(
    envFilePath,
    [
      'DATABASE_URL=postgresql://coldxiangyu:coldxiangyu@127.0.0.1:5432/search_boss_ops_20260324',
      'AGENT_TOKEN=search-boss-local-agent',
      'BOSS_CDP_ENDPOINT=http://127.0.0.1:9444',
      'BOSS_CDP_TARGET_URL_PREFIX=https://www.zhipin.com/web/chat/recommend',
      `BOSS_CLI_SESSION_DIR=${path.join(repoRoot, 'tmp')}`,
      'BOSS_CLI_ENABLED=false'
    ].join('\n')
  );

  const config = loadConfig({
    env: {},
    envFilePath
  });

  assert.equal(
    config.databaseUrl,
    'postgresql://coldxiangyu:coldxiangyu@127.0.0.1:5432/search_boss_ops_20260324'
  );
  assert.equal(config.agentToken, 'search-boss-local-agent');
  assert.equal(Object.hasOwn(config, 'nanobotConfigPath'), false);
  assert.equal(config.bossCdpEndpoint, 'http://127.0.0.1:9444');
  assert.equal(config.bossCdpTargetUrlPrefix, 'https://www.zhipin.com/web/chat/recommend');
  assert.equal(config.bossCliSessionDir, path.join(repoRoot, 'tmp'));
  assert.equal(config.bossCliEnabled, false);
});

test('buildConfig keeps LLM settings explicitly customer-configured instead of applying shipped vendor defaults', () => {
  const runtimeEnv = {
    DATABASE_URL: 'postgresql://search_boss:secret@127.0.0.1:5432/search_boss_ops',
    AGENT_TOKEN: 'agent-token',
    LLM_API_BASE: 'https://customer-llm.example.com/v1',
    LLM_API_KEY: 'customer-key',
    LLM_MODEL: 'customer-model'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.llmApiBase, runtimeEnv.LLM_API_BASE);
  assert.equal(config.llmApiKey, runtimeEnv.LLM_API_KEY);
  assert.equal(config.llmModel, runtimeEnv.LLM_MODEL);
});
