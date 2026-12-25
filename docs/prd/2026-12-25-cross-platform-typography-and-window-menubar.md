# 跨端字体统一与 Windows/Linux 一体式标题菜单栏 产品需求文档（PRD）

> **功能标识**：`cross-platform-typography-and-window-menubar`  
> **创建日期**：`2026-12-25`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. **Windows 端字体风格与 macOS 差异极大、观感粗糙**：
     - 等宽字体栈 `--sm-font-mono` 及 Monaco 编辑器配置仅包含西文等宽字体与泛族 `monospace`，在 macOS 下会回退至 `PingFang SC`，但在 Windows WebView2 下会直接回退到点阵宋体 `NSimSun` / `SimSun`；同时抓包工作台表头、过滤计数、耗时图例、搜索框等中文 UI 元素误挂了 `.sm-mono`，导致界面出现大面积宋体文字。
     - 西文已内嵌 `Inter`，但中文依赖操作系统各自字体，且全局启用 `font-synthesis-weight: none`。macOS `PingFang SC` 具备完整 300–600 字重，而 Windows `Microsoft YaHei UI` 仅有 `400` / `700` 两档，导致全站高频使用的 `500` / `600` 字重塌陷或跳变，产生严重的中英文视觉断层。
     - `@fontsource/jetbrains-mono` 仅引入了 `400` 与 `500` 字重，方法徽标与 KPI 数字的 `600` / `700` 档位在禁用伪粗体时被静默降级。
  2. **Windows 端缺乏类似 macOS 的应用菜单栏**：Windows 原生窗口默认只有单一系统标题栏（`SimMock` + 最小化/最大化/关闭），缺乏「文件 / 编辑 / 视图 / Mock / 抓包 / 窗口 / 帮助」等高频桌面应用菜单入口；若采用原生 Win32 菜单条，则会与暗黑/浅色工作台主题及自定义字体割裂，并额外占用一行垂直空间。
  3. **Windows 原始路径前缀外露**：底部状态栏与工作区路径提示直接显示 Rust `canonicalize()` 产出的 `\\?\C:\...` 扩展长度路径前缀，影响可读性。
- **目标用户与使用场景**：覆盖 macOS、Windows 与 Linux 三端开发者与测试工程师，在接口调试、Mock 编排、HTTP/HTTPS 抓包、压测与团队同步等全日常工作流中持续生效。
- **核心价值与成功指标**：
  - 三端西文、中文、数字与等宽代码字体与 `400/500/600/700` 字重 100% 离线统一，彻底消除 Windows 宋体回退与字重断层；
  - Windows / Linux 获得与主题和字体无缝一体的 `34px` 顶部标题菜单栏，能力与 macOS 原生菜单栏对齐；
  - macOS 保持零回归（保留系统原生顶部菜单栏与 `Overlay` 交通灯）；
  - 状态栏与路径提示不再暴露 `\\?\` 前缀。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 引入离线自托管 `@fontsource-variable/noto-sans-sc`（`100–900` 可变字重），与 `@fontsource/inter`（`400–700`）和 `@fontsource/jetbrains-mono`（补齐 `400–700`）组成三端统一字体栈；
- 为 `--sm-font-mono` 与 Monaco Editor 显式配置中文无衬线回退，清理抓包界面中误挂 `.sm-mono` 的中文 UI 文案；
- 在 Windows / Linux 启用无原生窗口装饰的 `34px` 一体式自定义标题菜单栏（品牌图标 + 7 组下拉菜单 + 中央拖拽标题区 + 最小化/最大化还原/关闭按钮），并配套「关于 SimMock」弹窗；
- 为 Tauri 宿主补充最小权限集与 `app_quit` 优雅退出命令，并在启动显示窗口前完成去装饰与主题设置，消除启动闪现原生标题栏；
- 在展示层统一清洗 Windows `\\?\` 与 `\\?\UNC\` 路径前缀。

### 2.2 明确非目标（Non-Goals）
- 不修改 `simmock-core` 或 `simmock-server` 任何代码与契约；
- 不改变 macOS 的原生系统顶部菜单栏、`TitleBarStyle::Overlay` 与左侧 `78px` 交通灯安全区；
- 不实现自定义 Win32 Snap Layouts 悬停弹窗或系统级 DWM 亚克力特效；
- 不涉及抓包业务逻辑、数据库表结构或系统钥匙串机制变更。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为 **Windows 开发者**，我希望中文与英文字体、字重和代码字体在 Windows 与 macOS 上视觉一致，以便长时间调试和抓包时界面清晰精致。
- 作为 **Windows / Linux 开发者**，我希望窗口顶部拥有主题一致的一体式应用菜单栏（含文件 / 编辑 / 视图 / Mock / 抓包 / 窗口 / 帮助与窗口控制按钮），以便在不牺牲垂直空间的前提下快速执行常用操作。
- 作为 **macOS 开发者**，我希望升级后仍保持原有原生系统菜单栏和 Overlay 交通灯，同时享受三端统一的中文字体体系。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["应用启动"] --> B["Tauri 创建 hidden 主窗口"]
    B --> C{"检测目标平台"}
    C -->|"macOS"| D["保留 Overlay 交通灯 + 安装原生系统菜单栏"]
    C -->|"Windows / Linux"| E["调用 set_decorations(false) + 设深色主题"]
    D --> F["恢复并校验窗口边界后 show()"]
    E --> F
    F --> G["前端加载 Inter + Noto Sans SC Variable + JetBrains Mono"]
    G --> H{"clientPlatform === macos?"}
    H -->|"是"| I["直接渲染 TopWorkbenchBar (78px 留白)"]
    H -->|"否"| J["顶部渲染 DesktopWindowBar (34px 一体式菜单栏)"]
    J --> K["点击菜单 / 快捷键 / 窗口控制"]
    K --> L["编辑指令保持焦点执行 / 业务动作复用 handleMenuAction / 退出走 app_quit"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 三端离线字体栈 | 引入 `@fontsource-variable/noto-sans-sc` 与 `@fontsource/jetbrains-mono` 的 `600`/`700` 字重；`--sm-font-sans` 以 `'Inter'`, `'Noto Sans SC Variable'` 为主链，确保 100% 离线可用且三端中英文字形与 `400/500/600/700` 字重一致。 |
| `FR-02` | 等宽与 Monaco 中文回退 | `--sm-font-mono` 与 `MonacoTemplateEditor` 的 `fontFamily` 均在西文等宽字体后显式追加 `'Noto Sans SC Variable'`, `'Noto Sans SC'`, `'PingFang SC'`, `'Microsoft YaHei UI'`，严禁回退至 `NSimSun` / `SimSun`。 |
| `FR-03` | 抓包中文 `.sm-mono` 清理 | 清理 `TrafficCaptureWorkbenchPane.vue` 中表头、过滤统计（改为 `sm-tabular`）、五段耗时阶段名（仅数值保持 `sm-mono-num`）与过滤输入框的 `.sm-mono` 误用。 |
| `FR-04` | Windows/Linux 一体式标题菜单栏 | 高度固定 `34px`（`--sm-windowbar-h`），背景 `--sm-wb-panel-alt`，底边 `1px solid --sm-wb-border-subtle`；左侧品牌 SVG 图标 + 7 组 `role="menubar"` 菜单，中间 `data-tauri-drag-region` 可拖拽标题区（支持双击最大化/还原），右侧 `46×34px` 最小化 / 最大化还原 / 关闭按钮。 |
| `FR-05` | 菜单组与交互细节 | 涵盖文件、编辑、视图、Mock、抓包、窗口、帮助 7 组完整功能与动态 `checked`/`disabled` 状态；全部按钮与菜单项使用 `@mousedown.prevent` 保护输入/Monaco 焦点；支持展开时悬停切换、`ArrowLeft/Right/Up/Down`、`Enter/Space`、`Escape`、点击外部与窗口失焦关闭。 |
| `FR-06` | macOS 原生菜单栏零回归 | `src-tauri/src/menu.rs` 仅在 `#[cfg(target_os = "macos")]` 调用 `app.set_menu(...)` 并为 `about` 填充应用名与版本号；Windows/Linux 不再挂载原生菜单条避免双菜单栏；前端仅在 `clientPlatform !== 'macos'` 挂载 `DesktopWindowBar`。 |
| `FR-07` | 优雅退出命令 `app_quit` | 新增 Tauri IPC 命令 `app_quit`，调用 `request_graceful_exit`，供 Windows/Linux「文件 → 退出 SimMock」与 `Ctrl+Q` 执行完整退出（不受托盘最小化设置拦截）。 |
| `FR-08` | 关于弹窗 `AboutModal` | 展示品牌 SVG 图标、应用名、动态版本号（Tauri 下通过 `getVersion()` 读取，浏览器降级 `'1.0.0'`）、说明、运行平台与「打开日志目录」按钮，全量使用语义 CSS Token。 |
| `FR-09` | Windows 路径前缀清洗 | 新增纯函数 `formatDisplayPath()`，将 `\\?\UNC\server\share` 转为 `\\server\share`、`\\?\C:\...` 转为 `C:\...`，其余路径原样返回；应用于状态栏与顶栏工作区路径提示。 |

### 4.1 桌面端交互规格（`simmock-desktop`）
- **入口位置**：Windows / Linux 位于主壳 `.sm-workbench-shell` 最顶部（`TopWorkbenchBar` 之上，`34px`）；非最大化时外框保留 `1px solid var(--sm-wb-border-strong)`，最大化时移除边框避免多余像素线。
- **快捷键对齐**：菜单右侧统一显示 `Ctrl+*` 提示；`Ctrl+Q` 在非 macOS 直接触发 `app_quit`。
- **关于弹窗**：通过「帮助 → 关于 SimMock」打开，支持 `Esc` 与遮罩点击关闭，纳入 `workbench.hasOpenModal` 门禁。

### 4.2 服务端与 CLI 规格
- 不涉及 `simmock-server` 与 `simmock-cli` 改动。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 无改动。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **Tauri 配置与权限**：`tauri.conf.json` 增加 `"visible": false`（启动流程全部路径均会显式 `show()`）；`capabilities/default.json` 增补最小化/最大化/还原/切换最大化/关闭/查询最大化状态 6 项窗口权限。
- **Tauri IPC 增量**：新增 `app_quit`（`HOST_IPC_COMMANDS` 由 `116` 增至 `117`）。
- **纯文本工作区 / SQLite / 钥匙串**：无变动。

### 5.3 服务端存储与接口（`simmock-server`）
- 无改动。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范 |
| :--- | :--- | :--- |
| **浏览器预览态** | 非 Tauri 环境以 `data-platform="windows"` 预览 | 窗口控制按钮与 `getVersion()` 安全降级为 no-op / `'1.0.0'`，不抛未捕获异常 |
| **编辑菜单焦点** | 在输入框或 Monaco 内点击「编辑 → 复制/粘贴/撤销」 | `@mousedown.prevent` 阻断菜单抢焦，确保当前选区与编辑器命令正常生效 |
| **非活跃工作区 / 无侧边栏** | 无活跃工作区时打开 Mock 菜单，或在抓包/同步页打开视图菜单 | 对应菜单项自动 `disabled`，避免无效操作 |
| **Windows 扩展路径** | `\\?\C:\Users\demo`、`\\?\UNC\srv\share\proj` | 展示层自动去除 `\\?\` 前缀，不修改底层持久化真实路径 |
| **高 DPI 与暗色边框** | Windows 非最大化暗色窗口叠加暗色桌面背景 | 外壳提供 `1px solid var(--sm-wb-border-strong)` 清晰边界，最大化时移除 |

---

## 7. 安全、权限与性能约束

- **最小权限原则**：`capabilities/default.json` 仅授予自定义标题栏必需的 6 项窗口控制权限，不扩大文件系统、网络或 Shell 权限。
- **Secret 零泄露**：菜单栏、关于弹窗及路径展示清洗均不涉及密钥、Token 或明文凭据；`AboutModal` 仅展示版本号与平台名。
- **离线字体体积与加载性能**：`@fontsource-variable/noto-sans-sc` 通过 `unicode-range` 自动按需分片为 `woff2-variations`（打包后总计约 `4.8 MB`，首屏仅按实际出现的汉字子集加载，100% 离线可用且符合 CSP `font-src 'self' data:`）。
- **无障碍与视觉约束**：全部菜单使用 `role="menubar"` / `role="menu"` / `role="menuitem"` / `role="menuitemcheckbox"` 与 `aria-expanded` / `aria-checked`；`<style scoped>` 严格零硬编码色值、零 emoji、零 `backdrop-filter: blur()`。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T1`
- **自动化测试覆盖**：
  - `frontend/scripts/app-menu-bar.test.mts`：验证 7 组菜单结构、动态 `checked`/`disabled` 状态、最大化标签切换与双语标签完整性；
  - `frontend/scripts/design-tokens.test.mts`：断言字体栈包含 `Noto Sans SC Variable`（含 `--sm-font-mono`）、`main.ts` 导入全部必要字体切片、`DesktopWindowBar.vue` 与 `AboutModal.vue` 符合 Token/零 emoji/零 blur 规范；
  - `frontend/scripts/workspace-path.test.mts`：断言 `formatDisplayPath` 处理 `\\?\C:\...`、`\\?\UNC\...` 与 POSIX 路径；
  - `frontend/scripts/host-client.test.mts`：断言 `117` 条 IPC 命令全注册并覆盖 `appQuit()`；
  - `frontend/scripts/workbench-hygiene.test.mts`：断言中英 i18n 100% 键对称、占位符一致、零版本后缀词元。
- **端到端验收清单**：
  - [ ] `cd simmock-desktop/frontend && npm test && ./node_modules/.bin/vue-tsc --noEmit && npm run build` 退出码 0
  - [ ] `cd simmock-desktop/src-tauri && cargo test && cargo clippy --all-targets -- -D warnings` 退出码 0
  - [ ] 构建产物 `dist/assets/style-*.css` 确认包含 `Noto Sans SC Variable` `@font-face` 与 `--sm-font-mono` 中文回退链
  - [ ] `MASTER.md` 与 `docs/USER_MANUAL.md` 同步更新

---

## 9. 依赖、风险与拓扑交付计划

- **交付顺序**：仅单仓 `simmock-desktop`：PRD 与设计系统 → 字体栈与路径清洗 → Rust 宿主适配 → 前端标题菜单栏与关于弹窗 → 测试、文档与独立审修。
- **已知风险与缓解**：
  - Windows `visible: false` 依赖启动路径必达 `window.show()`：`restore_and_sanitize_main_window` 全部分支均已显式调用 `window.show()`；
  - Vite `cssCodeSplit: false` 下引入可变中文字体：CSS 中保留 `unicode-range` 切片，WebView2 仅解码命中字符集的分片，不影响首屏加载。
- **待决问题（Open Questions）**：无。
