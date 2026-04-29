#!/usr/bin/env bash
#
# verify-no-tunnel.sh — 客户交付前最后一道闸，确认镜像中不含 tunnel 子系统
#
# 用法:
#   ./scripts/verify-no-tunnel.sh                       # 默认审计 search-boss:latest
#   ./scripts/verify-no-tunnel.sh search-boss:1.0.0     # 指定镜像 tag
#
# 退出码:
#   0 — 审计通过（无 tunnel 残留）
#   1 — 审计失败（检测到 tunnel 相关文件或路由）
#   2 — 参数或环境错误
#
set -euo pipefail

IMAGE="${1:-search-boss:latest}"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC}  $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC}  $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*"; }

if ! docker info &>/dev/null 2>&1; then
  log_error "Docker daemon 未启动"
  exit 2
fi

if ! docker image inspect "$IMAGE" &>/dev/null; then
  log_error "镜像不存在: $IMAGE"
  exit 2
fi

log_info "审计镜像: $IMAGE"

# 1. 文件系统层：不应存在 tunnel-* / socks5-* / tunnel-setup.html
FS_HITS=$(docker run --rm --entrypoint sh "$IMAGE" -c \
  "find /app -type f \( -name 'tunnel-*' -o -name 'socks5-*' -o -name 'tunnel-setup.html' \) 2>/dev/null" \
  || true)

# 2. 源码/产物层：不应包含 /tunnel/ 公开路由字串
ROUTE_HITS=$(docker run --rm --entrypoint sh "$IMAGE" -c \
  "grep -rsE '/tunnel/(ws|pac|setup|install|client)' /app/src /app/public 2>/dev/null" \
  || true)

FAIL=0

if [ -n "$FS_HITS" ]; then
  log_error "文件系统审计失败：检测到 tunnel 相关文件"
  echo "$FS_HITS"
  FAIL=1
else
  log_info "文件系统审计通过：无 tunnel 残留文件"
fi

if [ -n "$ROUTE_HITS" ]; then
  log_error "路由字串审计失败：检测到 /tunnel/ 公开路由"
  echo "$ROUTE_HITS"
  FAIL=1
else
  log_info "路由字串审计通过：无 /tunnel/ 公开路由"
fi

# 3. 运行时行为：启动镜像，确认默认配置下 /tunnel/setup 返回 404
# （这里只做文档提示，不实际启动 DB 依赖的容器；由部署后自检补齐）
log_warn "运行时行为审计未执行。部署后请执行:"
log_warn "  curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/tunnel/setup"
log_warn "  预期返回 404（tunnel 子系统已剥离或未启用）"

if [ "$FAIL" -ne 0 ]; then
  log_error "审计未通过。请重新执行 ./pack.sh（确认 WITH_TUNNEL=false）"
  exit 1
fi

log_info "审计通过：$IMAGE 可用于客户交付"
exit 0
