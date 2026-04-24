const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { LicenseActivationClient } = require('../src/services/license-activation-client');
const { LicenseServerService } = require('../src/services/license-server-service');
const { LicenseService } = require('../src/services/license-service');

test('online activation uses request server URL and keeps signed license as the local trust primitive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-online-integration-'));
  const licensePath = path.join(tmpDir, 'license', 'license.key');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const licenseService = new LicenseService({ licensePath, publicKey });
  const license = LicenseService.generateLicense({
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

test('customer activation client can exchange a short code with the vendor server end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-online-e2e-'));
  const storePath = path.join(tmpDir, 'vendor', 'activation-codes.json');
  const licensePath = path.join(tmpDir, 'customer', 'license.key');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const vendorService = new LicenseServerService({ storePath, privateKey });
  const codeRecord = vendorService.createCode({
    customerName: 'e2e-corp',
    expiresAt: '2099-12-31',
    maxHrAccounts: 7,
    activationLimit: 1,
    features: 'online-activation'
  });
  const vendorServer = http.createServer(createApp({
    services: {
      licenseServerService: vendorService
    }
  }));

  try {
    await listen(vendorServer);
    const { port } = vendorServer.address();
    const licenseService = new LicenseService({ licensePath, publicKey });
    const customerApp = createApp({
      services: {
        licenseService,
        licenseActivationClient: new LicenseActivationClient({
          serverUrl: `http://127.0.0.1:${port}`,
          productVersion: 'e2e-test'
        })
      }
    });

    const response = await request(customerApp)
      .post('/api/license/activate')
      .send({ activationCode: codeRecord.code });

    assert.equal(response.status, 200);
    assert.equal(response.body.valid, true);
    assert.equal(response.body.activationMode, 'online');
    assert.equal(response.body.customer, 'e2e-corp');
    assert.equal(response.body.maxHrAccounts, 7);
    assert.equal(fs.existsSync(licensePath), true);

    const savedLicense = fs.readFileSync(licensePath, 'utf8').trim();
    const validation = licenseService.validate();
    assert.equal(savedLicense.split('.').length, 2);
    assert.equal(validation.valid, true);
    assert.equal(validation.customer, 'e2e-corp');

    const storedCode = vendorService.store.getCode(codeRecord.code);
    assert.equal(storedCode.activations.length, 1);
    assert.equal(storedCode.activations[0].fingerprint, licenseService.getFingerprint());
  } finally {
    await close(vendorServer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function close(server) {
  if (!server.listening) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}
