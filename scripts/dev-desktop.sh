#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SIDECAR_PYTHON="$ROOT_DIR/sidecar/.venv/bin/python"
FRONTEND_DIR="$ROOT_DIR/frontend"
VITE_BIN="$FRONTEND_DIR/node_modules/.bin/vite"
TAURI_DIR="$ROOT_DIR/src-tauri"
DEBUG_BIN="$TAURI_DIR/target/debug/simmock-desktop"
DATA_DIR="${SIMMOCK_DATA_DIR:-$ROOT_DIR/.dev-data}"
SIDECAR_LOG="${SIMMOCK_DEV_SIDECAR_LOG:-$DATA_DIR/dev-sidecar.log}"
VITE_LOG="${SIMMOCK_DEV_VITE_LOG:-$DATA_DIR/dev-vite.log}"

REBUILD_RUST=0
for arg in "$@"; do
  case "$arg" in
    --rebuild-rust)
      REBUILD_RUST=1
      ;;
    -h|--help)
      echo "Usage: ./scripts/dev-desktop.sh [--rebuild-rust]"
      exit 0
      ;;
    *)
      echo "[dev-desktop] Unknown option: $arg" >&2
      echo "Usage: ./scripts/dev-desktop.sh [--rebuild-rust]" >&2
      exit 2
      ;;
  esac
done

if [[ ! -x "$SIDECAR_PYTHON" ]]; then
  echo "[dev-desktop] Missing sidecar virtualenv python: $SIDECAR_PYTHON" >&2
  exit 1
fi

if [[ ! -d "$FRONTEND_DIR/node_modules" || ! -x "$VITE_BIN" ]]; then
  echo "[dev-desktop] Installing frontend dependencies..."
  (cd "$FRONTEND_DIR" && npm install)
fi

if lsof -nP -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[dev-desktop] Port 5173 is already in use. Stop the existing server first:" >&2
  lsof -nP -iTCP:5173 -sTCP:LISTEN >&2 || true
  exit 1
fi

if [[ "$REBUILD_RUST" -eq 1 || ! -x "$DEBUG_BIN" ]]; then
  echo "[dev-desktop] Building Rust debug shell ($DEBUG_BIN)..."
  (cd "$TAURI_DIR" && cargo build)
fi

mkdir -p "$DATA_DIR"

SIDECAR_PORT="${SIMMOCK_DEV_SIDECAR_PORT:-$("$SIDECAR_PYTHON" -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')}"
SIDECAR_TOKEN="${SIMMOCK_DEV_SIDECAR_TOKEN:-$("$SIDECAR_PYTHON" -c 'import secrets; print(secrets.token_hex(32))')}"

SIDECAR_PID=""
VITE_PID=""
APP_PID=""
cleanup() {
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" >/dev/null 2>&1; then
    kill "$APP_PID" >/dev/null 2>&1 || true
    wait "$APP_PID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$VITE_PID" ]] && kill -0 "$VITE_PID" >/dev/null 2>&1; then
    kill "$VITE_PID" >/dev/null 2>&1 || true
    wait "$VITE_PID" >/dev/null 2>&1 || true
  fi
  if [[ -n "$SIDECAR_PID" ]] && kill -0 "$SIDECAR_PID" >/dev/null 2>&1; then
    kill "$SIDECAR_PID" >/dev/null 2>&1 || true
    wait "$SIDECAR_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

echo "[dev-desktop] Starting Python Sidecar with live auto-reload on 127.0.0.1:$SIDECAR_PORT (data_dir: $DATA_DIR)"
(
  cd "$ROOT_DIR/sidecar"
  exec env PYTHONPATH="$ROOT_DIR/packages/simmock-engine:$ROOT_DIR/sidecar" \
    SIMMOCK_DATA_DIR="$DATA_DIR" \
    SIMMOCK_SIDECAR_TOKEN="$SIDECAR_TOKEN" \
    "$SIDECAR_PYTHON" -m uvicorn app.main:create_dev_app \
      --factory \
      --host 127.0.0.1 \
      --port "$SIDECAR_PORT" \
      --reload \
      --reload-dir "$ROOT_DIR/sidecar/app" \
      --reload-dir "$ROOT_DIR/packages/simmock-engine/simmock_engine" \
      --log-level info
) >"$SIDECAR_LOG" 2>&1 &
SIDECAR_PID=$!

for _ in $(seq 1 80); do
  if ! kill -0 "$SIDECAR_PID" >/dev/null 2>&1; then
    echo "[dev-desktop] Sidecar exited unexpectedly. Log:" >&2
    tail -n 40 "$SIDECAR_LOG" >&2 || true
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:$SIDECAR_PORT/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

if ! curl -fsS "http://127.0.0.1:$SIDECAR_PORT/health" >/dev/null 2>&1; then
  echo "[dev-desktop] Sidecar health check timed out on port $SIDECAR_PORT. Log:" >&2
  tail -n 40 "$SIDECAR_LOG" >&2 || true
  exit 1
fi

echo "[dev-desktop] Starting Vite HMR server on http://127.0.0.1:5173"
(
  cd "$FRONTEND_DIR"
  exec env VITE_SIDECAR_PORT="$SIDECAR_PORT" \
    VITE_SIDECAR_TOKEN="$SIDECAR_TOKEN" \
    "$VITE_BIN" --host 127.0.0.1 --port 5173 --strictPort
) >"$VITE_LOG" 2>&1 &
VITE_PID=$!

for _ in $(seq 1 80); do
  if ! kill -0 "$VITE_PID" >/dev/null 2>&1; then
    echo "[dev-desktop] Vite exited unexpectedly. Log:" >&2
    tail -n 40 "$VITE_LOG" >&2 || true
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:5173" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

if ! curl -fsS "http://127.0.0.1:5173" >/dev/null 2>&1; then
  echo "[dev-desktop] Vite timed out on port 5173. Log:" >&2
  tail -n 40 "$VITE_LOG" >&2 || true
  exit 1
fi

echo "[dev-desktop] Launching debug desktop window (Vite HMR + Python auto-reload)..."
SIMMOCK_DATA_DIR="$DATA_DIR" \
  SIMMOCK_DEV_SIDECAR_PORT="$SIDECAR_PORT" \
  SIMMOCK_DEV_SIDECAR_TOKEN="$SIDECAR_TOKEN" \
  "$DEBUG_BIN" &
APP_PID=$!

wait "$APP_PID"
