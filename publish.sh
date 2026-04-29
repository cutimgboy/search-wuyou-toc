#!/usr/bin/env bash
#
# search-boss 自动发布脚本
#
# 一次完成：构建交付包 -> 可选推送镜像 -> 可选上传离线包 -> 自动登记 license-server 版本清单。
# 真实密钥/仓库地址建议放在 .env.publish（已被 .gitignore 忽略）中。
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

usage() {
  cat <<USAGE
search-boss 自动发布

用法:
  ./publish.sh --version <版本号> [选项]

核心环境变量（可写入 .env.publish）:
  IMAGE_REGISTRY                镜像仓库前缀，如 prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com/
  IMAGE_REPOSITORY              镜像名，默认 search-boss
  IMAGE_TAG                     远程镜像 tag，默认 <版本号>；如需兼容旧规则可显式设置
  LICENSE_SERVER_URL            授权服务器地址，如 https://license.example.com
  LICENSE_SERVER_ADMIN_TOKEN    授权服务器管理 API Token
  DOWNLOAD_BASE_URL             离线包下载目录 URL，如 https://downloads.example.com/search-boss/
  PUBLISH_UPLOAD_CMD            可选上传命令；脚本会导出 PACKAGE_FILE/CHECKSUM_FILE/MANIFEST_FILE 等变量后执行

选项:
  --version <版本号>             必填；禁止 latest
  --channel <通道>               默认 stable
  --registry <镜像仓库前缀>       覆盖 IMAGE_REGISTRY
  --repository <镜像名>          默认 search-boss；阿里云 ACR 使用 <命名空间>/<仓库名>
  --image-tag <tag>             覆盖远程镜像 tag，默认 <版本号>
  --license-server-url <URL>     覆盖 LICENSE_SERVER_URL
  --admin-token <TOKEN>          覆盖 LICENSE_SERVER_ADMIN_TOKEN
  --download-base-url <URL>      覆盖 DOWNLOAD_BASE_URL
  --package-url <URL>            显式指定离线包 URL
  --changelog <文本>             发布说明
  --min-version <版本号>         最低可升级版本
  --mandatory                    标记为强制升级
  --draft                        只登记草稿，不发布到更新清单
  --skip-tests                   传给 deliver.sh，跳过测试闸门
  --skip-push                    不 docker push，只登记本地/离线信息
  --skip-upload                  不执行 PUBLISH_UPLOAD_CMD
  --skip-license-server          不调用 license-server，只构建/推送/上传
  --dry-run                      打印计划，不执行构建、推送、上传或发布

示例:
IMAGE_REGISTRY=prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com/ \
  IMAGE_REPOSITORY=talentos/search-boss \
  LICENSE_SERVER_URL=https://license.example.com \
  LICENSE_SERVER_ADMIN_TOKEN=*** \
  DOWNLOAD_BASE_URL=https://downloads.example.com/search-boss/ \
  ./publish.sh --version 1.0.1 --changelog "修复升级流程"
USAGE
}

load_publish_env() {
  if [ -f .env.publish ]; then
    # shellcheck disable=SC1091
    set -a
    . ./.env.publish
    set +a
  fi
}

normalize_url_prefix() {
  local value="$1"
  if [ -z "$value" ]; then
    return
  fi
  case "$value" in
    */) printf '%s' "$value" ;;
    *) printf '%s/' "$value" ;;
  esac
}

trim_trailing_slash() {
  local value="$1"
  printf '%s' "${value%/}"
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    shasum -a 256 "$file" | awk '{print $1}'
  fi
}

require_value() {
  local name="$1"
  local value="$2"
  if [ -z "$value" ]; then
    log_error "缺少 ${name}"
    exit 1
  fi
}

validate_image_repository_for_registry() {
  local registry="$1"
  local repository="$2"

  case "$registry" in
    *aliyuncs.com/*|*aliyuncs.com)
      if [[ "$repository" != */* ]]; then
        log_error "阿里云 ACR 的 IMAGE_REPOSITORY 需要包含命名空间/仓库名，例如 talentos/search-boss；当前: ${repository}"
        exit 1
      fi
      ;;
  esac
}

post_release() {
  local endpoint="$1"
  local token="$2"
  local payload_file="$3"

  curl -fsS \
    -H "Authorization: Bearer ${token}" \
    -H 'Content-Type: application/json' \
    -d "@${payload_file}" \
    "${endpoint}/api/license-server/releases" >/tmp/search-boss-release-response.$$
  cat /tmp/search-boss-release-response.$$
  rm -f /tmp/search-boss-release-response.$$
}

load_publish_env

VERSION="${VERSION:-}"
CHANNEL="${UPDATE_CHANNEL:-${CHANNEL:-stable}}"
IMAGE_REGISTRY="${IMAGE_REGISTRY:-}"
IMAGE_REPOSITORY="${IMAGE_REPOSITORY:-search-boss}"
IMAGE_TAG="${IMAGE_TAG:-}"
LICENSE_SERVER_URL="${LICENSE_SERVER_URL:-}"
LICENSE_SERVER_ADMIN_TOKEN="${LICENSE_SERVER_ADMIN_TOKEN:-}"
DOWNLOAD_BASE_URL="${DOWNLOAD_BASE_URL:-}"
PACKAGE_URL="${PACKAGE_URL:-}"
CHANGELOG="${CHANGELOG:-}"
MIN_VERSION="${MIN_VERSION:-}"
MANDATORY=false
PUBLISHED=true
SKIP_TESTS=false
SKIP_PUSH=false
SKIP_UPLOAD=false
SKIP_LICENSE_SERVER=false
DRY_RUN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --channel) CHANNEL="$2"; shift 2 ;;
    --registry) IMAGE_REGISTRY="$2"; shift 2 ;;
    --repository) IMAGE_REPOSITORY="$2"; shift 2 ;;
    --image-tag) IMAGE_TAG="$2"; shift 2 ;;
    --license-server-url) LICENSE_SERVER_URL="$2"; shift 2 ;;
    --admin-token) LICENSE_SERVER_ADMIN_TOKEN="$2"; shift 2 ;;
    --download-base-url) DOWNLOAD_BASE_URL="$2"; shift 2 ;;
    --package-url) PACKAGE_URL="$2"; shift 2 ;;
    --changelog) CHANGELOG="$2"; shift 2 ;;
    --min-version) MIN_VERSION="$2"; shift 2 ;;
    --mandatory) MANDATORY=true; shift ;;
    --draft) PUBLISHED=false; shift ;;
    --skip-tests) SKIP_TESTS=true; shift ;;
    --skip-push) SKIP_PUSH=true; shift ;;
    --skip-upload) SKIP_UPLOAD=true; shift ;;
    --skip-license-server) SKIP_LICENSE_SERVER=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    --help|-h) usage; exit 0 ;;
    *) log_error "未知参数: $1"; usage; exit 1 ;;
  esac
done

require_value "--version" "$VERSION"
if [ "$VERSION" = "latest" ]; then
  log_error "生产发布禁止使用 latest；请使用明确版本号"
  exit 1
fi

PACK_NAME="search-boss-enterprise-v${VERSION}"
PACKAGE_FILE="dist/${PACK_NAME}.tar.gz"
CHECKSUM_FILE="${PACKAGE_FILE}.sha256"
MANIFEST_FILE="dist/${PACK_NAME}.manifest.txt"
IMAGE_REGISTRY="$(normalize_url_prefix "$IMAGE_REGISTRY")"
DOWNLOAD_BASE_URL="$(normalize_url_prefix "$DOWNLOAD_BASE_URL")"
LICENSE_SERVER_URL="$(trim_trailing_slash "$LICENSE_SERVER_URL")"
IMAGE_TAG="${IMAGE_TAG:-${VERSION}}"
if [ "$IMAGE_TAG" = "latest" ]; then
  log_error "生产发布禁止使用 latest 镜像 tag；请使用明确版本 tag"
  exit 1
fi
IMAGE_REF="${IMAGE_REGISTRY}${IMAGE_REPOSITORY}:${IMAGE_TAG}"
LOCAL_IMAGE="search-boss:${VERSION}"

if [ "$SKIP_PUSH" != true ]; then
  validate_image_repository_for_registry "$IMAGE_REGISTRY" "$IMAGE_REPOSITORY"
fi

if [ -z "$PACKAGE_URL" ] && [ -n "$DOWNLOAD_BASE_URL" ]; then
  PACKAGE_URL="${DOWNLOAD_BASE_URL}${PACK_NAME}.tar.gz"
fi

log_info "========================================="
log_info " search-boss 自动发布"
log_info "========================================="
log_info "版本:       ${VERSION}"
log_info "通道:       ${CHANNEL}"
log_info "本地镜像:   ${LOCAL_IMAGE}"
log_info "发布镜像:   ${IMAGE_REF}"
log_info "镜像 tag:   ${IMAGE_TAG}"
log_info "离线包:     ${PACKAGE_FILE}"
log_info "离线包URL:  ${PACKAGE_URL:-未配置}"
log_info "授权服务:   ${LICENSE_SERVER_URL:-跳过}"
log_info "发布状态:   $([ "$PUBLISHED" = true ] && echo published || echo draft)"
echo ""

if [ "$DRY_RUN" = true ]; then
  log_warn "dry-run：不执行构建/推送/上传/发布"
  exit 0
fi

if [ "$SKIP_PUSH" != true ]; then
  require_value "IMAGE_REGISTRY 或 --skip-push" "$IMAGE_REGISTRY"
fi
if [ "$SKIP_LICENSE_SERVER" != true ]; then
  require_value "LICENSE_SERVER_URL 或 --skip-license-server" "$LICENSE_SERVER_URL"
  require_value "LICENSE_SERVER_ADMIN_TOKEN 或 --skip-license-server" "$LICENSE_SERVER_ADMIN_TOKEN"
fi

DELIVER_ARGS=(--version "$VERSION")
if [ "$SKIP_TESTS" = true ]; then
  DELIVER_ARGS+=(--skip-tests)
fi

log_info "[1/5] 构建通用交付包..."
IMAGE_REGISTRY="$IMAGE_REGISTRY" IMAGE_REPOSITORY="$IMAGE_REPOSITORY" UPDATE_CHANNEL="$CHANNEL" IMAGE_TAG="" bash ./deliver.sh "${DELIVER_ARGS[@]}"

test -f "$PACKAGE_FILE" || { log_error "未生成交付包: ${PACKAGE_FILE}"; exit 1; }
test -f "$CHECKSUM_FILE" || { log_error "未生成校验和: ${CHECKSUM_FILE}"; exit 1; }
CHECKSUM="sha256:$(sha256_file "$PACKAGE_FILE")"

if [ "$SKIP_PUSH" = true ]; then
  log_warn "[2/5] 跳过镜像推送"
else
  log_info "[2/5] 推送镜像: ${IMAGE_REF}"
  docker tag "$LOCAL_IMAGE" "$IMAGE_REF"
  docker push "$IMAGE_REF"
fi

export VERSION CHANNEL IMAGE_REF PACKAGE_FILE CHECKSUM_FILE MANIFEST_FILE PACKAGE_URL PACK_NAME CHECKSUM
if [ "$SKIP_UPLOAD" = true ]; then
  log_warn "[3/5] 跳过离线包上传"
elif [ -n "${PUBLISH_UPLOAD_CMD:-}" ]; then
  log_info "[3/5] 执行离线包上传命令..."
  bash -c "$PUBLISH_UPLOAD_CMD"
else
  log_warn "[3/5] 未配置 PUBLISH_UPLOAD_CMD，仅保留本地离线包"
fi

if [ "$SKIP_LICENSE_SERVER" = true ]; then
  log_warn "[4/5] 跳过 license-server 发布登记"
else
  log_info "[4/5] 登记 license-server 版本清单..."
  PAYLOAD_FILE="$(mktemp)"
  CHANGELOG="$CHANGELOG" MANDATORY="$MANDATORY" PUBLISHED="$PUBLISHED" MIN_VERSION="$MIN_VERSION" \
    VERSION="$VERSION" CHANNEL="$CHANNEL" IMAGE_REF="$IMAGE_REF" PACKAGE_URL="$PACKAGE_URL" CHECKSUM="$CHECKSUM" PACK_NAME="$PACK_NAME" MANIFEST_FILE="$MANIFEST_FILE" \
    node - <<'NODE' > "$PAYLOAD_FILE"
const payload = {
  version: process.env.VERSION,
  channel: process.env.CHANNEL || 'stable',
  image: process.env.IMAGE_REF || '',
  packageUrl: process.env.PACKAGE_URL || '',
  checksum: process.env.CHECKSUM || '',
  changelog: process.env.CHANGELOG || '',
  mandatory: process.env.MANDATORY === 'true',
  published: process.env.PUBLISHED !== 'false',
  metadata: {
    packageName: process.env.PACK_NAME || '',
    manifestFile: process.env.MANIFEST_FILE || '',
    publishedBy: 'publish.sh'
  }
};
if (process.env.MIN_VERSION) payload.minVersion = process.env.MIN_VERSION;
process.stdout.write(JSON.stringify(payload));
NODE
  post_release "$LICENSE_SERVER_URL" "$LICENSE_SERVER_ADMIN_TOKEN" "$PAYLOAD_FILE"
  rm -f "$PAYLOAD_FILE"
fi

log_info "[5/5] 发布完成"
echo ""
log_info "镜像:   ${IMAGE_REF}"
log_info "离线包: ${PACKAGE_FILE}"
log_info "URL:    ${PACKAGE_URL:-未配置}"
log_info "校验:   ${CHECKSUM}"
