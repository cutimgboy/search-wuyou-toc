if (typeof globalThis.WebSocket === 'undefined') {
  globalThis.WebSocket = require('ws');
}

const { createApp } = require('./app');
const { config } = require('./config');
const { pool } = require('./db/pool');
const { buildServices } = require('./container/build-services');
const { start } = require('./bootstrap');

const { services, tocAutomationService, sourceLoopService, settingsCodec, reloadTocPushSettings } = buildServices({ config, pool });

const app = createApp({ services, config, pool });

start({
  app,
  services,
  config,
  pool,
  port: config.port,
  tocAutomationService,
  sourceLoopService,
  settingsCodec,
  reloadTocPushSettings
}).catch((err) => {
  // 安全网:启动副作用抛错不应变成未捕获 Promise 拒绝而静默退出。
  console.error('[startup] 后端启动失败:', err && err.stack ? err.stack : err);
});
