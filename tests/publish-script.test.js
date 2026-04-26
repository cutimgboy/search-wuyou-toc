const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('publish.sh automates image push, package metadata, and license-server release registration', () => {
  const publish = read('publish.sh');
  const envExample = read('.env.publish.example');
  const readme = read('README.md');
  const deploy = read('DEPLOY.md');

  assert.match(publish, /\.env\.publish/);
  assert.match(publish, /--version <版本号>/);
  assert.match(publish, /bash \.\/deliver\.sh/);
  assert.match(publish, /docker tag "\$LOCAL_IMAGE" "\$IMAGE_REF"/);
  assert.match(publish, /docker push "\$IMAGE_REF"/);
  assert.match(publish, /PUBLISH_UPLOAD_CMD/);
  assert.match(publish, /\/api\/license-server\/releases/);
  assert.match(publish, /LICENSE_SERVER_ADMIN_TOKEN/);
  assert.match(publish, /checksum: process\.env\.CHECKSUM/);
  assert.match(publish, /published: process\.env\.PUBLISHED !== 'false'/);
  assert.match(publish, /生产发布禁止使用 latest/);

  assert.match(envExample, /IMAGE_REGISTRY=harbor\.example\.com\/search-boss\//);
  assert.match(envExample, /LICENSE_SERVER_URL=https:\/\/license\.example\.com/);
  assert.match(envExample, /DOWNLOAD_BASE_URL=https:\/\/downloads\.example\.com\/search-boss\//);
  assert.match(readme, /\.\/publish\.sh --version 1\.0\.1/);
  assert.match(deploy, /自动发布版本到授权服务器/);
  assert.match(deploy, /LICENSE_SERVER_URL\/api\/license-server\/releases/);
});
