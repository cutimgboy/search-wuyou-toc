#!/usr/bin/env bash
#
# 缓存 Google Chrome stable 的 deb 到 vendor/chrome/，供 Dockerfile 离线安装。
#
# 下载源（按优先级）：
#   1. 阿里云 OSS（aihr-storage-br/vendor/chrome/...）
#      —— 国内构建机访问快；bucket 私有读，需要 AccessKey 鉴权拉取。
#      AK 通过 .env.publish 或环境变量提供：OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET
#   2. dl.google.com 的 pool 直链 —— 没配 AK 时的兜底。
#
# 设计要点：
# - 已存在缓存则直接退出，幂等可重入。
# - 通过 CHROME_DEB_URL_BASE 环境变量可覆盖默认 OSS 路径（用于自建镜像源）。
# - 上传新版本到 OSS 见 vendor/chrome/README.md 与 scripts/upload-chrome-deb.sh。
#
set -euo pipefail

cd "$(dirname "$0")/.."

# 自动加载 .env.publish（与 publish.sh 一致），方便维护者一处配 AK 多处复用
if [ -f .env.publish ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env.publish
  set +a
fi

VERSION="${GOOGLE_CHROME_VERSION:-147.0.7727.116-1}"
ARCH="${CHROME_ARCH:-amd64}"

DEB_DIR="vendor/chrome"
DEB_FILE="google-chrome-stable_${VERSION}_${ARCH}.deb"
DEB_PATH="${DEB_DIR}/${DEB_FILE}"

OSS_BUCKET="${OSS_BUCKET:-aihr-storage-br}"
OSS_ENDPOINT="${OSS_ENDPOINT:-oss-cn-beijing.aliyuncs.com}"
OSS_KEY_PREFIX="${OSS_KEY_PREFIX:-vendor/chrome}"
GOOGLE_BASE="https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable"

mkdir -p "$DEB_DIR"

if [ -f "$DEB_PATH" ]; then
  echo "[fetch-chrome] 已存在缓存: $DEB_PATH"
  exit 0
fi

TMP_PATH="${DEB_PATH}.tmp"
trap 'rm -f "$TMP_PATH"' EXIT

# OSS V1 签名 GET：
#   StringToSign = "GET\n\n\n<Date>\n/<bucket>/<key>"
#   Authorization: OSS <ID>:<base64(HMAC-SHA1(StringToSign, Secret))>
oss_signed_curl() {
  local key="$1"
  local out="$2"
  local date_h sig
  date_h=$(LC_ALL=C TZ=GMT date '+%a, %d %b %Y %H:%M:%S GMT')
  sig=$(printf 'GET\n\n\n%s\n/%s/%s' "$date_h" "$OSS_BUCKET" "$key" \
    | openssl dgst -sha1 -hmac "$OSS_ACCESS_KEY_SECRET" -binary \
    | base64)
  curl -fL --retry 3 --connect-timeout 15 -C - -o "$out" \
    -H "Date: $date_h" \
    -H "Authorization: OSS ${OSS_ACCESS_KEY_ID}:${sig}" \
    "https://${OSS_BUCKET}.${OSS_ENDPOINT}/${key}"
}

# 优先 OSS（如果配了 AK）
if [ -n "${OSS_ACCESS_KEY_ID:-}" ] && [ -n "${OSS_ACCESS_KEY_SECRET:-}" ]; then
  KEY="${OSS_KEY_PREFIX}/${DEB_FILE}"
  echo "[fetch-chrome] [OSS] 鉴权拉取 oss://${OSS_BUCKET}/${KEY}"
  if oss_signed_curl "$KEY" "$TMP_PATH"; then
    mv "$TMP_PATH" "$DEB_PATH"
    trap - EXIT
    echo "[fetch-chrome] 完成: $DEB_PATH ($(du -h "$DEB_PATH" | awk '{print $1}'))"
    exit 0
  fi
  echo "[fetch-chrome] OSS 拉取失败，回落到 dl.google.com"
  rm -f "$TMP_PATH"
else
  echo "[fetch-chrome] 未检测到 OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET，跳过 OSS"
fi

# 回落到 dl.google.com
URL="${GOOGLE_BASE}/${DEB_FILE}"
echo "[fetch-chrome] [Google] 下载 $URL"
if ! curl -fL --retry 3 --connect-timeout 15 -C - -o "$TMP_PATH" "$URL"; then
  echo "[fetch-chrome] 下载失败"
  echo "[fetch-chrome] 排查："
  echo "  - 在 .env.publish 里配置 OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET（推荐）"
  echo "  - 或确认该版本仍在 dl.google.com pool 上："
  echo "      curl -sI '${URL}'"
  echo "  - 该版本可能已被 Google 完全清理；查询当前可用版本："
  echo "      curl -s https://dl.google.com/linux/chrome/deb/dists/stable/main/binary-${ARCH}/Packages | grep -A1 '^Package: google-chrome-stable' | grep '^Version:'"
  exit 1
fi

mv "$TMP_PATH" "$DEB_PATH"
trap - EXIT
echo "[fetch-chrome] 完成: $DEB_PATH ($(du -h "$DEB_PATH" | awk '{print $1}'))"
