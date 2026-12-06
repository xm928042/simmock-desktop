# Tauri Rust 原生宿主与双层本地运行时 产品需求文档（PRD）

> **功能标识**：`tauri-native-host`  
> **创建日期**：`2026-12-06`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（上游只读锁定 `simmock-core` `rev = 5c5f40e76239f9c724d425bcb2c7837937b89258`）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)（第 4 章、第 6 章、第 7 章 Phase 3）

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. 桌面端历史架构依赖外部解释器子进程与 HTTP 桥接通信，启动慢、体积大、存在跨语言行为漂移且无法承载单机万级 QPS 压测与五协议双向调试。
  2. 上游共享内核 `simmock-core` 已完成全部 6 个纯 Rust crate（`simmock-faker`、`simmock-template`、`simmock-matcher`、`simmock-protocol`、`simmock-runner`、`simmock-cli`），亟需在 `simmock-desktop/src-tauri` 落成彻底的纯 Rust 原生进程内宿主。
  3. 团队需要在本地拥有 Git 友好的纯文本项目资产目录作为唯一真源，同时具备毫秒级检索缓存、实时流量录制、历史快照回滚、零明文凭据保护与资源隔离的高并发压测执行能力。
- **目标用户与使用场景**：
  - 本地后端/前端开发工程师：单端口同时启动 HTTP / GraphQL / SSE / WebSocket / gRPC 动态 Mock，实时查看命中与透传流量，编辑外部文件自动热重载。
  - 测试工程师：本地直连 MySQL / PostgreSQL / SQLite / Redis 编排三段式 Scenario，一键发起隔离压测并实时观测吞吐与分位延迟。
  - 团队协作者：通过纯文本目录提交 Git PR，并与 `simmock-server` 进行双轨 `local / server` 环境三路同步。
- **核心价值与成功指标**：
  - 彻底移除 Python Sidecar 双轨运行时，桌面宿主冷启动内嵌内核耗时 `< 300ms`。
  - 纯文本工作区读写 100% 与 `SimMockProjectEnvelope` 双向无损对齐，且写盘前强制通过 `validate_project_secrets` 硬门禁（Secret 零泄露）。
  - `notify` 文件监控具备自写防回环抑制与批事件防抖合并，外部编辑保存后 `<= 500ms` 自动热重载对应 Mock 实例。
  - 压测统一通过独立子进程 `simmock-cli worker --stdio-ipc` 隔离执行，用户点击停止或退出应用后 `<= 2s` 彻底终止子进程树，零孤儿进程残留。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 在 `simmock-desktop/src-tauri` 中通过远端 Git `rev` 锁定接入 `simmock-core` 全部运行时 crate（严禁写入本地相对路径依赖；本地开发通过根目录 `.cargo/config.toml` `[patch]` 联调）。
- 彻底清理历史 Python Sidecar 运行时代码（`src-tauri/src/sidecar.rs`、`src-tauri/binaries/simmock-sidecar*`、`packages/`、`sidecar/`、`tests/test_part4_tauri_contracts.py`），历史代码已归档于 `legacy-sidecar` 分支。
- 实现双层凭据保护 `KeyringVault`（OS 原生钥匙串为主，无 Secret Service 时自动降级为应用私有目录 `0600` 权限 AES-256-GCM 机器密钥加密文件），并实现 `simmock_runner::SecretProvider` trait。
- 实现纯文本 Git 友好目录读写引擎 `WorkspaceStore`（按第 4.3 节目录规范拆分读写，同时兼容读取单文件 `simmock.project.json`）及 `.gitignore` 自动守护与单文件故障隔离。
- 实现 `notify` 文件系统监听与自写防回环抑制器 `WorkspaceWatcher`，支持热重载 `MockServerHandle` 并向前端广播变更事件。
- 实现应用私有 SQLite（WAL）运行时缓存库 `RuntimeDb`（`workspaces`、`search_index`、`request_logs`、`example_versions`、`load_reports` 五张核心表，含日志自动裁剪与快照 50 条滚动上限）。
- 实现多工作区单端口五协议 Mock 管理器与全协议执行门面 `DesktopHostRuntime`（HTTP / GraphQL / SSE / WebSocket / gRPC、三段式 Scenario、MySQL/PG/SQLite/Redis 数据银行、`templatize` / `schema_diff` / 模板预览、全格式导入导出、双轨三路同步规划与远端通信），注入 `DesktopLocalPolicy`。
- 实现独立压测子进程管理器 `LoadWorkerManager`（多路径解析 `simmock-cli`，基于 NDJSON `--stdio-ipc` 流式转发 `MetricsTick`、持久化 `LoadReportEnvelope`、非本机高压二次确认门禁及退出零孤儿强杀）。
- 完整暴露类型安全的 Tauri IPC 命令面（统一返回结构化双语错误），并配齐单元与端到端集成测试。

### 2.2 明确非目标（Non-Goals）
- 不在本期重写 `simmock-desktop/frontend` 的 Vue 界面与 Pinia 状态树（归属 `PRD-03B` / `PRD-03C` / `PRD-03D`）；本期保持既有 `frontend/` 可继续通过 `vue-tsc --noEmit && npm run build`。
- 不在本期引入跨平台安装包签名与 CI 制品打包脚本（归属 `PRD-05`）。
- 不在本期引入任何 JS 沙箱或 `pm.*` 执行能力。
- 不在本期向 `simmock-server` 新增后端接口（远端同步客户端严格按 `simmock-architecture.md` 第 3.3 节契约定义）。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为本地开发工程师，我希望打开任意包含纯文本资产的文件夹后，一键在独立本地端口启动五协议动态 Mock，并能在 VS Code 修改 Stub 模板后立即自动热重载生效，以便在零重启下完成联调。
- 作为测试工程师，我希望在桌面端直接发起 HTTP/GraphQL/SSE/WS/gRPC 调试、执行包含 MySQL/PG/SQLite/Redis 步骤的三段式 Scenario，并在点击启动高并发压测时由独立子进程承载负载，以便桌面 UI 始终丝滑响应且可随时紧急中止。
- 作为安全敏感团队成员，我希望所有数据库密码、环境密钥与服务端 Token 仅保存在 OS 钥匙串或加密私密文件内，即使将整个项目目录推送到 Git 仓库也绝不泄露任何明文凭据。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["用户打开/保存工作区目录"] --> B["WorkspaceStore 读取与 Secret 硬门禁校验"]
    B --> C{"是否存在损坏单文件?"}
    C -->|"是"| D["隔离故障文件并记录 WorkspaceParseError<br/>其余健康路由继续可用"]
    C -->|"否"| E["更新 SQLite WAL 索引与快照"]
    D --> E
    E --> F["WorkspaceWatcher 监听外部变更<br/>自写抑制窗口防回环"]
    F --> G["热重载 MockServerHandle<br/>(DesktopLocalPolicy)"]
    G --> H["MockTrafficEvent 写入 request_logs<br/>并实时推送至前端抽屉"]
    A --> I["用户发起压测"]
    I --> J{"非本机且高压 >1000 RPS?"}
    J -->|"未确认"| K["返回双语确认拦截错误"]
    J -->|"已确认或本机"| L["派生 simmock-cli worker --stdio-ipc 子进程"]
    L --> M["流式转发 MetricsTick -> 写入 load_reports -> 退出/停止强杀进程树"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 双语结构化错误与脱敏 | 定义 `DesktopHostError` 包装 `simmock_template::BilingualError`（含 `code`、`message_zh`、`message_en` 及可选 `details`）。所有 Tauri Command 均返回 `Result<T, DesktopHostError>`，严禁将裸 panic、未脱敏密钥或栈追踪暴露给前端。 |
| `FR-02` | OS 钥匙串 + 加密降级 `KeyringVault` | 实现 `simmock_runner::SecretProvider`：优先使用 `keyring::Entry` 读写 OS 原生凭据库；若当前环境无可用 Secret Service（如无头 Linux/容器），自动切换至 `<app_data_dir>/vault.enc`（AES-256-GCM 密文，随机 32 字节密钥存放于 `0o600` 权限 `<app_data_dir>/vault.key`）。另维护仅含 `(scope, key)` 元数据的索引文件以支持跨重启枚举；所有读接口绝不返回明文。支持测试隔离构造，单元测试绝不污染宿主真实钥匙串。 |
| `FR-03` | 纯文本 Git 友好目录读写 (`WorkspaceStore`) | 按架构第 4.3 节规范读写：`simmock.project.json`、`.gitignore`、`environments/*.env.json`、`bank/{datasources,variables,operations}.json`、`apis/<dir>/<slug>.api.json` + `<slug>.stubs/<idx>-<stub>.meta.json` + `<idx>-<stub>.template.<ext>`、`scenarios/*.scenario.json`、`load_plans/*.load.json`、`protos/`、`datasets/`、`assets/assets.json`。写盘前必须通过 `validate_project_secrets` 与路径穿越/符号链接逃逸校验；写盘采用临时文件原子重命名并同步登记自写抑制窗口。若目录下仅存在单文件 `simmock.project.json` 且无拆分目录，兼容直接加载。 |
| `FR-04` | 单文件故障隔离与解析诊断 | 读取拆分目录时，单个 JSON 损坏或 Schema 异常不得导致整个工作区无法打开；需收集 `WorkspaceParseError { relative_path, error }` 列表随加载结果返回，供前端高亮定位，健康接口与 Mock 服务仍可正常运行。 |
| `FR-05` | 文件监听与自写防回环 (`WorkspaceWatcher`) | 基于 `notify` 递归监听已打开工作区目录（忽略 `.git/`、`.simmock-cache/`、`*.tmp`）。对宿主自身写入的路径施加默认 `600ms` 抑制窗口；外部批量修改（如 `git pull`）经 `200ms` 防抖合并为单次变更事件，自动重载内存模型、刷新搜索索引、热更新运行中的 `MockServerHandle` 并推送前端事件。 |
| `FR-06` | 应用私有 SQLite WAL 运行时库 (`RuntimeDb`) | 存放于 `<app_data_dir>/runtime.db`，启用 `WAL`、`synchronous=NORMAL`、`busy_timeout=5000`、`foreign_keys=ON`。管理 `workspaces`（含 `local_port_override`、`active_env_slug`、`last_sync_hashes_json`）、`search_index`、`request_logs`（按工作区自动裁剪，默认上限 10,000 条与 14 天）、`example_versions`（每 Stub 滚动保留最近 50 份快照并支持回滚）、`load_reports`（保存完整 `LoadReportEnvelope` 与双报告指标对比）。 |
| `FR-07` | 多工作区单端口五协议 Mock 托管 | 支持同时运行多个工作区的 `MockServerHandle`，每工作区独立本地监听端口（优先使用 `local_port_override`，回退项目 `default_port`），单端口自动识别 HTTP / GraphQL / SSE / WebSocket / gRPC。注入 `DesktopLocalPolicy`（放行本地调试/压测访问本机 Mock 端口，阻断透传代理递归打回自身端口）。端口冲突返回明确双语错误码 `desktop.port_in_use`。实时消费 `MockTrafficEvent` 落库并广播至前端抽屉，同时刷新系统托盘服务计数。 |
| `FR-08` | 全协议进程内执行、数据银行与编排门面 | 在宿主内直接封装 `RunnerHttpClient`、`GraphQlClient`、`SseClient`（经 Tauri `Channel` 逐帧流式推送）、`WsClient`（双向帧流推送）、`GrpcClient` + `DynamicProtoRegistry`（`.proto` 解析与服务方法自省）、`ScenarioExecutor`（三段式 `setup`/`main`/`teardown` + `detect_main_bank_ops` 风险提示）、`BankConnectorManager`（MySQL/PG/SQLite/Redis 连通性探测与操作执行，注入 `KeyringVault` 与 `sqlite_root`）、`templatize`、`schema_diff`、模板渲染预览、全格式导入导出（含 Postman `pm.*` 跳过报告）与双轨三路同步规划/远端推拉。 |
| `FR-09` | 独立压测子进程隔离 (`LoadWorkerManager`) | 解析 `simmock-cli` 可执行文件（优先级：`SIMMOCK_CLI_PATH` → 同级目录 → `resource_dir/binaries` → 开发工作区 `simmock-core/target/{release,debug}` → `PATH`）。启动压测前若目标非环回地址且规划峰值 `> 1,000 RPS` 且未传 `confirm_non_loopback = true`，返回 `desktop.load_confirm_required` 拦截。通过 `simmock-cli worker --stdio-ipc` 派生子进程，凭据仅以受限子进程环境变量注入（禁止写入命令行参数或磁盘）；实时转发 `MetricsTick` 至前端 `Channel`，完成后组装 `LoadReportEnvelope`（`source: desktop`）持久化入 `runtime_db.load_reports`。停止命令先发 `StopSlice` 等待 `1.5s` 优雅收尾，超时立即强杀进程树；应用退出时同步清理全部子进程与 Mock 实例。 |
| `FR-10` | Tauri IPC 命令面与清理旧 Sidecar | 在 `commands.rs` 与 `lib.rs` 注册全部新原生宿主 IPC 命令，保留并升级窗口主题、文件对话框、日志目录打开、系统托盘与关闭行为；彻底移除 `sidecar.rs`、`externalBin: ["binaries/simmock-sidecar"]` 与历史 Python 目录。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- 本期交付宿主 Rust 层与全部强类型 IPC 命令契约（供 `PRD-03B`/`03C`/`03D` 的全新 Vue 工作台直接调用）：
  - 工作区管理：`workspace_list`、`workspace_open`、`workspace_create`、`workspace_save`、`workspace_close`、`workspace_search`、`workspace_export_bundle`、`workspace_import_content`
  - Mock 服务与快照：`mock_start`、`mock_stop`、`mock_status_list`、`mock_logs_query`、`mock_logs_clear`、`example_versions_list`、`example_version_snapshot`、`example_version_rollback`
  - 多协议调试与辅助：`debug_execute_http`、`debug_execute_graphql`、`debug_execute_sse`、`debug_execute_ws`、`debug_execute_grpc`、`proto_inspect`、`template_preview`、`matcher_templatize`、`matcher_schema_diff`
  - 数据银行与 Scenario：`bank_test_datasource`、`bank_execute_operation`、`scenario_execute`
  - 压测与报告：`load_start`、`load_stop`、`load_active_runs`、`load_reports_list`、`load_report_get`、`load_report_delete`、`load_reports_compare`
  - 双轨同步：`sync_compute_plan`、`sync_pull`、`sync_push`
  - 凭据与系统：`secret_set`、`secret_delete`、`secret_list_keys`、`secret_has`（兼容保留 `get_platform_info`、`set_window_theme_bg`、`open_logs_dir`、`pick_folder`、`pick_file`、`save_file`、`update_tray_services`、`set_close_behavior`）。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期不修改 `simmock-server` 代码；桌面宿主同步客户端遵循架构第 3.3 节约定路由（`/api/projects/{project_id}/sync/manifest`、`pull`、`push` 与 `/load-reports`），并从 `KeyringVault` 读取 `smp_` 令牌注入 `Authorization: Bearer ...` 请求头。

### 4.3 CLI 行为规格（`simmock-cli`，若涉及）
- 复⽤已在 `simmock-core` 锁版交付的 `simmock-cli worker --stdio-ipc` 协议（`Ready` / `StartSlice` / `StopSlice` / `Shutdown` / `Tick` / `Report` / `Stopped` / `Error`），本期无需改动 `simmock-core`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 消费 crate：`simmock-faker`、`simmock-template`、`simmock-matcher`、`simmock-protocol`、`simmock-runner`（通过 `git = "https://github.com/xm928042/simmock-core.git", rev = "5c5f40e76239f9c724d425bcb2c7837937b89258"` 精确锁版，禁止本地路径依赖）。
- 不修改任何既有契约结构、`simmock-project.schema.json` 或 Canonical Hash 规则。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯文本目录约定**：严格遵循架构第 4.3 节布局，所有 JSON 均以 2 空格确定性键序格式化（`serde_json::to_string_pretty` + 尾换行）保证 Git Diff 最小化。
- **应用私有 SQLite（WAL）**：`<app_data_dir>/runtime.db`，包含 `workspaces`、`search_index`、`request_logs`、`example_versions`、`load_reports` 五表。
- **OS 钥匙串槽位**：服务名 `dev.simmock.desktop:<scope>`，无 Secret Service 时回退 `<app_data_dir>/vault.enc`（AES-256-GCM）+ `<app_data_dir>/vault.key`（`0o600`）。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期无服务端改动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无 500 逃逸） |
| :--- | :--- | :--- |
| **凭据明文防写盘** | 项目或环境中夹带明文 Secret、密码或 `smp_` Token | `WorkspaceStore::save` 在写入前触发 `validate_project_secrets` 硬拦截，拒绝落盘并返回 `protocol.secret_leak_detected` 双语错误 |
| **路径穿越 / 符号链接逃逸** | `assets_manifest` 或目录路径含 `../`、绝对路径或指向工作区外符号链接 | 统一拒绝读取/写入并返回 `desktop.invalid_workspace_path` 双语错误 |
| **外部编辑 JSON 损坏** | 用户手工改坏单个 `apis/*.api.json` 或 `environments/*.env.json` | 隔离该文件并收集进 `WorkspaceParseError`，其余接口照常加载与 Mock 服务不中断 |
| **热重载自写回环** | 宿主保存工作区文件触发 `notify` 事件 | `SelfWriteTracker` 抑制窗口过滤自写路径，零无限循环重载 |
| **Mock 端口占用** | 启动 Mock 时目标本地端口已被其他进程占用 | 返回 `desktop.port_in_use`（含冲突端口号与建议动作），不崩溃、不污染运行表 |
| **无头环境钥匙串不可用** | Linux 无 Secret Service / CI 沙箱 | 自动无感切换至 `0o600` AES-256-GCM 加密文件，在 `PlatformInfo.keyring_fallback_active` 中如实上报 |
| **压测子进程异常或紧急中止** | Worker 崩溃、标准输出截断、用户点击停止或主窗口关闭 | 捕获 EOF/非零退出并回报双语错误；停止与退出时强制终止并回收子进程，零孤儿进程 |
| **非本机高压误击** | 目标为远端域名且规划峰值 `> 1,000 RPS` 且未确认 | 返回 `desktop.load_confirm_required` 强制前端弹窗二次确认后方可执行 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：纯文本工作区、SQLite `request_logs`（请求头自动脱敏 `authorization` / `cookie` / `x-api-key` / `x-simmock-token`）、`example_versions`、`load_reports`、CLI 命令行参数与所有前端读接口均严禁出现明文密钥/密码/Token。
- **出站与防自循环安全**：所有桌面端出站调用统一注入 `DesktopLocalPolicy`（允许本机 `127.0.0.1` 与局域网调试/压测，同时对 Mock 透传代理严格拦截递归打回自身监听端口的回环请求）。
- **TLS 纯 Rust 约束**：`simmock-desktop/src-tauri` 及其依赖图延续零 `aws-lc-rs` 约束（统一使用 `rustls` + `ring`，`sqlx` 启用 `sqlite` + `runtime-tokio` + `tls-rustls-ring-webpki`，禁用默认 `aws-lc-rs`）。
- **性能与资源护栏**：
  - `request_logs` 有界通道 + 异步批写 + 10,000 行/14 天自动裁剪，绝不阻塞 Mock 热路径。
  - `example_versions` 单 Stub 自动裁剪保留最近 50 份快照。
  - 压测必须完全隔离至 `simmock-cli worker` 子进程，避免占用 Tauri 主进程线程池与文件描述符。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2 全套`（涉及凭据加密、OS Keyring、`OutboundPolicy`、子进程生命周期管理、SQLite 持久化与跨仓内核集成）。
- **自动化测试覆盖要求**：
  - [ ] `keyring.rs`：加密降级文件读写、重启持久化枚举、`0o600` 权限校验、错误密钥防篡改校验、`SecretProvider` 契约解析、零明文读接口验证。
  - [ ] `workspace_store.rs`：全目录结构往返一致性、单文件兼容读取、`.gitignore` 自动守护、Secret 泄露写入拦截、路径穿越/符号链接拒绝、单文件损坏故障隔离。
  - [ ] `watcher.rs`：自写抑制不触发重载、外部修改防抖合并触发单次热重载。
  - [ ] `runtime_db.rs`：SQLite WAL 模式校验、工作区 CRUD、搜索索引、请求日志查询与超限裁剪、Stub 快照 50 条滚动上限与回滚、压测报告存储与双报告对比。
  - [ ] `host_runtime.rs`：单端口五协议（HTTP / GraphQL / SSE / WebSocket / gRPC）Mock 启停与热重载、端口冲突错误、`DesktopLocalPolicy` 放行本地调试与拦截透传自环、实时流量事件落库与脱敏、SQLite Data Bank 执行与三段式 Scenario 端到端执行、全格式导入导出与三路同步规划。
  - [ ] `load_worker.rs`：真实派生 `simmock-cli worker --stdio-ipc` 子进程完成本机环回压测并收到 `MetricsTick` 与持久化 `LoadReportEnvelope`、非本机高压拦截、运行中 `stop_load_run` 立即中止且子进程彻底退出无残留。
  - [ ] 全量命令门禁：`cargo check --all-targets`、`cargo test`、`cargo clippy --all-targets -- -D warnings`、零 `aws-lc-rs`、零版本号后缀标记、独立关闭 `[patch]` 确认远端 `rev` 可解析、`frontend` `vue-tsc --noEmit && npm run build` 保持全绿。

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：
  1. 上游 `simmock-core` 已在 `5c5f40e76239f9c724d425bcb2c7837937b89258` 完成全量验证并推送至远端 `main`；
  2. 本期在 `simmock-desktop` 分支 `feat/iter3a-tauri-native-host` 落地 6 个渐进式任务，经每任务独立审查与全分支终审清零 `P0`/`P1`/`P2` 后，合入 `simmock-desktop` `main` 并推送。
- **已知风险与缓解措施**：
  - **风险 1**：`tauri.conf.json` 若保留不存在的 `externalBin` 路径会导致 `tauri::generate_context!()` 编译期失败。**缓解**：本期移除旧 `externalBin: ["binaries/simmock-sidecar"]`，由 `LoadWorkerManager` 多路径解析 `simmock-cli`，待 Phase 5 跨平台打包流水线统一挂载多端 `simmock-cli` 制品。
  - **风险 2**：单元测试若调用真实 macOS Keychain 可能弹窗或污染开发机钥匙串。**缓解**：`KeyringVault` 注入可切换后端模式（生产默认 `OsWithEncryptedFallback`，测试显式使用临时目录 `EncryptedFileOnly`），确保 CI 与本地 `cargo test` 100% 确定性零副作用。
- **待决问题（Open Questions）**：无（架构与接口边界已与总架构文档第 4 章完全对齐锁版）。
