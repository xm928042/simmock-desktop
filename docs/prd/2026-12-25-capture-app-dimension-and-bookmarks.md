# 接口抓包应用维度统计与侧栏书签 产品需求文档（PRD）

> **功能标识**：`capture-app-dimension-and-bookmarks`  
> **创建日期**：`2026-12-25`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)  
> **关联设计规范**：[traffic-capture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/design-system/simmock-desktop/pages/traffic-capture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：当前桌面端「接口抓包」工作台左侧仅提供按域名（Host）扁平聚合的统计列表。当本机同时开启浏览器、IDE、命令行工具与桌面客户端产生混合流量时，开发者难以快速回答「这些请求分别来自哪个应用」「某个应用访问了哪些域名」，也无法把高频排查的应用或域名置顶固定。
- **目标用户与使用场景**：使用 `SimMock Desktop` 进行本地联调、客户端抓包与移动端代理抓包的开发者和测试工程师。高频动作包括：按应用隔离噪声流量、展开查看单一应用访问的域名列表、同时组合「应用 + 域名」交叉筛选，以及通过书签快速切换常用排查对象。
- **核心价值与成功指标**：
  - 零新增 Rust 第三方依赖，纯 Rust 实现 macOS / Windows / Linux 三端本机源端口 → PID → 应用名归因；
  - 异步反查且带短超时兜底，不阻塞代理转发热路径（超时回退 `unknown` / `remote_device`）；
  - 左侧栏 `200px` 宽度下通过分段切换保持单行高密度，支持 `2,000` 条热窗记录流畅聚合与虚拟滚动渲染。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
1. **跨平台应用进程归因**：在 TCP `accept` 建连时异步采集本机客户端进程信息，自动归并 macOS `.app` 子进程 Helper（如 Chrome / Cursor Helper）与常见 Windows / Linux 可执行程序名，对局域网远程设备按 IP 归类，对 SimMock 重放请求标记 `replay`，其余查不到的场景优雅降级为 `unknown`。
2. **分段切换 + 二级下钻侧栏（方案 A）**：将左侧栏升级为紧凑 2 段切换器（`域名 | 应用`），在「应用」视图支持点击聚焦应用（含多选 / Shift 连选）、展开二级域名子节点并一键叠加 `应用 + 域名`（AND）组合筛选。
3. **过滤栏联动与主表 / 检视器透出**：顶部过滤栏新增 `应用焦点` 芯片与 `已隐藏应用` 管理浮层；流量主表在宽屏（`>= 1200px`）新增 `App` 列；右侧 Overview 详情区展示完整客户端应用名、PID 与来源类型。
4. **轻量矢量分类图标（一期）**：使用统一 Lucide 矢量图标按应用类别（浏览器、编辑器/IDE、终端 CLI、API 工具、桌面应用、重放、远程设备、未识别）区分，零 emoji、零裸色值、双主题无缝适配。
5. **书签 / 固定常用应用与域名**：支持在域名树、应用树及流量行右键（或悬停图标）固定 / 取消固定常用域名与应用，收口在左侧栏顶部可折叠「书签」区块，持久化到 `CaptureSettings.pinned_bookmarks`。
6. **设置与数据治理**：提供 `identify_client_app` 开关、`hidden_apps` 噪音应用隐藏/恢复，以及可撤销的按应用批量删除（`delete_by_app`）。

### 2.2 明确非目标（Non-Goals）
- 不改动 `simmock-core` 共享内核或 `simmock-server` 服务端契约与表结构；
- 本期不解析 OS 原生 `.icns` / `.exe` 位图图标（留作二期按需缓存）；
- 不通过特权守护进程强行读取无权限系统进程信息；查不到时诚实归类为 `unknown`；
- 不新增独立「URL 结构树」视图（分段结构预留未来扩展空间）。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为本机联调开发者，我希望左侧栏切换到「应用」视图后按应用维度看到请求数与错误数，以便一键只看某个应用发出的请求。
- 作为排查跨域名接口的工程师，我希望在某个应用节点下展开域名列表并点击具体域名，以便叠加「应用 AND 域名」精准过滤。
- 作为高频使用抓包的用户，我希望将常用域名或应用固定到左侧「书签」区块，以便下次重启应用后仍能一键聚焦。
- 作为移动端真机抓包用户，我希望来自局域网手机的请求清晰归类为「远程设备（按 IP）」，避免被误标为本机应用或完全混杂。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["代理监听器 TcpListener::accept"] --> B{"identify_client_app 开启?"}
    B -->|"否"| U["ClientAppInfo::unknown"]
    B -->|"是"| C{"client_ip 为本机地址?"}
    C -->|"否"| R["ClientAppInfo::remote_device(ip)"]
    D -->|"是"| E["spawn_blocking 反查源端口 PID\n(macOS netstat+ps / Linux procfs / Windows netstat+tasklist)"]
    E --> F{"100ms 内命中?"}
    E -->|"是"| F["归并 .app/exe 名称与稳定 app_id\n写入连接级缓存复用"]
    E -->|"否 / 失败"| U
    F --> G["写入 CaptureEntrySummary + SQLite"]
    R --> G
    U --> G
    G --> H["前端 buildAppTree / buildDomainTree\n驱动分段切换、下钻筛选与书签计数"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 建连级进程归因 | 在 `ProxyServerHandle::start` 的 `accept` 循环内立即启动异步反查（严格保持 `#![forbid(unsafe_code)]`，使用 `background_std_command` 调用 OS 工具），并在同一 TCP 连接（Keep-Alive / CONNECT MITM 隧道）内复用 `ConnectionAppHandle` 结果；等待上限 `100ms`，超时降级 `unknown`，绝不阻塞流量转发。 |
| `FR-02` | 应用名称归并 | macOS 向上回溯最外层 `.app/` 并读取 XML `Info.plist` 的 `CFBundleIdentifier` / `CFBundleDisplayName` / `CFBundleName`，自动将 Helper 子进程折叠回主应用；Windows / Linux 规范化 `.exe` 后缀并映射常见工具名。 |
| `FR-03` | 特殊来源兜底 | 非本机 IP 且不等于监听本机 IP 的连接归为 `remote_device`（`app_id = remote:<ip>`）；`replay.rs` 重放记录归为 `replay`（`app_id = simmock:replay`, `app_name = SimMock`）；禁用开关或查询失败归为 `unknown`。 |
| `FR-04` | 侧栏分段切换器 | 左侧栏顶部放置 2 段 `role="tablist"` 切换器：`域名` 与 `应用`，支持 `←/→` 键盘切换与数量/筛选激活圆点显示；切换模式不清空另一维度的已选焦点；视图偏好持久化到 `localStorage`。 |
| `FR-05` | 应用二级下钻树 | 「应用」视图先展示 `local_app` 与 `replay`（按请求数降序、名称升序），以 1px `--sm-border-subtle` 分隔后展示 `remote_device` 与 `unknown`；支持展开查看该应用访问过的域名子节点，点击子节点叠加 `appFocus + hostFocus`（AND）。 |
| `FR-06` | 顶部过滤栏联动 | 在既有 `capture-host-focus-chip` 旁新增 `capture-app-focus-chip`（支持多应用标签截断、`title` 全量提示及一键清除）与 `已隐藏应用` 浮层。`重置` 按钮同时清除域名焦点与应用焦点。 |
| `FR-07` | 书签置顶区块 | 有书签时在侧栏搜索框下方展示可折叠「书签 (n)」区块，显示对应类型图标、标签、当前实时匹配请求数及悬停取消固定按钮；点击书签立即聚焦对应域名或应用并联动筛选；持久化于 `CaptureSettings.pinned_bookmarks`（上限 100）。 |
| `FR-08` | 隐藏与批量删除 | 支持右键「隐藏此应用 / 批量隐藏已选应用」（持久化到 `hidden_apps`，上限 200，可在设置页或过滤栏恢复）与「删除此应用记录 / 批量删除」（单步可撤销，`CaptureUndoActionKind::DeleteByApp`）。 |
| `FR-09` | 主表与详情透出 | 宽屏（容器 `>= 1200px`）流量表显示 `App` 列（`96px`，图标 + 截断名），窄屏自动隐藏；右侧 Overview 检视器新增「客户端应用」元数据行，同时保留 `client_addr`。 |
| `FR-10` | 性能与隐私设置 | `设置 → 抓包代理` 新增「识别本机应用进程」开关（默认开启）及已隐藏应用管理区。 |

### 4.1 桌面端交互规格（`simmock-desktop`）
- **左侧抓包侧栏**：顶部 `[域名 | 应用]` 分段 tablist → 随视图切换 placeholder 的搜索框（应用视图搜索同时匹配应用名与子域名并自动展开命中项）→ 可折叠「书签」区块（仅非空展示）→ `全部流量` → 域名树 / 应用二级树。
- **快捷键与无障碍**：分段 Tab 支持 `←/→`；应用节点支持 `↑/↓` 移动、`→` 展开域名、`←` 收起、`Enter/Space` 聚焦；支持 `Cmd/Ctrl` 多选与 `Shift` 连选；所有纯图标按钮提供 `aria-label` 与 Tooltip，装饰图标标记 `aria-hidden="true"`。
- **持久化分工**：`treeViewMode` 与 `bookmarksExpanded` 为纯 UI 布局偏好，写入 `localStorage` 白名单键 `simmock.capture.uiPrefs`；`identify_client_app`、`hidden_apps` 与 `pinned_bookmarks` 写入应用私有 SQLite `capture_settings`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 本期不涉及 `simmock-core` 任何改动。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **Rust DTO（`src-tauri/src/capture/types.rs`）**：
  - 新增 `ClientAppKind`（`local_app` / `remote_device` / `replay` / `unknown`）、`CaptureBookmarkKind`（`host` / `app`）、`CaptureBookmark { kind, key, label }`；
  - `CaptureEntrySummary` 新增 `client_app_id: Option<String>`、`client_app_name: Option<String>`、`client_pid: Option<u32>`、`client_app_kind: ClientAppKind`（全部 `#[serde(default)]`）；
  - `CaptureSettings` 新增 `identify_client_app: bool`（默认 `true`）、`hidden_apps: Vec<String>`、`pinned_bookmarks: Vec<CaptureBookmark>`；
  - `CaptureListFilter` 新增 `app_focus: Option<String>`；
  - `CaptureUndoActionKind` 新增 `DeleteByApp`。
- **SQLite（WAL）表结构（`src-tauri/src/capture/capture_store.rs`）**：
  - `capture_entries` 新增列 `client_app_id TEXT`、`client_app_name TEXT`、`client_pid INTEGER`、`client_app_kind TEXT NOT NULL DEFAULT 'unknown'`，并提供启动时 `PRAGMA table_info` 幂等 `ALTER TABLE` 升级；
  - 新增索引 `idx_capture_entries_app_nocase (LOWER(client_app_id), seq_no DESC)`；
  - 新增 `delete_entries_by_app_returning`（支持 `"__unknown__"` 匹配 `NULL` 或空串）。
- **IPC 命令**：新增 `capture_delete_entries_by_app(app_id: String)`，并同步更新 `frontend/src/services/hostClient.ts`（含浏览器 Mock 分支）。
- **OS 钥匙串**：无新增凭据槽位，不落盘任何 Secret。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期不涉及 `simmock-server` 任何改动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范 |
| :--- | :--- | :--- |
| **输入校验** | `hidden_apps` > 200 或含空白项；`pinned_bookmarks` > 100 或 key/label 为空 | `CaptureSettings::validate()` 返回结构化中英双语错误 `capture.invalid_hidden_app` / `capture.invalid_bookmark` |
| **远程设备 / 局域网抓包** | 手机通过 `0.0.0.0:8888` 访问代理 | 跳过本机 PID 查询，直接归类 `remote_device`（`remote:<ip>`），显示手机图标与来源 IP |
| **权限受限 / 短连接瞬断 / 超时** | macOS / Linux / Windows 反查失败或超过 `25ms` | 静默优雅降级为 `unknown`，不阻断转发、不抛异常、不刷屏错误日志 |
| **双栈 IPv6 回环** | `::ffff:127.0.0.1` 与 `127.0.0.1` 混合 | 规范化为 IPv4 后匹配 socket 表键值 |
| **HAR 导入 / 历史存量记录** | 旧库升级或导入 HAR 无应用字段 | 默认 `client_app_kind = 'unknown'`、`client_app_id = NULL`，统一归入「未识别应用」并支持隐藏与按应用删除 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：仅采集进程归属路径/名称与 PID，不读取命令行参数（避免暴露 Token / 密码），不写入日志；`localStorage` 仅存视图模式与折叠布尔值。
- **零反向依赖 / 零新依赖**：纯 Rust 实现，不引入额外第三方 crate，不涉及 `simmock-core` 或 `simmock-server`。
- **性能护栏**：
  - Socket 表快照缓存 TTL `200ms`，PID 身份缓存 TTL `5s`（上限 `512` 条）；
  - 代理连接热路径异步等待上限 `100ms`（缓存命中 `< 0.1ms`），绝不阻塞 TCP/HTTP/TLS 转发；
  - 前端 `buildAppTree` 仅扫描 `visibleEntries`，使用 `WeakMap` 元数据缓存与 `v-memo` 行渲染（更新包含 `row.client_app_id`）。
- **设计规范门禁**：严禁裸 hex / rgb 颜色字面量与 emoji 字符，全面复用 `--sm-*` Token 与 `lucide-vue-next`。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2`（涉及代理连接热路径、跨平台 FFI / 系统调用、SQLite DDL 升级与多选撤销状态机）。
- **Golden Tests 增量用例**：不涉及 `simmock-core`，无 Golden Tests 改动。
- **端到端验收清单**：
  - [ ] Rust `cargo test` 全绿，包含 `normalize_process_identity`、`parse_proc_net_tcp_inode`、macOS 真实 loopback PID 反查、SQLite 幂等迁移与 `delete_entries_by_app_returning` 测试；
  - [ ] Rust `cargo clippy --all-targets -- -D warnings` 零警告；
  - [ ] 前端 `npm test`（含 `capture-helpers-store.test.mts`、`design-tokens.test.mts` 零裸色/零 emoji、`host-client.test.mts`）全部通过；
  - [ ] 前端 `npm run build`（`vue-tsc --noEmit && vite build`）零错误；
  - [ ] 窄屏（`< 1200px`）自动隐藏 `App` 列，书签 / 分段 Tab / 过滤芯片无换行裁切。

---

## 9. 依赖、风险与拓扑交付计划

- **交付顺序**（单仓 `simmock-desktop`）：
  1. 文档与规范锁版（PRD + `traffic-capture.md` + `USER_MANUAL.md`）；
  2. Rust 类型、三端 `app_resolver`、代理/重放接入、SQLite 迁移、撤销与 IPC 命令；
  3. 前端类型、IPC、聚合辅助函数、Pinia Store、侧栏/过滤栏/主表/检视器/右键菜单/设置页与双语 i18n；
  4. 单元测试、集成测试、Lint 与构建全量验证。
- **已知风险与缓解措施**：
  - **风险**：不同操作系统内核权限或沙盒限制导致个别系统进程 PID 不可读；**缓解**：失败自动归入 `unknown`，不报阻断错误。
  - **风险**：高频并发短连接触发频繁进程枚举；**缓解**：`150ms` socket 快照缓存 + `25ms` 等待上限 + 设置页关闭开关。
- **待决问题（Open Questions）**：无。
