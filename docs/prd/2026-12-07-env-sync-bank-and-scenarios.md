# 桌面端双轨环境、三路同步冲突对比、数据银行与三段式场景编排画布 产品需求文档（PRD）

> **功能标识**：`env-sync-bank-and-scenarios`  
> **创建日期**：`2026-12-07`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（仅扩展桌面宿主同步确认原语，零上游 `simmock-core` 契约改动）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)（第 4.2 节）

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  - `simmock-desktop` 已完成原生 Rust Tauri 宿主替换（`PRD-03A`）以及类 Postman 五区工作台、五协议调试/Mock 融合工作台与集合侧边栏（`PRD-03B`），但当前 `Activity Rail` 中的 `Data Bank`、`Scenarios` 与 `Sync & History` 仍为只读概览占位视图，顶部 `TopWorkbenchBar` 仅支持切换已有环境，尚无法在前端创建、编辑与安全托管 `Local / Server` 双轨环境与系统钥匙串凭据，也无法进行三路同步冲突比对、数据银行 SQL/Redis 连通性自检与实时执行、以及三段式 `Scenario` 可视化编排与逐步诊断。
  - 当前宿主层仅提供 `sync_pull`、`sync_compute_plan` 与 `sync_push`，缺少在桌面端完成拉取合并或手工裁决冲突（保留本地 `keep_local` / 采用远端 `accept_remote`）后原子推进本地 SQLite `last_sync_hashes_json` 同步基线的原语；若直接用 `workspace_save` 保存而不推进基线，会导致后续推送产生虚假冲突或反复拉取覆盖。
- **目标用户与使用场景**：
  - **本地单兵与团队联调开发者**：区分仅限个人机器使用的 `Local` 环境与需与团队共享的 `Server` 环境，并通过 OS 钥匙串托管数据库连接密码、环境变量密钥及 `smp_` 团队同步令牌。
  - **接口测试与质量工程人员**：配置 MySQL / PostgreSQL / SQLite / Redis 数据源与只读/可控写入数据操作，编排 `Setup` / `Main` / `Teardown` 三段式自动化场景，检查步骤提取变量、断言与 `Main` 阶段数据银行高危误用告警。
  - **离线-在线混合协作开发者**：在本地修改接口、环境、数据银行或场景后，对比本地与远端 SimMock Server 差异，逐项裁决冲突并推送已解决后的干净工作区。
- **核心价值与成功指标**：
  - **双轨环境与零密钥泄露闭环**：环境变量密钥、`DataSource.secret_ref` 密码、同步令牌 `smp_` 100% 锁定至 OS 钥匙串（`secret_*` IPC），前端永不缓存/回显明文或落盘至工作区 JSON / `localStorage`。
  - **精确三路合并与基线推进**：拉取与冲突裁决通过新增原生命令 `sync_commit_resolution` 原子写入磁盘并推进 `last_sync_hashes_json`，确保受服务端托管的数据源预设（`managed_by_server == true`）不可被本地篡改或丢弃。
  - **所见即所得的三段式场景与数据银行**：在一个完整桌面壳层内闭环完成数据源健康探测、SQL/Redis 实时试跑与变量捕获、以及 `Setup` / `Main` / `Teardown` 拖拽/跨段迁移编排与逐步执行诊断。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
1. **同步合并提交宿主原语（`sync_commit_resolution`）**：
   - 在 `src-tauri/src/{host_runtime.rs, commands.rs, lib.rs}`、`frontend/src/types/host.ts` 与 `frontend/src/services/hostClient.ts`（含浏览器演示适配器）新增 `sync_commit_resolution` 命令，原子完成密钥红线校验、服务端托管数据源保护、`workspace_save` 落盘与按已确认实体的 `last_sync_hashes_json` 基线推进，返回最新 `WorkspaceSnapshot`。
2. **双轨 `Local / Server` 环境管理器（`EnvironmentManagerModal.vue`）与顶栏集成**：
   - 在 `TopWorkbenchBar` 环境切换下拉与全局状态中接入环境管理入口及快速同步状态徽标；
   - 支持 `Local` / `Server` 环境分组增删改、Slug 校验、默认环境与当前激活环境切换、普通变量编辑、以及密钥变量（`is_secret: true`）直接对接 OS 钥匙串作用域 `env/${env.slug}` 写入/删除/状态标记（工作区落盘永远 `default_value: null`）。
3. **三路双向同步与冲突对比工作台（`SyncWorkbenchPane.vue` + `stores/sync.ts`）**：
   - 支持配置/记忆当前工作区绑定的 `server_url`、`project_id` 与 OS 钥匙串中的 `token_secret_ref`（默认 `keychain://simmock/server-sync/${projectCode}`，对应作用域 `server-sync` / 键 `${projectCode}`）；
   - 显式提供 `include_local_envs` 勾选开关（默认关闭，保护个人 `local` 环境不被误推团队服务器）；
   - 拉取远端项目并在本机通过 `sync_compute_plan` 生成五态分布（`unchanged` / `push` / `pull` / `converged` / `conflict`）与 `skipped_local_envs` 列表；
   - 提供并排/行级差异检视器、单实体及批量 `保留本地 (keep_local)` / `采用远端 (accept_remote)` 裁决、`readonly_server_managed` 锁定提示、应用拉取/裁决（`sync_commit_resolution`）与执行推送（`sync_push`）。
4. **数据银行管理与实时试跑工作台（`DataBankWorkbenchPane.vue` + `stores/bank.ts`）**：
   - **数据源（Datasources）**：管理 MySQL / PostgreSQL / SQLite / Redis 连接，自动匹配默认端口，显示并强制保护 `managed_by_server == true` 服务端只读预设，绑定 `secret_ref` 钥匙串密码槽位，支持一键 `bank_test_datasource` 探测延迟与连通性；
   - **变量（Variables）**：按 `global` / `api` / `scenario` 作用域管理变量；`is_secret: true` 自动绑定钥匙串 `("bank", var.key)` 且工作区存 `value: null`；
   - **操作（Operations）**：编写 `db_query` SQL 或 `redis_cmd` 命令及参数，默认只读（`is_write: false`）并对开启写入模式给出显式高危提示，配置 `capture_rules`（变量名 + 提取路径），支持注入临时参数执行 `bank_execute_operation` 并渲染 SQL 表格或 Redis JSON 结果及捕获变量。
5. **三段式场景可视化编排与诊断工作台（`ScenarioWorkbenchPane.vue` + `stores/scenarios.ts`）**：
   - 管理场景列表（新建、复制、删除、搜索、编辑 `id` / `name` / `description` / 初始 `variables`）；
   - 三栏/三段可视化泳道画布（`Setup` / `Main` / `Teardown`）：支持各阶段增删步骤、调整排序、**跨阶段一键迁移步骤**、编辑四类步骤（`api_call` / `bank_op` / `set_var` / `delay`）及 `extract` 提取规则与 `assertions` 断言列表；
   - 静态与运行时双重检测 `Main` 阶段直接或经接口间接包含 `bank_op` 的情形并弹出高危提示横幅；
   - 支持选择目标环境与覆盖变量，调用 `scenario_execute` 实测并展示按三段分组的步骤耗时、HTTP/gRPC 状态码、收发字节数、断言明细、提取变量与最终 `final_vars`。

### 2.2 明确非目标（Non-Goals）
- **不做压测仪表盘与完整实时流量抽屉**：`Load Runner` 主视图与底部 `Live Traffic` 完整过滤/详情抽屉留在 `PRD-03D` 实现；本期 `App.vue` 仅保留 `load` 模块占位。
- **不改上游 `simmock-core` 契约**：不修改 `simmock-project.schema.json`、`contracts.ts` 或 `simmock-core` 任何 Rust crate。
- **不自建 `simmock-server` 后端**：远端拉取/推送接口对接 `simmock-architecture.md` 既定的 `/api/projects/{project_id}/sync/pull` 与 `/push` 契约，在离线或浏览预览模式下通过 `HostClient` 演示适配器或真实测试桩验证。
- **绝不引入任何 JS 沙箱**：场景与数据银行全部使用原生结构化步骤、`minijinja` 表达式与参数化绑定，严禁新增脚本代码框或 `eval`。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- **双轨环境**：作为本地开发者，我希望在顶部栏随时切换并管理 `Local`（个人调试）与 `Server`（团队共享）两套环境，将 `API_TOKEN` 等敏感键一键存入系统钥匙串，确保 Git 工作区只存 `is_secret: true` 占位而不泄露任何真实密钥。
- **三路同步冲突对比**：作为协作团队成员，我希望输入团队 Server 地址与项目 ID 后，从钥匙串选用 `smp_` Token 一键拉取比对差异，清晰看见冲突实体的本地与远端行级 diff，逐项裁决保留本地或采用远端并提交基线后再推送。
- **数据银行**：作为测试开发工程师，我希望在同一视图集中维护数据库/Redis 连接（自动锁定 Server 托管预设防误删）、全局/场景变量以及只读默认 SQL/Redis 操作，点击一次即可测试连接延迟并实时跑通查询验证 `capture_rules`。
- **三段式场景编排**：作为质量工程师，我希望把初始化造数操作放在 `Setup`、核心链路放进 `Main`、数据清理放入 `Teardown`，当我在 `Main` 中误放数据库查询步骤时界面立即告警；点击运行后可逐段逐步骤看到耗时、断言通过率与变量流转。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["用户在 Sync / Bank / Scenarios 发起执行或同步"] --> B{"workspace.isDirty?"}
    B -->|"是：提示或先保存"| C["workspaceSave 写入纯文本真源"]
    B -->|"否"| D["直接调用 Rust Host IPC"]
    C --> D
    D --> E{"操作类型"}
    E -->|"三路同步"| F["syncPull -> syncComputePlan"]
    F --> G{"存在 conflict 或 pull?"}
    G -->|"是"| H["Diff 面板裁决 Keep Local / Accept Remote -> syncCommitResolution 推进基线"]
    G -->|"仅 push/unchanged"| I["syncPush 推送至 Server 并刷新基线"]
    H --> I
    E -->|"数据银行"| J["bankTestDatasource / bankExecuteOperation -> 展示健康延迟与 SQL/Redis 结果"]
    E -->|"场景编排"| K["detectMainBankOps 预警 + scenarioExecute -> 展示三段式步骤诊断"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 同步裁决基线推进（Rust IPC） | 新增 `sync_commit_resolution(SyncResolutionRequest)`：在无停机门禁下校验 `merged_project` 与 `remote_project` 零明文密钥；强制保留 `remote_project` 中所有 `managed_by_server == true` 的数据源（防止客户端篡改或删除）；调用 `save_workspace` 落盘；计算 `remote_project` 规范化实体哈希后仅更新/删除 `acknowledged_entity_keys` 对应的 `last_sync_hashes_json` 条目，刷新内存态 `open.record` 并返回最新 `WorkspaceSnapshot`。 |
| `FR-02` | 双轨环境管理器 & 顶栏联动 | `EnvironmentManagerModal` 将环境分组为 `Local` 与 `Server`；Slug 仅允许 `[a-z0-9][a-z0-9-_]*` 且项目内唯一；允许切换默认环境、激活环境与切换作用域；变量启用 `is_secret` 时自动清空 `default_value` 为 `null`，并在保存密码后立即擦除前端输入框明文；`TopWorkbenchBar` 环境菜单底部提供管理入口，右侧提供 Sync 状态徽标快捷跳转至 `Sync & History`。 |
| `FR-03` | 三路同步与冲突对比画布 | `SyncWorkbenchPane` 支持填写 `server_url` / `project_id` / `token_secret_ref`（支持在 OS 钥匙串 `server-sync` 作用域直接录入或清除 `smp_` Token），默认 `include_local_envs = false`；拉取后生成五态统计卡片与过滤列表（`all` / `conflict` / `push` / `pull` / `converged` / `unchanged`）；支持行级双栏/统一 diff 高亮（零 `v-html`）；`conflict` 实体可逐个或批量选择 `keep_local` / `accept_remote`；存在 `readonly_server_managed` 标记的数据源预设给出锁定徽标提示；仅当全部冲突已裁决后允许提交 `sync_commit_resolution`；推送前置条件为工作区已保存且无未决 pull/conflict。 |
| `FR-04` | 数据银行管理器 | `DataBankWorkbenchPane` 包含 `Datasources`、`Variables`、`Operations` 三个子页签：`Datasources` 支持 MySQL(3306)/PostgreSQL(5432)/SQLite(null)/Redis(6379) 自动填补默认端口，对 `managed_by_server == true` 禁用表单修改与删除并允许测通连接，`secret_ref` 默认 `keychain://simmock/bank/<key>/password` 并提供 OS 钥匙串写入/删除；`Variables` 支持 `global` / `api` / `scenario` 作用域及 `("bank", key)` 钥匙串密钥槽；`Operations` 支持 `db_query` / `redis_cmd`、默认 `is_write = false` 及其高危启用提示、`timeout_ms` / `max_rows`、`capture_rules`（`var` + `path`），支持一键试跑并展示表格式/JSON 结果与捕获变量。 |
| `FR-05` | 三段式场景可视化画布 | `ScenarioWorkbenchPane` 左侧管理场景 CRUD（唯一 `id` 校验、复制、删除、含 `Main` 阶段 DB 警徽），右侧展示元信息、环境选择、初始/覆盖变量编辑器以及 `Setup` / `Main` / `Teardown` 三段泳道；每步支持在四类 `ScenarioStepKind` 间切换、上移/下移、跨段一键移动、`extract` 变量提取、`AssertionsEditor` 断言表以及删除；本地静态与宿主返回均检查 `Main` 阶段直接/间接调用 `bank_op` 并高亮警告横幅；执行结果面板分三段展示各步耗时、状态码、流量字节、提取变量、断言条目与 `final_vars`。 |
| `FR-06` | 未保存草稿一致性门禁 | 因为 Rust 宿主命令（`sync_compute_plan`、`sync_push`、`bank_test_datasource`、`bank_execute_operation`、`scenario_execute`）读取磁盘已保存快照，所有相关视图在 `workspace.isDirty === true` 时显式显示未保存提示横幅，并允许一键保存或确认先保存再执行，避免用户误用陈旧配置。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **入口位置**：
  - 顶部栏（`TopWorkbenchBar`）：环境切换下拉底部「管理环境变量」触发 `EnvironmentManagerModal`；同步快捷徽标点击直达 `Sync & History`；
  - 左侧 `ActivityRail`：`Scenarios`、`Data Bank`、`Sync & History` 分别渲染各自独立全功能工作台视图；
  - 全局命令面板（`Cmd/Ctrl+K`）：新增直达环境管理器、数据银行、场景编排与三路同步的快捷指令。
- **纯文本工作区落盘文件对应关系**：
  - 环境配置：`environments/<slug>.env.json`（由宿主 `workspace_store.rs` 按双轨作用域与 `is_secret` 规则读写）；
  - 数据银行：`bank/datasources.json`、`bank/variables.json`、`bank/operations/*.op.json`；
  - 场景定义：`scenarios/<id>.scenario.json`。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期仅消费 `simmock-architecture.md` 约定的远端协议（`GET /api/projects/{id}/sync/pull` 与 `POST /api/projects/{id}/sync/push`），不改动 `simmock-server` 仓代码。

### 4.3 CLI 行为规格（`simmock-cli`，若涉及）
- 不涉及 `simmock-cli` 改动。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 只读消费既有 `simmock-protocol`、`simmock-runner` 与 `contracts.ts`（`SyncPlan`、`SyncItemDiff`、`BankSpec`、`ScenarioSpec`、`ScenarioExecutionReport` 等），零改动、零分支分叉。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯文本目录结构**：严格复用 `workspace_store.rs` 既定布局，绝不修改目录规范，确保 Git diff 友好。
- **应用私有 SQLite (WAL) 变动**：复用既有 `workspaces.last_sync_hashes_json` 与 `remote_server_url` / `remote_project_id` 字段，新增 `sync_commit_resolution` 命令仅更新已确认实体哈希，无 DDL 表结构变动。
- **OS 钥匙串凭据槽位**：
  - 环境变量密钥：`scope = "env/${env.slug}", key = "${var.key}"`（对应 Runner `env/${env.slug}/${var.key}`）；
  - 数据银行密钥变量：`scope = "bank", key = "${var.key}"`（对应 Runner `bank/${var.key}`）；
  - 数据源密码：`secret_ref = "keychain://simmock/bank/${ds.key}/password"`（解析至 `scope = "bank/${ds.key}", key = "password"`）；
  - 同步 Bearer Token：`token_secret_ref = "keychain://simmock/server-sync/${projectCode}"`（解析至 `scope = "server-sync", key = "${projectCode}"`）。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期不涉及 `simmock-server` 存储与接口改动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无 500 逃逸） |
| :--- | :--- | :--- |
| **空值 / 非法输入** | 重复/空环境 Slug、非法数据源/操作/场景 Key、空 `server_url` 或未配置同步 Token | 前端表单即时拦截并禁止提交；宿主层同步返回结构化双语错误 `DesktopHostError` 并按当前 `zh-CN`/`en-US` 语言展示。 |
| **并发 / 同步冲突** | 切换工作区或并发触发拉取/推送/测试/场景运行、双方同时修改同一实体（含冲突裁决后再遇远端变更 `H4`） | 使用 Pinia 请求序号（`syncOpSeq` / 每 Key 序号）丢弃过期响应；工作区切换自动重置异步状态；`sync_commit_resolution` 仅将 `base_hash` 推进至已见 `remote_hash`，后续远端再变更仍准确触发 `Conflict`；存在 `pull > 0` 或 `conflict > 0` 时禁止推送。 |
| **托管预设与密钥安全** | 试图修改/删除 `managed_by_server: true` 数据源、或通过裁决提交携带明文密钥 | UI 对托管数据源禁用编辑与删除按钮并显示只读提示；宿主 `sync_commit_resolution` 强制恢复远端托管数据源且经 `validate_project_secrets` 拒绝一切明文密钥（`secret_plaintext_forbidden`）。 |
| **数据银行安全与超时** | 未开启 `is_write` 执行写 SQL、或连接不可达/超时 | 宿主内核词法拦截写操作并返回可操作双语错误；健康检查/试跑失败仅标记对应条目错误状态，不阻塞其它功能或页面切换。 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：
  - 工作区 JSON 中 `EnvVariableSpec.default_value` 与 `BankVariableSpec.value` 在 `is_secret === true` 时固定为 `null`，`DataSourceSpec` 仅保存 `secret_ref` 引用；
  - 前端组件在调用 `secretSet` 后于 `finally` 块及弹窗关闭/组件卸载钩子立即清空密码输入 `ref`，不将密钥写入 Pinia 状态、`console` 或 `localStorage`。
- **出站与防自循环安全**：延续 `DesktopLocalPolicy`，放行本机调测数据库与本地环回 Mock 服务，同步端仅允许配置有效的 `http`/`https` 地址并由 Rust 宿主过滤凭证/碎片 URL。
- **渲染与类型性能护栏**：
  - `remoteProject`、`syncPlan`、`execResultByKey`、`bundleById` 等含递归 `JsonValue` / `SimMockProjectEnvelope` 的状态一律使用 `shallowRef` + `triggerRef`，防止 Vue 深度响应式代理引发 `TS2589` 类型递归膨胀与大 JSON 卡顿；
  - `computeLineDiff` 对超大文本设定行数上限保护，避免前端长耗时阻塞主线程；
  - 全局禁用 `v-html`、`as any` 及 `<style scoped>` 硬编码颜色字面量，全部使用 `src/styles/workbench.css` `--sm-*` CSS 变量以同时满足 Light/Dark WCAG 4.5:1 对比度要求。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2`（涉及三路同步哈希基线推进、OS 钥匙串多作用域槽位管理、服务端托管数据源防篡改保护与场景执行前检查）。
- **Golden Tests 增量用例**：不改 `simmock-core`，新增 Rust `host_runtime.rs` 单元测试与前端 `iter3c-stores.test.mts` 单测覆盖边界等价类。
- **端到端验收清单**：
  - [ ] Rust 宿主独立锁仓构建与测试：`cargo check --locked --all-targets`、`cargo test --locked`、`cargo clippy --locked --all-targets -- -D warnings` 全绿，且 `Cargo.lock` 无 `[patch]` 污染；
  - [ ] 前端类型与单测：`vue-tsc --noEmit`、`npm test`（含 `host-client`、`api-draft`、`workbench-stores`、`design-tokens`、`migrated-utils`、`workbench-hygiene` 与新增 `iter3c-stores`）与 `npm run build` 全绿；
  - [ ] 核心交互与安全场景验证通过：双轨环境增删改与钥匙串零泄露、三路同步 diff 裁决与 `keep_local`/`accept_remote` 基线推进、`managed_by_server` 防护、数据银行测通与试跑、`Scenario` 三段编辑/移动/`Main` 高危提醒与逐步诊断；
  - [ ] `simmock-desktop/README.md` 与双语 `zh-CN`/`en-US` 词条 100% 同步更新。

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：
  1. 锁定本 PRD（已完成当前步骤）并拆解 TDD 实施计划；
  2. Task 1：新增 Rust `sync_commit_resolution` IPC + 同步/数据银行/场景工具函数与 Pinia Stores + 单元测试；
  3. Task 2：实现 `EnvironmentManagerModal.vue`、`TopWorkbenchBar.vue` 环境/同步集成与 `SyncWorkbenchPane.vue`；
  4. Task 3：实现 `DataBankWorkbenchPane.vue`；
  5. Task 4：实现 `ScenarioWorkbenchPane.vue`；
  6. Task 5：完成 `App.vue` / `CommandPaletteModal.vue` / `workbench.css` / 双语 i18n / `README.md` 装配与全套门禁验收，执行终审并快进合入 `main` 推送。
- **已知风险与缓解措施**：
  - **风险 1**：用户在工作区存在未保存改动时直接触发同步或运行场景/数据银行操作导致执行旧磁盘快照。**缓解**：相关面板显式展示脏状态提醒并提供保存前置衔接。
  - **风险 2**：钥匙串作用域/键名格式与 `simmock-core` `ScenarioExecutor` / `host_runtime` 解析规则不匹配导致运行期找不到密钥。**缓解**：统一封装于 `envBankDraft.ts` 并用 Rust/TS 双边单测对齐（`env/<slug>`、`bank`、`keychain://simmock/bank/<ds>/password`、`keychain://simmock/server-sync/<project>`）。
- **待决问题（Open Questions）**：无（均已在架构真源与宿主契约中锁定）。
