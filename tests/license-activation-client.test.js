const test = require('node:test');
const assert = require('node:assert/strict');

const {
  LicenseActivationClient,
  isSignedLicenseInput,
  normalizeActivationServerUrl
} = require('../src/services/license-activation-client');

test('normalizeActivationServerUrl defaults to the vendor activation endpoint', () => {
  assert.equal(
    normalizeActivationServerUrl(' https://license.example.com/ '),
    'https://license.example.com/api/license-server/activate'
  );
  assert.equal(
    normalizeActivationServerUrl('https://license.example.com/custom/activate?token=hidden'),
    'https://license.example.com/custom/activate'
  );
  assert.equal(normalizeActivationServerUrl('ftp://license.example.com'), '');
  assert.equal(normalizeActivationServerUrl('not a url'), '');
});

test('isSignedLicenseInput only treats two-part tokens as offline signed licenses', () => {
  assert.equal(isSignedLicenseInput('payload.signature'), true);
  assert.equal(isSignedLicenseInput('SB-ACT-123456'), false);
  assert.equal(isSignedLicenseInput('a.b.c'), false);
  assert.equal(isSignedLicenseInput(''), false);
});

test('LicenseActivationClient posts activation request and returns accepted license aliases', async () => {
  const calls = [];
  const client = new LicenseActivationClient({
    serverUrl: 'https://license.example.com',
    productVersion: '1.2.3',
    requestImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          activationLicense: 'signed.payload',
          activationId: 'act_123',
          expiresAt: '2099-12-31T23:59:59Z'
        }),
        text: async () => ''
      };
    }
  });

  const result = await client.activate({
    activationCode: ' SB-ACT-123 ',
    fingerprint: 'fp-123',
    fingerprintVersion: 2,
    machineHints: { hostname: 'customer-host', installIdHash: 'i'.repeat(64) },
    metadata: { node: 'customer-node-1' }
  });

  assert.equal(result.ok, true);
  assert.equal(result.license, 'signed.payload');
  assert.deepEqual(result.activation, {
    activationId: 'act_123',
    customer: null,
    expiresAt: '2099-12-31T23:59:59Z',
    issuedAt: null
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://license.example.com/api/license-server/activate');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, {
    activationCode: 'SB-ACT-123',
    fingerprint: 'fp-123',
    product: 'search-boss',
    productVersion: '1.2.3',
    fingerprintVersion: 2,
    machineHints: { hostname: 'customer-host', installIdHash: 'i'.repeat(64) },
    metadata: { node: 'customer-node-1' }
  });
});

test('LicenseActivationClient fails cleanly when server URL or response license is missing', async () => {
  const missingServer = new LicenseActivationClient({ serverUrl: '' });
  const missingServerResult = await missingServer.activate({ activationCode: 'SB-ACT-123' });
  assert.equal(missingServerResult.ok, false);
  assert.equal(missingServerResult.error, 'license_activation_server_required');

  const missingLicense = new LicenseActivationClient({
    serverUrl: 'https://license.example.com',
    requestImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ activationId: 'act_without_license' }),
      text: async () => ''
    })
  });
  const missingLicenseResult = await missingLicense.activate({ activationCode: 'SB-ACT-123' });
  assert.equal(missingLicenseResult.ok, false);
  assert.equal(missingLicenseResult.error, 'license_activation_response_missing_license');
});

test('LicenseActivationClient preserves server-side rejection details', async () => {
  const client = new LicenseActivationClient({
    serverUrl: 'https://license.example.com',
    requestImpl: async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: 'license_activation_code_used',
        message: '激活码已使用'
      }),
      text: async () => ''
    })
  });

  const result = await client.activate({ activationCode: 'SB-ACT-USED' });

  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.error, 'license_activation_code_used');
  assert.equal(result.message, '激活码已使用');
});
