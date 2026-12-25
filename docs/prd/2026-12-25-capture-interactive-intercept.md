# 接口抓包 Fiddler 式「拦截发送 / 拦截接收」交互式改包放行 产品需求文档（PRD）

> **功能标识**：`capture-interactive-intercept`  
> **创建日期**：`2026-12-25`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（零修改 `simmock-core` 与 `simmock-server`）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md) · [2026-12-25-http-https-traffic-capture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/docs/prd/2026-12-25-http-https-traffic-capture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. 现有抓包虽已实现底层的请求/响应断点挂起与放行引擎，但工具栏仅暴露单一「断点」总开关且默认无任何规则，用户打开开关后**不会拦截任何流量**且无任何提示，导致难以获得 Fiddler 式的开箱即用体验；
  2. 缺少**独立的「拦截发送」与「拦截接收」开关**，且缺乏「默认全局拦截 + 随时切换为名单/单接口拦截」的灵活范围控制；
  3. 请求或响应被挂起等待人工修改期间，**主流量列表中不可见挂起状态行**，用户若切看其他已完成记录，也**没有入口再回到挂起修改面板**（误点工具栏「断点」反而会直接关闭拦截并原样放行）；
  4. 现有断点编辑面板仅提供原始 URL 字符串、手写 JSON 格式的 Headers 文本框和纯文本 Body，**无法像调试器一样在可视化 Query / Form / Headers 键值对表格中直接改参数后放行**，用户往往只能看到已完结记录上的「编辑重放」。
- **目标用户与使用场景**：使用桌面端抓包调试浏览器（Chrome 等）、桌面应用或移动端接口的前后端研发与测试工程师；用于在请求发往服务器前实时篡改参数验证业务边界，或在服务器响应返回客户端前实时篡改状态码/响应体模拟异常分支。
- **核心价值与成功指标**：
  - 零规则默认全局模式下，点亮「拦截发送」或「拦截接收」后 **100%** 命中并挂起对应方向流量；
  - 挂起期间主列表实时置顶显示「待放行」行，点击任意位置即可切回编辑面板；
  - 单接口一键勾选「拦截发送 / 拦截接收」**无需弹窗**即刻生效并自动切为名单模式；
  - 支持 Query KV 表、Form-urlencoded KV 表、Headers KV 表（双向同步 JSON 视图）、JSON 格式化及 `Cmd/Ctrl + Enter` 快捷放行，全程零 JS 沙箱、零 Secret 泄露。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- `FR-01` 发送前 / 接收后双独立拦截开关（`intercept_request_enabled` / `intercept_response_enabled`），支持同时开启实现同一请求两阶段连续拦截；
- `FR-02` 兼容「全局拦截（默认 `all`）」与「名单拦截（`rules_only`）」双范围模式，并提供「全局拦截时跳过静态资源（图片/CSS/字体等）」可选开关（默认关闭以与 Fiddler 行为一致）；
- `FR-03` 单接口免弹窗一键拦截入口（检视器顶部栏 + 流量行右键），自动生成精确匹配规则并切换为名单模式；
- `FR-04` 流量列表置顶实时挂起行 + 工具栏专属「待放行 (N)」聚焦按钮，避免切行迷路与误关总开关；
- `FR-05` 交互式改包编辑面板升级：可视化 Query 参数 KV 表、Form 表单 KV 表、Headers KV 表（含 JSON 视图双向切换）、Body JSON 格式化、响应状态码快捷预设及 `Cmd/Ctrl + Enter` 快捷放行；
- `FR-06` 宿主配置与 IPC 扩展（`capture_set_intercept_modes`）、全栈中英文 i18n 100% 键对称与用户手册同步。

### 2.2 明确非目标（Non-Goals）
- 不修改 `simmock-core` 或 `simmock-server` 代码与数据库契约；
- 不引入任何 JS 脚本沙箱（禁止 `pm.*`、`eval`、`new Function`）；
- 不在 SQLite 中落盘未完结的半成品挂起行（挂起行仅存在于内存实时队列并通过事件合成展示，放行/中止后才落库最终记录）；
- 不变更既有 `simmock-root-ca` 证书管理与系统代理接管机制。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为前端/测试工程师，我希望打开「拦截发送」开关后，Chrome 点击接口发给服务器前立即挂起，并在可视化 Query/Form/Headers/Body 表格中直接修改参数后按 `Cmd/Ctrl + Enter` 放行发给服务器。
- 作为测试工程师，我希望打开「拦截接收」开关后，服务器返回数据到本机、尚未交付 Chrome 前立即挂起，我可以直接把状态码改成 `500` 或修改 JSON 字段再放行返回给浏览器。
- 作为高频联调开发者，我希望既能默认全局拦截，也能在抓包列表中右键某一条接口直接勾选「拦截此接口发送 / 接收」，自动切到名单模式精准只拦这一个接口，不被无关埋点与静态请求打扰。
- 作为排障人员，我希望在挂起期间点别的已完成请求对照字段后，能从列表顶部置顶的挂起行或工具栏「待放行 (N)」按钮一键切回修改面板。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["客户端发起 HTTP/HTTPS 请求"] --> B{"拦截发送开启?"}
    B -->|"否"| F["转发至上游服务器"]
    B -->|"是"| C{"scope 判定"}
    C -->|"all (全局默认)"| C1{"开启跳过静态资源且命中扩展名?"}
    C1 -->|"是"| F
    C1 -->|"否"| D["优先命中具名规则，否则合成全局发送规则"]
    C -->|"rules_only (名单)"| C2{"命中已启用请求规则?"}
    C2 -->|"否"| F
    C2 -->|"是"| D
    D --> E["挂起并推送 capture://intercept-pending -> 列表置顶显示 + 右侧自动打开编辑面板"]
    E -->|"修改并放行 (Execute)"| E1["更新 scheme/URL/Query/Headers/Body + 重算 Content-Length"]
    E -->|"原样放行 (Skip) / 超时"| F
    E -->|"伪造响应 (MockReply)"| J["直接返回伪造响应给客户端"]
    E -->|"中止连接 (Abort)"| K["断开并返回 502 语义错误记录"]
    E1 --> F
    F --> G{"拦截接收开启?"}
    G -->|"否"| I["回写客户端并落库 SQLite"]
    G -->|"是"| H{"scope 判定 + 状态过滤"}
    H -->|"未命中"| I
    H -->|"命中"| H1["解压明文挂起 -> 列表置顶 + 右侧自动切入接收编辑面板"]
    H1 -->|"修改并放行 (Execute)"| H2["更新状态码/原因/Headers/Body + 剥离过期编码头并重算长度"]
    H1 -->|"原样放行 (Skip) / 超时"| I
    H1 -->|"中止连接 (Abort)"| K
    H2 --> I
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 双独立拦截开关 | 将原单一 `enabled` 原子开关升级为 `intercept_request_enabled` 与 `intercept_response_enabled`；关闭单方向仅从 `pending` 队列释放并 `Skip` 该方向的挂起项，不影响另一方向；兼容保留 `breakpoints_enabled = intercept_request_enabled \|\| intercept_response_enabled`。 |
| `FR-02` | 全局 / 名单双范围模式 | 新增 `BreakpointScope` 枚举（`all` 默认 / `rules_only`）。`all` 模式下零规则即可拦截对应方向全部流量（若同时命中用户具名规则则显示真实规则名，否则显示 `__global_request__` / `__global_response__` 双语「全局拦截」）；可选 `breakpoint_skip_static_assets`（默认 `false`）开启后跳过 `.png/.jpg/.jpeg/.gif/.webp/.svg/.ico/.css/.woff/.woff2/.ttf/.eot/.otf/.mp4/.webm/.mp3/.map` 等静态资源。 |
| `FR-03` | 单接口一键拦截 | 检视器 `insp-actions` 与行右键均提供「拦截发送」「拦截接收」（右键另含「双向拦截此接口」）。点击免弹窗生成或更新精确匹配规则（`${scheme}://${authority}${path}*`，限定 `methods: [entry.method]`），自动切为 `rules_only` 并开启对应方向开关；两方向均关闭时自动删除该规则。 |
| `FR-04` | 置顶挂起行与切回聚焦 | 流量表头下方、虚拟列表上方实时渲染 `capture.pendingIntercepts` 挂起行（醒目琥珀高亮，展示阶段、方法、待放行状态、Host、Path+Query、倒计时），点击立即聚焦对应项并打开编辑面板；工具栏提供「待放行 (N)」按钮用于随时切回面板而不影响开关状态。监听 `intercept_id` 集合变化，支持同一请求发送放行后立即进入接收编辑面板。 |
| `FR-05` | 可视化改包编辑面板 | 请求阶段提供 `Query 参数` KV 表（与 URL 双向同步）、`消息体 (Body)`（`POST`/`PUT`/`PATCH` 默认选中；`x-www-form-urlencoded` 支持表单 KV 与原始文本双向切换；保留 JSON 格式化）、`请求头 (Headers)` KV 表（支持一键切 JSON 视图双向同步）；响应阶段提供状态码快捷预设（`200`/`400`/`401`/`403`/`404`/`500`）、Reason、`响应体 (Body)`、`响应头 (Headers)` KV 表与 JSON 视图切换；支持 `Cmd/Ctrl + Enter` 快捷放行。 |
| `FR-06` | 名单空态提示与规则弹窗同步 | 在 `rules_only` 模式下点亮「拦截发送」或「拦截接收」但对应方向无启用规则时，弹出警告提示引导右键加入接口或切回全局拦截；`CaptureBreakpointRulesModal.vue` 顶部展示当前范围状态并支持一键切换；`SettingsModal.vue` 增加默认拦截范围与跳过静态资源选项。 |

### 4.1 桌面端交互规格（`simmock-desktop`）
- **顶部工具栏**：独立「拦截发送」「拦截接收」开关芯片 + `SmSelect` 范围选择器（`全局拦截` / `名单拦截 (N)`）+ 「名单规则」按钮（带启用角标）+ 动态「待放行 (N)」聚焦按钮 + 动态「全部放行 (N)」按钮。
- **流量列表**：置顶实时挂起行（`data-testid="capture-pending-row"`）；存在挂起项时隐藏空态新手引导与「无匹配记录」占位；已完成行展示单接口名单徽标（`拦发` / `拦收` / `双向`）。
- **右侧面板**：挂起时自动切换至 `CaptureBreakpointPanel.vue`；支持 `Cmd/Ctrl + Enter` 执行修改并放行；修改 URL 协议时后端同步更新 `scheme` 与默认端口。
- **样式纪律**：全部采用 `--sm-*` 令牌与 `SmSelect`，图标统一来自 `lucide-vue-next`，零 emoji、零 `v-html`、零 `as any`、零硬编码色值。

### 4.2 服务端与 CLI 规格
- 本期仅涉及 `simmock-desktop`，不修改 `simmock-server` 与 `simmock-cli`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 零修改。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯文本工作区**：无变动，不写入任何抓包数据或密钥。
- **私有 SQLite (WAL)**：沿用现有 `capture_settings` JSON 与 `capture_breakpoints` 表，零 DDL 破坏性变更；`CaptureSettings` 新增 `#[serde(default)]` 向后兼容字段：
  - `breakpoint_scope: BreakpointScope`（默认 `all`）
  - `breakpoint_skip_static_assets: bool`（默认 `false`）
- **运行时状态契约**：`CaptureStatus` 新增 `intercept_request_enabled`、`intercept_response_enabled`、`breakpoint_scope`，并保持 `breakpoints_enabled` 与二者联动。
- **IPC 命令**：新增 `capture_set_intercept_modes(intercept_request, intercept_response, scope?)`（桌面端 IPC 命令总数增至 **114** 个）。
- **OS 钥匙串**：无新增凭据槽位。

### 5.3 服务端存储与接口（`simmock-server`）
- 零修改。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无 500 逃逸） |
| :--- | :--- | :--- |
| **名单为空时开启拦截** | `scope == rules_only` 且该方向启用规则为 0 | 开关正常切换并弹出双语警告提示：引导右键添加接口或切回全局拦截 |
| **关闭单一方向开关** | 同时挂起 1 个发送项与 1 个接收项时关闭「拦截发送」 | 仅自动 `Skip` 放行发送挂起项，接收挂起项继续保留等待编辑 |
| **请求 URL 改协议/回环** | 将 `http://` 改为 `https://` 或指向自身监听端口 | 同步更新 `scheme` / `default_port`；若命中自身回环监听端口则返回 `508 Loop Detected` |
| **响应编码压缩与长度** | 拦截 gzip/br/zstd 响应并编辑正文后放行 | 自动解压明文供编辑；放行时剥离过期 `Content-Encoding` 与 `Transfer-Encoding` 并按新字节重算 `Content-Length` |
| **超时 / 并发 / 超大 Body** | 挂起超 `breakpoint_timeout_secs`、并发达 `32` 或 Body 超 `4 MB` | 自动原样 `Skip` 放行，避免浏览器卡死或内存膨胀 |
| **Headers JSON 非法** | 在 JSON 视图输入非法结构后点击放行 | 行内告警拦截提交，保留用户草稿等待修正 |
| **旧配置反序列化** | 历史 SQLite `capture_settings` 缺少新字段 | 通过 `#[serde(default)]` 无缝回填 `breakpoint_scope = all` 与 `breakpoint_skip_static_assets = false` |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：挂起面板与抓包记录均不将密钥写入工作区目录；导出与复制 cURL 维持默认脱敏策略。
- **零 JS 沙箱**：规则匹配全部采用纯 Rust 线性时间 `regex`（免疫 ReDoS）与通配符转义，零脚本引擎。
- **性能与资源护栏**：挂起队列硬上限 `32` 并发、单 Body 缓冲硬上限 `4 MB`；挂起项仅驻留内存实时同步，不产生未完成态 SQLite 写放大。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2`（代理转发、双阶段拦截挂起状态机、Header/编码重构、IPC 契约）。
- **端到端验收清单**：
  - [ ] Rust `breakpoints.rs` 单测覆盖默认全局零规则拦截、静态资源跳过、名单模式精准匹配、单方向关闭仅释放对应阶段挂起项
  - [ ] Rust `proxy_server.rs` 端到端测试实测：全局模式修改请求 Query/Header/Body 并放行（上游收到修改后数据）、全局模式修改响应状态码/Header/Body 并放行（客户端收到修改后数据）、名单模式放行未命中请求并拦截命中请求
  - [ ] `types.rs` 单测覆盖旧版 `CaptureSettings` JSON 向后兼容反序列化
  - [ ] 前端 `capture-helpers-store.test.mts` 覆盖 Query/Form/Headers KV 转换、单接口规则匹配及双开关/范围/一键拦截 store 动作
  - [ ] `host-client.test.mts` 验证 114 个 IPC 命令与 `lib.rs` 注册一一对齐
  - [ ] `workbench-hygiene.test.mts` 与 `design-tokens.test.mts` 全绿（i18n 键/占位符 100% 对称、零 emoji、零裸色、零 `v-html`/`as any`）
  - [ ] `cargo clippy --all-targets -- -D warnings && cargo test` 与 `vue-tsc --noEmit && npm test && npm run build` 全部通过（退出码 0）
  - [ ] 更新 `simmock-desktop/docs/USER_MANUAL.md` 抓包交互拦截章节

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：仅 `simmock-desktop` 单仓（Step 1 PRD → Step 2 Rust 后端与单测/E2E → Step 3 前端契约/Helpers/Store → Step 4 编辑面板/工具栏/弹窗/i18n/手册 → Step 5 全量门禁验证）。
- **已知风险与缓解措施**：
  - 全局拦截开启期间浏览器并发静态资源较多：提供一键切换「名单拦截」与设置项「全局拦截时跳过静态资源」，并保持 `32` 并发与超时自动放行护栏。
  - 同一请求先拦发送再拦接收时队列数量可能维持 `1`：前端通过 `intercept_id` 集合指纹变化自动拉起编辑面板。
- **待决问题（Open Questions）**：无。
