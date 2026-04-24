const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const { LicenseService } = require('../src/services/license-service');
const { LicenseServerService } = require('../src/services/license-server-service');

test('license server admin API issues codes and public API activates them', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-server-api-test-'));
  const storePath = path.join(tmpDir, 'activation-codes.json');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const licenseServerService = new LicenseServerService({ storePath, privateKey });
  const app = createApp({
    services: {
      licenseServerService,
      licenseServerAdminToken: 'admin-token'
    }
  });

  const denied = await request(app)
    .post('/api/license-server/codes')
    .send({ customerName: 'api-corp' });
  assert.equal(denied.status, 401);

  const issueResponse = await request(app)
    .post('/api/license-server/codes')
    .set('Authorization', 'Bearer admin-token')
    .send({
      code: 'SB-ACT-API',
      customerName: 'api-corp',
      expiresAt: '2099-12-31',
      maxHrAccounts: 8
    });
  assert.equal(issueResponse.status, 201);
  assert.equal(issueResponse.body.code.code, 'SB-ACT-API');

  const activationResponse = await request(app)
    .post('/api/license-server/activate')
    .send({
      activationCode: 'SB-ACT-API',
      fingerprint: 'c'.repeat(64),
      productVersion: '1.0.0'
    });
  assert.equal(activationResponse.status, 200);
  assert.equal(activationResponse.body.ok, true);
  assert.equal(activationResponse.body.license, activationResponse.body.licenseKey);

  const validator = new LicenseService({ licensePath: path.join(tmpDir, 'license.key'), publicKey });
  const validation = validator.validateLicenseString(activationResponse.body.license);
  assert.equal(validation.valid, false);
  assert.equal(validation.error, 'license_fingerprint_mismatch');
  assert.equal(validation.expected, 'c'.repeat(64));

  fs.rmSync(tmpDir, { recursive: true });
});

test('license server routes are disabled unless a vendor service is configured', async () => {
  const app = createApp();

  const response = await request(app)
    .post('/api/license-server/activate')
    .send({ activationCode: 'SB-ACT-NONE', fingerprint: 'a'.repeat(64) });

  assert.equal(response.status, 404);
});
