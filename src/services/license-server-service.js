const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { LicenseService } = require('./license-service');
const { LicenseServerStore, normalizeActivationCode } = require('./license-server-store');

const DEFAULT_ACTIVATION_LIMIT = 1;
const DEFAULT_LICENSE_DAYS = 365;

class LicenseServerService {
  constructor({ store, storePath, privateKey, privateKeyFile } = {}) {
    this.store = store || new LicenseServerStore({ storePath });
    this.privateKey = privateKey || readPrivateKey({ privateKeyFile });
  }

  createCode(input = {}) {
    const customerName = normalizeNonEmpty(input.customerName || input.customer);
    if (!customerName) {
      throw new Error('customer_required');
    }

    const code = normalizeActivationCode(input.code) || generateActivationCode();
    if (this.store.getCode(code)) {
      throw new Error('activation_code_already_exists');
    }

    const record = {
      code,
      customerName,
      expiresAt: normalizeExpiresAt(input.expiresAt || input.expires),
      maxHrAccounts: normalizeNonNegativeInteger(input.maxHrAccounts ?? input.maxHr, 0),
      features: normalizeFeatures(input.features),
      activationLimit: normalizePositiveInteger(input.activationLimit, DEFAULT_ACTIVATION_LIMIT),
      activations: [],
      revoked: input.revoked === true,
      bindFingerprint: input.bindFingerprint === true,
      metadata: input.metadata || {},
      createdAt: new Date().toISOString()
    };

    return this.store.saveCode(record);
  }

  listCodes() {
    return this.store.listCodes();
  }

  revokeCode(code, { reason } = {}) {
    const updated = this.store.updateCode(code, (record) => ({
      ...record,
      revoked: true,
      revokedAt: new Date().toISOString(),
      revokeReason: reason || null
    }));

    if (!updated) {
      return {
        ok: false,
        error: 'activation_code_not_found',
        message: '激活码不存在'
      };
    }

    return { ok: true, code: updated };
  }

  activate(input = {}) {
    const code = normalizeActivationCode(input.activationCode || input.code);
    const fingerprint = normalizeNonEmpty(input.fingerprint);

    if (!code) {
      return {
        ok: false,
        error: 'activation_code_required',
        message: '请输入激活码'
      };
    }

    if (!fingerprint) {
      return {
        ok: false,
        error: 'fingerprint_required',
        message: '缺少机器指纹'
      };
    }

    const record = this.store.getCode(code);
    if (!record) {
      return {
        ok: false,
        error: 'activation_code_not_found',
        message: '激活码不存在'
      };
    }

    if (record.revoked) {
      return {
        ok: false,
        error: 'activation_code_revoked',
        message: '激活码已吊销'
      };
    }

    const activations = Array.isArray(record.activations) ? record.activations : [];
    const existing = activations.find((activation) => activation.fingerprint === fingerprint);
    const activationLimit = normalizePositiveInteger(record.activationLimit, DEFAULT_ACTIVATION_LIMIT);

    if (!existing && activations.length >= activationLimit) {
      return {
        ok: false,
        error: 'activation_limit_reached',
        message: '激活次数已达上限',
        activationLimit
      };
    }

    const license = LicenseService.generateLicense({
      customerName: record.customerName,
      fingerprint,
      expiresAt: record.expiresAt,
      maxHrAccounts: record.maxHrAccounts || 0,
      features: record.features || [],
      privateKey: this.privateKey
    });

    const activatedAt = new Date().toISOString();
    const activation = existing
      ? {
          ...existing,
          lastActivatedAt: activatedAt,
          productVersion: input.productVersion || existing.productVersion || null,
          license
        }
      : {
          fingerprint,
          activatedAt,
          lastActivatedAt: activatedAt,
          productVersion: input.productVersion || null,
          instance: input.instance || null,
          license
        };

    const updated = this.store.updateCode(code, (current) => ({
      ...current,
      activations: existing
        ? activations.map((item) => (item.fingerprint === fingerprint ? activation : item))
        : activations.concat(activation)
    }));

    return {
      ok: true,
      license,
      licenseKey: license,
      activation: {
        code: updated.code,
        customerName: updated.customerName,
        fingerprint,
        expiresAt: updated.expiresAt,
        maxHrAccounts: updated.maxHrAccounts || 0,
        features: updated.features || [],
        activationCount: updated.activations.length,
        activationLimit: updated.activationLimit
      }
    };
  }
}

function generateActivationCode() {
  const raw = crypto.randomBytes(9).toString('hex').toUpperCase();
  return `SB-ACT-${raw.match(/.{1,6}/g).join('-')}`;
}

function readPrivateKey({ privateKey, privateKeyFile } = {}) {
  if (privateKey) return privateKey;

  const filePath = privateKeyFile || process.env.LICENSE_SERVER_PRIVATE_KEY_FILE || process.env.LICENSE_PRIVATE_KEY_FILE;
  if (filePath) {
    return fs.readFileSync(path.resolve(filePath), 'utf8');
  }

  if (process.env.LICENSE_SERVER_PRIVATE_KEY) {
    return process.env.LICENSE_SERVER_PRIVATE_KEY;
  }

  if (process.env.LICENSE_PRIVATE_KEY) {
    return process.env.LICENSE_PRIVATE_KEY;
  }

  throw new Error('license_server_private_key_missing');
}

function normalizeExpiresAt(value) {
  if (value) {
    const text = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      return `${text}T23:59:59Z`;
    }
    return text;
  }

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + DEFAULT_LICENSE_DAYS);
  return expiresAt.toISOString();
}

function normalizeFeatures(features) {
  if (Array.isArray(features)) {
    return features.map((feature) => String(feature).trim()).filter(Boolean);
  }

  if (typeof features === 'string') {
    return features.split(',').map((feature) => feature.trim()).filter(Boolean);
  }

  return [];
}

function normalizeNonEmpty(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizeNonNegativeInteger(value, defaultValue) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return defaultValue;
  return parsed;
}

function normalizePositiveInteger(value, defaultValue) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return defaultValue;
  return parsed;
}

module.exports = {
  LicenseServerService,
  generateActivationCode,
  readPrivateKey
};
