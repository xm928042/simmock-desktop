# SimMock Desktop

English | [简体中文](README.md)

**SimMock Desktop** is an open-source, cross-platform multi-protocol local API debugger, programmable mock server, and load testing studio built from scratch on **Rust + Tauri + `simmock-core` + Vue 3 (TypeScript)**.

> **Positioning & Companion Mode**: `SimMock Desktop` runs completely offline as a standalone Git-friendly workstation and also operates as a **Local Companion** for **SimMock Server**, supporting three-way hash sync across dual-track `Local` and `Server` environments.

## Core Architecture

- **In-Process Native `simmock-core` Kernel (Zero External Interpreter)**:
  - `src-tauri/` embeds the upstream safe Rust `simmock-core` workspace crates (`simmock-faker`, `simmock-template`, `simmock-matcher`, `simmock-protocol`, `simmock-runner`) directly inside the desktop host—zero Node/Python sidecars or script engines required.
  - Supports **HTTP / GraphQL / SSE / WebSocket / gRPC** debugging, single-port local multi-protocol mock serving, declarative assertions, and native Rust step pipelines (`minijinja` sandbox) with zero JS sandbox (`pm.*` disabled).
- **Plain-Text Git-Friendly Workspace + App-Private SQLite (WAL)**:
  - Plain-text JSON and `.proto` files inside your workspace directory remain the single source of truth for clean Git versioning and code review.
  - App-private SQLite (`WAL` mode) stores search indexes, live traffic & persistent call logs, stub revision snapshots (up to 50 retained), and three-way sync baselines.
- **Isolated Load-Test Worker Subprocess**:
  - High-concurrency load execution runs in an isolated `simmock-cli worker --stdio-ipc` child process so CPU, memory, and connection pools never starve the UI or local mock listener. Projects and load plans are also directly runnable across multi-node clusters via `simmock-cli load --remote-workers` and `simmock-cli worker --grpc-listen`.
- **Native Five-Zone SimMock Workbench (`frontend/`)**:
  - Built with **Vue 3 + TypeScript + Pinia + vue-i18n + lucide-vue-next + Monaco Editor** and zero heavy third-party UI kit bloat.
  - **Multi-Protocol Collections, History & Mock Workbench**: HTTP / GraphQL / SSE / WebSocket / gRPC request execution with a unified 10-mode Body selector (`none / json / text / xml / html / javascript / raw / multipart / urlencoded / binary`), auto-generated default headers (toggleable visibility, per-row switch, case-insensitive override strikethrough, and native header key/value autocomplete), workbench-wide `${...}` variable/expression autocomplete & masked hover preview (backed by the live 74-entry `simmock-core` built-in function + Faker catalog), `Auth`, `Settings` (timeout, redirects, auto-decompress, gated self-signed TLS), in-flight Cancel, auto-extracted `:id`/`{id}` Path Variables, declarative zero-JS `Extract` rules to local environment/OS keychain, read-only Monaco response viewer (with image & strict `sandbox=""` HTML preview, binary-safe Save to File, `Cookies` tab), SQLite WAL debug history, outbound Debug Console drawer, stub match rules, `Schema Diff`, and one-click `Templatize`.
  - **Dual-Track Environments & Three-Way Sync (`Environment Manager` & `Sync & History`)**: Separates `Local` (personal) and `Server` (team) environment scopes with five-state hash comparison, line-level conflict resolution, atomic `sync_commit_resolution` baseline advancement, and read-only server preset protection (`managed_by_server`).
  - **Data Bank Workbench (`Data Bank`)**: Manages MySQL / PostgreSQL / SQLite / Redis datasources (with connectivity test probes), multi-scope variables (`global` / `api` / `scenario`), read-only-by-default queries, and variable extraction previews.
  - **Three-Phase Scenario Canvas (`Scenarios`)**: Orchestrates `Setup` -> `Main` -> `Teardown` step lanes with cross-phase warnings when database/Redis operations appear in `Main`, step latency diagnostics, assertion results, and extracted variable traces.
  - **Isolated Load Runner (`Load Runner`)**: `fixed_vu` / `constant_rps` / `ramping` / `spike` load profiles, CSV dataset partitioning previews, 13 SLA rule evaluations, non-loopback target confirmation (`desktop.load_confirm_required`), real-time 1-second dual KPI charts, and historical report baseline comparisons.
  - **Collapsible Live Traffic & Persistent Log Drawer (`Live Traffic & SQLite WAL`)**: Live stream buffering/pause, persistent SQLite log filtering by protocol/hit source/status/keyword, response `Schema Diff`, one-click `cURL` export, `Save as Stub`, and dynamic `Templatize`.
  - Ships Dark-First and high-contrast Light themes (`Inter` + `JetBrains Mono`) meeting WCAG `>= 4.5:1` contrast across primary foregrounds and protocol badges.

## Security Model

- **Zero Plaintext Secrets**: Secret environment variables, database/Redis credentials, and server sync tokens are stored strictly in the OS keychain (`keyring`: macOS Keychain / Windows Credential Manager / Linux Secret Service, falling back to `0600` machine-key encrypted app storage when Linux Secret Service is unavailable) and are never written to the Git workspace or web storage.
- **Desktop Outbound Policy (`OutboundPolicy`)**: Allows `127.0.0.1` and LAN debugging targets by default while honoring user-configured denylists; prevents only mock passthrough self-loops back to its own listener while permitting debug runner and load worker requests targeting local mock ports.
- **Zero JS Sandbox**: Never embeds JS runtimes (`pm.*`, `eval()`, `new Function()`); all transformations use `minijinja` sandboxed expressions and structured pipelines.

## Local Development & Verification

### Quick-Start Scripts

```bash
# Launch native Tauri desktop app (Vite HMR @ 127.0.0.1:5273 + Rust host)
./scripts/dev-desktop.sh

# Launch browser-only UI preview mode (in-memory demo adapter)
./scripts/dev-web.sh

# Override the port with DESKTOP_PORT. The default 5273 is distinct from
# simmock-server's frontend port 5173, so both dev environments can run at once.
```

### Frontend Typecheck, Tests & Production Build

```bash
cd frontend
npm install
./node_modules/.bin/vue-tsc --noEmit
npm test
npm run build
```

### Rust Host Check & Tests

```bash
cd src-tauri
cargo check --all-targets --locked
cargo test --locked
cargo clippy --all-targets --locked -- -D warnings
```

## Documentation

- Simplified Chinese README: [README.md](README.md)
- User Manual: [docs/USER_MANUAL.md](docs/USER_MANUAL.md)
- Design System Specification: [design-system/simmock-desktop/MASTER.md](design-system/simmock-desktop/MASTER.md)
