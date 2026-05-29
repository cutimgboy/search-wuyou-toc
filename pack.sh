#!/usr/bin/env bash
#
# search-boss 企业版交付包构建脚本
# 用法: ./pack.sh [版本号]
# 示例: ./pack.sh 1.0.0
#
# 构建当前机器架构镜像 + 导出离线镜像 + 组装交付目录。
# 注意: 本脚本只准备 dist/<name>/ 通用交付目录，不生成最终 tar.gz。
# 最终 tar.gz 由 deliver.sh 生成；默认不注入客户授权，客户安装后在后台粘贴激活码。
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

VERSION="${1:-1.0.0}"
PACK_NAME="search-boss-enterprise-v${VERSION}"
PACK_DIR="dist/${PACK_NAME}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*"; }

set_env_default() {
  local file="$1"
  local key="$2"
  local value="$3"

  if grep -q "^${key}=" "$file"; then
    sed -i.bak "s|^${key}=.*|${key}=${value}|g" "$file" 2>/dev/null \
      || sed -i '' "s|^${key}=.*|${key}=${value}|g" "$file"
    rm -f "${file}.bak"
  else
    printf '\n%s=%s\n' "$key" "$value" >> "$file"
  fi
}


CUSTOMER_LICENSE_FORBIDDEN_REGEX='LICENSE_SERVER_(ENABLED|STORE_FILE|ADMIN_TOKEN|PRIVATE_KEY(_FILE)?)|/api/license-server/(codes|admin)|src/services/license-server-(service|store)\.js|scripts/license-server-cli\.js|license-server-(service|store|cli)\.js'

fail_forbidden_license_hits() {
  local label="$1"
  local hits="$2"

  if [ -n "$hits" ]; then
    log_error "客户交付边界审计失败：${label} 中存在供应商授权服务器代码/配置"
    printf '%s\n' "$hits"
    log_error "供应商发码、吊销、签名和管理接口只能存在于独立仓库: ../search-boss-license-server"
    exit 1
  fi
}

audit_customer_license_boundary() {
  local package_hits
  local image_hits

  log_info "客户交付边界审计：确认无供应商授权服务器代码/配置..."
  package_hits=$(grep -RIE "${CUSTOMER_LICENSE_FORBIDDEN_REGEX}" \
    "${PACK_DIR}/docker-compose.yml" \
    "${PACK_DIR}/install.sh" \
    "${PACK_DIR}/.env.template" \
    2>/dev/null || true)
  fail_forbidden_license_hits "交付配置" "$package_hits"

  image_hits=$(docker run --rm --entrypoint sh "search-boss:${VERSION}" -c \
    "find /app -type f \\( -name 'license-server-service.js' -o -name 'license-server-store.js' -o -name 'license-server-cli.js' -o -name 'license-server-service.jsc' -o -name 'license-server-store.jsc' -o -name 'license-server-cli.jsc' \\) 2>/dev/null; \
     grep -rsE 'LICENSE_SERVER_(ENABLED|STORE_FILE|ADMIN_TOKEN|PRIVATE_KEY(_FILE)?)|/api/license-server/(codes|admin)' /app/src /app/scripts /app/public 2>/dev/null || true")
  fail_forbidden_license_hits "镜像" "$image_hits"

  log_info "  审计通过：客户交付不包含供应商授权服务器代码/配置"
}

# --- 前置检查 ---
if ! docker info &>/dev/null 2>&1; then
  log_error "Docker daemon 未启动"
  exit 1
fi

# 检测本机架构
NATIVE_ARCH=$(uname -m)
case "$NATIVE_ARCH" in
  x86_64|amd64)  BUILD_ARCH="amd64" ;;
  aarch64|arm64) BUILD_ARCH="arm64" ;;
  *)             BUILD_ARCH="amd64" ;;
esac

# 浏览器打包策略：
# - 本地 Apple Silicon/ARM 默认不内置 Linux 浏览器，运行时连宿主机 Chrome CDP。
# - AMD64 服务器默认内置 Ubuntu 24.04 可用的 Google Chrome stable。
PACK_PROFILE="${PACK_PROFILE:-}"
GOOGLE_CHROME_VERSION="${GOOGLE_CHROME_VERSION:-147.0.7727.116-1}"
CHROME_AUTO_START_DEFAULT="true"
BOSS_CDP_ENDPOINT_DEFAULT="http://127.0.0.1:9222"
if [ -z "$PACK_PROFILE" ]; then
  case "$BUILD_ARCH" in
    arm64) PACK_PROFILE="local-arm-dev" ;;
    amd64) PACK_PROFILE="server-amd64-prod" ;;
  esac
fi

case "$PACK_PROFILE" in
  local-arm-dev|server-amd64-prod) ;;
  *)
    log_error "不支持的 PACK_PROFILE=${PACK_PROFILE}，可选: local-arm-dev, server-amd64-prod"
    exit 1
    ;;
esac

if [ "$PACK_PROFILE" = "server-amd64-prod" ] && [ "$BUILD_ARCH" != "amd64" ]; then
  log_error "server-amd64-prod 只能在 amd64 机器上构建（bytenode 字节码与 CPU 架构绑定，Google Chrome Linux apt 包也是 amd64-only）。"
  log_error "请在新 Ubuntu 服务器执行: PACK_PROFILE=server-amd64-prod ./pack.sh ${VERSION}"
  exit 1
fi

log_info "========================================="
log_info " 构建 search-boss 企业版交付包"
log_info " 版本: ${VERSION}"
log_info " 架构: ${BUILD_ARCH}"
log_info " 浏览器配置: ${PACK_PROFILE}"
log_info "========================================="
echo ""
log_warn "bytenode (.jsc) 字节码与 CPU 架构绑定，只能构建当前架构的镜像"
log_warn "如需其他架构，请在对应架构的机器上重新构建"
if [ "$PACK_PROFILE" = "local-arm-dev" ]; then
  CHROME_AUTO_START_DEFAULT="false"
  BOSS_CDP_ENDPOINT_DEFAULT="http://host.docker.internal:9222"
  log_warn "local-arm-dev 将不在镜像内安装浏览器；运行时使用宿主机 Chrome: http://host.docker.internal:9222"
else
  log_info "server-amd64-prod 将安装 Google Chrome stable ${GOOGLE_CHROME_VERSION}"
fi
echo ""

# --- Step 1: 构建当前架构 Docker 镜像 ---
# 客户交付镜像必须剥离 tunnel 子系统（云端浏览器+客户侧出口反向隧道）。
# 仅在供应商内部测试构建时才允许 WITH_TUNNEL=true。
WITH_TUNNEL="${WITH_TUNNEL:-false}"
if [ "$WITH_TUNNEL" = "true" ]; then
  log_warn "WITH_TUNNEL=true —— 正在构建供应商内部镜像，禁止用于客户交付"
else
  log_info "WITH_TUNNEL=false —— 客户交付镜像将剥离 tunnel 子系统"
fi

log_info "[1/4] 构建 Docker 镜像 (含 bytenode 源码编译)..."

if [ "$PACK_PROFILE" = "server-amd64-prod" ]; then
  log_info "  准备 Google Chrome 离线 deb (${GOOGLE_CHROME_VERSION})..."
  GOOGLE_CHROME_VERSION="$GOOGLE_CHROME_VERSION" bash ./scripts/fetch-chrome-deb.sh
fi

# 默认复用 Docker 层缓存以加速构建:源码/依赖变化时对应层会自动失效重建,
# 系统依赖层(apt 装 nodejs、npm ci 等)在未变动时直接命中缓存,不再每次重下重装。
# 正式纯净发版可用 NO_CACHE=true 强制全量重建。
NO_CACHE="${NO_CACHE:-false}"
CACHE_FLAG=""
if [ "$NO_CACHE" = "true" ]; then
  CACHE_FLAG="--no-cache"
  log_warn "NO_CACHE=true —— 全量纯净构建(不使用缓存),耗时较长"
else
  log_info "复用 Docker 层缓存加速构建(改了源码会自动重编译;正式纯净发版用 NO_CACHE=true)"
fi

docker build ${CACHE_FLAG} --platform "linux/${BUILD_ARCH}" \
  --build-arg "WITH_TUNNEL=${WITH_TUNNEL}" \
  --build-arg "USE_CN_MIRROR=${USE_CN_MIRROR:-true}" \
  --build-arg "BROWSER_PROFILE=${PACK_PROFILE}" \
  --build-arg "GOOGLE_CHROME_VERSION=${GOOGLE_CHROME_VERSION}" \
  --build-arg "CHROME_AUTO_START_DEFAULT=${CHROME_AUTO_START_DEFAULT}" \
  --build-arg "BOSS_CDP_ENDPOINT_DEFAULT=${BOSS_CDP_ENDPOINT_DEFAULT}" \
  -t "search-boss:${VERSION}" \
  -f Dockerfile .
log_info "  search-boss:${VERSION} (${BUILD_ARCH}, ${PACK_PROFILE}) 构建完成"

# --- Step 2: 准备交付目录 ---
log_info "[2/4] 准备交付目录..."
rm -rf "${PACK_DIR}"
mkdir -p "${PACK_DIR}/images"
# 数据库改用 Docker 具名卷,不再在交付包预置数据库空目录。
mkdir -p "${PACK_DIR}/data/license"
mkdir -p "${PACK_DIR}/data/resumes"
mkdir -p "${PACK_DIR}/data/chrome-profile"
mkdir -p "${PACK_DIR}/data/chrome-downloads"
mkdir -p "${PACK_DIR}/backups"

# --- Step 3: 导出离线镜像 ---
log_info "[3/4] 导出离线镜像..."

docker save "search-boss:${VERSION}" -o "${PACK_DIR}/images/search-boss-${VERSION}.tar"
log_info "  导出 search-boss:${VERSION} ($(du -sh "${PACK_DIR}/images/search-boss-${VERSION}.tar" | cut -f1))"

POSTGRES_IMAGE="postgres:16.13-alpine"
docker pull --platform "linux/${BUILD_ARCH}" "${POSTGRES_IMAGE}" 2>/dev/null || true
docker save "${POSTGRES_IMAGE}" -o "${PACK_DIR}/images/postgres-16.13-alpine.tar"
log_info "  导出 ${POSTGRES_IMAGE} ($(du -sh "${PACK_DIR}/images/postgres-16.13-alpine.tar" | cut -f1))"

# --- Step 4: 复制交付文件 (不含源码) ---
log_info "[4/4] 复制交付文件..."
cp docker-compose.yml "${PACK_DIR}/"
cp install.sh "${PACK_DIR}/"
chmod +x "${PACK_DIR}/install.sh"
cp .env.template "${PACK_DIR}/"
cp DEPLOY.md "${PACK_DIR}/"

# 将版本号写入 docker-compose.yml 的默认值
sed -i.bak -E "s|APP_VERSION:-[^}]+|APP_VERSION:-${VERSION}|g" "${PACK_DIR}/docker-compose.yml" 2>/dev/null \
  || sed -i '' -E "s|APP_VERSION:-[^}]+|APP_VERSION:-${VERSION}|g" "${PACK_DIR}/docker-compose.yml"
rm -f "${PACK_DIR}/docker-compose.yml.bak"

# 将本次打包 profile 写入交付 env 模板，避免本地 ARM 包误启动容器内浏览器。
set_env_default "${PACK_DIR}/.env.template" "APP_VERSION" "${VERSION}"
set_env_default "${PACK_DIR}/.env.template" "IMAGE_REGISTRY" "${IMAGE_REGISTRY:-}"
set_env_default "${PACK_DIR}/.env.template" "IMAGE_REPOSITORY" "${IMAGE_REPOSITORY:-search-boss}"
set_env_default "${PACK_DIR}/.env.template" "IMAGE_TAG" ""
set_env_default "${PACK_DIR}/.env.template" "UPDATE_CHANNEL" "${UPDATE_CHANNEL:-stable}"
set_env_default "${PACK_DIR}/.env.template" "UPDATE_CHECK_URL" "${UPDATE_CHECK_URL:-}"
set_env_default "${PACK_DIR}/.env.template" "SELF_UPGRADE_ENABLED" "${SELF_UPGRADE_ENABLED:-false}"
set_env_default "${PACK_DIR}/.env.template" "PACK_PROFILE" "${PACK_PROFILE}"
if [ "$PACK_PROFILE" = "local-arm-dev" ]; then
  set_env_default "${PACK_DIR}/.env.template" "CHROME_AUTO_START" "false"
  set_env_default "${PACK_DIR}/.env.template" "BOSS_CDP_ENDPOINT" "http://host.docker.internal:9222"
  # local-arm-dev connects to host Chrome on 9222. Keep Docker's unused
  # container-CDP publication away from 9222 so it cannot block host Chrome.
  set_env_default "${PACK_DIR}/.env.template" "CHROME_DEBUG_PORT_RANGE" "19222-19999"
  set_env_default "${PACK_DIR}/.env.template" "LICENSE_FILE" "/app/license/license.key"
  set_env_default "${PACK_DIR}/.env.template" "LICENSE_ACTIVATION_SERVER_URL" ""
else
  set_env_default "${PACK_DIR}/.env.template" "CHROME_AUTO_START" "true"
  set_env_default "${PACK_DIR}/.env.template" "BOSS_CDP_ENDPOINT" "http://127.0.0.1:9222"
  set_env_default "${PACK_DIR}/.env.template" "CHROME_DEBUG_PORT_RANGE" "9222-9999"
  set_env_default "${PACK_DIR}/.env.template" "LICENSE_FILE" "/app/license/license.key"
  set_env_default "${PACK_DIR}/.env.template" "LICENSE_ACTIVATION_SERVER_URL" ""
fi

log_info "[5/5] 交付目录审计：确认无供应商授权服务器残留..."
AUDIT_TARGETS=(
  "${PACK_DIR}/docker-compose.yml"
  "${PACK_DIR}/install.sh"
  "${PACK_DIR}/.env.template"
)
if grep -RInE "LICENSE_SERVER_|license-server-(service|store|cli)|/api/license-server/codes|licenseServer(Service|Admin|Store|Private)" "${AUDIT_TARGETS[@]}" >/tmp/search-boss-license-server-audit.$$ 2>/dev/null; then
  log_error "交付目录审计失败：检测到供应商授权服务器残留"
  cat /tmp/search-boss-license-server-audit.$$
  rm -f /tmp/search-boss-license-server-audit.$$
  exit 1
fi
rm -f /tmp/search-boss-license-server-audit.$$

echo ""

# --- Step 5: 客户交付授权边界审计（必须无供应商发码/签名/管理能力）---
audit_customer_license_boundary

echo ""

# --- Step 6: 镜像审计（客户交付模式下必须无 tunnel 残留） ---
if [ "$WITH_TUNNEL" != "true" ]; then
  log_info "[6/6] 镜像审计：确认无 tunnel 残留..."
  AUDIT_HITS=$(docker run --rm --entrypoint sh "search-boss:${VERSION}" -c \
    "find /app -type f \( -name 'tunnel-*' -o -name 'socks5-*' -o -name 'tunnel-setup.html' -o -name 'license-server-*' -o -name 'generate-license.js' \) 2>/dev/null; \
     grep -rsE '/tunnel/(ws|pac|setup|install|client)|LICENSE_SERVER_|license-server-service|license-server-store|license-server-cli|generate-license\.js' /app/src /app/public /app/scripts /app/docker-compose.yml /app/.env.template 2>/dev/null || true" \
    | tr -d '[:space:]')
  if [ -n "$AUDIT_HITS" ]; then
    log_error "镜像审计失败：检测到 tunnel 或供应商授权服务器残留"
    docker run --rm --entrypoint sh "search-boss:${VERSION}" -c \
      "find /app -type f \( -name 'tunnel-*' -o -name 'socks5-*' -o -name 'tunnel-setup.html' -o -name 'license-server-*' -o -name 'generate-license.js' \); \
       grep -rsE '/tunnel/(ws|pac|setup|install|client)|LICENSE_SERVER_|license-server-service|license-server-store|license-server-cli|generate-license\.js' /app/src /app/public /app/scripts /app/docker-compose.yml /app/.env.template || true"
    exit 1
  fi
  log_info "  审计通过：镜像内无 tunnel / 供应商授权服务器残留"
else
  log_warn "[6/6] 跳过镜像审计（WITH_TUNNEL=true）"
fi

echo ""
log_info "交付目录已就绪: ${PACK_DIR}/"
log_info "架构: ${BUILD_ARCH}"
log_info "浏览器配置: ${PACK_PROFILE}"
log_info "授权服务器: 已剥离（独立仓库 ../search-boss-license-server）"
log_info "更新策略: 离线包内置 search-boss:${VERSION}；在线更新需显式版本号/UPDATE_CHECK_URL，禁止 latest"
log_info "Tunnel 子系统: $([ "$WITH_TUNNEL" = "true" ] && echo "已包含（内部）" || echo "已剥离（客户交付）")"
log_info "下一步: 通过 deliver.sh 生成通用交付包；授权码由独立供应商授权服务器签发"
