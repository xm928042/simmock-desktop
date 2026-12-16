#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FRONTEND_DIR="$ROOT_DIR/frontend"
VITE_BIN="$FRONTEND_DIR/node_modules/.bin/vite"
# 默认 5273，与 simmock-server 的 5173 错开，两个开发环境可同时启动。
PORT="${DESKTOP_PORT:-5273}"

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      echo "Usage: ./scripts/dev-web.sh [vite args...]"
      echo "Starts the Vite HMR frontend preview server at http://127.0.0.1:$PORT (browser demo adapter)."
      echo "DESKTOP_PORT overrides the port (default 5273; simmock-server dev uses 5173)."
      exit 0
      ;;
  esac
done

if [[ ! -d "$FRONTEND_DIR/node_modules" || ! -x "$VITE_BIN" ]]; then
  echo "[dev-web] Installing frontend dependencies..."
  (cd "$FRONTEND_DIR" && npm install)
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[dev-web] Port $PORT is already in use. Stop the process occupying it first:" >&2
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >&2 || true
  echo "[dev-web] Tip: pick another port with DESKTOP_PORT=<port> ./scripts/dev-web.sh" >&2
  exit 1
fi

echo "[dev-web] Starting Vite HMR preview server at http://127.0.0.1:$PORT (Ctrl+C to stop)"
cd "$FRONTEND_DIR"
exec "$VITE_BIN" --host 127.0.0.1 --port "$PORT" --strictPort "$@"
