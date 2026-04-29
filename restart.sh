#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-3000}"
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG_FILE="$PROJECT_DIR/tmp/server.log"

generate_random() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

set_env_value() {
  local key="$1"
  local value="$2"

  if [ ! -f .env ]; then
    return
  fi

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

ensure_machine_id() {
  local current=""
  current="$(get_env_value SEARCH_BOSS_MACHINE_ID)"
  if [ -z "$current" ] || [[ "$current" == *"请替换"* ]]; then
    set_env_value "SEARCH_BOSS_MACHINE_ID" "$(detect_host_machine_id)"
    echo "==> 已写入稳定机器 ID: SEARCH_BOSS_MACHINE_ID"
  fi
}

mkdir -p "$PROJECT_DIR/tmp"

echo "==> 正在停止端口 $PORT 上的所有 node 进程..."
pids=$(lsof -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)
if [ -n "$pids" ]; then
  for pid in $pids; do
    cmd=$(ps -o command= -p "$pid" 2>/dev/null || true)
    echo "    kill $pid ($cmd)"
    kill "$pid" 2>/dev/null || true
  done
  sleep 1
  for pid in $pids; do
    if kill -0 "$pid" 2>/dev/null; then
      echo "    force kill $pid"
      kill -9 "$pid" 2>/dev/null || true
    fi
  done
else
  echo "    端口 $PORT 上没有正在运行的进程"
fi

echo "==> 后台启动 search-boss (端口 $PORT)..."
cd "$PROJECT_DIR"
ensure_machine_id
if command -v setsid >/dev/null 2>&1; then
  setsid nohup node src/server.js > "$LOG_FILE" 2>&1 < /dev/null &
else
  nohup node src/server.js > "$LOG_FILE" 2>&1 < /dev/null &
fi
echo "    PID: $!, 日志: $LOG_FILE"
