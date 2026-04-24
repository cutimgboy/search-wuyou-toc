const fs = require('node:fs');
const path = require('node:path');

class LicenseServerStore {
  constructor({ storePath } = {}) {
    if (!storePath) {
      throw new Error('license_server_store_path_required');
    }

    this.storePath = storePath;
  }

  listCodes() {
    return Object.values(this._read().codes)
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  }

  getCode(code) {
    const normalized = normalizeActivationCode(code);
    if (!normalized) return null;
    return this._read().codes[normalized] || null;
  }

  saveCode(record) {
    const normalized = normalizeActivationCode(record?.code);
    if (!normalized) {
      throw new Error('activation_code_required');
    }

    const data = this._read();
    data.codes[normalized] = {
      ...record,
      code: normalized,
      updatedAt: new Date().toISOString()
    };
    this._write(data);
    return data.codes[normalized];
  }

  updateCode(code, updater) {
    const normalized = normalizeActivationCode(code);
    const data = this._read();
    const current = data.codes[normalized];
    if (!current) {
      return null;
    }

    const next = updater({ ...current }) || current;
    data.codes[normalized] = {
      ...next,
      code: normalized,
      updatedAt: new Date().toISOString()
    };
    this._write(data);
    return data.codes[normalized];
  }

  _read() {
    if (!fs.existsSync(this.storePath)) {
      return { version: 1, codes: {} };
    }

    const raw = fs.readFileSync(this.storePath, 'utf8').trim();
    if (!raw) {
      return { version: 1, codes: {} };
    }

    const parsed = JSON.parse(raw);
    const codes = parsed.codes && !Array.isArray(parsed.codes)
      ? parsed.codes
      : Object.fromEntries((parsed.codes || []).map((record) => [record.code, record]));

    return {
      version: 1,
      codes
    };
  }

  _write(data) {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmpPath = `${this.storePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, this.storePath);
  }
}

function normalizeActivationCode(code) {
  if (typeof code !== 'string') return '';
  return code.trim().toUpperCase();
}

module.exports = {
  LicenseServerStore,
  normalizeActivationCode
};
