const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { createApp } = require('../src/app');
const { LicenseService } = require('../src/services/license-service');
const { generateTestLicense } = require('./helpers/license-signing');


function createValidLicenseService() {
  return {
    validate() {
      return {
        valid: true,
        customer: 'test-customer',
        expiresAt: '2099-12-31T23:59:59Z',
        maxHrAccounts: 0,
        features: []
      };
    },
    reload() {
      return this.validate();
    },
    getFingerprint() {
      return '0'.repeat(64);
    },
    installActivationCode() {
      return this.validate();
    }
  };
}

function createLicensedApp(options = {}) {
  const services = options.services || {};
  return createApp({
    ...options,
    services: {
      licenseService: createValidLicenseService(),
      ...services
    }
  });
}

function generateSignedLicense({
  customerName,
  fingerprint,
  expiresAt,
  maxHrAccounts = 0,
  features = [],
  privateKey
}) {
  const payload = {
    v: 1,
    customer: customerName,
    fingerprint,
    expiresAt,
    maxHrAccounts,
    features,
    issuedAt: new Date().toISOString()
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.sign(null, Buffer.from(encodedPayload), privateKey);
  return `${encodedPayload}.${signature.toString('base64url')}`;
}

test('GET /health returns ok payload', async () => {
  const app = createApp({
    services: {
      dashboard: {
        async getSummary() {
          return {
            kpis: {},
            queues: {},
            health: {}
          };
        }
      }
    }
  });

  const response = await request(app).get('/health');

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    status: 'ok'
  });
});

test('GET /api/license reports missing license instead of disabling validation when LICENSE_FILE is absent', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-missing-'));
  const licensePath = path.join(tmpDir, 'license', 'missing.key');
  const app = createApp({ config: { licenseFile: licensePath } });

  const response = await request(app).get('/api/license');

  assert.equal(response.status, 200);
  assert.equal(response.body.valid, false);
  assert.equal(response.body.error, 'license_file_not_found');

  const apiResponse = await request(app).get('/api/jobs');
  assert.equal(apiResponse.status, 403);
  assert.equal(apiResponse.body.error, 'license_file_not_found');

  fs.rmSync(tmpDir, { recursive: true });
});


test('GET /api/license/fingerprint exposes offline activation fingerprint', async () => {
  const app = createApp();

  const response = await request(app).get('/api/license/fingerprint');

  assert.equal(response.status, 200);
  assert.match(response.body.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(response.body.fingerprintVersion, 2);
  assert.equal(response.body.machineHints.fingerprintVersion, 2);
  assert.match(response.body.machineHints.installIdHash, /^[0-9a-f]{64}$/);
});

test('POST /api/license/activate stores a pasted signed license and unlocks status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-test-'));
  const licensePath = path.join(tmpDir, 'license', 'license.key');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const app = createApp({ services: { licenseService } });
  const license = generateTestLicense({
    customerName: 'activated-app-corp',
    fingerprint: '*',
    expiresAt: '2099-12-31T23:59:59Z',
    maxHrAccounts: 4,
    privateKey
  });

  const activateResponse = await request(app)
    .post('/api/license/activate')
    .send({ activationCode: `\n${license}\n` });

  assert.equal(activateResponse.status, 200);
  assert.equal(activateResponse.body.valid, true);
  assert.equal(activateResponse.body.customer, 'activated-app-corp');
  assert.equal(fs.readFileSync(licensePath, 'utf8'), `${license}\n`);

  const statusResponse = await request(app).get('/api/license');
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.valid, true);
  assert.equal(statusResponse.body.customer, 'activated-app-corp');

  fs.rmSync(tmpDir, { recursive: true });
});

test('POST /api/license/activate rejects invalid pasted license without storing it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-test-'));
  const licensePath = path.join(tmpDir, 'license.key');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const app = createApp({ services: { licenseService } });

  const response = await request(app)
    .post('/api/license/activate')
    .send({ activationCode: 'invalid.payload' });

  assert.equal(response.status, 400);
  assert.equal(response.body.valid, false);
  assert.equal(response.body.error, 'license_decrypt_failed');
  assert.equal(fs.existsSync(licensePath), false);

  fs.rmSync(tmpDir, { recursive: true });
});

test('POST /api/license/activate exchanges a short online code and stores returned signed license', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-test-'));
  const licensePath = path.join(tmpDir, 'license', 'license.key');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const license = generateTestLicense({
    customerName: 'online-activated-corp',
    fingerprint: licenseService.getFingerprint(),
    fingerprintVersion: 2,
    expiresAt: '2099-12-31T23:59:59Z',
    maxHrAccounts: 9,
    privateKey
  });
  const fetchCalls = [];
  const app = createApp({
    services: {
      licenseService,
      licenseActivationFetch: async (url, options) => {
        fetchCalls.push({ url, options });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            licenseKey: license,
            activationId: 'act_001',
            customer: 'online-activated-corp'
          }),
          text: async () => ''
        };
      }
    },
    config: {
      licenseActivationServerUrl: 'https://license.example.com',
      productVersion: '1.0.0-test'
    }
  });

  const activateResponse = await request(app)
    .post('/api/license/activate')
    .send({ activationCode: 'SB-ACT-123456' });

  assert.equal(activateResponse.status, 200);
  assert.equal(activateResponse.body.valid, true);
  assert.equal(activateResponse.body.activationMode, 'online');
  assert.equal(activateResponse.body.customer, 'online-activated-corp');
  assert.equal(activateResponse.body.activation.activationId, 'act_001');
  assert.equal(fs.readFileSync(licensePath, 'utf8'), `${license}\n`);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://license.example.com/api/license-server/activate');
  const requestBody = JSON.parse(fetchCalls[0].options.body);
  assert.equal(requestBody.activationCode, 'SB-ACT-123456');
  assert.equal(requestBody.fingerprint, licenseService.getFingerprint());
  assert.equal(requestBody.fingerprintVersion, 2);
  assert.equal(requestBody.machineHints.fingerprintVersion, 2);
  assert.match(requestBody.machineHints.installIdHash, /^[0-9a-f]{64}$/);
  assert.equal(requestBody.product, 'search-boss');
  assert.equal(requestBody.productVersion, '1.0.0-test');

  const statusResponse = await request(app).get('/api/license');
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.valid, true);
  assert.equal(statusResponse.body.customer, 'online-activated-corp');

  fs.rmSync(tmpDir, { recursive: true });
});

test('POST /api/license/activate requires an activation server for short online codes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-test-'));
  const licensePath = path.join(tmpDir, 'license.key');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const app = createApp({ services: { licenseService } });

  const response = await request(app)
    .post('/api/license/activate')
    .send({ activationCode: 'SB-ACT-NO-SERVER' });

  assert.equal(response.status, 400);
  assert.equal(response.body.valid, false);
  assert.equal(response.body.error, 'license_activation_server_required');
  assert.equal(fs.existsSync(licensePath), false);

  fs.rmSync(tmpDir, { recursive: true });
});


test('license management endpoints require system_admin when authenticated as non-system role', async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 3, role: 'hr' };
    next();
  });
  app.use(createLicensedApp());

  const fingerprintResponse = await request(app).get('/api/license/fingerprint');
  assert.equal(fingerprintResponse.status, 403);

  const reloadResponse = await request(app).post('/api/license/reload');
  assert.equal(reloadResponse.status, 403);

  const activateResponse = await request(app)
    .post('/api/license/activate')
    .send({ activationCode: 'SB-ACT-HR-DENIED' });
  assert.equal(activateResponse.status, 403);
});

test('customer app does not expose vendor license-server APIs', async () => {
  const app = createLicensedApp();

  const activateResponse = await request(app)
    .post('/api/license-server/activate')
    .send({ activationCode: 'SB-ACT-SHOULD-NOT-EXIST' });
  const listResponse = await request(app)
    .get('/api/license-server/codes')
    .set('Authorization', 'Bearer vendor-admin-token');
  const issueResponse = await request(app)
    .post('/api/license-server/codes')
    .set('Authorization', 'Bearer vendor-admin-token')
    .send({ customerName: 'customer' });

  assert.equal(activateResponse.status, 404);
  assert.equal(listResponse.status, 404);
  assert.equal(issueResponse.status, 404);
});

test('license middleware leaves app shell reachable for post-install activation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-test-'));
  const licensePath = path.join(tmpDir, 'missing-license.key');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const app = createApp({ services: { licenseService } });

  const indexResponse = await request(app).get('/index.html');
  assert.equal(indexResponse.status, 200);
  assert.match(indexResponse.text, /BOSS 寻源管理系统/);

  const apiResponse = await request(app).get('/api/jobs');
  assert.equal(apiResponse.status, 403);
  assert.equal(apiResponse.body.error, 'license_file_not_found');

  fs.rmSync(tmpDir, { recursive: true });
});

test('system admin can inspect, check and start page online upgrades', async () => {
  const calls = [];
  const updateService = {
    async getStatus() {
      calls.push('status');
      return {
        currentVersion: '1.0.0',
        channel: 'stable',
        updateCheckUrlConfigured: true,
        selfUpgradeEnabled: true,
        latest: { version: '1.1.0', updateAvailable: true },
        job: null
      };
    },
    async checkForUpdate() {
      calls.push('check');
      return { version: '1.1.0', updateAvailable: true, changelog: 'fixes' };
    },
    async startOnlineUpgrade(version) {
      calls.push(`start:${version}`);
      return { id: 'update-1', status: 'running', targetVersion: version };
    },
    async getLogs() {
      calls.push('logs');
      return { logs: 'upgrade log' };
    }
  };
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 1, role: 'system_admin' };
    next();
  });
  app.use(createLicensedApp({ services: { updateService } }));

  const statusResponse = await request(app).get('/api/admin/system/upgrade/status');
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.currentVersion, '1.0.0');

  const checkResponse = await request(app).post('/api/admin/system/upgrade/check');
  assert.equal(checkResponse.status, 200);
  assert.equal(checkResponse.body.version, '1.1.0');

  const startResponse = await request(app)
    .post('/api/admin/system/upgrade/start')
    .set('X-Search-Boss-Upgrade-Intent', 'confirm-online-upgrade')
    .send({ version: '1.1.0' });
  assert.equal(startResponse.status, 202);
  assert.equal(startResponse.body.status, 'running');

  const logsResponse = await request(app).get('/api/admin/system/upgrade/logs');
  assert.equal(logsResponse.status, 200);
  assert.equal(logsResponse.body.logs, 'upgrade log');
  assert.deepEqual(calls, ['status', 'check', 'start:1.1.0', 'logs']);
});

test('page online upgrade endpoints require system_admin', async () => {
  const updateService = {
    async getStatus() {
      return {};
    }
  };
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 2, role: 'dept_admin' };
    next();
  });
  app.use(createLicensedApp({ services: { updateService } }));

  const response = await request(app).get('/api/admin/system/upgrade/status');

  assert.equal(response.status, 403);
});

test('page online upgrade start requires explicit confirmation header', async () => {
  const updateService = {
    async startOnlineUpgrade() {
      throw new Error('should_not_start');
    }
  };
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 1, role: 'system_admin' };
    next();
  });
  app.use(createLicensedApp({ services: { updateService } }));

  const response = await request(app)
    .post('/api/admin/system/upgrade/start')
    .send({ version: '1.1.0' });

  assert.equal(response.status, 403);
  assert.equal(response.body.error, 'upgrade_confirmation_required');
});

test('page online upgrade start rejects cross-origin confirmation requests', async () => {
  const updateService = {
    async startOnlineUpgrade() {
      throw new Error('should_not_start');
    }
  };
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 1, role: 'system_admin' };
    next();
  });
  app.use(createLicensedApp({ services: { updateService } }));

  const response = await request(app)
    .post('/api/admin/system/upgrade/start')
    .set('Host', 'search-boss.local')
    .set('Origin', 'https://evil.example.com')
    .set('X-Search-Boss-Upgrade-Intent', 'confirm-online-upgrade')
    .send({ version: '1.1.0' });

  assert.equal(response.status, 403);
  assert.equal(response.body.error, 'upgrade_origin_mismatch');
});
