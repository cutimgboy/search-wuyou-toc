#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

APP_NAME="search-boss"
VERSION="${APP_VERSION:-1.0.0}"
DEFAULT_COMPOSE_PROJECT_NAME="search-boss"
POSTGRES_IMAGE="postgres:16.13-alpine"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*"; }

is_dir_empty() {
  local dir="$1"
  [ ! -d "$dir" ] || [ -z "$(find "$dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]
}

check_docker() {
  if ! command -v docker &>/dev/null; then
    log_error "Docker 未安装，请先安装 Docker"
    echo "  Linux:   https://docs.docker.com/engine/install/"
    echo "  macOS:   安装并启动 Docker Desktop"
    exit 1
  fi

  if ! docker compose version &>/dev/null 2>&1; then
    log_error "Docker Compose 未安装或版本过低，请安装 Docker Compose V2"
    exit 1
  fi

  if ! docker info &>/dev/null 2>&1; then
    log_error "Docker daemon 未启动，请先启动 Docker"
    exit 1
  fi

  log_info "Docker 环境检查通过"
}

load_images() {
  if [ -d "images" ]; then
    log_info "正在导入离线镜像..."
    for tarfile in images/*.tar; do
      if [ -f "$tarfile" ]; then
        log_info "  导入 $(basename "$tarfile")"
        docker load -i "$tarfile"
      fi
    done
    log_info "离线镜像导入完成"
  else
    log_warn "未找到 images/ 目录，将在线拉取镜像"
  fi
}

generate_random() {
  if command -v openssl &>/dev/null; then
    openssl rand -hex 32
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

set_env_value() {
  local key="$1"
  local value="$2"

  if grep -q "^${key}=" .env 2>/dev/null; then
    sed -i.bak "s|^${key}=.*|${key}=${value}|" .env 2>/dev/null \
      || sed -i '' "s|^${key}=.*|${key}=${value}|" .env
    rm -f .env.bak
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
}

get_env_value() {
  local key="$1"
  if [ -f .env ] && grep -q "^${key}=" .env; then
    grep "^${key}=" .env | tail -1 | cut -d= -f2-
  fi
}

ensure_env_value() {
  local key="$1"
  local default_val="$2"
  local current
  current="$(get_env_value "$key")"
  if [ -z "$current" ] || [[ "$current" == *"请替换"* ]]; then
    set_env_value "$key" "$default_val"
    log_info "  写入 ${key}"
  fi
}

ensure_env_file() {
  if [ -f .env ]; then
    return
  fi

  if [ -f .env.template ]; then
    cp .env.template .env
    log_info "已从 .env.template 生成 .env"
  else
    log_info "正在生成最小 .env 配置文件..."
    cat > .env <<'ENVEOF'
APP_VERSION=1.0.0
COMPOSE_PROJECT_NAME=search-boss
IMAGE_REGISTRY=
IMAGE_REPOSITORY=search-boss
IMAGE_TAG=
UPDATE_CHANNEL=stable
UPDATE_CHECK_URL=
SELF_UPGRADE_ENABLED=false
PORT=3000
DB_USER=search_boss
DB_PASSWORD=
DB_NAME=search_boss_ops
DB_PORT=5432
AGENT_TOKEN=
SESSION_SECRET=
PACK_PROFILE=server-amd64-prod
CHROME_AUTO_START=true
BOSS_CDP_ENDPOINT=http://127.0.0.1:9222
CHROME_REMOTE_DEBUGGING_ADDRESS=0.0.0.0
CHROME_DEBUG_PORT_RANGE=9222-9999
CHROME_DEBUG_PORT_BIND=127.0.0.1
LICENSE_FILE=/app/license/license.key
LICENSE_ACTIVATION_SERVER_URL=
SEARCH_BOSS_MACHINE_ID=
BOSS_CLI_ENABLED=true
SOURCE_LOOP_ENABLED=true
LLM_API_BASE=
LLM_API_KEY=
LLM_MODEL=gpt-5.4
ENVEOF
  fi
}


detect_host_machine_id() {
  local value=""

  if [ -r /etc/machine-id ]; then
    value="$(tr -d '[:space:]' < /etc/machine-id 2>/dev/null || true)"
  fi

  if [ -z "$value" ] && [ -r /var/lib/dbus/machine-id ]; then
    value="$(tr -d '[:space:]' < /var/lib/dbus/machine-id 2>/dev/null || true)"
  fi

  if [ -z "$value" ] && [ "$(uname -s 2>/dev/null)" = "Darwin" ] && command -v ioreg >/dev/null 2>&1; then
    value="$(ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null \
      | awk -F'\"' '/IOPlatformUUID/ {print $4; exit}' \
      | tr -d '[:space:]' || true)"
  fi

  if [ -n "$value" ]; then
    printf '%s\n' "$value"
  else
    printf 'generated-%s\n' "$(generate_random)"
  fi
}

ensure_data_dirs() {
  # PostgreSQL 数据已改用 Docker 具名卷,不再在宿主建 data/postgres。
  mkdir -p data/resumes data/license data/chrome-profile data/chrome-downloads backups

  if [ -d resumes ] && is_dir_empty "data/resumes" && [ -n "$(find resumes -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
    cp -a resumes/. data/resumes/
    log_info "已兼容迁移旧 resumes/ 到 data/resumes/"
  fi

  if [ -d license ] && is_dir_empty "data/license" && [ -n "$(find license -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
    cp -a license/. data/license/
    log_info "已兼容迁移旧 license/ 到 data/license/"
  fi
}

copy_legacy_volume_if_empty() {
  local volume="$1"
  local target="$2"
  local label="$3"

  if ! is_dir_empty "$target"; then
    return
  fi

  log_info "检测到旧 Docker volume ${volume}，正在迁移到 ${target}..."
  if docker run --rm \
    -v "${volume}:/from:ro" \
    -v "${SCRIPT_DIR}/${target}:/to" \
    "${POSTGRES_IMAGE}" \
    sh -c 'if [ -n "$(find /from -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ] && [ -z "$(find /to -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then cp -a /from/. /to/; fi' \
    >/dev/null; then
    log_info "已迁移 ${label}: ${volume} -> ${target}"
  else
    log_warn "未能自动迁移 ${volume}；请先执行 ./install.sh backup，或手工迁移后再启动"
  fi
}

pgdata_volume_name() {
  local proj
  proj="$(get_env_value COMPOSE_PROJECT_NAME)"
  proj="${proj:-$DEFAULT_COMPOSE_PROJECT_NAME}"
  printf '%s_pgdata\n' "$proj"
}

docker_volume_exists() {
  docker volume inspect "$1" >/dev/null 2>&1
}

# 卷不存在或内容为空都返回成功(0)
docker_volume_is_empty() {
  if ! docker_volume_exists "$1"; then
    return 0
  fi
  local found
  found="$(docker run --rm -v "$1:/v:ro" "${POSTGRES_IMAGE}" \
    sh -c 'find /v -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null' 2>/dev/null)"
  [ -z "$found" ]
}

# PostgreSQL 数据已从宿主 bind mount(./data/postgres)迁到 Docker 具名卷。
# 启动前把历史数据迁移进具名卷,仅当目标卷为空(或不存在)时才迁,避免覆盖既有数据。
# 来源优先级:① 中间一代的宿主目录 ./data/postgres;② 更早一代的(异名)具名卷。
# 注:最早一代若卷名与目标一致(同 project + pgdata),compose 会直接复用,无需迁移。
migrate_pgdata_to_named_volume() {
  if ! command -v docker &>/dev/null || ! docker info &>/dev/null 2>&1; then
    return
  fi

  local vol
  vol="$(pgdata_volume_name)"

  # 目标卷已有数据:可能是同名具名卷被直接复用,或上次已迁完,直接跳过
  if ! docker_volume_is_empty "$vol"; then
    return
  fi

  # 来源 ①:历史 bind 目录 ./data/postgres(以 PG_VERSION 判定为有效 cluster)
  if [ -f data/postgres/PG_VERSION ]; then
    log_info "检测到旧 bind 挂载数据 ./data/postgres,正在迁移到具名卷 ${vol}..."
    docker volume create "$vol" >/dev/null
    if docker run --rm \
      -v "${SCRIPT_DIR}/data/postgres:/from:ro" \
      -v "${vol}:/to" \
      "${POSTGRES_IMAGE}" \
      sh -c 'cp -a /from/. /to/' \
      && ! docker_volume_is_empty "$vol"; then
      mv data/postgres "data/postgres.migrated-$(date +%Y%m%d-%H%M%S)" 2>/dev/null || true
      log_info "已迁移 PostgreSQL 数据: ./data/postgres -> 具名卷 ${vol}（原目录保留为 data/postgres.migrated-* 以便回滚）"
    else
      log_error "迁移 ./data/postgres 到具名卷 ${vol} 失败；为避免覆盖成空库已中止。请人工检查后重试"
      exit 1
    fi
    return
  fi

  # 来源 ②:更早一代由 compose 创建、且与目标不同名的具名卷
  local legacy
  legacy="$(docker volume ls -q --filter label=com.docker.compose.volume=pgdata 2>/dev/null | head -1)"
  if [ -n "$legacy" ] && [ "$legacy" != "$vol" ]; then
    log_info "检测到旧 Docker 卷 ${legacy},正在迁移到具名卷 ${vol}..."
    docker volume create "$vol" >/dev/null
    if docker run --rm \
      -v "${legacy}:/from:ro" \
      -v "${vol}:/to" \
      "${POSTGRES_IMAGE}" \
      sh -c 'cp -a /from/. /to/'; then
      log_info "已迁移 PostgreSQL 数据: ${legacy} -> ${vol}"
    else
      log_warn "迁移旧卷 ${legacy} 失败；如为存量客户,请人工迁移后再启动"
    fi
  fi
}

migrate_legacy_compose_volumes() {
  local volume

  if ! command -v docker &>/dev/null || ! docker info &>/dev/null 2>&1; then
    return
  fi

  # PostgreSQL 数据已改用具名卷:把历史 bind 目录或更老的具名卷迁移进来
  migrate_pgdata_to_named_volume

  while IFS= read -r volume; do
    [ -n "$volume" ] || continue
    copy_legacy_volume_if_empty "$volume" "data/chrome-profile" "Chrome profile"
    break
  done < <(docker volume ls -q --filter label=com.docker.compose.volume=chrome-profile 2>/dev/null || true)

  while IFS= read -r volume; do
    [ -n "$volume" ] || continue
    copy_legacy_volume_if_empty "$volume" "data/chrome-downloads" "Chrome downloads"
    break
  done < <(docker volume ls -q --filter label=com.docker.compose.volume=chrome-downloads 2>/dev/null || true)
}

infer_packaged_app_version() {
  local tarfile
  local version
  local compose_default

  for tarfile in images/search-boss-*.tar; do
    if [ -f "$tarfile" ]; then
      version="$(basename "$tarfile")"
      version="${version#search-boss-}"
      version="${version%.tar}"
      echo "$version"
      return
    fi
  done

  if [ -f docker-compose.yml ]; then
    compose_default="$(sed -n 's|.*APP_VERSION:-\([^}]*\)}.*|\1|p' docker-compose.yml | head -1)"
    if [ -n "$compose_default" ] && [ "$compose_default" != "latest" ]; then
      echo "$compose_default"
    fi
  fi
}

ensure_app_version() {
  local current
  local packaged_version

  current="$(get_env_value APP_VERSION)"
  packaged_version="$(infer_packaged_app_version)"

  if [ -z "$packaged_version" ]; then
    ensure_env_value "APP_VERSION" "${current:-1.0.0}"
    return
  fi

  if [ -z "$current" ] \
    || [[ "$current" == *"请替换"* ]] \
    || [ "$current" = "latest" ] \
    || { [ -d images ] && [ -f "images/search-boss-${packaged_version}.tar" ] && [ "$current" != "$packaged_version" ]; }; then
    set_env_value "APP_VERSION" "$packaged_version"
    log_info "  写入 APP_VERSION"
  fi
}


normalize_registry_prefix() {
  local registry="$1"
  if [ -z "$registry" ]; then
    return
  fi
  case "$registry" in
    */) printf '%s' "$registry" ;;
    *) printf '%s/' "$registry" ;;
  esac
}

build_image_ref() {
  local version="${1:-}"
  local registry
  local repository

  registry="$(get_env_value IMAGE_REGISTRY)"
  repository="$(get_env_value IMAGE_REPOSITORY)"
  repository="${repository:-search-boss}"
  version="${version:-$(get_env_value APP_VERSION)}"
  version="${version:-1.0.0}"

  printf '%s%s:%s' "$(normalize_registry_prefix "$registry")" "$repository" "$version"
}

ensure_update_defaults() {
  local registry

  ensure_env_value "IMAGE_REPOSITORY" "search-boss"
  ensure_env_value "UPDATE_CHANNEL" "stable"
  ensure_env_value "SELF_UPGRADE_ENABLED" "false"
  registry="$(get_env_value IMAGE_REGISTRY)"
  if [ -n "$registry" ] && [ "${registry%/}" = "$registry" ]; then
    set_env_value "IMAGE_REGISTRY" "${registry}/"
  fi
}

fetch_update_version() {
  local check_url
  local channel
  local request_url
  local payload

  check_url="$(get_env_value UPDATE_CHECK_URL)"
  channel="$(get_env_value UPDATE_CHANNEL)"
  channel="${channel:-stable}"
  if [ -z "$check_url" ]; then
    return
  fi

  case "$check_url" in
    *\?*) request_url="${check_url}&channel=${channel}" ;;
    *) request_url="${check_url}?channel=${channel}" ;;
  esac

  if command -v curl >/dev/null 2>&1; then
    payload="$(curl -fsSL "$request_url")"
  elif command -v wget >/dev/null 2>&1; then
    payload="$(wget -qO- "$request_url")"
  else
    log_error "需要 curl 或 wget 才能检查在线更新"
    exit 1
  fi

  printf '%s\n' "$payload" \
    | sed -nE 's/.*"(app_)?version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\2/p; s/^version:[[:space:]]*([^[:space:]]+).*/\1/p; s/^([0-9]+\.[0-9]+\.[0-9]+[-._0-9A-Za-z]*)$/\1/p' \
    | head -1
}



verify_update_image_digest() {
  local image_ref="${1:-}"
  local expected_digest="${2:-}"

  if [ -z "$expected_digest" ]; then
    return
  fi

  if ! docker image inspect "$image_ref" --format '{{range .RepoDigests}}{{println .}}{{end}}' \
    | grep -F "@${expected_digest}" >/dev/null 2>&1; then
    log_error "在线升级镜像 digest 校验失败，期望 ${expected_digest}: ${image_ref}"
    exit 1
  fi
  log_info "镜像 digest 校验通过: ${expected_digest}"
}

apply_update_image_ref_env() {
  local image_ref="${1:-}"
  local target_version="${2:-}"
  local ref_without_digest
  local last_component
  local repo_with_tag
  local image_tag
  local repo_path
  local first_component
  local remainder
  local registry=""
  local repository=""

  if [ -z "$image_ref" ]; then
    return
  fi

  ref_without_digest="${image_ref%%@*}"
  last_component="${ref_without_digest##*/}"
  if [[ "$last_component" != *:* ]]; then
    log_warn "UPDATE_IMAGE_REF 未包含版本 tag，无法写入 IMAGE_REGISTRY/IMAGE_REPOSITORY/IMAGE_TAG: ${image_ref}"
    return
  fi

  image_tag="${last_component##*:}"
  repo_path="${ref_without_digest%:*}"

  if [[ "$repo_path" == */* ]]; then
    first_component="${repo_path%%/*}"
    remainder="${repo_path#*/}"
    if [[ "$first_component" == *.* || "$first_component" == *:* || "$first_component" == "localhost" ]]; then
      registry="${first_component}/"
      repository="$remainder"
    else
      repository="$repo_path"
    fi
  else
    repository="$repo_path"
  fi

  if [ -n "$repository" ]; then
    set_env_value "IMAGE_REGISTRY" "$registry"
    set_env_value "IMAGE_REPOSITORY" "$repository"
    set_env_value "IMAGE_TAG" "$image_tag"
    log_info "  写入在线升级镜像: ${registry}${repository}:${image_tag}"
  fi
}

restore_upgrade_state() {
  local env_backup="$1"
  local deploy_backup_dir="$2"
  local previous_version="$3"

  if [ -n "$env_backup" ] && [ -f "$env_backup" ]; then
    cp "$env_backup" .env
  elif [ -n "$previous_version" ]; then
    set_env_value "APP_VERSION" "$previous_version"
  fi

  if [ -n "$deploy_backup_dir" ] && [ -d "$deploy_backup_dir" ]; then
    for file in docker-compose.yml install.sh .env.template DEPLOY.md; do
      if [ -f "$deploy_backup_dir/$file" ]; then
        cp "$deploy_backup_dir/$file" "$file"
      fi
    done
  fi
}

release_app_container_for_upgrade() {
  # During upgrade we intentionally keep postgres/data volumes running, but the
  # application container must be stopped/removed before `compose up` recreates
  # it. Otherwise Docker can keep the old 0.0.0.0:${PORT:-3000} binding alive
  # long enough for the replacement container to fail with "port is already
  # allocated".
  log_info "正在停止旧应用容器以释放访问端口..."
  docker compose stop search-boss >/dev/null 2>&1 || true
  docker compose rm -f search-boss >/dev/null 2>&1 || true

  # Older delivery packages and manually launched installs used the fixed
  # container_name=search-boss. Remove that exact container name as an
  # idempotent compatibility cleanup; postgres and customer data are untouched.
  if docker ps -a --format '{{.Names}}' | grep -Fx 'search-boss' >/dev/null 2>&1; then
    docker rm -f search-boss >/dev/null 2>&1 || true
  fi
}

start_services_after_upgrade() {
  release_app_container_for_upgrade
  # 起库前先把早期版本遗留的宿主 bind 数据(./data/postgres)迁进具名卷,否则
  # compose 会用空的新具名卷起一个空库。
  # ⚠ 注意:若从"使用 bind 挂载的早期版本"升级,这一步由客户机器上已冻结的旧
  # install.sh 执行——旧脚本没有此迁移逻辑,会直接 up 出一个空库(数据仍安全保留在
  # ./data/postgres 与升级前 pg_dump 里),该场景请改用 `./install.sh migrate-pgdata`
  # 完成一次性迁移(详见 DEPLOY.md)。本版及以后的版本间升级走此路径会自动迁移。
  migrate_legacy_compose_volumes
  docker compose up -d
  docker compose exec search-boss node scripts/setup-db.js
}

run_upgrade_start_or_rollback() {
  local previous_version="$1"
  local env_backup="$2"
  local deploy_backup_dir="${3:-}"

  if start_services_after_upgrade; then
    log_info "升级启动完成，当前版本: $(get_env_value APP_VERSION)"
    return
  fi

  log_error "升级启动失败，正在回滚到版本 ${previous_version}"
  restore_upgrade_state "$env_backup" "$deploy_backup_dir" "$previous_version"
  release_app_container_for_upgrade
  docker compose up -d || true
  log_error "已尝试回滚；请检查 docker compose logs search-boss"
  exit 1
}

online_update() {
  local target_version="${1:-}"
  local previous_version
  local target_image
  local env_backup

  check_docker
  prepare_env "${PACK_PROFILE:-}"
  previous_version="$(get_env_value APP_VERSION)"
  previous_version="${previous_version:-1.0.0}"
  if [ -z "$target_version" ]; then
    target_version="$(fetch_update_version || true)"
  fi
  if [ -z "$target_version" ]; then
    log_error "请指定目标版本，例如: ./install.sh update 1.2.3；或配置 UPDATE_CHECK_URL"
    exit 1
  fi
  if [ "$target_version" = "latest" ]; then
    log_error "生产更新禁止使用 latest；请指定明确版本号"
    exit 1
  fi

  target_image="${UPDATE_IMAGE_REF:-$(build_image_ref "$target_version")}"
  log_info "准备在线更新: ${previous_version} -> ${target_version}"
  log_info "目标镜像: ${target_image}"
  docker pull "$target_image"
  verify_update_image_digest "$target_image" "${UPDATE_IMAGE_DIGEST:-}"

  backup
  env_backup="backups/.pre-update-env-$(date +%Y%m%d-%H%M%S)"
  cp .env "$env_backup"
  if [ -n "${UPDATE_IMAGE_REF:-}" ]; then
    apply_update_image_ref_env "${UPDATE_IMAGE_REF:-}" "$target_version"
  else
    set_env_value "IMAGE_TAG" "$target_version"
  fi
  set_env_value "APP_VERSION" "$target_version"

  run_upgrade_start_or_rollback "$previous_version" "$env_backup" ""
  status
}

find_upgrade_package_dir() {
  local root="$1"
  find "$root" -mindepth 1 -maxdepth 2 -type f -name install.sh -print \
    | while read -r install_file; do
        local dir
        dir="$(dirname "$install_file")"
        if [ -f "$dir/docker-compose.yml" ] && [ -d "$dir/images" ]; then
          printf '%s\n' "$dir"
          return 0
        fi
      done \
    | head -1
}

offline_upgrade_from_tar() {
  local tarfile="$1"
  local tmpdir
  local package_dir
  local target_version
  local previous_version
  local backup_dir
  local env_backup
  local tar_image

  if [ -z "$tarfile" ] || [ ! -f "$tarfile" ]; then
    log_error "离线升级需要交付包 tar.gz 路径，例如: ./install.sh upgrade search-boss-enterprise-v1.2.3.tar.gz"
    exit 1
  fi

  check_docker
  prepare_env "${PACK_PROFILE:-}"
  previous_version="$(get_env_value APP_VERSION)"
  previous_version="${previous_version:-1.0.0}"
  tmpdir="$(mktemp -d)"

  log_info "解压离线升级包: ${tarfile}"
  tar xzf "$tarfile" -C "$tmpdir"
  package_dir="$(find_upgrade_package_dir "$tmpdir")"
  if [ -z "$package_dir" ]; then
    log_error "离线升级包格式不正确：未找到 install.sh/docker-compose.yml/images"
    exit 1
  fi

  target_version="$(find "$package_dir/images" -maxdepth 1 -type f -name 'search-boss-*.tar' -print | head -1 | sed -E 's|.*/search-boss-(.*)\.tar|\1|')"
  if [ -z "$target_version" ] || [ "$target_version" = "latest" ]; then
    log_error "离线升级包必须包含明确版本的 images/search-boss-<version>.tar"
    exit 1
  fi

  log_info "准备离线升级: ${previous_version} -> ${target_version}"
  backup
  backup_dir="backups/pre-upgrade-files-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$backup_dir"
  for file in docker-compose.yml install.sh .env.template DEPLOY.md; do
    [ -f "$file" ] && cp "$file" "$backup_dir/$file"
  done
  env_backup="$backup_dir/.env"
  cp .env "$env_backup"

  log_info "导入升级包镜像..."
  for tar_image in "$package_dir"/images/*.tar; do
    [ -f "$tar_image" ] && docker load -i "$tar_image"
  done

  for file in docker-compose.yml install.sh .env.template DEPLOY.md; do
    if [ -f "$package_dir/$file" ]; then
      cp "$package_dir/$file" "$file"
    fi
  done
  chmod +x install.sh 2>/dev/null || true
  set_env_value "APP_VERSION" "$target_version"
  set_env_value "IMAGE_REGISTRY" ""
  set_env_value "IMAGE_REPOSITORY" "search-boss"
  set_env_value "IMAGE_TAG" "$target_version"
  ensure_env_value "UPDATE_CHANNEL" "stable"

  run_upgrade_start_or_rollback "$previous_version" "$env_backup" "$backup_dir"
  status
  rm -rf "$tmpdir"
}

upgrade() {
  local target="${1:-}"
  if [ -n "$target" ] && [ -f "$target" ]; then
    offline_upgrade_from_tar "$target"
  else
    online_update "$target"
  fi
}

infer_default_profile() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64|Darwin-aarch64) echo "local-arm-dev" ;;
    *) echo "server-amd64-prod" ;;
  esac
}

ensure_profile_defaults() {
  local requested_profile="${1:-}"
  local profile

  profile="$requested_profile"
  if [ -z "$profile" ]; then
    profile="$(get_env_value PACK_PROFILE)"
  fi
  if [ -z "$profile" ] || [[ "$profile" == *"请替换"* ]]; then
    profile="$(infer_default_profile)"
  fi

  case "$profile" in
    local-arm-dev)
      local current_cdp_endpoint
      local current_debug_range
      current_cdp_endpoint="$(get_env_value BOSS_CDP_ENDPOINT)"
      current_debug_range="$(get_env_value CHROME_DEBUG_PORT_RANGE)"
      set_env_value "PACK_PROFILE" "local-arm-dev"
      set_env_value "CHROME_AUTO_START" "false"
      if [ -z "$current_cdp_endpoint" ] \
        || [[ "$current_cdp_endpoint" == *"请替换"* ]] \
        || [ "$current_cdp_endpoint" = "http://127.0.0.1:9222" ]; then
        set_env_value "BOSS_CDP_ENDPOINT" "http://host.docker.internal:9222"
      fi
      # local-arm-dev uses the host Mac Chrome on 9222. Do not let Docker
      # publish the container CDP range on the same host ports, or Docker will
      # grab 127.0.0.1:9222 and Chrome cannot auto-start with remote debugging.
      if [ -z "$current_debug_range" ] \
        || [[ "$current_debug_range" == *"请替换"* ]] \
        || [ "$current_debug_range" = "9222-9999" ]; then
        set_env_value "CHROME_DEBUG_PORT_RANGE" "19222-19999"
      fi
      set_env_value "LICENSE_FILE" "/app/license/license.key"
      ;;
    server-amd64-prod)
      set_env_value "PACK_PROFILE" "server-amd64-prod"
      set_env_value "CHROME_AUTO_START" "true"
      set_env_value "BOSS_CDP_ENDPOINT" "http://127.0.0.1:9222"
      set_env_value "CHROME_DEBUG_PORT_RANGE" "9222-9999"
      set_env_value "LICENSE_FILE" "/app/license/license.key"
      ;;
    *)
      log_error "不支持的 PACK_PROFILE=${profile}，可选: local-arm-dev, server-amd64-prod"
      exit 1
      ;;
  esac
}

ensure_license_ready() {
  local profile
  local license_file

  ensure_data_dirs
  profile="$(get_env_value PACK_PROFILE)"
  profile="${profile:-server-amd64-prod}"
  license_file="$(get_env_value LICENSE_FILE)"

  if [ -z "$license_file" ]; then
    set_env_value "LICENSE_FILE" "/app/license/license.key"
    license_file="/app/license/license.key"
  fi

  if [ -f "data/license/license.key" ]; then
    return
  fi

  log_warn "未找到授权文件: data/license/license.key"
  echo "  将先启动后台；请打开管理后台并粘贴供应商发放的短激活码在线激活。"
  echo "  如客户现场不能访问激活服务器，可粘贴完整 signed license.key 内容离线兜底。"
  echo "  可在 .env 预置 LICENSE_ACTIVATION_SERVER_URL，或在激活页面手动填写。"
}

prepare_env() {
  local requested_profile="${1:-}"

  ensure_env_file
  ensure_app_version
  ensure_env_value "COMPOSE_PROJECT_NAME" "$DEFAULT_COMPOSE_PROJECT_NAME"
  ensure_env_value "IMAGE_REPOSITORY" "search-boss"
  ensure_env_value "UPDATE_CHANNEL" "stable"
  ensure_env_value "DB_PASSWORD" "$(generate_random)"
  ensure_env_value "AGENT_TOKEN" "$(generate_random)"
  ensure_env_value "SESSION_SECRET" "$(generate_random)"
  ensure_env_value "DB_USER" "search_boss"
  ensure_env_value "DB_NAME" "search_boss_ops"
  ensure_env_value "DB_PORT" "5432"
  ensure_env_value "PORT" "3000"
  ensure_env_value "CHROME_REMOTE_DEBUGGING_ADDRESS" "0.0.0.0"
  ensure_env_value "CHROME_DEBUG_PORT_RANGE" "9222-9999"
  ensure_env_value "CHROME_DEBUG_PORT_BIND" "127.0.0.1"
  ensure_update_defaults
  ensure_env_value "BOSS_CLI_ENABLED" "true"
  ensure_env_value "SOURCE_LOOP_ENABLED" "true"
  ensure_env_value "LLM_MODEL" "gpt-5.4"
  ensure_env_value "SEARCH_BOSS_MACHINE_ID" "$(detect_host_machine_id)"
  ensure_profile_defaults "$requested_profile"
  ensure_data_dirs

  log_info "配置文件已就绪: .env"
}

init_env() {
  prepare_env "${PACK_PROFILE:-}"
}

local_cdp_is_online() {
  curl -sf http://127.0.0.1:9222/json/version >/dev/null 2>&1
}

resolve_local_cdp_endpoint() {
  local profile
  local app_version
  local image
  local host_ip
  local ok

  profile="$(get_env_value PACK_PROFILE)"
  profile="${profile:-server-amd64-prod}"
  if [ "$profile" != "local-arm-dev" ]; then
    return
  fi

  app_version="$(get_env_value APP_VERSION)"
  app_version="${app_version:-1.0.0}"
  image="$(build_image_ref "$app_version")"

  host_ip="$(docker run --rm --add-host=host.docker.internal:host-gateway --entrypoint node "$image" -e "require('node:dns').promises.lookup('host.docker.internal').then(r => console.log(r.address)).catch(() => process.exit(1))" 2>/dev/null || true)"
  if [ -z "$host_ip" ]; then
    log_warn "未能解析 host.docker.internal，暂保留 BOSS_CDP_ENDPOINT=$(get_env_value BOSS_CDP_ENDPOINT)"
    return
  fi

  ok="$(docker run --rm --add-host=host.docker.internal:host-gateway --entrypoint node "$image" -e "fetch('http://${host_ip}:9222/json/version').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1 && echo yes || true)"
  if [ "$ok" = "yes" ]; then
    set_env_value "BOSS_CDP_ENDPOINT" "http://${host_ip}:9222"
    log_info "本地浏览器容器访问地址: http://${host_ip}:9222"
  else
    log_warn "容器暂无法访问宿主机 Chrome: http://${host_ip}:9222"
  fi
}

start_host_chrome() {
  if [ ! -f .env ]; then
    return
  fi

  local profile
  profile="$(get_env_value PACK_PROFILE)"
  profile="${profile:-server-amd64-prod}"

  if [ "$profile" != "local-arm-dev" ]; then
    return
  fi

  if local_cdp_is_online; then
    log_info "宿主机 Chrome CDP 已在线: http://127.0.0.1:9222"
    return
  fi

  if [ "$(uname -s)" != "Darwin" ]; then
    log_warn "当前不是 macOS，无法自动启动宿主机 Chrome；请手动以 --remote-debugging-port=9222 启动"
    return
  fi

  local chrome_bin="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  if [ ! -x "$chrome_bin" ]; then
    log_warn "未找到 Google Chrome.app，请安装 Chrome 后重新执行，或手动启动 CDP 浏览器"
    return
  fi

  log_info "正在启动宿主机 Chrome CDP（local-arm-dev）..."
  nohup "$chrome_bin" \
    --remote-debugging-address=0.0.0.0 \
    --remote-debugging-port=9222 \
    --remote-allow-origins='*' \
    --user-data-dir="${HOME}/.search-boss-chrome-profile" \
    >/tmp/search-boss-chrome.log 2>&1 &

  local retries=10
  while [ $retries -gt 0 ]; do
    if local_cdp_is_online; then
      log_info "宿主机 Chrome CDP 已启动"
      return
    fi
    retries=$((retries - 1))
    sleep 1
  done

  log_warn "宿主机 Chrome CDP 未确认在线；请检查 /tmp/search-boss-chrome.log"
}

start() {
  init_env
  ensure_data_dirs
  migrate_legacy_compose_volumes
  ensure_license_ready
  start_host_chrome
  local port
  port="$(get_env_value PORT)"
  port="${port:-3000}"

  log_info "正在启动服务..."
  docker compose up -d

  log_info "等待容器启动..."
  local retries=30
  while [ $retries -gt 0 ]; do
    if curl -sf "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
      log_info "容器已启动"
      break
    fi
    retries=$((retries - 1))
    sleep 2
  done

  if [ $retries -eq 0 ]; then
    log_warn "容器启动超时，请检查日志: docker compose logs search-boss"
  fi

  echo ""
  log_info "=============================="
  log_info " $APP_NAME 容器已启动"
  log_info " 访问地址: http://localhost:${port}"
  log_info "=============================="
}

sync_postgres_password_from_env() {
  local db_user
  local db_name
  local db_password
  local password_sql

  db_user="$(get_env_value DB_USER)"
  db_name="$(get_env_value DB_NAME)"
  db_password="$(get_env_value DB_PASSWORD)"
  db_user="${db_user:-search_boss}"
  db_name="${db_name:-search_boss_ops}"

  if [ -z "$db_password" ]; then
    return
  fi

  if [ -z "$(docker compose ps -q postgres 2>/dev/null)" ]; then
    return
  fi

  password_sql="${db_password//\'/\'\'}"
  if docker compose exec -T -u postgres postgres psql -U "$db_user" -d "$db_name" \
    -v ON_ERROR_STOP=1 \
    -c "ALTER USER \"${db_user}\" WITH PASSWORD '${password_sql}';" \
    >/dev/null 2>&1; then
    log_info "数据库密码已与当前 .env 对齐"
  else
    log_warn "未能自动同步数据库密码；如复用旧数据卷，请确认 .env 中 DB_PASSWORD 与旧库一致"
  fi
}

stop() {
  log_info "正在停止服务..."
  docker compose down
  log_info "服务已停止"
}

restart() {
  stop
  start_host_chrome
  start
}

db_setup() {
  init_env
  log_info "正在执行数据库迁移..."
  sync_postgres_password_from_env
  docker compose exec search-boss node scripts/setup-db.js
  log_info "数据库迁移完成"
}

db_status() {
  init_env
  log_info "数据库迁移状态:"
  docker compose exec search-boss node scripts/setup-db.js --status
}

sync_local_browser_endpoint() {
  local profile
  local endpoint
  local endpoint_sql
  local db_user
  local db_name

  profile="$(get_env_value PACK_PROFILE)"
  profile="${profile:-server-amd64-prod}"
  if [ "$profile" != "local-arm-dev" ]; then
    return
  fi

  endpoint="$(get_env_value BOSS_CDP_ENDPOINT)"
  if [ -z "$endpoint" ]; then
    return
  fi

  db_user="$(get_env_value DB_USER)"
  db_name="$(get_env_value DB_NAME)"
  db_user="${db_user:-search_boss}"
  db_name="${db_name:-search_boss_ops}"
  endpoint_sql="${endpoint//\'/\'\'}"

  docker compose exec -T postgres psql -U "$db_user" -d "$db_name" \
    -c "update browser_instances set cdp_endpoint = '${endpoint_sql}', status = 'idle' where cdp_endpoint in ('http://127.0.0.1:9222', 'http://host.docker.internal:9222') or cdp_endpoint is null;" \
    >/dev/null 2>&1 || true
}

status() {
  local port
  port="$(get_env_value PORT)"
  port="${port:-3000}"
  echo ""
  log_info "服务状态:"
  docker compose ps
  echo ""

  if curl -sf "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
    log_info "API 健康检查: 正常"
  else
    log_warn "API 健康检查: 不可用"
  fi

  local cdp_endpoint
  local profile
  cdp_endpoint="$(get_env_value BOSS_CDP_ENDPOINT)"
  cdp_endpoint="${cdp_endpoint:-http://127.0.0.1:9222}"
  profile="$(get_env_value PACK_PROFILE)"
  profile="${profile:-server-amd64-prod}"
  if [ "$profile" = "local-arm-dev" ] \
    && docker compose exec -T search-boss node -e "fetch('${cdp_endpoint}/json/version').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
    log_info "Chrome CDP: 在线"
  elif [ "$profile" != "local-arm-dev" ] \
    && docker compose exec -T search-boss node -e "fetch('${cdp_endpoint}/json/version').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
    log_info "Chrome CDP: 在线"
  elif [ "$profile" = "local-arm-dev" ]; then
    log_warn "Chrome CDP: 离线 (local-arm-dev 会自动拉起宿主机 Chrome；若仍离线，请执行 ./install.sh restart 并检查 /tmp/search-boss-chrome.log)"
  else
    log_warn "Chrome CDP: 离线 (server-amd64-prod 请检查容器日志: docker compose logs search-boss)"
  fi
}

logs() {
  docker compose logs -f --tail=100 "${@:-}"
}

backup_data_dir_archive() {
  local data_subdir="$1"
  local archive_path="$2"
  local label="$3"
  local source_dir="data/${data_subdir}"
  local error_path="${archive_path}.err"

  if [ ! -d "$source_dir" ] || [ -z "$(find "$source_dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
    return
  fi

  if tar czf "$archive_path" -C data "$data_subdir" 2>"$error_path"; then
    rm -f "$error_path"
    return
  fi

  rm -f "$archive_path"
  log_warn "${label}备份失败，已跳过，不影响升级流程；详情: $(head -1 "$error_path" 2>/dev/null || true)"
  rm -f "$error_path"
}

backup_license_archive() {
  local backup_dir="$1"

  if [ ! -d data/license ] || [ -z "$(find data/license -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
    return
  fi

  # license.key/install-id may be written by the root user inside the container
  # with restrictive permissions. Prefer archiving through the running app
  # container so customer upgrades do not fail on host-side Permission denied.
  if docker compose ps -q search-boss >/dev/null 2>&1 \
    && docker compose exec -T search-boss test -d /app/license >/dev/null 2>&1; then
    if docker compose exec -T search-boss tar czf - -C /app license > "$backup_dir/license.tar.gz" 2>"$backup_dir/license.tar.gz.err"; then
      rm -f "$backup_dir/license.tar.gz.err"
      return
    fi
    rm -f "$backup_dir/license.tar.gz"
    log_warn "容器内授权文件备份失败，尝试宿主机兜底备份；详情: $(head -1 "$backup_dir/license.tar.gz.err" 2>/dev/null || true)"
    rm -f "$backup_dir/license.tar.gz.err"
  fi

  backup_data_dir_archive "license" "$backup_dir/license.tar.gz" "授权文件"
}

backup() {
  init_env
  local backup_dir="backups/$(date +%Y%m%d-%H%M%S)"
  local db_user
  local db_name
  db_user="$(get_env_value DB_USER)"
  db_name="$(get_env_value DB_NAME)"
  db_user="${db_user:-search_boss}"
  db_name="${db_name:-search_boss_ops}"
  mkdir -p "$backup_dir"

  log_info "正在备份数据..."
  if [ -n "$(docker compose ps -q postgres 2>/dev/null)" ] \
    && docker compose exec -T postgres pg_isready -U "$db_user" -d "$db_name" >/dev/null 2>&1; then
    docker compose exec -T postgres pg_dump -U "$db_user" "$db_name" \
      > "$backup_dir/database.sql"
  else
    log_warn "PostgreSQL 未运行或未就绪，跳过 database.sql；文件类数据仍会备份"
  fi

  backup_data_dir_archive "resumes" "$backup_dir/resumes.tar.gz" "简历文件"
  backup_license_archive "$backup_dir"
  backup_data_dir_archive "chrome-profile" "$backup_dir/chrome-profile.tar.gz" "Chrome Profile"

  cp .env "$backup_dir/env.backup"
  log_info "备份完成: $backup_dir"
  ls -lh "$backup_dir/"
}

restore() {
  local backup_dir="${1:-}"
  local db_user
  local db_name

  if [ -z "$backup_dir" ] || [ ! -d "$backup_dir" ]; then
    log_error "请指定备份目录，例如: ./install.sh restore backups/20260403-120000"
    exit 1
  fi

  init_env
  ensure_data_dirs
  log_warn "恢复前将先创建当前状态备份；不会删除现有 data/ 目录"
  backup

  db_user="$(get_env_value DB_USER)"
  db_name="$(get_env_value DB_NAME)"
  db_user="${db_user:-search_boss}"
  db_name="${db_name:-search_boss_ops}"

  if [ -f "$backup_dir/env.backup" ]; then
    cp "$backup_dir/env.backup" ".env.restored"
    log_info "已保存备份环境文件到 .env.restored（请人工核对后再覆盖 .env）"
  fi

  if [ -f "$backup_dir/resumes.tar.gz" ]; then
    tar xzf "$backup_dir/resumes.tar.gz" -C data
    log_info "已恢复 data/resumes"
  fi

  if [ -f "$backup_dir/license.tar.gz" ]; then
    tar xzf "$backup_dir/license.tar.gz" -C data
    log_info "已恢复 data/license"
  fi

  if [ -f "$backup_dir/chrome-profile.tar.gz" ]; then
    tar xzf "$backup_dir/chrome-profile.tar.gz" -C data
    log_info "已恢复 data/chrome-profile"
  fi

  if [ -f "$backup_dir/database.sql" ]; then
    log_info "正在恢复数据库 SQL..."
    docker compose up -d postgres
    local retries=30
    while [ $retries -gt 0 ]; do
      if docker compose exec -T postgres pg_isready -U "$db_user" -d "$db_name" >/dev/null 2>&1; then
        break
      fi
      retries=$((retries - 1))
      sleep 2
    done
    if [ $retries -eq 0 ]; then
      log_error "PostgreSQL 未就绪，无法恢复 database.sql"
      exit 1
    fi
    cat "$backup_dir/database.sql" | docker compose exec -T postgres psql -U "$db_user" -d "$db_name"
    log_info "数据库恢复完成"
  else
    log_warn "未找到 database.sql，跳过数据库恢复"
  fi
}

doctor() {
  local port
  local compose_project

  check_docker
  init_env
  ensure_data_dirs

  compose_project="$(get_env_value COMPOSE_PROJECT_NAME)"
  compose_project="${compose_project:-$DEFAULT_COMPOSE_PROJECT_NAME}"
  if [ "$compose_project" != "$DEFAULT_COMPOSE_PROJECT_NAME" ]; then
    log_warn "COMPOSE_PROJECT_NAME=${compose_project}，建议保持 ${DEFAULT_COMPOSE_PROJECT_NAME} 以稳定升级路径"
  else
    log_info "Compose 项目名稳定: ${compose_project}"
  fi

  docker compose config >/dev/null
  log_info "Compose 配置校验通过"

  for dir in data/resumes data/license data/chrome-profile data/chrome-downloads; do
    if [ -d "$dir" ]; then
      log_info "数据目录存在: $dir"
    else
      log_warn "数据目录缺失: $dir"
    fi
  done

  local pgvol
  pgvol="$(pgdata_volume_name)"
  if docker volume inspect "$pgvol" >/dev/null 2>&1; then
    log_info "PostgreSQL 具名卷存在: $pgvol"
  else
    log_warn "PostgreSQL 具名卷缺失: $pgvol（首次 setup 时会自动创建）"
  fi

  port="$(get_env_value PORT)"
  port="${port:-3000}"
  if docker compose ps >/dev/null 2>&1; then
    docker compose ps
  fi
  if curl -sf "http://127.0.0.1:${port}/health" >/dev/null 2>&1; then
    log_info "API 健康检查: 正常"
  else
    log_warn "API 健康检查: 当前不可用（如果服务未启动可忽略）"
  fi
}

upgrade_offline() {
  check_docker
  init_env
  log_info "升级前创建备份..."
  backup
  load_images
  migrate_legacy_compose_volumes
  docker compose up -d
  log_info "离线升级完成"
  status
}

update_online() {
  online_update "$@"
}

rollback() {
  local backup_dir="${1:-}"

  if [ -z "$backup_dir" ]; then
    log_error "请指定回滚备份目录，例如: ./install.sh rollback backups/20260403-120000"
    echo "可用备份:"
    find backups -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort || true
    exit 1
  fi

  restore "$backup_dir"
  docker compose up -d
  log_info "回滚流程完成: $backup_dir"
  status
}

# 一次性把早期版本遗留的宿主 bind 数据 ./data/postgres 迁移到 Docker 具名卷,然后启动服务。
# 主要用于「从使用 bind 挂载的早期版本升级到具名卷版本后系统显示为空库」的修复:此时
# 客户机器上冻结的旧 install.sh 已用空卷起过一次库,需用本命令把真实数据搬进卷。
#   ./install.sh migrate-pgdata          # 仅当目标卷为空时迁移(安全默认)
#   ./install.sh migrate-pgdata --force  # 目标卷已是空库时,删卷后用 ./data/postgres 覆盖
migrate_pgdata_command() {
  local force="${1:-}"
  local vol

  check_docker
  init_env
  vol="$(pgdata_volume_name)"

  if [ ! -f data/postgres/PG_VERSION ]; then
    log_error "未发现旧 bind 挂载数据 ./data/postgres(无 PG_VERSION),无需迁移"
    exit 1
  fi

  log_info "停止服务以安全迁移数据库数据..."
  docker compose down >/dev/null 2>&1 || true

  if ! docker_volume_is_empty "$vol"; then
    if [ "$force" = "--force" ]; then
      log_warn "--force:目标具名卷 ${vol} 已有数据(多为升级后自动生成的空库),将删除后用 ./data/postgres 覆盖"
      docker volume rm "$vol" >/dev/null 2>&1 || true
    else
      log_error "目标具名卷 ${vol} 已有数据,已中止以防覆盖。"
      log_error "若该卷是升级时自动建的空库、需用旧 bind 数据覆盖,请执行: ./install.sh migrate-pgdata --force"
      log_error "若旧数据已无用,也可改用升级前备份恢复: ./install.sh restore backups/<升级前时间戳>"
      exit 1
    fi
  fi

  migrate_pgdata_to_named_volume
  if docker_volume_is_empty "$vol"; then
    log_error "迁移后具名卷 ${vol} 仍为空,迁移未成功;请检查 ./data/postgres 是否为有效集群"
    exit 1
  fi

  log_info "数据库数据已迁移到具名卷 ${vol}。正在启动服务..."
  start
}

open_admin_url() {
  local port
  port="$(get_env_value PORT)"
  port="${port:-3000}"
  local url="http://localhost:${port}"
  if command -v xdg-open &>/dev/null; then
    xdg-open "$url" 2>/dev/null &
  elif command -v open &>/dev/null; then
    open "$url" 2>/dev/null &
  else
    log_info "请在浏览器中打开: $url"
  fi
}

setup_common() {
  local requested_profile="${1:-}"
  local port

  check_docker
  prepare_env "$requested_profile"
  load_images
  start_host_chrome
  resolve_local_cdp_endpoint
  start

  log_info "正在执行数据库迁移..."
  sync_postgres_password_from_env
  docker compose exec search-boss node scripts/setup-db.js
  log_info "数据库迁移完成"
  sync_local_browser_endpoint

  status
  open_admin_url
  port="$(get_env_value PORT)"
  port="${port:-3000}"

  echo ""
  log_info "========================================="
  log_info " 安装完成"
  log_info " 访问地址: http://localhost:${port}"
  log_info " 下一步: 创建管理员 → 粘贴激活码完成授权 → 配置 LLM → 登录 BOSS"
  log_info "========================================="
  echo ""
}

setup() {
  setup_common "${PACK_PROFILE:-}"
}

setup_local() {
  setup_common "local-arm-dev"
}

setup_server() {
  setup_common "server-amd64-prod"
}

usage() {
  echo ""
  echo "search-boss 企业版安装管理工具"
  echo ""
  echo "最简首次安装:"
  echo "  ./install.sh setup           # 自动按交付包 profile 一键安装"
  echo "  ./install.sh setup-local     # 强制本地 Mac/ARM + 宿主机 Chrome"
  echo "  ./install.sh setup-server    # 强制 AMD64 服务器 + 容器内 Chrome"
  echo ""
  echo "常用命令:"
  echo "  start          启动所有服务"
  echo "  stop           停止所有服务"
  echo "  restart        重启所有服务"
  echo "  status         查看服务状态"
  echo "  logs [服务名]  查看日志 (可选: search-boss, postgres)"
  echo "  db-setup       初始化/升级数据库表结构（兼容旧命令）"
  echo "  db-migrate     执行数据库版本化迁移"
  echo "  db-status      查看数据库迁移状态"
  echo "  load-images    导入离线 Docker 镜像"
  echo "  backup         备份数据库和简历文件"
  echo "  restore DIR    从备份恢复（恢复前自动备份当前状态）"
  echo "  update [版本]   在线拉取明确版本镜像并升级（也可由 UPDATE_CHECK_URL 获取版本）"
  echo "  update-online [版本]  同 update，兼容旧命令名"
  echo "  upgrade [版本|tar.gz] 无参数=使用当前包内离线镜像升级；tar.gz=导入新离线包；版本=在线升级"
  echo "  migrate-pgdata [--force] 把早期 bind 挂载的 ./data/postgres 一次性迁移到具名卷(升级后修复空库用)"
  echo "  rollback DIR   从备份目录回滚并重建容器"
  echo "  doctor         检查 Docker、Compose、数据目录和健康状态"
  echo ""
}

case "${1:-}" in
  setup)          setup ;;
  setup-local)    setup_local ;;
  setup-server)   setup_server ;;
  start)          check_docker; start_host_chrome; start ;;
  stop)           stop ;;
  restart)        restart ;;
  status)         status ;;
  logs)           shift; logs "$@" ;;
  db-setup)       db_setup ;;
  db-migrate)     db_setup ;;
  db-status)      db_status ;;
  load-images)    check_docker; load_images ;;
  backup)         backup ;;
  restore)        shift; restore "${1:-}" ;;
  update)         shift; online_update "${1:-}" ;;
  update-online)  shift; online_update "${1:-}" ;;
  upgrade)        shift; upgrade "${1:-}" ;;
  migrate-pgdata) shift; migrate_pgdata_command "${1:-}" ;;
  rollback)       shift; rollback "${1:-}" ;;
  doctor)         doctor ;;
  *)              usage ;;
esac
