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
});
