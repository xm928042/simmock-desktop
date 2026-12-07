# 桌面端 JMeter 级压测工作台仪表盘与实时流量完整抽屉 产品需求文档（PRD）

> **功能标识**：`load-runner-and-traffic-drawer`  
> **创建日期**：`2026-12-07`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（零上游 `simmock-core` 契约与 `Cargo.lock` 改动）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)（第 4.2 节）

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  - `simmock-desktop` 已在原生 Rust 宿主层完成 `simmock-cli worker` 子进程压测管理（`load_worker.rs`）、SQLite WAL 压测报告归档与指标对比（`load_start` / `load_stop` / `load_active_runs` / `load_reports_*`）、非环回高负载确认门禁（`desktop.load_confirm_required`）、以及单端口全协议 Mock 流量落库与 `mock:traffic` 实时推送；同时在前面迭代中已上线 `Collections`、`Scenarios`、`Data Bank` 与 `Sync & History`。
  - 但目前 `Activity Rail` 的 `Load Runner` 视图仍为 `ModulePlaceholderPane.vue` 占位卡片，用户无法编排与预览 `fixed_vu` / `constant_rps` / `ramping` / `spike` 负载曲线、管理与预览 CSV 参数化数据集、配置 13 项 SLA 规则、观测实时每秒聚合指标流（`LoadStreamEvent::Tick`），或按 基线/候选 报告维度对比性能回归。
  - 同时，底部 `StatusBar.vue` 内的实时流量抽屉目前仅为 6 列只读列表，缺乏 `Live Stream` / `Persisted WAL Logs` 双源切换、暂停缓冲、多维过滤、请求/响应详情检视、复制 cURL、一键存为 Stub、一键 `Templatize` 与 `Schema Diff` 闭环能力。
- **目标用户与使用场景**：
  - **性能测试与研发工程师**：在桌面端按类似 JMeter 的清晰工作台编排压测方案、上传预览 CSV 参数化数据集、可视化验证四类加压曲线、使用独立进程 `simmock-cli worker` 执行万级 QPS 本地/受控压测并实时监控 RPS 与分位延迟（P50 / P90 / P95 / P99），以及在优化后一键对比两次报告的延迟与吞吐变化。
  - **本地联调开发者**：在进行前后端联调时直接展开底部可折叠实时流量抽屉（`Cmd/Ctrl+J`），随时暂停流量流、按协议/状态码/命中来源过滤定位问题，并将命中的真实/透传流量一键固化为动态 Mock 分身（`Templatize`）或校验响应结构漂移（`Schema Diff`）。
- **核心价值与成功指标**：
  - **全功能桌面工作台收官**：移除所有占位模块，使五区工作台全部 5 个主导航模块达到生产级可用状态。
  - **纯原生轻量 SVG 可视化**：零额外重型图表包引入，通过轻量化可响应式 SVG 曲线实时绘制负载轮廓与 1Hz 高频指标，不阻塞 Vue 主线程。
  - **全链路安全与一致性门禁**：CSV 资源预览/写入严格限制于工作区白名单路径（防路径遍历与符号链接逃逸 + 自写抑制），非环回高并发压测必须经过显式二次确认弹窗（`desktop.load_confirm_required`），压测前遵循 `FR-06` 强制先持久化合法工作区配置。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
1. **Rust 宿主 CSV 数据集安全预览与保存原语**：
   - 在 `src-tauri/src/{host_runtime.rs, commands.rs, lib.rs}`、`frontend/src/types/host.ts` 与 `frontend/src/services/hostClient.ts`（含浏览器演示适配器）新增 `workspace_preview_csv_asset` 与 `workspace_save_csv_asset` 两个命令（使宿主规范命令总量达到 **56** 个）；
   - `workspace_preview_csv_asset` 读取受限字节与行数上限的 RFC 4180 CSV 样本返回表头与行数据；`workspace_save_csv_asset` 校验文件名/大小（<= 5 MiB）安全落盘至 `datasets/<name>.csv`（带自写抑制并基于现有 `sha2` 计算 SHA-256），返回 `AssetManifestEntry` 供前端写入 `assets_manifest`。
2. **JMeter 级压测工作台仪表盘（`components/load/*` + `stores/load.ts` + `utils/loadDraft.ts`）**：
   - **压测方案 CRUD 与曲线预览**：左侧列表支持新建、复制、删除（运行中禁止删除与改 ID），支持配置场景与目标环境、4 类加压模式（`fixed_vu`、`constant_rps`、`ramping`、`spike`）及动态阶段表，并通过 `LoadProfilePreviewChart.vue` 实时绘制 SVG 加压轮廓；
   - **CSV 数据集绑定与预览**：管理 `DatasetBindingSpec`（`sequential` / `random` / `unique_once` 共享模式与 `has_header`），支持一键上传/新建 CSV 并安全落盘到 `datasets/`，支持弹窗/内联表格预览前 20 行样本数据；
   - **SLA 规则与高危关联预警**：完整对齐 `simmock-core` 支持的全部 13 项 SLA 指标与 5 项运算符（`lt`/`lte`/`gt`/`gte`/`eq`），联动 `detectMainBankOps` 对包含 `Main` 阶段 DB/Redis 操作的关联场景发出显著风险预警；
   - **子进程压测实时监控与非环回二次确认**：严格执行 `FR-06` 脏草稿保存后启动 `load_start`，接收 `Channel<LoadStreamEvent>` 实时驱动 KPI 卡片与双 SVG 图表（`LoadMetricsChart.vue`：RPS/Active VUs 与 P50/P90/P95/P99 分位延迟），支持一键紧急停止（`load_stop`）；命中 `desktop.load_confirm_required` 时弹出 `LoadNonLoopbackConfirmModal.vue` 确认后方可 `confirm_non_loopback: true` 重试；
   - **报告归档与基线对比**：查询、检视与删除 SQLite 归档报告，支持选定 `Baseline` 与 `Candidate` 调用 `load_reports_compare` 展示吞吐/延迟/错误率增减量及改善/退化语义色标。
3. **底部可折叠完整实时流量抽屉（`components/traffic/LiveTrafficDrawer.vue` + `StatusBar.vue` + `stores/traffic.ts`）**：
   - 支持 **Live Stream**（实时 `mock:traffic` 500 条缓冲，支持暂停/恢复与暂存待合并计数）与 **Persisted Logs**（SQLite WAL 历史日志 `mock_logs_query` 查询与清理）双数据源切换；
   - 支持按协议（HTTP/GraphQL/SSE/WS/gRPC）、命中来源（`stub`/`proxy`/`miss`）、状态码段（`2xx`/`3xx`/`4xx`/`5xx`）与关键词过滤；
   - 右侧详情检视器支持 `Overview & Headers`、`Request Preview`、`Response Preview` 与在线 `Schema Diff`（调用 `matcher_schema_diff`），以及一键 **复制 cURL**、**存为 Stub 分身**、一键 **`Templatize` 生成动态 Stub**（调用 `matcher_templatize`）并可快捷打开对应接口 Tab。
4. **壳层全量装配与收官验证**：
   - 替换 `App.vue` 中最后的占位模块，删除 `ModulePlaceholderPane.vue`，补齐全局工作区切换重置与命令面板快捷跳转，更新 `README.md` 与双语 i18n，完成全部桌面端与 Rust 宿主回归验证。

### 2.2 明确非目标（Non-Goals）
- **不改 `simmock-core` 与 `Cargo.lock`**：不引入任何新的 Rust crate 依赖或修改上游核心引擎逻辑。
- **不引入重型第三方前端图表或 UI 组件库**：延续零 `element-plus` / 零 ECharts/Chart.js 轻量设计。
- **不做分布式云端压测集群**：多机 `GrpcRemoteWorker` 对接与 Server 端报告推送归属后续 Iteration 4A / Iteration 5。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- **压测编排与加压预览**：作为性能测试工程师，我希望在 `Load Runner` 选择场景与环境，切换 `ramping` 或 `spike` 模式并调整阶段参数时能立刻看到准确的 SVG 负载曲线，同时绑定 CSV 参数化文件并预览前 20 行列数据确认列名无误。
- **受控隔离执行与对比**：作为压测人员，我希望点击启动压测后实时看到 1Hz 刷新的 RPS 与 P99 曲线及红/绿 SLA 结论；若目标为非环回地址且并发较高时能得到清晰弹窗二次确认；跑完多轮优化后可选两份报告直接比较 P95/P99/RPS 差异。
- **流量沉淀为动态 Mock**：作为前端或后端开发，我希望按 `Cmd/Ctrl+J` 拉起底部流量抽屉，暂停实时滚动后筛选出一条 `miss` 或 `proxy` 流量，查看请求响应载荷并一键 `Templatize` 保存为对应接口的新动态 Stub 分身。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["点击启动压测 Load Run"] --> B{"校验方案 & workspace.isDirty?"}
    B -->|"合法且有未保存改动"| C["先执行 workspaceSave 落盘并复查洁净态"]
    B -->|"不合法或保存失败"| E["结构化内联/弹窗报错并中止"]
    C --> D["调用 load_start 启动 simmock-cli worker"]
    D --> F{"返回 desktop.load_confirm_required?"}
    F -->|"是"| G["弹出 LoadNonLoopbackConfirmModal 二次确认"]
    G -->|"用户确认"| H["以 confirm_non_loopback=true 重试 load_start"]
    G -->|"用户取消"| E
    F -->|"否：已启动"| I["Channel<LoadStreamEvent> 订阅 Started/Tick/Completed/Stopped/Failed"]
    H --> I
    I --> J["更新实时 KPI 与双 SVG 图表 + 完成后刷新 SQLite 报告归档"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | CSV 数据集预览与保存（Rust IPC） | `workspace_preview_csv_asset(workspace_id, asset_key, max_rows)` 校验工作区存在且 `asset_key` 对应 `AssetKind::DatasetCsv`，经 `resolve_safe_workspace_path` 读取最多 256 KiB 内容解析带引号 RFC 4180 CSV，`max_rows` 钳制于 `1..=50`（默认 20）；`workspace_save_csv_asset(workspace_id, asset_key, filename, content)` 校验 `asset_key`、仅允许单层 `.csv` 安全文件名、上限 5 MiB、写盘至 `datasets/<name>`（带 watcher 自写抑制）并返回真实 SHA-256 与字节大小。 |
| `FR-02` | 压测方案编辑器与 SVG 曲线预览 | 支持 `fixed_vu`（恒定 VU + 持续时长）、`constant_rps`（恒定 RPS + `max_vus` 保护上限 + 持续时长）、`ramping` 与 `spike`（多阶段 `duration_sec`/`target_vus`/`target_rps`）；侧边 SVG 轮廓实时反映时间轴与阶梯/斜坡变化；`SLA` 规则覆盖 Rust 全部 13 个指标，并校验 `NaN`/`Inf` 与 `error_rate` 提示。 |
| `FR-03` | 隔离压测生命周期与非环回确认门禁 | 启动前先提交 Pending Plan ID 并按 `FR-06` 保存脏工作区；接收 `LoadStreamEvent` (`started`/`tick`/`completed`/`stopped`/`failed`)，限制前端 `liveTicks` 上限 600 条防内存增长；命中 `desktop.load_confirm_required` 弹出 `LoadNonLoopbackConfirmModal`，仅显式确认后才带 `confirm_non_loopback: true` 重试；支持随时点击停止触发 `load_stop`。 |
| `FR-04` | 压测报告归档与指标对比 | 调用 `load_reports_list` / `load_report_get` / `load_report_delete` / `load_reports_compare`；展示 1s 聚合时序图、完整分位数表（min/avg/p50/p90/p95/p99/p999/max）、SLA 判定明细、错误分布以及对比视图（RPS 升为正向改善、延迟与错误率降为正向改善）。 |
| `FR-05` | 底部可折叠完整流量抽屉 | 支持 `Live Stream`（支持 Pause/Resume 暂存队列）与 `Persisted Logs`（支持查询/清空 SQLite WAL）；支持协议/来源/状态段/文本四维过滤；支持详情 Headers/Body、复制 cURL、在线 `Schema Diff`、保存普通录制 Stub 或经 `matcher_templatize` 动态化保存 Stub 并打开对应接口 Tab。 |
| `FR-06` | 全域模态/快捷键/工作区切换收口 | `LoadNonLoopbackConfirmModal` 打开期间拦截 `Cmd/Ctrl+W` 防误关页签；切换或关闭工作区时由 `App.vue` 统一复位 `load` 与 `traffic` 状态；移除 `ModulePlaceholderPane.vue`。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **入口位置**：
  - 左侧 `ActivityRail` 第 3 项（`Load Runner`）渲染 `LoadRunnerWorkbenchPane.vue`；
  - 全局命令面板（`Cmd/Ctrl+K`）增加直达压测工作台指令；
  - 底部状态栏（`StatusBar.vue`）显示运行中压测提示徽标（点击直达 `Load Runner`）与 `Cmd/Ctrl+J` 切换 `LiveTrafficDrawer.vue` 抽屉高度（140px～460px 拖拽调节）。
- **纯文本工作区落盘文件对应关系**：
  - 压测方案：`load/plans.json`（或按 `workspace_store.rs` 既定拆分路径）；
  - CSV 数据集：`datasets/<filename>.csv` 并在 `assets/assets.json`（`assets_manifest`）登记；
  - 压测报告与流量日志：均存放于应用私有 SQLite (WAL)（`load_reports` 与 `request_logs` 表）。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期不涉及 `simmock-server` 代码修改；`LoadPlanSpec.push_report_to_server` 开关按契约编辑与落盘保存，远端归档接收端点将在 Iteration 4A 实现。

### 4.3 CLI 行为规格（`simmock-cli`，若涉及）
- 宿主已通过 `load_worker.rs` 调用 `simmock-cli worker`，本期前端通过 `load_start` / `load_stop` 消费其标准输出事件流，无需修改 `simmock-cli`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 只读消费既有 `LoadPlanSpec`、`LoadProfileSpec`、`SlaRuleSpec`、`DatasetBindingSpec`、`AssetManifestEntry`、`LoadReportEnvelope` 与 `contracts.ts`，零改动。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **宿主新增 IPC**：`workspace_preview_csv_asset`、`workspace_save_csv_asset`（使用既有 `sha2` crate 与 `workspace_store::resolve_safe_workspace_path`，`Cargo.toml` 与 `Cargo.lock` 零变动）。
- **应用私有 SQLite / 钥匙串**：无 DDL 变更，复用 `request_logs` 与 `load_reports` 表，日志与报错已由宿主脱敏。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期不涉及。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无 500 逃逸） |
| :--- | :--- | :--- |
| **空值 / 非法输入** | 非法方案 ID、0 VU / 负持续时间、Ramping/Spike 无阶段、不支持的 SLA 指标或 `NaN`、超大/非法文件名 CSV | 前端即时校验并阻断提交/保存；Rust 层同步校验证实并返回结构化 `DesktopHostError`。 |
| **并发与跨工作区竞态** | 压测流式事件与切换/关闭工作区并发、同时加载多份报告、暂停实时流量期间持续涌入高并发事件 | `load.ts` 使用 generation 与 runId/requestId 守卫丢弃过期响应与延迟 tick；`workbench.liveTrafficPaused` 暂存队列上限 500 条并统计溢出计数，恢复后有序合并。 |
| **路径穿越与高负载安全门禁** | CSV 资源路径包含 `../` 或越界软链、非环回高并发压测未确认 | Rust `resolve_safe_workspace_path` 强制拦截逃逸路径；非环回高并发返回 `desktop.load_confirm_required` 触发显式确认模态框，取消即安全中止。 |
| **工作区脏状态一致** | 修改方案或 CSV 绑定后未保存即点击「开始压测」 | 先执行有效性检查与自动保存，若校验不通过或保存后仍脏（并发修改）立即中止运行，避免 `simmock-cli worker` 读取陈旧磁盘快照。 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：压测请求与流量记录经由 Rust `load_worker.rs` 与 `runtime_db.rs` 严格脱敏，前端保存 Stub 或复制 cURL 仅处理脱敏预览文本与非密钥字段，不将密钥写入 `localStorage` 或工作区文件。
- **出站与安全门禁**：非环回地址高并发压测受 `desktop.load_confirm_required` 硬门禁保护。
- **性能与渲染护栏**：
  - `LoadStreamEvent::Tick` 高频状态与 `LoadReportEnvelope` 使用 `shallowRef` 管理，`liveTicks` 严格上限 600 点；
  - SVG 图表采样/绘制均为 $O(N)$ 轻量计算；
  - 禁用 `v-html`、`as any` 及 `<style scoped>` 硬编码颜色字面量，全部使用 `--sm-*` CSS 令牌变量保证深/浅主题 WCAG >= 4.5:1。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2`（涉及 CSV 路径安全沙箱、子进程压测通道生命周期、非环回确认安全门禁、以及实时流量与报告状态机）。
- **端到端验收清单**：
  - [ ] Rust 宿主独立锁仓验证：`cargo check --locked --all-targets`、`cargo test --locked`（含 4 条 CSV 预览/保存安全测试）、`cargo clippy --locked --all-targets -- -D warnings` 全绿，`Cargo.lock` 与 `Cargo.toml` 零变动；
  - [ ] 前端验证：`./node_modules/.bin/vue-tsc --noEmit`、`npm test`（全部 8 份测试集含新增 `iter3d-load-traffic.test.mts`）、`npm run build` 全绿；
  - [ ] 全流程核验：4 种加压曲线预览、CSV 上传与 20 行预览、13 项 SLA 校验、`desktop.load_confirm_required` 二次确认流、实时压测流/紧急停止、历史报告对比、底部流量抽屉暂停/过滤/详情/复制 cURL/Save as Stub/Templatize/Schema Diff、`ModulePlaceholderPane.vue` 彻底退役。

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：
  1. 锁定本 PRD（已完成当前步骤）并写入 TDD 实施计划；
  2. Task 1：Rust `workspace_preview_csv_asset` / `workspace_save_csv_asset` IPC + TS `loadDraft.ts` 工具 + `workspace`/`workbench`/`load`/`traffic` Pinia Stores + `iter3d-load-traffic.test.mts`；
  3. Task 2：JMeter 级 Load Runner Dashboard（`LoadProfilePreviewChart.vue`、`LoadMetricsChart.vue`、`LoadNonLoopbackConfirmModal.vue`、`LoadRunnerWorkbenchPane.vue`）；
  4. Task 3：完整可折叠实时流量抽屉（`LiveTrafficDrawer.vue` + `StatusBar.vue`）；
  5. Task 4：壳层全量装配（`App.vue`、`CommandPaletteModal.vue`、清理 `ModulePlaceholderPane.vue`、`workbench.css`、双语 i18n、`package.json`、`README.md`）+ 整支分支终审 + 全量验证 + 合入推送 `main`。
- **已知风险与缓解措施**：
  - **风险**：实时流量抽屉点击「Save as Stub / Templatize」时，如果接口已打开且未在 `Collections` 视图下如何无缝同步？**缓解**：直接通过 `workspace.upsertApi(...)` 更新工作区草稿（触发 dirty 提示并在 `Collections` 切换或打开对应接口 Tab 时自动刷新最新 Stub 列表）。
- **待决问题（Open Questions）**：无。
