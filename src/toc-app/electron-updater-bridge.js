const http = require('node:http');
const crypto = require('node:crypto');

const { assertSafeVersion, compareVersions } = require('../services/update-service');

function createUpdateError(code, message, status = 500) {
  return Object.assign(new Error(message), { code, status });
}

function resolveAutoUpdater() {
  return require('electron-updater').autoUpdater;
}

function normalizeReleaseNotes(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item : (item?.note || item?.notes || '')))
      .filter(Boolean)
      .join('\n');
  }
  if (value && typeof value === 'object') {
    return value.note || value.notes || JSON.stringify(value);
  }
  return String(value || '');
}

function createElectronUpdaterBridge(options = {}) {
  const autoUpdater = options.autoUpdater || resolveAutoUpdater();
  const feedUrl = String(options.feedUrl || '').trim();
  const channel = String(options.channel || 'stable').trim() || 'stable';
  const currentVersion = String(options.currentVersion || options.app?.getVersion?.() || '0.0.0').trim() || '0.0.0';
  const enabled = options.enabled === true && Boolean(feedUrl) && options.isPackaged !== false;
  const now = options.now || (() => new Date());
  const logger = options.logger || console;
  const readiness = buildReadiness({ enabled, feedUrl, isPackaged: options.isPackaged });

  let latest = null;
  let job = null;
  let configured = false;
  let installing = false;
  let downloadPromise = null;

  if (autoUpdater) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
  }

  function configureFeed() {
    if (configured || !autoUpdater) return;
    if (typeof autoUpdater.setFeedURL === 'function') {
      autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
    }
    configured = true;
  }

  function buildLatest(updateInfo, updateAvailable) {
    const version = String(updateInfo?.version || '').trim() || currentVersion;
    return {
      version,
      updateAvailable,
      channel: updateInfo?.channel || channel,
      changelog: normalizeReleaseNotes(updateInfo?.releaseNotes || updateInfo?.releaseName || updateInfo?.notes),
      releaseNotes: normalizeReleaseNotes(updateInfo?.releaseNotes || updateInfo?.notes),
      mandatory: updateInfo?.mandatory === true,
      checkedAt: now().toISOString(),
      files: Array.isArray(updateInfo?.files) ? updateInfo.files : []
    };
  }

  function installDownloaded(info = {}) {
    if (installing) return;
    if (job && info.version && job.targetVersion && String(info.version) !== String(job.targetVersion)) {
      job.status = 'failed';
      job.error = `downloaded version ${info.version} does not match ${job.targetVersion}`;
      job.completedAt = now().toISOString();
      return;
    }
    installing = true;
    if (job) {
      job.status = 'installing';
      job.progress = { percent: 100 };
      job.installingAt = now().toISOString();
    }
    if (typeof autoUpdater?.quitAndInstall === 'function') {
      autoUpdater.quitAndInstall(false, true);
    }
  }

  autoUpdater?.on?.('checking-for-update', () => {
    if (job) job.status = 'checking';
  });
  autoUpdater?.on?.('update-available', (info = {}) => {
    latest = buildLatest(info, true);
  });
  autoUpdater?.on?.('update-not-available', (info = {}) => {
    latest = buildLatest(info, false);
  });
  autoUpdater?.on?.('download-progress', (progress = {}) => {
    if (!job) return;
    job.status = 'downloading';
    job.progress = {
      percent: Math.max(0, Math.min(99, Number(progress.percent) || 0)),
      transferred: Number(progress.transferred) || 0,
      total: Number(progress.total) || 0,
      bytesPerSecond: Number(progress.bytesPerSecond) || 0
    };
    job.updatedAt = now().toISOString();
  });
  autoUpdater?.on?.('update-downloaded', (info = {}) => {
    installDownloaded(info || latest || {});
  });
  autoUpdater?.on?.('error', (error) => {
    logger.warn?.(`[toc-update] updater error: ${error.message}`);
    if (job) {
      job.status = 'failed';
      job.error = error.message;
      job.completedAt = now().toISOString();
    }
  });

  function ensureReady() {
    if (!readiness.ready) {
      throw createUpdateError('electron_updater_not_ready', `Electron 更新器未就绪：${readiness.blockers.join(', ')}`, 409);
    }
    if (!autoUpdater) {
      throw createUpdateError('electron_updater_unavailable', 'Electron 更新器不可用', 500);
    }
  }

  async function checkForUpdate() {
    ensureReady();
    configureFeed();
    const result = await autoUpdater.checkForUpdates();
    if (result?.updateInfo) {
      const updateAvailable = compareVersions(result.updateInfo.version, currentVersion) > 0;
      latest = buildLatest(result.updateInfo, updateAvailable);
    }
    if (!latest) {
      latest = buildLatest({ version: currentVersion }, false);
    }
    return latest;
  }

  async function startOnlineUpgrade(version) {
    ensureReady();
    const targetVersion = assertSafeVersion(version);
    if (!latest || latest.version !== targetVersion || latest.updateAvailable !== true) {
      throw createUpdateError('update_check_required', '请先检查更新，并确认目标版本与最近一次检查结果一致', 409);
    }
    if (job && ['running', 'checking', 'downloading', 'installing'].includes(job.status)) {
      if (job.targetVersion === targetVersion) return job;
      throw createUpdateError('update_already_running', '已有升级任务正在执行', 409);
    }

    configureFeed();
    installing = false;
    job = {
      id: `electron-update-${Date.now()}`,
      status: 'running',
      targetVersion,
      startedAt: now().toISOString(),
      completedAt: null,
      progress: { percent: 0 }
    };

    downloadPromise = new Promise((resolve) => {
      setImmediate(resolve);
    })
      .then(async () => {
        job.status = 'downloading';
        await autoUpdater.downloadUpdate();
        if (job.status === 'failed' || installing) return;
        installDownloaded(latest || { version: targetVersion });
      })
      .catch((error) => {
        job.status = 'failed';
        job.error = error.message;
        job.completedAt = now().toISOString();
      });
    void downloadPromise;
    return job;
  }

  async function getStatus() {
    return {
      currentVersion,
      channel,
      updateCheckUrlConfigured: Boolean(feedUrl),
      selfUpgradeEnabled: enabled,
      readiness,
      latest,
      job
    };
  }

  return {
    getStatus,
    checkForUpdate,
    startOnlineUpgrade,
    get latest() { return latest; },
    get job() { return job; }
  };
}

function buildReadiness({ enabled, feedUrl, isPackaged }) {
  const blockers = [];
  if (!enabled) blockers.push('self_upgrade_disabled');
  if (!feedUrl) blockers.push('update_feed_url_missing');
  if (isPackaged === false) blockers.push('app_not_packaged');
  return {
    ready: blockers.length === 0,
    blockers,
    feedUrlConfigured: Boolean(feedUrl)
  };
}

async function startElectronUpdaterBridgeServer(options = {}) {
  const bridge = options.bridge || createElectronUpdaterBridge(options);
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    handleBridgeRequest({ req, res, bridge, token }).catch((error) => {
      writeJson(res, error.status || 500, {
        error: error.code || 'electron_update_bridge_error',
        message: error.message
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    enabled: true,
    url: `http://127.0.0.1:${address.port}`,
    token,
    bridge,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function handleBridgeRequest({ req, res, bridge, token }) {
  if (req.headers['x-search-boss-update-token'] !== token) {
    writeJson(res, 401, { error: 'unauthorized', message: 'unauthorized' });
    return;
  }

  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/status') {
    writeJson(res, 200, await bridge.getStatus());
    return;
  }
  if (req.method === 'POST' && url.pathname === '/check') {
    writeJson(res, 200, await bridge.checkForUpdate());
    return;
  }
  if (req.method === 'POST' && url.pathname === '/start') {
    const body = await readJsonBody(req);
    writeJson(res, 202, await bridge.startOnlineUpgrade(body.version || body.targetVersion));
    return;
  }
  writeJson(res, 404, { error: 'not_found', message: 'not found' });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(createUpdateError('request_body_too_large', 'request body too large', 413));
      }
    });
    req.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(createUpdateError('invalid_json', 'invalid json', 400));
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(`${JSON.stringify(payload)}\n`);
}

module.exports = {
  createElectronUpdaterBridge,
  startElectronUpdaterBridgeServer,
  buildReadiness
};
