const { ensureDatabaseSchema } = require('./db/init');
const { ChromeLauncher } = require('./services/chrome-launcher');
const { buildBrowserStartupTargets } = require('./services/browser-startup-plan');
const { BrowserHealthTracker } = require('./services/browser-health-tracker');
const { computeNextTickDelayMs } = require('./services/scheduler-service');
const { upsertTocPushSettingsFromConfig } = require('./services/toc-push-settings-store');
const { BossCdpClient } = require('./services/boss-cdp-client');

// 启动 GC:清掉上次进程崩溃/被杀时残留的 provisioning 临时招聘号(新增向导半途中断),
// 并优雅关掉它们崩溃残留的 Chrome 进程(先抓端点再删行,删后 Browser.close)。
// makeCdpClient 可注入便于测试;Browser.close 只关该端点实际答应的浏览器,不强杀,不误伤别的 Chrome。
async function gcProvisioningAccounts(pool, { makeCdpClient } = {}) {
  if (!pool?.query) return { removed: 0, closedBrowsers: 0 };
  const orphan = await pool.query(
    `select bi.cdp_endpoint
       from boss_accounts ba
       join browser_instances bi on bi.boss_account_id = ba.id
      where ba.status = 'provisioning'`
  );
  const endpoints = (orphan.rows || []).map((r) => r.cdp_endpoint).filter(Boolean);
  const gc = await pool.query("delete from boss_accounts where status = 'provisioning'");
  const make = makeCdpClient || ((opts) => new BossCdpClient(opts));
  await Promise.all(endpoints.map(async (endpoint) => {
    try { await make({ endpoint }).closeBrowser({ endpoint }); } catch (_) { /* 没起/已关:best-effort */ }
  }));
  return { removed: gc.rowCount || 0, closedBrowsers: endpoints.length };
}

// 后端进程启动引导(P6 从 server.js 抽出)。boot helpers + 模块级状态 + start() 逐字平移为
// start(deps) 内闭包;反风控 ticker 的 setTimeout+jitter 节奏与 start 启动副作用顺序逐字保持。
// 注意:与 src/toc-app/bootstrap.js(Electron 端启动)是两个不同文件,勿混淆。
async function start(deps) {
  const { app, services, config, pool, port, tocAutomationService, sourceLoopService, settingsCodec, reloadTocPushSettings } = deps;
  // 启动时明示当前风控档位与解析后的 pacing 参数,便于运维/排障一眼看清跑哪个节奏。
  console.log(`[startup] risk profile: ${config.riskProfile} (source pacing ${config.sourceCandidateDelayMin}-${config.sourceCandidateDelayMax}ms, fatigue break ${config.sourceFatigueBreakEnabled ? 'on' : 'off'})`);

// ToC 单机不走企业网隧道,浏览器实例一律直连(无代理)。
// (隧道/SOCKS5 代理子系统已随旧服务器部署路径移除。)
async function buildProxyConfig() {
  return null;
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
          "update browser_instances set status = 'idle', last_seen_at = current_timestamp, updated_at = current_timestamp where id = $1",
          [instance.id]
        );
      }
      console.log(`[startup] ${label} (${instance.cdp_endpoint}): ${alreadyRunning ? 'already running' : 'started'}`);
    } catch (err) {
      if (!isGlobal) {
        await pool.query(
          "update browser_instances set status = 'offline', updated_at = current_timestamp where id = $1",
          [instance.id]
        );
      }
      console.error(`[startup] ${label} (${instance.cdp_endpoint}): failed - ${err.message}`);
    }
  }
}

let tocPlanTicker = null;
let tocInboxWatcher = null;
let tocJobSyncTicker = null;

async function listActiveLoggedInBossAccountIds() {
  let accountIds = [1];
  try {
    const result = await pool.query(
      `select id from boss_accounts where status = 'active' and auth_state = 'active' order by id`
    );
    const ids = (result.rows || []).map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (ids.length) accountIds = ids;
    else accountIds = []; // active 账号存在但都未登录 → 不空跑
  } catch (err) {
    // boss_accounts 表缺失/查询失败(老 schema)→ 回退默认账号 1,保持单账号行为。
    accountIds = [1];
  }
  return accountIds;
}

function randomDelayMs(minMs, maxMs) {
  const min = Math.max(1_000, Number(minMs) || 1_000);
  const max = Math.max(min, Number(maxMs) || min);
  return min + Math.floor(Math.random() * (max - min + 1));
}

function startTocPlanTicker() {
  if (tocPlanTicker || !tocAutomationService || !sourceLoopService) return;
  // 反 BOSS 风控:用 setTimeout 自递归 + jitter 取代固定 setInterval。
  // setInterval 的相位被进程启动时刻锁死(进程在 :17 秒起,tick 永远落在每分钟 :17),
  // 会让 slot 起跑吸附到固定的秒;base±jitter 抖动后每拍触发时刻随机散开。
  const baseMs = Math.max(5_000, Number(config.tocPlanTickIntervalMs) || 60_000);
  const jitterMs = Math.max(0, Number(config.tocPlanTickJitterMs) || 0);
  // 多账号扇出:枚举 status=active 且已登录(auth_state='active')的 BOSS 账号,对每账号
  // 跑 tickForAccount。账号间可并发(锁键 boss:<id> + 浏览器实例已隔离,互不阻塞);未登录账号
  // 不空跑(避免对未扫码账号反复触发 readiness/登录失败)。查不到表/无账号 → 回退默认账号 1。
  const tick = async () => {
    const accountIds = await listActiveLoggedInBossAccountIds();
    // 各账号并发各跑各的(锁与浏览器实例已隔离);单账号收敛为单次 tickForAccount(1)。
    await Promise.all(accountIds.map((accountId) =>
      tocAutomationService.tickForAccount(accountId, new Date()).catch((err) => {
        console.error(`[toc-plan] tick failed (account ${accountId}): ${err.message}`);
      })
    ));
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

function startTocInboxWatcher() {
  if (tocInboxWatcher || !tocAutomationService?.watchInboxOnceForAccount || !sourceLoopService || config.tocInboxWatcherEnabled === false) return;
  // 检测秒级(5-12s)支撑“上班时段秒回”;是否秒回由 watchInboxOnceForAccount 内 humanize 模型按 idle+时段决定。
  const minMs = Math.max(3_000, Number(config.tocInboxWatcherIntervalMinMs) || 5_000);
  const maxMs = Math.max(minMs, Number(config.tocInboxWatcherIntervalMaxMs) || 12_000);

  const tick = async () => {
    const accountIds = await listActiveLoggedInBossAccountIds();
    await Promise.all(accountIds.map((accountId) =>
      tocAutomationService.watchInboxOnceForAccount(accountId, new Date()).catch((err) => {
        console.error(`[toc-inbox-watcher] tick failed (account ${accountId}): ${err.message}`);
      })
    ));
  };
  const scheduleNext = () => {
    const delay = randomDelayMs(minMs, maxMs);
    tocInboxWatcher = setTimeout(() => {
      tick().finally(scheduleNext);
    }, delay);
  };
  tick().finally(scheduleNext);
  console.log(`[toc-inbox-watcher] lightweight badge watcher ${minMs / 1000}-${maxMs / 1000}s`);
}

function startTocJobSyncTicker() {
  if (tocJobSyncTicker || !services.tocAutomation?.startJobSync) return;
  const configured = Number(config.tocJobSyncIntervalMs);
  if (configured === 0) return;
  const intervalMs = Math.max(60_000, Number.isFinite(configured) ? configured : 60 * 60_000);

  const tick = async () => {
    const accountIds = await listActiveLoggedInBossAccountIds();
    await Promise.all(accountIds.map((accountId) =>
      services.tocAutomation.startJobSync({ bossAccountId: accountId }).then((result) => {
        if (result?.busy) {
          console.log(`[toc-job-sync] skipped account ${accountId}: browser busy`);
        } else if (result?.skipped) {
          console.log(`[toc-job-sync] skipped account ${accountId}: ${result.reason || 'skipped'}`);
        } else if (result?.runId) {
          console.log(`[toc-job-sync] started account ${accountId}: run #${result.runId}`);
        }
      }).catch((err) => {
        console.error(`[toc-job-sync] failed (account ${accountId}): ${err.message}`);
      })
    ));
  };
  const scheduleNext = () => {
    tocJobSyncTicker = setTimeout(() => {
      tick().finally(scheduleNext);
    }, intervalMs);
  };
  scheduleNext();
  console.log(`[toc-job-sync] auto sync every ${Math.round(intervalMs / 60_000)}min`);
}


  // schema 初始化是启动硬前提:失败必须高可见地诊断并快速以非零码退出,
  // 绝不降级继续 listen(半成品启动会掩盖"装完打不开"的根因)。
  try {
    await ensureDatabaseSchema(pool);
  } catch (err) {
    console.error('[startup][FATAL] database schema init failed:', (err && err.stack) || err);
    process.exit(1);
  }

  // 启动 GC:清掉崩溃残留的 provisioning 临时招聘号(DB 行 + 它们残留的 Chrome 进程)。
  try {
    const { removed, closedBrowsers } = await gcProvisioningAccounts(pool);
    if (removed) console.log(`[startup] 已清理 ${removed} 个未完成的临时招聘号(provisioning),关闭 ${closedBrowsers} 个残留浏览器`);
  } catch (err) {
    console.warn('[startup] provisioning 招聘号 GC 跳过:', err && err.message);
  }

  // 启动对账:上次进程崩溃/关机遗留的 pending/running run 先收口,避免挡住新一轮寻源。
  try {
    const reaped = await tocAutomationService?.reapStaleActiveRuns?.(new Date(), null, { force: true });
    if (reaped) console.log(`[startup] 已收口 ${reaped} 个遗留运行中的自动化任务`);
  } catch (err) {
    console.warn('[startup] orphan run 对账跳过:', err && err.message);
  }

  // 推送/敏感配置初始化失败不得阻断后端监听 —— 保证 App 始终能打开,而非静默闪退。
  // 注:解密失败已在 decode 层降级返回 null(不抛),故能走到这里的多是 DB/编程类错误;
  // 桌面应用以"必须能打开"为先,这里仍继续启动,但【高可见地标注降级并保留堆栈】供诊断,
  // 避免"看似健康实则功能受限"被掩盖。
  try {
    await upsertTocPushSettingsFromConfig({ pool, config, settingsCodec });
    await reloadTocPushSettings();
  } catch (err) {
    console.error('[startup][DEGRADED] 推送设置初始化失败,后端将以受限功能继续启动:', err && err.stack ? err.stack : err);
  }


  if (config.chromeAutoStart) {
    // 桌面端启动后后台拉起所有 active 招聘号的浏览器实例；不阻塞 /health 与主窗口显示。
    ensureBrowserInstances().catch((err) => {
      console.error(`[startup] Browser instances check failed: ${err.message}`);
    });
  }

  const onListening = () => {
    console.log(`search-boss listening on ${config.host ? `${config.host}:` : ''}${port}`);
    // ToC 单机:只跑 TOC 计划 ticker;旧服务器版 scheduler/多实例浏览器健康检查已随 PG 移除。
    console.log('[startup] TOC SQLite mode');
    startTocPlanTicker();
    startTocInboxWatcher();
    startTocJobSyncTicker();
  };
  if (config.host) {
    app.listen(port, config.host, onListening);
  } else {
    app.listen(port, onListening);
  }
}

module.exports = { start, gcProvisioningAccounts };
