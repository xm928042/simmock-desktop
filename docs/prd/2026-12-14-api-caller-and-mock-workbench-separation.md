# 桌面端「API 调用」与「Mock 服务」双资产解耦及联动工作台 产品需求文档（PRD）

> **功能标识**：`api-caller-and-mock-workbench-separation`  
> **创建日期**：`2026-12-14`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（零改动 `simmock-core` 与 `simmock-server`）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)（第 4.2 节）

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. **心智模型与导航耦合**：当前 `simmock-desktop` 左侧 `ActivityRail` 仅有 5 个模块（`集合` / `场景` / `压测` / `数据银行` / `同步`），没有独立的「Mock 服务」一级入口。Mock 启停与端口控制挂在顶部栏，而每个接口的 `MockRulesEditor` 作为第 6 个子标签强塞在 `ApiWorkbenchPane` 内，且顶部强制显示 Mock 路径同步与 `match_type` 元信息条，导致用户做纯粹的 Postman 式日常接口联调时体验割裂、页面噪点高。
  2. **请求资产无法持久沉淀**：三仓共享的 `ApiSpec` 模型主要承载 Mock 路由与分身（`examples`），并未保存完整请求草稿（完整 URL、Query Params、请求头、HTTP Body、GraphQL Query/Variables、gRPC 请求消息、WebSocket 帧草稿）。目前这些调试态只存在于前端 `debug.ts` 内存中，关闭 Tab 或重启桌面端即丢失，也无法针对同一路径保存多组不同参数的调试用例。
  3. **Mock 服务缺少独立管理工作台**：缺少集中的「Mock 服务」视角来统一管理服务启停、端口与局域网监听、全局上游透传代理（`upstream_proxy`）、Mock 路由树与各路况下的响应分身规则。
- **目标用户与使用场景**：
  - **前后端研发工程师**：日常把「API 调用」当成 Postman 使用，调通外部或本地接口、调试 GraphQL/SSE/WebSocket/gRPC、管理多组请求集合；当某个接口的实测响应很有价值（例如需要给前端脱机联调或构造异常分支）时，一键点击将响应转存至「Mock 服务」。
  - **测试开发工程师**：在「Mock 服务」独立菜单中管理本地 5 协议 Mock 路由、动态模板与响应分身，并可随时一键把某个 Mock 路由发送到「API 调用」中验证匹配效果。
- **核心价值与成功指标**：
  - 彻底回归 Postman 式的纯粹接口调试体验，请求与 Mock 路由资产各自独立持久化（`requests/` 与 `apis/`），互不污染。
  - 从「收到有效响应」到「生成可用 Mock 规则并热更新生效」只需 1 次点击 + 1 次确认，无需手动复制粘贴 URL、状态码、Header 与响应体。
  - **零上游破坏性变更**：`simmock-core` 契约、`golden_tests` 及 `simmock-server` PostgreSQL Schema / 三路同步逻辑保持 100% 兼容不变。

### 备选方案评估与技术选型（Approaches）

| 方案 | 核心思路 | 权衡分析 | 结论 |
| :--- | :--- | :--- | :--- |
| **方案一：桌面端双资产解耦** | 桌面端新增独立纯文本 `requests/` 存储「API 调用」请求集合；现有 `apis/` 专注服务「Mock 服务」与云端同步；两侧通过「转存到 Mock 服务」与「在 API 调用中调试」按需联动。 | 最贴近 Postman 心智，请求草稿完整落盘且同路径可存多份用例，不破坏 `simmock-core` 契约与 `simmock-server` 同步；代价是 `requests/` 先作为桌面端本地/Git 资产存在，暂不参与服务端云端同步。 | **已采用** |
| **方案二：仅拆视图、共用 `apis/`** | 拆出两个菜单，但底层仍共用 `project.apis`。 | 改动较小且天然随 `apis/` 同步；但同一 `METHOD + path` 无法存多条请求，删改互相牵连，且不扩契约则请求 Body/Headers 仍无法持久化。 | 不采用 |
| **方案三：三仓契约级同步拆分** | 同步升级 `simmock-core`、`simmock-desktop`、`simmock-server` 的契约、DDL 与同步协议。 | 跨端全量同步最彻底；但战线长、跨仓回归面过大，不符合桌面端交互先行、分步推进的节奏。 | 不采用（后续可平滑演进） |

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
1. **独立 `requests/` 纯文本持久化底座（`simmock-desktop/src-tauri`）**：
   - 定义桌面端请求集合契约 `SavedRequestSpec` 与目录清单 `requests/collection.json`，每条请求原子写入 `requests/<sanitized_dir>/<slug>.req.json`；
   - 复用工作区级安全防护：Secret 明文硬拦截、单文件故障隔离（`WorkspaceParseError`）、路径穿越与符号链接逃逸拦截、`SelfWriteTracker` + 文件监听（`watcher.rs`）、SQLite FTS 搜索索引（`entity_kind = "request"`）。
2. **`ActivityRail` 重构为 6 大一级模块**：
   - 左侧最窄导航栏按业务重心依次提供：`API 调用`（`api_caller`，默认落地视图）、`Mock 服务`（`mock_service`）、`场景`（`scenarios`）、`压测`（`load`）、`数据银行`（`bank`）、`同步`（`sync`）。
3. **纯粹的 Postman 风格「API 调用」工作台**：
   - 独立请求集合侧边栏（支持目录、五协议徽标、搜索筛选、新建/复制/重命名/删除请求与目录）；
   - 多标签条支持已保存请求（`saved_request`）与临时快捷请求（`quick_request`）；
   - 请求编辑区彻底移除 `Mock 规则` 子标签以及 `pathSync` / `match_type` Mock 元信息条，聚焦纯粹的请求编辑：`Params`、`Headers`、`Body`、`断言 (Assertions)`（`断言`当前已在 HTTP 调试实测生效，非 HTTP 协议展示兼容说明）与响应观测区，并完整持久化请求草稿（`pre_steps / post_steps` 归属「Mock 服务」与「场景」编排，不在单次 Postman 调试页放空壳标签）。
4. **独立的「Mock 服务」管理工作台**：
   - 顶部服务控制条：本地 Mock 启停、端口覆写与冲突恢复弹窗、`http://127.0.0.1:{port}` 一键复制（是否扩展 `0.0.0.0` 局域网监听开关待评审确认，见 9.3 节）、全局 `upstream_proxy` 透传代理配置、累计请求数与运行状态指示；
   - 独立 Mock 路由侧边栏：消费并管理 `project.apis`（按 `directories` 分组、协议筛选、搜索、展示启用分身数角标）；
   - 主编辑区：展示路由元信息条（名称、Mock 路径、`match_type`、优先级 `priority`）+ 完整 `MockRulesEditor.vue`（多分身、匹配规则、Monaco 模板编辑器与实时预览、SSE/WS 规则、快照回滚），并提供实时流量快捷跳转入口。
5. **双向按需联动闭环**：
   - **API 调用 → Mock 服务**：在 `ResponseInspectorPane.vue` 响应区提供显眼的 **「转存到 Mock 服务」** 主操作按钮；弹窗支持原样保存（默认）或一键 `matcher_templatize` 动态模板化预览、可编辑协议/方法/路径/`match_type`、选择「追加为已有 Mock 路由的分身」或「新建 Mock 路由」、设置分身名称与是否默认，保存后自动写盘并热更新运行中的 Mock 服务，且提供「前往 Mock 服务查看」一键跳转。
   - **Mock 服务 → API 调用**：Mock 路由列表与编辑器提供 **「在 API 调用中调试」** 一键按钮（打开或聚焦 API 调用 Tab，自动填入本地 Mock Base URL + 路由路径/方法/协议）；API 调用 URL 输入栏支持轻量快捷动作 **「填入本地 Mock 地址」**。
6. **全局入口与历史工作区平滑兼容**：
   - `TopWorkbenchBar` 保留紧凑型 Mock 状态胶囊（运行灯 + `:port` + 一键启停/跳转 Mock 服务）；
   - `LiveTrafficDrawer` 点击“在工作台中打开”统一跳转至 `Mock 服务` 并定位对应路由；
   - `CommandPaletteModal` 同时索引并展示 `API 请求` 与 `Mock 路由`；
   - 已有工作区（仅含 `apis/`、尚无 `requests/`）可无感打开，`apis/` 自动归入 `Mock 服务`，并在「API 调用」空状态提供可选的一键 **「从 Mock 路由复制到 API 集合」** 引导。

### 2.2 明确非目标（Non-Goals）
- **不修改 `simmock-core`、`simmock-cli` 与 `simmock-server`**：不更改 `SimMockProjectEnvelope`、`golden_tests`、服务端 PostgreSQL DDL 或三路云端同步报文；`requests/` 仅作为桌面端本地/Git 友好资产，本期不参与服务端同步。
- **不支持单工作区多 Mock 服务实例 / 多端口监听**：仍保持单工作区单端口五协议 Mock 服务实例模型。
- **不引入 JS 沙箱脚本**：严守零 JS 沙箱红线，步骤与断言继续使用 SimMock 原生可视化配置与 `minijinja` 表达式。
- **不改变 `Scenario` 对 `api_key` 的引用语义**：场景中的 `api_call` 步骤继续引用 `project.apis` 中的接口键，保证既有场景与压测计划零回归。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
1. **日常纯接口联调**：作为前后端研发，我希望在「API 调用」页面中像 Postman 一样按目录组织请求、切换环境、填写 Headers/Body/Query/断言并发起请求，且每次保存都能把完整请求配置写回工作区目录，不必被迫填写 Mock 匹配模式。
2. **有价值响应一键转存 Mock**：作为前后端研发，当我调通一个外部或测试环境接口后，我希望在响应区直接点击「转存到 Mock 服务」，既可以原样保留返回，也可以一键触发动态模板化（`templatize`），选择挂到已有 Mock 路由或新建路由，并立即在本地 Mock 端口生效。
3. **集中管理 Mock 服务**：作为测试开发或前端研发，我希望点击左侧「Mock 服务」菜单就能看到服务启停、端口、局域网地址、全局透传开关，以及完整的 Mock 路由树与分身规则，不再和日常调试请求混杂在一起。
4. **从 Mock 路由快速发起自测**：作为 Mock 规则编写者，当我改完一个分身模板后，我希望点击「在 API 调用中调试」，直接跳转到「API 调用」页并以本地 Mock 地址发起一次真实请求验证命中结果。
5. **存量工作区平滑升级**：作为已有项目的用户，当我打开只包含 `apis/` 的旧工作区时，我希望 Mock 路由完整保留在「Mock 服务」里，同时「API 调用」清晰提示我可以随时新建请求或一键从现有 Mock 路由导入初始请求集合。

### 3.2 端到端业务流程与线框示意

```mermaid
flowchart TD
    A["用户进入「API 调用」模块"] --> B["选择已保存请求或新建临时请求"]
    B --> C["编辑 URL / Params / Headers / Body / 断言并发送"]
    C --> D["响应观测区展示状态码、耗时、Body 与断言结果"]
    D --> E{"是否需要沉淀为 Mock？"}
    E -->|"否（仅联调）"| F["Cmd/Ctrl+S 仅保存至 requests/（不触发 Mock 重载）"]
    E -->|"是"| G["点击「转存到 Mock 服务」打开转存弹窗"]
    G --> H["选择原样保存或一键 Templatize 模板化"]
    H --> I["选择目标：追加到已有 Mock 路由 或 新建 Mock 路由"]
    I --> J["确认写入 apis/ 并触发 Mock 服务热更新"]
    J --> K["提示成功，支持一键跳转至「Mock 服务」模块查看或编辑"]
```

#### 界面骨架示意

**（a）「API 调用」模块（默认落地工作台）**
```text
+-----------------------------------------------------------------------------+
| [工作区 v] [+][打开] | ● Mock :9000 [停/启] | [全局搜索] | [环境 v] [同步][导] |
+----+------------------+-----------------------------------------------------+
|    | API 请求集合      | [Tab: 查询订单] [Tab: Quick HTTP *] [+]             |
|API | [搜索请求...]     |-----------------------------------------------------|
|Mock| [All|HTTP|GQL...] | [HTTP v] [GET v] [http://.../orders] [Mock地址] [发送][保存]
|场景| v 订单联调        |-----------------------------------------------------|
|压测|   GET 查询订单    | Params | Headers | Body | 断言          （纯净无 Mock 规则）
|银行|   POST 创建订单   | (纯请求参数/请求头/请求体/断言编辑区)               |
|同步| + 新建请求        |=====================================================|
|----|                  | 响应: 200 OK · 42ms    [转存到 Mock 服务] [收起/展开] |
|设置|                  | Body | Headers | Assertions | Timing | Schema Diff |
+----+------------------+-----------------------------------------------------+
```

**（b）「Mock 服务」模块（独立服务与路由工作台）**
```text
+----+------------------+-----------------------------------------------------+
|    | Mock 路由列表     | Mock 服务控制栏: ● 运行中 :9000 [停止][改端口]        |
|API | [搜索 Mock 路由]  | 本地: http://127.0.0.1:9000 [复制] 局域网: [复制]    |
|Mock| [All|HTTP|GQL...] | 上游透传: [开关] 目标环境 [v] 未命中自动录制 [x]      |
|场景| v /orders        | [打开实时流量]                                       |
|压测|   GET /orders (2)|-----------------------------------------------------|
|银行|   POST /orders(1)| 路由元信息: [名称] [路径: /orders] [匹配: exact v] [优先级]
|同步| + 新建 Mock 路由  |-----------------------------------------------------|
|    |                  | MockRulesEditor（分身列表 / 匹配条件 / 模板编辑 / 快照）|
+----+------------------+-----------------------------------------------------+
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 左侧 `ActivityRail` 6 模块导航 | 将 `ActivityModule` 枚举重整为 `'api_caller' \| 'mock_service' \| 'scenarios' \| 'load' \| 'bank' \| 'sync'`，默认值为 `'api_caller'`。在 `api_caller` 与 `mock_service` 下均支持侧边栏折叠/拖拽宽度；其余 4 模块保持各自既有布局。 |
| `FR-02` | `SavedRequestSpec` 与独立 `requests/` 存储 | 定义独立请求契约 `SavedRequestSpec`，持久化字段：`id`（UUID/稳定 slug）、`name`、`directory_path`、`sort_order`、`protocol`（5 协议）、`method`、`url`、`params`（`RequestKvItem[]`）、`headers`（`RequestKvItem[]`）、`body_mode`（`none \| json \| raw \| form`）、`body_text`、`graphql_query`、`graphql_variables`、`graphql_operation_name`、`grpc_service`、`grpc_method`、`grpc_call_type`、`grpc_message_json`、`grpc_metadata`（`RequestKvItem[]`）、`ws_send_text`、`ws_frame_type`、`assertions`（HTTP 调试执行）、`description`。支持新增/编辑/复制/重命名/删除请求与请求目录，原子落盘至 `requests/`，与 `apis/` 完全隔离。 |
| `FR-03` | 纯净 Postman 式「API 调用」工作台 | 1. 左侧 `RequestCollectionSidebar` 展示 `requests/` 目录树与全部已保存请求，支持搜索（`entity_kind = "request"`）、协议筛选、目录折叠与右键/悬浮新建、复制、删除。<br>2. 中央 `WorkbenchTabStrip` 承载 `saved_request`（绑定请求 ID）与 `quick_request`（临时请求）两类 Tab。<br>3. `ApiCallerWorkbenchPane` 请求栏提供协议切换、Method 选择、URL 输入、**「填入本地 Mock 地址」**快捷按钮（仅在 URL 为空或非本地 Mock 地址时一键拼接 `http://127.0.0.1:{port}` 与当前路径，WS 自动使用 `ws://`）、`发送`、`保存 / 另存为请求`、`复制 cURL` 与分屏切换。<br>4. 子标签保留 `Params / Headers / Body / 断言`（`断言`对 HTTP 请求实时评估并展示结果，非 HTTP 协议给出明确提示；彻底移除 `Mock 规则`、`pathSync`、`match_type` 与不执行的 `步骤` 空壳）。保存请求只写 `requests/`，**不触碰 `apis/`、不触发 Mock 服务热重载**。 |
| `FR-04` | 独立「Mock 服务」管理工作台 | 1. **服务控制头**：展示运行态（运行中/已停止）、启停按钮、端口修改弹窗（复用 `PortConflictDialog`）、`http://127.0.0.1:{port}` 一键复制（若确认开启局域网开关，则同步支持 `0.0.0.0` 绑定与局域网地址复制）；集中承载工作区全局 `project.upstream_proxy`（启用开关、目标环境 `target_env_slug`、未命中录制 `record_on_miss`），修改后通过 `workspace_save` 持久化并热更新 Mock 服务；提供「实时流量」抽屉快捷按钮。<br>2. **Mock 路由侧边栏**：展示 `project.apis` 按 `directories` 分组的树形列表，显示协议徽标与 `examples.length` 分身数徽标，支持新建/复制/删除路由与目录、搜索与协议筛选。<br>3. **路由与规则编辑主区**：选中 Mock 路由后，顶部展示路由名称、路径 `path`、匹配方式 `match_type`（`exact / template / contains / regex`）、优先级 `priority`、`pre_steps/post_steps` 折叠入口与 **「在 API 调用中调试」** 按钮；主体直接呈现完整 `MockRulesEditor.vue`。 |
| `FR-05` | 「转存到 Mock 服务」核心联动弹窗 | **前置条件**：当前 API 调用 Tab 已获得任意协议响应（HTTP / GraphQL / SSE / WebSocket / gRPC），或已填写有效请求地址。<br>**操作流程**：<br>1. 点击 `ResponseInspectorPane` 顶部或操作栏的 **「转存到 Mock 服务」** 按钮打开 `SaveResponseToMockModal`。<br>2. **载荷转换选项**：默认「原样响应（Raw）」，可一键切换/触发 **「智能模板化（Templatize）」** 调用 `matcher_templatize` 并在预览框中微调；非 JSON 响应或空响应体时禁用 Templatize 并给出清晰说明。<br>3. **路由定位与冲突处理**：自动从请求 URL 提取路径（去掉协议与 Host/Port，如 `http://api.example.com/v1/users?page=1` → `/v1/users`），自动匹配 `project.apis` 中同协议、同 Method（HTTP/SSE 按 Method，GQL/WS/gRPC 按协议规则）且路径一致的路由；若命中则默认选中「追加为该路由的新分身」，否则默认「创建新 Mock 路由」并允许用户手动改选已有路由或修改目标路径/`match_type`。<br>4. **协议字段映射**：<br>   - HTTP/GraphQL/gRPC：捕获状态码（gRPC 默认 `200`）、过滤逐跳头（`content-length`、`transfer-encoding`、`connection`）后的响应头、响应体；<br>   - SSE：将已接收 `sseEvents` 映射为 `ExampleStub.sse_events`；<br>   - WebSocket：将近期接收文本/二进制帧映射为 `ExampleStub.ws_rules.on_connect` 或首条 `on_message` 回复。<br>5. **分身命名与默认标志**：自动生成唯一分身名（重名时自动追加序号），支持勾选「设为默认分身（`is_default`）」。<br>6. **落盘与热更新**：确认后通过 `workspace.upsertApi` + `workspace.saveActiveWorkspace()` 原子写入 `apis/`，若 Mock 服务运行中则自动热重载；保存成功 Toast 内提供 **「前往 Mock 服务查看」** 一键跳转并选中该路由与新建分身。 |
| `FR-06` | 反向联动与全局入口对齐 | 1. **Mock 服务 → API 调用**：在「Mock 服务」路由栏或分身栏点击 **「在 API 调用中调试」**，自动切到 `api_caller` 模块并打开一个预填好 `http://127.0.0.1:{port}{api.path}`（WS 为 `ws://`）、协议、Method，以及所选分身中 `match_query` / `match_headers` / `match_body` 示例值的调试 Tab（不覆盖已保存请求）。<br>2. **顶栏 `TopWorkbenchBar`**：保留轻量 Mock 运行灯、`:port` 与快速启停/跳转「Mock 服务」入口，让用户在「API 调用」页也能一眼看到本地 Mock 是否在线。<br>3. **实时流量抽屉 `LiveTrafficDrawer`**：保留“存为录制 Stub”与“在工作台中打开”能力，后者统一跳转至 `mock_service` 模块并选中对应路由；同时新增“复制到 API 调用重放”快捷按钮（可在 `api_caller` 打开请求重放）。<br>4. **命令面板 `CommandPaletteModal`**：分组展示 `API 请求`（跳 `api_caller`）与 `Mock 路由`（跳 `mock_service`），并支持切换两大模块。 |
| `FR-07` | 存量工作区兼容与导入目标明确 | 1. 打开只含 `apis/`、不含 `requests/` 的既有工作区时，`requests` 正常为空集加载，不报错、不生成脏文件；`apis/` 全部呈现于「Mock 服务」。<br>2. 「API 调用」空状态提供 **「新建请求」**、**「快捷请求」** 与可选的 **「从现有 Mock 路由复制生成 API 集合」** 按钮（一次性显式复制为 `SavedRequestSpec`，用户确认后写入 `requests/`，不影响 `apis/`）。<br>3. `ImportExportModal` 导入流程保持消费 `workspace_import_content`（不改动 `simmock-core`）：默认导入为「Mock 路由」；若选择「同时导入为 API 请求集合」或「仅导入为 API 请求集合」，则在界面明确告知“当前基于 Mock 契约映射生成初始请求（不含外部域名与未入 Mock 的请求头/请求体）”（若需无损 Postman/cURL 请求导入，需待评审确认是否在桌面端补充独立请求解析器，见 9.3 节）。 |
| `FR-08` | 独立脏状态与外部热重载冲突保护 | `workspace` Store 拆分独立脏标记：`apisDirty`（`project.apis` / `environments` / `bank` / `scenarios` / `load_plans`）与 `requestsDirty`（`requests` / `request_directories`）。`statusBar` 显示合并未保存状态；当 `watcher.rs` 上报外部变更且存在对应未保存草稿时，仅针对冲突域弹出不丢稿冲突确认，互不误伤。 |
| `FR-09` | 双语文案与用户手册同步 | 完整补齐 `zh-CN.ts` 与 `en-US.ts` 所有新模块、弹窗、提示与错误文案；同步更新 `simmock-desktop/docs/USER_MANUAL.md` 中的工作区目录结构说明与「API 调用 / Mock 服务」使用指南。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **左侧导航栏（`ActivityRail`）**：固定 52px 宽，顺序为：`API 调用`、`Mock 服务`、`场景`、`压测`、`数据银行`、`同步`；底部保留侧栏折叠、主题、语言与设置。
- **默认值与快捷键**：
  - 打开应用或切换工作区后，默认处于 `api_caller` 视图（若用户未手动切模块）；
  - `Cmd/Ctrl+S` 在 `api_caller` 中保存当前工作区的请求集合（若存在 `apisDirty` 亦提供显式保存或统一工作区保存入口），在 `mock_service` 中保存 `project`（触发 Mock 热更新）；
  - `Cmd/Ctrl+Enter` 发送当前请求；`Cmd/Ctrl+K` 打开命令面板；`Cmd/Ctrl+J` 开关底部实时流量抽屉；`Cmd/Ctrl+W` 关闭当前 Tab。
- **纯文本工作区落盘对应关系**：
  - 请求集合目录：`requests/collection.json`（存放 `{ "directories": [...] }`）与 `requests/<sanitized_dir>/<slug>.req.json`（每条 `SavedRequestSpec` 一个文件，按确定性键排序格式化 JSON，便于 Git diff）；
  - Mock 服务路由：继续沿用 `apis/<sanitized_dir>/<slug>.api.json` 与 `<slug>.stubs/*`。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期零改动，`simmock-server` 保持既有功能与协议不变。

### 4.3 CLI 行为规格（`simmock-cli`）
- 本期零改动。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- **零改动**：不修改任何 `simmock-core` crate、`schemas/simmock-project.schema.json`、`contracts.ts` 或 `golden_tests/`。
- **同步与 Canonical Hash 影响**：`requests/` 仅保存在桌面端工作区目录下，不改变 `SimMockProjectEnvelope` 结构，因此不影响 Canonical Hash 计算与 `simmock-server` 三路同步逻辑。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯文本目录结构**：
  ```text
  <workspace-root>/
  ├── simmock.project.json          # Mock 服务及项目元信息（既有）
  ├── apis/                         # Mock 服务路由与分身模板（既有）
  ├── requests/                     # 【新增】API 调用独立请求集合
  │   ├── collection.json           # 请求目录树元数据 { "directories": [...] }
  │   └── <dir>/<slug>.req.json     # 单条 SavedRequestSpec（确定性 Pretty JSON）
  ├── environments/                 # 双轨环境变量（既有）
  ├── bank/                         # 数据银行（既有）
  ├── scenarios/                    # 场景（既有）
  └── load_plans/                   # 压测计划（既有）
  ```
- **单文件模式兼容**：当打开单个 `simmock.project.json` 兼容布局工作区时，仍允许读取与保存同目录下的 `requests/`，或若目录不可写则给出清晰双语提示。
- **Rust 宿主结构与 IPC 扩展（`src-tauri/src/`）**：
  - `workspace_store.rs`：新增 `SavedRequestSpec`、`RequestKvItem`、`RequestBodyMode`、`RequestCollectionManifest`；扩展 `WorkspaceLoadResult` 与 `WorkspaceSnapshot`，增加 `#[serde(default)] pub requests: Vec<SavedRequestSpec>` 与 `#[serde(default)] pub request_directories: Vec<String>`；
  - `commands.rs` / `host_runtime.rs`：新增 IPC 命令 `workspace_save_requests(workspace_id, requests, request_directories) -> WorkspaceSnapshot`（执行 Secret 门禁校验、原子写 `requests/`、`SelfWriteTracker` 标记与搜索索引更新，**不重建运行中的 Mock 路由**）；既有 `workspace_save` 保留当前项目契约并保留内存中最新加载的 `requests` 视图不被清空；
  - `runtime_db.rs`：搜索索引 `rebuild_search_index` 增加 `entity_kind = "request"` 索引记录（索引 `name / url / method / protocol / directory_path`）；
  - `watcher.rs`：监听 `requests/` 下的 `.req.json` 与 `collection.json` 变更（忽略 `.simmock.tmp`、`.DS_Store`），触发 `"workspace:changed"` 事件。
- **OS 钥匙串与凭据**：`requests/` 严禁存放明文密钥，敏感 Header（`authorization`、`x-api-key`、`x-simmock-token` 等）与密码字段必须通过 `${vars.*}` 引用环境变量或 OS 钥匙串凭据。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期零改动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无未捕获异常） |
| :--- | :--- | :--- |
| **空 URL / 非法 URL 转存** | 调试 URL 为空、仅空白或无法解析出路径 | 若为空或无法解析，弹窗允许用户手动填写目标路径（默认 `/`）并用红色表单校验阻止提交，双语提示明确指引 |
| **非 JSON / 空响应体 Templatize** | 响应体为纯文本、HTML、二进制或为空时点击「Templatize」 | 禁用 Templatize 按钮或提示“仅 JSON 响应体支持智能模板化，当前将按原样保存”，同时允许正常按原样转存 |
| **Mock 路由与分身重名** | 追加分身时已有同名 Stub，或新建路由时同 `protocol:METHOD:path` 已存在 | 若目标同键路由已存在，自动提示并允许切换为「追加为该路由分身」或修改路径；分身重名时自动附加递增后缀（如 `Recorded 2`）避免静默覆盖 |
| **Secret 明文写入 `requests/`** | 在请求头 `Authorization: Bearer real-secret` 或 URL/Body 中包含 `smp_` Token / 私钥片段并点击保存 | 宿主拦截写入并返回 `desktop.request_secret_plaintext_forbidden` 双语错误，提示改用 `${vars.TOKEN}` 等变量占位符，前端保留当前表单草稿不丢稿 |
| **单个 `.req.json` 损坏** | 外部 `git pull` 或手动编辑破坏了某条 `.req.json` | 单文件故障隔离：`WorkspaceLoadResult.parse_errors` 记录精确相对路径与双语诊断，其余健康请求、`apis/` 与 Mock 服务正常加载运行 |
| **Mock 服务未启动时转存** | Mock 服务处于停止状态，用户点击「转存到 Mock 服务」 | 允许正常转存写入 `apis/`，弹窗或 Toast 提示“已存入 Mock 服务（当前服务未启动）”，并在跳转「Mock 服务」后可直接点击启动 |
| **未打开工作区时的快捷请求** | 用户未打开任何工作区，直接用 `quick_request` 调试并点击「保存」或「转存到 Mock 服务」 | 引导用户先「打开目录」或「新建工作区」，打开/创建后无缝保留当前调试 Tab 草稿完成保存或转存 |
| **浏览器预览降级模式** | 在纯 `npm run dev`（非 Tauri）环境中预览或跑前端单测 | `hostClient.ts` 的内存降级适配器同步支持 `requests`、`request_directories` 与 `workspace_save_requests`，保证预览与测试完整运行 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：
  - `workspace_store.rs` 对 `requests/` 的读写复用与 `simmock-protocol` 同等级别的明文 Secret 扫描规则（检查敏感 Header 名/子串、`smp_` 前缀 Token、非模板化高危凭据模式，合法 `${vars.*}` 与 `{{...}}` 模板占位符放行），拒绝落盘并在测试中强制覆盖；
  - 前端 `localStorage` 仅持久化非敏感 UI 偏好（当前模块、侧栏宽度、主题、语言），绝不缓存请求 Header/Body 或 Token 明文。
- **路径安全**：`requests/` 的一切读写经过 `validate_relative_path` 与 `resolve_safe_workspace_path` 校验，严格拒绝 `..` 路径穿越、反斜杠、盘符前缀与目录符号链接逃逸。
- **XSS 与模板注入防护**：响应体、请求预览与错误文本继续使用纯文本或只读编辑器渲染，严禁 `v-html`。
- **出站与防自循环策略**：继续沿用 `DesktopLocalPolicy`，放行「API 调用」向本地 Mock 端口的调试请求，仅拦截 Mock 透传代理打回自身的递归环路。
- **性能与资源护栏**：
  - 保存 `requests/` 走独立 `workspace_save_requests` 通道，不重建 Mock 路由器、不触发压测或流量重置；
  - 请求搜索沿用 `150ms` 防抖；SSE/WS 与流量流保持 `500` 条有界缓冲；
  - 分离大组件（`ApiCallerWorkbenchPane` 与 `MockServiceWorkbenchPane`）并按模块懒切换或独立状态缓存，避免反复挂载 Monaco 造成内存膨胀。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：**`T2`**（涉及桌面端工作区纯文本存储与原子写盘、Secret 安全硬门禁、跨模块协议字段映射与本地 Mock 热重载联动）。
- **Golden Tests 增量用例**：本期零改动 `simmock-core`，不修改既有 `golden_tests/` 断言。
- **端到端验收清单**：
  - [ ] **Rust 宿主与存储实测**：`SavedRequestSpec` 原子读写、增量清理、坏文件故障隔离、Secret 明文硬拦截、路径穿越/symlink 拒绝、`workspace_save_requests` 不触发 Mock 重载、`runtime_db` 搜索索引均通过 `cargo test` 与 `cargo clippy --all-targets -- -D warnings`
  - [ ] **前端类型与构建**：`./node_modules/.bin/vue-tsc --noEmit` 与 `npm run build` 全绿通过
  - [ ] **前端单元测试（Vitest）**：`requests` Store 脏状态隔离、转存载荷映射（HTTP/GQL/SSE/WS/gRPC + `templatize`）、Mock→API 调试 Tab 水合、存量 `apis/` 兼容与内存降级适配器测试全绿通过
  - [ ] **核心主流程端到端实测**：
    - 启动桌面端默认进入「API 调用」，新建并保存多条请求到 `requests/`，重启/重载后完整恢复；
    - 发起 HTTP/GraphQL 真实请求，点击「转存到 Mock 服务」，分别以「原样」和「Templatize」写入 `apis/`，验证本地运行中的 Mock 服务立即命中新规则；
    - 切入「Mock 服务」管理启停、端口、透传代理与分身编辑，并点击「在 API 调用中调试」打通闭环
  - [ ] **边界与异常场景实测**：Secret 拦截弹窗、非 JSON 禁 Templatize、重名路由/分身处理、单 `.req.json` 损坏隔离、外部磁盘修改冲突横幅均实测通过
  - [ ] **文档同步**：`simmock-desktop/docs/USER_MANUAL.md` 已同步更新

---

## 9. 依赖、风险与分阶段交付计划

### 9.1 分阶段交付路线（一步一步推进）

1. **阶段 1：桌面端存储底座与状态层（`src-tauri` + `hostClient` + `requests` Store）**
   - 实现 `requests/` 纯文本读写、Secret 硬拦截、单文件故障隔离、Watcher 监听、SQLite 搜索索引与 `workspace_save_requests` IPC；
   - 更新前端 `types/host.ts`、`services/hostClient.ts`（含浏览器降级适配器）及独立 `stores/requests.ts` 与 `workspace` 脏状态拆分。
   - **阶段验收**：`cargo test`、`cargo clippy`、`vitest` Store 单测全绿。
2. **阶段 2：左侧导航重构与两大独立工作台（`API 调用` + `Mock 服务`）**
   - 升级 `ActivityRail.vue`（6 模块）与 `App.vue` 路由切换；
   - 落地纯 Postman 式 `RequestCollectionSidebar` + `ApiCallerWorkbenchPane`（去除 `Mock 规则` 与 Mock 元信息条，支持请求完整持久化和「填入本地 Mock 地址」）；
   - 落地独立 `MockServiceWorkbenchPane`（服务控制头 + 全局 `upstream_proxy` + Mock 路由侧边栏 + 路由元信息 + `MockRulesEditor`）。
   - **阶段验收**：`vue-tsc`、`npm run build` 与页面交互单测全绿，两大工作台各自独立闭环可用。
3. **阶段 3：双向按需联动与全仓对齐收口**
   - 实现 `ResponseInspectorPane`「转存到 Mock 服务」按钮与 `SaveResponseToMockModal`（原样 / `matcher_templatize` / 追加或新建路由 / 一键跳转）；
   - 实现「Mock 服务 → 在 API 调用中调试」反向跳转；
   - 对齐 `TopWorkbenchBar`、`LiveTrafficDrawer`、`CommandPaletteModal`、`ImportExportModal` 与 `USER_MANUAL.md`，并完成多轮对抗审计与全量实测。

### 9.2 已知风险与缓解措施
- **风险 1**：既有前端组件（`ApiWorkbenchPane`、`CollectionSidebar`、`LiveTrafficDrawer`、`CommandPaletteModal`）强依赖 `workspace.activeApis` 与 `'collections'` 模块名。
  - **缓解**：阶段 2 先明确拆分 `api_caller`（消费 `requests` Store）与 `mock_service`（消费 `workspace.activeApis`），同步替换所有 `'collections'` 引用并在 `vue-tsc` 下彻底清零遗漏。
- **风险 2**：用户在「API 调用」里修改了未保存请求后，又同时在「Mock 服务」里修改了路由，容易在保存或外部重载时混淆脏状态。
  - **缓解**：从数据结构层拆分 `requestsDirty` 与 `apisDirty`，并让 `workspace_save_requests` 与 `workspace_save` 物理隔离，相互不误清脏状态、不误触发 Mock 热重载。

### 9.3 默认设计裁决（已锁版确认）
以下基础裁决与工程决策已按推荐默认值随本 PRD 锁版，用于阶段 1～阶段 3 分步实施：

#### 基础默认裁决
1. **已有工作区 `apis/` 的归属**：打开现有工作区时，`apis/` 全部归入「Mock 服务」；「API 调用」的 `requests/` 初始为空，并在空状态提供可选的一键 **「从 Mock 路由复制到 API 集合」** 按钮（不自动静默复制，避免生成冗余文件）。
2. **顶栏 Mock 状态保留粒度**：`TopWorkbenchBar` 保留紧凑型 Mock 运行灯 + `:port` + 快捷启停/跳转「Mock 服务」，完整服务参数统一收归「Mock 服务」页。
3. **「转存到 Mock 服务」默认模式**：默认以 **原样响应（Raw）** 预填，同时在弹窗内提供显眼的 **「一键模板化（Templatize）」** 切换与预览。
4. **请求集合存储边界**：`requests/` 作为桌面端纯文本 Git 友好目录存储并启用 Secret 硬拦截；本期暂不改造 `simmock-core` 契约与 `simmock-server` 云端同步。

#### 待确认关键决策（Builder Check 识别）
5. **「API 调用」中的前后置步骤（`pre_steps` / `post_steps`）**：
   - *代码现状*：当前 `host_runtime.rs` 的 5 个 `debug_execute_*` 调试命令均未执行 `pre_steps` / `post_steps`（仅 `ScenarioExecutor` 与 Mock 执行，且仅 `DebugHttpRequest` 评估 `assertions`）。
   - *推荐裁决*：**本期在「API 调用」页先移除未接入执行的 `步骤` 子标签，仅保留 `Params / Headers / Body / 断言`（`断言`对 HTTP 实测生效）**，避免出现点了发送却不生效的“空壳标签”；`pre_steps / post_steps` 留在「Mock 服务」与「场景」模块。若你需要单次请求也真实执行前后置步骤，则单列为后续增强阶段。
6. **「Mock 服务」局域网访问开关（`0.0.0.0` vs `127.0.0.1`）**：
   - *代码现状*：`start_mock_server` 当前写死绑定 `Ipv4Addr::LOCALHOST`（`127.0.0.1`），`RuntimeDb` 无局域网开关配置。
   - *推荐裁决*：**阶段 2 保持绑定 `127.0.0.1`（只提供本地地址复制）**，或明确补充「允许局域网访问（绑定 `0.0.0.0` 并持久化到 `RuntimeDb`）」开关后才展示局域网地址复制，避免复制出外部设备连不上的地址。
7. **导入功能写入「API 调用」集合的深度**：
   - *代码现状*：不改动 `simmock-core` 时，`workspace_import_content` 返回的 `ApiSpec[]` 已剥离 Postman/cURL/HAR 的原始域名与请求 Body/Headers，且合并了同路径请求。
   - *推荐裁决*：**阶段 3 先保持现有导入默认落入「Mock 路由」，同时支持“导入后按有损映射额外复制到 `requests/`（界面明确说明）”；若需要类似 Postman 的无损导入（保留完整 URL/Headers/Body 与同路径多用例），则在阶段 3 之后单列桌面端请求导入器增量。**
