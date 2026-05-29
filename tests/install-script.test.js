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
  assert.match(install, /CHROME_DEBUG_PORT_RANGE" "19222-19999"/);
  assert.match(install, /ensure_env_value "CHROME_REMOTE_DEBUGGING_ADDRESS" "0\.0\.0\.0"/);
  assert.match(install, /ensure_env_value "CHROME_DEBUG_PORT_BIND" "127\.0\.0\.1"/);
  assert.match(install, /ensure_env_value "CHROME_DEBUG_PORT_RANGE" "9222-9999"/);
  assert.match(install, /Docker[\s\S]*publish the container CDP range on the same host ports/);
  assert.doesNotMatch(install, /LICENSE_FILE" ""/);
  assert.match(install, /LICENSE_FILE" "\/app\/license\/license\.key"/);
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

test('restart.sh preserves local stable machine id before node startup', () => {
  const restart = read('restart.sh');

  assert.match(restart, /detect_host_machine_id\(\)/);
  assert.match(restart, /ensure_machine_id\(\)/);
  assert.match(restart, /set_env_value "SEARCH_BOSS_MACHINE_ID" "\$\(detect_host_machine_id\)"/);
  assert.match(restart, /ensure_machine_id/);
  assert.match(restart, /setsid nohup node src\/server\.js/);
  assert.match(restart, /< \/dev\/null/);
});

test('compose delivery uses stable project name and explicit data directories', () => {
  const compose = read('docker-compose.yml');
  const envTemplate = read('.env.template');
  const pack = read('pack.sh');

  assert.match(compose, /^name: \$\{COMPOSE_PROJECT_NAME:-search-boss\}/m);
  assert.match(compose, /image: \$\{IMAGE_REGISTRY:-\}\$\{IMAGE_REPOSITORY:-search-boss\}:\$\{IMAGE_TAG:-\$\{APP_VERSION:-1\.0\.0\}\}/);
  assert.match(compose, /- pgdata:\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose, /- \.\/data\/postgres:\/var\/lib\/postgresql\/data/);
  assert.match(compose, /- \.\/data\/resumes:\/app\/resumes/);
  assert.match(compose, /- \.\/data\/license:\/app\/license/);
  assert.match(compose, /- \.\/data\/chrome-profile:\/app\/\.chrome-profile/);
  assert.match(compose, /- \.\/data\/chrome-downloads:\/app\/\.chrome-downloads/);
  assert.match(compose, /^volumes:\n(?:\s*#.*\n)*\s+pgdata:/m);
  assert.match(envTemplate, /COMPOSE_PROJECT_NAME=search-boss/);
  assert.match(envTemplate, /IMAGE_REPOSITORY=search-boss/);
  assert.match(envTemplate, /^IMAGE_TAG=$/m);
  assert.match(envTemplate, /UPDATE_CHANNEL=stable/);
  assert.match(pack, /data\/resumes/);
  assert.match(pack, /CHROME_DEBUG_PORT_RANGE"\s+"19222-19999"/);
  assert.doesNotMatch(pack, /mkdir -p "\$\{PACK_DIR\}\/data\/postgres"/);
  assert.match(pack, /data\/chrome-downloads/);
});

test('install.sh exposes safe lifecycle commands for productized upgrades', () => {
  const install = read('install.sh');

  assert.match(install, /ensure_data_dirs\(\)/);
  assert.match(install, /migrate_legacy_compose_volumes\(\)/);
  assert.match(install, /label=com\.docker\.compose\.volume=pgdata/);
  assert.match(install, /backup\(\)/);
  assert.match(install, /restore\(\)/);
  assert.match(install, /doctor\(\)/);
  assert.match(install, /upgrade_offline\(\)/);
  assert.match(install, /update_online\(\)/);
  assert.match(install, /rollback\(\)/);
  assert.match(install, /update-online \[版本\]/);
  assert.match(install, /禁止使用 latest/);
  assert.match(install, /恢复前将先创建当前状态备份/);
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
  assert.match(install, /detect_host_machine_id\(\)/);
  assert.match(install, /ensure_env_value "SEARCH_BOSS_MACHINE_ID" "\$\(detect_host_machine_id\)"/);
  assert.match(install, /先启动后台/);
  assert.doesNotMatch(install, /已关闭授权校验/);
  assert.doesNotMatch(install, /setup-server\/生产部署需要先把授权文件放到/);
});


test('install.sh supports registry based updates and rollback-safe offline upgrades', () => {
  const install = read('install.sh');

  assert.match(install, /normalize_registry_prefix\(\)/);
  assert.match(install, /build_image_ref\(\)/);
  assert.match(install, /IMAGE_REGISTRY/);
  assert.match(install, /IMAGE_REPOSITORY/);
  assert.match(install, /UPDATE_CHANNEL/);
  assert.match(install, /UPDATE_CHECK_URL/);
  assert.match(install, /fetch_update_version\(\)/);
  assert.match(install, /docker pull "\$target_image"/);
  assert.match(install, /UPDATE_IMAGE_REF/);
  assert.match(install, /apply_update_image_ref_env\(\)/);
  assert.match(install, /verify_update_image_digest\(\)/);
  assert.match(install, /UPDATE_IMAGE_DIGEST/);
  assert.match(install, /set_env_value "IMAGE_REGISTRY" "\$registry"/);
  assert.match(install, /set_env_value "IMAGE_REPOSITORY" "\$repository"/);
  assert.match(install, /set_env_value "IMAGE_TAG" "\$image_tag"/);
  assert.match(install, /set_env_value "IMAGE_TAG" "\$target_version"/);
  assert.match(install, /\[ "\$target_version" = "latest" \]/);
  assert.match(install, /backup/);
  assert.match(install, /backup_data_dir_archive\(\)/);
  assert.match(install, /backup_license_archive\(\)/);
  assert.match(install, /docker compose exec -T search-boss tar czf - -C \/app license/);
  assert.match(install, /备份失败，已跳过，不影响升级流程/);
  assert.match(install, /restore_upgrade_state\(\)/);
  assert.match(install, /run_upgrade_start_or_rollback\(\)/);
  assert.match(install, /release_app_container_for_upgrade\(\)/);
  assert.match(install, /docker compose stop search-boss/);
  assert.match(install, /docker compose rm -f search-boss/);
  assert.match(install, /docker rm -f search-boss/);
  assert.match(install, /start_services_after_upgrade\(\)/);
  assert.match(install, /offline_upgrade_from_tar\(\)/);
  assert.doesNotMatch(install, /trap 'rm -rf "\$tmpdir"' RETURN/);
  assert.match(install, /rm -rf "\$tmpdir"/);
  assert.match(install, /images\/search-boss-<version>\.tar/);
  assert.match(install, /update\)\s+shift; online_update/);
  assert.match(install, /upgrade\)\s+shift; upgrade/);
});

test('install.sh checks server-profile Chrome CDP from inside the app container', () => {
  const install = read('install.sh');

  assert.match(
    install,
    /elif \[ "\$profile" != "local-arm-dev" \] \\\s+&& docker compose exec -T search-boss node -e "fetch\('\$\{cdp_endpoint\}\/json\/version'\)/
  );
});
