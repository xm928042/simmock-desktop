#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FRONTEND_DIR="$ROOT_DIR/frontend"
VITE_BIN="$FRONTEND_DIR/node_modules/.bin/vite"

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      echo "Usage: ./scripts/dev-web.sh [vite args...]"
      echo "Starts the Vite HMR frontend preview server at http://127.0.0.1:5173 (browser demo adapter)."
      exit 0
      ;;
  esac
done

if [[ ! -d "$FRONTEND_DIR/node_modules" || ! -x "$VITE_BIN" ]]; then
  echo "[dev-web] Installing frontend dependencies..."
  (cd "$FRONTEND_DIR" && npm install)
fi

if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[dev-web] Port 5173 is already in use. Stop the existing server first:" >&2
  lsof -nP -iTCP:5173 -sTCP:LISTEN >&2 || true
  exit 1
fi

echo "[dev-web] Starting Vite HMR preview server at http://127.0.0.1:5173 (Ctrl+C to stop)"
cd "$FRONTEND_DIR"
exec "$VITE_BIN" --host 127.0.0.1 --port 5173 --strictPort "$@"
