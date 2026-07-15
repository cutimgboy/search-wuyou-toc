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
    DATABASE_URL: 'sqlite::memory:',
    BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9333',
    BOSS_CDP_TARGET_URL_PREFIX: 'https://www.zhipin.com/web/chat/',
    BOSS_CLI_SESSION_DIR: 'C:\\temp\\boss-cli',
    DIAGNOSTIC_ROOT: 'C:\\temp\\search-boss-diag',
    BOSS_CLI_ENABLED: 'true',
    TOC_NATIVE_AUTOMATION_BRIDGE_URL: 'http://127.0.0.1:54323',
    TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN: 'native-token'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.port, 4010);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.databaseUrl, runtimeEnv.DATABASE_URL);
  assert.equal(Object.hasOwn(config, 'nanobotConfigPath'), false);
  assert.equal(config.bossCdpEndpoint, runtimeEnv.BOSS_CDP_ENDPOINT);
  assert.equal(config.bossCdpTargetUrlPrefix, runtimeEnv.BOSS_CDP_TARGET_URL_PREFIX);
  assert.equal(config.bossCliSessionDir, runtimeEnv.BOSS_CLI_SESSION_DIR);
  assert.equal(config.diagnosticRoot, runtimeEnv.DIAGNOSTIC_ROOT);
  assert.equal(config.bossCliEnabled, true);
  assert.equal(config.nativeAutomationBridgeUrl, runtimeEnv.TOC_NATIVE_AUTOMATION_BRIDGE_URL);
  assert.equal(config.nativeAutomationBridgeToken, runtimeEnv.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN);
});

test('buildConfig throws when required runtime settings are missing', () => {
  assert.throws(
    () =>
      buildConfig({
        PORT: '3000'
      }),
    /Missing required environment variables: DATABASE_URL/
  );
});

test('buildConfig applies default BOSS CLI settings when optional env vars are absent', () => {
  const runtimeEnv = {
    PORT: '4010',
    DATABASE_URL: 'sqlite::memory:',
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.bossCdpEndpoint, 'http://127.0.0.1:9222');
  assert.equal(config.bossCdpTargetUrlPrefix, 'https://www.zhipin.com/');
  assert.equal(config.bossCliSessionDir, path.join(repoRoot, 'tmp'));
  assert.equal(config.bossCliEnabled, false);
  assert.equal(config.diagnosticRoot, null);
  assert.equal(config.periodicInboxDrainIntervalMs, 60 * 1000);
  assert.equal(config.periodicInboxDrainFailsafeIntervalMs, 60 * 60 * 1000);
  assert.equal(config.tocRunNoProgressTimeoutMs, 10 * 60 * 1000);
  assert.equal(config.tocJobSyncIntervalMs, 0);
  assert.equal(config.workHoursStart, null);
  assert.equal(config.workHoursEnd, null);
  assert.equal(config.llmApiBase, null);
  assert.equal(config.llmApiKey, null);
  assert.equal(config.llmModel, null);
});

test('buildConfig reads periodic inbox drain interval overrides', () => {
  const baseEnv = {
    DATABASE_URL: 'sqlite::memory:',
  };

  assert.equal(
    buildConfig({ ...baseEnv, PERIODIC_INBOX_DRAIN_INTERVAL_MINUTES: '2' }).periodicInboxDrainIntervalMs,
    2 * 60 * 1000
  );
  assert.equal(
    buildConfig({ ...baseEnv, PERIODIC_INBOX_DRAIN_INTERVAL_MS: '30000' }).periodicInboxDrainIntervalMs,
    30_000
  );
  // failsafe=0 是一键回退旧盲跑行为的开关,必须能显式设 0 而不落回默认。
  assert.equal(
    buildConfig({ ...baseEnv, PERIODIC_INBOX_DRAIN_FAILSAFE_INTERVAL_MS: '0' }).periodicInboxDrainFailsafeIntervalMs,
    0
  );
});

test('buildConfig reads lightweight inbox watcher defaults and overrides', () => {
  const baseEnv = {
    DATABASE_URL: 'sqlite::memory:',
  };

  const defaults = buildConfig(baseEnv);
  assert.equal(defaults.tocInboxWatcherEnabled, true);
  assert.equal(defaults.tocInboxWatcherIntervalMinMs, 5_000);
  assert.equal(defaults.tocInboxWatcherIntervalMaxMs, 12_000);
  assert.equal(defaults.tocInboxReplyHumanizeEnabled, true);
  assert.equal(defaults.tocSourceProtectionAfterDrainMs, 120_000);

  const configured = buildConfig({
    ...baseEnv,
    TOC_INBOX_WATCHER_ENABLED: 'false',
    TOC_INBOX_WATCHER_INTERVAL_MIN_MS: '8000',
    TOC_INBOX_WATCHER_INTERVAL_MAX_MS: '20000',
    TOC_INBOX_REPLY_HUMANIZE_ENABLED: 'false',
    TOC_SOURCE_PROTECTION_AFTER_DRAIN_MS: '300000'
  });
  assert.equal(configured.tocInboxWatcherEnabled, false);
  assert.equal(configured.tocInboxWatcherIntervalMinMs, 8_000);
  assert.equal(configured.tocInboxWatcherIntervalMaxMs, 20_000);
  assert.equal(configured.tocInboxReplyHumanizeEnabled, false);
  assert.equal(configured.tocSourceProtectionAfterDrainMs, 300_000);
});

test('buildConfig reads TOC run no-progress timeout override', () => {
  const baseEnv = {
    DATABASE_URL: 'sqlite::memory:',
  };

  assert.equal(
    buildConfig({ ...baseEnv, TOC_RUN_NO_PROGRESS_TIMEOUT_MS: '120000' }).tocRunNoProgressTimeoutMs,
    120_000
  );
  assert.equal(
    buildConfig({ ...baseEnv, TOC_RUN_NO_PROGRESS_TIMEOUT_MS: '0' }).tocRunNoProgressTimeoutMs,
    0
  );
});

test('buildConfig reads TOC single-step dispatch flag (default on, env opt-out)', () => {
  const baseEnv = {
    DATABASE_URL: 'sqlite::memory:',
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
    DATABASE_URL: 'sqlite::memory:',
  };

  const defaults = buildConfig(baseEnv);
  assert.equal(defaults.tocDailyTargetPullbackRatio, 0);
  assert.equal(defaults.tocDailyTargetMinRatio, 1);
  assert.equal(defaults.tocDailyTargetWeekendRatio, 1);
  assert.equal(defaults.tocDailyTargetWeekendSkipRatio, 0);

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
    DATABASE_URL: 'sqlite::memory:',
  };

  const defaults = buildConfig(baseEnv);
  assert.equal(defaults.tocInboxPreemptGreetIntervalMin, 1);
  assert.equal(defaults.tocInboxPreemptGreetIntervalMax, 3);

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
    DATABASE_URL: 'sqlite::memory:',
  };

  assert.equal(buildConfig(baseEnv).tocAutoInboxDrainLimit, 8);
  assert.equal(
    buildConfig({ ...baseEnv, TOC_AUTO_INBOX_DRAIN_LIMIT: '6' }).tocAutoInboxDrainLimit,
    6
  );
});

test('buildConfig reads optional TOC device id setting', () => {
  const runtimeEnv = {
    DATABASE_URL: 'sqlite::memory:',
    TOC_DEVICE_ID: 'host-stable-id'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.tocDeviceId, 'host-stable-id');
});

test('buildConfig reads optional product update settings for page upgrade center', () => {
  const runtimeEnv = {
    DATABASE_URL: 'sqlite::memory:',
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


test('buildConfig keeps page self-upgrade disabled by default', () => {
  const config = buildConfig({
    DATABASE_URL: 'sqlite::memory:',
  });

  assert.equal(config.updateChannel, 'stable');
  assert.equal(config.updateCheckUrl, null);
  assert.equal(config.selfUpgradeEnabled, false);
});

test('buildConfig keeps compute_use push fail-closed until api base is explicitly opted in', () => {
  const runtimeEnv = {
    DATABASE_URL: 'sqlite::memory:',
    COMPUTE_USE_PUSH_ENABLED: 'true'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.computeUsePushEnabled, true);
  assert.equal(config.computeUsePushApiBase, null);
  assert.equal(config.computeUsePushPath, '/api/boss/capture/compute_use');
});

test('buildConfig ignores legacy NANOBOT_CONFIG_PATH settings', () => {
  const runtimeEnv = {
    DATABASE_URL: 'sqlite::memory:',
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
      'DATABASE_URL=sqlite:./data/search-boss-toc.sqlite',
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
    'sqlite:./data/search-boss-toc.sqlite'
  );
  assert.equal(Object.hasOwn(config, 'nanobotConfigPath'), false);
  assert.equal(config.bossCdpEndpoint, 'http://127.0.0.1:9444');
  assert.equal(config.bossCdpTargetUrlPrefix, 'https://www.zhipin.com/web/chat/recommend');
  assert.equal(config.bossCliSessionDir, path.join(repoRoot, 'tmp'));
  assert.equal(config.bossCliEnabled, false);
});

test('buildConfig keeps LLM settings explicitly customer-configured instead of applying shipped vendor defaults', () => {
  const runtimeEnv = {
    DATABASE_URL: 'sqlite::memory:',
    LLM_API_BASE: 'https://customer-llm.example.com/v1',
    LLM_API_KEY: 'customer-key',
    LLM_MODEL: 'customer-model'
  };

  const config = buildConfig(runtimeEnv);

  assert.equal(config.llmApiBase, runtimeEnv.LLM_API_BASE);
  assert.equal(config.llmApiKey, runtimeEnv.LLM_API_KEY);
  assert.equal(config.llmModel, runtimeEnv.LLM_MODEL);
});

test('risk profile: legacy(默认) 保持现网 batch/pullback/minRatio 不变', () => {
  const config = buildConfig({ DATABASE_URL: 'sqlite::memory:' });
  assert.equal(config.riskProfile, 'legacy');
  assert.equal(config.tocSourceBatchHardCap, 8);
  assert.equal(config.tocDailyTargetPullbackRatio, 0);
  assert.equal(config.tocDailyTargetMinRatio, 1); // pullback=0 → minRatio 默认 1，与现网一致
});

test('risk profile: conservative 的日回撤真正生效(minRatio 随 pullback 降到 <1)', () => {
  const config = buildConfig({ DATABASE_URL: 'sqlite::memory:', BOSS_RISK_PROFILE: 'conservative' });
  assert.equal(config.tocDailyTargetPullbackRatio, 0.30);
  assert.equal(config.tocSourceBatchHardCap, 3);
  // 关键回归:minRatio 不再被硬设成 1，否则 max(minRatio,1-unit*pullback) 会把 pullback 吃干净。
  assert.equal(config.tocDailyTargetMinRatio, 0.70);
  assert.ok(config.tocDailyTargetMinRatio < 1);
});

test('risk profile: 显式 env 覆盖档位默认，且 minRatio 尊重显式配置', () => {
  const config = buildConfig({
    DATABASE_URL: 'sqlite::memory:',
    BOSS_RISK_PROFILE: 'conservative',
    TOC_DAILY_TARGET_MIN_RATIO: '0.9'
  });
  assert.equal(config.tocDailyTargetMinRatio, 0.9);
});

test('risk profile: batch cap 的 env 覆盖也 clamp 到 [1,8]', () => {
  assert.equal(buildConfig({ DATABASE_URL: 'sqlite::memory:', TOC_SOURCE_BATCH_HARD_CAP: '999' }).tocSourceBatchHardCap, 8);
  assert.equal(buildConfig({ DATABASE_URL: 'sqlite::memory:', TOC_SOURCE_BATCH_HARD_CAP: '0' }).tocSourceBatchHardCap, 8); // 无效(<=0)回落档位默认
  assert.equal(buildConfig({ DATABASE_URL: 'sqlite::memory:', TOC_SOURCE_BATCH_HARD_CAP: '5' }).tocSourceBatchHardCap, 5);
});
