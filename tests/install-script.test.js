const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('install.sh has one-command setup for local ARM host Chrome profile', () => {
  const install = read('install.sh');

  assert.match(install, /ensure_profile_defaults\(\)/);
  assert.match(install, /start_host_chrome\(\)/);
  assert.match(install, /setup_common "local-arm-dev"/);
  assert.match(install, /CHROME_AUTO_START" "false"/);
  assert.match(install, /BOSS_CDP_ENDPOINT" "http:\/\/host\.docker\.internal:9222"/);
  assert.match(install, /LICENSE_FILE" ""/);
  assert.doesNotMatch(install, /LICENSE_SERVER_/);
  assert.match(install, /resolve_local_cdp_endpoint\(\)/);
  assert.match(install, /sync_local_browser_endpoint\(\)/);
  assert.match(install, /Google Chrome\.app/);
  assert.match(install, /setup-local/);
});

test('install.sh setup runs images, env, chrome, services and db in one path', () => {
  const install = read('install.sh');

  assert.match(install, /setup_common\(\)/);
  assert.match(install, /load_images/);
  assert.match(install, /ensure_profile_defaults/);
  assert.match(install, /start_host_chrome/);
  assert.match(install, /docker compose exec search-boss node scripts\/setup-db\.js/);
  assert.match(install, /sync_postgres_password_from_env/);
  assert.match(install, /ALTER USER/);
  assert.match(install, /数据库密码已与当前 \.env 对齐/);
});

test('install.sh reads .env safely instead of sourcing placeholder values', () => {
  const install = read('install.sh');

  assert.doesNotMatch(install, /source \.env/);
  assert.match(install, /get_env_value PACK_PROFILE/);
  assert.match(install, /get_env_value PORT/);
  assert.match(install, /get_env_value DB_USER/);
  assert.match(install, /get_env_value DB_NAME/);
});

test('install.sh repairs stale APP_VERSION from bundled image tar', () => {
  const install = read('install.sh');

  assert.match(install, /infer_packaged_app_version\(\)/);
  assert.match(install, /images\/search-boss-\*\.tar/);
  assert.match(install, /set_env_value "APP_VERSION" "\$packaged_version"/);
});

test('install.sh allows server profile to start before post-install activation', () => {
  const install = read('install.sh');

  assert.match(install, /ensure_license_ready\(\)/);
  assert.match(install, /license\/license\.key/);
  assert.match(install, /PACK_PROFILE/);
  assert.match(install, /粘贴供应商发放的短激活码在线激活/);
  assert.match(install, /LICENSE_ACTIVATION_SERVER_URL/);
  assert.match(install, /先启动后台/);
  assert.doesNotMatch(install, /setup-server\/生产部署需要先把授权文件放到/);
});
