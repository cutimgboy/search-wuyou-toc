const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cliPath = path.resolve(__dirname, '../scripts/license-server-cli.js');

test('license-server-cli issues, lists, and activates codes with JSON output', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'license-server-cli-test-'));
  const storePath = path.join(tmpDir, 'activation-codes.json');
  const privateKeyPath = path.join(tmpDir, 'license-private.pem');
  const { privateKey } = crypto.generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  });
  fs.writeFileSync(privateKeyPath, privateKey);

  const issue = spawnSync(process.execPath, [
    cliPath,
    'issue',
    '--store', storePath,
    '--code', 'SB-ACT-CLI',
    '--customer', 'cli-corp',
    '--json'
  ], { encoding: 'utf8' });
  assert.equal(issue.status, 0, issue.stderr);
  assert.equal(JSON.parse(issue.stdout).code.code, 'SB-ACT-CLI');

  const list = spawnSync(process.execPath, [
    cliPath,
    'list',
    '--store', storePath,
    '--json'
  ], { encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.equal(JSON.parse(list.stdout).codes.length, 1);

  const activate = spawnSync(process.execPath, [
    cliPath,
    'activate',
    '--store', storePath,
    '--code', 'SB-ACT-CLI',
    '--fingerprint', 'd'.repeat(64),
    '--private-key-file', privateKeyPath,
    '--json'
  ], { encoding: 'utf8' });
  assert.equal(activate.status, 0, activate.stderr);
  assert.equal(JSON.parse(activate.stdout).ok, true);

  fs.rmSync(tmpDir, { recursive: true });
});
