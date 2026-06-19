const express = require('express');
const {
  createBrowserControlHelpers,
  isExternallyManagedBrowser,
  reconnectExternallyManagedBrowser,
  resolveLiveViewManualKey
} = require('./_shared/browser-control');

// browser 组(/api/browser):HR 自助 live-view(screenshot/click/type/key/scroll)+ restart。
// CDP 二进制流(jpeg screenshot)、read_only -> 403 view_mode_read_only 三态语义、
// 各 reason 机器码与中文 message 逐字搬运自 createApp 闭包,零行为变更。
module.exports = function createBrowserRouter(deps) {
  const { services, pool, config } = deps;
  const router = express.Router();

  const {
    findHrBrowserInstance,
    createBossCdpClient,
    ensureViewModeWritable
  } = createBrowserControlHelpers({ pool, services });

  router.get('/screenshot', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      try {
        const includeViewport = req.query.viewport === '1';
        const result = await client.captureAnyScreenshot({ format: 'jpeg', quality: 60, includeViewport });
        const buffer = Buffer.from(result.data, 'base64');
        const headers = {
          'Content-Type': 'image/jpeg',
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
          'X-Page-Url': encodeURIComponent(result.url || ''),
          'X-Page-Title': encodeURIComponent(result.title || '')
        };
        if (result.viewport) {
          headers['X-Viewport-Width'] = String(result.viewport.width || 0);
          headers['X-Viewport-Height'] = String(result.viewport.height || 0);
        }
        res.set(headers);
        res.send(buffer);
      } catch (err) {
        res.status(502).json({ error: 'screenshot_failed', message: err.message });
      }
    } catch (error) { next(error); }
  });

  router.post('/click', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { x, y } = req.body;
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.clickOnAnyPage({ x, y });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/type', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { text } = req.body || {};
      if (typeof text !== 'string' || text.length === 0) {
        return res.status(400).json({ error: 'missing_text', message: '请输入要发送到浏览器的文字' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.typeTextOnAnyPage({ text });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/key', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const keyPayload = resolveLiveViewManualKey(req.body?.key);
      if (!keyPayload) {
        return res.status(400).json({ error: 'unsupported_key', message: '当前仅支持 Enter、Tab、Escape、Backspace、Delete' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.pressKeyOnAnyPage(keyPayload);
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/scroll', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const { x, y, deltaX, deltaY } = req.body || {};
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates', message: '滚动操作需要目标坐标' });
      }
      if ((Number(deltaX) || 0) === 0 && (Number(deltaY) || 0) === 0) {
        return res.status(400).json({ error: 'missing_wheel_delta', message: '滚动操作需要 deltaX 或 deltaY' });
      }
      const browserInstance = await findHrBrowserInstance(hrAccountId);
      if (!browserInstance) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.scrollOnAnyPage({ x, y, deltaX, deltaY });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/restart', async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      const hrAccountId = req.user.hr_account_id || req.user.hrAccountId;
      if (!hrAccountId) {
        return res.status(400).json({ error: 'no_hr_account', message: '当前用户未绑定 HR 账号' });
      }
      const bi = await pool?.query(`
        select bi.id, bi.cdp_endpoint, bi.user_data_dir, bi.download_dir, bi.status
        from browser_instances bi
        join boss_accounts ba on ba.id = bi.boss_account_id
        where ba.hr_account_id = $1
          and ba.status = 'active'
        order by bi.last_seen_at desc nulls last
        limit 1
      `, [hrAccountId]);
      if (!bi.rows[0]) {
        return res.status(404).json({ error: 'no_browser_instance', message: '未找到可用的浏览器实例' });
      }
      const instance = bi.rows[0];
      if (instance.status === 'busy') {
        return res.status(409).json({ error: 'instance_busy', message: '浏览器正在执行任务，请等待任务完成后再重启' });
      }
      await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
      const { ChromeLauncher } = require('../services/chrome-launcher');
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir
      });
      try {
        if (isExternallyManagedBrowser(config)) {
          const result = await reconnectExternallyManagedBrowser({
            launcher,
            pool,
            instanceId: instance.id,
            endpoint: instance.cdp_endpoint
          });
          return res.status(result.status).json(result.payload);
        }

        await launcher.restart();
        await pool?.query("update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1", [instance.id]);
        res.json({ ok: true, message: '浏览器已重启' });
      } catch (err) {
        await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
        res.status(502).json({ error: 'restart_failed', message: '重启失败: ' + err.message });
      }
    } catch (error) { next(error); }
  });

  return router;
};
