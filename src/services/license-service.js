const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WARNING_DAYS = 30;
const CACHE_TTL_MS = 60_000;
const FINGERPRINT_VERSION = 2;
const VENDOR_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/Is2Sc1pwF09qI+As04neSwTYTBgxxQcK0g89QoSntU=
-----END PUBLIC KEY-----`;

class LicenseService {
  constructor({
    licensePath,
    installIdPath,
    publicKey = VENDOR_PUBLIC_KEY,
    machineIdProvider,
    installIdProvider,
    machineHintsProvider
  } = {}) {
    this.licensePath = licensePath
      || process.env.LICENSE_FILE
      || path.resolve(__dirname, '../../license/license.key');
    this.installIdPath = installIdPath || path.join(path.dirname(this.licensePath), 'install-id');
    this.publicKey = publicKey;
    this.machineIdProvider = machineIdProvider;
    this.installIdProvider = installIdProvider;
    this.machineHintsProvider = machineHintsProvider;
    this._cache = null;
    this._lastFileHash = null;
  }

  static getHardwareFingerprint() {
    return createFingerprintV2({
      installId: LicenseService.getOrCreateInstallId(),
      machineId: LicenseService.getStableMachineId()
    });
  }

  static getOrCreateInstallId(installIdPath = path.resolve(__dirname, '../../license/install-id')) {
    if (fs.existsSync(installIdPath)) {
      const existing = fs.readFileSync(installIdPath, 'utf8').trim();
      if (existing) return existing;
    }

    const installId = `ins_${crypto.randomBytes(16).toString('hex')}`;
    fs.mkdirSync(path.dirname(installIdPath), { recursive: true });
    fs.writeFileSync(installIdPath, `${installId}\n`, { mode: 0o600 });
    return installId;
  }

  static getStableMachineId() {
    const explicit = normalizeMachineId(process.env.SEARCH_BOSS_MACHINE_ID);
    if (explicit) return explicit;

    for (const filePath of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const value = normalizeMachineId(fs.readFileSync(filePath, 'utf8'));
        if (value) return value;
      } catch (_) {}
    }

    if (process.platform === 'darwin') {
      try {
        const output = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
          encoding: 'utf8',
          timeout: 2_000,
          stdio: ['ignore', 'pipe', 'ignore']
        });
        const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
        const value = normalizeMachineId(match?.[1]);
        if (value) return value;
      } catch (_) {}
    }

    return '';
  }

  static getMachineHints({ installId, machineId } = {}) {
    const cpus = os.cpus();
    const cpuModel = cpus.length > 0 ? cpus[0].model : 'unknown';
    const macs = collectMacs();
    return {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpuModel,
      totalMemory: os.totalmem(),
      installIdHash: installId ? sha256(installId) : '',
      machineIdHash: machineId ? sha256(machineId) : '',
      macsHash: macs.length ? sha256(macs.join(',')) : '',
      macCount: macs.length,
      fingerprintVersion: FINGERPRINT_VERSION
    };
  }

  validate() {
    const fileChanged = this._hasFileChanged();
    if (fileChanged) {
      this._cache = null;
    }

    if (this._cache && this._cache.checkedAt > Date.now() - CACHE_TTL_MS) {
      return this._cache.result;
    }

    const result = this._doValidate();
    this._cache = { result, checkedAt: Date.now() };
    return result;
  }

  reload() {
    this._cache = null;
    this._lastFileHash = null;
    return this.validate();
  }

  getFingerprint() {
    return this.getFingerprintInfo().fingerprint;
  }

  getLicenseProof() {
    const status = this.validate();
    if (!status.valid) return '';
    try {
      return fs.readFileSync(this.licensePath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  getFingerprintInfo() {
    const installId = this.installIdProvider
      ? this.installIdProvider()
      : LicenseService.getOrCreateInstallId(this.installIdPath);
    const machineId = this.machineIdProvider
      ? this.machineIdProvider()
      : LicenseService.getStableMachineId();
    const fingerprint = createFingerprintV2({ installId, machineId });
    const machineHints = this.machineHintsProvider
      ? this.machineHintsProvider({ installId, machineId, fingerprint })
      : LicenseService.getMachineHints({ installId, machineId });

    return {
      fingerprint,
      fingerprintVersion: FINGERPRINT_VERSION,
      machineHints
    };
  }

  installActivationCode(activationCode) {
    const normalized = normalizeLicenseInput(activationCode);
    if (!normalized) {
      return {
        valid: false,
        error: 'license_activation_code_required',
        message: '请输入授权码'
      };
    }

    const validation = this.validateLicenseString(normalized);
    if (!validation.valid) {
      return validation;
    }

    try {
      fs.mkdirSync(path.dirname(this.licensePath), { recursive: true });
      fs.writeFileSync(this.licensePath, `${normalized}\n`, { mode: 0o600 });
    } catch (err) {
      return {
        valid: false,
        error: 'license_store_failed',
        message: `授权文件保存失败: ${err.message}`
      };
    }

    return this.reload();
  }

  validateLicenseString(licenseStr) {
    try {
      const payload = decodeAndVerifyLicense(licenseStr, this.publicKey);
      return this._validatePayload(payload);
    } catch (err) {
      return { valid: false, error: 'license_decrypt_failed', message: `授权文件校验失败: ${err.message}` };
    }
  }

  _hasFileChanged() {
    try {
      if (!fs.existsSync(this.licensePath)) return this._lastFileHash !== null;
      const content = fs.readFileSync(this.licensePath, 'utf8');
      const hash = sha256(content);
      if (this._lastFileHash === null) {
        this._lastFileHash = hash;
        return false;
      }
      if (hash !== this._lastFileHash) {
        this._lastFileHash = hash;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  _doValidate() {
    if (!fs.existsSync(this.licensePath)) {
      return { valid: false, error: 'license_file_not_found', message: '未找到授权文件' };
    }

    try {
      const content = fs.readFileSync(this.licensePath, 'utf8');
      return this.validateLicenseString(content);
    } catch (err) {
      return { valid: false, error: 'license_decrypt_failed', message: `授权文件校验失败: ${err.message}` };
    }
  }

  _validatePayload(payload) {
    const fingerprintVersion = Number(payload.fingerprintVersion);
    if (Number(payload.v) !== FINGERPRINT_VERSION || fingerprintVersion !== FINGERPRINT_VERSION) {
      return {
        valid: false,
        error: 'license_version_unsupported',
        message: '授权文件版本不受支持，请使用 v2 授权重新激活',
        expected: FINGERPRINT_VERSION,
        actual: Number(payload.v || payload.fingerprintVersion || 0)
      };
    }

    if (payload.fingerprint && payload.fingerprint !== '*') {
      const currentFingerprint = this.getFingerprint();
      if (payload.fingerprint !== currentFingerprint) {
        return {
          valid: false,
          error: 'license_fingerprint_mismatch',
          message: '授权文件与当前机器不匹配',
          expected: payload.fingerprint,
          actual: currentFingerprint,
          fingerprintVersion
        };
      }
    }

    if (payload.expiresAt) {
      const expires = new Date(payload.expiresAt);
      const now = new Date();

      if (expires < now) {
        return {
          valid: false,
          error: 'license_expired',
          message: `授权已过期 (${payload.expiresAt})`,
          expiresAt: payload.expiresAt
        };
      }

      const daysRemaining = Math.ceil((expires - now) / (1000 * 60 * 60 * 24));
      const warning = daysRemaining <= WARNING_DAYS
        ? { expiresSoon: true, daysRemaining, message: `授权将在 ${daysRemaining} 天后到期` }
        : null;

      return {
        valid: true,
        customer: payload.customer,
        expiresAt: payload.expiresAt,
        maxHrAccounts: payload.maxHrAccounts || 0,
        features: payload.features || [],
        issuedAt: payload.issuedAt,
        fingerprintVersion: FINGERPRINT_VERSION,
        daysRemaining,
        ...(warning && { warning })
      };
    }

    return {
      valid: true,
      customer: payload.customer,
      expiresAt: payload.expiresAt,
      maxHrAccounts: payload.maxHrAccounts || 0,
      features: payload.features || [],
      issuedAt: payload.issuedAt,
      fingerprintVersion: FINGERPRINT_VERSION
    };
  }
}

async function getHrAccountLicenseStatus({ pool, license }) {
  const limit = Number(license?.maxHrAccounts || 0);

  if (!license?.valid || !Number.isFinite(limit) || limit <= 0) {
    return { allowed: true, limit: 0, activeCount: null };
  }

  const result = await pool.query(
    "select count(*) from hr_accounts where status = 'active'"
  );
  const activeCount = Number(result.rows[0]?.count || 0);

  if (activeCount >= limit) {
    return {
      allowed: false,
      error: 'license_hr_account_limit_reached',
      message: `授权允许的 HR 账号数量已达上限（${limit}个）`,
      limit,
      activeCount
    };
  }

  return {
    allowed: true,
    limit,
    activeCount
  };
}

function licenseMiddleware(licenseService) {
  return (req, res, next) => {
    const ext = req.path.split('.').pop();
    if (req.path === '/health'
      || req.path === '/'
      || req.path === '/index.html'
      || req.path.startsWith('/api/auth/')
      || req.path === '/api/license'
      || req.path === '/api/license/fingerprint'
      || req.path === '/api/license/reload'
      || req.path === '/api/license/activate'
      || req.path.startsWith('/api/setup/')
      || req.path.startsWith('/api/toc/')
      || req.path === '/setup.html'
      || req.path === '/login.html'
      || ['css', 'js', 'png', 'jpg', 'svg', 'ico', 'woff', 'woff2'].includes(ext)) {
      return next();
    }

    const result = licenseService.validate();
    if (!result.valid) {
      return res.status(403).json({
        error: result.error,
        message: result.message
      });
    }

    if (result.warning) {
      res.set('X-License-Warning', result.warning.message);
      res.set('X-License-Days-Remaining', String(result.daysRemaining));
    }

    req.license = result;
    next();
  };
}

function collectMacs() {
  const interfaces = os.networkInterfaces();
  const macs = [];
  for (const iface of Object.values(interfaces)) {
    for (const info of iface) {
      if (!info.internal && info.mac && info.mac !== '00:00:00:00:00:00') {
        macs.push(info.mac);
      }
    }
  }
  macs.sort();
  return macs;
}

function createFingerprintV2({ installId, machineId }) {
  return sha256(`search-boss:v2:${installId || ''}:${machineId || ''}`);
}

function normalizeMachineId(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, '');
}

function normalizeLicenseInput(licenseStr) {
  if (typeof licenseStr !== 'string') {
    return '';
  }
  return licenseStr.trim();
}

function decodeAndVerifyLicense(licenseStr, publicKey) {
  const parts = normalizeLicenseInput(licenseStr).split('.');
  if (parts.length !== 2) {
    throw new Error('license_format_invalid');
  }

  const [encodedPayload, encodedSignature] = parts;
  const signature = decodeBase64Url(encodedSignature);
  const verified = crypto.verify(
    null,
    Buffer.from(encodedPayload),
    publicKey,
    signature
  );

  if (!verified) {
    throw new Error('license_signature_invalid');
  }

  return JSON.parse(decodeBase64Url(encodedPayload).toString('utf8'));
}

function encodeBase64Url(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  return buffer.toString('base64url');
}

function decodeBase64Url(value) {
  return Buffer.from(value, 'base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

module.exports = {
  LicenseService,
  VENDOR_PUBLIC_KEY,
  FINGERPRINT_VERSION,
  getHrAccountLicenseStatus,
  licenseMiddleware
};
