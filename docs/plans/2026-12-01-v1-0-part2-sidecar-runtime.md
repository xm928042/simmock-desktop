# Python Sidecar Runtime (`sidecar`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建单一异步 Python Sidecar 进程 `sidecar/`，在同一个 `asyncio` 事件循环中安全管理 Control API、多项目独立端口 Mock 运行时、纯文本 Git 工作区、去抖 File Watcher、4 表 SQLite WAL 运行态、无 CORS 代理调试器及 SSE 实时流量总线。

**Architecture:** Sidecar 通过 stdin 管道受 Tauri 看门狗监督（断管即自动优雅退出并释放端口）；Control API 仅绑定 `127.0.0.1:<control_port>` 并校验一次性 `X-Sidecar-Token` 与 WebView Origin；每个打开的本地工作区文件夹为其自身唯一真源，`runtime.db` 仅记录运行态日志、历史草稿、本地端口覆盖及同步基线。

**Tech Stack:** Python `>=3.11`、`simmock-engine`（本地可编辑依赖）、`FastAPI==0.115.0`、`uvicorn[standard]==0.32.0`、`aiosqlite==0.20.0`、`watchfiles`（Rust-backed 去抖文件监听）、`httpx==0.27.2`、`pytest` + `pytest-asyncio`

**Spec:** [2026-12-01-simmock-desktop-design.md](../specs/2026-12-01-simmock-desktop-design.md)（§3.2、§5.3、§6.1、§6.2、§7.2-A）

## Global Constraints

- **彻底禁止 `FOR UPDATE`**：单进程单事件循环内一律使用工作区粒度的 `asyncio.Lock`。
- **SQLite 配置**：`runtime.db` 必须开启 `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`；严禁把接口/模板真源写入 `runtime.db`。
- **Control API 与 Mock 端口边界**：Control API 永久绑定 `127.0.0.1:<control_port>`；项目 Mock 服务默认绑定 `127.0.0.1:<port>`，仅项目显式开启 `lan_enabled=true` 时才绑定 `0.0.0.0:<port>`。
- **密钥隔离**：Secret 仅通过 Rust 调 `PUT /internal/secrets` 写入 Sidecar 纯内存字典；永不落盘工作区或 `runtime.db`、永不打印日志、永不向前端 GET 回显明文。
- **跨平台文件名**：接口文件全小写 ASCII `<method>-<sanitized_slug>[-<6位稳定哈希>].api.json`；路径一律经 `pathlib.Path` 规范化。

## Review Focus

1. 缺少或错误 `X-Sidecar-Token`、或携带非法网页 `Origin`（如 `https://evil.example`）调用任意 Control API 时，一律返回 401/403 拒绝，不执行写盘或透传操作。
2. 父进程断管（stdin EOF）必须在 2 秒内触发 Sidecar 自动优雅关闭 Control API 与所有正在运行的 Mock 端口，测试验证端口随即释放、零僵尸残留。
3. 外部 `git pull` 或编辑器写入损坏 JSON 接口/模板文件时，Sidecar 仅将该文件记录进工作区 `parse_errors` 列表，同项目其余正常接口的 Mock 服务继续 200 正常响应。
4. 未写完或含未加引号 `${expr}` 的 `*.template.json` 原文保存不报错；桌面端自身原子写盘在 500ms 自写忽略窗口内不得触发 File Watcher 无意义重载死循环。
5. 目标端口被外部进程占用时，`RuntimeManager.start_workspace` 返回结构化错误码 `PORT_IN_USE` 与建议可用端口；用户改绑本地端口仅写入 `runtime.db` `workspaces.local_port_override`，Git 工作区 `simmock.project.json` 保持零变更。

---

### Task 1: Sidecar 骨架与 SQLite WAL 4 表运行态存储层

**Files:**
- Create: `sidecar/pyproject.toml`
- Create: `sidecar/app/__init__.py`
- Create: `sidecar/app/storage/__init__.py`
- Create: `sidecar/app/storage/runtime_db.py`
- Test: `sidecar/tests/test_runtime_db.py`

**Interfaces:**
- Consumes: `aiosqlite`
- Produces:
  - `class RuntimeDB`:
    - `async def init(self) -> None`（建 4 张表：`workspaces`, `request_logs`, `example_versions`, `debug_history` + WAL/busy_timeout）
    - `async def upsert_workspace(self, *, name: str, folder_path: str, local_port_override: int | None = None, lan_override: bool | None = None) -> dict`
    - `async def set_port_override(self, workspace_id: int, port: int | None, lan_override: bool | None = None) -> None`
    - `async def append_request_log(self, entry: dict) -> int`（含超出 `max_rows` 或 `retention_days` 自动滚动清理）
    - `async def query_request_logs(self, *, workspace_id: int | None = None, match_source: str | None = None, limit: int = 100, offset: int = 0) -> tuple[list[dict], int]`
    - `async def save_debug_history(self, entry: dict) -> int`（滚动保留最近 200 条）
    - `async def list_debug_history(self, workspace_id: int | None = None, limit: int = 50) -> list[dict]`

- [ ] **Step 1: 编写失败测试**

在 `sidecar/tests/test_runtime_db.py` 编写测试：校验初始化后精准存在 4 张表（`workspaces`, `request_logs`, `example_versions`, `debug_history`）、`PRAGMA journal_mode` 为 `wal`、`append_request_log` 超过保留条数自动淘汰旧记录、`save_debug_history` 保留最近 200 条。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && python3 -m pytest tests/test_runtime_db.py -v`  
Expected: FAIL

- [ ] **Step 3: 创建 `sidecar/pyproject.toml` 并实现 `runtime_db.py`**

`sidecar/pyproject.toml` 声明本地依赖 `simmock-engine`、`fastapi==0.115.0`、`uvicorn[standard]==0.32.0`、`aiosqlite==0.20.0`、`watchfiles>=0.24`、`httpx==0.27.2`；在 `runtime_db.py` 用参数化 SQL 实现 4 张表及滚动淘汰逻辑。

- [ ] **Step 4: 安装依赖并复跑测试**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && python3 -m pip install -e "../packages/simmock-engine" -e ".[dev]" && pytest tests/test_runtime_db.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/pyproject.toml sidecar/app/__init__.py sidecar/app/storage sidecar/tests/test_runtime_db.py
git commit -m "feat(sidecar): add SQLite WAL runtime storage with 4 runtime tables"
```

---

### Task 2: 纯文本 Git 工作区读写器与内置 Demo 工作区

**Files:**
- Create: `sidecar/app/workspace/__init__.py`
- Create: `sidecar/app/workspace/naming.py`
- Create: `sidecar/app/workspace/io.py`
- Create: `sidecar/app/workspace/demo.py`
- Test: `sidecar/tests/test_workspace_io.py`

**Interfaces:**
- Consumes: `simmock_engine.matcher.models`, `simmock_engine.protocol.schema_v2`
- Produces:
  - `api_file_slug(method: str, path: str, existing_slugs: set[str] | None = None) -> str`（全小写 ASCII `<method>-<sanitized_slug>[-<6位稳定哈希>]`）
  - `@dataclass class WorkspaceSnapshot`（`project`, `directories`, `apis`, `parse_errors: list[ParseErrorItem]`, `file_mtimes: dict[str, float]`）
  - `class WorkspaceStore`:
    - `def load(self, root: Path) -> WorkspaceSnapshot`（单个损坏 JSON 只进入 `parse_errors`，不抛异常打断其余接口加载）
    - `def save_project(self, root: Path, project_meta: dict) -> None`
    - `def save_api_and_stub(self, root: Path, api_dict: dict, stub_meta: dict, template_raw: str) -> tuple[Path, Path]`（`*.template.json` 若为合法 JSON 自动 2-space 格式化，否则原样 UTF-8 落盘；自动维护 `.gitignore`）
    - `def to_server_v2_payload(self, root: Path) -> dict`
    - `def import_from_v2_payload(self, root: Path, payload: dict, conflict_strategy: str = "rename") -> dict`
  - `ensure_demo_workspace(base_dir: Path) -> Path`（创建含 `$repeat` 分页、路径参数分支、延迟与环境变量的开箱即用 Demo 工作区）

- [ ] **Step 1: 编写失败测试（Review Focus #3、#4）**

在 `sidecar/tests/test_workspace_io.py` 编写测试：
- 校验同目录下 `/Users/{id}` 与 `/users/{id}` 生成无大小写冲突的确定性小写文件名；
- 校验含未加引号 `${user_id}` 草稿的 `01-draft.template.json` 可原文保存并原样读回；
- 校验向某 `*.api.json` 写入损坏 JSON 后，`load()` 正常加载同工作区其他接口且 `parse_errors` 精确记录损坏文件路径；
- 校验与 `simmock_engine.protocol.export_to_server_v2` 往返无损。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_workspace_io.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `naming.py`、`io.py` 与 `demo.py`**

写盘采用同目录临时文件 + `os.replace` 原子替换；每次写入前自动确认工作区 `.gitignore` 包含 `.simmock.local.json`、`*.local.env`、`.DS_Store`。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_workspace_io.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/workspace sidecar/tests/test_workspace_io.py
git commit -m "feat(sidecar): add Git-friendly workspace reader/writer and demo project"
```

---

### Task 3: 去抖 File Watcher 与自写忽略窗口

**Files:**
- Create: `sidecar/app/workspace/watcher.py`
- Test: `sidecar/tests/test_watcher.py`

**Interfaces:**
- Consumes: `watchfiles.awatch`, `WorkspaceStore`
- Produces:
  - `class WorkspaceWatcher`:
    - `def mark_self_write(self, file_path: Path, ttl_ms: int = 500) -> None`
    - `async def watch(self, workspace_id: int, root: Path, on_reload: Callable[[int, WorkspaceSnapshot], Awaitable[None]]) -> None`（150ms 去抖；忽略 `.git/` 与自写窗口事件）

- [ ] **Step 1: 编写失败测试（Review Focus #4）**

在 `sidecar/tests/test_watcher.py` 编写测试：模拟外部直接修改模板文件，验证 500ms 内触发 `on_reload` 且读取到新内容；模拟先调 `mark_self_write(path)` 再写盘，验证不触发 `on_reload`。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_watcher.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `watcher.py`**

基于 `watchfiles.awatch(..., debounce=150)` 维护 `dict[Path, float]` 过期时间戳清理自写回环。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_watcher.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/workspace/watcher.py sidecar/tests/test_watcher.py
git commit -m "feat(sidecar): add debounced workspace file watcher with self-write suppression"
```

---

### Task 4: 单进程多端口 Mock 运行时与透传录制（`RuntimeManager`）

**Files:**
- Create: `sidecar/app/traffic/__init__.py`
- Create: `sidecar/app/traffic/bus.py`
- Create: `sidecar/app/runtime/__init__.py`
- Create: `sidecar/app/runtime/mock_app.py`
- Create: `sidecar/app/runtime/manager.py`
- Test: `sidecar/tests/test_runtime_manager.py`

**Interfaces:**
- Consumes: `simmock_engine.matcher`, `simmock_engine.template`, `WorkspaceStore`, `RuntimeDB`
- Produces:
  - `class TrafficBus`: `publish(event: dict) -> None`、`subscribe() -> AsyncIterator[dict]`
  - `class RuntimeManager`:
    - `def get_active_ports(self) -> set[int]`（注入给 `DesktopOutboundPolicy` 防自循环）
    - `async def start_workspace(self, workspace_id: int, *, snapshot: WorkspaceSnapshot, port: int, lan_enabled: bool = False) -> dict`（端口被占用抛出带 `code="PORT_IN_USE"` 与 `suggested_port: int` 的结构化错误）
    - `async def stop_workspace(self, workspace_id: int) -> None`
    - `async def hot_reload(self, workspace_id: int, snapshot: WorkspaceSnapshot) -> None`（原子替换内存路由，不重启端口）
    - `async def stop_all(self) -> None`

- [ ] **Step 1: 编写失败测试（Review Focus #3、#5）**

在 `sidecar/tests/test_runtime_manager.py` 编写测试：
- 启动 2 个随机空闲端口工作区，验证同时发起 HTTP 请求均准确命中各自 Stub、支持 `base_path` 前缀剥离、支持固定/随机延迟、并向 `TrafficBus` 与 `request_logs` 写入记录；
- 当第 3 个工作区尝试绑定已被外部 socket 占用的端口时，断言抛 `PORT_IN_USE` 且返回可用 `suggested_port`；
- 校验未命中时若配置 `upstream_proxy.enabled=true` 且非自身 Mock 端口则透传真实响应并可选自动录制为 Stub，若指向自身绑定端口则拒绝防自循环。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_runtime_manager.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `bus.py`、`mock_app.py` 与 `manager.py`**

在同事件循环中用 `asyncio.create_task(server.serve())` 启停 `uvicorn.Server`（关闭 `install_signal_handlers` 以免覆盖主进程信号），以工作区级 `asyncio.Lock` 保护端口表切换。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_runtime_manager.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/traffic sidecar/app/runtime sidecar/tests/test_runtime_manager.py
git commit -m "feat(sidecar): add multi-port uvicorn RuntimeManager and traffic bus"
```

---

### Task 5: Control API 安全中间件、stdin EOF 看门狗与内存 Secret 同步

**Files:**
- Create: `sidecar/app/control/__init__.py`
- Create: `sidecar/app/control/security.py`
- Create: `sidecar/app/control/secrets_mem.py`
- Create: `sidecar/app/main.py`
- Test: `sidecar/tests/test_control_security.py`

**Interfaces:**
- Consumes: `RuntimeManager`, `RuntimeDB`, `TrafficBus`
- Produces:
  - CLI 入口：`python -m app.main --control-port <port> --data-dir <path>`（从环境变量 `SIMMOCK_SIDECAR_TOKEN` 或首行 stdin 读取令牌）
  - `GET /health`（无敏感信息探活，返回 `{"status": "ok", "pid": ...}`）
  - `PUT /internal/secrets`（受 `X-Sidecar-Token` 保护，将 Secret 字典同步至 `MemorySecretStore`，永不落盘与回显）
  - `POST /api/control/sse-ticket`（签发短期一次性 SSE 票据，供 `EventSource` 使用）
  - `start_stdin_watchdog(on_eof: Callable[[], Awaitable[None]])`

- [ ] **Step 1: 编写失败测试（Review Focus #1、#2）**

在 `sidecar/tests/test_control_security.py` 编写测试：
- 无 `X-Sidecar-Token`、错误令牌或携带 `Origin: https://evil.example` 请求控制面接口返回 401/403；
- `PUT /internal/secrets` 写入后可通过内部解析器读取 `${secret.API_KEY}`，但没有任何控制面接口回显明文且 `runtime.db` 无记录；
- 子进程拉起 Sidecar 并启动一个 Mock 端口后关闭子进程 stdin 管道，断言 Sidecar 在 2 秒内退出码 0 退出且该 Mock 端口立即可重新绑定。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_control_security.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `security.py`、`secrets_mem.py` 与 `main.py`**

允许无 Origin（原生/curl 测试客户端）或 `tauri://localhost` / `http://tauri.localhost` / `http://localhost:5173`（dev 开关）Origin；stdin watcher 使用后台线程读取 EOF 并向 asyncio loop 投递优雅停机信号。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_control_security.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/control sidecar/app/main.py sidecar/tests/test_control_security.py
git commit -m "feat(sidecar): add Control API token/origin guard, memory secrets, and stdin EOF watchdog"
```

---

### Task 6: 工作区、目录、接口、Stub 与导入导出控制面路由

**Files:**
- Create: `sidecar/app/control/workspaces.py`
- Create: `sidecar/app/control/apis.py`
- Create: `sidecar/app/control/port_io.py`
- Modify: `sidecar/app/main.py`（挂载路由）
- Test: `sidecar/tests/test_control_crud.py`

**Interfaces:**
- Consumes: `WorkspaceStore`, `WorkspaceWatcher`, `RuntimeManager`, `RuntimeDB`, `simmock_engine.importers`
- Produces Control API 路由（均挂 `/api/control` 前缀）：
  - `GET /workspaces`、`POST /workspaces/open`、`POST /workspaces/create`、`POST /workspaces/{id}/start`、`POST /workspaces/{id}/stop`、`PUT /workspaces/{id}/port`（写入 `local_port_override`，不改 `simmock.project.json`，除非传 `persist_to_project=true`）
  - `GET /workspaces/{id}/tree`、`POST /workspaces/{id}/apis`、`PUT /workspaces/{id}/apis/{slug}`、`DELETE /workspaces/{id}/apis/{slug}`、`PUT /workspaces/{id}/apis/{slug}/stubs/{stub_slug}`
  - `POST /workspaces/{id}/import/curl`、`POST /workspaces/{id}/import/har`、`POST /workspaces/{id}/import/openapi`、`POST /workspaces/{id}/import/simmock`
  - `GET /workspaces/{id}/export/simmock`、`GET /workspaces/{id}/export/openapi`

- [ ] **Step 1: 编写失败测试（Review Focus #5）**

编写 CRUD、端口改绑不污染 `simmock.project.json`、`cURL`/`HAR`/`OpenAPI`/`SimMock v2` 导入导出及热重载触发的 API 测试。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_control_crud.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现路由并在 `main.py` 注册**

写盘前调用 `watcher.mark_self_write`，写盘后调用 `runtime_manager.hot_reload` 立即更新运行中内存路由。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_control_crud.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/control/workspaces.py sidecar/app/control/apis.py sidecar/app/control/port_io.py sidecar/app/main.py sidecar/tests/test_control_crud.py
git commit -m "feat(sidecar): add workspace, API/stub CRUD, and import/export control routes"
```

---

### Task 7: 代理调试器（`proxy-send`）、快速调试草稿与一键存 Stub

**Files:**
- Create: `sidecar/app/control/proxy.py`
- Modify: `sidecar/app/main.py`
- Test: `sidecar/tests/test_proxy_send.py`

**Interfaces:**
- Consumes: `httpx.AsyncClient`, `MemorySecretStore`, `RuntimeDB`, `WorkspaceStore`
- Produces:
  - `POST /api/control/proxy-send`（代发 HTTP 请求，支持工作区环境变量 + `${secret.*}` 内存替换 + 用户出站黑名单校验，返回真实 `status_code`, `headers`, `body_text`, `latency_ms`，并在请求成功后写入 `debug_history`）
  - `GET /api/control/debug-history`、`DELETE /api/control/debug-history/{id}`
  - `POST /api/control/workspaces/{id}/apis/{slug}/stubs/from-response`（将调试真实响应或流量记录一键沉淀为 Stub）

- [ ] **Step 1: 编写失败测试**

在 `sidecar/tests/test_proxy_send.py` 启动本地测试 Mock 端口与回显上游服务器，验证 `proxy-send` 能带着 `Authorization: Bearer ${secret.API_TOKEN}` 从内存替换 Secret 发往目标并正确记录 `debug_history`，且「一键存为 Stub」写盘后立即生效。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_proxy_send.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `proxy.py` 并挂载**

在构建请求头/URL/Body 时临时替换 `${secret.*}` 仅用于本次 `httpx` 请求；持久化到 `debug_history` 时对含 `${secret.*}` 的原始模板保留占位符原文，绝不写入 Secret 明文。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_proxy_send.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/control/proxy.py sidecar/app/main.py sidecar/tests/test_proxy_send.py
git commit -m "feat(sidecar): add CORS-free proxy-send debugger and save-as-stub route"
```

---

### Task 8: 实时流量 SSE 总线、历史日志查询与全局设置端点

**Files:**
- Create: `sidecar/app/control/traffic.py`
- Create: `sidecar/app/control/settings.py`
- Modify: `sidecar/app/main.py`
- Test: `sidecar/tests/test_traffic_sse.py`

**Interfaces:**
- Consumes: `TrafficBus`, `RuntimeDB`, `DesktopOutboundPolicy`
- Produces:
  - `GET /api/control/traffic/stream?ticket=<one_time_ticket>`（`text/event-stream`，推送 `traffic` 事件与心跳）
  - `GET /api/control/logs`、`DELETE /api/control/logs`
  - `GET /api/control/settings`、`PUT /api/control/settings`（出站黑名单 `outbound_denylist`、日志保留天数/条数等本地非敏感偏好，存于 `data-dir/settings.json`）

- [ ] **Step 1: 编写失败测试**

在 `sidecar/tests/test_traffic_sse.py` 测试：获取一次性 SSE 票据建立流连接后，向运行中 Mock 端口发 1 次请求，SSE 立即收到对应 `traffic` 事件并写入 `request_logs`；无有效票据直接连 SSE 返回 401。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest tests/test_traffic_sse.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `traffic.py` 与 `settings.py` 并全量回归**

实现一次性 SSE ticket 校验（内存 TTL 60 秒用后即焚）、流式心跳与异步断开清理。

- [ ] **Step 4: 运行全部 Sidecar 测试**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/sidecar && pytest -v`  
Expected: PASS（全量绿色）

- [ ] **Step 5: Commit**

```bash
git add sidecar/app/control/traffic.py sidecar/app/control/settings.py sidecar/app/main.py sidecar/tests/test_traffic_sse.py
git commit -m "feat(sidecar): add SSE live traffic stream, log queries, and runtime settings"
```
