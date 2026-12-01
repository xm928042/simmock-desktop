# Vue 3 Desktop IDE Frontend (`frontend`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建基于 Vue 3 + TypeScript + Monaco + Element Plus 的四区双态桌面 IDE 前端 `frontend/`，严格落地 `MASTER.md` 视觉系统（与 `SimMock Server` 家族一致、Light/Dark 双主题无闪屏、macOS/Windows/Linux 三端适配、多分辨率容器查询自适应），并接通 Sidecar 多端口控制、cURL/HAR 导入、代理调试与实时流量 SSE。

**Architecture:** 复用 `SimMock` 现有的纯 TS 模板补全与匹配规则工具层（保留全部对应单元测试），视图与 Pinia 状态层面向桌面三栏 IDE + 底部实时流量抽屉全新精简重写；所有外观通过 `--sm-*` CSS Token 与 `<html data-theme>` / `<html data-platform>` 驱动，通过 `desktopBridge` 抽象兼容 Tauri IPC 运行态与纯浏览器开发联调态。

**Tech Stack:** Vue `^3.4`、TypeScript `^5.4`、Vite `^5.2`、Pinia `^2.1`、Element Plus `^2.7`、`monaco-editor`、`vue-i18n`、`lucide-vue-next`、`@fontsource/inter`、`@fontsource/jetbrains-mono`、`@tauri-apps/api`、Playwright

**Spec:**
- 功能与架构：[2026-12-01-simmock-desktop-design.md](../specs/2026-12-01-simmock-desktop-design.md)（§3.2、§3.3、§7.1、§7.2-A、§7.3）
- 桌面端视觉与跨端设计系统真源：[MASTER.md](../../design-system/simmock-desktop/MASTER.md)

## Global Constraints

- **严格遵守 [MASTER.md](../../design-system/simmock-desktop/MASTER.md)**：所有样式引用 `--sm-*` token；严禁在 `.vue` `<style scoped>` 中硬编码色值（hex/rgb）或单写深色覆盖。
- **零 Emoji 图标**：全站结构性图标统一使用 `lucide-vue-next`（`stroke-width: 1.75`），伴随文字加 `aria-hidden="true"`，纯图标按钮必含 `aria-label` + 含快捷键提示的 Tooltip。
- **三端字体与 WebView 红线**：自托管 `Inter`（latin）+ `JetBrains Mono`（数值加 `tabular-nums`）+ OS 原生中文栈；全局 `font-synthesis-weight: none`；`-webkit-font-smoothing: antialiased` 仅限 `min-resolution: 2dppx`；持久面板禁用 `backdrop-filter: blur()`；`scrollbar-gutter: stable` 应用于滚动列表；Monaco 一律开启 `fixedOverflowWidgets: true` 并使用 `--sm-z-monaco-widget: 60`。
- **令牌内存态原则**：`X-Sidecar-Token` 仅存在前端内存变量中（经 Tauri `get_sidecar_connection` 获取），**严禁**写入 `localStorage` / `sessionStorage`。
- **无管理后台残留**：不迁移任何登录页、JWT、401 踢出、RBAC 指令、用户管理、审计日志视图。

## Review Focus

1. `X-Sidecar-Token` 仅在内存态持有：任何代码路径不得把 `token` 存入 `localStorage` / `sessionStorage` / URL 查询参数（SSE 改用先换取短期一次性票据）。
2. File Watcher 推送热重载事件时，若用户当前在 Monaco/表单中有未保存编辑草稿，必须弹出非破坏性冲突提示条（「保留本地编辑 / 加载磁盘新版」），绝不静默覆盖用户输入。
3. 实时流量 SSE 抽屉在高频压测流量涌入时必须采用固定上限环形缓冲（默认 500 条）防止 DOM 与内存膨胀，并在 Sidecar 重启或网络波动时按指数退避自动重连。
4. 多分辨率与跨 OS 一致性：Compact（`1024×680`、`1280×720`）下顶栏多服务胶囊超出宽度的部分自动折叠进 `+N 服务` 弹层永不折两行，主工作区容器 `< 820px` 自动从左右分栏切为上下堆叠/子 Tab，macOS 顶栏左侧留出 `78px` 红绿灯安全区且 Windows/Linux 滚动条不触发内容横跳。
5. Light / Dark 双主题下（含首屏启动同步防白闪）所有文本对比度 ≥ 4.5:1、`:focus-visible` 焦点环可见且不被粘性头部或分栏遮挡。

---

### Task 1: 初始化 `frontend/` 骨架、桌面桥接抽象与 Sidecar API 客户端

**Files:**
- Create: `frontend/package.json`
- Create: `frontend/tsconfig.json`
- Create: `frontend/vite.config.ts`
- Create: `frontend/src/services/desktopBridge.ts`
- Create: `frontend/src/services/sidecarClient.ts`
- Create: `frontend/src/i18n/index.ts`（`zh-CN` / `en-US` 基础框架）
- Test: `frontend/scripts/sidecar-client.test.mts`

**Interfaces:**
- Consumes: Tauri IPC commands（`get_sidecar_connection`, `get_platform_info`, `pick_folder`, `pick_file`, `save_file`, `set_secret`, `delete_secret`, `list_secret_keys`）
- Produces:
  - `interface DesktopBridge { isTauri(): boolean; getSidecarConnection(): Promise<{ port: number; token: string }>; getPlatformInfo(): Promise<{ os: "macos" | "windows" | "linux"; keyringFallbackActive: boolean }>; pickFolder(): Promise<string | null>; ... }`
  - `class SidecarClient`: `request<T>(method, path, body?)`, `openTrafficStream(onEvent, onError)`（先请求 `POST /api/control/sse-ticket` 再连 `GET /api/control/traffic/stream?ticket=...`）

- [ ] **Step 1: 编写失败测试（Review Focus #1）**

在 `frontend/scripts/sidecar-client.test.mts` 写入 Node 测试：模拟 `getSidecarConnection()` 返回 `{ port: 43123, token: "sec-abc" }`，校验 `SidecarClient` 自动附加 `X-Sidecar-Token` 头，且调用前后 `globalThis.localStorage` / `sessionStorage` 均未写入任何 token 字符串。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/sidecar-client.test.mts`  
Expected: FAIL

- [ ] **Step 3: 初始化 `frontend/` 配置并实现 `desktopBridge.ts` 与 `sidecarClient.ts`**

`package.json` 包含 `vue`, `pinia`, `element-plus`, `monaco-editor`, `vue-i18n`, `lucide-vue-next`, `@fontsource/inter`, `@fontsource/jetbrains-mono`, `@tauri-apps/api` 及 dev 依赖 `vite`, `typescript`, `vue-tsc`, `playwright`；`desktopBridge.ts` 在非 Tauri 浏览器环境读取 `VITE_SIDECAR_URL` / `VITE_SIDECAR_TOKEN` 方便纯网页开发调试。

- [ ] **Step 4: 安装依赖并复跑测试**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && npm install && node --experimental-strip-types scripts/sidecar-client.test.mts`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/package.json frontend/tsconfig.json frontend/vite.config.ts frontend/src/services frontend/src/i18n frontend/scripts/sidecar-client.test.mts
git commit -m "feat(frontend): initialize Vue 3 frontend, desktopBridge, and memory-only SidecarClient"
```

---

### Task 2: `MASTER.md` 双主题设计系统与跨 OS 平台底座

**Files:**
- Create: `frontend/index.html`（含首屏同步主题读取防白闪脚本）
- Create: `frontend/src/styles/tokens.css`（Light Mode `--sm-*` 变量、字体、间距、圆角、z-index、DPI 平滑与 `prefers-reduced-motion`）
- Create: `frontend/src/styles/dark.css`（Dark Mode `:root[data-theme="dark"]` 与 `color-scheme: dark`）
- Create: `frontend/src/styles/element-bridge.css`（Element Plus `--el-*` 与 `--sm-*` 映射）
- Create: `frontend/src/styles/platform.css`（`data-platform="macos|windows|linux"` 标题栏缩进、跨端滚动条 `scrollbar-gutter: stable`）
- Create: `frontend/src/stores/theme.ts`（`useThemeStore`: `light | dark | system` + Monaco 主题定义 `simmock-light` / `simmock-dark`）
- Create: `frontend/src/utils/shortcut.ts`（`formatShortcut(action, platform)`）
- Test: `frontend/scripts/design-tokens.test.mts`

**Interfaces:**
- Consumes: `MASTER.md` 全部颜色/对比度/平台规范、`desktopBridge.getPlatformInfo()`
- Produces:
  - `useThemeStore()`（`mode: Ref<"light" | "dark" | "system">`, `resolvedTheme: ComputedRef<"light" | "dark">`, `monacoThemeName: ComputedRef<"simmock-light" | "simmock-dark">`, `setMode(mode)`）
  - `formatShortcut(action: "search" | "save" | "send" | "toggleSidebar" | "toggleTraffic", os: "macos" | "windows" | "linux"): string`

- [ ] **Step 1: 编写失败测试（Review Focus #4、#5）**

在 `frontend/scripts/design-tokens.test.mts` 编写静态与计算测试：
- 解析 `tokens.css` 与 `dark.css` 全部 `--sm-text-*` / `--sm-primary` / HTTP method chip 与各自背景色组合，按 WCAG 2.1 相对亮度公式实算对比度必须全部 `>= 4.5`；
- 验证 `tokens.css` 包含 `font-synthesis-weight: none` 且 `-webkit-font-smoothing: antialiased` 仅出现在 `min-resolution: 2dppx` 媒体查询块内；
- 验证 `formatShortcut("search", "macos") === "⌘K"` 且 `formatShortcut("search", "windows") === "Ctrl+K"`；
- 扫描 `frontend/src/**/*.vue` 禁止出现 `<style scoped>` 内的裸 hex 颜色字面量与模板结构性 emoji 字符。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/design-tokens.test.mts`  
Expected: FAIL

- [ ] **Step 3: 严格按 `MASTER.md` §2–§5 实现样式底座、`index.html`、`theme.ts` 与 `shortcut.ts`**

在 `main.ts` 按固定顺序常载 `@fontsource/inter`、`@fontsource/jetbrains-mono`、`tokens.css`、`dark.css`、`element-bridge.css`、`platform.css`，杜绝按需注入引起闪烁；在 `theme.ts` 同步更新 `<html data-theme>` 并在修改时通知 Tauri 更新窗口背景。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/design-tokens.test.mts`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/index.html frontend/src/styles frontend/src/stores/theme.ts frontend/src/utils/shortcut.ts frontend/scripts/design-tokens.test.mts
git commit -m "feat(frontend): implement MASTER.md light/dark tokens, cross-OS typography, and theme store"
```

---

### Task 3: 纯净迁移并验证 `SimMock` 核心前端 TS 工具模块

**Files:**
- Create: `frontend/src/utils/tplCompletion.ts`
- Create: `frontend/src/utils/tplCompletionProvider.ts`
- Create: `frontend/src/utils/fnText.ts`
- Create: `frontend/src/utils/matchOps.ts`
- Create: `frontend/src/utils/matchRuleLabel.ts`
- Create: `frontend/src/utils/pickRule.ts`
- Create: `frontend/src/utils/previewMarkers.ts`
- Create: `frontend/src/utils/jsonPretty.ts`
- Create: `frontend/src/utils/httpBodyFormat.ts`
- Create: `frontend/src/utils/codeFormat.ts`
- Create: `frontend/scripts/migrated-utils.test.mts`

**Interfaces:**
- Consumes: `monaco-editor`（仅类型或 provider 注册接口）
- Produces: 原版 `SimMock/frontend/src/utils/` 的全部公开导出函数与补全提供器

- [ ] **Step 1: 从 `/Users/zhouxiongwang/Documents/SimMock/frontend/scripts/` 迁移对应单元测试并跑一次确认基线**

编写汇总入口 `frontend/scripts/migrated-utils.test.mts`，覆盖 `match-ops`、`pick-rule`、`http-body-format`、`tplCompletion`、`previewMarkers` 断言。

- [ ] **Step 2: 运行测试验证失败（工具文件尚未迁入）**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/migrated-utils.test.mts`  
Expected: FAIL

- [ ] **Step 3: 迁移纯 TS 工具模块并解除任何旧后台耦合（如 `router` / `auth`）**

确认新迁入文件零引用旧后台 store 或 `/api/v1/` 登录路径。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/migrated-utils.test.mts`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/utils frontend/scripts/migrated-utils.test.mts
git commit -m "feat(frontend): migrate core template completion and match rule TS utilities"
```

---

### Task 4: 四区响应式桌面 IDE 外壳（多服务顶栏 + 窄图标栏 + 可拖拽分栏）

**Files:**
- Create: `frontend/src/stores/workspaces.ts`
- Create: `frontend/src/stores/layout.ts`（持久化左树宽度、折叠态、流量抽屉高度与打开态）
- Create: `frontend/src/components/layout/TopServiceBar.vue`
- Create: `frontend/src/components/layout/NavRail.vue`
- Create: `frontend/src/components/layout/SplitResizer.vue`
- Create: `frontend/src/components/modals/PortConflictDialog.vue`
- Create: `frontend/src/App.vue`
- Create: `frontend/src/main.ts`
- Test: `frontend/scripts/layout-store.test.mts`

**Interfaces:**
- Consumes: `SidecarClient`, `desktopBridge`, `useThemeStore`, `MASTER.md` §4 容器查询断点
- Produces:
  - `useWorkspacesStore()`（工作区列表、活跃工作区、服务启停、端口冲突结构体 `portConflict`、自动打开默认 Demo 引导）
  - `useLayoutStore()`（`sidebarWidth` clamped `[200, 420]`, `sidebarCollapsed`, `trafficHeight` clamped `[120, 420]`, `trafficOpen`）

- [ ] **Step 1: 编写失败测试（Review Focus #4）**

在 `frontend/scripts/layout-store.test.mts` 测试：`setSidebarWidth(900)` 被 clamp 到 `420`，`setSidebarWidth(100)` 被 clamp 到 `200`；`computeVisibleServices(services, availableWidth)` 在 Compact 窄宽下正确把溢出服务放入 `overflowServices` 列表而不折行。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/layout-store.test.mts`  
Expected: FAIL

- [ ] **Step 3: 实现四区 IDE 外壳与容器查询响应式布局**

1. `.ide-shell` 与 `.ide-main` 设置 `container-type: inline-size`，严格按 `MASTER.md` §4 实现 `1024–1279` / `1280–1599` / `1600–2239` / `≥2240` 四档尺寸与溢出 `+N 服务` Popover；
2. `TopServiceBar.vue` 在 `data-platform="macos"` 时左侧留 `78px` 红绿灯安全区并支持空白区窗口拖拽；
3. 最左窄图标栏 4 项（`工作台`、`数据银行(v1.1占位提示)`、`历史日志`、`设置`）全部使用 `lucide-vue-next` 图标并带 `aria-label`；
4. `PortConflictDialog.vue` 接管 `PORT_IN_USE` 报错并展示「一键切换为建议端口（写入 `local_port_override`，不脏 Git）」与「写回项目默认端口」两个清晰动作。

- [ ] **Step 4: 运行测试与 `vue-tsc` 检查**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/layout-store.test.mts && ./node_modules/.bin/vue-tsc --noEmit`  
Expected: PASS（零 TS 错误）

- [ ] **Step 5: Commit**

```bash
git add frontend/src/App.vue frontend/src/main.ts frontend/src/stores/workspaces.ts frontend/src/stores/layout.ts frontend/src/components/layout frontend/src/components/modals/PortConflictDialog.vue frontend/scripts/layout-store.test.mts
git commit -m "feat(frontend): add responsive 4-zone IDE shell, top service bar, and port conflict modal"
```

---

### Task 5: 左侧工作区导航树、`Cmd/Ctrl+K` 命令面板、cURL/HAR/OpenAPI 导入导出与快速调试入口

**Files:**
- Create: `frontend/src/components/sidebar/WorkspaceTree.vue`
- Create: `frontend/src/components/modals/CommandPaletteModal.vue`（`Cmd/Ctrl+K` 模糊搜索 + 直接粘贴 cURL 识别入口）
- Create: `frontend/src/components/modals/CurlImportModal.vue`
- Create: `frontend/src/components/modals/ImportExportModal.vue`（`SimMock Server` `schema_version: 2` / OpenAPI 3 / HAR）
- Create: `frontend/src/components/modals/ParseErrorDrawer.vue`（展示损坏 JSON 文件与行号并一键定位打开）

**Interfaces:**
- Consumes: `useWorkspacesStore`, `SidecarClient`, `formatShortcut`
- Produces: 左侧工作区目录树（含 1 个「快速调试」草稿入口与外部 `parseErrors` 红色徽标提示）及全套导入导出交互模态框

- [ ] **Step 1: 编写 cURL 剪贴板识别与命令面板过滤测试**

在 `frontend/scripts/command-palette.test.mts` 测试粘贴多行 `curl -X POST ...` 自动识别为 cURL 动作提示，以及损坏文件计数徽标渲染逻辑。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/command-palette.test.mts`  
Expected: FAIL

- [ ] **Step 3: 实现导航树与导入导出组件**

`CommandPaletteModal` 支持 `Esc` 关闭与方向键/Enter 选择；cURL 弹窗支持选择「填入快速调试」或「创建为正式接口」；所有按钮/树节点图标使用 `lucide-vue-next` 且方法芯片禁止换行。

- [ ] **Step 4: 运行测试与 `vue-tsc` 检查**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/command-palette.test.mts && ./node_modules/.bin/vue-tsc --noEmit`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/sidebar frontend/src/components/modals/CommandPaletteModal.vue frontend/src/components/modals/CurlImportModal.vue frontend/src/components/modals/ImportExportModal.vue frontend/src/components/modals/ParseErrorDrawer.vue frontend/scripts/command-palette.test.mts
git commit -m "feat(frontend): add workspace tree, Cmd/Ctrl+K palette, cURL/HAR/OpenAPI modals"
```

---

### Task 6: 主工作区双态合一 —— 统一请求栏与 `Mock 规则与模板` Tab

**Files:**
- Create: `frontend/src/stores/editorDraft.ts`（跟踪脏状态与 File Watcher 热重载冲突检测）
- Create: `frontend/src/components/workbench/UnifiedRequestBar.vue`（环境一键切换 `Local Mock` / 自定义环境 + Method/Path + 发送）
- Create: `frontend/src/components/workbench/MockTemplateTab.vue`（Stub 列表、匹配条件编辑器、Monaco 模板编辑器、延迟与透传设置）
- Create: `frontend/src/components/workbench/MonacoTemplateEditor.vue`（`fixedOverflowWidgets: true` + `simmock-light`/`simmock-dark` 随 `useThemeStore` 自动切换）
- Test: `frontend/scripts/editor-draft.test.mts`

**Interfaces:**
- Consumes: `tplCompletionProvider`, `matchOps`, `useThemeStore`, `useWorkspacesStore`
- Produces: `useEditorDraftStore()`（`isDirty`, `externalUpdatePending`, `resolveConflict("keep_local" | "load_disk")`）

- [ ] **Step 1: 编写失败测试（Review Focus #2）**

在 `frontend/scripts/editor-draft.test.mts` 编写测试：当 `isDirty === true` 时收到 File Watcher `workspace_reloaded` 事件，断言当前草稿内容未被覆盖且 `externalUpdatePending === true`；仅当 `isDirty === false` 时才静默刷新编辑器内容。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/editor-draft.test.mts`  
Expected: FAIL

- [ ] **Step 3: 实现统一请求栏、Monaco 编辑器封装与 `MockTemplateTab.vue`**

Monaco 实例统一配置 `fixedOverflowWidgets: true` 与 `simmock-light` / `simmock-dark` 主题，注册 `tplCompletionProvider`；冲突提示条提供明确的「保留我的草稿」与「加载磁盘新版」双按钮。

- [ ] **Step 4: 运行测试与 `vue-tsc`**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/editor-draft.test.mts && ./node_modules/.bin/vue-tsc --noEmit`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/stores/editorDraft.ts frontend/src/components/workbench/UnifiedRequestBar.vue frontend/src/components/workbench/MockTemplateTab.vue frontend/src/components/workbench/MonacoTemplateEditor.vue frontend/scripts/editor-draft.test.mts
git commit -m "feat(frontend): add unified request bar, Monaco template tab, and reload conflict guard"
```

---

### Task 7: 主工作区 `调试与存 Stub` Tab 及环境与 Secret 管理

**Files:**
- Create: `frontend/src/components/workbench/DebugTab.vue`（Query/Header/Body 编辑 + 真实响应查看 + 一键「存为 Stub」）
- Create: `frontend/src/components/workbench/QuickDebugView.vue`（1 个轻量「快速调试」草稿与历史面板，支持一键归档入当前项目）
- Create: `frontend/src/components/modals/EnvironmentManagerModal.vue`（普通环境变量写 `simmock.project.json`，私密变量勾选 `isSecret` 经 `desktopBridge.setSecret` 写入 OS 钥匙串）

**Interfaces:**
- Consumes: `SidecarClient.proxySend`, `desktopBridge`, `useWorkspacesStore`, `MASTER.md` §4 `.ide-main < 820px` 响应式双栏/堆叠规则
- Produces: 调试与存 Stub 完整闭环 UI

- [ ] **Step 1: 编写环境 Secret 分离序列化单测**

在 `frontend/scripts/env-secrets.test.mts` 测试保存环境时 `isSecret: true` 的变量值绝不出现在写向 `simmock.project.json` 的 payload 中（只保留在 `secret_keys` 列表），明文仅传给 `desktopBridge.setSecret`。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/env-secrets.test.mts`  
Expected: FAIL

- [ ] **Step 3: 实现 `DebugTab.vue`、`QuickDebugView.vue` 与 `EnvironmentManagerModal.vue`**

`.ide-main` 容器宽 `< 820px` 时自动将请求区与响应区切为上下堆叠/子 Tab 切换；按钮与标签统一 `--sm-*` token。

- [ ] **Step 4: 运行测试与 `vue-tsc`**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/env-secrets.test.mts && ./node_modules/.bin/vue-tsc --noEmit`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/workbench/DebugTab.vue frontend/src/components/workbench/QuickDebugView.vue frontend/src/components/modals/EnvironmentManagerModal.vue frontend/scripts/env-secrets.test.mts
git commit -m "feat(frontend): add proxy debug tab, quick scratchpad, and keychain-backed env manager"
```

---

### Task 8: 实时流量 SSE 抽屉、历史日志、设置页与 Playwright 5 分辨率 × 双主题视觉审计

**Files:**
- Create: `frontend/src/stores/traffic.ts`（500 条环形缓冲 + 指数退避 SSE 重连）
- Create: `frontend/src/components/traffic/LiveTrafficDrawer.vue`（过滤/仅未命中/清空/单点存为 Stub 或重放）
- Create: `frontend/src/views/LogsView.vue`（完整历史日志视图）
- Create: `frontend/src/views/SettingsView.vue`（外观主题 Light/Dark/System、出站黑名单、日志保留策略、中英文切换、关闭窗口最小化到托盘选项，内容容器 `max-width: 960px`）
- Create: `frontend/scripts/audit-desktop-layout.mjs`（Playwright 5 分辨率 × 2 主题布局审计脚本）
- Modify: `frontend/package.json`（加入 `test` 与 `test:audit-layout` 脚本）

**Interfaces:**
- Consumes: `SidecarClient.openTrafficStream`, `useThemeStore`, `MASTER.md` §6 验收矩阵
- Produces: 完整前端可构建产物 `dist/` 与自动化多分辨率/双主题布局审计门禁

- [ ] **Step 1: 编写环形缓冲与重连退避测试（Review Focus #3）**

在 `frontend/scripts/traffic-store.test.mts` 测试连续推入 650 条流量事件后，列表长度稳定封顶为 `500`（保留最新 500 条）；模拟断线回调验证退避间隔从 `500ms` 递增且有上限。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && node --experimental-strip-types scripts/traffic-store.test.mts`  
Expected: FAIL

- [ ] **Step 3: 实现 `traffic.ts`、`LiveTrafficDrawer.vue`、`LogsView.vue`、`SettingsView.vue` 与 `audit-desktop-layout.mjs`**

在 `audit-desktop-layout.mjs` 中拉起 Vite dev/preview（使用 Mock Sidecar 响应拦截或本地测试 Sidecar），遍历 **5 档桌面分辨率（`1024×680`、`1280×720`、`1440×900`、`1920×1080`、`2560×1440`）× 2 套主题（`light` / `dark`）**，校验零横向溢出、顶栏单行不折行、Compact 下堆叠可用、`:focus-visible` 不被遮挡、分栏拖拽/折叠持久化。

- [ ] **Step 4: 执行全部前端单测、TypeScript 编译、生产构建与 Playwright 10 组视觉审计**

Run:
```bash
cd /Users/zhouxiongwang/Documents/SimMock-Desktop/frontend && \
npm test && \
./node_modules/.bin/vue-tsc --noEmit && \
npm run build && \
npm run test:audit-layout
```
Expected: 全部单测、`vue-tsc`、`vite build` 及 10 组（5 分辨率 × 2 主题）Playwright 审计全 PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/stores/traffic.ts frontend/src/components/traffic frontend/src/views frontend/scripts/traffic-store.test.mts frontend/scripts/audit-desktop-layout.mjs frontend/package.json
git commit -m "feat(frontend): add live traffic SSE drawer, logs, settings, and 5-res x 2-theme Playwright audit"
```
