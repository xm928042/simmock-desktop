# 抓包会话级颜色标记与按色过滤 产品需求文档（PRD）

> **功能标识**：`capture-color-marks-and-filter`  
> **创建日期**：`2026-12-25`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（仅前端内存态，零 Rust / SQLite / 跨仓改动）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：在 HTTP/HTTPS 抓包排查多域名、高频请求场景下，用户难以快速对关键域名或单条异常/待对比请求做视觉归类；也缺乏按自定义标记色快速聚焦过滤的手段。
- **目标用户与使用场景**：桌面端开发者与测试工程师，在单次抓包会话内临时标色区分域名（如重点关注网关/第三方接口）和个别异常请求行，并结合顶部过滤栏组合筛选。
- **核心价值与成功指标**：
  - 右键一键标色/清除（无需二级菜单），标色后左右联动即时生效（0ms 延迟）；
  - 有效颜色优先级清晰（单条覆盖 > 域名继承 > 无色），不遮挡选中态、断点挂起态与 TLS 失败标识；
  - 重启客户端自动清空标记规则，无持久化脏数据或额外磁盘 I/O。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 左侧域名树右键菜单支持 6 色预设标记与清除；标色后域名项带色标，右侧列表下属于该域名的全部已有与新增请求自动联动着色。
- 右侧抓包列表右键菜单支持单条记录 6 色预设标记与清除；单条颜色仅作用于当前 `entry.id`，展示与过滤优先级高于域名颜色；清除单条标记后若所属域名有色，自动回退为域名颜色。
- 顶部过滤栏支持按色点多选过滤（OR 组合）与「已标记」快速筛选，按有效颜色过滤右侧抓包列表；点击「重置」同步清空颜色筛选。
- 删除单条、按域名删除、清空全部以及内存热窗淘汰时同步清理对应的内存颜色映射，杜绝内存泄漏。
- 完整支持浅色 / 深色双主题 CSS Token 及中英双语 i18n 对称文案。

### 2.2 明确非目标（Non-Goals）
- **不做重启持久化**：明确不写入 SQLite、不写入 `localStorage`、不写入工作区 JSON 文件、不新增 Rust IPC 命令。
- **不做按接口规则记忆（`Method + Host + Path`）**：右侧标色仅作用于当前选中的单条抓包记录，不自动匹配同路径的历史或后续请求。
- **不涉及 `simmock-core` 与 `simmock-server`**：纯桌面端抓包工作台前端能力。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为开发者，我希望在左侧域名树右键给某域名标色，以便右侧该域名的所有已有及后续请求自动高亮。
- 作为测试工程师，我希望在右侧抓包列表右键给某条异常请求单独标色，以便在同域名请求中一眼定位并覆盖域名颜色。
- 作为排查人员，我希望在顶部过滤栏按一种或多种颜色（或仅看已标记）过滤抓包列表，以便聚焦当前排查集合。

### 3.2 端到端业务流程

```mermaid
flowchart TD
    A["左侧域名树 / 右侧抓包行右键菜单"] --> B{"标记目标类型"}
    B -->|"域名 (host)"| C["更新内存 hostColors[lowercaseHost]"]
    B -->|"单条 (entry.id)"| D["更新内存 entryColors[entry.id]"]
    C --> E["计算有效颜色: entryColors[id] ?? hostColors[host] ?? null"]
    D --> E
    E --> F["域名树色标 + 虚拟列表 v-memo 即时重绘"]
    E --> G["顶部过滤栏按 colors[] / onlyMarked 过滤右侧列表"]
    H["删除 / 清空 / 滑窗裁剪"] --> I["同步清理对应 hostColors 与 entryColors"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 预设色板与双主题 Token | 固定 6 色预设（色轮均匀分布）：`red` / `amber` / `green` / `cyan` / `blue` / `purple`，在 `tokens.css` 与 `dark.css` 统一定义 `--sm-mark-<color>-dot`、`--sm-mark-<color>-bg`、`--sm-mark-<color>-bg-hover` 及亮黄勾号反差 Token `--sm-mark-amber-check`（双主题任意两色色相最小间隔 ≥ 28°），禁止在 `.vue` `<style scoped>` 中硬编码色值。 |
| `FR-02` | 左侧域名标记 | 域名树节点右键菜单顶部提供内联色点条（6 色 + 清除），再点击当前已选颜色等同清除；域名 key 按 `host.trim().toLowerCase()` 归一化；有色域名节点渲染圆点与柔和底色（选中聚焦态优先）；右侧同域名已有与新增请求自动联动着色。 |
| `FR-03` | 右侧单条标记 | 抓包行右键菜单顶部提供内联色点条（6 色 + 清除单条），仅修改 `entryColors[entry.id]`；若单条自身无色但继承了域名色，菜单标题旁提示「当前继承域名颜色」，并用淡虚线环区分继承色；清除单条标记后自动回退为域名颜色。 |
| `FR-04` | 有效颜色优先级与状态层次 | `resolveEntryColorMark` 严格执行「单条覆盖色 > 所属域名色 > `null`」。抓包行在 `.col-host` 前始终渲染紧凑圆点以保留颜色提示；`.cap-row.is-tls-failed`、`.cap-row.is-held`、`.cap-row.is-selected` 的视觉优先级高于普通标色底纹，挂起行若所属域名有色也同步展示色点。选中行与选中域名节点统一使用双主题高对比 Token（`--sm-row-selected-bg` / `--sm-row-selected-border` / `--sm-row-selected-halo`）：4px 主色左轨（域名节点 3px）+ 上下/四周选中边框 + 主文本/序号/计数提亮 + 标色圆点反差光环，并补充 `aria-selected` / `aria-current`。 |
| `FR-05` | 顶部按色过滤、多选批量操作与一键清空标记 | 过滤栏方法下拉后提供 6 个色点多选筛选按钮（OR 语义）与「已标记」快速筛选按钮；点击色点且当前为「已标记」时自动关闭「已标记」以避免语义混淆，切为「已标记」时自动清空具体色点；左侧域名树保持展示所有可见域名；点击「重置」清空 `colors` 与 `onlyMarked`。色标筛选组末尾提供常驻「清空标记」按钮（显示当前标记总数 `colorMarkCount`，无标记时禁用）；抓包行、域名树及列表空白区右键菜单同步提供「清空全部颜色标记」入口。抓包列表支持 `Shift+点击` 连续范围选、`Ctrl/Cmd+点击` 离散增删选、`Shift+↑/↓` 键盘扩选、`Ctrl/Cmd+A` 全选当前筛选结果、`Delete/Backspace` 批量删除与 `Esc` 取消多选；多选后通过右键菜单（右键已选行保持多选）与快捷键对当前可见已选集合执行批量标色/清除独立标记、批量导出 HAR 与批量删除（支持撤销/重做），不展示顶部多选提示条。左侧域名树同样支持 `Shift+点击` 连续范围选与 `Ctrl/Cmd+点击` 离散多选（联合过滤右侧抓包列表），右键多选域名时可批量标色/清除域名标记（接入统一撤销重做）、批量隐藏噪音域名与单步可撤销批量删除全部记录。 |
| `FR-06` | 生命周期、撤销/重做与内存清理 | 颜色映射仅存于 `useCaptureStore` 响应式内存（`hostColors`、`entryColors`），客户端重启自动失效。全部颜色标记动作（单域名标色/清除、单条行标色/清除、多选批量标色/清除、一键清空全部标记）均接入抓包统一撤销/重做时间线（`⌘Z`/`Ctrl+Z`、`⇧⌘Z`/`Ctrl+Shift+Z`、顶部菜单栏与命令面板），并与后端删除/清空操作按时间顺序交错；无变化 no-op 不入栈；撤销一键清空标记同步恢复按色筛选与「已标记」状态。`deleteEntries(ids)` 清理对应 `entryColors`；`deleteEntriesByHost(host)` 清理该域名 `hostColors` 与旗下全部 `entryColors`；`clearEntries()` 清空两张映射表并复位过滤；`flushBatchQueue()` 热窗裁剪时移除已被淘汰 `id` 的 `entryColors`；`clearAllColorMarks()` 一键清空两张映射表与颜色筛选并返回清空总数（> 0 时提示可撤销 Toast）。 |

### 4.1 桌面端交互规格（`simmock-desktop`）
- **入口位置**：
  - 左侧域名树节点右键菜单顶部内联色点条；
  - 右侧抓包表格行右键菜单顶部内联色点条；
  - 顶部多维过滤栏（方法下拉与「仅重放」之间）。
- **键盘与可达性**：色点筛选按钮均提供 `aria-pressed` 与双语 `title` 提示，清除按钮在无自身标记时禁用。
- **纯文本工作区落盘关系**：无（会话级纯内存态）。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期不涉及。

### 4.3 CLI 行为规格（`simmock-cli`）
- 本期不涉及。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 本期不涉及。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯前端内存结构**：
  - `captureHelpers.ts`：`CAPTURE_COLOR_MARKS`、`CaptureColorMark`、`CaptureColorState`、`normalizeCaptureHostKey`、`resolveEntryColorMark`，以及扩展 `CaptureClientFilter`（新增 `colors: CaptureColorMark[]`、`onlyMarked: boolean`）。
  - `stores/capture.ts`：`hostColors`、`entryColors` 两个 `ref<Record<string, CaptureColorMark>>({})` 响应式字典与对应 getter/setter/filter/cleanup 方法。
- **纯文本目录 / SQLite / 钥匙串**：均无变动。

### 5.3 服务端存储与接口（`simmock-server`）
- 本期不涉及。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为 |
| :--- | :--- | :--- |
| **空值 / 非法输入** | 空 `host` 或空 `entryId` 调用 `setHostColor` / `setEntryColor` | 直接忽略不写入脏键 |
| **大小写不一致** | 域名为 `API.Example.COM` 与 `api.example.com` | 统一经 `normalizeCaptureHostKey` 归一化，共享同一域名颜色 |
| **单条覆盖与回退** | 域名标红、单条标蓝、随后清除单条 | 单条先显蓝并命中蓝筛选；清除后立即回退红并命中红筛选 |
| **过滤互斥切换** | 先选「已标记」再点击红色色点；或先选红色再点「已标记」 | 自动互斥切换，避免用户看到矛盾组合 |
| **高吞吐滑窗裁剪** | 抓包超过 `memory_window_limit` 触发 FIFO 淘汰 | 同步回收已不在窗口内的 `entryColors` 键，防止长会话内存增长 |
| **向后兼容** | 外部调用 `filterCaptureEntries(entries, filter)` 未传第 3 参数 | 默认无颜色标记，行为兼容 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：仅存储 6 个固定颜色枚举与内存 `host` / `entryId` 键，不接触任何请求/响应载荷或凭据，无网络与磁盘输出。
- **权限与出站安全**：纯前端内存 UI 状态，不涉及 RBAC 或出站请求。
- **性能护栏**：虚拟列表 `cap-row` 的 `v-memo` 依赖数组显式纳入 `capture.getEffectiveEntryColor(row)`，确保改色即时刷新且不触发全量重绘；`filterCaptureEntries` 仅在启用 `onlyMarked` 或 `colors.length > 0` 时执行颜色查找，时间复杂度 `O(N)`。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T1`（纯前端 UI 组件、辅助函数与内存状态逻辑，不涉及判定内核、安全面或 DDL）。
- **Golden Tests 增量用例**：不涉及 `simmock-core`。
- **端到端验收清单**：
  - [ ] 左侧域名树右键标记/清除 6 色，域名项与右侧全部已有/新增同域名请求联动变色
  - [ ] 右侧单条右键标记/清除 6 色，优先覆盖域名颜色，清除后自动回退域名颜色
  - [ ] 顶部过滤栏支持多色 OR 筛选与「已标记」快速筛选，重置按钮一并复位
  - [ ] 过滤栏色标组与右键菜单（行/域名/空白区）提供一键清空全部颜色标记入口，显示当前标记数且清空后提示 Toast
  - [ ] 标色行与标色域名节点在选中态具备高对比度左轨、边界线、文字提亮与色点光环，浅/深双主题均满足 WCAG AA ≥ 4.5:1
  - [ ] 删除单条、删除域名、清空全部与滑窗淘汰均正确回收内存映射
  - [ ] `design-tokens.test.mts`、`workbench-hygiene.test.mts`、`capture-helpers-store.test.mts` 等全部单测、`vue-tsc --noEmit` 与 `vite build` 退出码均为 `0`
  - [ ] 用户手册 `docs/USER_MANUAL.md` 同步更新

---

## 9. 依赖、风险与拓扑交付计划

- **交付顺序**：仅 `simmock-desktop/frontend` 与 `simmock-desktop/docs` 单仓交付。
- **已知风险与缓解措施**：
  - *虚拟行改色不刷新* → 在 `cap-row` `v-memo` 数组中加入有效颜色值；
  - *选中/挂起行遮盖颜色* → 在 `.col-host` 前保留紧凑圆点，并调整 CSS 声明顺序保证状态边框优先；
  - *scoped CSS 裸色值拦截* → 所有色值集中在 `tokens.css` / `dark.css`。
- **待决问题（Open Questions）**：无。
