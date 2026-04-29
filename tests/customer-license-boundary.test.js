const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

const forbiddenPaths = [
  'src/services/license-server-service.js',
  'src/services/license-server-store.js',
  'scripts/license-server-cli.js',
  'scripts/generate-license.js'
];

const forbiddenSourcePatterns = [
  /LICENSE_SERVER_/,
  /licenseServer(Service|Admin|Store|Private)/,
  /license-server-(service|store|cli)/,
  /\/api\/license-server\/codes/
];

test('customer repository does not contain vendor license server files', () => {
  for (const relativePath of forbiddenPaths) {
    assert.equal(fs.existsSync(path.join(root, relativePath)), false, `${relativePath} must stay out of customer repo`);
  }
});

test('customer runtime source does not expose vendor license server config or admin APIs', () => {
  const files = walk(root).filter((file) => {
    const relative = path.relative(root, file);
    return /^(src|scripts|public)\//.test(relative) || ['docker-compose.yml', '.env.template', 'install.sh'].includes(relative);
  });

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pattern of forbiddenSourcePatterns) {
      assert.doesNotMatch(content, pattern, `${path.relative(root, file)} leaks ${pattern}`);
    }
  }
});

function walk(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (['.git', '.omx', 'node_modules', 'coverage', 'dist'].includes(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walk(fullPath));
    else if (entry.isFile()) results.push(fullPath);
  }
  return results;
}
