const DEFAULT_ACTIVATION_PATH = '/api/license-server/activate';
const DEFAULT_TIMEOUT_MS = 10_000;

class LicenseActivationClient {
  constructor({
    serverUrl,
    requestImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    productVersion = 'unknown'
  } = {}) {
    this.serverUrl = normalizeActivationServerUrl(serverUrl);
    this.requestImpl = requestImpl;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.productVersion = productVersion || 'unknown';
  }

  async activate({ activationCode, fingerprint, fingerprintVersion, machineHints, productVersion, metadata } = {}) {
    const code = normalizeActivationCode(activationCode);
    if (!code) {
      return {
        ok: false,
        error: 'license_activation_code_required',
        message: '请输入授权码'
      };
    }

    if (!this.serverUrl) {
      return {
        ok: false,
        error: 'license_activation_server_required',
        message: '请输入在线激活服务器地址，或粘贴完整离线授权码'
      };
    }

    if (typeof this.requestImpl !== 'function') {
      return {
        ok: false,
        error: 'license_activation_fetch_unavailable',
        message: '当前运行环境不支持在线激活请求'
      };
    }

    const payload = {
      activationCode: code,
      fingerprint,
      product: 'search-boss',
      productVersion: productVersion || this.productVersion
    };

    if (Number.isInteger(Number(fingerprintVersion))) {
      payload.fingerprintVersion = Number(fingerprintVersion);
    }

    if (machineHints && typeof machineHints === 'object') {
      payload.machineHints = machineHints;
    }

    if (metadata && typeof metadata === 'object') {
      payload.metadata = metadata;
    }

    const fetchOptions = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'search-boss/license-activation'
      },
      body: JSON.stringify(payload)
    };

    if (this.timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOptions.signal = AbortSignal.timeout(this.timeoutMs);
    }

    let response;
    try {
      response = await this.requestImpl(this.serverUrl, fetchOptions);
    } catch (error) {
      return {
        ok: false,
        error: 'license_activation_request_failed',
        message: `在线激活请求失败: ${error.message}`
      };
    }

    let body = null;
    let text = '';
    try {
      body = await response.json();
    } catch (_) {
      text = await response.text().catch(() => '');
    }

    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: body?.error || 'license_activation_server_rejected',
        message: body?.message || `在线激活服务器拒绝请求 (${response.status})`,
        ...(body && { body }),
        ...(!body && text ? { bodyText: text.slice(0, 500) } : {})
      };
    }

    const license = normalizeActivationCode(
      body?.license
      || body?.licenseKey
      || body?.activationLicense
      || body?.data?.license
      || body?.data?.licenseKey
    );

    if (!license) {
      return {
        ok: false,
        status: response.status,
        error: 'license_activation_response_missing_license',
        message: '在线激活服务器响应中缺少授权文件内容',
        ...(body && { body })
      };
    }

    return {
      ok: true,
      status: response.status,
      license,
      activation: normalizeActivationMetadata(body)
    };
  }
}

function normalizeActivationServerUrl(value) {
  if (typeof value !== 'string') {
    return '';
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  let url;
  try {
    url = new URL(trimmed);
  } catch (_) {
    return '';
  }

  if (!/^https?:$/.test(url.protocol)) {
    return '';
  }

  if (!url.pathname || url.pathname === '/') {
    url.pathname = DEFAULT_ACTIVATION_PATH;
  } else {
    url.pathname = url.pathname.replace(/\/+$/, '');
  }
  url.search = '';
  url.hash = '';

  return url.toString();
}

function normalizeActivationCode(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isSignedLicenseInput(value) {
  const normalized = normalizeActivationCode(value);
  if (!normalized) {
    return false;
  }
  const parts = normalized.split('.');
  return parts.length === 2 && parts.every(Boolean);
}

function normalizeActivationMetadata(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }

  const metadata = {
    activationId: body.activationId || body.data?.activationId || null,
    customer: body.customer || body.data?.customer || null,
    expiresAt: body.expiresAt || body.data?.expiresAt || null,
    issuedAt: body.issuedAt || body.data?.issuedAt || null
  };

  return Object.values(metadata).some(Boolean) ? metadata : null;
}

module.exports = {
  LicenseActivationClient,
  isSignedLicenseInput,
  normalizeActivationServerUrl
};
