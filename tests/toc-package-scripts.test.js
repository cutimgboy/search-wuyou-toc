const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const packageJson = require('../package.json');

test('package exposes TOC desktop startup scripts without replacing server entry', () => {
  assert.equal(packageJson.main, 'src/server.js');
  assert.equal(packageJson.scripts.start, 'node src/server.js');
  assert.equal(packageJson.scripts['toc:server'], 'DATABASE_URL=sqlite:./data/search-boss-toc.sqlite AGENT_TOKEN=toc-local-dev BOSS_CDP_ENDPOINT=http://127.0.0.1:9223 BOSS_CLI_ENABLED=true SOURCE_LOOP_ENABLED=true node src/server.js');
  assert.equal(packageJson.scripts['toc:electron'], 'electron src/toc-app/electron-main.js');
  assert.equal(packageJson.scripts['toc:package:dir'], 'electron-builder --dir --config electron-builder.toc.yml');
  assert.equal(packageJson.scripts['toc:package'], 'electron-builder --config electron-builder.toc.yml');
  assert.equal(packageJson.scripts['toc:preflight'], 'node scripts/toc-delivery-preflight.js');
  assert.equal(packageJson.scripts['toc:packaged-smoke'], 'node scripts/toc-packaged-smoke.js');
  assert.equal(packageJson.scripts['toc:e2e:probe'], 'node scripts/toc-real-e2e-probe.js');
  assert.ok(fs.existsSync(path.resolve(__dirname, '..', 'scripts/toc-packaged-smoke.js')));
  assert.match(packageJson.devDependencies.electron, /^\^?42\.3\.1$/);
  assert.ok(packageJson.devDependencies['electron-builder']);
  const builderConfig = fs.readFileSync(path.resolve(__dirname, '..', 'electron-builder.toc.yml'), 'utf8');
  assert.match(builderConfig, /electronDist: node_modules\/electron\/dist/);
  assert.match(builderConfig, /extraMetadata:\n\s+main: src\/toc-app\/electron-main\.js/);
  assert.match(builderConfig, /hardenedRuntime: true/);
});
