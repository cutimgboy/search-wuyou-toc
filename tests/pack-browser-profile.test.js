const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('Dockerfile builds Ubuntu images with server Chrome and local external-browser profiles', () => {
  const dockerfile = read('Dockerfile');

  assert.match(dockerfile, /FROM ubuntu:24\.04 AS deps/);
  assert.match(dockerfile, /FROM ubuntu:24\.04 AS production/);
  assert.match(dockerfile, /ARG BROWSER_PROFILE=server-amd64-prod/);
  assert.match(dockerfile, /ARG GOOGLE_CHROME_VERSION=147\.0\.7727\.116-1/);
  assert.match(dockerfile, /ARG CHROME_AUTO_START_DEFAULT=true/);
  assert.match(dockerfile, /ARG BOSS_CDP_ENDPOINT_DEFAULT=http:\/\/127\.0\.0\.1:9222/);
  assert.match(dockerfile, /ENV CHROME_AUTO_START=\$\{CHROME_AUTO_START_DEFAULT\}/);
  assert.match(dockerfile, /ENV BOSS_CDP_ENDPOINT=\$\{BOSS_CDP_ENDPOINT_DEFAULT\}/);
  assert.match(dockerfile, /COPY vendor\/chrome\/ \/tmp\/chrome-pkgs\//);
  assert.match(dockerfile, /google-chrome-stable_\$\{GOOGLE_CHROME_VERSION\}_amd64\.deb/);
  assert.match(dockerfile, /apt-get install -y --no-install-recommends "\$DEB"/);
  assert.match(dockerfile, /ENV CHROME_REMOTE_DEBUGGING_ADDRESS=0\.0\.0\.0/);
  assert.match(dockerfile, /local-arm-dev: no browser installed/);
  assert.match(dockerfile, /scripts\/verify-no-tunnel\.sh/);
  assert.doesNotMatch(dockerfile, /snapshot\.debian\.org/);
  assert.doesNotMatch(dockerfile, /debian:trixie-slim/);
  assert.doesNotMatch(dockerfile, /chromium=\$\{CHROMIUM_VERSION\}/);
  // Node 22 改为从镜像直接下官方二进制(国内走 npmmirror),不再依赖 deb.nodesource.com apt 源
  assert.doesNotMatch(dockerfile, /deb\.nodesource\.com\/node_22\.x/);
  assert.match(dockerfile, /ARG NODE_VERSION=22\./);
  assert.match(dockerfile, /node-v\$\{NODE_VERSION\}-linux-\$\{NODE_ARCH\}\.tar\.gz/);
  assert.match(dockerfile, /ARG USE_CN_MIRROR/);
  assert.match(dockerfile, /registry\.npmmirror\.com/);
  assert.match(dockerfile, /mirrors\.aliyun\.com/);
  assert.match(dockerfile, /expected Node\.js 22/);
  assert.match(dockerfile, /npm -v/);
  assert.doesNotMatch(dockerfile, /setup_22\.x/);
});

test('pack.sh selects host-browser local ARM profile and AMD64 server profile explicitly', () => {
  const pack = read('pack.sh');

  assert.match(pack, /PACK_PROFILE="\$\{PACK_PROFILE:-\}"/);
  assert.match(pack, /PACK_PROFILE="local-arm-dev"/);
  assert.match(pack, /PACK_PROFILE="server-amd64-prod"/);
  assert.match(pack, /BROWSER_PROFILE=\$\{PACK_PROFILE\}/);
  assert.match(pack, /GOOGLE_CHROME_VERSION=\$\{GOOGLE_CHROME_VERSION\}/);
  assert.match(pack, /CHROME_AUTO_START_DEFAULT=\$\{CHROME_AUTO_START_DEFAULT\}/);
  assert.match(pack, /BOSS_CDP_ENDPOINT_DEFAULT=\$\{BOSS_CDP_ENDPOINT_DEFAULT\}/);
  assert.match(pack, /server-amd64-prod.*只能在 amd64 机器上构建/s);
  assert.match(pack, /BOSS_CDP_ENDPOINT.*http:\/\/host\.docker\.internal:9222/);
  assert.match(pack, /APP_VERSION:-\[\^}\]\+/);
  assert.match(pack, /IMAGE_REPOSITORY/);
  assert.doesNotMatch(pack, /search-boss:latest/);
});

test('compose and env template expose browser profile runtime overrides', () => {
  const compose = read('docker-compose.yml');
  const envTemplate = read('.env.template');

  assert.match(compose, /image: \${IMAGE_REGISTRY:-}\${IMAGE_REPOSITORY:-search-boss}:\${IMAGE_TAG:-\${APP_VERSION:-1\.0\.0}}/);
  assert.doesNotMatch(compose, /APP_VERSION:-latest/);
  assert.match(compose, /BOSS_CDP_ENDPOINT: \"?\$\{BOSS_CDP_ENDPOINT:-http:\/\/127\.0\.0\.1:9222\}\"?/);
  assert.match(compose, /CHROME_AUTO_START: \"?\$\{CHROME_AUTO_START:-false\}\"?/);
  assert.match(compose, /CHROME_REMOTE_DEBUGGING_ADDRESS: "?\$\{CHROME_REMOTE_DEBUGGING_ADDRESS:-0\.0\.0\.0\}"?/);
  assert.match(compose, /\$\{CHROME_DEBUG_PORT_BIND:-127\.0\.0\.1\}:\$\{CHROME_DEBUG_PORT_RANGE:-9222-9999\}:\$\{CHROME_DEBUG_PORT_RANGE:-9222-9999\}/);
  assert.match(compose, /LICENSE_FILE: "?\$\{LICENSE_FILE:-\/app\/license\/license\.key\}"?/);
  assert.match(compose, /LICENSE_ACTIVATION_SERVER_URL: \"?\$\{LICENSE_ACTIVATION_SERVER_URL:-\}\"?/);
  assert.match(compose, /SEARCH_BOSS_MACHINE_ID: \"?\$\{SEARCH_BOSS_MACHINE_ID:-\}\"?/);
  assert.match(compose, /^name: \$\{COMPOSE_PROJECT_NAME:-search-boss\}/m);
  assert.match(compose, /data\/license:\/app\/license/);
  assert.match(compose, /pgdata:\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose, /data\/postgres:\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose, /LICENSE_SERVER_/);
  assert.match(envTemplate, /IMAGE_REGISTRY=/);
  assert.match(envTemplate, /IMAGE_REPOSITORY=search-boss/);
  assert.match(envTemplate, /^IMAGE_TAG=$/m);
  assert.match(envTemplate, /UPDATE_CHANNEL=stable/);
  assert.match(envTemplate, /UPDATE_CHECK_URL=/);
  assert.match(envTemplate, /PACK_PROFILE=server-amd64-prod/);
  assert.match(envTemplate, /COMPOSE_PROJECT_NAME=search-boss/);
  assert.match(envTemplate, /IMAGE_REPOSITORY=search-boss/);
  assert.match(envTemplate, /^IMAGE_TAG=$/m);
  assert.match(envTemplate, /UPDATE_CHANNEL=stable/);
  assert.match(envTemplate, /LICENSE_FILE=\/app\/license\/license\.key/);
  assert.match(envTemplate, /在线激活优先/);
  assert.match(envTemplate, /LICENSE_ACTIVATION_SERVER_URL=/);
  assert.match(envTemplate, /SEARCH_BOSS_MACHINE_ID=/);
  assert.match(envTemplate, /网络、IP、MAC 变化不会影响授权/);
  assert.doesNotMatch(envTemplate, /LICENSE_SERVER_/);
  assert.match(envTemplate, /CHROME_AUTO_START=true/);
  assert.match(envTemplate, /^CHROME_REMOTE_DEBUGGING_ADDRESS=0\.0\.0\.0$/m);
  assert.match(envTemplate, /^CHROME_DEBUG_PORT_BIND=127\.0\.0\.1$/m);
  assert.match(envTemplate, /^CHROME_DEBUG_PORT_RANGE=9222-9999$/m);
  assert.match(envTemplate, /PACK_PROFILE=local-arm-dev/);
  assert.match(envTemplate, /BOSS_CDP_ENDPOINT.*http:\/\/host\.docker\.internal:9222/);
  assert.match(envTemplate, /CHROME_DEBUG_PORT_RANGE=19222-19999/);
  assert.match(envTemplate, /安装脚本会自动.*remote-debugging-port=9222.*Chrome/);
});


test('delivery scripts default to generic post-install activation package', () => {
  const pack = read('pack.sh');
  const deliver = read('deliver.sh');

  assert.match(pack, /通用交付目录/);
  assert.match(pack, /默认不注入客户授权/);
  assert.match(deliver, /生成不含客户授权的通用安装包/);
  assert.doesNotMatch(deliver, /INCLUDE_LICENSE/);
  assert.match(deliver, /跳过授权注入：生成通用安装包/);
  assert.match(deliver, /license_included: \${MANIFEST_LICENSE_INCLUDED}/);
  assert.match(deliver, /activation_method: \${MANIFEST_ACTIVATION_METHOD}/);
  assert.match(deliver, /image_repository: \${MANIFEST_IMAGE_REPOSITORY}/);
  assert.match(deliver, /image_tag:\s+\${VERSION}/);
  assert.match(deliver, /update_channel:\s+\${MANIFEST_UPDATE_CHANNEL}/);
  assert.match(deliver, /offline_upgrade:\s+install\.sh upgrade <this-tar\.gz>/);
  assert.match(deliver, /online_update:\s+install\.sh update <version>/);
  assert.match(deliver, /online-code-or-offline-signed-license/);
  assert.match(deliver, /profile: +\$\{MANIFEST_PROFILE\}/);
  assert.match(deliver, /image_repository: \${MANIFEST_IMAGE_REPOSITORY}/);
  assert.match(deliver, /update_channel: +\$\{MANIFEST_UPDATE_CHANNEL\}/);
  assert.doesNotMatch(deliver, /--private-key-file/);
  assert.doesNotMatch(deliver, /generate-license\.js/);
  assert.doesNotMatch(deliver, /--customer 参数必填/);
});

test('customer delivery packaging rejects vendor license-server leakage', () => {
  const pack = read('pack.sh');
  const install = read('install.sh');
  const compose = read('docker-compose.yml');
  const envTemplate = read('.env.template');
  const deploy = read('DEPLOY.md');

  assert.match(pack, /audit_customer_license_boundary\(\)/);
  assert.match(pack, /CUSTOMER_LICENSE_FORBIDDEN_REGEX/);
  assert.match(pack, /LICENSE_SERVER_\(ENABLED\|STORE_FILE\|ADMIN_TOKEN\|PRIVATE_KEY/);
  assert.match(pack, /license-server-service\.js/);
  assert.match(pack, /AUDIT_TARGETS=\(/);
  assert.doesNotMatch(pack, /grep -RInE [^\n]+ "\$\{PACK_DIR\}"/);
  assert.match(pack, /独立仓库: \.\.\/search-boss-license-server/);

  assert.doesNotMatch(install, /LICENSE_SERVER_/);
  assert.doesNotMatch(compose, /LICENSE_SERVER_/);
  assert.doesNotMatch(envTemplate, /LICENSE_SERVER_/);
  assert.match(envTemplate, /独立仓库：\.\.\/search-boss-license-server/);
  assert.match(deploy, /客户仓库和客户交付包不包含发码、吊销、私钥签名或授权服务器管理能力/);
  assert.doesNotMatch(deploy, /\.\.\/search-boss-license-server\/scripts\/license-server-cli\.js/);
  assert.doesNotMatch(deploy, /node scripts\/generate-license\.js generate/);
});
