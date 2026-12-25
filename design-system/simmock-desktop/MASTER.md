# Design System Master: SimMock Desktop

> **Source of Truth**: `design-system/simmock-desktop/MASTER.md`  
> **Derived From**: `/ui-ux-pro-max`（Minimalism & Swiss Style + Developer Tool / IDE + Developer Mono + Vue 3 / UX / Icons 规则）× `SimMock Server` 现有视觉语言（`DESIGN.md`、`theme.css`、`dark.css`）  
> **Applies To**: `SimMock-Desktop` 全部视图、弹窗、抽屉、Monaco 编辑器与 Element Plus 组件  
> **Overrides Pattern**: 若单页面需要局部偏离，仅在 `design-system/simmock-desktop/pages/<page-slug>.md` 声明并注明理由；无页面覆盖文件时一律严格遵守本文件。

---

## 1. 设计定位与总体一致性原则（Brand DNA）

### 1.1 风格与设计刻度（Design Dials）

| 维度 | 设定 | 工程含义 |
| :--- | :--- | :--- |
| **Style** | Minimalism & Swiss Style（「精密工作台」） | 平面优先、1px 发丝线分隔、低噪音高信息密度、零装饰插画 |
| **Variance** | `3/10`（Centered / Minimal） | 布局秩序可预测，控件停在固定锚点，不随状态跳动 |
| **Motion** | `2/10`（Subtle） | 仅保留 120–180ms 功能性反馈与面板切换，`prefers-reduced-motion` 下全关 |
| **Density** | `8/10`（Dense / Workbench） | 默认高密度 IDE 尺度（控件高 30px / 工具栏 26px / 树节点 28px） |

### 1.2 与 `SimMock Server` 家族一致性红线

1. **同源视觉基因**：沿用 `SimMock Server` 的冷石墨中性板 + 单一工程蓝强调色（浅色 `#2f6690` / 深色 `#8fb3d9`）+ 1px 发丝线平面优先，开发者在 `SimMock` 桌面端与 `SimMock Server` 团队版之间切换时零割裂感。
2. **一像素层级规则（One-Pixel Hierarchy Rule）**：页面/区块标题固定 `14px/600`，副标题 `13px/400`，正文 `13px/400`，辅助标签 `12px/500`，分组微标 `11px/600`，代码/等宽 `12.5px/400`。层级依靠字重、颜色与 1px 分隔建立，禁止放大标题至 20px+ 制造营销感。
3. **单一强调色原则（The One Signal Rule）**：工程蓝仅用于「主操作 / 当前选中 / 聚焦环 / 可跳转链接」；运行状态、HTTP 方法、告警与错误一律使用独立语义色。
4. **平面优先原则（Flat-By-Default）**：静止工作区面板（顶栏、窄图标栏、目录树、主编辑区、流量抽屉）不加阴影，仅用 `1px solid var(--sm-border)` 分隔；阴影仅用于脱离平面的浮层（弹窗、Popover、下拉菜单、命令面板、Toast）。
5. **CSS Token 唯一真源**：
   - 全部色值、间距、圆角、字号、z-index 定义在 `tokens.css`（`:root`）与 `dark.css`（`:root[data-theme="dark"]`）的 `--sm-*` 变量中；
   - Element Plus（`--el-*`）与 Monaco Editor 主题（`simmock-light` / `simmock-dark`）均从 `--sm-*` 派生；
   - **严禁在 `.vue` `<style scoped>` 中硬编码颜色字面量（hex/rgb）或单独编写深色模式覆盖**（Teleport 弹层超出 scoped 作用域且极易漂移）。

---

## 2. 双主题语义 Token 表（Light / Dark / System Auto）

### 2.1 主题挂载与首屏防闪屏（Zero FOUC）

- 挂载属性：`<html data-theme="light">` 或 `<html data-theme="dark">`，支持三种用户设置：`light` / `dark` / `system`（跟随 OS `prefers-color-scheme`）。
- **防白闪双保险**：
  1. `frontend/index.html` `<head>` 内联同步脚本在 Vue 挂载前读取主题偏好并立即设置 `document.documentElement.dataset.theme` 与 `background-color`；
  2. Tauri Rust 创建主窗口时同步传入与当前主题匹配的原生窗口底色（浅色 `#f8fafc` / 深色 `#17181b`），避免 Windows WebView2 / macOS WKWebView 启动瞬间白屏闪烁。
- **对比度红线**：所有正文、次级文字与占位说明均按 WCAG 2.1 AA（正常文本 ≥ 4.5:1，非文本控件边界/图标 ≥ 3:1）实算校验，不凭肉眼猜测。

### 2.2 语义颜色 Token 对照表

| Token | Light Mode (`:root`) | Dark Mode (`:root[data-theme="dark"]`) | 用途与对比度备注 |
| :--- | :--- | :--- | :--- |
| `--sm-bg-canvas` | `#f8fafc` | `#17181b` | 应用底层画布、最左窄图标栏、表头底 |
| `--sm-bg-surface` | `#ffffff` | `#1d1e22` | 主工作面、左侧目录树、输入框、面板底 |
| `--sm-bg-subtle` | `#f1f5f9` | `#24262b` | Hover 底、非激活 Tab、凹陷工具条、禁用底 |
| `--sm-bg-elevated` | `#ffffff` | `#2a2d34` | 弹窗、命令面板、Popover、下拉浮层底 |
| `--sm-border` | `#e2e8f0` | `#2e3036` | 1px 主分栏线、面板与输入框边框 |
| `--sm-border-subtle` | `#f1f5f9` | `#26282d` | 面板内次级分割线、表格行分隔 |
| `--sm-border-strong` | `#cbd5e1` | `#3a3d45` | 输入框 Hover 边、拖拽把手激活边 |
| `--sm-text-primary` | `#0f172a` | `#e9e7e2` | 标题与核心正文（Light 17.9:1 / Dark 13.7:1） |
| `--sm-text-regular` | `#334155` | `#d8d5cf` | 表单标签、树节点、常规正文（10.6:1 / 11.6:1） |
| `--sm-text-secondary` | `#5f6b7a` | `#a7a6a2` | 副标题、次级说明、表头文字（5.4:1 / 6.9:1） |
| `--sm-text-muted` | `#526071` | `#919ba8` | 占位符、分组微标、弱提示（Light ≥ 5.4:1 / Dark ≥ 5.1:1 across panels & elevated） |
| `--sm-primary` | `#2f6690` | `#8fb3d9` | 主按钮、激活态、焦点环、链接 |
| `--sm-primary-hover` | `#255578` | `#a8c6e6` | 主按钮与链接悬停态 |
| `--sm-primary-active` | `#1e465f` | `#6f96bd` | 主按钮按下态 |
| `--sm-primary-soft` | `#e8eef3` | `rgba(143, 179, 217, 0.14)` | 当前导航/选中行/主标签浅底 |
| `--sm-on-primary` | `#ffffff` | `#17181b` | 主色按钮上文字（Light 6.2:1 / Dark 8.6:1） |
| `--sm-success` | `#256b3a` | `#79c08a` | 运行中文字、2xx 状态、通过校验 |
| `--sm-success-soft` | `#e3efe5` | `rgba(121, 192, 138, 0.15)` | 运行中胶囊浅底 |
| `--sm-success-border` | `#b7ebc6` | `rgba(121, 192, 138, 0.45)` | 运行中胶囊描边 |
| `--sm-success-dot` | `#16a34a` | `#22c55e` | 端口运行状态小圆点（非文本 3:1+） |
| `--sm-warning` | `#8a5200` | `#d9a441` | 透传提示、未保存草稿、3xx/4xx 提示 |
| `--sm-warning-soft` | `#fdf8ec` | `rgba(217, 164, 65, 0.11)` | 告警标签浅底 |
| `--sm-warning-border` | `#ead8b1` | `rgba(217, 164, 65, 0.32)` | 告警标签与提示描边 |
| `--sm-warning-dot` | `#d97706` | `#f59e0b` | 告警状态圆点 |
| `--sm-danger` | `#b3352f` | `#ff8585` | 端口冲突、损坏 JSON、5xx、危险操作（实算 ≥ 4.5:1） |
| `--sm-danger-soft` | `#f7e5e3` | `rgba(255, 133, 133, 0.14)` | 错误徽标与危险态浅底 |
| `--sm-danger-border` | `#ebc2bd` | `rgba(255, 133, 133, 0.36)` | 错误徽标与危险按钮描边 |
| `--sm-danger-dot` | `#dc2626` | `#ef4444` | 错误/故障状态圆点 |
| `--sm-code-bg` | `#fafbfc` | `#16181d` | Monaco 编辑器与代码/JSON 预览底 |
| `--sm-code-border` | `#e2e8f0` | `#2e3036` | 代码容器边框 |
| `--sm-code-text` | `#24292f` | `#d4d4d4` | 代码正文 |
| `--sm-code-line-no` | `#64748b` | `#8b949e` | 代码行号 |

### 2.3 HTTP 方法芯片 Token（均 ≥ 4.5:1）

| 方法 | Light 文字 / 浅底 | Dark 文字 / 浅底 |
| :--- | :--- | :--- |
| `GET` | `#15803d` / `#dcfce7` | `#56d364` / `rgba(86, 211, 100, 0.14)` |
| `POST` | `#1d4ed8` / `#dbeafe` | `#a8c6e6` / `rgba(168, 198, 230, 0.14)` |
| `PUT` | `#a16207` / `#fef9c3` | `#e3b341` / `rgba(227, 179, 65, 0.14)` |
| `DELETE` | `#b91c1c` / `#fee2e2` | `#ff7b72` / `rgba(255, 123, 114, 0.14)` |
| `PATCH` | `#6d28d9` / `#ede9fe` | `#b8a0f0` / `rgba(184, 160, 240, 0.16)` |
| `HEAD` / `OPTIONS` | `#475569` / `#f1f5f9` | `#c9d1d9` / `rgba(201, 209, 217, 0.12)` |

### 2.4 阴影、圆角与间距 Token

- **阴影（仅浮层）**：
  - `--sm-shadow-popover`: Light `0 4px 12px rgba(15, 23, 42, 0.08)` / Dark `0 4px 16px rgba(0, 0, 0, 0.42)`
  - `--sm-shadow-modal`: Light `0 12px 32px rgba(15, 23, 42, 0.12)` / Dark `0 12px 32px rgba(0, 0, 0, 0.56)`
- **圆角**：`--sm-radius-sm: 4px`（芯片/输入内元素/小按钮）、`--sm-radius-md: 6px`（标准按钮/输入/菜单项）、`--sm-radius-lg: 8px`（面板卡片/Popover）、`--sm-radius-modal: 10px`（弹窗/命令面板）、`--sm-radius-pill: 999px`（状态胶囊）。
- **间距节奏（4px 基数）**：`--sm-space-1: 4px`、`--sm-space-2: 8px`、`--sm-space-3: 12px`、`--sm-space-4: 16px`、`--sm-space-5: 20px`、`--sm-space-6: 24px`。
- **控件密度**：标准输入框/下拉/主按钮高 `30px`；紧凑工具栏按钮/顶栏胶囊高 `26px`；树节点/表格紧凑行高 `28px`；图标按钮最小点击区 `28×28px`；顶栏统一 `--sm-topbar-h: 44px`。
- **动效与按压反馈**：统一 `--sm-ease-out: cubic-bezier(0.23, 1, 0.32, 1)`、`--sm-ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)`；按钮 `:active` 提供 `scale(0.97)` 微回弹；非高频弹窗/抽屉/Popover 均用合成层 `transform + opacity`（入场慢于退场），高频键盘触发 `CommandPaletteModal` 严格保持 `0ms` 瞬开；运行脉冲点使用 `::after` 合成层动画。

---

## 3. 跨操作系统显示与交互规范（macOS / Windows / Linux）

启动时通过 Tauri IPC `get_platform_info`（浏览器 dev 态按 UA 兜底）在根节点写入 `<html data-platform="macos|windows|linux">`。

### 3.1 字体栈与 DPI 清晰度策略

```css
:root {
  /* 三端统一离线自托管字体栈：
     西文与数字走静态 Inter（400/500/600/700），
     中文走可变字重 Noto Sans SC Variable（100–900，按 unicode-range 分片离线打包），
     彻底消除 Windows 下微软雅黑仅有 400/700 两档导致的字重断层与跨端观感割裂。 */
  --sm-font-sans:
    'Inter',
    'Noto Sans SC Variable',
    'Noto Sans SC',
    -apple-system,
    BlinkMacSystemFont,
    'PingFang SC',
    'Hiragino Sans GB',
    'Segoe UI',
    'Microsoft YaHei UI',
    'Microsoft YaHei',
    'Noto Sans CJK SC',
    sans-serif;

  /* 自托管 JetBrains Mono（400/500/600/700），显式追加中文无衬线回退，
     防止 Windows Chromium/WebView2 在中文字符处回退点阵宋体（NSimSun / SimSun）。 */
  --sm-font-mono:
    'JetBrains Mono',
    ui-monospace,
    'SFMono-Regular',
    Menlo,
    Consolas,
    'Liberation Mono',
    'Noto Sans SC Variable',
    'Noto Sans SC',
    'PingFang SC',
    'Microsoft YaHei UI',
    monospace;
}
```

- **禁止假粗体**：全局设置 `font-synthesis-weight: none;`，配合可变字重 `Noto Sans SC Variable` 与完整 `400/500/600/700` 档位的 `Inter` / `JetBrains Mono`，杜绝伪粗体发糊或字重塌陷。
- **平滑渲染按 DPI 隔离**：仅在 `@media (min-resolution: 2dppx)`（macOS Retina / 4K 高分屏）启用 `-webkit-font-smoothing: antialiased;`，**严禁**在 Windows 100% 1x DPI 下全局开启（会破坏 ClearType 亚像素清晰度）。
- **等宽对齐数字与中文排版隔离**：端口号（`:9001`）、HTTP 状态码（`200`）、耗时（`64ms`）、时间戳（`16:52:01`）与日志序号使用 `.sm-mono-num` / `.sm-mono`；纯中文列头、筛选计数与耗时阶段标签使用 `--sm-font-sans`（必要时配 `.sm-tabular`）。

### 3.2 三端窗口标题栏、快捷键与滚动条差异

| 维度 | macOS (WKWebView) | Windows (WebView2) | Linux (WebKitGTK) |
| :--- | :--- | :--- | :--- |
| **标题栏** | `titleBarStyle: "Overlay"` + 原生系统顶部菜单栏；顶栏左侧预留 `--sm-topbar-left-inset: 78px` 安全区 + `data-tauri-drag-region` 拖拽空白区 | 无原生装饰边框（`set_decorations(false)`）；顶部 `34px` 一体式自定义标题菜单栏（品牌图标 + 文件/编辑/视图/Mock/抓包/窗口/帮助菜单 + 拖拽标题区 + 最小化/最大化还原/关闭按钮），主题与字体 100% 统一；非最大化保留 1px 外框 | 无原生装饰边框（`set_decorations(false)`）；顶部 `34px` 一体式自定义标题菜单栏（与 Windows 对齐），顶栏左内距 `12px`；非最大化保留 1px 外框 |
| **快捷键显示** | `formatShortcut()` 输出 `⌘K` / `⌘S` / `⌘↵` / `⌘\` | 输出 `Ctrl+K` / `Ctrl+S` / `Ctrl+Enter` / `Ctrl+\` | 输出 `Ctrl+K` / `Ctrl+S` / `Ctrl+Enter` / `Ctrl+\` |
| **滚动条** | 覆层滚动条，配合 `::-webkit-scrollbar` 6px 细轨 | 经典占位滚动条，**必须**在树面板/流量表/滚动容器加 `scrollbar-gutter: stable` 防止内容横跳 | `scrollbar-width: thin` + `scrollbar-color` + `::-webkit-scrollbar` 双写兼容 |

### 3.3 三端 WebView 引擎防踩坑红线

1. **根布局锁定与 Flex 溢出防御**：`html, body, #app { height: 100%; width: 100%; overflow: hidden; margin: 0; }`；全部 Flex/Grid 子容器强制 `min-width: 0; min-height: 0;`，避免 WKWebView / WebKitGTK 下长 JSON 或长路径撑破分栏。
2. **明确 z-index 阶梯与 Monaco 浮层**：Monaco 实例化统一传 `fixedOverflowWidgets: true`；全站严禁随意写 `z-index: 9999`，统一引用以下层级 token：
   - `--sm-z-base: 1`
   - `--sm-z-resizer: 20`
   - `--sm-z-drawer: 40`
   - `--sm-z-monaco-widget: 60`（补全与悬浮提示高于分栏与抽屉，低于弹窗）
   - `--sm-z-popover: 80`
   - `--sm-z-modal: 100`
   - `--sm-z-toast: 120`
3. **禁用高开销模糊特效**：持久工作面禁止 `backdrop-filter: blur()`（Linux WebKitGTK 软件合成下掉帧且易出现渲染撕裂）。
4. **原生颜色与选区同步**：深色模式声明 `color-scheme: dark`，确保原生滚动条角落、输入光标与系统表单控件同步暗色。

---

## 4. 多分辨率桌面响应式矩阵（Container Query 优先）

- **窗口约束**：`tauri.conf.json` 硬锁 `minWidth: 1024, minHeight: 680`，首次启动默认 `1360 × 860` 居中（后续记住用户上次窗口宽高与分栏尺寸）。
- **容器查询基准**：在 `.ide-shell`（`container-type: inline-size; container-name: ide-shell;`）和 `.ide-main`（`container-type: inline-size; container-name: ide-main;`）上触发断点，而不是只靠视口宽度——当用户手动折叠左侧树或拖拽分栏时，主工作区能立即感知真实可用宽度。

| 档位 | 容器宽（典型设备 / DPI） | 窄图标栏 | 左侧树面板 | 顶栏多服务胶囊 | 主工作区（编辑/调试双栏） | 底部实时流量抽屉 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Compact** | `1024–1279px`<br>（13" 笔电、1366×768、1080p@150% = 1280×720） | `48px` | 默认 `220px`，支持 `⌘/Ctrl+\` 一键折叠为 `0` | 单行不换行，超出宽度的服务自动折叠进 `+N 服务` Popover | `.ide-main < 820px` 时请求与响应从左右分栏切换为**上下堆叠 / 子 Tab** | 默认折叠为 `34px` 状态条，点击展开（上限 `40vh`） |
| **Standard** | `1280–1599px`<br>（14" MacBook、1440×900、1080p@125% = 1536×864） | `52px` | `260px`（可拖拽 `200–380px`） | 同行显示活跃服务，溢出处收纳至 `+N` | 左右 50/50 分栏（单栏最小 `340px`） | 默认折叠或上次记忆高度（推荐 `200px`） |
| **Full HD** | `1600–2239px`<br>（1920×1080@100%） | `56px` | `280px`（可拖拽 `220–420px`） | 完整展示服务名、端口与启停按钮 | 左右 48/52 舒展分栏 | 表格展示完整元信息列（时间/方法/路径/状态/来源/耗时/操作） |
| **QHD / 4K** | `≥ 2240px`<br>（2560×1440、4K@150%） | `56px` | 上限锁定 `420px`（防过宽） | 完整展示，右侧操作组右对齐 | 代码与响应区充分利用宽屏；设置/表单页内容容器限制 `max-width: 960px` 保证可读行宽 | 表格自然舒展，操作列固定右侧 |

### 紧凑组件防换行与溢出契约

- HTTP 方法徽标、端口胶囊（`:9001`）、状态芯片（`Stub` / `透传` / `未命中`）一律 `white-space: nowrap; flex-shrink: 0;`；
- 接口路径、项目名称、Stub 名称一律 `min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`，并通过原生 `title` 或可键盘触发的 Tooltip 完整披露截断文本。

---

## 5. 图标、交互与无障碍规范

1. **统一矢量图标库（Zero Emoji）**：
   - 全站结构性图标统一使用 **Lucide (`lucide-vue-next`)**，禁止任何 emoji（`🟢/⚪/🔍/📝/🔄` 等）；
   - 统一线性风格 `stroke-width: 1.75`，尺寸仅使用 `--sm-icon-sm: 14px`、`--sm-icon-md: 16px`、`--sm-icon-lg: 18px`；
   - 语义规则：紧邻可见文字的装饰图标必须标注 `aria-hidden="true"`；纯图标按钮必须具备 `aria-label` 与 Tooltip（含快捷键提示）；折叠/展开、启停等切换控件暴露 `aria-expanded` / `aria-pressed`。
2. **状态反馈与键盘可用性**：
   - 所有可交互控件在指针悬停时显示 `cursor: pointer`，禁用态使用 `disabled` 属性 + 降对比度 + 禁止响应点击；
   - 全局保留清晰可见的 `:focus-visible` 焦点环（`outline: 2px solid var(--sm-primary); outline-offset: 1px;`），严禁 `outline: none` 而不提供替代环；
   - 弹窗、命令面板（`Cmd/Ctrl+K`）与 Popover 必须支持 `Esc` 关闭并将焦点归还触发按钮；滚动容器通过 `scroll-padding` 避免粘性表头遮挡聚焦项；
   - 实时流量计数或服务启停状态变化使用单个原子 `role="status" aria-atomic="true"` 区域播报（如「订单服务 :9001 已启动」），不向屏幕阅读器刷屏裸数字。
3. **减弱动态效果**：
   ```css
   @media (prefers-reduced-motion: reduce) {
     *, *::before, *::after {
       animation-duration: 0.01ms !important;
       transition-duration: 0.01ms !important;
     }
   }
   ```

---

## 6. 自动化视觉与布局验收标准（Playwright + Token 单测）

前端构建与 Part 3 收口时必须执行两道自动化门禁：

1. **静态 Token 与对比度单测**（Node 测试脚本）：
   - 校验 Light 与 Dark 两套 `--sm-*` 前景/背景组合均满足 WCAG ≥ 4.5:1（非文本 UI 边界 ≥ 3:1）；
   - 扫描 `frontend/src/**/*.vue` 禁止在 `<style scoped>` 中硬编码裸 hex/rgb 颜色值（除明确豁免的 `tokens.css` / `dark.css`）以及禁止在结构性 UI 模板中出现 emoji 图标字符。
2. **Playwright 多分辨率 × 双主题布局审计**（`frontend/scripts/audit-desktop-layout.mjs`）：
   - 矩阵：**5 档桌面分辨率（`1024×680`、`1280×720`、`1440×900`、`1920×1080`、`2560×1440`）× 2 套主题（`light` / `dark`）= 10 组实测**；
   - 每组必须全部通过 5 项断言：
     1. 根壳零横向溢出（`document.documentElement.scrollWidth <= window.innerWidth`）；
     2. 顶栏高度严格等于单行高度（不折两行）、所有可见按钮无纵向裁切或重叠；
     3. `1024×680` / `1280×720` 下主工作区按容器查询自动退化为堆叠/子 Tab 且操作按钮完整可点击；
     4. Tab 键遍历关键按钮/输入时 `:focus-visible` 外框可见且未被相邻容器遮挡；
     5. 分栏拖拽与折叠开关生效，刷新后从本地状态正确恢复。
