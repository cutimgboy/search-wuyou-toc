const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const { LicenseService } = require('../src/services/license-service');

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

test('GET /api/license returns disabled status when license is not configured', async () => {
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

  const response = await request(app).get('/api/license');

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    valid: true,
    disabled: true,
    message: '未启用授权校验'
  });
});


test('GET /api/license/fingerprint exposes offline activation fingerprint', async () => {
  const app = createApp();

  const response = await request(app).get('/api/license/fingerprint');

  assert.equal(response.status, 200);
  assert.match(response.body.fingerprint, /^[0-9a-f]{64}$/);
});

test('POST /api/license/activate stores a pasted signed license and unlocks status', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-app-test-'));
  const licensePath = path.join(tmpDir, 'license', 'license.key');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const app = createApp({ services: { licenseService } });
  const license = LicenseService.generateLicense({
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
    .send({ activationCode: 'invalid-license' });

  assert.equal(response.status, 400);
  assert.equal(response.body.valid, false);
  assert.equal(response.body.error, 'license_decrypt_failed');
  assert.equal(fs.existsSync(licensePath), false);

  fs.rmSync(tmpDir, { recursive: true });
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
