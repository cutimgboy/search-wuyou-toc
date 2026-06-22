const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-._+0-9A-Za-z]+)?$/;
const DEFAULT_LOG_LIMIT = 20_000;
const DEFAULT_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

function createUpdateError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function normalizeVersion(value) {
  return String(value || '').trim();
}

function assertSafeVersion(version) {
  const normalized = normalizeVersion(version);
  if (!VERSION_PATTERN.test(normalized) || normalized === 'latest') {
    throw createUpdateError('invalid_update_version', '生产更新必须指定明确版本号，禁止 latest', 400);
  }
  return normalized;
}

function parseVersionParts(version) {
  const [core, prerelease = ''] = normalizeVersion(version).split(/[-+]/);
  const parts = core.split('.').map((part) => Number(part));
  return {
    major: parts[0] || 0,
    minor: parts[1] || 0,
    patch: parts[2] || 0,
    prerelease
  };
}

function compareVersions(left, right) {
  const a = parseVersionParts(left);
  const b = parseVersionParts(right);
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] > b[key]) return 1;
    if (a[key] < b[key]) return -1;
  }
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && b.prerelease) return 1;
  return a.prerelease.localeCompare(b.prerelease);
}

function parseUpdateManifest(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { version: '' };
    }
    if (trimmed.startsWith('{')) {
      try {
        return parseUpdateManifest(JSON.parse(trimmed));
      } catch {
        return { version: trimmed };
      }
    }
    const versionMatch = /^(?:app_)?version\s*:\s*([^\s]+)$/i.exec(trimmed);
    return { version: normalizeVersion(versionMatch ? versionMatch[1] : trimmed) };
  }
  if (!raw || typeof raw !== 'object') {
    return { version: normalizeVersion(raw) };
  }
  const version = raw.version || raw.appVersion || raw.app_version || raw.latestVersion;
  return {
    version: normalizeVersion(version),
    channel: raw.channel,
    changelog: raw.changelog || raw.releaseNotes || raw.notes || '',
    checksum: raw.checksum || raw.sha256 || '',
    packageUrl: raw.packageUrl || raw.package_url || raw.url || '',
    image: raw.image || raw.imageRef || raw.image_ref || '',
    imageDigest: raw.imageDigest || raw.image_digest || raw.digest || '',
    mandatory: raw.mandatory === true
  };
}

class UpdateService {
  constructor(options = {}) {
    this.currentVersion = options.currentVersion || '0.0.0';
    this.channel = options.channel || 'stable';
    this.updateCheckUrl = options.updateCheckUrl || '';
    this.enabled = options.enabled === true;
    this.workDir = options.workDir || path.resolve(__dirname, '../..');
    this.installScript = options.installScript || path.join(this.workDir, 'install.sh');
    this.logDir = options.logDir || path.join(this.workDir, 'tmp', 'updates');
    this.metadataPath = options.metadataPath || path.join(this.logDir, 'latest.json');
    this.lockPath = options.lockPath || path.join(this.logDir, 'upgrade.lock');
    this.staleAfterMs = Number(options.staleAfterMs) || DEFAULT_STALE_AFTER_MS;
    this.fetchImpl = options.fetchImpl || global.fetch;
    this.spawnImpl = options.spawnImpl || spawn;
    this.electronUpdateBridgeUrl = options.electronUpdateBridgeUrl || process.env.TOC_ELECTRON_UPDATE_BRIDGE_URL || '';
    this.electronUpdateBridgeToken = options.electronUpdateBridgeToken || process.env.TOC_ELECTRON_UPDATE_BRIDGE_TOKEN || '';
    this.clientContextProvider = typeof options.clientContextProvider === 'function'
      ? options.clientContextProvider
      : null;
    this.now = options.now || (() => new Date());
    this.latest = null;
    this.job = null;
  }

  hasElectronUpdateBridge() {
    return Boolean(this.electronUpdateBridgeUrl && this.electronUpdateBridgeToken);
  }

  async requestElectronUpdateBridge(method, pathname, body) {
    if (!this.fetchImpl) {
      throw createUpdateError('update_fetch_unavailable', '当前 Node 运行时不支持 fetch，无法检查更新', 500);
    }
    const url = new URL(pathname, this.electronUpdateBridgeUrl);
    const response = await this.fetchImpl(url.toString(), {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-search-boss-update-token': this.electronUpdateBridgeToken
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const contentType = response.headers?.get?.('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await response.json()
      : {};
    if (!response.ok) {
      throw createUpdateError(
        payload.error || 'electron_update_bridge_failed',
        payload.message || `Electron 更新桥接失败：${response.status}`,
        response.status || 502
      );
    }
    return payload;
  }

  async getStatus() {
    if (this.hasElectronUpdateBridge()) {
      return this.requestElectronUpdateBridge('GET', '/status');
    }
    const [job, readiness] = await Promise.all([
      this.getJobStatus(),
      this.getReadiness()
    ]);
    return {
      currentVersion: this.currentVersion,
      channel: this.channel,
      updateCheckUrlConfigured: Boolean(this.updateCheckUrl),
      selfUpgradeEnabled: this.enabled,
      readiness,
      latest: this.latest,
      job
    };
  }

  async getReadiness() {
    const blockers = [];
    if (!this.enabled) {
      blockers.push('self_upgrade_disabled');
    }
    if (!this.updateCheckUrl) {
      blockers.push('update_check_url_missing');
    }
    try {
      await fs.access(this.installScript, fsSync.constants.X_OK);
    } catch {
      blockers.push('install_script_unavailable');
    }
    return {
      ready: blockers.length === 0,
      blockers,
      installScript: this.installScript,
      workDir: this.workDir
    };
  }

  async checkForUpdate() {
    if (this.hasElectronUpdateBridge()) {
      const latest = await this.requestElectronUpdateBridge('POST', '/check');
      this.latest = latest;
      return latest;
    }
    if (!this.updateCheckUrl) {
      throw createUpdateError('update_check_url_missing', '未配置 UPDATE_CHECK_URL，无法在线检查更新', 400);
    }
    if (!this.fetchImpl) {
      throw createUpdateError('update_fetch_unavailable', '当前 Node 运行时不支持 fetch，无法检查更新', 500);
    }

    const url = new URL(this.updateCheckUrl);
    url.searchParams.set('channel', this.channel);
    url.searchParams.set('currentVersion', this.currentVersion);
    const clientContext = await this.getClientContext();
    appendClientContext(url, clientContext);
    const response = await this.fetchImpl(url.toString(), {
      headers: {
        accept: 'application/json, text/plain;q=0.8',
        ...buildClientContextHeaders(clientContext)
      }
    });
    const contentType = response.headers?.get?.('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await response.json()
      : await response.text();
    if (!response.ok) {
      throw createUpdateError('update_check_failed', `更新检查失败：${response.status}`, 502);
    }

    const manifest = parseUpdateManifest(payload);
    if (!manifest.version) {
      throw createUpdateError('update_manifest_missing_version', '更新检查响应缺少版本号', 502);
    }
    assertSafeVersion(manifest.version);
    const updateAvailable = compareVersions(manifest.version, this.currentVersion) > 0;
    this.latest = {
      ...manifest,
      updateAvailable,
      checkedAt: this.now().toISOString()
    };
    return this.latest;
  }

  async startOnlineUpgrade(version) {
    const targetVersion = assertSafeVersion(version);
    if (this.hasElectronUpdateBridge()) {
      const job = await this.requestElectronUpdateBridge('POST', '/start', { version: targetVersion });
      this.job = job;
      return job;
    }
    if (!this.latest || this.latest.version !== targetVersion || this.latest.updateAvailable !== true) {
      throw createUpdateError('update_check_required', '请先检查更新，并确认目标版本与最近一次检查结果一致', 409);
    }

    if (!this.latest.image) {
      throw createUpdateError('update_image_required', '在线升级清单缺少镜像地址 image，请在供应商控制台发布镜像版本', 409);
    }

    const readiness = await this.getReadiness();
    if (!readiness.ready) {
      throw createUpdateError('updater_not_ready', `页面在线升级器未就绪：${readiness.blockers.join(', ')}`, 409);
    }

    await fs.mkdir(this.logDir, { recursive: true });
    const lockHandle = await this.acquireLock();
    let job;
    try {
      const currentJob = await this.getJobStatus({ recoverStale: true });
      if (currentJob && currentJob.status === 'running') {
        throw createUpdateError('update_already_running', '已有升级任务正在执行', 409);
      }

      const jobId = `update-${Date.now()}`;
      const logPath = path.join(this.logDir, `${jobId}.log`);
      job = {
        id: jobId,
        status: 'running',
        targetVersion,
        startedAt: this.now().toISOString(),
        completedAt: null,
        exitCode: null,
        logPath,
        lockPath: this.lockPath
      };
      this.job = job;
      await this.writeJob(this.metadataPath, job);
      await fs.writeFile(logPath, `[${job.startedAt}] start online upgrade to ${targetVersion}\n`);

      const child = this.spawnImpl('bash', [this.installScript, 'update', targetVersion], {
        cwd: this.workDir,
        env: {
          ...process.env,
          ...buildUpdateEnvironment(this.latest)
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      job.pid = child.pid;
      await this.writeJob(this.metadataPath, job);

      const append = (chunk) => {
        fs.appendFile(logPath, chunk).catch(() => {});
      };
      child.stdout?.on?.('data', append);
      child.stderr?.on?.('data', append);
      child.on?.('close', async (code) => {
        job.status = code === 0 ? 'succeeded' : 'failed';
        job.exitCode = code;
        job.completedAt = this.now().toISOString();
        await fs.appendFile(logPath, `\n[${job.completedAt}] upgrade ${job.status} (exit ${code})\n`).catch(() => {});
        await this.writeJob(this.metadataPath, job).catch(() => {});
        await this.releaseLock().catch(() => {});
      });
      child.on?.('error', async (error) => {
        job.status = 'failed';
        job.error = error.message;
        job.completedAt = this.now().toISOString();
        await fs.appendFile(logPath, `\n[${job.completedAt}] upgrade failed: ${error.message}\n`).catch(() => {});
        await this.writeJob(this.metadataPath, job).catch(() => {});
        await this.releaseLock().catch(() => {});
      });
    } catch (error) {
      await lockHandle.close().catch(() => {});
      await this.releaseLock().catch(() => {});
      throw error;
    }

    await lockHandle.close().catch(() => {});
    return job;
  }

  async getClientContext() {
    if (!this.clientContextProvider) return {};
    try {
      const context = await this.clientContextProvider();
      return context && typeof context === 'object' ? context : {};
    } catch {
      return {};
    }
  }

  async acquireLock() {
    try {
      const handle = await fs.open(this.lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, lockedAt: this.now().toISOString() }));
      return handle;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      const currentJob = await this.getJobStatus({ recoverStale: true });
      if (!currentJob || currentJob.status !== 'running') {
        await this.releaseLock().catch(() => {});
        return this.acquireLock();
      }
      throw createUpdateError('update_already_running', '已有升级任务正在执行', 409);
    }
  }

  async releaseLock() {
    await fs.rm(this.lockPath, { force: true });
  }

  async getJobStatus(options = {}) {
    const recoverStale = options.recoverStale !== false;
    let job = this.job;
    if (!job) {
      try {
        const raw = await fs.readFile(this.metadataPath, 'utf8');
        job = JSON.parse(raw);
      } catch {
        return null;
      }
    }
    if (recoverStale && job?.status === 'running' && this.isStale(job)) {
      job = {
        ...job,
        status: 'failed',
        error: 'upgrade job marked stale after process restart or timeout',
        completedAt: this.now().toISOString()
      };
      this.job = job;
      await this.writeJob(this.metadataPath, job).catch(() => {});
      await this.releaseLock().catch(() => {});
    }
    return job;
  }

  isStale(job) {
    const startedAt = Date.parse(job.startedAt || '');
    if (!Number.isFinite(startedAt)) {
      return true;
    }
    return this.now().getTime() - startedAt > this.staleAfterMs;
  }

  async getLogs(limit = DEFAULT_LOG_LIMIT) {
    const job = await this.getJobStatus();
    if (!job?.logPath) {
      return { job, logs: '' };
    }
    try {
      const raw = await fs.readFile(job.logPath, 'utf8');
      return { job, logs: raw.slice(-Math.max(1, Number(limit) || DEFAULT_LOG_LIMIT)) };
    } catch {
      return { job, logs: '' };
    }
  }

  async writeJob(metadataPath, job) {
    await fs.writeFile(metadataPath, `${JSON.stringify(job, null, 2)}\n`);
  }
}

function appendClientContext(url, context = {}) {
  if (context.product) {
    url.searchParams.set('product', String(context.product));
  }
}

function buildClientContextHeaders(context = {}) {
  const headers = {};
  if (context.fingerprintVersion) headers['X-Search-Boss-Fingerprint-Version'] = String(context.fingerprintVersion);
  if (context.licenseValid !== undefined) headers['X-Search-Boss-License-Valid'] = context.licenseValid ? 'true' : 'false';
  if (context.licenseProof) headers['X-Search-Boss-License-Proof'] = String(context.licenseProof);
  return headers;
}

function buildUpdateEnvironment(manifest = {}) {
  const env = {};
  if (manifest.image) env.UPDATE_IMAGE_REF = String(manifest.image);
  if (manifest.imageDigest) env.UPDATE_IMAGE_DIGEST = String(manifest.imageDigest);
  return env;
}

module.exports = {
  UpdateService,
  assertSafeVersion,
  compareVersions,
  parseUpdateManifest,
  appendClientContext,
  buildClientContextHeaders,
  buildUpdateEnvironment
};
