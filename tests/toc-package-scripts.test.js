const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const packageJson = require('../package.json');
const { loadPublishEnv, uploadReleaseArtifact } = require('../scripts/toc-publish-oss');

test('package exposes TOC desktop startup scripts without replacing server entry', () => {
  assert.equal(packageJson.main, 'src/server.js');
  assert.equal(packageJson.scripts.start, 'node src/server.js');
  assert.equal(packageJson.scripts['toc:server'], 'DATABASE_URL=sqlite:./data/search-boss-toc.sqlite AGENT_TOKEN=toc-local-dev BOSS_CDP_ENDPOINT=http://127.0.0.1:9223 BOSS_CLI_ENABLED=true SOURCE_LOOP_ENABLED=true node src/server.js');
  assert.equal(packageJson.scripts['toc:electron'], 'electron src/toc-app/electron-main.js');
  assert.equal(packageJson.scripts['toc:bake-oss-defaults'], 'node scripts/toc-bake-oss-defaults.js');
  assert.equal(packageJson.scripts['pretoc:package:dir'], 'npm run toc:bake-oss-defaults');
  assert.equal(packageJson.scripts['pretoc:package'], 'npm run toc:bake-oss-defaults');
  assert.equal(packageJson.scripts['toc:package:dir'], 'electron-builder --dir --config electron-builder.toc.yml');
  assert.equal(packageJson.scripts['toc:package'], 'electron-builder --config electron-builder.toc.yml');
  assert.equal(packageJson.scripts['toc:preflight'], 'node scripts/toc-delivery-preflight.js');
  assert.equal(packageJson.scripts['toc:packaged-smoke'], 'node scripts/toc-packaged-smoke.js');
  assert.equal(packageJson.scripts['toc:e2e:probe'], 'node scripts/toc-real-e2e-probe.js');
  assert.equal(packageJson.scripts['toc:publish:oss'], 'node scripts/toc-publish-oss.js');
  assert.ok(packageJson.dependencies['electron-updater']);
  assert.ok(packageJson.dependencies['ali-oss']);
  assert.ok(fs.existsSync(path.resolve(__dirname, '..', 'scripts/toc-publish-oss.js')));
  assert.ok(fs.existsSync(path.resolve(__dirname, '..', 'scripts/toc-bake-oss-defaults.js')));
  assert.ok(fs.existsSync(path.resolve(__dirname, '..', 'scripts/toc-packaged-smoke.js')));
  assert.match(packageJson.devDependencies.electron, /^\^?42\.3\.1$/);
  assert.ok(packageJson.devDependencies['electron-builder']);
  const builderConfig = fs.readFileSync(path.resolve(__dirname, '..', 'electron-builder.toc.yml'), 'utf8');
  assert.doesNotMatch(builderConfig, /electronDist:/);
  assert.match(builderConfig, /extraMetadata:\n\s+main: src\/toc-app\/electron-main\.js/);
  assert.match(builderConfig, /hardenedRuntime: true/);
  assert.match(builderConfig, /publish:\n\s+provider: generic/);
  assert.match(builderConfig, /url: "https:\/\/aihr-storage-br\.oss-cn-beijing\.aliyuncs\.com\/search-boss-toc\/stable"/);
});

test('TOC OSS publish loads a local ignored env file and lets shell env override it', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toc-oss-env-'));
  const envFilePath = path.join(tmpDir, '.env.oss');
  fs.writeFileSync(envFilePath, [
    'OSS_ACCESS_KEY_ID=file-id',
    'OSS_ACCESS_KEY_SECRET="file-secret"',
    'export OSS_PREFIX=search-boss-toc/stable'
  ].join('\n'));

  const env = loadPublishEnv({
    envFilePath,
    env: {
      OSS_ACCESS_KEY_ID: 'shell-id'
    }
  });

  assert.equal(env.OSS_ACCESS_KEY_ID, 'shell-id');
  assert.equal(env.OSS_ACCESS_KEY_SECRET, 'file-secret');
  assert.equal(env.OSS_PREFIX, 'search-boss-toc/stable');
});

test('TOC OSS publish only sets object ACL when explicitly requested', async () => {
  const calls = [];
  const client = {
    async put(objectKey, filePath) {
      calls.push(['put', objectKey, filePath]);
    },
    async putACL(objectKey, acl) {
      calls.push(['putACL', objectKey, acl]);
    }
  };

  await uploadReleaseArtifact({
    client,
    objectKey: 'search-boss-toc/stable/latest-mac.yml',
    filePath: '/tmp/latest-mac.yml'
  });
  await uploadReleaseArtifact({
    client,
    objectKey: 'search-boss-toc/stable/latest.yml',
    filePath: '/tmp/latest.yml',
    objectAcl: 'public-read'
  });

  assert.deepEqual(calls, [
    ['put', 'search-boss-toc/stable/latest-mac.yml', '/tmp/latest-mac.yml'],
    ['put', 'search-boss-toc/stable/latest.yml', '/tmp/latest.yml'],
    ['putACL', 'search-boss-toc/stable/latest.yml', 'public-read']
  ]);
});
