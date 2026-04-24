const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LicenseService } = require('../src/services/license-service');
const { LicenseServerService, generateActivationCode } = require('../src/services/license-server-service');

function createTempService() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-server-test-'));
  const storePath = path.join(tmpDir, 'activation-codes.json');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const service = new LicenseServerService({ storePath, privateKey });
  return { tmpDir, storePath, publicKey, service };
}

test('generateActivationCode creates short vendor-prefixed codes', () => {
  assert.match(generateActivationCode(), /^SB-ACT-[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/);
});

test('vendor service issues a code and activates it into a locally valid signed license', () => {
  const { tmpDir, storePath, publicKey, service } = createTempService();

  const record = service.createCode({
    code: 'sb-act-demo',
    customerName: 'online-corp',
    expiresAt: '2099-12-31',
    maxHrAccounts: 6,
    features: 'source,followup',
    activationLimit: 2
  });
  assert.equal(record.code, 'SB-ACT-DEMO');
  assert.equal(record.customerName, 'online-corp');
  assert.equal(record.expiresAt, '2099-12-31T23:59:59Z');
  assert.deepEqual(record.features, ['source', 'followup']);

  const result = service.activate({
    activationCode: 'sb-act-demo',
    fingerprint: LicenseService.getHardwareFingerprint(),
    productVersion: '1.0.0'
  });

  assert.equal(result.ok, true);
  assert.equal(result.activation.activationCount, 1);
  const validator = new LicenseService({ licensePath: path.join(tmpDir, 'license.key'), publicKey });
  const validation = validator.validateLicenseString(result.license);
  assert.equal(validation.valid, true);
  assert.equal(validation.customer, 'online-corp');
  assert.equal(validation.maxHrAccounts, 6);

  const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(persisted.codes['SB-ACT-DEMO'].activations.length, 1);

  fs.rmSync(tmpDir, { recursive: true });
});

test('vendor service enforces activation limits but allows idempotent same fingerprint', () => {
  const { tmpDir, service } = createTempService();

  service.createCode({
    code: 'SB-ACT-ONE',
    customerName: 'single-seat',
    expiresAt: '2099-12-31T23:59:59Z',
    activationLimit: 1
  });

  assert.equal(service.activate({ activationCode: 'SB-ACT-ONE', fingerprint: 'a'.repeat(64) }).ok, true);
  assert.equal(service.activate({ activationCode: 'SB-ACT-ONE', fingerprint: 'a'.repeat(64) }).ok, true);

  const blocked = service.activate({ activationCode: 'SB-ACT-ONE', fingerprint: 'b'.repeat(64) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'activation_limit_reached');

  fs.rmSync(tmpDir, { recursive: true });
});

test('vendor service rejects missing and revoked activation codes', () => {
  const { tmpDir, service } = createTempService();

  assert.equal(
    service.activate({ activationCode: 'SB-ACT-MISSING', fingerprint: 'a'.repeat(64) }).error,
    'activation_code_not_found'
  );

  service.createCode({ code: 'SB-ACT-REVOKE', customerName: 'revoked-corp' });
  assert.equal(service.revokeCode('SB-ACT-REVOKE', { reason: 'refund' }).ok, true);

  const result = service.activate({ activationCode: 'SB-ACT-REVOKE', fingerprint: 'a'.repeat(64) });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'activation_code_revoked');

  fs.rmSync(tmpDir, { recursive: true });
});
