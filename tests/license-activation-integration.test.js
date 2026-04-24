const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { LicenseActivationClient } = require('../src/services/license-activation-client');
const { LicenseService } = require('../src/services/license-service');
const { generateTestLicense } = require('./helpers/license-signing');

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

test('online activation uses request server URL and keeps signed license as the local trust primitive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-online-integration-'));
  const licensePath = path.join(tmpDir, 'license', 'license.key');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const license = generateTestLicense({
    customerName: 'body-url-corp',
    fingerprint: licenseService.getFingerprint(),
    expiresAt: '2099-12-31T23:59:59Z',
    maxHrAccounts: 3,
    privateKey
  });
  const calls = [];
  const app = createApp({
    services: {
      licenseService,
      licenseActivationFetch: async (url, options) => {
        calls.push({ url, options });
        return {
          ok: true,
          status: 200,
          json: async () => ({ license, activationId: 'act_body_url' }),
          text: async () => ''
        };
      }
    },
    config: {
      licenseActivationServerUrl: 'https://env-license.example.com',
      productVersion: 'integration-test'
    }
  });

  try {
    const response = await request(app)
      .post('/api/license/activate')
      .send({
        activationCode: 'SB-ACT-BODY-URL',
        activationServerUrl: 'https://body-license.example.com/custom/activate?drop=1'
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.valid, true);
    assert.equal(response.body.activationMode, 'online');
    assert.equal(response.body.activation.activationId, 'act_body_url');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://body-license.example.com/custom/activate');
    assert.equal(fs.readFileSync(licensePath, 'utf8'), `${license}\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('online activation rejects unsigned server payloads without writing license.key', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-online-integration-'));
  const licensePath = path.join(tmpDir, 'license', 'license.key');
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const app = createApp({
    services: {
      licenseService,
      licenseActivationFetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ licenseKey: 'not-a-signed-license.payload' }),
        text: async () => ''
      })
    },
    config: {
      licenseActivationServerUrl: 'https://license.example.com'
    }
  });

  try {
    const response = await request(app)
      .post('/api/license/activate')
      .send({ activationCode: 'SB-ACT-UNSIGNED' });

    assert.equal(response.status, 400);
    assert.equal(response.body.valid, false);
    assert.equal(response.body.activationMode, 'online');
    assert.equal(response.body.error, 'license_decrypt_failed');
    assert.equal(fs.existsSync(licensePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
