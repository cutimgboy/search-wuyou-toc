if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = require('ws');
}

const { createApp } = require('./app');
const { config } = require('./config');
const { pool } = require('./db/pool');
const { ensureDatabaseSchema } = require('./db/init');
const { isSqlitePool } = require('./db/sqlite-pool');
const { ChromeLauncher } = require('./services/chrome-launcher');
const { buildBrowserStartupTargets } = require('./services/browser-startup-plan');
const { BrowserHealthTracker } = require('./services/browser-health-tracker');
const { computeNextTickDelayMs } = require('./services/scheduler-service');
const { upsertTocPushSettingsFromConfig } = require('./services/toc-push-settings-store');
const { buildServices } = require('./container/build-services');

const { services, tunnelService, tocAutomationService, sourceLoopService, schedulerService, settingsCodec, reloadTocPushSettings } = buildServices({ config, pool });

const app = createApp({ services, config, pool });

const port = config.port;

// Build the Chrome proxy configuration for a specific browser instance.
// We use a fixed SOCKS5 proxy (fail-closed) rather than PAC (fail-open) —
// Chrome's implicit PAC fallback to DIRECT would otherwise leak the cloud
// server's IP to Boss when the tunnel is down.
async function buildProxyConfig(instanceId) {
  if (!tunnelService) return null;
  try {
    return await tunnelService.getProxyConfigForBrowserInstance(instanceId);
  } catch { return null; }
}

// Track health-check backoff per instance so a single mis-configured instance
// (e.g. debug_port points at a Chrome holding a different profile) can't
// flood the log every 15s. The admin restart endpoint clears the state to
// give a fresh start after manual intervention.
const healthTracker = new BrowserHealthTracker();
// 注入给 admin restart 端点(替代旧 global.__clearHealthBackoff)。
services.clearHealthBackoff = (id) => healthTracker.reset(id);

// Remember the proxy config signature each Chrome was launched with. When it
// drifts (bind/unbind tunnel, enable/disable tunnel), the running Chrome is
// still using its old --proxy-server from its command line, so we must
// restart it to pick up the new routing.
const launchedProxySignatures = new Map();
function proxySignature(cfg) {
  if (!cfg) return 'direct';
  return `${cfg.server}|${cfg.bypass || ''}`;
}

async function ensureBrowserInstances() {
  let instances = [];
  try {
    const result = await pool.query(`
      select bi.id, bi.cdp_endpoint, bi.user_data_dir, bi.download_dir,
             bi.debug_port, bi.host, bi.instance_name
      from browser_instances bi
      join boss_accounts ba on ba.id = bi.boss_account_id
      where ba.status = 'active'
      order by bi.id
    `);
    instances = result.rows;
  } catch (err) {
    console.log(`[startup] browser_instances query failed (table may not exist yet): ${err.message}`);
  }

  const targets = buildBrowserStartupTargets({
    globalTarget: {
      cdpEndpoint: config.bossCdpEndpoint,
      userDataDir: config.chromeUserDataDir,
      downloadDir: config.chromeDownloadDir
    },
    instances
  });

  if (instances.length === 0) {
    console.log('[startup] No browser instances configured in database, using global config fallback');
  } else {
    console.log(`[startup] Checking ${instances.length} browser instance(s) from database`);
  }

  for (const instance of targets) {
    const isGlobal = instance.kind === 'global';
    const label = isGlobal ? 'global config fallback' : (instance.instance_name || `instance#${instance.id}`);
    const proxyConfig = isGlobal ? null : await buildProxyConfig(instance.id);
    if (proxyConfig) {
      console.log(`[startup] ${label}: routing via tunnel ${proxyConfig.server} (bypass=${proxyConfig.bypass})`);
    }
    const launcher = new ChromeLauncher({
      cdpEndpoint: instance.cdp_endpoint,
      chromePath: config.chromePath,
      userDataDir: instance.user_data_dir,
      downloadDir: instance.download_dir,
      proxyServer: proxyConfig?.server || null,
      proxyBypassList: proxyConfig?.bypass || null
    });

    try {
      const { alreadyRunning } = await launcher.ensureRunning();
      if (!isGlobal) {
        const wantSig = proxySignature(proxyConfig);
        const haveSig = launchedProxySignatures.get(instance.id) || 'direct';
        // If Chrome was already running from a previous process, its command-line
        // --proxy-server may be stale. Force a restart when it disagrees.
        if (alreadyRunning && wantSig !== haveSig) {
          console.log(`[startup] ${label}: proxy changed (was ${haveSig} -> ${wantSig}), restarting Chrome`);
          await launcher.restart();
        }
        launchedProxySignatures.set(instance.id, wantSig);
        await pool.query(
          "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
          [instance.id]
        );
      }
      console.log(`[startup] ${label} (${instance.cdp_endpoint}): ${alreadyRunning ? 'already running' : 'started'}`);
    } catch (err) {
      if (!isGlobal) {
        await pool.query(
          "update browser_instances set status = 'offline', updated_at = now() where id = $1",
          [instance.id]
        );
      }
      console.error(`[startup] ${label} (${instance.cdp_endpoint}): failed - ${err.message}`);
    }
  }
}

const HEALTH_CHECK_INTERVAL_MS = 15_000;
let tocPlanTicker = null;

function startTocPlanTicker() {
  if (tocPlanTicker || !tocAutomationService || !sourceLoopService) return;
  // 反 BOSS 风控:用 setTimeout 自递归 + jitter 取代固定 setInterval。
  // setInterval 的相位被进程启动时刻锁死(进程在 :17 秒起,tick 永远落在每分钟 :17),
  // 会让 slot 起跑吸附到固定的秒;base±jitter 抖动后每拍触发时刻随机散开。
  const baseMs = Math.max(5_000, Number(config.tocPlanTickIntervalMs) || 60_000);
  const jitterMs = Math.max(0, Number(config.tocPlanTickJitterMs) || 0);
  const tick = () => {
    tocAutomationService.tick(new Date()).catch((err) => {
      console.error(`[toc-plan] tick failed: ${err.message}`);
    });
  };
  const scheduleNext = () => {
    const delay = computeNextTickDelayMs({ baseMs, jitterMs });
    tocPlanTicker = setTimeout(() => {
      tick();
      scheduleNext();
    }, delay);
  };
  tick();
  scheduleNext();
  console.log(`[toc-plan] SQLite plan ticker ~${baseMs / 1000}s ±${jitterMs / 1000}s`);
}

async function checkBrowserInstancesHealth() {
  try {
    const result = await pool.query(`
      select bi.id, bi.cdp_endpoint, bi.user_data_dir, bi.download_dir,
             bi.instance_name, bi.status
      from browser_instances bi
      join boss_accounts ba on ba.id = bi.boss_account_id
      where ba.status = 'active'
      order by bi.id
    `);

    for (const instance of result.rows) {
      const label = instance.instance_name || `instance#${instance.id}`;
      const proxyConfig = await buildProxyConfig(instance.id);
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir,
        proxyServer: proxyConfig?.server || null,
        proxyBypassList: proxyConfig?.bypass || null
      });

      const running = await launcher.isRunning();
      const wantSig = proxySignature(proxyConfig);
      const haveSig = launchedProxySignatures.get(instance.id) || 'direct';
      if (running) {
        if (wantSig !== haveSig && instance.status !== 'busy') {
          if (config.chromeAutoStart) {
            console.warn(`[health] ${label}: proxy drift detected (running with ${haveSig}, should be ${wantSig}), restarting Chrome`);
            try {
              await launcher.restart();
              launchedProxySignatures.set(instance.id, wantSig);
              await pool.query(
                "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
                [instance.id]
              );
              console.log(`[health] ${label}: restarted to apply new proxy (${wantSig})`);
            } catch (err) {
              console.error(`[health] ${label}: restart for proxy change failed - ${err.message}`);
            }
            continue;
          }

          console.warn(`[health] ${label}: proxy drift detected (running with ${haveSig}, should be ${wantSig}), but CHROME_AUTO_START=false; external browser restart skipped`);
        }
        if (healthTracker.recordSuccess(instance.id)) {
          console.log(`[health] ${label}: back online`);
        } else if (instance.status === 'offline' || instance.status === 'permanently_offline') {
          console.log(`[health] ${label}: back online`);
        }
        await pool.query(
          "update browser_instances set status = case when status = 'busy' then 'busy' else 'idle' end, last_seen_at = now(), updated_at = now() where id = $1",
          [instance.id]
        );
      } else {
        if (!healthTracker.shouldAttempt(instance.id)) {
          if (healthTracker.consumePermanentNotification(instance.id)) {
            const reason = healthTracker.getReason(instance.id) || 'unknown';
            console.error(`[health] ${label}: paused auto-restart after repeated failures (last error: ${reason}). Use the admin page to clear the state once the config is fixed.`);
            await pool.query(
              "update browser_instances set status = 'permanently_offline', updated_at = now() where id = $1",
              [instance.id]
            );
          }
          continue;
        }

        if (!config.chromeAutoStart) {
          const reason = `external browser offline at ${instance.cdp_endpoint}; CHROME_AUTO_START=false so container auto-restart is disabled`;
          healthTracker.recordFailure(instance.id, reason);
          await pool.query(
            "update browser_instances set status = 'offline', updated_at = now() where id = $1",
            [instance.id]
          );
          console.warn(`[health] ${label} (${instance.cdp_endpoint}): offline; external browser mode, skip container restart`);
          continue;
        }

        console.warn(`[health] ${label} (${instance.cdp_endpoint}): offline, restarting...`);
        try {
          await launcher.ensureRunning();
          launchedProxySignatures.set(instance.id, wantSig);
          healthTracker.recordSuccess(instance.id);
          await pool.query(
            "update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1",
            [instance.id]
          );
          console.log(`[health] ${label}: restarted`);
        } catch (err) {
          healthTracker.recordFailure(instance.id, err.message);
          await pool.query(
            "update browser_instances set status = 'offline', updated_at = now() where id = $1",
            [instance.id]
          );
          console.error(`[health] ${label}: restart failed - ${err.message}`);
        }
      }
    }
  } catch (err) {
    console.error(`[health] browser health check failed: ${err.message}`);
  }
}

async function start() {
  await ensureDatabaseSchema(pool);
  await upsertTocPushSettingsFromConfig({ pool, config, settingsCodec });
  await reloadTocPushSettings();

  if (tunnelService) {
    try {
      await tunnelService.reconcile();
    } catch (err) {
      console.log(`[startup] tunnel reconcile skipped: ${err.message}`);
    }
  }

  if (config.chromeAutoStart) {
    try {
      await ensureBrowserInstances();
    } catch (err) {
      console.error(`[startup] Browser instances check failed: ${err.message}`);
    }
  }

  const httpServer = app.listen(port, () => {
    console.log(`search-boss listening on ${port}`);
    if (isSqlitePool(pool)) {
      console.log('[startup] TOC SQLite mode: legacy scheduler/browser health ticker disabled');
      startTocPlanTicker();
    } else {
      schedulerService.startTicker();
      setInterval(() => checkBrowserInstancesHealth(), HEALTH_CHECK_INTERVAL_MS);
      console.log(`[health] Browser health check every ${HEALTH_CHECK_INTERVAL_MS / 1000}s`);
    }
  });

  if (tunnelService) {
    tunnelService.attachTo(httpServer, { path: '/tunnel/ws' });
    console.log(`[tunnel] ws upgrade endpoint ready at /tunnel/ws`);
  }
}

start();
