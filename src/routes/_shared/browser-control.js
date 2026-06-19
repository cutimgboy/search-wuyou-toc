// 浏览器/CDP live-view 控制共享 helper。
// browser 组(/api/browser)与 admin 组(/api/admin/browser-instances)共用:
//   - findHrBrowserInstance / findBrowserInstanceById / createBossCdpClient(闭包绑定 {pool,services})
//   - ensureViewModeWritable(PIP 三态 read_only -> 403 view_mode_read_only,fail-open)
// 以及外部浏览器(local-arm-dev 宿主机 Chrome)相关的纯函数:
//   - isExternallyManagedBrowser / buildExternalBrowserOfflinePayload
//   - reconnectExternallyManagedBrowser
//   - resolveLiveViewManualKey
// 全部从 createApp 闭包逐字搬入,保持零行为变更。

function isExternallyManagedBrowser(config = {}) {
  // local-arm-dev 使用宿主机 Chrome。此时容器只能连接/校验 CDP,不能
  // kill 后再从容器内拉起宿主机上的 Chrome。
  return config.chromeAutoStart === false;
}

function buildExternalBrowserOfflinePayload(endpoint) {
  return {
    error: 'external_browser_offline',
    message: `外部浏览器离线，无法从服务容器内重启宿主机 Chrome。请在客户机安装目录执行 ./install.sh restart，或检查宿主机 Chrome CDP: ${endpoint}`
  };
}

async function reconnectExternallyManagedBrowser({ launcher, pool, instanceId, endpoint, clearHealthBackoff }) {
  const running = await launcher.isRunning();
  if (!running) {
    await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instanceId]);
    return {
      ok: false,
      status: 502,
      payload: buildExternalBrowserOfflinePayload(endpoint)
    };
  }

  // 外部浏览器模式只允许连接已有 Chrome；即使检查后瞬间离线也不能回退到 spawn。
  await launcher.connectExisting();
  if (clearHealthBackoff && typeof global.__clearHealthBackoff === 'function') {
    global.__clearHealthBackoff(instanceId);
  }
  await pool?.query("update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1", [instanceId]);
  return {
    ok: true,
    status: 200,
    payload: { ok: true, message: '外部浏览器已重新连接', externalBrowser: true }
  };
}

function resolveLiveViewManualKey(rawKey) {
  const normalizedKey = String(rawKey || '').trim().toLowerCase();
  const supportedKeys = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\n' },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9, text: '\t' },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 }
  };

  return supportedKeys[normalizedKey] || null;
}

function createBrowserControlHelpers({ pool, services } = {}) {
  async function findHrBrowserInstance(hrAccountId) {
    const bi = await pool?.query(`
      select bi.id, bi.cdp_endpoint, bi.boss_account_id
      from browser_instances bi
      join boss_accounts ba on ba.id = bi.boss_account_id
      where ba.hr_account_id = $1
        and ba.status = 'active'
        and bi.status in ('idle', 'busy')
      order by bi.last_seen_at desc nulls last
      limit 1
    `, [hrAccountId]);
    return bi?.rows?.[0] || null;
  }

  async function findBrowserInstanceById(instanceId) {
    const bi = await pool?.query('select * from browser_instances where id = $1', [instanceId]);
    return bi?.rows?.[0] || null;
  }

  function createBossCdpClient(endpoint) {
    const { BossCdpClient } = require('../../services/boss-cdp-client');
    return new BossCdpClient({ endpoint });
  }

  // PIP 三态（PRD §6.6.3）：read-only PIP 模式下，admin live-view 的 4 个写入
  // endpoint（click / type / key / scroll）必须返回 403。screenshot 路径仍允许，
  // 因为 read-only 的语义就是"看，但不点"。
  // 没注入 runtimeStateService 时 fail-open（保持向后兼容，便于既有单测不改）。
  async function ensureViewModeWritable(req, res, browserInstance) {
    if (!services.runtimeState) return true;
    const bossAccountId = browserInstance?.boss_account_id;
    if (!bossAccountId) return true;
    try {
      const state = await services.runtimeState.getState({ bossAccountId });
      if (state && state.view_mode === 'read_only') {
        res.status(403).json({
          error: 'view_mode_read_only',
          message: 'BOSS 账号当前为只读查看模式，无法操作浏览器'
        });
        return false;
      }
    } catch (err) {
      // 读不到运行态不阻塞 live-view 操作；记 warn。
      console.warn(`[runtime-state] ensureViewModeWritable failed: ${err.message}`);
    }
    return true;
  }

  return {
    findHrBrowserInstance,
    findBrowserInstanceById,
    createBossCdpClient,
    ensureViewModeWritable
  };
}

module.exports = {
  createBrowserControlHelpers,
  isExternallyManagedBrowser,
  buildExternalBrowserOfflinePayload,
  reconnectExternallyManagedBrowser,
  resolveLiveViewManualKey
};
