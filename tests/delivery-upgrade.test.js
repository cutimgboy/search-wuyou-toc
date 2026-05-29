const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('compose uses stable project identity and explicit customer data directories', () => {
  const compose = read('docker-compose.yml');
  const envTemplate = read('.env.template');
  const pack = read('pack.sh');

  assert.match(compose, /^name: \$\{COMPOSE_PROJECT_NAME:-search-boss\}/m);
  assert.match(envTemplate, /^COMPOSE_PROJECT_NAME=search-boss$/m);
  assert.match(compose, /pgdata:\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose, /\.\/data\/postgres:\/var\/lib\/postgresql\/data/);
  assert.match(compose, /\.\/data\/resumes:\/app\/resumes/);
  assert.match(compose, /\.\/data\/license:\/app\/license/);
  assert.match(compose, /\.\/data\/chrome-profile:\/app\/\.chrome-profile/);
  assert.match(compose, /\.\/data\/chrome-downloads:\/app\/\.chrome-downloads/);
  assert.match(compose, /^volumes:\n(?:\s*#.*\n)*\s+pgdata:/m);

  assert.doesNotMatch(pack, /mkdir -p "\$\{PACK_DIR\}\/data\/postgres"/);
  assert.match(pack, /mkdir -p "\$\{PACK_DIR\}\/data\/license"/);
  assert.match(pack, /mkdir -p "\$\{PACK_DIR\}\/data\/resumes"/);
});

test('postgres uses a named volume and migrates legacy bind-mount data into it', () => {
  const compose = read('docker-compose.yml');
  const install = read('install.sh');

  // 数据落具名卷,且不再有宿主 bind 挂载 PGDATA
  assert.match(compose, /- pgdata:\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose, /\.\/data\/postgres:\/var\/lib\/postgresql\/data/);
  assert.match(compose, /^volumes:\n(?:\s*#.*\n)*\s+pgdata:/m);

  // 迁移函数存在,并在 up 之前(经 migrate_legacy_compose_volumes)被调用
  assert.match(install, /migrate_pgdata_to_named_volume\(\)/);
  assert.match(install, /migrate_legacy_compose_volumes\(\)/);
  assert.match(install, /pgdata_volume_name\(\)/);
  // 仅在目标卷为空时迁移,避免覆盖既有数据
  assert.match(install, /docker_volume_is_empty/);
  // 来源①:历史 bind 目录 data/postgres(以 PG_VERSION 判定有效 cluster)
  assert.match(install, /data\/postgres\/PG_VERSION/);
  // 来源②:更老的具名卷(保留 label 探测)
  assert.match(install, /docker volume ls -q --filter label=com\.docker\.compose\.volume=pgdata/);
  // 迁移成功后保留旧目录以便回滚
  assert.match(install, /data\/postgres\.migrated-/);
});

test('upgrade path migrates pgdata before bringing the stack up', () => {
  const install = read('install.sh');

  // 真正的升级起服务函数(被 offline tar 升级与在线更新共用)必须在 up 之前迁移,
  // 否则会用空的新具名卷起一个空库
  assert.match(
    install,
    /start_services_after_upgrade\(\)\s*\{[\s\S]*?migrate_legacy_compose_volumes\s*\n\s*docker compose up -d/
  );

  // 提供一次性迁移命令(从 1.0.0 bind 升级后修复空库),含 --force 覆盖与回滚保留
  assert.match(install, /migrate_pgdata_command\(\)/);
  assert.match(install, /migrate-pgdata\) shift; migrate_pgdata_command/);
  assert.match(install, /migrate-pgdata \[--force\]/);
});

test('install.sh exposes guarded backup restore upgrade rollback and doctor flows', () => {
  const install = read('install.sh');

  assert.match(install, /DEFAULT_COMPOSE_PROJECT_NAME="search-boss"/);
  assert.match(install, /ensure_data_dirs\(\)/);
  assert.match(install, /migrate_legacy_compose_volumes\(\)/);
  assert.match(install, /copy_legacy_volume_if_empty\(\)/);
  assert.match(install, /docker volume ls -q --filter label=com\.docker\.compose\.volume=pgdata/);
  assert.match(install, /restore\(\)/);
  assert.match(install, /upgrade_offline\(\)/);
  assert.match(install, /update_online\(\)/);
  assert.match(install, /rollback\(\)/);
  assert.match(install, /doctor\(\)/);

  assert.match(install, /backup\n\s+load_images\n\s+migrate_legacy_compose_volumes\n\s+docker compose up -d/);
  assert.match(install, /backup_data_dir_archive\(\)/);
  assert.match(install, /backup_license_archive\(\)/);
  assert.match(install, /不影响升级流程/);
  assert.match(install, /\[ "\$target_version" = "latest" \]/);
  assert.match(install, /target_image="\$\{UPDATE_IMAGE_REF:-\$\(build_image_ref "\$target_version"\)\}"/);
  assert.match(install, /apply_update_image_ref_env/);
  assert.match(install, /verify_update_image_digest/);
  assert.match(install, /docker pull "\$target_image"/);
  assert.match(install, /release_app_container_for_upgrade\(\)/);
  assert.match(install, /正在停止旧应用容器以释放访问端口/);
  assert.match(install, /docker compose stop search-boss/);
  assert.match(install, /docker compose rm -f search-boss/);
  assert.match(install, /restore\)\s+shift; restore "\$\{1:-\}" ;;/);
  assert.match(install, /update\)\s+shift; online_update "\$\{1:-\}" ;;/);
  assert.match(install, /update-online\)\s+shift; online_update "\$\{1:-\}" ;;/);
  assert.match(install, /upgrade\)\s+shift; upgrade "\$\{1:-\}" ;;/);
  assert.match(install, /rollback\)\s+shift; rollback "\$\{1:-\}" ;;/);
  assert.match(install, /doctor\)\s+doctor ;;/);
});

test('delivery metadata supports pinned registry updates without latest', () => {
  const compose = read('docker-compose.yml');
  const envTemplate = read('.env.template');
  const pack = read('pack.sh');
  const deliver = read('deliver.sh');

  assert.match(compose, /image: \$\{IMAGE_REGISTRY:-\}\$\{IMAGE_REPOSITORY:-search-boss\}:\$\{IMAGE_TAG:-\$\{APP_VERSION:-1\.0\.0\}\}/);
  assert.doesNotMatch(compose, /search-boss:\$\{APP_VERSION:-latest\}/);
  assert.match(envTemplate, /^IMAGE_REGISTRY=$/m);
  assert.match(envTemplate, /^IMAGE_REPOSITORY=search-boss$/m);
  assert.match(envTemplate, /^IMAGE_TAG=$/m);
  assert.match(envTemplate, /^UPDATE_CHANNEL=stable$/m);
  assert.match(envTemplate, /^UPDATE_CHECK_URL=$/m);
  assert.match(envTemplate, /^SELF_UPGRADE_ENABLED=false$/m);
  assert.match(compose, /SELF_UPGRADE_ENABLED: "\$\{SELF_UPGRADE_ENABLED:-false\}"/);

  assert.match(pack, /set_env_default "\$\{PACK_DIR\}\/\.env\.template" "IMAGE_REGISTRY"/);
  assert.match(pack, /set_env_default "\$\{PACK_DIR\}\/\.env\.template" "IMAGE_REPOSITORY"/);
  assert.match(pack, /set_env_default "\$\{PACK_DIR\}\/\.env\.template" "IMAGE_TAG" ""/);
  assert.match(pack, /set_env_default "\$\{PACK_DIR\}\/\.env\.template" "UPDATE_CHANNEL"/);
  assert.match(pack, /set_env_default "\$\{PACK_DIR\}\/\.env\.template" "UPDATE_CHECK_URL"/);
  assert.match(pack, /set_env_default "\$\{PACK_DIR\}\/\.env\.template" "SELF_UPGRADE_ENABLED"/);

  assert.match(deliver, /MANIFEST_IMAGE_REGISTRY/);
  assert.match(deliver, /image_registry:/);
  assert.match(deliver, /image_repository:/);
  assert.match(deliver, /image_tag:\s+\$\{VERSION\}/);
  assert.match(deliver, /update_channel:/);
  assert.match(deliver, /offline_upgrade:\s+install\.sh upgrade/);
  assert.match(deliver, /online_update:\s+install\.sh update <version>/);
});

test('delivery documents versioned database migrations for safe upgrades', () => {
  const install = read('install.sh');
  const deploy = read('DEPLOY.md');
  const pkg = JSON.parse(read('package.json'));

  assert.match(install, /db-migrate/);
  assert.match(install, /db-status/);
  assert.equal(pkg.scripts['db:migrate'], 'node scripts/setup-db.js');
  assert.equal(pkg.scripts['db:status'], 'node scripts/setup-db.js --status');
  assert.match(deploy, /schema_migrations/);
  assert.match(deploy, /expand → migrate → contract/);
  assert.match(deploy, /src\/db\/migrations/);
});

test('delivery documents page based online upgrade as a gated software entry', () => {
  const deploy = read('DEPLOY.md');
  const compose = read('docker-compose.yml');

  assert.match(deploy, /页面在线升级/);
  assert.match(deploy, /SELF_UPGRADE_ENABLED=false/);
  assert.match(deploy, /系统状态 → 版本更新/);
  assert.match(compose, /UPDATE_CHECK_URL/);
  assert.match(compose, /SELF_UPGRADE_ENABLED/);
});
