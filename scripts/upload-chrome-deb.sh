#!/usr/bin/env bash
#
# 把 vendor/chrome/google-chrome-stable_<version>_amd64.deb 上传到阿里云 OSS，
# 并设置对象 ACL 为 public-read，供 fetch-chrome-deb.sh 免凭据从 OSS 拉取。
#
# 仅维护者执行。AccessKey 通过环境变量传入，不写入仓库。
#
# 使用：
#   OSS_ACCESS_KEY_ID=<id> OSS_ACCESS_KEY_SECRET=<secret> \
#     GOOGLE_CHROME_VERSION=147.0.7727.116-1 \
#     bash scripts/upload-chrome-deb.sh
#
# 可覆盖环境变量：
#   OSS_BUCKET       默认 aihr-storage-br
#   OSS_ENDPOINT     默认 oss-cn-beijing.aliyuncs.com
#   OSS_KEY_PREFIX   默认 vendor/chrome
#   CHROME_ARCH      默认 amd64
#
set -euo pipefail

cd "$(dirname "$0")/.."

# 自动加载 .env.publish（与 fetch-chrome-deb.sh / publish.sh 一致）
if [ -f .env.publish ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env.publish
  set +a
fi

VERSION="${GOOGLE_CHROME_VERSION:-147.0.7727.116-1}"
ARCH="${CHROME_ARCH:-amd64}"
BUCKET="${OSS_BUCKET:-aihr-storage-br}"
ENDPOINT="${OSS_ENDPOINT:-oss-cn-beijing.aliyuncs.com}"
KEY_PREFIX="${OSS_KEY_PREFIX:-vendor/chrome}"

DEB_FILE="google-chrome-stable_${VERSION}_${ARCH}.deb"
DEB_PATH="vendor/chrome/${DEB_FILE}"
OBJECT_KEY="${KEY_PREFIX}/${DEB_FILE}"

if [ -z "${OSS_ACCESS_KEY_ID:-}" ] || [ -z "${OSS_ACCESS_KEY_SECRET:-}" ]; then
  echo "[upload-chrome] 需要设置 OSS_ACCESS_KEY_ID 和 OSS_ACCESS_KEY_SECRET" >&2
  exit 1
fi

if [ ! -f "$DEB_PATH" ]; then
  echo "[upload-chrome] 未找到本地 deb：$DEB_PATH" >&2
  echo "[upload-chrome] 请先运行：GOOGLE_CHROME_VERSION=$VERSION bash scripts/fetch-chrome-deb.sh" >&2
  exit 1
fi

CONTENT_TYPE="application/x-debian-package"
DATE=$(LC_ALL=C TZ=GMT date '+%a, %d %b %Y %H:%M:%S GMT')

# OSS V1 签名：
#   StringToSign = VERB + "\n" + Content-MD5 + "\n" + Content-Type + "\n" + Date + "\n"
#                  + CanonicalizedOSSHeaders + CanonicalizedResource
# 上传走默认 ACL（继承 bucket 私有），fetch-chrome-deb.sh 用 AK 签名 GET 拉取。
STRING_TO_SIGN=$(printf 'PUT\n\n%s\n%s\n/%s/%s' \
  "$CONTENT_TYPE" "$DATE" "$BUCKET" "$OBJECT_KEY")

SIGNATURE=$(printf '%s' "$STRING_TO_SIGN" \
  | openssl dgst -sha1 -hmac "$OSS_ACCESS_KEY_SECRET" -binary \
  | base64)

URL="https://${BUCKET}.${ENDPOINT}/${OBJECT_KEY}"
SIZE_HUMAN=$(du -h "$DEB_PATH" | awk '{print $1}')

echo "[upload-chrome] PUT $URL"
echo "[upload-chrome] 大小: $SIZE_HUMAN"

RESP_FILE="$(mktemp)"
trap 'rm -f "$RESP_FILE"' EXIT

HTTP_STATUS=$(curl -sS -w '%{http_code}' -o "$RESP_FILE" \
  -X PUT \
  -H "Host: ${BUCKET}.${ENDPOINT}" \
  -H "Date: $DATE" \
  -H "Content-Type: $CONTENT_TYPE" \
  -H "Authorization: OSS ${OSS_ACCESS_KEY_ID}:${SIGNATURE}" \
  --data-binary "@${DEB_PATH}" \
  "$URL")

if [ "$HTTP_STATUS" = "200" ]; then
  echo "[upload-chrome] 上传成功 (HTTP $HTTP_STATUS)"
  echo "[upload-chrome] 对象为私有读，构建机走 OSS_ACCESS_KEY_ID/SECRET 鉴权拉取（见 fetch-chrome-deb.sh）"
else
  echo "[upload-chrome] 上传失败 (HTTP $HTTP_STATUS)" >&2
  cat "$RESP_FILE" >&2
  echo >&2
  exit 1
fi
