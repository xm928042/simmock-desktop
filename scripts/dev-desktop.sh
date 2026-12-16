#!/usr/bin/env bash
# 启动 SimMock 桌面端（Tauri + Vue，Vite HMR @ http://127.0.0.1:5273）。
# 端口默认 5273（可用 DESKTOP_PORT 覆盖），与 simmock-server 的 5173 错开，
# 两个开发环境可同时启动、互不冲突。
# 脚本自行托管 Vite（工作目录固定为 frontend/），并通过 --config 屏蔽 tauri.conf.json 中
# 依赖 cwd 的 beforeDevCommand，避免 "npm run dev" 在无 package.json 的目录失败，
# 同时把 devUrl 指向实际端口；
# 退出（含 Ctrl+C / 关闭窗口）时整组回收 Vite，不留孤儿占用端口。
set -euo pipefail
set -m

export PATH="$HOME/.cargo/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FRONTEND_DIR="$ROOT_DIR/frontend"
TAURI_BIN="$FRONTEND_DIR/node_modules/.bin/tauri"
PORT="${DESKTOP_PORT:-5273}"
VITE_PID=""

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      echo "Usage: ./scripts/dev-desktop.sh [tauri dev args...]"
      echo "Starts Vite (http://127.0.0.1:$PORT) and the native Rust/Tauri desktop shell."
      echo "DESKTOP_PORT overrides the port (default 5273; simmock-server dev uses 5173)."
      exit 0
      ;;
  esac
done

command -v cargo >/dev/null 2>&1 || { echo "[dev-desktop] cargo not found (install Rust via rustup)." >&2; exit 1; }

if [[ ! -d "$FRONTEND_DIR/node_modules" || ! -x "$TAURI_BIN" ]]; then
  echo "[dev-desktop] Installing frontend dependencies..."
  (cd "$FRONTEND_DIR" && npm install)
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[dev-desktop] Port $PORT is already in use. Stop the process occupying it first:" >&2
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >&2 || true
  echo "[dev-desktop] Tip: pick another port with DESKTOP_PORT=<port> ./scripts/dev-desktop.sh" >&2
  exit 1
fi

cleanup() {
  trap - EXIT INT TERM
  if [[ -n "$VITE_PID" ]]; then
    kill -TERM -- "-$VITE_PID" 2>/dev/null || kill -TERM "$VITE_PID" 2>/dev/null || true
    sleep 1
    kill -KILL -- "-$VITE_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

echo "[dev-desktop] Starting Vite on http://127.0.0.1:$PORT ..."
(cd "$FRONTEND_DIR" && exec ./node_modules/.bin/vite --host 127.0.0.1 --port "$PORT" --strictPort) &
VITE_PID=$!

for _ in $(seq 1 60); do
  curl -sf --max-time 2 -o /dev/null "http://127.0.0.1:$PORT/" && break
  kill -0 "$VITE_PID" 2>/dev/null || { echo "[dev-desktop] Vite exited unexpectedly." >&2; exit 1; }
  sleep 1
done
curl -sf --max-time 2 -o /dev/null "http://127.0.0.1:$PORT/" || { echo "[dev-desktop] Vite not ready in 60s." >&2; exit 1; }

echo "[dev-desktop] Launching native Tauri desktop workbench (first Rust build may take minutes)..."
cd "$ROOT_DIR"
"$TAURI_BIN" dev --config "{\"build\":{\"beforeDevCommand\":\"\",\"devUrl\":\"http://127.0.0.1:$PORT\"}}" "$@"
