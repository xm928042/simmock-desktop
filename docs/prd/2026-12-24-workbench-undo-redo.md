# 桌面工作台全局撤销与重做（Undo / Redo）产品需求文档（PRD）

> **功能标识**：`workbench-undo-redo`  
> **创建日期**：`2026-12-24`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：桌面端 API 调用工作台当前缺少工作台级的撤销/重做机制。用户在调试与维护接口集合时，一旦误点「清空」（Params / Headers / Multipart / Urlencoded / Body）、误删某一行参数或断言、误改 URL / Method / 协议 / 名称，或在左侧集合树误建目录、误重命名、误拖拽移动、误删除接口或整个目录，无法通过 `Cmd/Ctrl+Z` 一键撤回，只能手动重新录入或借助外部 `git checkout` 恢复，极易打断调试心流并造成数据损失风险。
- **目标用户与使用场景**：覆盖桌面端日常 API 调试与接口集合维护的开发者及测试工程师；在单次调试会话中属于高频兜底交互（尤其在批量编辑、字段清理、目录重构与多协议切换时）。
- **核心价值与成功指标**：
  - 高频编辑误操作（清空、删行、增行、改下拉、改 URL/Method）与集合树结构误操作（新建、重命名、复制、移动、删除）均可在 1 秒内通过 `Cmd/Ctrl+Z` 无损撤回、通过 `Cmd+Shift+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 重做；
  - 内存回放延迟 `< 16ms`，不阻塞 UI 渲染，也不丢弃已获得的响应结果；
  - 零抢占、零串台：绝不破坏原生 `<input>` / `<textarea>` 与 Monaco 编辑器的字符级撤销体验；
  - 零 Secret 泄露、零磁盘额外垃圾文件（撤销栈纯内存维护）。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 构建分层**三撤销栈**架构：
  1. **标签页级请求编辑栈（Per-Tab Undo/Redo）**：每个打开的接口调试 Tab 维护独立的历史栈（上限 `50` 步），覆盖 Params、Path Variables、Headers、disabledAutoHeaders、Auth、Body（类型 / 格式 / 文本 / Multipart / Urlencoded / Binary 路径）、Assertions、Extract Rules、Settings、GraphQL、gRPC、WebSocket 发送草稿，以及 URL / Method / Protocol 的全部修改（包含清空、删行、增行、勾选/取消、批量编辑、下拉切换与连续输入合并）。
  2. **工作区集合树结构栈（Workspace Tree Undo/Redo）**：维护工作区级集合树历史栈（上限 `50` 步），覆盖新增目录、新增子目录、新增接口、重命名目录/接口、复制目录/接口/根目录、移动/拖拽目录与接口、删除接口/目录/根目录请求；撤销/重做后自动同步落盘纯文本工作区并对齐已打开 Tab 状态。
  3. **调试历史删除栈（Debug History Delete/Clear Undo/Redo）**：维护会话级调试历史删除栈（上限 `50` 步、总快照内存预算 `16 MiB` 且至少保留最新一条记录），覆盖左侧「历史」面板的单条删除（`handleDeleteHistory`）与工作区/全局清空（`handleClearHistory`）；采用**方案 A（会话级内存撤销栈 + 后端原子清空返回 / 批量恢复 / 批量按 ID 重删 IPC）**，零 SQLite 表结构变更。
- 统一全局快捷键与可发现入口：`Cmd+Z` / `Ctrl+Z` 撤销，`Cmd+Shift+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` 重做；命令面板（`Cmd/Ctrl+K`）新增「撤销」「重做」命令并动态展示即将操作的行为标签。
- 完善的**快捷键焦点仲裁**：精准区分阻塞弹窗、Monaco 编辑器、正在本地输入的原生文本框与非输入焦点区（按钮/空白区/侧边栏/失焦后），做到「打字撤字符，操作撤状态」。
- 清晰的轻量反馈：每次撤销/重做成功展示 2.5 秒自动消失的双语 Toast（如「已撤销：清空 Params」「已重做：重命名目录」）；落盘失败时回滚内存状态并弹出可操作错误提示。

### 2.2 明确非目标（Non-Goals）
- **不撤销外部网络与进程副作用**：已发出的 HTTP / GraphQL / SSE / WebSocket / gRPC 真实请求、发送请求时新写入的历史日志、压测任务执行以及远端 Server Sync 推送均不可撤回（但对已有调试历史条目的**单条删除与清空操作**在当前会话内支持撤销/重做）。
- **不新增调试历史按天数自动过期清理**：`debug_history` 维持按桶（每个工作区与全局快速请求桶独立）最多保留最新 `500` 条的写入滚动裁剪策略，不增加按天数过期删除或后台定时清理任务。
- **不撤销 OS 钥匙串凭据变更**：钥匙串中的环境密钥、数据源密码、AI Key 与同步 Token 的新增/修改/删除不进入内存撤销栈。
- **不持久化撤销历史**：不将撤销栈写入纯文本工作区目录或应用私有 SQLite（WAL）；关闭应用、切换或关闭工作区时自动清空内存栈。
- **不跨仓改动**：本期不涉及 `simmock-core` 共享内核契约与 `simmock-server` 服务端。
- **本期不覆盖其余子模块**：Mock 服务规则编辑器、数据银行、场景编排器与性能压测配置器暂不纳入本期，后续可基于同一通用撤销栈工具模块扩展复用。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- **US-01（误点清空秒撤回）**：作为开发者，当我误点 Params / Headers / Multipart / Urlencoded / Body 的「清空」按钮时，我希望直接按 `Cmd/Ctrl+Z` 立即恢复全部原有条目与勾选状态，并看到「已撤销：清空 Params」提示。
- **US-02（误改请求参数撤回）**：作为开发者，当我误改 URL、切换 HTTP Method/Protocol、修改 Auth 或删除断言/提取规则后，我希望按 `Cmd/Ctrl+Z` 只撤回当前活跃 Tab 的最近一次编辑，且不会影响其他 Tab，也不会清空下方已有的响应结果面板。
- **US-03（误操作集合树撤回）**：作为测试工程师，当我在左侧集合树误建目录、误重命名接口/目录、误拖拽移动目录位置时，我希望按 `Cmd/Ctrl+Z` 恢复原来的目录树结构并自动同步写回纯文本工作区文件。
- **US-04（误删接口或目录恢复）**：作为测试工程师，当我误删单个接口或包含多个接口的目录后，我希望按 `Cmd/Ctrl+Z` 立即从撤销栈恢复该目录与全部接口文件到磁盘与集合树。
- **US-05（输入框与编辑器不串台）**：作为开发者，当我的光标正停留在 Monaco JSON 编辑器或某个输入框中连续打字时，我希望按 `Cmd/Ctrl+Z` 仍按原生编辑器行为撤回文字字符，而不会被工作台全局撤销抢占。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["用户按下 Cmd/Ctrl+Z 或重做快捷键"] --> B{"是否处于 IME 组合态或存在阻塞弹窗"}
    B -->|"是"| C["透传给浏览器或弹窗原生处理"]
    B -->|"否"| D{"焦点是否在 Monaco 编辑器内"}
    D -->|"是"| E["透传给 Monaco 自带撤销栈"]
    D -->|"否"| F{"焦点是否在可编辑 input 或 textarea 且存在本地未合并输入"}
    F -->|"是"| G["透传给原生文本框撤销字符"]
    F -->|"否"| H["阻止默认行为并执行双栈路由"]
    H --> I{"焦点是否位于集合树侧边栏"}
    I -->|"是"| J["优先选择工作区集合树栈"]
    I -->|"否"| K["比较活跃 Tab 栈顶 seq 与集合树栈顶 seq"]
    K -->|"Tab seq 更大"| L["选择活跃 Tab 编辑栈"]
    K -->|"树 seq 更大"| J
    L --> M["应用快照并保留运行态结果"]
    M --> N["重算 Tab dirty 基线并展示 Toast"]
    J --> O{"是否正在执行树落盘锁"}
    O -->|"是"| P["忽略或排队等待当前落盘完成"]
    O -->|"否"| Q["加锁回放 requests 与 directories 快照"]
    Q --> R["同步写回纯文本工作区与已打开 Tab"]
    R -->|"落盘成功"| S["更新 seq 并展示 Toast"]
    R -->|"落盘失败"| T["回滚内存快照并展示双语错误提示"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 双撤销栈模型与容量 | 提供纯函数撤销栈数据结构，维护 `past`、`future` 数组，单栈最大容量固定 `50` 步（超出时按 FIFO 淘汰最早记录）；任何新的用户操作入栈时自动清空该栈 `future`（Redo 分支）。每次入栈分配全局严格递增的 `seq`（`number`），用于双栈时间线路由。 |
| `FR-02` | Tab 级编辑快照范围 | 仅快照可编辑配置与断言字段：`url`、`method`、`protocol`、`params`、`pathParams`、`headers`、`disabledAutoHeaders`、`bodyMode`、`bodyText`、`multipartFields`、`binaryFilePath`、`auth`、`extractRules`、`settings`、`graphqlQuery`、`graphqlVariables`、`graphqlOperationName`、`grpcService`、`grpcMethod`、`grpcCallType`、`grpcMessageJson`、`grpcMetadata`、`wsSendText`、`wsFrameType` 及关联的 `assertions`。**严格排除** `running`、`lastError`、`httpResult`、`graphqlResult`、`graphqlSchema`、`sseResult`、`sseEvents`、`sseStreamEntries`、`wsStatus`、`wsSessionId`、`wsHandshakeInfo`、`wsResult`、`wsFrames`、`grpcResult`、`protoInspect`、`schemaDiffResult`、`templatizeResult`、`activeResponseTab`、`responseExpanded`，确保撤回编辑不会丢失已有响应结果或中断活跃连接。 |
| `FR-03` | 连续输入合并策略（Coalescing） | 为避免按一次 `Ctrl+Z` 只退一个字符，按操作类型分为两类：<br>1. **离散操作（立即独立入栈）**：点击清空、删除行、新增行、切换勾选状态、切换下拉选项（Protocol / Method / Body 类型 / Raw 格式 / Auth 类型 / 断言运算符）、点击预设 chip、导入文件/批量编辑保存/格式化等；<br>2. **连续文本输入（合并入栈）**：对同一 Tab 同一字段（如 `url`、单个单元格 `key`/`value`/`description`）在 `600ms` 防抖窗口内连续变更，或焦点离开该输入框前，合并为单一撤销记录（保留首次变更前的 `before` 与最新 `after`）。失焦（`blur`）或发生离散操作时立即封口当前合并桶。 |
| `FR-04` | 集合树结构操作覆盖与原子回放 | 接入 `stores/requests.ts` 全部结构变更方法：`createDefaultSavedRequest`（配合 `upsertRequest` 新增接口）、`renameRequest`、`deleteRequest`、`duplicateRequest`、`addDirectory`、`renameDirectory`、`moveRequest`、`moveDirectory`、`materializeRootDirectory`、`moveRootDirectory`、`duplicateDirectory`、`duplicateRootDirectory`、`deleteDirectory`、`deleteDirectoryWithRequests`、`deleteRootRequests`、`copyFromMockApis`。每步记录操作标签、`before` 与 `after` 的完整 `requests` 数组、`directories` 数组及必要元数据；撤销/重做时原子替换集合状态并同步更新所有已打开 Tab 的显示名称与路径关联（不强制关闭或丢失未修改 Tab）。 |
| `FR-05` | 持久化与 `dirty` 基线同步 | 1. **Tab 编辑栈**：每个 Tab 记录最近一次加载/保存时的规范化编辑签名（baseline），撤销或重做回放到与保存基线完全一致时，自动将对应 Tab 的 `isDirty` 复位为 `false`；反之置为 `true`。<br>2. **集合树栈**：撤销/重做成功后，自动触发 `persistTreeStructure()` / `saveRequests()` 同步写回纯文本工作区（如删除后撤销需恢复对应 `requests/*.req.json` 与 `requests/collection.json`；新增后撤销需删除对应文件），并抑制自身写入引起的外部文件变更重载弹窗。 |
| `FR-06` | 快捷键焦点仲裁规则 | 按优先级自上而下判定（见下表）：<br>1. `event.isComposing` 为 `true`（IME 输入法组合态）或 `hasBlockingModalOpen()` 为 `true` → 透传不拦截；<br>2. 焦点位于 Monaco 编辑器 DOM（`.monaco-editor` 内） → 透传给 Monaco 自身 Undo/Redo；<br>3. 焦点位于可编辑 `<input>` / `<textarea>` / `[contenteditable="true"]`，且该控件自获得焦点后已发生字符级本地修改 → 透传给浏览器原生文本撤销；<br>4. 焦点位于按钮、只读控件、下拉触发器、空白区、集合树侧边栏，或虽在 `<input>`/`<textarea>` 内但刚进入未做字符修改 / 刚刚执行完离散操作（如刚点击清空） → 由工作台拦截 `event.preventDefault()` 并执行工作台级 Undo/Redo。 |
| `FR-07` | 双栈路由优先级 | 拦截快捷键后决定操作哪个栈：<br>1. 若当前焦点位于集合树侧边栏（`.collection-sidebar`）且集合树栈存在可撤销/可重做记录 → 操作集合树栈；<br>2. 若位于编辑区或全局其他位置 → 比较当前活跃 Tab 栈顶 `seq` 与集合树栈顶 `seq`，优先撤销 `seq` 更大（时间上更近）的栈；重做时比较两者 `future` 栈顶的 `seq`（撤销时压回 `future` 保留原操作 `seq`），优先重做 `seq` 更小（时间上更早被撤销、应最先重做）的记录；<br>3. 若一侧栈为空则自动退回另一侧非空栈（仅当用户处于对应 API 调用模块时生效）。 |
| `FR-08` | 反馈提示与可见入口 | 1. 撤销或重做成功时展示轻量双语 Toast（约 `2.5s` 自动消失，新消息替换旧消息避免堆叠），文案格式：`已撤销：{actionLabel}` / `已重做：{actionLabel}`（英文：`Undone: {actionLabel}` / `Redone: {actionLabel}`）；<br>2. 命令面板（`Cmd/Ctrl+K`）新增「撤销」「重做」条目，副标题显示当前可撤销/可重做的具体操作名称，无历史时置灰禁用；<br>3. 快捷键提示同步补充至设置页快捷键列表（若已有）与用户手册。 |
| `FR-09` | 生命周期清理 | 1. 关闭某个 Tab 时，同步销毁该 Tab 的编辑撤销栈与待封口合并计时器，防止内存泄漏；<br>2. 切换或关闭工作区时，清空工作区集合树栈及全部已关闭 Tab 栈；<br>3. 用户确认应用「外部工作区文件重载」后，清空集合树栈（及被重载覆盖的干净 Tab 编辑栈），防止陈旧快照覆盖磁盘最新内容。 |
| `FR-10` | 异步并发串行锁 | 集合树撤销/重做涉及磁盘文件读写时，维护 `treeUndoBusy` 互斥状态：落盘进行期间新触发的集合树撤销/重做请求按顺序串行排队或忽略多余重复按键（避免快速连按 `Ctrl+Z` 造成文件写入竞态）；内存回放前保存当前栈状态，若宿主写盘失败则完整回滚内存与栈指针，确保内存与磁盘一致。 |
| `FR-11` | 调试历史删除/清空撤销与重做（方案 A） | 1. **原子清空与捕获**：清空调试历史调用 `debug_history_clear_returning`，在单个 SQLite 写事务内先按 `workspace_id` 条件（`Some("")` 仅 `IS NULL`、`Some(id)` 仅该工作区、`None` 全量）`SELECT`（按 `created_at_utc DESC, id DESC`）再 `DELETE` 并返回完整被删记录列表（即使超过前端列表 `200` 条显示上限也能完整撤回）；<br>2. **原位恢复与重做保护**：撤销调用 `debug_history_restore` 在写事务内 `INSERT OR REPLACE` 原样插回完整记录（保留原 `id` 与 `created_at_utc`，不触发 500 条滚动裁剪，确保撤销后可见）；重做调用 `debug_history_delete_batch(ids)` 仅按原被删 ID 列表分批删除（严禁再次调用 `clear_debug_history`），避免误删撤销后新发送的请求历史；<br>3. **三栈路由与生命周期**：当焦点位于 `.collection-sidebar[data-sidebar-view="history"]` 时优先路由至调试历史栈；位于集合视图优先集合树栈；其他焦点区（含确认弹窗关闭后）按全局单调递增 `seq` 路由（撤销选最大 `seq`，重做选最小 `seq`）。支持无工作区快速请求模式（`workspace_id = null`），切换工作区或关闭应用时清空内存栈；<br>4. **并发互斥与回滚**：维护 `historyUndoBusy` 状态与 `debugHistoryRevision` 通知计数器，失败时完整回滚栈指针并展示双语危险 Toast；成功后触发历史列表自动刷新。单条删除与清空确认弹窗文案更新为提示当前会话可通过 `{shortcut}` 撤销恢复。 |
| `FR-12` | 抓包记录清空/删除撤销与重做 | 1. **Rust 会话级内存撤销栈**：在 `CaptureManager` 内存中维护抓包删除快照栈（上限 `20` 步、总内存预算 `64 MiB` 且至少保留最新 `1` 步，单步硬上限 `128 MiB`，超限时按 `seq_no DESC` 保留最新记录；快照清空 `*_body_preview` 仅保留原始 `*_body_blob`），零 SQLite DDL 变更、零大 Blob 跨 IPC 序列化；<br>2. **覆盖入口与原子操作**：覆盖清空全部（按钮 / `Cmd/Ctrl+Shift+X` / 菜单 / 右键）、删除单条、按域名删除。删除前先同步排空 `ingest_worker`（清空时丢弃待发送旧批次 IPC），在 SQLite 单写事务内捕获被删记录并删除（`delete_entries` 与 `delete_entries_returning` 按 `400` 条分块），空删除（`removed == 0`）不压栈、不清空既有撤销/重做栈；<br>3. **原位恢复与重做保护**：新增 `capture_undo_entries` 与 `capture_redo_entries` 两个 Tauri IPC 命令（共 `116` 个命令）；撤销调用 `restore_entries_batch`（`max_rows = 0` 不触发 FIFO 裁剪）恢复原记录并保留撤销前新抓到的流量，重做仅按原被删 ID 分批删除，失败时回滚栈指针；<br>4. **快捷键仲裁与反馈**：在 `traffic_capture` 模块复用 `shouldHandleGlobalUndoShortcut` 处理 `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` / `Ctrl+Y`（兼容 IME、弹窗、Monaco 与本地输入框编辑保护），同步接入命令面板（`Cmd/Ctrl+K`），并维护前端 UI 元数据栈恢复过滤条件与选中态；成功/失败展示双语 Toast。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **入口位置**：
  - 全局快捷键：`Cmd+Z` / `Ctrl+Z`（撤销），`Cmd+Shift+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`（重做）；
  - 命令面板（`Cmd/Ctrl+K`）：「撤销」「重做」动作项，动态附带即将撤销/重做的操作名；
  - 轻量浮动 Toast：复用工作台既有底部/右上 Toast 通道，不遮挡操作按钮。
- **操作标签示例（双语）**：
  - 编辑类：`清空 Params` / `清空 Headers` / `清空 Multipart` / `清空 Urlencoded` / `清空 Body` / `删除行` / `新增行` / `编辑 Params` / `编辑 URL` / `切换请求方法` / `切换协议` / `编辑断言` / `编辑提取规则` / `编辑 Auth` / `编辑 Settings`；
  - 集合树类：`新建目录` / `新建接口` / `重命名目录` / `重命名接口` / `移动目录` / `移动接口` / `复制目录` / `复制接口` / `删除目录` / `删除接口` / `删除根目录请求` / `从 Mock 路由复制`。
- **纯文本工作区落盘文件对应关系**：
  - 完全沿用现有纯文本布局：`requests/collection.json` 与 `requests/*.req.json`，不新增任何临时文件、隐藏文件或撤销日志文件。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期不涉及 `simmock-server`，无页面、任务或审计日志变更。

### 4.3 CLI 行为规格（`simmock-cli`，若涉及）
- 本期不涉及 `simmock-cli`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 本期不涉及 `simmock-core` 任何 crate 修改，不改变 `schemas/simmock-project.schema.json`、`contracts.ts`、Canonical Hash 或三路双向同步逻辑。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **新增模块建议**：
  - `frontend/src/utils/undoStack.ts`：纯 TypeScript 泛型撤销栈与焦点仲裁/路由纯函数（零 Vue/DOM 强依赖，便于 Node 直接单测）；
  - `frontend/src/stores/undoHistory.ts`：Pinia store，管理按 `tabId` 索引的编辑栈、工作区级集合树栈、合并窗口、串行落盘锁与轻量 Toast 状态。
- **协作接入点**：
  - `frontend/src/stores/debug.ts`：导出可编辑状态快照读取与无副作用回放方法（保留运行态响应结果与活跃连接）；
  - `frontend/src/stores/requests.ts`：在全部集合树变更入口接入前后快照记录，并暴露受控回放 + 写盘同步方法（抑制内部写盘引发的外部变更弹窗）；
  - `frontend/src/stores/tabs.ts` 与 `frontend/src/App.vue`：关闭 Tab/切换工作区时清理对应栈，并在 `handleGlobalKeyDown` 接入统一焦点仲裁与撤销/重做路由；
  - `frontend/src/components/api/*.vue`（`KvTableEditor`、`ProtocolBodyEditor`、`HeadersEditor`、`AssertionsEditor`、`ExtractRulesEditor`、`AuthEditor`、`RequestSettingsEditor`、`ApiWorkbenchPane`）：为「清空」等离散动作标注精准操作标签，为输入框失焦触发合并封口；
  - `frontend/src/components/workbench/RequestCollectionSidebar.vue`：根 `<aside>` 暴露 `data-sidebar-view`，在单条删除/清空调试历史成功后记录到 `undoHistory`，并监听 `debugHistoryRevision` 自动刷新列表；
  - `src-tauri/src/runtime_db.rs`、`host_runtime.rs`、`commands.rs`、`lib.rs`：新增 `debug_history_clear_returning`、`debug_history_restore`、`debug_history_delete_batch` 三个 Tauri IPC 命令（复用现有 `debug_history` 表，零 DDL 变更），原 `clear_debug_history` 复用 `clear_debug_history_returning`。
- **存储与凭据**：
  - 纯文本工作区目录结构保持不变；
  - 应用私有 SQLite (WAL) 无表结构变动；
  - OS 钥匙串凭据槽位不介入撤销栈。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期不涉及 `simmock-server`，无 PostgreSQL DDL 或 HTTP/gRPC 接口变动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无未捕获异常） |
| :--- | :--- | :--- |
| **空栈触发** | 当前无任何可撤销或可重做记录时按 `Cmd/Ctrl+Z` 或重做键 | 静默返回，不弹出错误提示，不阻止页面正常交互 |
| **IME 中文输入组合** | 拼音输入法选词未上屏（`event.isComposing === true`）时按快捷键 | 完整透传给输入法，工作台绝不拦截 |
| **Monaco 编辑器冲突** | 光标位于 Body / GraphQL / gRPC Monaco JSON 编辑器内按 `Cmd/Ctrl+Z` | 完整透传给 Monaco 自身撤销栈，确保字符级撤销正常 |
| **连续输入与点击清空衔接** | 用户在 URL 输入框打字后立即失焦并点击 Params「清空」，再按 `Ctrl+Z` | 点击「清空」前自动封口 URL 合并桶；第一次 `Ctrl+Z` 撤回「清空 Params」，第二次 `Ctrl+Z` 撤回 URL 修改 |
| **快速连按并发落盘** | 连续快速按 10 次 `Ctrl+Z` 跨越多个目录删除/移动操作 | 通过串行互斥锁有序执行磁盘同步，禁止并发写冲突或文件丢失 |
| **写盘失败回滚** | 撤销「删除目录」写回磁盘时遇到只读目录、权限不足或磁盘已满 | 立即回滚内存中的 `requests` / `directories` 与栈指针，展示双语错误 Toast（如「撤销失败：无法写入工作区文件，请检查目录权限」/ `Undo failed: unable to write workspace files`） |
| **外部文件冲突** | 用户在外部编辑器修改并触发重载确认 | 应用外部重载后自动清空集合树栈，避免陈旧快照覆盖外部最新内容；若撤销某接口时发现工作区已被切换，直接放弃回放并提示 |
| **超大请求体内存保护** | 单次 `bodyText`（或其他文本字段）超过 `512 KB` | 自动限制该 Tab 撤销栈容量降级为最多 `5` 步（或跳过超限字段快照并弹出非阻塞提示），防止长时间编辑导致内存膨胀 |
| **保存基线与 Dirty 态** | 已保存接口修改后按 `Ctrl+Z` 回到与磁盘完全一致的内容 | 自动重算 baseline 并复位 `isDirty = false`，关闭 Tab 时不再弹出无意义的「未保存」确认 |
| **历史清空后新增记录再重做** | 清空历史 → 按 `Ctrl+Z` 恢复 → 发送新请求产生新历史 → 再按重做 | 重做通过 `debug_history_delete_batch` 仅删除先前被清空的 ID 列表，完整保留撤销后新产生的历史记录 |
| **历史写库失败回滚** | `debug_history_restore` 或 `debug_history_delete_batch` 调用失败 | 立即回滚调试历史撤销栈指针，展示双语错误 Toast（`undo.historyPersistFailed` / `undo.historyRedoPersistFailed`） |
| **历史快照超大内存保护** | 多次清空大批量历史记录导致总快照估算超过 `16 MiB` | 按 FIFO 淘汰较早的删除快照，但始终保留最新一条记录确保最近一次误删可撤回 |
| **快速请求无工作区模式** | `activeWorkspaceId === null` 时删除/清空全局历史桶 | 历史撤销栈同样按 `scopeWorkspaceId === null` 正常入栈、撤销与重做 |
| **Tab 已关闭后的树撤销** | 删除接口（其 Tab 被关闭）后按 `Ctrl+Z` 撤回删除 | 在集合树与磁盘完整恢复该接口，保留用户自选是否手动点击重新打开 Tab（见第 9 节待决问题） |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：
  - 内存撤销快照严格只存在于桌面端渲染进程内存中，绝不写入纯文本工作区、SQLite、导入导出文件或运行日志；
  - OS 钥匙串中的真实凭据（环境密钥、数据库/Redis 密码、AI API Key、同步 Token）永不进入撤销快照；
  - 关闭 Tab、切换工作区或关闭工作区时立即释放相关快照对象引用，加速垃圾回收。
- **权限与 RBAC 矩阵**：本期仅涉及 `simmock-desktop` 本地工作台，不涉及服务端 RBAC 矩阵变更。
- **出站与防自循环安全**：撤销/重做纯属本地状态与工作区文件操作，不触发任何网络出站请求，不改变 `DesktopLocalPolicy` 行为。
- **性能与资源护栏**：
  - 单 Tab 编辑栈上限 `50` 步，集合树栈上限 `50` 步，调试历史删除栈上限 `50` 步且总快照估算上限 `16 MiB`（超限时按 FIFO 淘汰旧记录，至少保留最新 `1` 步）；
  - 单条文本快照超 `512 KB` 时触发容量降级保护（避免高内存占用）；
  - 内存回放耗时目标 `< 16ms`（单帧内完成）；
  - 仅在集合树撤销/重做时触发串行磁盘同步，普通 Tab 编辑撤销纯内存执行（不额外频繁读写磁盘）。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T1`（涉及核心编辑状态机、快捷键焦点仲裁与纯文本工作区磁盘回放；需独立对抗审阅 + 定向单测 + 端到端实测，`P0`/`P1`/`P2` 清零，最多 3 轮）。
- **Golden Tests 增量用例**：不涉及 `simmock-core` 契约变更，无需改动 `simmock-core/golden_tests/`。
- **新增单元测试清单（`simmock-desktop/frontend/scripts/undo-history.test.mts`）**：
  - [ ] 泛型撤销栈入栈、撤销、重做、容量 `50` 步 FIFO 淘汰、新操作清空 Redo 分支；
  - [ ] 连续输入 `600ms` 合并与离散操作强制封口；
  - [ ] 双栈 `seq` 时间线路由（撤销选较大 `seq`，重做选较小被撤销 `seq`，侧边栏焦点优先集合树栈，单侧为空自动退回另一侧）；
  - [ ] 焦点仲裁纯函数（IME 组合态、阻塞弹窗、Monaco、活跃本地输入文本框、失焦/按钮/空白区/侧边栏）；
  - [ ] Tab 快照回放严格保留运行态结果（`httpResult`、`running`、`wsStatus`、`sseEvents` 不受影响）并正确复位 `isDirty`；
  - [ ] 集合树快照回放覆盖新增/重命名/移动/复制/删除目录与接口，并模拟写盘失败时的完整回滚；
  - [ ] 超大文本（`> 512 KB`）降级保护与关闭 Tab / 切换工作区栈清理；
  - [ ] 三栈 `resolveUndoRoute`（侧边栏历史视图优先、集合视图优先、全局 `seq` 仲裁）与 `trimUndoStackByBytes`（至少保留最新 1 条）；
  - [ ] 调试历史单删/清空原子返回、恢复保留原 `id`/`created_at_utc`、重做按 ID 批量删除不误伤新记录、IPC 失败回滚及无工作区模式支持；
  - [ ] `runtime_db.rs` 单元测试 `debug_history_clear_returning_restore_and_batch_delete_preserve_new_rows` 与 `host-client.test.mts` 74 命令契约校验。
- **端到端验收清单**：
  - [ ] 在 Params / Headers / Body(Multipart / Urlencoded / Raw) / Assertions / Extract 中点击「清空」后按 `Cmd/Ctrl+Z` 完整恢复并弹出 Toast，按重做键再次清空；
  - [ ] 修改 URL / Method / Protocol / Auth / 批量编辑后按 `Cmd/Ctrl+Z` 只撤回当前活跃 Tab，不串台到其他 Tab，且响应结果不丢失；
  - [ ] 在左侧集合树执行新增目录、重命名目录/接口、拖拽移动、复制、删除接口及删除含多接口目录后按 `Cmd/Ctrl+Z` 可完整恢复目录树与磁盘纯文本文件（重启/刷新工作区后仍一致）；
  - [ ] 光标位于普通输入框打字或 Monaco JSON 编辑器内时，按 `Cmd/Ctrl+Z` 保持原生字符级撤销行为；
  - [ ] 命令面板 `Cmd/Ctrl+K` 中「撤销」「重做」入口状态与操作标签准确；
  - [ ] 同步更新 `simmock-desktop/docs/USER_MANUAL.md` 中的快捷键说明；
  - [ ] `vue-tsc --noEmit`、`npm run build` 及全量回归测试通过。

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**（仅涉及 `simmock-desktop` 单仓，不触碰 `simmock-core` 与 `simmock-server`）：
  1. 评审并锁版本文档（状态转为 `已锁版`）；
  2. 实现纯函数撤销引擎 `undoStack.ts` 与单元测试 `undo-history.test.mts`；
  3. 实现 `undoHistory` Pinia store 并接入 `debug.ts`、`tabs.ts` 与各编辑面板的离散操作标签/失焦封口；
  4. 接入 `requests.ts` 集合树全操作快照、原子回放与串行写盘锁；
  5. 在 `App.vue` 挂载全局快捷键焦点仲裁、轻量 Toast、命令面板入口，并同步更新 `USER_MANUAL.md`；
  6. 执行独立对抗审阅、自动化测试与桌面端实测验收（最多 3 轮收敛）。
- **已知风险与缓解措施**：
  - *风险 1：输入框内快捷键抢占导致用户打字撤回体验变差* → 严格按 `FR-06` 追踪「获得焦点后是否发生本地输入」，并对 Monaco 编辑器与 IME 组合态硬放行。
  - *风险 2：集合树撤销删除后重新写盘误触发桌面端外部文件监听弹窗* → 复用现有内部写入标记/抑制窗口，写盘前标记内部写入，落盘完成后更新同步基线。
  - *风险 3：多次深拷贝大请求体引发内存压力* → 仅快照编辑字段，并对 `> 512 KB` 文本启用容量降级保护，关闭 Tab/切换工作区立即清空释放。
  - *风险 4：与未提交的 `MonacoTemplateEditor.vue` 裸色值门禁问题隔离* → 实施期间仅使用既有 `var(--sm-wb-*)` 语义令牌，不混入无关文件改动。
- **待决问题（Open Questions）**（已于 `2026-12-24` 全部按推荐方案确认锁版）：
  1. **「清空」按钮行为**：保持一键直接清空（不弹二次确认框），依赖 `Cmd/Ctrl+Z` + 撤销 Toast 兜底。
  2. **撤销「删除包含多个接口的目录」**：仅恢复侧边栏目录树与磁盘文件，不强制自动重新打开所有旧 Tab。
  3. **可见按钮入口**：首期提供 `Cmd/Ctrl+Z` / 重做快捷键 + 命令面板（`Cmd/Ctrl+K`）入口 + Toast 提示，不在顶栏增加图标按钮。
