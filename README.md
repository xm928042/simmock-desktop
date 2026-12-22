# SimMock Desktop

[English](README.en.md) | 简体中文

**SimMock Desktop** 是一个开源、跨平台的多协议本地 API 调试、动态 Mock 与性能压测桌面工作台，基于 **Rust + Tauri + `simmock-core` + Vue 3 (TypeScript)** 从零构建。

> **定位与协作**：`SimMock Desktop` 既是可完全离线独立运行的 Git 友好桌面工作台，也可作为 **SimMock Server** 的本地伴侣端（Local Companion），支持 Local / Server 双轨环境三路哈希同步。

## 核心架构

- **原生进程内 `simmock-core` 内核（零解释器双轨）**：
  - `src-tauri/` 直接内嵌 `simmock-core` 共享 Rust 内核（`simmock-faker`、`simmock-template`、`simmock-matcher`、`simmock-protocol`、`simmock-runner`），无需任何外部脚本解释器或独立控制面进程。
  - 原生支持 **HTTP / GraphQL / SSE / WebSocket / gRPC** 全协议调试与本地单端口多协议 Mock 服务器，以及零 JS 沙箱的可视化前后置步骤（Step Pipeline）与声明式断言。
- **纯文本 Git 友好工作区 + 应用私有 SQLite (WAL)**：
  - 工作区目录中的纯文本 JSON / `.proto` 资产是唯一真源（便于 Git 版本控制与团队 Code Review）。
  - 应用私有 SQLite（WAL 模式）仅用于高速搜索索引缓存、实时流量与请求日志、Stub 快照历史（最多保留 50 份）及三路同步基线。
- **独立轻量压测子进程隔离**：
  - 高并发性能压测通过独立 Rust 子进程 `simmock-cli worker --stdio-ipc` 执行，隔离 CPU/内存与连接池资源，确保桌面 UI 与本地 Mock 服务持续流畅；工作区目录与计划模型亦直接兼容 `simmock-cli load --remote-workers` 分布式集群压测与 `simmock-cli worker --grpc-listen` 无头节点。
- **全新自研 SimMock 五区工作台前端 (`frontend/`)**：
  - 采用 **Vue 3 + TypeScript + Pinia + vue-i18n + lucide-vue-next + Monaco Editor**，100% 原生自研轻量组件，无重型第三方 UI 框架包袱。
  - **多协议调试与动态 Mock 融合工作台 (`Collections` & `History`)**：支持 HTTP / GraphQL / SSE / WebSocket / gRPC 全协议调试、统一 10 模式 Body 下拉（含 `multipart` 文件上传、`urlencoded` 与 `binary`）、自动生成默认请求头（支持显隐/开关/同名覆盖划线提示与 Header 键/值智能联想下拉）、全工作台原生 `${...}` 变量/表达式联想与脱敏悬浮预览（直连 `simmock-core` 74 条内置函数与 Faker 方法真源）、`Auth` 鉴权、`Settings`（超时/重定向/自动解压/自签名 TLS）与在途取消、自动提取 `:id`/`{id}` 路径变量、零 JS 声明式 `Extract` 提取至本地环境/OS 钥匙串、只读 Monaco 响应检视（含图片与严格 `sandbox=""` HTML 预览、二进制下载保存、`Cookies` 标签）、SQLite WAL 客户端调试历史与底部出站调试控制台，以及 Stub 分身规则、`Schema Diff` 与一键 `Templatize`。
  - **双轨环境与三路同步冲突对比 (`Environment Manager` & `Sync & History`)**：区分 `Local`（个人）与 `Server`（团队）环境作用域；支持与 SimMock Server 进行五态三路哈希对比、行级 Diff 裁决（保留本地 / 采用远端）及原子的 `sync_commit_resolution` 基线推进，默认跳过个人 `Local` 环境并强制保护 `managed_by_server` 服务端只读数据源预设。
  - **数据银行工作台 (`Data Bank`)**：管理 MySQL / PostgreSQL / SQLite / Redis 数据源（含一键连通性探测）、多作用域共享变量（`global` / `api` / `scenario`）以及只读默认 SQL / Redis 操作与实时变量捕获预览。
  - **三段式场景编排画布 (`Scenarios`)**：可视化 `Setup` → `Main` → `Teardown` 三段泳道拖拽/跨阶段迁移编排，实时监测并高危提示 `Main` 阶段包含数据库/Redis 操作的隐患，提供步骤级耗时、断言明细与提取变量诊断。
  - **独立子进程性能压测工作台 (`Load Runner`)**：支持 `fixed_vu` / `constant_rps` / `ramping` / `spike` 四种加压曲线预览、CSV 参数化资产预览与上传、13 项 SLA 规则校验、非回环目标二次安全确认流（`desktop.load_confirm_required`）、每秒实时 KPI 与 SVG 双图监控、以及历史压测报告检索与基线对比。
  - **可折叠实时流量与持久化日志抽屉 (`Live Traffic & SQLite WAL`)**：支持实时流量暂停/缓冲与 SQLite WAL 持久化日志检索、协议/命中来源/状态分档/关键字四维筛选、分栏详情检视（含响应 `Schema Diff`）、一键复制 `cURL`、`Save as Stub` 及 `Templatize` 动态模板化生成 Stub。
  - 遵循 Dark-First 与高对比度 Light 双主题令牌体系（`Inter` + `JetBrains Mono`），所有核心前景色与协议徽标满足 WCAG >= 4.5:1。

## 安全模型

- **零 Secret 泄露红线**：环境变量密钥、数据源密码、AI Key 与服务端同步凭据统一存储于 **OS 钥匙串**（macOS Keychain / Windows Credential Manager / Linux Secret Service；无 Secret Service 时降级为应用私有目录 `0600` 加密文件），前端永不缓存或明文回显，绝不落盘至 Git 工作区或 Web Storage。
- **桌面出站策略（`OutboundPolicy`）**：默认放行 `127.0.0.1` 与局域网联调目标，同时保留用户可配置外呼黑名单；仅拦截 Mock 透传代理打回自身监听端口的递归自循环，明确放行调试 Runner 与压测 Worker 主动发往本机 Mock 端口的请求。
- **零 JS 沙箱红线**：不嵌入任何 JS 引擎（无 `pm.*` 执行、`eval()` 或 `new Function()`），前后置逻辑统一基于 `minijinja` 沙箱表达式与原生结构化步骤。

## 本地开发与验证

### 快捷启动脚本

```bash
# 启动原生 Tauri 桌面工作台（前端 Vite HMR @ 127.0.0.1:5273 + Rust 宿主）
./scripts/dev-desktop.sh

# 启动纯浏览器预览模式（内置零写盘内存 Demo 适配器，便于纯 UI 迭代）
./scripts/dev-web.sh

# 端口可用 DESKTOP_PORT 覆盖；默认 5273 与 simmock-server 前端 5173 错开，
# 因此 server 与 desktop 两套开发环境可以同时启动、互不冲突。
```

### 前端类型检查、单元测试与生产构建

```bash
cd frontend
npm install
./node_modules/.bin/vue-tsc --noEmit
npm test
npm run build
```

### Rust 宿主检查与测试

```bash
cd src-tauri
cargo check --all-targets --locked
cargo test --locked
cargo clippy --all-targets --locked -- -D warnings
```

## 文档

- 英文 README：[README.en.md](README.en.md)
- 用户手册：[docs/USER_MANUAL.md](docs/USER_MANUAL.md)
- 设计系统规范：[design-system/simmock-desktop/MASTER.md](design-system/simmock-desktop/MASTER.md)
