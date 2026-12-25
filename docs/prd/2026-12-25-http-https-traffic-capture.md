# 接口抓包代理（HTTP/HTTPS Traffic Capture）产品需求文档（PRD）

> **功能标识**：`http-https-traffic-capture`  
> **创建日期**：`2026-12-25`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（单仓原生能力，零修改 `simmock-core` 与 `simmock-server`）  
> **关联架构文档**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md) · [2026-12-25-product-positioning-and-module-boundaries.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/2026-12-25-product-positioning-and-module-boundaries.md)  
> **关联 UI 设计规格**：[traffic-capture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/design-system/simmock-desktop/pages/traffic-capture.md)

---

## 1. 背景与问题定义

### 1.1 要解决的真实痛点

- **现有流量观测范围受限**：桌面端目前已具备 Mock 入站流量抽屉 [LiveTrafficDrawer.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/traffic/LiveTrafficDrawer.vue) 与出站调试日志抽屉 [OutboundConsoleDrawer.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/traffic/OutboundConsoleDrawer.vue)，但它们**仅覆盖经过本地 Mock 端口或 SimMock 自身发出的请求**，无法捕获浏览器、桌面客户端、命令行工具或第三方应用发往真实服务的 HTTP/HTTPS 流量。
- **排障链路割裂**：测试与研发工程师通常需要同时打开抓包工具、代理软件（如 Clash/公司代理）与 API 调试/Mock 工具，在抓包后手动复制 cURL、改参重放、截取请求或篡改响应模拟异常，操作割裂且容易把真实鉴权凭据带进 Git 仓。
- **体积与性能矛盾**：市面上跨平台抓包工具往往基于 Electron 或 JVM，安装包体积动辄上百 MB、空闲内存数百 MB；SimMock 需要以**极小二进制增量与原生 Rust 高性能**交付完整的抓包、HTTPS 解密、系统代理接管、发送/接收断点拦截修改与重放闭环。
- **低耦合优先落地**：相较于涉及三仓契约联动的「环境 / 数据银行 / 多 Server 连接源」重构，本地代理抓包能力高度独立，可作为 `simmock-desktop` 单仓原生能力优先交付。

### 1.2 标杆产品深度对标（Reqable / Fiddler / Charles）

| 对标维度 | Reqable | Fiddler（Classic / Everywhere） | Charles | **SimMock 抓包设计决策** |
| :--- | :--- | :--- | :--- | :--- |
| **产品形态与一体化流转** | 抓包与 API 调试深度整合，一键从抓包转调试 | Classic 经典独立；Everywhere 偏云端协作且较重 | 专注抓包代理，与 API 调试/Mock 分离 | **吸取 Reqable 一体化体验**，并直接打通 SimMock 自有的「调试器 + 动态 Mock Stub + Schema Diff」 |
| **协议覆盖** | HTTP/1.1、HTTP/2、HTTPS MITM、SSE、WS、SOCKS5 | HTTP/1.1、HTTPS MITM、WS、gRPC（Everywhere） | HTTP/1.1、HTTP/2、HTTPS MITM、WS | 首期支持 **HTTP/1.1、HTTPS MITM、ALPN `http/1.1` 稳定回落、SSE 增量捕获、WebSocket 101 握手与透传记录** |
| **视图组织** | 高密度序列列表 + 侧栏快筛 | 经典 Session 列表 + QuickExec | **Structure（域名树）+ Sequence（序列流）双视图** | **保留 Charles 双视图**：序列主表 + 可折叠域名树侧栏 |
| **过滤检索与高亮** | 多维快捷筛选条 + 关键词高亮 | 极强过滤器 + 命令行检索 | 底部 Filter + 域名树 Focus | **单行可换行复合过滤条**：关键词/正则、协议、类型、状态码、方法、仅看选中域名 |
| **请求/响应断点截取** | 完整支持请求前与响应后断点、可视化修改与伪造 | 经典的 Before Requests / After Responses 断点 | Breakpoints 可视化编辑与放行/中止 | **纳入本期完整目标**：支持规则匹配、**发送前截取修改（请求断点）+ 接收后截取修改（响应断点）**、直接伪造响应与防死锁超时放行 |
| **重放与编辑参数重放** | Repeat / 高级重放 / 编辑后发送 | Reissue / Composer | Repeat / Repeat Advanced / Compose | **全量补齐**：原样一键重放、高级批量重放、一键拉入 API 调试器编辑参数重放并支持与原响应 Diff |
| **HTTPS 证书与解密控制** | 跨平台根 CA 引导、域名解密列表 | Windows 成熟；macOS/Linux 依赖 Everywhere | macOS 授权与 SSL Proxying Locations 白名单 | **ECDSA P-256 轻量根 CA + 三态信任探测 + 分平台引导（含 Firefox）+ 白/黑名单 + TLS 失败一键直通** |
| **系统级代理与上游代理链** | 一键接管系统代理，支持二级代理 | Windows WinINet 成熟 | macOS/Windows 系统代理与 External Proxy Settings | **完整三端系统代理接管 + 自动探测并链式转发至原系统代理（兼容 Clash/公司代理）+ 崩溃快照自愈** |
| **安装包体积与内存** | 跨平台原生，体量轻量 | Classic 仅 Win；Everywhere Electron 体量重 | Java/Swing，高分屏与内存表现一般 | **纯 Rust + Tauri 原生内核**：二进制增量 **< 1.5 MB**、前端 gzip **< 35 KB**、低内存流式透传 |
| **原生菜单、托盘与脚本** | 现代托盘与菜单；支持 Python 脚本 | 菜单密集；FiddlerScript（JS/C#） | 经典菜单与快捷开关 | **补齐 macOS 原生「抓包」菜单栏 + 系统托盘动态子菜单 + 4 场景右键菜单**；严守零 JS 沙箱红线 |

### 1.3 目标用户与成功指标

- **目标用户**：前后端开发工程师、测试工程师、QA 排障与联调人员。
- **核心价值与可量化指标**：
  - 无需打开工作区，**3 步内**（启动代理 → 安装并信任 CA → 开启系统代理）即可捕获本机浏览器 HTTPS 明文；
  - 代理转发额外开销：明文 HTTP **< 3 ms**，HTTPS MITM 命中叶证书缓存 **< 8 ms**；
  - 安装包二进制增量 **< 1.5 MB**（Release Stripped），前端抓包模块 chunk 增量 **< 35 KB (gzip)**；
  - 高频流量（100+ 请求/秒）下 UI 维持 **60 fps** 交互不卡顿，常规抓包峰值额外内存可控（热窗 2,000 条约 `< 25 MB`）；
  - 异常崩溃或强杀重启后 **100%** 检测残留系统代理快照并一键还原；
  - 中英文（`zh-CN` / `en-US`）在界面、错误提示、macOS 原生菜单栏与系统托盘 **100% 对称同步**。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）

- **独立监听与双入口改端口**：默认 `127.0.0.1:8888`（与本地 Mock 端口彻底解耦），支持在控制栏 Popover 与「设置 → 代理抓包」页签两处联动修改，运行中修改端口自动平滑重绑并同步刷新已接管的系统代理。
- **无工作区独立运行**：未打开任何工作区时即可完整抓包、解密、断点、重放、复制 cURL 与导入导出 HAR 1.2。
- **系统级代理与上游代理链共存**：支持 macOS / Windows / Linux 系统代理一键接管与还原、接管前识别原系统代理（如 Clash/公司代理）自动或手动链式转发、以及异常退出崩溃快照自愈。
- **HTTPS 抓取全链路**：ECDSA P-256 根 CA 生成与 `0600` 私钥隔离、SNI/SAN 动态叶证书 LRU 缓存、三态信任自动探测、分平台信任引导（macOS / Windows / Linux / Firefox）、白/黑域名解密策略、Pinning 失败一键直通与上游自签名开关。
- **发送前/接收后截取修改（请求/响应断点）**：声明式断点规则、全局总开关、挂起队列可视化编辑器（改参数/Headers/Cookies/Body、直接伪造响应、中止、原样放行、一键全部放行）及防死锁超时护栏。
- **重放与编辑参数重放**：原样一键重放（Repeat）、高级批量重放（Repeat Advanced）、编辑参数重放（Edit & Replay，打通 API 调试器并支持与原响应 Diff）。
- **双视图、过滤、全能检视与闭环流转**：Sequence 序列列表 + Structure 域名树、多维复合过滤、Overview（Timing 五段微条）/ Request / Response（Pretty·Raw·Hex·Image）检视、一键存为请求 / 存为 Mock 规则/Stub / 复制 cURL / HAR 1.2 导入导出、敏感头脱敏。
- **完整宿主入口集成**：改造 [SettingsModal.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/modals/SettingsModal.vue)（升级 4 页签）、[menu.rs](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/src-tauri/src/menu.rs)（macOS 顶部「抓包」原生菜单）、[tray.rs](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/src-tauri/src/tray.rs)（系统托盘动态开关与状态）、4 大场景右键菜单与 [StatusBar.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/workbench/StatusBar.vue) 状态胶囊。
- **全栈 i18n 国际化**：前端 `zh-CN` / `en-US` 分层命名空间、后端 `BilingualError`、原生菜单与托盘实时切换语言、键对称自动化单测。
- **小体积与高性能架构**：严格落实第 5.1 节的依赖克制、零整包流式透传、SQLite WAL 批写、IPC 批合并与 Vue 3 虚拟滚动预算。

### 2.2 明确非目标（Non-Goals）

- **本期不做** Map Local / Map Remote / 批量 Rewrite 规则引擎（可在后续独立 PRD 演进）。
- **本期不做**弱网限速（Throttle）。
- **本期不做**局域网扫码手机远程抓包（配置结构预留 `bind_host` 字段，本期默认硬锁 `127.0.0.1` 确保本机安全）。
- **本期不做** HTTP/3（QUIC）解密与 SOCKS5 入站监听。
- **本期不做** JS / Python 等任何外部脚本改写插件（严守零 JS 沙箱红线；后续自动化改写统一走声明式规则或 SimMock 原生 Rust 模板）。
- **本期不做** WebSocket 逐帧正文编辑与 gRPC `.proto` 抓包解码。
- **本期不修改** `simmock-core` 任何 crate 契约或 `simmock-server` 接口与 PostgreSQL 表结构。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事

1. **浏览器 HTTPS 抓包排障**：不打开项目也能 3 步开启代理、信任根证书、接管系统代理，直接查看浏览器 HTTPS 明文请求与 JSON 响应。
2. **与 Clash / 公司代理共存不断网**：接管系统代理前，SimMock 自动检测到本机已有上游代理（如 `127.0.0.1:7890`），询问或按默认策略将其设为上游代理链，抓包期间外网与内网均不断连。
3. **发送前截取修改参数（请求断点）**：配置匹配 `/api/order/create` 的请求断点，前端提交订单时请求挂起在桌面端，我手动修改金额/数量/Header 后点击「放行发送」，或直接点击「伪造响应」返回指定 JSON。
4. **接收后截取修改响应（响应断点）**：拦截服务端返回的 200 JSON，在浏览器收到前把状态码改成 `500` 或修改字段值，验证前端异常兜底提示。
5. **原样重放与编辑参数重放对比**：对某条抓包执行「原样重放」「高级批量重放（并发 5 / 10 次）」，或「编辑参数重放」进入 API 调试器改参重发并与原响应做 Diff。
6. **沉淀为 Mock Stub & Pinning 一键直通**：把真实响应一键脱敏存为 Mock 规则/Stub；遇 SSL Pinning 握手失败行一键「加入直通列表」不断网。
7. **多入口随手控启停**：身处其他模块或应用最小化到托盘时，也能通过 macOS 顶部「抓包」菜单、系统托盘右键或底部状态栏胶囊一键启停抓包、切换系统代理/断点，且强杀重启后自动提示恢复残留代理。

### 3.2 端到端业务流程与断点状态机

```mermaid
flowchart TD
    A["启动代理 (默认 127.0.0.1:8888)"] --> B{"端口可用?"}
    B -->|"否"| E1["双语错误: 端口被占用"]
    B -->|"是"| C["加载或生成 ECDSA P-256 根 CA (私钥 0600)"]
    C --> D["快照原 OS 代理 (可选自动链式设为上游代理)"]
    D --> F["接收 HTTP / HTTPS CONNECT 请求"]
    F --> G{"防自循环 / 回环旁路?"}
    G -->|"命中环路"| H["直接返回 508 Loop Detected"]
    G -->|"直通旁路"| I["跳过捕获直接转发"]
    G -->|"正常流量"| J{"HTTPS CONNECT?"}
    J -->|"直通域名"| K["原始 TCP/TLS 透传 (记录隧道元数据)"]
    J -->|"解密 MITM"| L["LRU 动态签发叶证书并双侧 TLS 握手"]
    L -->|"Pinning/握手失败"| E2["记录 tls_failed (支持一键加直通)"]
    L -->|"成功 / 明文 HTTP"| M{"命中已启用请求断点?"}
    M -->|"是 (<= 4MB)"| N["挂起队列: 用户修改 / 放行 / 伪造响应 / 中止 / 超时原样放行"]
    M -->|"否 / 伪造外跳过"| O["转发上游 (直连或链式上游代理)"]
    N -->|"伪造响应"| R["跳过上游直接使用伪造响应"]
    N -->|"放行发送 (重算 Content-Length)"| O
    O --> P{"命中已启用响应断点?"}
    P -->|"是 (<= 4MB)"| Q["解压并挂起: 用户修改状态/头/Body / 放行 / 中止 / 超时放行"]
    P -->|"否"| R
    Q -->|"放行返回 (重算长度并清过期编码)"| R
    R --> S["流式回写客户端 + 2MB 截断采样"]
    S --> T["有界队列 -> SQLite WAL 批写 + 50ms IPC 批推送"]
    T --> U["检视 / 过滤 / 重放与 Diff / 存请求 / 存 Mock / HAR"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

### 4.1 核心抓包、代理、HTTPS、断点与重放需求

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 独立监听与**默认端口双入口联动** | 默认监听 `127.0.0.1:8888`；配置字段 `capture_settings.port`（合法范围 `1024–65535`）作为唯一真源，同时暴露于：① 抓包模块顶部控制栏 `:8888 ▾` Popover（快捷改端口）；② **设置弹窗 → 代理抓包页签**（完整配置）。校验是否与当前运行中或已配置的本地 Mock 端口冲突。**运行中修改端口时**：先探测新端口可绑定 → 优雅切换监听器 → 若当前已接管系统代理，**原子同步刷新 OS 系统代理端口并更新快照**；若刷新失败自动回滚旧端口并报双语错误。 |
| `FR-02` | **系统级代理全链路与上游代理链** | 提供独立「系统代理」总开关及「上游代理链」配置（`none` / `auto_follow_original` / `manual`）：<br>- **接管前快照**：将原 OS 代理配置完整写入 `sys_proxy_snapshots`（`active = 1`）；<br>- **macOS**：调用 `networksetup -listallnetworkservices` 枚举所有启用且非 `*` 禁用的物理/虚拟网络服务，统一设置/还原 `-setwebproxy`、`-setsecurewebproxy` 与 `-setproxybypassdomains`（默认含 `localhost,127.0.0.1,::1,*.local`）；<br>- **Windows**：读写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`（`ProxyEnable`、`ProxyServer`、`ProxyOverride` 及快照 `AutoConfigURL` PAC），写入后强制调用 WinINet `InternetSetOptionW(INTERNET_OPTION_SETTINGS_CHANGED)` + `INTERNET_OPTION_REFRESH` 双广播即时生效；<br>- **Linux**：探测并切换 GNOME `gsettings`（`org.gnome.system.proxy`）及 KDE `kwriteconfig5/6`（`kioslaverc`）；无支持桌面环境时优雅降级为「一键复制 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` 环境变量指令」；<br>- **上游代理链（防冲突断网）**：若接管前检测到原系统已启用指向非本机抓包端口的代理（如 Clash `:7890` 或公司 HTTP/SOCKS 代理），自动记录为 `auto_follow_original` 上游并提示用户；也可在设置中手动填入 `http://host:port`（鉴权凭据锁入 OS Keyring `capture/upstream-proxy`，严禁明文落盘）；<br>- **崩溃自愈**：应用启动时扫描 `sys_proxy_snapshots.active == 1`，若发现残留立即显示告警横幅与状态栏徽标，支持「一键恢复原代理」与「忽略」。 |
| `FR-03` | **HTTPS 抓取与根 CA 全链路** | 首次启用自动在 Tauri 应用私有目录生成 **ECDSA P-256** 根 CA（主题 `SimMock Local Proxy CA`，有效期 3 年，签发性能显著优于 RSA 2048 且证书体积更小）。<br>- **私钥隔离**：严格落盘 `0600`（Unix）或用户私有 ACL 目录（Windows），**禁止**导出私钥、**禁止**落盘工作区、**禁止**经 IPC 回传私钥；<br>- **动态叶证书**：MITM 握手时按 `SNI` / `Host` 动态签发（精确 SAN，有效期 90 天）并缓存在内存 LRU（上限 `512` 域名）；<br>- **三态信任探测**：自动只读检测当前 OS 根证书库信任状态（macOS `security find-certificate` / `verify-cert`、Windows `CertOpenSystemStoreW` 只读查找拇指指纹、Linux 检查 `/etc/ssl/certs` 等常见信任路径），输出 `not_exported` / `untrusted` / `trusted` / `unknown`（Firefox 使用独立 NSS 库时在指引里单独说明）；<br>- **分平台信任引导**：提供一键导出 `.crt`/`.pem` 及 macOS（钥匙串访问步骤 + 可选复制命令）、Windows（`certmgr.msc` / `certutil` 手动指引）、Linux、Firefox 分 Tab 指南；**绝不静默提权篡改系统证书库**；<br>- **上游自签名允许开关**：默认关闭（校验证书链防中间人风险）；设置中提供「忽略上游 TLS 证书错误」开关（仅开发联调时手动开启，开启后状态区显示弱警示）。 |
| `FR-04` | HTTPS 解密策略与 Pinning 直通 | 3 种解密模式：① **全部解密（排除黑名单）**；② **仅解密指定域名（白名单）**；③ **仅捕获明文 HTTP**。域名规则支持精确匹配与通配符（`*.example.com`）。内置常见高敏感/Certificate Pinning 域名建议清单（如网银、系统更新、遥测服务）供用户一键导入黑名单。任何 `tls_failed` 条目行内与检视区均提供「一键加入直通列表」。 |
| `FR-05` | 协议捕获、解压与流式截断护栏 | 支持 HTTP/1.1 明文与 HTTPS MITM 捕获；MITM ALPN 优先协商 `http/1.1` 保证稳定回落与零兼容性陷阱；SSE 实时增量透传并捕获事件预览；WebSocket 记录 HTTP 101 握手头与连接生命周期/字节数后原始双向透传。预览侧支持 `gzip`、`deflate`、`br`、`zstd` 自动解压（客户端收到保持原字节编码无损）。单条常规 Body 预览上限可配置（默认 **`2 MB`**），超限标记 `truncated: true` 但转发绝不中断。 |
| `FR-06` | **发送前/接收后截取修改（请求与响应断点）** | 纯 Rust 声明式拦截引擎（**零 JS 沙箱**）：<br>- **断点规则**：`id`、`name`、`enabled`、`url_pattern`（通配符或线性正则，免疫 ReDoS）、`methods`（空=全部）、`break_request`（发送前截取）、`break_response`（接收后截取）、`status_filter`（可选状态码段如 `4xx/5xx`）；<br>- **全局总开关**：独立开关，关闭总开关即刻停止拦截并自动原样放行所有挂起连接；<br>- **发送前截取（请求断点）**：命中后暂停向上游转发，挂起队列弹出编辑器，可修改 **Method / URL / Query / Headers / Cookies / Body**（可切换 Pretty/Raw/JSON），提供 4 个动作：① **放行发送（Execute）**（自动重算 `Content-Length`、去除冲突 `Transfer-Encoding`）；② **原样放行（Skip）**；③ **直接伪造响应（Mock Reply）**（不打上游，直接填写状态码/Headers/Body 返回客户端）；④ **中止连接（Abort）**；<br>- **接收后截取（响应断点）**：上游返回后暂停向客户端写入，若响应带压缩则先自动解压为明文供编辑，可修改 **Status Code / Reason / Headers / Set-Cookie / Body**，提供 3 个动作：① **放行返回（Execute）**（自动更新 `Content-Length` 并剥离过期 `Content-Encoding` 防止客户端解压报错）；② **原样放行（Skip）**；③ **中止连接（Abort）**；<br>- **防死锁与防 OOM 护栏**：可配置挂起超时（默认 **`120s`**，超时自动原样放行并标记 `timeout_passed`）；一键「全部放行（Resume All）」；代理停止或退出应用时自动释放全部挂起连接；断点单 Body 缓冲硬上限 **`4 MB`**（超限自动跳过拦截并记录提示）；并发最大挂起数 `32`（超出自动原样放行防耗尽连接池）。 |
| `FR-07` | **重放与编辑参数重放（Repeat & Compose）** | 针对任意已捕获 HTTP/HTTPS 条目提供 3 级重放：<br>- **原样重放（Repeat）**：宿主直接按原请求方法/URL/Headers/Body 重发（可配置是否经过当前代理与断点，默认跳过断点直接打上游以免自己拦自己），新结果以 `[重放]` 徽标插入列表；<br>- **高级重放（Repeat Advanced）**：小弹层配置次数（`1–100`）、并发（`1–10`）、间隔（`0–10000 ms`），执行后展示汇总（成功/失败/平均耗时）；<br>- **编辑参数重放（Edit & Replay）**：一键拉入 API 调试器 Quick Tab（完整还原 URL、Query、Path、Headers、Cookies、Auth、Body），用户自由改参发送；并支持在抓包详情或调试器响应区一键对比「**本次重放 vs 原抓包响应**」的 JSON 结构/文本 Diff。 |
| `FR-08` | 双视图、跟随与容量控制 | **Sequence（序列列表）** + **Structure（域名树）** 双视图联动；域名树按 `scheme://host:port` → 路径层级聚合计数与错误红点，点击即时筛选。支持「自动滚动」「暂停录制（保网停录）」「清空全部」。内存热窗默认 `2,000` 条，SQLite 滚动上限默认 `10,000` 条（FIFO 自动裁剪，设置页可调）。 |
| `FR-09` | 多维复合过滤栏 | 多条件 AND 组合且输入防抖 `150ms`：关键词/线性正则（URL/Host/Path，可选含 Headers/Body）、协议、资源类型（Fetch/XHR / Doc / CSS / JS / Font / Img / Media / Manifest / WS / SSE / Wasm / Tunnel / Other，按 Chrome DevTools 风格优先识别 `Sec-Fetch-Dest` 与 `X-Requested-With` 并兼容历史数据）、HTTP 方法、状态码分组（2xx/3xx/4xx/5xx/失败）、断点/重放标记筛选、仅看选中域名。 |
| `FR-10` | 全能请求/响应检视器 | **Overview**（完整元数据 + Timing 五段微条：DNS / TCP / TLS / TTFB / Download）、**Request**（Headers / Query / Cookies / Body `Pretty·Raw·Hex`）、**Response**（Headers / Set-Cookies / Body `Pretty·Raw·Hex·Image`）；复用 `prettyJsonLossless`，单文本超 `200,000` 字符自动降级纯文本防卡死。 |
| `FR-11` | 一键流转与无工作区独立模式 | 一键「存为已保存请求」「存为 Mock 规则/Stub」（复用 [SaveResponseToMockModal.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/modals/SaveResponseToMockModal.vue)）、「复制 cURL」、「导入/导出 HAR 1.2」。无工作区时除「存为请求 / 存为 Mock」需弹出打开/新建工作区引导外，其余全部能力完整可用。 |
| `FR-12` | 敏感头脱敏与隐私清除 | 「存为 Mock / 导出 HAR / 复制 cURL」默认勾选敏感头脱敏（替换 `Authorization`/`Proxy-Authorization`/`Cookie`/`Set-Cookie`/`X-Api-Key`/`X-Auth-Token` 为 `<REDACTED>`）；「重放 / 编辑参数重放」默认保留原鉴权头以便本地复现并展示弱提示。支持设置「退出应用时自动清空抓包缓存」。 |

### 4.2 设置弹窗（`SettingsModal.vue`）改造规格（`FR-13`）

将现有单页平铺的 [SettingsModal.vue](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/frontend/src/components/modals/SettingsModal.vue) 升级为清晰左侧/顶部 **4 页签结构**（「通用」「代理抓包」「钥匙串凭据」「快捷键」），防止设置项堆叠过长。其中新增 **「代理抓包」** 页签作为全部抓包参数的权威管理入口，含 4 大分组：

| 分组 | 配置项 | 控件类型 | 默认值 | 说明与联动行为 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 代理监听与上游代理链** | 默认监听端口 | 数字输入（`1024–65535`）+ 保存/重绑 | `8888` | 与控制栏 `:8888 ▾` Popover 同源；运行中改动自动重绑并同步更新已接管系统代理 |
| | 启动抓包时自动接管系统代理 | 开关 | `关`（首次由用户显式开启） | 避免未信任 CA 就自动接管造成浏览器弹窗 |
| | 捕获本机回环 / Mock 端口流量 | 开关 | `关` | 默认 bypass `localhost,127.0.0.1,::1`，避免与底部 Mock 流量抽屉重复 |
| | 上游代理链模式 | 单选（`直连` / `自动跟随原系统代理` / `手动指定`） | `自动跟随原系统代理` | 兼容 Clash / 公司代理，手动模式支持地址与 OS Keyring 凭据引用 |
| **2. HTTPS 根证书与解密** | 根 CA 状态与操作 | 只读指纹 + 三态徽标 + 导出 `.crt` + 平台引导 + 重新生成 | 自动生成 | 不导出私钥；重新生成前二次确认 |
| | HTTPS 解密模式 | 单选（`全部解密` / `仅白名单` / `仅明文 HTTP`） | `全部解密` | 白/黑域名表格支持 `*.domain` 增删与常见 Pinning 建议一键导入 |
| | 忽略上游 TLS 证书错误 | 开关（带安全警示） | `关` | 仅供联调自签名测试服 |
| **3. 拦截断点参数** | 挂起超时自动放行（秒） | 数字输入（`15–600`） | `120` | 防止用户切走忘记放行导致浏览器一直转圈 |
| | 断点单 Body 最大缓冲 | 下拉（`1 MB` / `2 MB` / `4 MB`） | `4 MB` | 超限自动原样放行防内存飙升 |
| | 重放请求默认跳过断点 | 开关 | `开` | 防止原样重放时再次被自己的断点拦住 |
| **4. 容量、性能与隐私** | 内存热窗 / SQLite 保留上限 | 下拉（`500/2000/5000`；`5000/10000/50000`） | `2,000` / `10,000` | 超限自动按 FIFO 淘汰旧条目 |
| | 单条 Body 预览截断上限 | 下拉（`512 KB` / `1 MB` / `2 MB` / `4 MB`） | `2 MB` | 仅限预览采样，透传客户端始终无损流式 |
| | 退出应用自动清空抓包缓存 | 开关 | `关` | 开启后完全退出时清空 `capture_entries` |
| | 导出 / 存 Mock 默认脱敏敏感头 | 开关 | `开` | 可在每次保存/导出弹窗临时覆盖 |

### 4.3 macOS 顶部原生菜单栏（`menu.rs`）与系统托盘（`tray.rs`）改造规格（`FR-14`）

#### macOS 原生顶部菜单栏（在 [menu.rs](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/src-tauri/src/menu.rs) `Mock` 菜单后新增「抓包 / Capture」菜单）

| 菜单项 ID | 中文标签 | 英文标签 | 类型 | 快捷键 | 行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `menu:capture_open_module` | 打开接口抓包 | Open Traffic Capture | MenuItem | `CmdOrCtrl+Shift+C` | 切换至 `traffic_capture` 模块 |
| `menu:capture_toggle_proxy` | 启动 / 停止抓包代理 | Start / Stop Capture Proxy | CheckMenuItem（勾选态同步运行态） | `CmdOrCtrl+Shift+P` | 启停本地 `:8888` 代理 |
| `menu:capture_toggle_system_proxy` | 接管系统代理 | System Proxy | CheckMenuItem | `CmdOrCtrl+Shift+Y` | 接管/还原 OS 系统代理 |
| `menu:capture_toggle_recording` | 暂停 / 恢复录制 | Pause / Resume Recording | CheckMenuItem | — | 保网停录或恢复入库 |
| `menu:capture_toggle_breakpoints` | 启用拦截断点 | Enable Breakpoints | CheckMenuItem | `CmdOrCtrl+Shift+B` | 开启/关闭请求与响应断点 |
| `menu:capture_resume_all` | 全部放行挂起请求 | Resume All Intercepted | MenuItem（有挂起时启用） | — | 一键放行所有断点挂起连接 |
| `menu:capture_clear` | 清空抓包列表 | Clear Captured Traffic | MenuItem | — | 触发清空确认/立即清空 |
| `menu:capture_cert_guide` | HTTPS 根证书指引… | HTTPS Root CA Guide… | MenuItem | — | 打开证书导出与平台信任引导 |
| `menu:capture_settings` | 代理抓包设置… | Capture Settings… | MenuItem | — | 直达 `SettingsModal`「代理抓包」页签 |

> 同步在 `menu:quit` 与 `RunEvent::ExitRequested` 退出路径中接入**强制还原系统代理**钩子（仅当进程本次接管过系统代理时执行，超时保护 `2s` 防止阻塞退出）。

#### 三端系统托盘右键菜单（扩展 [tray.rs](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/src-tauri/src/tray.rs)）

- 在现有「显示 SimMock / 退出」之间插入紧凑抓包状态组：
  - `显示 SimMock` / `Show SimMock`
  - ---
  - 状态行（禁用态只读）：`抓包代理：运行中 (:8888)` / `已停止`（有挂起断点时附 `(2 个挂起)`）
  - `启动 / 停止抓包代理`（带勾选状态）
  - `接管系统代理`（带勾选状态；若存在崩溃残留快照则动态显示 `恢复上次未还原的系统代理`）
  - `启用拦截断点`（带勾选状态）
  - `全部放行挂起请求`（仅挂起数 > 0 时启用）
  - `打开抓包设置…`
  - ---
  - `退出（自动还原系统代理）` / `Quit (Restore System Proxy)`
- 托盘 Tooltip 同步反映 Mock 服务数 + 抓包端口/系统代理状态；切换语言时通过 `tray_state.set_locale` 与 `menu::apply_app_menu` 实时重建原生菜单与托盘。

### 4.4 全场景右键菜单规格（`FR-15`）

| 右键场景 | 完整菜单项（按高频顺序分组） |
| :--- | :--- |
| **1. 流量列表行** | 重放至 API 调试器（编辑参数重放） · 原样重放 · 高级重放… ｜ 存为已保存请求 · 存为 Mock 规则/Stub ｜ 复制 URL · 复制 cURL（默认脱敏） · 复制请求/响应 Body · 导出选中为 HAR ｜ 仅看此域名 · 为此 URL 添加请求/响应断点 · 将此域名加入 HTTPS 直通列表 · 将此域名加入解密白名单 ｜ 删除此条 |
| **2. 流量列表空白区** | 启动 / 停止抓包代理 · 开启 / 关闭系统代理 · 暂停 / 恢复录制 · 启用 / 关闭拦截断点 · 全部放行（有挂起时启用） ｜ 自动滚动跟随 · 清空列表 · 导入 HAR 文件… · 代理抓包设置… |
| **3. 域名树节点** | 仅看此域名（Focus） · 清除域名筛选 ｜ 将此域名加入 HTTPS 直通列表 · 将此域名加入解密白名单 · 为此域名新建断点规则 ｜ 导出此域名为 HAR · 删除此域名全部记录 |
| **4. 系统托盘图标** | 见 4.3 节托盘菜单规格（支持不开主窗口盲操启停与还原代理） |

### 4.5 全栈国际化（i18n）设计规格（`FR-16`）

- **三层同源双语体系**：
  1. **前端 UI（Vue `vue-i18n`）**：在 `frontend/src/i18n/zh-CN.ts` 与 `en-US.ts` 下新增独立 `capture` 命名空间，按 13 个子域拆分（`module` / `toolbar` / `filter` / `table` / `tree` / `inspector` / `breakpoint` / `replay` / `cert` / `sysProxy` / `settings` / `contextMenu` / `errors`），所有文案使用参数插值（如 `{port}`、`{n}`、`{host}`），禁止字符串硬拼中英文字面量；
  2. **Rust 宿主错误（`BilingualError`）**：所有 `capture.*` 错误码（如 `capture.port_in_use`、`capture.loop_detected`、`capture.upstream_proxy_failed`、`capture.sys_proxy_failed`、`capture.ca_generation_failed`、`capture.breakpoint_body_too_large`、`capture.har_invalid`）均自带准确中英双语提示，复用前端 `formatHostError(err, workbench.locale)` 统一呈现；
  3. **OS 原生菜单与托盘**：切换语言时前端触发既有 `set_ui_locale` IPC，宿主同步调用 `apply_app_menu` + `tray_state.set_locale` 即时重建菜单与 Tooltip，零需重启应用。
- **质量门禁**：新增自动化 Node 测试断言 `zh-CN.capture` 与 `en-US.capture` **叶子键 100% 一一对称且无空串**；Playwright 布局审计须在中英文双语下同时通过防折行/防截断检查（英文按钮比中文长约 30%～50%）。

---

## 5. 小体积与高性能专项架构 & 三仓职责分工

### 5.1 小体积与高性能工程设计

| 维度 | 具体工程手段 | 目标预算 |
| :--- | :--- | :--- |
| **二进制体积控制** | 复用现有 `tokio`、`rustls`、`sqlx`、`sha2`、`base64`、`rand`、`url`、`serde`、`chrono`、`uuid`；仅引入精简纯 Rust 依赖（如 `hyper` 轻特性、`tokio-rustls`、`rcgen`、`lru`、`flate2`、`brotli-decompressor`、`zstd`）；**严禁引入 OpenSSL、Node、Python、Chromium 或 JVM**；Cargo Release 保持 `lto`/`strip` 协同 | Rust 二进制增量 **< 1.5 MB** |
| **前端包体控制** | 「接口抓包」模块走 `defineAsyncComponent` **按需懒加载**；**自研轻量固定行高（`28px`）虚拟列表组件（约 120 行 TS）**，不额外引重型表格库；检视器按需复用现有 Monaco 编辑器与 `prettyJsonLossless` | 前端构建增量 **< 35 KB (gzip)** |
| **低延迟转发** | 根 CA 采用 **ECDSA P-256**（签发叶证书 `< 1 ms`）+ `512` 槽位 LRU 缓存；常规无断点请求采用**零整包缓冲流式转发**（`tokio::io::copy` / Hyper Body 边收边发 + 旁路 Tee 前 `2 MB` 采样） | HTTP **< 3 ms**；MITM 缓存命中 **< 8 ms** |
| **高并发防卡顿** | 代理采集路径投递至有界 `mpsc` 通道（满则丢采样计数而不阻塞转发）；后台写库协程按 **`100 ms` 或 `50` 条合并为单事务批量写入 SQLite WAL**；向前端推送按 **`50 ms` 或 `100` 条合并轻量摘要**（不含 Body，详情按选中行懒加载） | 100+ req/s 下零转发阻塞、前端 **60 fps** |
| **内存防膨胀** | 前端 `shallowRef<CaptureEntrySummary[]>([])` 避免深度 Proxy 开销；虚拟列表行组件 `v-memo` 精准更新；大文本（`> 200,000` 字符）自动切纯文本；热窗上限 `2,000` 条 + SQLite FIFO 上限 `10,000` 条 + 断点队列硬上限 `32` 个连接 / `4 MB` | 空闲增量 **< 2 MB**；满热窗约 **< 25 MB** |

### 5.2 Rust 宿主模块拓扑（`simmock-desktop/src-tauri/`）

- 新增独立目录 `src-tauri/src/capture/`：
  - `mod.rs`：`CaptureManager` 状态机、Tauri IPC 命令、节流批推送调度、退出自还原勾子；
  - `proxy_server.rs`：纯 Rust HTTP/HTTPS 代理服务器、CONNECT 分流、防自循环、上游代理链、SSE/WS 记录、解压采样与 Timing 五段埋点；
  - `mitm_ca.rs`：ECDSA P-256 根 CA 管理（`0600` 隔离）、三态 OS 信任探测、动态 SAN 叶证书签发与 LRU 512 缓存；
  - `sys_proxy.rs`：macOS (`networksetup`) / Windows (注册表 + PAC 快照 + WinINet 广播) / Linux (`gsettings` / KDE / 环境变量兜底) 与原代理探测；
  - `breakpoints.rs`：声明式请求/响应断点匹配器（线性正则防 ReDoS）、异步挂起队列（`oneshot` 决议 + 超时自动放行 + `4 MB` 护栏 + 伪造响应构造）；
  - `replay.rs`：原样重放、并发/间隔高级重放执行器与响应摘要收集；
  - `capture_store.rs`：私有 SQLite WAL 批写事务、多维索引过滤查询、FIFO 淘汰与 HAR 1.2 导入导出。
- 对既有文件的精准增量修改点：
  - `src-tauri/src/menu.rs`：增加「抓包 / Capture」子菜单与双语标签同步；
  - `src-tauri/src/tray.rs`：增加抓包状态行、开关、残留代理恢复与全部放行菜单项；
  - `src-tauri/src/lib.rs`：挂载 `CaptureManager`、启动检测崩溃快照、退出路径自动还原系统代理与按需清空缓存；
  - `src-tauri/src/commands.rs`：注册抓包 IPC 命令；
  - `src-tauri/Cargo.toml`：按 5.1 节最小依赖策略新增纯 Rust crate（不碰 `simmock-core` 依赖版本）。

### 5.3 私有 SQLite (WAL) 表结构与 IPC 契约

- **新增表**：
  - `capture_entries`（含索引 `(started_at_ms)`、`(host, path)`、`(status_code)`、`(is_replay)`、`(intercepted_phase)`）：元数据 + `timing_json` + 请求/响应头 JSON + 截断后预览 Blob + 截断/二进制/TLS 状态标记；
  - `capture_breakpoints`：声明式断点规则（`id`、`name`、`enabled`、`url_pattern`、`is_regex`、`methods_json`、`break_request`、`break_response`、`status_filter`、`sort_order`）；
  - `capture_settings`：单行 JSON 配置（端口、上游代理链、HTTPS 解密模式、白/黑名单、断点超时与 Body 上限、容量上限、脱敏与自动清空开关）；
  - `sys_proxy_snapshots`：接管前 OS 代理快照（`platform`、`service_or_scope`、`original_state_json`、`captured_port`、`upstream_proxy_url`、`active`、`created_at_utc`）。
- **IPC 命令清单**：
  - 生命周期与设置：`capture_get_status` / `capture_start` / `capture_stop` / `capture_pause_recording` / `capture_get_settings` / `capture_update_settings`
  - 系统代理与恢复：`capture_set_system_proxy` / `capture_detect_upstream_proxy` / `capture_check_stale_proxy_snapshot` / `capture_restore_stale_proxy` / `capture_dismiss_stale_proxy`
  - 根 CA 与解密策略：`capture_get_ca_info` / `capture_check_ca_trust` / `capture_regenerate_ca` / `capture_export_ca` / `capture_add_domain_rule` / `capture_remove_domain_rule`
  - 断点管理与决议：`capture_list_breakpoints` / `capture_save_breakpoint` / `capture_delete_breakpoint` / `capture_set_breakpoints_enabled` / `capture_resolve_intercept` / `capture_resume_all_intercepts`
  - 流量查询与流转：`capture_list_entries` / `capture_get_entry_detail` / `capture_delete_entries` / `capture_clear_entries` / `capture_replay_entry` / `capture_replay_advanced` / `capture_export_har` / `capture_import_har`
- **事件流**：
  - `capture://entry-batch`（`50 ms` / `100` 条批合并轻量摘要）
  - `capture://status-changed`（运行态、端口、系统代理、断点总开关、挂起数、残留快照告警）
  - `capture://intercept-pending`（新增/超时/解除的挂起断点项与倒计时基准时间）

### 5.4 三仓边界

- `simmock-core`：**零改动**；
- `simmock-server`：**零改动**。

---

## 6. 边界条件、异常处理与双语错误矩阵

| 场景类别 | 具体边界用例 | 预期行为与双语错误码 |
| :--- | :--- | :--- |
| **端口占用 / Mock 冲突** | 端口被其他进程或本地 Mock 占用 | 拒绝启动并保留旧态，返回 `capture.port_in_use`，支持 Popover 内即时改端口 |
| **运行中改端口失败** | 新端口绑定成功但同步刷新系统代理失败 | 自动回滚至旧端口并保持原代理监听，返回 `capture.port_rebind_rollback` |
| **代理自循环** | 请求打向代理自身端口或含 `X-SimMock-Capture-Hop` | 立即终止转发并返回 `508 Loop Detected`（`capture.loop_detected`） |
| **上游代理链不可达** | 原 Clash/公司代理已关闭或地址错误 | 返回 `502 Bad Gateway` 并在检视区明确标注「上游代理连接失败」（`capture.upstream_proxy_failed`），区别于目标站点故障 |
| **TLS Pinning 失败** | 客户端拒绝自签名叶证书 | 单连接失败记录 `tls_failed` 不影响其余连接；行内一键「加入直通列表」 |
| **断点超时 / 超大 Body / 并发满** | 用户忘记放行、Body > `4 MB` 或挂起 > `32` 个 | 超时/超限/满队列自动**原样放行**并标记提示，绝不卡死浏览器或耗尽内存 |
| **修改断点后长度不一致** | 编辑 JSON Body 或解压响应后放行 | 自动重算 `Content-Length`、剥离过期 `Content-Encoding` 与互斥 `Transfer-Encoding` |
| **系统代理异常残留** | 进程强杀未走退出钩子 | 下次启动扫描 `sys_proxy_snapshots.active == 1`，横幅与托盘高亮提示一键恢复 |
| **CA 信任探测不可用** | 非标准 Linux 发行版或只读受限权限 | 降级状态为 `unknown` 并展示通用手动导入说明，绝不误报或崩溃 |
| **无工作区保存资产** | `activeWorkspaceId == null` 点存为请求/Mock | 保留现场不丢抓包，引导打开或创建工作区后继续 |

---

## 7. 安全、权限与性能约束

- **CA 私钥绝对隔离**：私钥仅存应用私有目录 `0600`（Unix）/ 用户私有 ACL（Windows），不存进工作区 Git 目录、不放普通凭据面板、永不经导出/日志/IPC 泄露。
- **零静默提权**：不后台静默修改系统根证书信任库；上游代理账密存 OS Keyring；导出/存 Mock/复制 cURL 默认脱敏敏感头。
- **防恶意载荷与 XSS**：SVG 图片预览禁脚本执行（按代码或安全静态 `<img>` 展示）；JSON 格式化复用 `prettyJsonLossless` 并在超 `200,000` 字符降级纯文本。
- **零 JS 沙箱**：断点匹配与过滤全部使用纯 Rust 线性时间 `regex`（防 ReDoS）与通配符实现。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：**`T2` 全套**（涉及 TLS MITM 安全边界、OS 系统代理修改与崩溃恢复、断点挂起并发与防死锁、上游代理链与二进制体积/性能门禁）。
- **自动化验证清单**：
  1. **Rust 单测与集成测试（`simmock-desktop/src-tauri`）**：
     - ECDSA P-256 根 CA 生成、私钥 `0600`、导出仅含公钥、SAN 与 LRU 512 命中；
     - HTTP/1.1 明文转发、大包流式透传与 `2 MB` 截断标记、`gzip/deflate/br/zstd` 无损采样解压；
     - HTTPS CONNECT 直通与本地测试信任下的 MITM 解密闭环；
     - 请求断点（修改发送 / 伪造响应 / 中止 / 超时放行 / `4 MB` 跳过）与响应断点（解压修改 / 重算长度去压缩头 / 全部放行）；
     - 原样重放与高级并发重放、代理自循环 `508` 拦截、上游代理链转发与故障区分；
     - 系统代理适配器（Mock 命令层验证 macOS/Windows/Linux 快照保存、端口重绑更新与崩溃自愈）；
     - `menu.rs` 与 `tray.rs` 中英双语标签及动作映射单测；SQLite WAL 批写、FIFO 淘汰与 HAR 1.2 往返。
  2. **前端单测、i18n 与构建门禁（`simmock-desktop/frontend`）**：
     - `vue-tsc --noEmit`、`npm run build` 全绿，验证抓包懒加载 chunk `< 35 KB (gzip)`；
     - `zh-CN.capture` 与 `en-US.capture` **叶子键 100% 对称**且无空串测试；
     - 过滤组合、域名树增量聚合、脱敏转换、虚拟滚动窗口计算与 `shallowRef` 批处理 Store 单测。
  3. **Playwright 多分辨率 × 双主题 × 双语布局审计**：
     - `1024×680` / `1280×720` / `1440×900` / `1920×1080` / `2560×1440` × `light`/`dark` × `zh-CN`/`en-US` 验证：零横向溢出、英文按钮不裁切、过滤芯片换行、`2,000` 条记录 DOM 渲染行 ≤ 60 行、断点编辑面板交互与焦点环清晰。
  4. **体积核验**：对比改动前后 Release 二进制增量确认 `< 1.5 MB`。
- **端到端人工验收清单**：
  - [ ] 无工作区 3 步开启 HTTPS 抓包，并在 macOS/Windows 上验证 Clash/上游代理链共存不断网
  - [ ] 设置弹窗「代理抓包」页签与控制栏 `:8888 ▾` 双入口改端口实时联动并刷新系统代理
  - [ ] 配置请求断点改参、伪造响应；配置响应断点改状态码与 JSON Body；验证超 `120s` 自动放行
  - [ ] 执行原样重放、高级批量重放与编辑参数重放（跳转 API Caller 并与原响应 Diff）
  - [ ] 验证 macOS 顶部「抓包」菜单、托盘菜单与 4 处右键菜单全功能及中英文即时切换
  - [ ] 模拟强杀重启验证残留代理快照一键还原；更新 [USER_MANUAL.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/docs/USER_MANUAL.md)

---

## 9. 分期交付计划与待确认项

### 9.1 单仓分阶段推进（Phase A ~ E）

1. **Phase A — 代理与 CA 内核**：`mitm_ca.rs` + `proxy_server.rs`（HTTP/1.1、CONNECT 直通/MITM、ALPN、上游代理链、防自循环、解压与 2MB 流式采样、Timing 埋点）+ 集成测试。
2. **Phase B — 系统代理、崩溃自愈与 SQLite 存储**：`sys_proxy.rs`（三端适配 + 原代理探测 + 快照恢复）+ `capture_store.rs`（WAL 批写、FIFO、HAR 1.2）+ IPC 命令与 `50ms` 批推送。
3. **Phase C — 断点截取与重放引擎**：`breakpoints.rs`（请求/响应断点、伪造响应、超时/并发/`4 MB` 护栏）+ `replay.rs`（原样/高级重放）。
4. **Phase D — 全套 UI、设置页签、菜单托盘、右键与 i18n**：按 [traffic-capture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/simmock-desktop/design-system/simmock-desktop/pages/traffic-capture.md) 实现工作台、虚拟列表、断点编辑器、`SettingsModal` 4 页签改造、`menu.rs` / `tray.rs` / `StatusBar` / 4 处右键菜单及全量双语 `i18n`。
5. **Phase E — 流转闭环、体积性能核验与 T2 审修验收**：打通 API 调试器编辑重放与 Diff、存为请求/Mock、无工作区引导、二进制/包体核验、Playwright 审计及 3～5 轮内收敛的对抗审阅。

### 9.2 待锁版确认项（Open Questions）

1. **分期交付确认**：是否按 Phase A~E 完整执行（含请求/响应断点、上游代理链、macOS 菜单与托盘改造、设置 4 页签改造）？
2. **默认策略确认**：默认端口 `8888`、接管前自动跟随原系统代理（兼容 Clash/公司代理）、断点默认超时 `120s` 自动放行、关闭主窗口继续托盘抓包而**完全退出时自动还原系统代理**——是否符合你的预期？
3. **默认脱敏与容量**：「存为 Mock / 导出 HAR / 复制 cURL」默认脱敏敏感头，「重放 / 编辑重放」默认保留原鉴权头并弱提示；热窗 `2,000` 条 / SQLite `10,000` 条 / 预览 `2 MB` / 断点缓冲 `4 MB`——是否需要调整？
