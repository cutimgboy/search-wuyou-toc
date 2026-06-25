const express = require('express');
const {
  LicenseActivationClient,
  isSignedLicenseInput
} = require('../services/license-activation-client');
const packageJson = require('../../package.json');
const { createAdminGuards } = require('./_shared/admin-guards');

// license 组(/api/license)。免鉴权前置:挂载在 createTocAccessGate 之前。
// 桌面版默认无登录态；若上游测试/集成注入 req.user，则只允许 system_admin 管理授权。
function createLicenseRouter(deps = {}) {
  const { services, config, licenseService } = deps;
  const router = express.Router();

  const { canManageLicense } = createAdminGuards();

  router.get('/', (_req, res) => {
    const result = licenseService.validate();
    res.json(result);
  });

  router.get('/fingerprint', async (req, res) => {
    if (!(await canManageLicense(req, res))) return;
    res.json(licenseService.getFingerprintInfo());
  });

  router.post('/reload', async (req, res) => {
    if (!(await canManageLicense(req, res))) return;
    const result = licenseService.reload();
    res.json(result);
  });

  router.post('/activate', async (req, res) => {
    if (!(await canManageLicense(req, res))) return;

    const activationCode = req.body?.activationCode
      || req.body?.license
      || req.body?.licenseKey
      || req.body?.code;

    if (isSignedLicenseInput(activationCode)) {
      const result = licenseService.installActivationCode(activationCode);
      return res.status(result.valid ? 200 : 400).json({
        ...result,
        activationMode: 'offline'
      });
    }

    const activationServerUrl = req.body?.activationServerUrl
      || req.body?.activationUrl
      || req.body?.serverUrl
      || config.licenseActivationServerUrl;
    const activationClient = services.licenseActivationClient || new LicenseActivationClient({
      serverUrl: activationServerUrl,
      requestImpl: services.licenseActivationFetch,
      productVersion: config.productVersion || packageJson.version
    });

    const fingerprintInfo = licenseService.getFingerprintInfo();
    const activationResult = await activationClient.activate({
      activationCode,
      fingerprint: fingerprintInfo.fingerprint,
      fingerprintVersion: fingerprintInfo.fingerprintVersion,
      machineHints: fingerprintInfo.machineHints,
      productVersion: config.productVersion || packageJson.version,
      metadata: req.body?.metadata
    });

    if (!activationResult.ok) {
      const status = activationResult.status && activationResult.status >= 400 && activationResult.status < 500
        ? activationResult.status
        : 400;
      return res.status(status).json({
        valid: false,
        ...activationResult
      });
    }

    const result = licenseService.installActivationCode(activationResult.license);
    return res.status(result.valid ? 200 : 400).json({
      ...result,
      activationMode: 'online',
      activation: activationResult.activation
    });
  });

  return router;
}

module.exports = createLicenseRouter;
