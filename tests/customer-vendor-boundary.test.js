const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const exists = (file) => fs.existsSync(path.join(root, file));

test('customer repo has no vendor license-server source, admin API, or signing CLI', () => {
  assert.equal(exists(path.join('src', 'services', 'license-server-service.js')), false);
  assert.equal(exists(path.join('src', 'services', 'license-server-store.js')), false);
  assert.equal(exists(path.join('scripts', 'license-server-cli.js')), false);
  assert.equal(exists(path.join('scripts', 'generate-license.js')), false);

  const app = read(path.join('src', 'app.js'));
  const config = read(path.join('src', 'config.js'));
  const licenseService = read(path.join('src', 'services', 'license-service.js'));

  assert.doesNotMatch(app, /licenseServer|LicenseServer|LICENSE_SERVER/);
  assert.doesNotMatch(app, /\/api\/license-server\//);
  assert.doesNotMatch(config, /licenseServer|LICENSE_SERVER/);
  assert.doesNotMatch(licenseService, /generateLicense|privateKey|crypto\.sign/);
});

test('customer env and compose templates omit vendor license-server configuration', () => {
  for (const file of ['.env.template', 'docker-compose.yml', 'install.sh', 'deliver.sh']) {
    const content = read(file);
    assert.doesNotMatch(content, /LICENSE_SERVER_/);
    assert.doesNotMatch(content, /LICENSE_PRIVATE_KEY/);
    assert.doesNotMatch(content, /--private-key-file/);
    assert.doesNotMatch(content, /generate-license\.js/);
  }
});

test('packaging script enforces vendor license-server leak checks', () => {
  const pack = read('pack.sh');

  assert.match(pack, /LICENSE_SERVER_/);
  assert.match(pack, /license-server-service/);
  assert.match(pack, /license-server-store/);
  assert.match(pack, /license-server-cli/);
  assert.match(pack, /generate-license\.js/);
});
