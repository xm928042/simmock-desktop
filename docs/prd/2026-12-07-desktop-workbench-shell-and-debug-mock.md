# 桌面端类 Postman 工作台壳层与多协议调试 / 动态 Mock 融合工作台 产品需求文档（PRD）

> **功能标识**：`desktop-workbench-shell-and-debug-mock`  
> **创建日期**：`2026-12-07`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（只读消费 `simmock-core` 已锁版 TypeScript 契约）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)（第 4.2 节）

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  - `simmock-desktop` 已完成原生 Rust Tauri 宿主替换（移除旧 Python Sidecar 并直嵌 `simmock-core` 五协议内核与 `simmock-cli worker` 子进程隔离），但前端仍残留旧 Sidecar HTTP 客户端（`sidecarClient.ts`）与旧版单协议 HTTP 界面，无法消费原生 Tauri IPC 命令面，也无法编辑与调试 GraphQL、SSE、WebSocket、gRPC、可视化前后置步骤、声明式断言、多协议动态 Mock 规则及单文件故障隔离诊断。
  - 开发者在日常接口联调中高频同时切换“发起真实请求调试”和“配置本地动态 Mock 桩”，传统工具割裂为两套系统导致频繁拷贝 URL/Headers/响应体与环境配置漂移。
- **目标用户与使用场景**：
  - 前后端研发工程师、测试开发工程师在本地离线或混合模式下进行全协议接口调试、动态 Mock 编写、响应模板化沉淀（`templatize`）、契约漂移检测（`schema_diff`）与跨工具集合导入导出。
- **核心价值与成功指标**：
  - **彻底告别旧 Sidecar 通信层**：100% 切换至强类型 Tauri IPC（`invoke` + `Channel<T>` 流式通道 + `AppHandle` 事件订阅），无任何 `VITE_SIDECAR_*` 或旧 HTTP Sidecar 轮询代码。
  - **类 Postman 高效五区骨架**：Activity Rail + 集合目录树 + 顶部工作台/环境/Mock 栏 + 多标签页分屏编辑/观测区 + 底部状态栏，学习成本接近零。
  - **零 JS 沙箱融合体验**：在同一接口 Tab 内 1 键切换调试与 `Mock Rules`，支持五协议（HTTP / GraphQL / SSE / WebSocket / gRPC）、可视化 `Pre & Post Steps`、声明式 `Assertions`、模板实时预览、Stub 快照回滚与一键 `Templatize` 生成动态 Stub。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
1. **类型契约同步与原生 IPC 客户端 (`src/types/contracts.ts`, `src/types/host.ts`, `src/services/hostClient.ts`)**：
   - 将 `simmock-core/schemas/generated/contracts.ts` 同步入桌面前端独立类型真源，零相对路径越仓导入；
   - 新增与 `src-tauri/src/commands.rs` 全部 57 个命令 100% 对齐的 `hostClient.ts`（含 SSE/WS/Load `Channel<T>` 流式回调、`"mock:traffic"` / `"workspace:changed"` 事件监听与浏览器预览降级适配器）；
   - 彻底移除 `sidecarClient.ts` 与旧 Python 启动脚本残留，更新开发启动脚本为原生 Tauri/Vite 模式。
2. **全新 Pinia 状态层与中英双语体系**：
   - 构建 `workspace`、`tabs`、`workbench`、`debug` 四个职责清晰的 Pinia Store，严格围绕 `SimMockProjectEnvelope`、`WorkspaceSnapshot` 与 `DesktopHostError`；
   - 完善 `zh-CN` / `en-US` 双语文案与 `DesktopHostError` 按当前语言精准渲染，支持深色/浅色双主题切换与系统窗口背景色联动。
3. **类 Postman 五区工作台骨架**：
   - 最左侧窄图标导航栏（Activity Rail）：切换 `Collections`、`Scenarios`、`Load Runner`、`Data Bank`、`Sync & History`（后四者提供清晰可演进工作台视图槽位，由 `PRD-03C`/`PRD-03D` 填充深层画布与压测看板）；
   - 顶部工作台栏（Top Workbench Bar）：工作区切换/新建/打开、本地单端口 Mock 启停与端口徽标、端口冲突恢复弹窗、顶部 `Local / Server` 环境切换下拉基础控件、全局快捷搜索（`Cmd/Ctrl+K`）与导入/导出入口；
   - 左侧集合侧边栏（Collection Sidebar）：目录树 + 协议徽标（`GET`/`POST`/`GQL`/`SSE`/`WS`/`gRPC`）+ 快速搜索 + 新建/复制/删除接口与目录 + 单文件解析错误诊断横幅/抽屉（`WorkspaceParseError`）；
   - 顶部多标签条（Workbench Tab Strip）：多接口同时打开、未保存脏点标记、关闭当前/其他/全部与快速新建调试 Tab；
   - 底部状态栏（Status Bar）：显示当前工作区路径、运行中 Mock 服务数、解析告警数与底部流量抽屉展开入口（轻量实时流量预览，完整过滤与捕获分析在 `PRD-03D` 深化）。
4. **多协议调试与动态 Mock 规则融合工作台 (`ApiWorkbenchPane`)**：
   - 请求栏支持 5 种协议切换（HTTP / GraphQL / SSE / WebSocket / gRPC）、URL 与 `Params` 双向同步、`Send`（`Cmd/Ctrl+Enter`）、`Save`（`Cmd/Ctrl+S`）、Mock 启停与一键复制 cURL；
   - 6 大请求/Mock 子标签：`Params`、`Headers`、`Body`（按协议自适应：HTTP JSON/Raw Monaco、GraphQL Query+Variables+Schema 自省、gRPC `.proto` 选择+服务方法反射+JSON 消息、WebSocket 交互式 Text/Binary 帧发送）、`Pre & Post Steps`（纯可视化步骤列表，零 JS）、`Assertions`（声明式断言列表）、`Mock Rules`（同接口多 Stub 管理、匹配条件、`minijinja`/Faker 模板编辑与 `template_preview` 实时预览、SSE/WS 帧流规则、透传代理配置、Stub 50 份快照查看与回滚）；
   - 响应观测区：`Pretty / Raw`、`Headers`、`Assertions` 结果、`SSE / WS` 实时帧流面板、`Timing Waterfall` 耗时分解、`Schema Diff`（调用 `matcher_schema_diff`）与一键 `Templatize` 沉淀为动态 Stub（调用 `matcher_templatize`）。
5. **全格式导入导出弹窗 (`ImportExportModal`)**：
   - 支持 Native JSON、Postman Collection、OpenAPI/Swagger、cURL、HAR、`.proto` 自动或指定格式导入；
   - 明确展示 Postman `pm.*` 脚本跳过报告（`skipped_scripts`）及原生可视化步骤替代建议；
   - 支持导出 Native JSON、OpenAPI JSON/YAML、Postman Collection、cURL、`.proto`。

### 2.2 明确非目标（Non-Goals）
- 不实现完整的三路冲突 Diff 对比与远端 Server 推拉面板（归属 `PRD-03C`）；
- 不实现完整的 Data Bank 数据源/变量/操作管理视图与三段式 Scenario 拖拽编排画布（归属 `PRD-03C`，本期仅在 Activity Rail 保留干净入口与工作区资产概览占位）；
- 不实现 JMeter 级实时压测曲线图表仪表盘与完整高级实时流量分析抽屉（归属 `PRD-03D`，本期仅提供基础状态栏与实时流量条数预览）；
- 不引入任何 JS 沙箱脚本编辑器或 `pm.*` 运行器；
- 不修改 `simmock-core` 或 `simmock-server` 代码，仅在确有必要时保持 `simmock-desktop/src-tauri` 现有 IPC 契约不变。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为 **后端/前端研发工程师**，我希望在类 Postman 的工作台中打开一个 Git 目录工作区，在左侧集合树点击任意 HTTP / GraphQL / SSE / WebSocket / gRPC 接口，在同一视图内既能直接发送请求查看耗时瀑布与实时帧流，又能切换到 `Mock Rules` 编辑动态模板并实时预览渲染结果，保存后自动热更新本地单端口 Mock。
- 作为 **测试开发工程师**，我希望在调试真实接口获得 JSON 响应后，一键点击 `Templatize` 自动生成带 Faker/表达式的动态 Stub 规则并存入工作区，或使用 `Schema Diff` 对比实际响应与预期契约的结构差异。
- 作为 **从 Postman 迁移的团队成员**，我希望导入现有 Postman Collection / OpenAPI / cURL 文件，系统能清晰列出被跳过的 `pm.*` 脚本并给出 SimMock 原生可视化步骤替代建议，而非静默丢弃。
- 作为 **协作开发者**，当同事通过 `git pull` 改坏了单个接口 JSON 文件时，我希望桌面端仅在侧边栏高亮该文件的解析错误详情，其余健康接口和 Mock 服务依然可用。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["启动桌面端 / 打开或新建工作区"] --> B["hostClient.workspaceOpen()"]
    B --> C{"加载 WorkspaceSnapshot"}
    C -->|"存在单文件损坏"| D["高亮 ParseErrorBannerDrawer，其余接口照常渲染"]
    C -->|"全部健康"| E["渲染集合树与顶部 Mock / Env 栏"]
    D --> E
    E --> F["点击集合树接口 -> 打开多标签页"]
    F --> G{"编辑模式"}
    G -->|"调试请求 (HTTP/GQL/SSE/WS/gRPC)"| H["hostClient.debugExecute*() + Channel 流式推送"]
    H --> I["响应观测区 (Pretty/Timing/Stream/Assertions/SchemaDiff)"]
    I -->|"一键 Templatize"| J["hostClient.matcherTemplatize() -> 追加动态 Stub"]
    G -->|"编辑 Mock Rules / Pre&Post / Assertions"| K["Monaco 模板编辑 + template_preview 实时预览 + 快照回滚"]
    J --> L["Cmd/Ctrl+S -> workspaceSave() 原子写盘 & 自动热更新 Mock"]
    K --> L
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 强类型契约与 `hostClient` | 同步 `simmock-core/schemas/generated/contracts.ts` 至 `src/types/contracts.ts`；新增 `src/types/host.ts` 精确匹配 `src-tauri` 全部请求/响应结构；`src/services/hostClient.ts` 封装全部 Tauri IPC `invoke`、`Channel<T>` 流式通道与 `listen` 事件，非 Tauri 环境提供清晰降级内存工作区以便浏览器预览和单元测试；彻底删除 `sidecarClient.ts`。 |
| `FR-02` | 五区类 Postman 壳层与多标签 | 实现 `ActivityRail`（5 模块切换 + 设置/主题/语言）、`TopWorkbenchBar`（工作区/Mock 启停/环境切换/搜索/导入导出）、可拖拽调整宽度的 `CollectionSidebar`、`WorkbenchTabStrip`（多 Tab、脏状态、快捷键关闭）与 `StatusBar`；支持水平/垂直分屏切换及布局状态持久化。 |
| `FR-03` | 集合树、快捷搜索与故障隔离 | 集合树按 `directories` 与 `api.directory_path` 分组展示接口，显示协议徽标与启用 Stub 数；支持新建目录、新建五协议接口、复制、重命名、删除及通过 `workspace_search` 全局模糊搜索；存在 `parse_errors` 时展示非阻塞诊断角标，点击展开 `ParseErrorDrawer` 查看文件路径与双语错误。 |
| `FR-04` | 多协议统一调试器 | 在 `ApiWorkbenchPane` 顶部提供协议选择器、方法选择、URL/路径输入、Send/Save 按钮；支持 HTTP（Query/Headers/Body + Timing Waterfall）、GraphQL（Query/Variables + `introspect` Schema 查看）、SSE（`Channel` 实时事件流列表）、WebSocket（握手 + 实时双向 Text/Binary 帧发送与接收日志）、gRPC（`.proto` 解析自省服务方法 + CallType + JSON 请求体）。 |
| `FR-05` | 零 JS 前后置步骤与声明式断言 | `Pre & Post Steps` 面板提供可视化步骤增删改排序（`set_var`、`api_call`、`bank_op`、`delay`），禁止出现 JS 脚本框；`Assertions` 面板管理 `AssertionSpec` 并在执行后逐条高亮通过/失败详情与实际值/期望值对比。 |
| `FR-06` | 同接口 `Mock Rules` 与模板预览 | 在同一接口页提供 `Mock Rules` 子标签：管理多个 `ExampleStub`（名称、优先级、状态码、延迟、匹配模式 `all`/`any`、匹配条件、透传代理 `upstream_proxy`、SSE 事件流、WS 帧规则）；集成 Monaco 模板编辑器（补全 SimMock `$set`/`$if`/`$switch`/`repeat()` 与 Faker 函数）与 `template_preview` 实时预览；提供 Stub 快照列表、手动创建快照与一键回滚（调用 `example_versions_list`/`snapshot`/`rollback`）。 |
| `FR-07` | `Templatize` 与 `Schema Diff` | 响应观测区提供「转动态 Stub（Templatize）」按钮调用 `matcher_templatize` 将实测 JSON 响应转为参数化模板并可直接追加为新 Stub；提供 `Schema Diff` 子标签调用 `matcher_schema_diff` 对比实测响应与当前 Stub/预期 JSON 的结构差异（缺失字段、新增字段、类型变更）。 |
| `FR-08` | 全格式导入导出与 `pm.*` 报告 | `ImportExportModal` 调用 `workspace_import_content` 支持 Auto/Native/Postman/OpenAPI/cURL/HAR/Proto，导入结果显式展示统计数据、告警与 `skipped_scripts`（含 `pm.*` 跳过原因和原生替代建议）并允许一键合并至当前工作区；导出调用 `workspace_export_bundle` 支持预览复制与通过 `save_file` 保存落盘。 |
| `FR-09` | Mock 端口冲突恢复与外部热重载响应 | 启动 Mock 遇到 `desktop.port_in_use` 时弹出 `PortConflictDialog` 允许修改端口覆写（`workspace_set_port_override`）或使用自动分配端口重试；监听 `"workspace:changed"` 事件自动刷新当前工作区快照（当存在未保存本地修改时给出不丢稿冲突提示，允许选择重新加载或保留当前草稿）。 |
| `FR-10` | 开发脚本清理与双语错误统一呈现 | 更新 `scripts/dev-desktop.sh` 与 `scripts/dev-web.sh` 移除已删除的旧 Python sidecar 引用；所有 IPC 错误通过统一 `formatHostError(err, locale)` 呈现双语可读提示（零未捕获 Promise 拒绝或原始 `[object Object]` 弹窗）。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **布局分区**：
  1. `ActivityRail`（52px 固定宽）：Collections / Scenarios / Load Runner / Data Bank / Sync & History + Settings / Theme / Locale；
  2. `CollectionSidebar`（默认 272px，可拖拽 `210px..440px`，可折叠）；
  3. `TopWorkbenchBar`（46px 高）：Workspace 下拉 + Open/Create + Mock 运行灯/端口/启停 + Active Env 下拉（明确展示 `LOCAL` / `SERVER` 作用域徽标）+ `Cmd/Ctrl+K` 搜索 + Import/Export；
  4. `WorkbenchTabStrip`（36px 高）+ `ApiWorkbenchPane`（默认上下分屏，响应区按 Tab 默认折叠为底部紧凑摘要栏、发起调试请求/Schema Diff 时自动展开并支持随时展开/收起；亦支持切换左右分屏与拖拽调比）；
  5. `StatusBar`（26px 高）：工作区根目录、Mock 状态汇总、Parse Errors 指示、底部可折叠实时流量抽屉入口。
- **核心快捷键**：`Cmd/Ctrl+S` 保存工作区、`Cmd/Ctrl+Enter` 发送调试请求、`Cmd/Ctrl+K` 打开全局命令/接口检索面板、`Cmd/Ctrl+W` 关闭当前标签页、`Cmd/Ctrl+J` 切换底部流量抽屉。
- **纯文本工作区落盘对应**：前端所有编辑修改通过 `workspace_save(workspace_id, project)` 经宿主原子写入 `simmock.project.json`、`environments/*.env.json`、`apis/**` 等纯文本目录结构；前端绝不直接操作文件系统写入工作区。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期无服务端改动。

### 4.3 CLI 行为规格（`simmock-cli`，若涉及）
- 本期无 CLI 改动。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 只读同步 `simmock-core/schemas/generated/contracts.ts` 至 `simmock-desktop/frontend/src/types/contracts.ts`，并附带自动化同步漂移测试（核验核心契约类型与常量 `PROJECT_FORMAT` / `LOAD_REPORT_FORMAT` 一致）。
- 不修改任何 `simmock-core` crate。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- `src-tauri/` 保持 `PRD-03A` 已锁版实现不变（57 个 IPC 命令 + 77 项 Rust 测试持续全绿）。
- `frontend/src/` 采用全新目录组织：`types/`、`services/hostClient.ts`、`stores/{workspace,tabs,workbench,debug}.ts`、`components/workbench/*`、`components/api/*`、`components/modals/*`、`i18n/{zh-CN,en-US}.ts`、`styles/{tokens,theme,workbench}.css`、`utils/*`。
- 严禁在前端 `localStorage` / 状态快照 / 日志中明文保存任何 Secret/Token/密码，所有凭据设置均通过 `secret_set` / `secret_delete` / `secret_list_keys` / `secret_has` 走宿主 OS 钥匙串。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期无服务端改动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无 500 逃逸） |
| :--- | :--- | :--- |
| **空工作区 / 未打开工作区** | 首次启动无注册工作区 | 展示清晰的欢迎引导页（新建工作区 / 打开已有目录 / 导入集合），支持一键创建示例项目 |
| **外部文件热重载与未保存草稿冲突** | 当前 Tab 有未保存编辑，同时收到 `"workspace:changed"` 事件 | 不静默覆盖用户正在编辑的草稿；弹出非阻塞横幅提示外部文件已变更，提供「加载磁盘最新版本」或「保留当前编辑」选项 |
| **Mock 端口冲突** | 点击启动 Mock 返回 `desktop.port_in_use` | 自动打开 `PortConflictDialog`，显示冲突端口号，支持填入新端口覆写或切换端口 `0` 自动分配后立即重试 |
| **单文件 JSON 损坏** | 某个 `.api.json` 或 `.env.json` 语法损坏 | 侧边栏顶部显示红色错误计数徽标，点击展开 `ParseErrorDrawer` 展示精确相对路径与双语诊断，其余接口照常编辑与调试 |
| **SSE / WS 长流中断或切换 Tab** | 流式连接中响应错误或收到大量帧 | 前端对单 Tab 实时帧列表做有界上限（如最近 500 条）防内存膨胀，错误以双语横幅显示不崩溃 |
| **Secret 防泄露写盘** | 用户在非 Secret 字段误填明文密钥或 `smp_` Token 后点击保存 | 宿主返回 `protocol.secret_plaintext_forbidden` 双语错误，前端保留表单草稿并精准提示改用钥匙串槽位 |
| **非 Tauri 浏览器预览模式** | 在纯 `npm run dev` 浏览器中预览或自动化测试 | `hostClient` 自动降级到内置内存演示工作区适配器，不抛 `__TAURI_INTERNALS__ undefined` 崩溃 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：前端永远不持久化、不缓存、不打印真实密钥明文；`Environment` / `Headers` 中的敏感槽位仅显示“已配置于钥匙串”状态徽标（来自 `secret_has` / `secret_list_keys`）。
- **XSS 与模板注入防护**：所有响应体、错误消息、文件名、URL 与日志内容均以纯文本或 Monaco 只读编辑器渲染，**严禁**对不可信响应数据使用 `v-html`。
- **性能与渲染护栏**：
  - Monaco 编辑器按需懒加载且切换 Tab 时复用/及时 dispose 模型，避免内存泄漏；
  - 实时流量预览列表与 SSE/WS 帧流列表均实施有界环形缓冲（默认 500 条），防高频帧流卡死主线程；
  - 侧边栏集合树与搜索输入做防抖（`150ms`），支持百级接口流畅渲染。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T1 单审`（前端新工作台壳层、IPC 适配层、多协议调试与 Mock 规则编辑器，不改动 Rust 判定层/安全内核；结合端到端整分支终审清零 P0/P1/P2）。
- **自动化测试与静态检查门禁**：
  - [ ] `cd simmock-desktop/frontend && ./node_modules/.bin/vue-tsc --noEmit` — 0 TypeScript 错误
  - [ ] `cd simmock-desktop/frontend && npm test` — 全量前端单元测试通过（覆盖 `hostClient` IPC 映射与降级适配、契约常量对齐、`workspace`/`tabs`/`workbench`/`debug` Store、URL↔Params 双向同步、双语错误格式化、Postman `pm.*` 跳过报告解析、外部变更草稿保护）
  - [ ] `cd simmock-desktop/frontend && npm run build` — Vite 生产包构建通过
  - [ ] `cd simmock-desktop/src-tauri && cargo check --locked --all-targets && cargo test --locked` — 宿主 Rust 77 项测试继续全绿
  - [ ] 彻底移除 `sidecarClient.ts`、旧 `VITE_SIDECAR_*` 与旧 Python sidecar 启动脚本引用，且新增文件零 `v1`/`v2`/`v3` 版本号后缀、零 `v-html` 不可信渲染。

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：
  1. 上游 `simmock-core`（`5c5f40e7`）与 `simmock-desktop` 宿主 `PRD-03A`（`905e5d5`）均已合并推送至各自 `main`；
  2. 本期在 `simmock-desktop` 分支 `feat/iter3b-desktop-workbench-shell` 按 5 个可独立验证任务推进，逐任务审阅 + 全分支终审清零 P0/P1/P2 后合入 `main` 并推送。
- **已知风险与缓解措施**：
  - **风险 1**：旧前端大量组件仍引用 `sidecarClient.ts` 与旧数据结构，局部修补容易留下死代码与类型碎片。**缓解**：按架构第 4.2 节要求从零重写组件树与 Store，彻底替换旧组件并同步更新测试套件，确保 `vue-tsc --noEmit` 与 `npm run build` 零死引用。
  - **风险 2**：Monaco Editor 在非浏览器 Node 单元测试环境下不可直接导入。**缓解**：所有纯业务逻辑（URL/Params 同步、Store 状态机、IPC 参数装配、错误格式化、模板补全数据）与 Vue/Monaco 视图层彻底解耦，确保 Node `--experimental-strip-types` 单元测试毫秒级无头运行。
- **待决问题（Open Questions）**：无。
