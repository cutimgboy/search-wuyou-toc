#!/usr/bin/env bash
#
# search-boss 企业版一键交付脚本
#
# 用法:
#   ./deliver.sh [选项]
#   ./deliver.sh --customer "某某公司" [选项]   # 可选：兼容旧式客户授权预置包
#
# 完整流程: 跑测试 → 构建通用镜像/目录 → 可选注入授权 → 原子打包 → 生成校验和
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
CUSTOMER=""
VERSION="1.0.0"
FINGERPRINT="*"
EXPIRES=""
MAX_HR="3"
PRIVATE_KEY_FILE=""
SKIP_TESTS=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --customer)       CUSTOMER="$2"; shift 2 ;;
    --version)        VERSION="$2"; shift 2 ;;
    --fingerprint)    FINGERPRINT="$2"; shift 2 ;;
    --expires)        EXPIRES="$2"; shift 2 ;;
    --max-hr)         MAX_HR="$2"; shift 2 ;;
    --private-key-file) PRIVATE_KEY_FILE="$2"; shift 2 ;;
    --skip-tests)     SKIP_TESTS=true; shift ;;
    --help|-h)
      echo ""
      echo "search-boss 企业版一键交付"
      echo ""
      echo "用法: ./deliver.sh [选项]"
      echo ""
      echo "默认生成不含客户授权的通用安装包；客户安装后在后台粘贴激活码。"
      echo "传 --customer 时会兼容生成预置 license.key 的客户专属包。"
      echo ""
      echo "选项:"
      echo "  --version <版本号>         版本号 (默认: 1.0.0)"
      echo "  --customer <名称>          可选：客户名称；提供后生成并注入 license.key"
      echo "  --fingerprint <指纹>       可选客户包机器指纹, * 表示不绑定 (默认: *)"
      echo "  --expires <YYYY-MM-DD>     可选客户包到期日期 (默认: 90天后)"
      echo "  --max-hr <数量>            可选客户包 HR 账号上限 (默认: 3)"
      echo "  --private-key-file <路径>  可选客户包私钥文件 (也可用 LICENSE_PRIVATE_KEY_FILE 环境变量)"
      echo "  --skip-tests               跳过测试闸门 (不推荐)"
      echo ""
      echo "示例:"
      echo "  # 推荐：通用交付包，客户安装后激活"
      echo "  ./deliver.sh --version 1.0.0"
      echo ""
      echo "  # 可选：旧式试用交付 (预置90天授权, 3个HR, 不绑机器)"
      echo "  ./deliver.sh --customer \"某某公司\""
      echo ""
      echo "  # 可选：旧式正式交付 (预置1年授权, 10个HR, 绑定指纹)"
      printf '%s\n' '  ./deliver.sh --customer "某某公司" \'
      printf '%s\n' '    --fingerprint "abc123..." \'
      printf '%s\n' '    --expires 2027-04-03 \'
      echo "    --max-hr 10"
      echo ""
      exit 0
      ;;
    *) log_error "未知参数: $1"; exit 1 ;;
  esac
done

INCLUDE_LICENSE=false
if [ -n "$CUSTOMER" ]; then
  INCLUDE_LICENSE=true
fi

# ---- 解析私钥路径（仅客户专属预置授权包需要） ----
if [ "$INCLUDE_LICENSE" = true ]; then
  if [ -z "$PRIVATE_KEY_FILE" ]; then
    PRIVATE_KEY_FILE="${LICENSE_PRIVATE_KEY_FILE:-}"
  fi
  if [ -z "$PRIVATE_KEY_FILE" ] && [ -z "${LICENSE_PRIVATE_KEY:-}" ]; then
    if [ -f ".keys/license-private.pem" ]; then
      PRIVATE_KEY_FILE=".keys/license-private.pem"
      log_info "使用默认私钥: .keys/license-private.pem"
    else
      log_error "生成客户专属包需要私钥文件"
      echo "  推荐默认流程不传 --customer，生成通用包并让客户安装后粘贴激活码"
      echo "  如必须预置授权，请先生成密钥对: node scripts/generate-license.js keygen"
      echo "  或通过 --private-key-file 指定私钥路径"
      exit 1
    fi
  fi
fi

# ---- 校验 Docker ----
if ! docker info &>/dev/null 2>&1; then
  log_error "Docker daemon 未启动"
  exit 1
fi

# ---- 默认到期时间: 90天后（仅预置授权包使用） ----
if [ "$INCLUDE_LICENSE" = true ] && [ -z "$EXPIRES" ]; then
  if command -v gdate &>/dev/null; then
    EXPIRES=$(gdate -d "+90 days" +%Y-%m-%d)
  elif date -d "+90 days" +%Y-%m-%d &>/dev/null 2>&1; then
    EXPIRES=$(date -d "+90 days" +%Y-%m-%d)
  else
    EXPIRES=$(date -v+90d +%Y-%m-%d)
  fi
fi

PACK_NAME="search-boss-enterprise-v${VERSION}"
FINAL_TAR="dist/${PACK_NAME}.tar.gz"
STAGING_TAR="dist/.${PACK_NAME}.tar.gz.staging"

echo ""
log_info "========================================="
if [ "$INCLUDE_LICENSE" = true ]; then
  log_info " 一键交付: ${CUSTOMER}"
else
  log_info " 一键交付: 通用激活包"
fi
log_info "========================================="
echo ""
log_info "  版本:     ${VERSION}"
if [ "$INCLUDE_LICENSE" = true ]; then
  log_info "  客户:     ${CUSTOMER}"
  log_info "  指纹:     ${FINGERPRINT}"
  log_info "  到期:     ${EXPIRES}"
  log_info "  HR上限:   ${MAX_HR}"
else
  log_info "  授权:     不预置；客户安装后优先用短激活码在线激活，离线 signed license 兜底"
fi
echo ""

# ==== Step 1: 测试闸门 ====
if [ "$SKIP_TESTS" = true ]; then
  log_warn "[1/6] 跳过测试 (--skip-tests)"
else
  log_info "[1/6] 运行测试..."
  if ! npm test 2>&1 | tail -5; then
    log_error "测试未通过，中止交付"
    log_error "修复测试后重试，或使用 --skip-tests 跳过 (不推荐)"
    exit 1
  fi
  log_info "  测试通过"
fi
echo ""

# ==== Step 2: 构建交付目录 (不生成 tar.gz) ====
log_info "[2/6] 构建交付包..."
bash pack.sh "$VERSION"
echo ""

# 删除 pack.sh 可能残留的旧 tar.gz (防护性清理)
rm -f "$FINAL_TAR"

# ==== Step 3: 可选生成授权文件 ====
if [ "$INCLUDE_LICENSE" = true ]; then
  log_info "[3/6] 生成客户专属授权文件..."

  LICENSE_ARGS=(
    generate
    --customer "$CUSTOMER"
    --fingerprint "$FINGERPRINT"
    --expires "$EXPIRES"
    --max-hr "$MAX_HR"
    --output "dist/${PACK_NAME}/license/license.key"
  )

  if [ -n "$PRIVATE_KEY_FILE" ]; then
    LICENSE_ARGS+=(--private-key-file "$PRIVATE_KEY_FILE")
  fi

  node scripts/generate-license.js "${LICENSE_ARGS[@]}"
else
  log_info "[3/6] 跳过授权注入：生成通用安装包"
  rm -f "dist/${PACK_NAME}/license/license.key"
fi
echo ""

# ==== Step 4: 授权自检 ====
if [ "$INCLUDE_LICENSE" = true ]; then
  log_info "[4/6] 验签自检 (用内置公钥校验刚生成的授权)..."

  VERIFY_RESULT=$(node -e "
    const { LicenseService, VENDOR_PUBLIC_KEY } = require('./src/services/license-service');
    const licensePath = 'dist/${PACK_NAME}/license/license.key';
    const svc = new LicenseService({ licensePath, publicKey: VENDOR_PUBLIC_KEY });
    const result = svc.validate();
    if (!result.valid) {
      console.error(JSON.stringify(result));
      process.exit(1);
    }
    console.log(JSON.stringify(result));
  " 2>&1) || {
    log_error "验签失败! 私钥与内置公钥不匹配"
    log_error "详情: ${VERIFY_RESULT}"
    echo ""
    echo "  可能原因:"
    echo "    1. --private-key-file 指向的私钥不是当前 VENDOR_PUBLIC_KEY 对应的私钥"
    echo "    2. 密钥对已轮换但 src/services/license-service.js 中的公钥未更新"
    echo ""
    echo "  解决: 确保 generate-license.js keygen 生成的公钥已写入 VENDOR_PUBLIC_KEY"
    rm -f "dist/${PACK_NAME}/license/license.key"
    exit 1
  }

  log_info "  验签通过: $(echo "$VERIFY_RESULT" | node -e "const d=require('fs').readFileSync('/dev/stdin','utf8');const r=JSON.parse(d);console.log('客户='+r.customer+' 到期='+r.expiresAt+' HR上限='+(r.maxHrAccounts||'不限'))")"
else
  log_info "[4/6] 跳过授权验签：通用包将在客户激活后校验"
fi
echo ""

# ==== Step 5: 原子打包 ====
log_info "[5/6] 打包..."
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
if [ "$INCLUDE_LICENSE" = true ]; then
  MANIFEST_CUSTOMER="${CUSTOMER}"
  MANIFEST_LICENSE_INCLUDED="yes"
  MANIFEST_ACTIVATION_METHOD="preinstalled-signed-license"
  MANIFEST_FINGERPRINT="${FINGERPRINT}"
  MANIFEST_EXPIRES="${EXPIRES}"
  MANIFEST_MAX_HR="${MAX_HR}"
else
  MANIFEST_CUSTOMER="generic-post-install-activation"
  MANIFEST_LICENSE_INCLUDED="no"
  MANIFEST_ACTIVATION_METHOD="online-code-or-offline-signed-license"
  MANIFEST_FINGERPRINT="activation-time"
  MANIFEST_EXPIRES="activation-time"
  MANIFEST_MAX_HR="activation-time"
fi

cat > "$MANIFEST_FILE" <<MANIFESTEOF
search-boss enterprise delivery manifest
=========================================
version:          ${VERSION}
customer:         ${MANIFEST_CUSTOMER}
license_included: ${MANIFEST_LICENSE_INCLUDED}
activation_method: ${MANIFEST_ACTIVATION_METHOD}
fingerprint:      ${MANIFEST_FINGERPRINT}
expires:          ${MANIFEST_EXPIRES}
max_hr:           ${MANIFEST_MAX_HR}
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
if [ "$INCLUDE_LICENSE" = true ]; then
  log_info "  客户:     ${CUSTOMER}"
  log_info "  授权:     ${FINGERPRINT} / 到期 ${EXPIRES} / HR上限 ${MAX_HR}"
  log_info "  验签:     通过"
else
  log_info "  客户:     通用包"
  log_info "  授权:     未预置；短激活码在线激活，signed license 离线兜底"
fi
echo ""
log_info "将 ${FINAL_TAR} 发送给客户即可。"
log_info "客户可用以下命令验证完整性:"
echo "  sha256sum -c ${CHECKSUM_FILE}"
log_info "客户按包内 DEPLOY.md 操作部署，并在后台粘贴短激活码在线激活；离线时粘贴完整 signed license 兜底。"
