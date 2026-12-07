# SimMock Desktop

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
  - 高并发性能压测通过独立 Rust 子进程 `simmock-cli worker` 执行，隔离 CPU/内存与连接池资源，确保桌面 UI 与本地 Mock 服务持续流畅。
- **全新自研类 Postman 五区工作台前端 (`frontend/`)**：
  - 采用 **Vue 3 + TypeScript + Pinia + vue-i18n + lucide-vue-next + Monaco Editor**，100% 原生自研轻量组件，无重型第三方 UI 框架包袱。
  - 遵循 Dark-First 与高对比度 Light 双主题令牌体系（`Inter` + `JetBrains Mono`），所有核心前景色与协议徽标满足 WCAG >= 4.5:1。

## 安全模型

- **零 Secret 泄露红线**：环境变量密钥、数据源密码、AI Key 与服务端同步凭据统一存储于 **OS 钥匙串**（macOS Keychain / Windows Credential Manager / Linux Secret Service；无 Secret Service 时降级为应用私有目录 `0600` 加密文件），前端永不缓存或明文回显，绝不落盘至 Git 工作区或 Web Storage。
- **桌面出站策略（`OutboundPolicy`）**：默认放行 `127.0.0.1` 与局域网联调目标，同时保留用户可配置外呼黑名单；仅拦截 Mock 透传代理打回自身监听端口的递归自循环，明确放行调试 Runner 与压测 Worker 主动发往本机 Mock 端口的请求。
- **零 JS 沙箱红线**：不嵌入任何 JS 引擎（无 `pm.*` 执行、`eval()` 或 `new Function()`），前后置逻辑统一基于 `minijinja` 沙箱表达式与原生结构化步骤。

## 本地开发与验证

### 快捷启动脚本

```bash
# 启动原生 Tauri 桌面工作台（前端 Vite HMR @ 127.0.0.1:5173 + Rust 宿主）
./scripts/dev-desktop.sh

# 启动纯浏览器预览模式（内置零写盘内存 Demo 适配器，便于纯 UI 迭代）
./scripts/dev-web.sh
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
cargo check --all-targets
cargo test
```

## 文档

- 用户手册：[docs/USER_MANUAL.md](docs/USER_MANUAL.md)
- 设计系统规范：[design-system/simmock-desktop/MASTER.md](design-system/simmock-desktop/MASTER.md)
