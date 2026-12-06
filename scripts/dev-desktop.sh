#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FRONTEND_DIR="$ROOT_DIR/frontend"
TAURI_BIN="$FRONTEND_DIR/node_modules/.bin/tauri"

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      echo "Usage: ./scripts/dev-desktop.sh [tauri dev args...]"
      echo "Starts the native Rust/Tauri desktop shell with Vite HMR (http://127.0.0.1:5173)."
      exit 0
      ;;
  esac
done

if [[ ! -d "$FRONTEND_DIR/node_modules" || ! -x "$TAURI_BIN" ]]; then
  echo "[dev-desktop] Installing frontend dependencies..."
  (cd "$FRONTEND_DIR" && npm install)
fi

if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[dev-desktop] Port 5173 is already in use. Stop the existing server first:" >&2
  lsof -nP -iTCP:5173 -sTCP:LISTEN >&2 || true
  exit 1
fi

cd "$ROOT_DIR"

if [[ -x "$TAURI_BIN" ]]; then
  echo "[dev-desktop] Launching native Tauri desktop workbench via @tauri-apps/cli..."
  exec "$TAURI_BIN" dev "$@"
elif command -v cargo-tauri >/dev/null 2>&1; then
  echo "[dev-desktop] Launching native Tauri desktop workbench via cargo tauri..."
  exec cargo tauri dev "$@"
else
  echo "[dev-desktop] Tauri CLI not found. Run 'npm --prefix frontend install' or install cargo-tauri." >&2
  exit 1
fi
