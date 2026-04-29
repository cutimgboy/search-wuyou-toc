#!/usr/bin/env bash
#
# search-boss 企业版一键交付脚本
#
# 用法:
#   ./deliver.sh [选项]
#
# 完整流程: 跑测试 → 构建通用镜像/目录 → 授权边界自检 → 原子打包 → 生成校验和
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*"; }

cleanup() {
  if [ -n "${STAGING_TAR:-}" ] && [ -f "$STAGING_TAR" ]; then
    rm -f "$STAGING_TAR"
  fi
}
trap cleanup EXIT

# ---- 参数解析 ----
VERSION="1.0.0"
SKIP_TESTS=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --customer)       log_error "客户交付包不再支持本地预置授权；请在独立授权服务器项目签发激活码"; exit 1 ;;
    --version)        VERSION="$2"; shift 2 ;;
    --skip-tests)     SKIP_TESTS=true; shift ;;
    --help|-h)
      echo ""
      echo "search-boss 企业版一键交付"
      echo ""
      echo "用法: ./deliver.sh [选项]"
      echo ""
      echo "默认生成不含客户授权的通用安装包；客户安装后在后台粘贴激活码。"
      echo "--customer 已移除；授权由独立供应商授权服务器发放。"
      echo ""
      echo "选项:"
      echo "  --version <版本号>         版本号 (默认: 1.0.0)"
      echo "  --customer <名称>          已移除：客户仓库不再生成或预置授权"
      echo "  --skip-tests               跳过测试闸门 (不推荐)"
      echo ""
      echo "示例:"
      echo "  # 推荐：通用交付包，客户安装后激活"
      echo "  ./deliver.sh --version 1.0.0"
      echo ""
      echo "  # signed license 由独立供应商授权服务器/CLI 生成，不在客户仓库执行"
      echo ""
      exit 0
      ;;
    *) log_error "未知参数: $1"; exit 1 ;;
  esac
done

# ---- 校验 Docker ----
if ! docker info &>/dev/null 2>&1; then
  log_error "Docker daemon 未启动"
  exit 1
fi

PACK_NAME="search-boss-enterprise-v${VERSION}"
FINAL_TAR="dist/${PACK_NAME}.tar.gz"
STAGING_TAR="dist/.${PACK_NAME}.tar.gz.staging"

echo ""
log_info "========================================="
log_info " 一键交付: 通用激活包"
log_info "========================================="
echo ""
log_info "  版本:     ${VERSION}"
log_info "  授权:     不预置；客户安装后优先用短激活码在线激活，离线 signed license 兜底"
echo ""

# ==== Step 1: 测试闸门 ====
if [ "$SKIP_TESTS" = true ]; then
  log_warn "[1/5] 跳过测试 (--skip-tests)"
else
  log_info "[1/5] 运行测试..."
  if ! npm test 2>&1 | tail -5; then
    log_error "测试未通过，中止交付"
    log_error "修复测试后重试，或使用 --skip-tests 跳过 (不推荐)"
    exit 1
  fi
  log_info "  测试通过"
fi
echo ""

# ==== Step 2: 构建交付目录 (不生成 tar.gz) ====
log_info "[2/5] 构建交付包..."
bash pack.sh "$VERSION"
echo ""

# 删除 pack.sh 可能残留的旧 tar.gz (防护性清理)
rm -f "$FINAL_TAR"

# ==== Step 3: 授权策略自检 ====
log_info "[3/5] 跳过授权注入：生成通用安装包"
rm -f "dist/${PACK_NAME}/data/license/license.key" "dist/${PACK_NAME}/license/license.key"
if find "dist/${PACK_NAME}" -type f -path '*/scripts/*' | grep -E '(generate.*license|license.*server)' >/dev/null; then
  log_error "交付包含供应商授权脚本，中止"
  exit 1
fi
echo ""

# ==== Step 4: 授权边界说明 ====
log_info "[4/5] 客户侧只保留 license.key 验签与在线激活入口"
echo ""

# ==== Step 5: 原子打包 ====
log_info "[5/5] 打包..."
mkdir -p dist
cd dist
tar czf "../${STAGING_TAR}" "${PACK_NAME}/"
cd ..
mv "$STAGING_TAR" "$FINAL_TAR"
log_info "  交付包: ${FINAL_TAR}"
echo ""

# ==== Step 6: 生成校验和 + manifest ====
log_info "[6/6] 生成校验和..."

CHECKSUM_FILE="${FINAL_TAR}.sha256"
if command -v sha256sum &>/dev/null; then
  sha256sum "$FINAL_TAR" > "$CHECKSUM_FILE"
elif command -v shasum &>/dev/null; then
  shasum -a 256 "$FINAL_TAR" > "$CHECKSUM_FILE"
fi

MANIFEST_FILE="dist/${PACK_NAME}.manifest.txt"
MANIFEST_ENV_FILE="dist/${PACK_NAME}/.env.template"
MANIFEST_CUSTOMER="generic-post-install-activation"
MANIFEST_LICENSE_INCLUDED="no"
MANIFEST_ACTIVATION_METHOD="online-code-or-offline-signed-license"
MANIFEST_FINGERPRINT="activation-time"
MANIFEST_EXPIRES="activation-time"
MANIFEST_MAX_HR="activation-time"
MANIFEST_ARCH="${BUILD_ARCH:-$(uname -m)}"
case "$MANIFEST_ARCH" in
  x86_64) MANIFEST_ARCH="amd64" ;;
  aarch64) MANIFEST_ARCH="arm64" ;;
esac
MANIFEST_PROFILE="${PACK_PROFILE:-}"
if [ -z "$MANIFEST_PROFILE" ] && [ -f "$MANIFEST_ENV_FILE" ]; then
  MANIFEST_PROFILE="$(grep '^PACK_PROFILE=' "$MANIFEST_ENV_FILE" | tail -1 | cut -d= -f2-)"
fi
MANIFEST_PROFILE="${MANIFEST_PROFILE:-server-amd64-prod}"
MANIFEST_IMAGE_REGISTRY="${IMAGE_REGISTRY:-}"
MANIFEST_IMAGE_REPOSITORY="${IMAGE_REPOSITORY:-search-boss}"
MANIFEST_UPDATE_CHANNEL="${UPDATE_CHANNEL:-stable}"
MANIFEST_UPDATE_CHECK_URL="${UPDATE_CHECK_URL:-}"

cat > "$MANIFEST_FILE" <<MANIFESTEOF
search-boss enterprise delivery manifest
=========================================
version:          ${VERSION}
arch:             ${MANIFEST_ARCH}
profile:          ${MANIFEST_PROFILE}
image_repository: ${MANIFEST_IMAGE_REPOSITORY}
update_channel:   ${MANIFEST_UPDATE_CHANNEL}
update_check_url: ${MANIFEST_UPDATE_CHECK_URL}
customer:         ${MANIFEST_CUSTOMER}
license_included: ${MANIFEST_LICENSE_INCLUDED}
activation_method: ${MANIFEST_ACTIVATION_METHOD}
fingerprint:      ${MANIFEST_FINGERPRINT}
expires:          ${MANIFEST_EXPIRES}
max_hr:           ${MANIFEST_MAX_HR}
image_registry:   ${MANIFEST_IMAGE_REGISTRY}
image_repository: ${MANIFEST_IMAGE_REPOSITORY}
image_tag:        ${VERSION}
update_channel:   ${MANIFEST_UPDATE_CHANNEL}
update_check_url: ${MANIFEST_UPDATE_CHECK_URL}
offline_upgrade:  install.sh upgrade <this-tar.gz>
online_update:    install.sh update <version>
built_at:         $(date -u +"%Y-%m-%dT%H:%M:%SZ")
sha256:           $(cat "$CHECKSUM_FILE" | awk '{print $1}')
MANIFESTEOF

log_info "  校验和: ${CHECKSUM_FILE}"
log_info "  清单:   ${MANIFEST_FILE}"

PACK_SIZE=$(du -sh "$FINAL_TAR" | cut -f1)

echo ""
log_info "========================================="
log_info " 交付包已就绪"
log_info "========================================="
echo ""
log_info "  文件:     ${FINAL_TAR} (${PACK_SIZE})"
log_info "  校验和:   ${CHECKSUM_FILE}"
log_info "  客户:     通用包"
log_info "  授权:     未预置；短激活码在线激活，signed license 离线兜底"
echo ""
log_info "将 ${FINAL_TAR} 发送给客户即可。"
log_info "客户可用以下命令验证完整性:"
echo "  sha256sum -c ${CHECKSUM_FILE}"
log_info "客户按包内 DEPLOY.md 操作部署，并在后台粘贴短激活码在线激活；离线时粘贴完整 signed license 兜底。"
