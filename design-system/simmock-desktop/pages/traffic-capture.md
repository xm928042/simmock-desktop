# Page Override: Traffic Capture（接口抓包）

> **Source of Truth**: `design-system/simmock-desktop/pages/traffic-capture.md`  
> **Inherits**: [MASTER.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/design-system/simmock-desktop/MASTER.md)（Minimalism & Swiss Style「精密工作台」）  
> **Linked PRD**: [2026-12-25-http-https-traffic-capture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/docs/prd/2026-12-25-http-https-traffic-capture.md)  
> **Rule**: 本文件仅声明「接口抓包」及其联动外壳（设置弹窗 / macOS 原生菜单 / 系统托盘 / 状态栏 / 右键菜单）的页面级布局与组件规范；全部色值、圆角、字号、字体、动效与 z-index 一律复用 [tokens.css](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/styles/tokens.css) 与 [dark.css](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/styles/dark.css) 中的 `--sm-*` 变量，**严禁硬编码裸 hex/rgb 色值，严禁使用任何 emoji 图标**。

---

## 1. 局部 Design Dials

| 维度 | MASTER.md 基线 | 本页设定 | 说明 |
| :--- | :--- | :--- | :--- |
| **Variance** | `3/10` | `3/10` | 布局锚点严格固定，高频流量刷新与中英文切换时不跳动 |
| **Motion** | `2/10` | `2/10` | 仅保留图标栏微呼吸状态点与浮层合成层过渡；表格新行瞬显不加位移动画 |
| **Density** | `8/10` | `8.5/10` | 流量主表固定 `28px` 行高、表头 `26px`、控制栏 `36px`，对标 Reqable / DevTools 高信息密度 |

---

## 2. 外壳 5 处整合全景

### 2.1 左侧窄图标栏 [ActivityRail.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/workbench/ActivityRail.vue)
- 新增一级模块 `traffic_capture`（「接口抓包」），置于 `mock_service` 与 `scenarios` 之间，使用 Lucide `Radar`（`18px`，`stroke-width: 1.75`）。
- 图标右上角状态点（`6px` 圆点 + `1.5px solid var(--sm-bg-canvas)` 外环）：
  - 运行且无挂起：`var(--sm-success-dot)`（合成层微呼吸）；
  - 存在断点挂起请求：`var(--sm-warning-dot)`（高亮提醒用户切回放行）；
  - 存在残留系统代理快照告警：`var(--sm-danger-dot)`。

### 2.2 底部状态栏 [StatusBar.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/workbench/StatusBar.vue)
- 新增独立抓包胶囊（与 Mock 端口状态、`LiveTrafficDrawer` / `OutboundConsoleDrawer` 开关并列，计数使用 `var(--sm-font-mono)` + `tabular-nums`）：
  - 停止态：`抓包 :8888`（`var(--sm-text-muted)` 圆点）
  - 运行未接管：`抓包 :8888 · 142`（`var(--sm-success-dot)`）
  - 运行且已接管系统代理：`抓包 :8888 · 系统代理 · 142`（`var(--sm-success-soft)` 底 + `var(--sm-success-border)` 描边）
  - 断点挂起中：额外追加微标 `[挂起 2]`（`var(--sm-warning-soft)` 底 + `var(--sm-warning)` 文字）
  - 崩溃未还原告警态：`代理未还原`（`var(--sm-warning-soft)` + `AlertTriangle`，点击直达恢复横幅）
- 左键点击胶囊切换至 `traffic_capture`；右侧附紧凑启停按钮（`Play` / `Square`）。

### 2.3 顶部工作台栏 [TopWorkbenchBar.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/workbench/TopWorkbenchBar.vue)
- **保持零新增控件**，避免挤压 `1024px` 窄窗下的工作区、Mock 端口与环境选择器。

### 2.4 macOS 原生顶部菜单栏（[menu.rs](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/src-tauri/src/menu.rs)）

```text
SimMock | 文件 | 编辑 | 视图 | Mock | 抓包 (Capture) | 窗口
                                      ├── 打开接口抓包            Cmd+Shift+C
                                      ├── ─────────────────────
                                      ├── [v] 启动 / 停止抓包代理  Cmd+Shift+P
                                      ├── [v] 接管系统代理         Cmd+Shift+Y
                                      ├── [ ] 暂停 / 恢复录制
                                      ├── ─────────────────────
                                      ├── [v] 启用拦截断点         Cmd+Shift+B
                                      ├── 全部放行挂起请求         (仅挂起 > 0 时启用)
                                      ├── ─────────────────────
                                      ├── 清空抓包列表
                                      ├── HTTPS 根证书指引…
                                      └── 代理抓包设置…
```

### 2.5 三端系统托盘右键菜单（[tray.rs](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/src-tauri/src/tray.rs)）

```text
显示 SimMock
──────────────────────────────
抓包代理：运行中 (:8888) · 2 个挂起   (只读状态行)
[v] 启动 / 停止抓包代理
[v] 接管系统代理                       (若检测残留快照则替换为: 恢复上次未还原的系统代理)
[v] 启用拦截断点
全部放行挂起请求                       (仅挂起 > 0 时启用)
打开抓包设置…
──────────────────────────────
退出（自动还原系统代理）
```

> 切换 `workbench.locale`（`zh-CN` / `en-US`）时，宿主实时重建 macOS 菜单栏、托盘菜单与 Tooltip，无需重启应用。

---

## 3. 设置弹窗（`SettingsModal.vue`）改造线框图

升级为 4 页签结构（左侧 `140px` 竖向导航或顶部单行 Tab，推荐左侧竖栏适配高密度桌面端），「代理抓包」页签为默认端口与全量策略的权威入口：

```text
+------------------------------------------------------------------------+
| [设置]                                                            [X]  |
+--------------+---------------------------------------------------------+
| 通用         | 1. 代理监听与上游代理链                                  |
| [代理抓包] * |    默认监听端口     [ 8888 ]   [应用并重绑]  (与 :8888 同步) |
| 钥匙串凭据    |    启动时自动接管系统代理                  [关 / 开]      |
| 快捷键       |    捕获本机回环 / Mock 流量                [关 / 开]      |
|              |    上游代理链  (*) 自动跟随原系统代理 (Clash :7890)       |
|              |               ( ) 直连   ( ) 手动 [http://... ] [凭据]   |
|              | ─────────────────────────────────────────────────────── |
|              | 2. HTTPS 根证书与解密策略                                |
|              |    根 CA (ECDSA P-256)  [已信任 / 未信任]  SHA256: A4..9F |
|              |    [导出 .crt]  [平台信任指引 (macOS/Win/Linux/FF)] [重建] |
|              |    解密模式   [全部解密] [仅白名单] [仅明文 HTTP]          |
|              |    白/黑域名  [+ 添加 *.example.com]  [导入常见 Pinning]  |
|              |    忽略上游 TLS 证书错误 (仅联调)           [关 / 开]      |
|              | ─────────────────────────────────────────────────────── |
|              | 3. 拦截断点参数                                          |
|              |    挂起超时自动放行   [ 120 ] 秒   单 Body 上限 [4 MB v]  |
|              |    重放请求默认跳过断点                    [开 / 关]      |
|              | ─────────────────────────────────────────────────────── |
|              | 4. 容量、性能与隐私                                      |
|              |    热窗条数 [2000 v]  SQLite 上限 [10000 v] 预览 [2 MB v] |
|              |    退出应用自动清空抓包缓存                 [关 / 开]      |
|              |    导出 / 存 Mock 默认脱敏敏感头            [开 / 关]      |
+--------------+---------------------------------------------------------+
```

---

## 4. 主工作台布局与关键弹层线框图

### 4.1 4 层主工作台（宽屏左右分栏态）

```text
+----------------------------------------------------------------------------------------------------------+
| [第1层 控制栏 36px]                                                                                       |
| [启动/停止] [:8888 ▾] | [系统代理 关/开] [CA:已信任] | [断点 关/开 (2)] [规则] | [暂停] [跟随] [清空] | [HAR ▾] [设置] [分栏] |
+----------------------------------------------------------------------------------------------------------+
| [第2层 过滤栏 32px+, flex-wrap 不裁切]                                                                    |
| [[漏斗▾(n)] Filter: URL / Host / Path / 方法...] [正则] [色点 6 色] [已标记] [仅重放] [仅断点] [聚焦芯片×] [已隐藏] [142/142] [重置] |
+----------------------------------------------------------------------------------------------------------+
| [侧栏 200px]     │ [第3层主区 · 序列流量表 (52%)]                            ║ [右侧 全能检视器] [复制] | [分栏] ║
| [域名(4)|应用(3)]│ #   S    Method  Code  App        Host         Path  Time ║ [编辑重放] [重放 ▾] [拦截 ▾] [⋯]  ║
| [过滤应用/域名…] │ 142 BRK  POST    HOLD  Chrome     api.foo.com  /pay  --   ║----------------------------------|
| [v 书签 (2)]     │ 141 RPL  POST    200   SimMock    api.foo.com  /pay  79ms ║ [Overview] [Request] [Response]  |
|   ★ api.foo.com  │ 140 TLS  GET     304   Chrome     cdn.bar.com  /a.js 21ms ║----------------------------------|
|   ★ Chrome       │ 139 ERR  GET     ERR   Unknown    pin.baz.com  /cfg  --   ║ 客户端应用: Google Chrome (48210)|
| 全部流量     142 │ 138 HTTP GET     200   192.168..  local.test   /ping  3ms ║ TLS: 已解密 (MITM) | Remote: ... |
| v Chrome  1   84 │                                                           ║ Timing: DNS 6 | TCP 18 | TLS 32  |
|   api.foo 1   52 │   (固定 28px 行高 · 自研虚拟滚动 · v-memo)                 ║ [Headers] [Query] [Cookies] [Body]|
|   auth.foo    32 │                                                           ║ [Pretty | Raw | Hex | Image]     |
| > Cursor      29 │                                                           ║ { "order_no": "SM2026...", ... } |
| ──────────────── │                                                           ║                                  |
| > 192.168.1.23 8 │                                                           ║                                  |
| > 未识别应用    3 │                                                           ║                                  |
+----------------------------------------------------------------------------------------------------------+
```

- **左侧栏分段切换器**：顶部采用 `26px` 紧凑 2 段 `role="tablist"`（`域名` / `应用`），支持 `←/→` 键盘切换并在有隐藏维度焦点时显示主色微点；`域名` 与 `应用` 维度焦点显式叠加为 **AND** 交集筛选。
- **书签区块**：仅在 `pinned_bookmarks` 非空时置顶展示（可折叠），支持显示当前匹配条数、一键聚焦与悬停取消固定。
- **应用二级树**：`local_app` 与 `replay` 置于上半区，`1px solid var(--sm-border-subtle)` 分隔后展示 `remote_device` 与 `unknown`；展开应用节点显示该应用访问过的域名子节点，点击即同时施加 `应用 + 域名` 双重筛选；图标一期统一采用 Lucide 语义分类图标（`Globe` / `Code2` / `Terminal` / `Send` / `AppWindow` / `Repeat` / `Smartphone` / `HelpCircle`）。

### 4.2 端口快捷修改 Popover（点击控制栏 `:8888 ▾`）

```text
+-----------------------------------+
| 抓包代理监听端口                   |
| 默认 8888，与 Mock 端口独立        |
| [ 8888         ]  [应用并重绑]     |
| 运行中修改将同步刷新已接管系统代理  |
| --------------------------------- |
| 上游代理链: 自动跟随 (127.0.0.1:7890)|
| [前往完整代理设置…]                |
+-----------------------------------+
```

### 4.3 请求 / 响应断点截取编辑面板（挂起态切换展示）

当点击 `[断点 ● (2)]` 或选中列表中的 `HOLD`（挂起）行时，右侧检视器自动切换为高可见度的**断点截取编辑器**：

```text
+-------------------------------------------------------------------------+
| [发送前截取 · 请求]  挂起队列: (2)  剩余 114s  规则: 下单拦截              |
| [放行发送]  [原样放行]  [伪造响应]  [中止]  |  [全部放行 (2)]            |
+-------------------------------------------------------------------------+
| 队列:  [1/2 POST /api/order/create (请求)]   [2/2 GET /api/user (响应)]  |
+-------------------------------------------------------------------------+
| [POST v]  [https://api.foo.com/api/order/create                       ] |
+-------------------------------------------------------------------------+
| [Headers (12)]  [Query (2)]  [Cookies (4)]  [Body (JSON)]               |
| (Monaco 可编辑视图；放行时自动重算 Content-Length 并移除过期编码头)        |
| {                                                                       |
|   "sku_id": "SM-1001",                                                  |
|   "amount": 1   <-- 修改后点「放行发送」即可发送到真实服务端               |
| }                                                                       |
+-------------------------------------------------------------------------+
```

- 切换到「响应断点」时，头部徽标切为 `[接收后截取 · 响应]`，提供状态码输入框 + Reason + Headers/Set-Cookie + 解压后明文 Body，操作按钮为 `[放行返回]` / `[原样放行]` / `[中止]`。
- 点击 `[伪造响应]` 时，请求不再发往上游，编辑器原地切为伪造状态码 / Headers / Body 输入表单，点击 `[发送伪造响应]` 立即回写客户端。

### 4.4 高级重放小弹层（`[重放 ▾]` → 高级重放）

- 次数（`1–100`，默认 `5`）、并发（`1–10`，默认 `1`）、间隔（`0–10000 ms`，默认 `0`）、是否跳过断点（默认勾选）；
- 执行完就地展示紧凑汇总条：成功 / 失败 / 最快 / 平均 / P95 耗时，新生成的记录均带 `RPL` 徽标并可一键切入 `[Diff]` 页签对比原抓包响应。

### 4.5 未启动空态与崩溃残留快照自愈横幅

- **空态引导**（无抓包且代理未运行）：居中 `max-width: 640px` 平面 `1px solid var(--sm-border)` 卡片，呈现 3 步按钮（1. 启动 `:8888` / 2. 导出并信任 CA / 3. 开启系统代理接管）+ 底部 `[导入 HAR 文件]` 入口。
- **输入框左侧多维筛选浮层**（点击 `.filter-search-wrap` 左侧漏斗图标触发）：收口原平铺的「协议 / 类型 / 状态 / 方法」4 个下拉框；左栏为垂直分类 Tab（点击或 `↑/↓/→` 切换，禁用悬停误切），右栏为对应类别的多选 Checkbox 列表（同组 OR、跨组 AND 实时筛选，保留状态与方法语义配色）；底栏显示已选计数与「清空已选」，触发图标在有条件时显示主色计数徽标并在 Tooltip 中展示已选摘要。
- **崩溃残留横幅**：`var(--sm-warning-soft)` 浅底 + `1px solid var(--sm-warning)` 描边，`AlertTriangle` 图标 + 双语提示 + `[一键恢复原代理]`（强调按钮）+ `[忽略并清除记录]`（Ghost 按钮）。

---

## 5. 列表列契约、4 场景右键菜单与语义 Token 映射

### 5.1 流量主表列契约（固定 `28px` 行高，`tabular-nums`）

| 列名 | 宽度 | 对齐 | 说明 |
| :--- | :--- | :--- | :--- |
| `#` | `52px` | 右对齐 | 单调序号（`var(--sm-font-mono)`，`var(--sm-text-muted)`） |
| `S` | `28px` | 居中 | 纯状态图标 + `aria-label` + Tooltip（TLS/HTTP/直通/失败/挂起/重放） |
| `Method` | `68px` | 居中 | `--sm-method-*-fg` / `--sm-method-*-bg` 胶囊，`white-space: nowrap` |
| `Code` | `56px` | 居中 | `2xx`/`3xx`/`4xx`/`5xx`/`HOLD`/`ERR`/`WS` |
| `App` | `96px` | 左对齐 | 客户端应用图标 + 截断名（`>= 1200px` 显示，Compact 隐藏） |
| `Host` | `160px`（弹性） | 左对齐 | 单行省略 + `title` |
| `Path` | `minmax(160px, 1fr)` | 左对齐 | 含简短 Query，单行省略 + `title` |
| `Type` | `64px` | 左对齐 | `json`/`html`/`js`/`css`/`img`/`sse`/`ws`/`bin` |
| `Size` | `68px` | 右对齐 | 体积（截断时附 `Scissors` 微标） |
| `Time` | `64px` | 右对齐 | 耗时（`84 ms` / `1.2 s`） |
| `Start` | `74px` | 右对齐 | `HH:mm:ss`（Full HD 及以上默认显示） |

### 5.2 状态与语义 Token 严格映射（零裸色值）

| 状态 / 要素 | Lucide 图标 | 前景 Token | 背景 / 描边 Token |
| :--- | :--- | :--- | :--- |
| **HTTPS 已解密 (MITM)** | `Lock` (`13px`) | `var(--sm-success)` | 透明 |
| **HTTPS 直通未解密** | `ShieldOff` (`13px`) | `var(--sm-text-muted)` | 透明 |
| **明文 HTTP** | `Globe` (`13px`) | `var(--sm-text-secondary)` | 透明 |
| **TLS 失败 / Pinning** | `ShieldAlert` (`13px`) | `var(--sm-danger)` | 左缘 `2px solid var(--sm-danger-dot)` + 行内 `[直通]` 按钮 |
| **断点挂起 (`HOLD`)** | `PauseCircle` (`13px`) | `var(--sm-warning)` | `var(--sm-warning-soft)` + 左缘 `2px solid var(--sm-warning-dot)` |
| **重放请求 (`RPL`)** | `Repeat` (`12px`) | `var(--sm-primary)` | `var(--sm-primary-soft)` |
| **上游代理链运行态** | `Link2` (`12px`) | `var(--sm-text-secondary)` | `var(--sm-bg-subtle)` |
| **证书三态（已信任 / 未信任 / 未知）** | `ShieldCheck` / `ShieldAlert` / `ShieldQuestion` | `var(--sm-success)` / `var(--sm-warning)` / `var(--sm-text-muted)` | 对应 `*-soft` 浅底 |
| **状态码 `2xx` / `3xx` / `4xx` / `5xx`** | — | `--sm-success` / `--sm-primary` / `--sm-warning` / `--sm-danger` | 对应 `*-soft` 浅底 |
| **Timing 五段微条** | — | 辅以 `tabular-nums` 图例 | DNS `var(--sm-text-muted)` · TCP `var(--sm-warning-dot)` · TLS `var(--sm-method-patch-fg)` · TTFB `var(--sm-primary)` · Download `var(--sm-success-dot)` |

### 5.3 4 场景右键菜单结构（支持 `Shift+F10` 与 `Esc`）
- **流量行右键**：编辑参数重放（调试器） · 原样重放 · 高级重放… ｜ 存为请求 · 存为 Mock Stub ｜ 复制 URL / cURL / Body · 导出 HAR ｜ 仅看此域名 · 仅看此应用 · 固定此域名 / 应用到书签 · 添加请求/响应断点 · 加入直通列表 / 解密白名单 ｜ 删除此条。
- **列表空白区右键**：启动/停止抓包 · 接管/还原系统代理 · 暂停/恢复录制 · 启用/关闭断点 · 全部放行 ｜ 自动滚动 · 清空列表 · 导入 HAR · 代理抓包设置…。
- **域名树节点右键**：固定/取消固定书签 ｜ 仅看此域名 / 清除筛选 ｜ 6 色标记 ｜ 隐藏此域名 · 加入直通 / 白名单 · 为此域名新建断点 ｜ 删除此域名记录。
- **应用树节点右键**：固定/取消固定书签 ｜ 仅看此应用 / 清除筛选 ｜ 隐藏此应用 / 批量隐藏已选应用 ｜ 删除此应用记录（单步可撤销）。
- **书签节点右键**：聚焦此项 ｜ 取消固定书签。
- **系统托盘右键**：见 2.5 节。

---

## 6. 多分辨率响应矩阵与 i18n 防溢出契约

基于 `.capture-shell`（`container-type: inline-size;`）触发响应：

| 档位 | 容器宽 | 域名树 | 主体分栏 | 流量表可见列 | 过滤栏行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Compact** | `< 880px`（`1024×680` / `1280×720`） | 默认折叠 | 自动切换为**上下 50/50 堆叠** | `#`, `S`, `Method`, `Code`, `Host`, `Path`, `Time` | `flex-wrap: wrap` 换行不裁切 |
| **Standard** | `880–1199px`（`1440×900`） | 默认折叠或 `180px` | 左右 52/48（最小 `360px`） | 增加 `Type`, `Size` | 单行/弹性换行 |
| **Full HD** | `1200–1799px`（`1920×1080`） | 默认展开 `200px` | 左右 52/48 | 全量 11 列（含 `App`） | 完整单行 |
| **QHD / 4K** | `≥ 1800px`（`2560×1440`） | 上限 `320px` | 左右 50/50 | 全量 11 列（含 `App`） | 右侧统计右对齐 |

**i18n 英文长文案防溢出规则**：
- 控制栏与流转操作条按钮一律 `white-space: nowrap; flex-shrink: 0;`，超窄容器下允许次要按钮自动收起至 `[⋯]` 更多菜单；
- 过滤芯片容器使用 `flex-wrap: wrap; gap: var(--sm-space-1);`，**严禁**固定单行 `overflow: hidden` 截断英文标签（如 `System Proxy` / `Breakpoints` / `Only Selected Host`）。

---

## 7. 小体积 & 高性能渲染规范

1. **按需懒加载与零重依赖**：抓包工作台路由/视图采用 `defineAsyncComponent` 懒加载；虚拟滚动列表采用自研轻量组件（固定 `28px` 行高，约 120 行 TS），目标前端增量 **< 35 KB (gzip)**。
2. **浅层响应式 + 批处理**：列表使用 `shallowRef<CaptureEntrySummary[]>([])`；监听 `capture://entry-batch` 后按 `50ms` 合并更新切片；热窗超 `2,000` 条直接截尾。
3. **`v-memo` 精准重绘**：虚拟行施加 `v-memo="[row.id, row.statusCode, row.tlsState, row.interceptPhase, row.durationMs, row.id === selectedId]"`。
4. **正文懒加载与防卡顿**：仅点击行时按 `requestSeq` 拉取正文；超 `200,000` 字符降级纯文本，禁用无谓的全表正则重算。

---

## 8. 快捷键、无障碍（WCAG AA）与 Playwright 补充断言

- **快捷键**：`Cmd/Ctrl+Shift+C` 打开接口抓包 · `Cmd/Ctrl+Shift+P` 启停代理 · `Cmd/Ctrl+Shift+Y` 切换系统代理 · `Cmd/Ctrl+Shift+B` 切换断点 · `Cmd/Ctrl+F`（模块内）聚焦过滤框 · `↑/↓` 切换检视项 · `Enter` 重放/编辑重放 · `Cmd/Ctrl+Shift+X`（模块内）清空列表 · `Esc` 关闭浮层与右键菜单。
- **无障碍**：图标按钮全量 `aria-label` + Tooltip；装饰图标 `aria-hidden="true"`；单个 `role="status" aria-atomic="true"` 区域仅播报状态切换（启停/接管/断点挂起/还原/清空），绝不刷屏裸数字；Windows 滚动容器施加 `scrollbar-gutter: stable;`；禁用 `backdrop-filter: blur()`；遵循全局 `prefers-reduced-motion: reduce`。
- **Playwright 补充断言**（5 分辨率 × 2 主题 × `zh-CN`/`en-US`）：
  1. 英文与中文双语下控制栏、过滤芯片、设置弹窗 4 页签、断点编辑器均零裁切、零横向溢出；
  2. 注入 `2,000` 条摘要后 DOM 实际渲染表格行 ≤ 60 行；
  3. 断点挂起编辑器在 `HOLD` 态可正常切换请求/响应/伪造响应表单并完成键盘放行；
  4. 扫描全部抓包相关 `.vue` 文件：零裸 hex/rgb 色值、零 emoji 字符、对比度实算 ≥ 4.5:1（非文本 ≥ 3:1）。
