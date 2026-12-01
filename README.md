# SimMock Desktop

**SimMock** is an open-source, cross-platform desktop workbench for local HTTP/API mocking, programmable dynamic templates, live request inspection, and CORS-free online debugging — built with **Tauri v2 + Vue 3 + FastAPI Sidecar**.

> **Product Split**: `SimMock` is this offline-first Git-friendly desktop IDE (`tauri` + `sqlite` + local JSON files); team/enterprise multi-tenant collaboration lives separately in **SimMock Server**.

## Architecture

- **`packages/simmock-engine/`**: Standalone DB/FastAPI-free Python engine (template parser/evaluator, Faker providers, request match rules, cURL/HAR/OpenAPI importers, schema v2, SSRF guard).
- **`sidecar/`**: Single Python FastAPI process running multi-port workspace mock servers (`9001+`), SQLite WAL log/version persistence, debounced disk watcher, SSE live traffic stream, and CORS-free `proxy-send` debugger.
- **`frontend/`**: Vue 3 + TypeScript + Element Plus + Monaco Editor IDE implementing `design-system/simmock-desktop/MASTER.md` (`Inter` + `JetBrains Mono`, Light/Dark tokens, WCAG >= 4.5:1, container-query responsive breakpoints).
- **`src-tauri/`**: Native Tauri v2 shell managing sidecar lifecycle, CSPRNG `X-Sidecar-Token` handshake, OS Keyring secrets, system tray, native dialogs, and Overlay/Native window chrome.

## Local Development

### Quick Debug Launch (Live Auto-Reload, No Restart / Recompile)

When modifying Vue/TypeScript/CSS (`frontend/`) or Python (`sidecar/app/`, `packages/simmock-engine/`), changes take effect immediately on save — frontend updates via **Vite HMR** and Python backend/engine reloads automatically via **Uvicorn (`watchfiles`)**. Only Rust edits under `src-tauri/` need `--rebuild-rust`.

```bash
# Desktop debug window (Vite HMR at 127.0.0.1:5173 + Python auto-reload + pre-built debug shell)
./scripts/dev-desktop.sh
# Only pass --rebuild-rust if you changed Rust code under src-tauri/
./scripts/dev-desktop.sh --rebuild-rust

# Browser-only debug mode (Vite HMR at http://127.0.0.1:5173 + Python auto-reload)
./scripts/dev-web.sh
```

### Manual / Full Release Commands

```bash
# 1. Start Python Sidecar (requires packages/simmock-engine + sidecar deps)
cd sidecar
PYTHONPATH=../packages/simmock-engine:. SIMMOCK_SIDECAR_TOKEN=dev-token \
  python -m app.main --control-port 19200 --data-dir /tmp/simmock-dev

# 2. Start Frontend IDE (http://127.0.0.1:5173)
cd frontend
npm install
VITE_SIDECAR_PORT=19200 VITE_SIDECAR_TOKEN=dev-token npm run dev

# 3. Full Tauri Desktop App (requires Rust toolchain / cargo)
cd frontend && npm run build
cd .. && python sidecar/build_sidecar.py
cd src-tauri && cargo tauri dev
```

## Security Model

- All Sidecar Control API requests enforce `X-Sidecar-Token` header verification + exact `Origin` allowlist; SSE streams exchange a short-lived one-time `?ticket=` token.
- `X-Sidecar-Token` stays strictly in Rust/JS memory and is never persisted to `localStorage`, `sessionStorage`, or CLI argv.
- Environment secret values live exclusively in the OS keychain (`Keychain` / `Credential Manager` / `Secret Service`) and are never serialized into workspace Git files.

## Documentation

- User Manual: [docs/USER_MANUAL.md](docs/USER_MANUAL.md)
- Design System: [design-system/simmock-desktop/MASTER.md](design-system/simmock-desktop/MASTER.md)
