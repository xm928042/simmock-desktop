# 请求调用代码面板与分栏按钮去重 产品需求文档（PRD）

> **功能标识**：`request-code-snippet-panel`  
> **创建日期**：`2026-12-24`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. 桌面端顶部全局栏与 API 请求编辑栏最右侧同时放置了两个完全相同的「左右分屏 / 上下分屏」切换按钮，造成界面冗余与视觉困惑，且顶部栏空间紧张。
  2. API 请求编辑栏中直接平铺的「复制 cURL」按钮不仅占用请求栏宽度、在窄窗下容易被挤压裁切，而且只能 blind-copy 单一条 POSIX `curl` 命令：用户无法预览生成内容、无法切换 Windows CMD / PowerShell / Python / Java / Node.js / Go / Rust 等调用形式，也无法按需调整格式化与超时选项。
- **目标用户与使用场景**：覆盖前后端开发者、测试工程师与联调人员，在 API 调用工作台配置请求参数（甚至尚未发送请求）后，直接在响应折叠面板的「调用代码」页签中预览并复制多语言调用片段，用于本地脚本复现、集成代码参考或跨团队排障分享。
- **核心价值与成功指标**：
  - 消除重复分栏切换按钮，全局仅在 API 请求编辑栏保留唯一入口；
  - 内置 **51 种**跨协议代码生成器（HTTP / GraphQL / SSE 40 种、WebSocket 6 种、gRPC 5 种），100% 覆盖 Postman 代码片段列表（排除 Postman 私有 CLI）并提供多协议超集，支持实时搜索、分组浏览、非密钥环境变量展开与一键复制；
  - **100% 强制执行 Secret 脱敏**，敏感请求头、鉴权凭据与 `${secrets.*}` 占位符在任何语言输出中绝不泄露明文；
  - 请求草稿变更与代码预览毫秒级联动，未发起调试请求时立即可用。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 移除顶部全局栏冗余的分栏切换按钮，仅保留 API 工作台请求栏内唯一入口。
- 移除请求栏内拥挤的「复制 cURL」按钮，清理相关临时状态与未用导入（保留 `httpDebugHelpers.ts` 中既有 `buildDebugCurlCommand` 导出以保证兼容）。
- 在响应检视面板的子页签栏末尾新增独立页签 **「调用代码」**（`code_snippet`），未发送请求时也可切换使用。
- 提供纯 TypeScript 多语言调用代码生成内核 `codeSnippetGen.ts`，覆盖 HTTP / GraphQL / SSE（40 种）、WebSocket（6 种）、gRPC（5 种）共 51 种目标，并支持按当前激活环境与数据银行展开非密钥 `${vars.*}` 变量（受限 3 层递归、防循环引用，密钥始终脱敏）。
- 支持可搜索分组选择器、键盘导航（上下方向键 / Enter / Esc）、生成选项弹层（多行格式化、缩进风格、跟随重定向、包含超时、包含自动请求头、裁剪请求体首尾空白）、自动换行切换、只读 Monaco 语法高亮预览、一键复制与剪贴板降级提示。
- 通过独立 `localStorage` 键 `simmock.codeSnippet.prefs` 仅持久化非敏感 UI 偏好（各协议组上次所选目标、生成选项、换行偏好）。

### 2.2 明确非目标（Non-Goals）
- 本期不修改 `simmock-core` 或 `simmock-server` 协议、API 与数据库表结构。
- 本期不改动 `LiveTrafficDrawer.vue` 中既有的单条流量复制 cURL 按钮。
- 本期不改动 `simmock.workbench.prefs` 键集合，确保既有偏好存储测试零漂移。
- 本期不提供第三方插件式代码模板上传或 JS 沙箱自定义脚本生成器（严守零 JS 沙箱红线）。
- 本期不提供「关闭密钥脱敏」开关，脱敏保护始终强制生效。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为开发者，我希望在界面上只看到一个清晰的「上下分屏 / 左右分屏」切换按钮，避免误触与视觉干扰。
- 作为联调人员，我希望在响应面板的「调用代码」页签中随时预览当前请求对应的 cURL（Bash / CMD / PowerShell）、Python、Java、JavaScript、Node.js、TypeScript、Go、Rust、PHP、C#、Kotlin、Swift 等 40 余种调用代码，并通过关键字快速检索。
- 作为多协议测试人员，我希望在切换 HTTP / GraphQL / SSE、WebSocket、gRPC 标签页时自动展示对应协议的代码生成器，并分别记忆上次选择的语言客户端。
- 作为注重安全的团队成员，我希望复制生成的任意语言代码都不会泄露 `${secrets.*}` 或疑似明文 Token / API Key / 密码。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["用户点击响应面板「调用代码」页签"] --> B["读取当前 TabDebugState 与协议组"]
    B --> C["读取该协议组上次所选目标与生成选项"]
    C --> D["normalizeSnippetRequest 标准化 URL / 路径参数 / Query / Headers / Body"]
    D --> E["强制脱敏敏感头、鉴权凭据与 gRPC Metadata"]
    E --> F{"目标生成器执行"}
    F -->|"正常"| G["Monaco 只读语法高亮渲染 + 提示徽标"]
    F -->|"空 URL"| H["使用协议占位地址渲染 + 显示温和提示徽标"]
    G --> I["用户点击复制"]
    H --> I
    I --> J{"剪贴板写入结果"}
    J -->|"成功"| K["显示已复制反馈 1.8 秒"]
    J -->|"失败"| L["展示手动全选复制降级提示条"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 分栏按钮去重 | 移除 `TopWorkbenchBar.vue` 右侧 `toggleSplitDirection()` 按钮及冗余图标导入；仅保留 `ApiWorkbenchPane.vue` 请求栏最右一处。 |
| `FR-02` | 移除请求栏 cURL 按钮 | 从 `ApiWorkbenchPane.vue` 请求栏删除 `copy-curl-btn` 及仅服务于该按钮的状态与函数，保留 `httpDebugHelpers.ts` 既有导出。 |
| `FR-03` | 响应面板「调用代码」页签 | 在 `DebugResponseTab` 中新增 `'code_snippet'`；在 `ResponseInspectorPane.vue` 子页签栏末尾新增按钮（`data-testid="response-tab-code-snippet"`）。在 `!hasAnyResponse` 空态下，切换到 `code_snippet` 页签仍正常展示代码面板。 |
| `FR-04` | 请求标准化 IR | 复用 `applyQueryParamsToUrl`、`defaultContentTypeForBodyMode`、`detectSuspectedPlaintextSecret`。空 URL 按协议回退占位地址并设置 `warningKey = 'api.codeSnippetEmptyUrlHint'`；替换启用的 `pathParams`（`:key` / `{key}`，`encodeURIComponent`）；合并启用 Query 参数与 `api_key`（query 位置）；GraphQL 固定为 `POST` + JSON `{ query, variables?, operationName? }`；HTTP / SSE 完整支持 `none` / `json` / `text` / `xml` / `html` / `javascript` / `raw` / `urlencoded` / `multipart` / `binary`。 |
| `FR-05` | 44 种多协议代码生成器 | HTTP / GraphQL / SSE（33 种）：cURL (Bash/CMD/PowerShell)、HTTPie、Wget、PowerShell Invoke-RestMethod、Python (requests/httpx/http.client)、Java (OkHttp/HttpClient/Unirest)、JavaScript (Fetch/XMLHttpRequest)、Node.js (Fetch/Axios/http+https)、TypeScript (Fetch)、Go (net/http)、Rust (reqwest)、PHP (cURL/Guzzle)、C# (HttpClient/RestSharp)、Kotlin (OkHttp)、Swift (URLSession)、Objective-C (NSURLSession)、Ruby (Net::HTTP)、Dart (http/Dio)、C (libcurl)、R (httr)、HTTP Raw。WebSocket（6 种）：websocat、JavaScript WebSocket、Node.js ws、Python websockets、Go gorilla/websocket、Java java.net.http.WebSocket。gRPC（5 种）：grpcurl、Go google.golang.org/grpc、Python grpcio、Node.js @grpc/grpc-js、Java grpc-java。 |
| `FR-06` | 可搜索分组选择器 | 点击语言选择按钮展开浮层，支持实时大小写不敏感检索（语言名、库名、关键字）、按语言分组显示、显示匹配数量/总数、支持方向键上下切换、Enter 选中、Esc 与外部点击关闭。 |
| `FR-07` | 生成选项与预览控制 | 工具栏右侧提供设置弹层：多行格式化（默认开）、缩进（`2 空格` 默认 / `4 空格` / `Tab`）、跟随重定向（默认跟随请求设置或开启）、包含超时（默认开）、包含自动请求头（默认开）、裁剪请求体首尾空白（默认开），并提供「恢复默认」。同时支持自动换行切换与只读 Monaco 高亮预览。 |
| `FR-08` | 复制与降级处理 | 一键复制调用 `navigator.clipboard.writeText`，成功展示 `1.8s` 勾号反馈；若剪贴板写入抛错或不可用，展示可手动全选复制的只读输入框提示条。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **入口位置**：中央 API 工作台 → 响应检视面板（可折叠） → 子页签栏最右 `调用代码` 页签。
- **工具栏布局**：左侧为当前目标语言分组下拉按钮；右侧依次为脱敏提示徽标（按需）、空地址提示徽标（按需）、生成设置按钮、自动换行开关、一键复制按钮。
- **偏好持久化**：使用 `localStorage` 独立键 `simmock.codeSnippet.prefs` 持久化非敏感 UI 选项，不写入工作区纯文本目录。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期不涉及服务端改动。

### 4.3 CLI 行为规格（`simmock-cli`）
- 本期不涉及 CLI 改动。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 本期无变更（不改变项目契约、`contracts.ts`、`schemas/simmock-project.schema.json` 或 Canonical Hash）。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- 新增工具模块：
  - `frontend/src/utils/codeSnippetGen.ts`（纯函数、无 Tauri 依赖、可在 Node 单测环境直接运行）
  - `frontend/src/utils/codeSnippetPrefs.ts`（仅读写 `simmock.codeSnippet.prefs`）
- 新增组件：`frontend/src/components/api/CodeSnippetPane.vue`
- 修改文件：`TopWorkbenchBar.vue`、`ApiWorkbenchPane.vue`、`ResponseInspectorPane.vue`、`stores/debug.ts`、`i18n/zh-CN.ts`、`i18n/en-US.ts`、`docs/USER_MANUAL.md`、`package.json`
- 纯文本工作区目录、SQLite (WAL) 表与 OS 钥匙串：无变更。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期无变更。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无异常逃逸） |
| :--- | :--- | :--- |
| **空 URL** | 新建请求未填地址 | 使用协议合理占位地址渲染，并在工具栏显示温和提示徽标 `api.codeSnippetEmptyUrlHint`（不阻塞复制与切换）。 |
| **特殊字符转义** | 单引号、双引号、反斜杠、换行、中文出现在 URL / Header / Body | 各语言使用对应安全转义器（POSIX 单引号转义、CMD 双引号转义、PowerShell 单引号/反引号转义、JSON/字符串转义），确保代码合法可用。 |
| **非法 GraphQL 变量** | `graphqlVariables` 非合法 JSON | 忽略空串；非法 JSON 时安全保留为原始字符串字段或跳过解析异常，不抛错。 |
| **偏好存储损坏 / 不可用** | `localStorage` 不存在、JSON 损坏、存储了未知目标 ID | 静默降级至默认配置与协议组默认目标（`curl_bash` / `ws_websocat` / `grpc_grpcurl`）。 |
| **剪贴板拒绝访问** | 无权限或非安全上下文 | 不抛出未捕获异常，展示带只读文本框的手动复制降级提示条。 |
| **搜索无匹配** | 输入不存在的语言关键字 | 分组下拉面板展示空态提示 `codeSnippet.noMatches`，按 Enter 不误改当前目标。 |
| **敏感凭据** | `${secrets.KEY}`、`sk-...`、`smp_...`、JWT、敏感长串 | 强制替换为 `${SECRET_VALUE}`，置 `hasMaskedSecrets = true`，工具栏展示脱敏徽标提示。 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：对所有匹配 `/authorization|cookie|api[-_]?key|token|secret/i` 的请求头与 gRPC metadata 值、`auth.token`、`auth.password`、`auth.api_key_value` 以及 Query 位置的 `api_key`，只要包含 `${secrets.` 或触发 `detectSuspectedPlaintextSecret`，一律强制替换为 `${SECRET_VALUE}`。该脱敏逻辑**不可关闭**。
- **零 JS 沙箱 / 零 XSS**：代码生成纯字符串拼接，不使用 `eval`、`new Function` 或 `v-html`；仅通过只读 Monaco 组件展示。
- **命名与卫生规范**：所有新增路径、代码、注释与示例 URL 均不含数字版本后缀；`zh-CN.ts` 与 `en-US.ts` 键名及占位符严格对称且不含尖括号类标签文本。
- **性能约束**：44 个生成器均为 O(请求体长度) 同步纯函数，仅在用户停留在 `code_snippet` 页签且草稿/选项变化时计算当前选中的一个目标，避免切 Tab 卡顿。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T1`（UI 组件逻辑与纯函数代码生成器，不涉及判定层、网络策略或 DDL）。
- **自动化单元测试**（`frontend/scripts/code-snippet-gen.test.mts`）：
  - [ ] 全部 44 个目标（33 HTTP + 6 WS + 5 gRPC）生成非空且包含预期调用结构的代码
  - [ ] 协议映射、分组过滤与大小写不敏感关键字检索通过
  - [ ] HTTP 全部请求体模式（`none`/`json`/`text`/`xml`/`urlencoded`/`multipart`/`binary`）生成正确
  - [ ] 全 Auth 模式与敏感头 / gRPC metadata / `${secrets.*}` / JWT / `sk-` 明文强制脱敏，零原文泄露
  - [ ] Path 参数替换、Query 合并、特殊字符（引号、反斜杠、换行、中文）转义通过
  - [ ] GraphQL、SSE（含 cURL `-N`）、WebSocket、gRPC 生成正确
  - [ ] 全部生成选项（`multiline`、`indent`、`followRedirects`、`includeTimeout`、`includeAutoHeaders`、`trimBody`）生效
  - [ ] 空 URL 占位降级与 `warningKey` 返回正确
  - [ ] `codeSnippetPrefs` 读写、损坏 JSON 兜底及非法 target ID 回退通过
- **端到端验收清单**：
  - [ ] 顶部全局栏不再显示重复的分栏切换按钮，请求栏分栏按钮正常工作
  - [ ] 请求栏不再显示拥挤的「复制 cURL」按钮，响应面板「调用代码」页签未发送请求时立即可用
  - [ ] `npm test`、`vue-tsc --noEmit` 与 `npm run build` 全部通过
  - [ ] `workbench-hygiene.test.mts` 与既有全部回归测试通过
  - [ ] `docs/USER_MANUAL.md` 已同步更新

---

## 9. 依赖、风险与拓扑交付计划

- **交付顺序（单仓 `simmock-desktop`）**：
  1. 编写锁版 PRD（本文档）；
  2. 实现 `codeSnippetGen.ts` 与 `codeSnippetPrefs.ts`；
  3. 清理 `TopWorkbenchBar.vue` 与 `ApiWorkbenchPane.vue`，扩展 `stores/debug.ts`，新增 `CodeSnippetPane.vue` 并接入 `ResponseInspectorPane.vue`；
  4. 同步 `zh-CN.ts` / `en-US.ts` 与 `docs/USER_MANUAL.md`；
  5. 新增 `code-snippet-gen.test.mts` 并接入 `package.json`；
  6. 执行全量测试、类型检查、构建与 T1 独立对抗复查。
- **已知风险与缓解措施**：
  - Monaco 切换 `monacoLanguage` 若遇到不支持的语言 ID 会回退纯文本：全部 44 目标均严格映射到 `monaco-editor@0.52.2` 内置语言 ID（`shell`、`bat`、`powershell`、`python`、`java`、`javascript`、`typescript`、`go`、`rust`、`php`、`csharp`、`kotlin`、`swift`、`objective-c`、`ruby`、`dart`、`c`、`r`、`plaintext`）。
  - `ResponseInspectorPane.vue` 响应头/子页签较多时窄屏拥挤：保持简洁标签文案「调用代码」/ `Code`，并确认 `.sm-subtabs` 支持横向滚动不溢出。
- **待决问题（Open Questions）**：无。
