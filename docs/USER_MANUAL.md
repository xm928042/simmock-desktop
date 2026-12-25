# SimMock Desktop 用户手册 / User Manual

## 1. 核心工作流（双工作台 + 6 步闭环）

1. **打开或新建 Git 友好工作区（Workspace）**：首次打开会自动初始化包含示例接口的本地工作区；欢迎页、顶栏 `+` 与左侧请求集合空状态已统一收口为单一的 **「打开 / 新建工作区」** 入口（系统菜单仍保留 `文件 → 打开工作区目录…`（`⌘O` / `Ctrl+O`）快捷入口）。在顶栏工作区展开列表中，鼠标悬浮或键盘聚焦任一项目即可查看其完整存放地址，每行右侧提供「在访达 / 资源管理器中打开目录」与「从列表移除工作区（不删除本地文件）」按钮。弹窗内选择目录后若根部已存在 `simmock.project.json`，将立即自动回填项目标识、名称与默认端口，并将主按钮切换为 **「打开工作区」**；若选择外层父目录，则采用 `<工作区名称>/` 子目录模式存放全部数据（若已存在同名未初始化目录或直选同名目录，则直接复用不再嵌套；若填写的目标子目录已存在工作区，也会即时预警并提供「直接打开该工作区」按钮）。打开目录以 `simmock.project.json` 为固定指纹索引：直选工作区目录直接打开；直选包含单个工作区的外层父目录会自动定位打开，包含多个工作区时会列出候选子目录名引导点选。打开仅包含 `apis/` 的存量工作区时，原有路由全部归属「Mock 服务」，可在「API 调用」空状态按需新建或一键复制生成初始请求集合。
2. **在「API 调用」进行日常联调**：左侧默认进入独立的 **API 调用**工作台，支持五协议（**HTTP / GraphQL / SSE / WebSocket / HTTP/2 gRPC**）请求调试、集合目录与本地历史记录（`集合 | 历史` 切换，持久化至应用私有 SQLite WAL，支持重放与存为集合）、环境变量替换、HTTP 断言、一键 **「填入本地 Mock 地址」**、在途请求 **「取消」** 以及仅保留于请求栏最右的唯一分栏方向切换按钮；请求草稿独立持久化至 `requests/`，保存时绝不修改 `apis/` 或重启运行中的 Mock 服务。
   - **完整请求编辑器**：`Params`（自动识别 URL 路径变量 `:id`/`{id}` + 查询参数批量编辑）、`Headers`（自动生成默认请求头 `SimMock-Request-Id`、`Host`、`User-Agent`、`Connection`、`Accept`、`Accept-Encoding`、`Cache-Control`、`Content-Length`、`Content-Type` 与 Auth 预览，支持显隐切换、单行开关、自定义同名覆盖划线提示，以及原生 Header 键名与按键名智能值联想下拉）、`Auth`（Bearer / Basic / API Key 与明文密钥风险提示）、`Body`（统一 10 模式下拉切换：`none / json / text / xml / html / javascript / raw / multipart / urlencoded / binary`，含文件选择上传）、`Assertions`、`Extract`（零 JS 沙箱声明式响应提取至本地环境或 OS 钥匙串）以及 `Settings`（超时、重定向、最大响应体积、自动解压、本机自签名 TLS 跳过校验）。
   - **全工作台 `${...}` 变量与表达式自动联想（按场景精准收口）**：URL、Headers、Params、Auth（含 API Key 名称）、Multipart（含字段 Key）、WebSocket、Assertions、Mock Rules、Step Pipeline、Data Bank SQL/Redis 参数、Scenario 与 Monaco 模板编辑器统一内置基于单一真源引擎的 `VarInput` / `VarTextArea`（共享浮层与右上角 `{x}` 快捷入口）与悬浮预览（动态拉取 `simmock-core` 全部 41 个内置函数 + 33 个 Faker 方法，共 74 条元数据）；按场景真实运行时能力收口候选——**Mock JSON 响应体**开放全部能力、**主动发请求**隐藏无上下文的 `request.*`、**匹配条件**支持 `${vars.*}` + `${request.*}`（支持跨字段签名比对如 `${md5(request.body.id + vars.global.secret)}`）与确定性纯函数并屏蔽随机/`faker.*`/`http_*`、**断言**保留 `${vars.*}` 与确定性纯函数、**数据银行变量/步骤/压测**屏蔽 `request.*` 与 `http_*`（接口前后置步骤保留 `request.*`）；桌面端主动发请求同步注入 `vars.global.*` 与 `vars.interface.*` 子对象并兼容扁平 `vars.<key>`；报错信息附带具体字段位置、表达式及不可用原因；支持 12 语种 Faker 命名空间与常见别名（如 `faker_jp.` → `faker_ja.`、`faker_cn.` → `faker_zh.`、`faker_us.` → `faker_en_us.`）自动纠偏与 `cn_only` 过滤，带必填参内置函数补全自动填入经实测可执行的默认参数占位符并高亮选区；数据银行变量值支持受限递归展开（默认最多 3 层，环引用报错 `template.var_cycle_detected`），HTTP/GraphQL/SSE/WS/gRPC 请求头、Multipart Key、API Key 名称及 Mock 响应头均支持 `${...}` 动态 Key 渲染；输入 `${` 或光标置于 `${|}` 内即可联想当前激活环境变量、OS 钥匙串密钥名（仅键名脱敏展示，绝不暴露明文）、数据银行变量与接口提取变量，自动吞并右侧相邻 `}` 避免双右括号，并在候选展开时拦截 `Enter`/`Tab` 防止误发请求。
   - **响应检视器与多语言「调用代码」页签**：支持只读 Monaco 代码折叠/行号/`⌘F` 搜索与自动换行切换（大于 2 MiB 自动截断提示并引导下载）、`Preview`（图片 Blob 预览、严格 `sandbox=""` 隔离 HTML 预览与二进制下载卡片）、二进制安全 **「下载保存」**、`Cookies` 解析表以及 `gzip`/`br` 解压与重定向次数徽标。原请求栏单条复制 cURL 已升级为响应折叠面板末尾的独立 **「调用代码」** 页签（未发送请求时同样立即可用），内置 51 种跨协议生成器（HTTP / GraphQL / SSE 40 种，100% 覆盖 Postman 列表并扩展了 PowerShell / Windows CMD、Python httpx、Java HttpClient、Node Fetch、TypeScript Fetch，以及 WebSocket 6 种与 gRPC 5 种），支持实时搜索、分组切换、展开当前激活环境与数据银行的非密钥 `${vars.*}` 变量（默认开启，最多 3 层递归且防环引用）、格式化/缩进/超时/重定向/自动头/裁剪选项、一键复制与剪贴板降级提示，并强制对敏感头、鉴权凭据、`${secrets.*}` 与 `is_secret` 变量执行脱敏。
   - **WebSocket / SSE 实时流交互调试**：WebSocket 支持顶栏 **「连接 / 断开连接」** 长连接会话管理、支持通过 `Headers` 配置握手请求头与 `Sec-WebSocket-Protocol` 子协议、编辑区直接 **「发送消息」**（`⌘/Ctrl+Enter`）与常用消息复用；SSE 支持持续流式接收与主动 **「断开连接」**；实时流面板新消息默认**置顶首行**显示（保留最新 500 条），WebSocket 同步标注 `↓ 收到` / `↑ 发送` / `● 系统` 方向与毫秒级时间戳。
   - **底部调试控制台（Console）**：与 **Mock 实时流量**共享底部可拖拽抽屉，按双页签实时查看脱敏后的出站请求头、响应头、耗时、重定向/解压状态及错误明细。
3. **响应一键「转存到 Mock 服务」**：在 `API 调用` 获得任意协议响应后，点击响应区顶部 **「转存到 Mock 服务」**：
   - 可选择 **「原样响应（Raw）」** 或对 JSON 响应执行 **「智能模板化（Templatize）」** 逆向生成动态 Faker/模板；
   - 自动按协议/方法/路径匹配已有 Mock 路由，支持 **「追加为新分身」** 或 **「新建 Mock 路由」**，写入 `apis/` 并热更新运行中的本地 Mock 服务；保存后可点击 **「前往 Mock 服务查看」** 直达对应分身。
4. **在「Mock 服务」管理路由、分身与反向调试**：左侧切换至独立的 **Mock 服务**工作台，集中控制本地监听启停、端口切换、`127.0.0.1` 基址复制、全局 `upstream_proxy` 透传与录屏配置；使用 `$set` / `$if` / `$then` / `$else` / `$switch` / `$raw` / `repeat()` 指令及 `${faker_zh.*}` / `${request.*}` 原生 `minijinja` 沙箱表达式编写多 Stub 匹配规则与前后置步骤（SSE Mock 原生支持 `Last-Event-ID` 请求头自动续推），并可点击 **「在 API 调用中调试」** 直接生成预填本地 Mock 地址与示例参数的调试 Tab 发起验证。
5. **集合导入导出（目标可选）**：在导入导出弹窗中，支持 SimMock JSON、Postman、OpenAPI、cURL、HAR、`.proto` 与 `websocat`（WebSocket 命令）等格式导入，可按需选择 **「仅导入为 Mock 路由」**、**「同时导入为 Mock 路由与 API 请求集合」** 或 **「仅导入为 API 请求集合」**（请求集合通过 Mock 契约映射生成初始请求，与已有路由互不误伤）。
6. **三段式场景、独立压测与双向同步**：
   - 在 **场景** 编排 `Setup` -> `Main` -> `Teardown` 三段步骤，并结合 **数据银行**（MySQL / PostgreSQL / SQLite / Redis）提取环境变量；
   - 在 **压测** 通过独立子进程 `simmock-cli worker --stdio-ipc` 运行 `fixed_vu` / `constant_rps` / `ramping` / `spike` 压测（非回环目标需二次确认）；导出目录亦完全兼容 `simmock-cli load --remote-workers` 分布式集群发压；
   - 在 **环境变量** 与 **同步** 管理 `Local` / `Server` 双轨环境并与 **SimMock Server** 执行三路哈希对比同步。

## 2. Git 友好型工作区目录结构

```text
<parent-folder>/
└── <workspace-name>/             # 按工作区名称命名（同名未初始化目录直接复用，支持同目录多工作区）
    ├── simmock.project.json      # 固定指纹清单与项目元数据（ProjectMeta 与目录树 directories，严禁包含明文密钥）
    ├── .gitignore                # 自动确保忽略 *.local.json / .simmock-cache/ / *.secret
    ├── environments/             # Local / Server 双轨环境变量定义（仅保存 is_secret 元数据标记，不含密文）
    ├── requests/                 # API 调用独立请求集合（SavedRequestSpec，仅桌面端本地/Git 管理）
    │   ├── collection.json       # 请求目录树元数据
    │   └── <dir>/<slug>.req.json # 单条多协议请求定义（严禁明文 Secret）
    ├── apis/                     # Mock 服务多协议路由与 Stub 分身模板定义（与服务端同步对齐）
    ├── bank/                     # 数据银行数据源与操作声明（凭据仅存 OS 钥匙串）
    ├── scenarios/                # 三段式场景编排文件
    ├── load_plans/               # 压测计划配置
    ├── assets/
    │   └── assets.json           # 外部资源清单索引（Proto / CSV 等）
    ├── datasets/                 # CSV 参数化数据集文件
    └── protos/                   # gRPC .proto 服务定义文件
```

- **独立脏状态与外部热重载保护**：`requests/` 与 `apis/` 拥有互相独立的未保存状态标记；外部编辑器（VS Code / Git pull）修改工作区文件后，Rust 原生文件监听器会自动防抖重载；若前端存在未保存草稿，界面仅针对冲突域提示「保留本地改动」或「采用外部文件」，互不覆盖。

## 3. 环境变量、数据源凭据与 OS 钥匙串安全隔离

- 普通环境变量与配置写入工作区纯文本 JSON，可安全纳入 Git 版本控制与团队 Review。
- 敏感环境变量密钥、数据库/Redis 密码与 **SimMock Server** 同步 Token 统一通过 `keyring` 存入操作系统原生钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service；Linux 无 Secret Service 时降级为应用私有目录 `0600` 机器密钥加密文件），绝不写入工作区磁盘、Git 或前端 Storage。
- 服务端同步授权的 `managed_by_server` 系统预设数据源在桌面端以只读脱敏占位呈现，不污染本地 `Local` 环境。

## 4. 实时流量与持久化日志（Live Traffic & SQLite WAL）

- 底部可折叠抽屉实时接收本地 Mock 网关流量，支持暂停缓冲、四维筛选、详情 Diff 比对、`Copy cURL`、一键 **「复制到 API 调用重放」**、**「存为 Stub」** 与 **「Templatize 为动态 Stub」**，也可点击 **「在 Mock 服务中打开」** 直达对应 Mock 路由。
- 历史日志、搜索索引缓存、Stub 历史快照（最多保留 50 份）与同步基线存储于应用私有 SQLite（`WAL` 模式），与 Git 工作区物理隔离。

## 5. HTTP/HTTPS 接口抓包代理（Traffic Capture）

独立的本地抓包调试工作台（默认监听 `127.0.0.1:8888`，与 Mock 服务端口完全解耦，无需打开工作区即可使用）：

- **双入口实时端口修改**：点击抓包工具栏的监听端口徽标（如 `:8888`）弹出轻量重绑面板，或进入 `设置 → 抓包代理` 修改端口、绑定地址、上游代理链、域名黑白名单、录制上限与退出清理策略。运行中重绑端口会原子同步已接管的系统代理；若新端口绑定失败，自动回滚至原端口。
- **系统代理接管与上游代理链**：支持 macOS / Windows / Linux 系统级 HTTP/HTTPS 代理一键接管（未启动监听时开启系统代理会自动拉起抓包代理），并自动记录接管前快照。若本机已存在 Clash/Surge 或企业代理，默认开启 `auto_follow_original` 自动串接原上游代理；开启「捕获本机回环 / Mock 端口流量」后会自动从系统代理绕过列表移除 `localhost` / `127.0.0.1` / `::1`；命令行工具可一键复制 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量；异常退出后下次启动会弹出横幅引导一键恢复原始系统代理。
- **HTTPS MITM 解密、HTTP 免证书抓包与证书安全隔离**：**抓取明文 HTTP 无需信任任何证书**。采用本机唯一 ECDSA P-256 根 CA 证书，私钥强制 `0600` 权限落盘且绝不提供导出或明文接口，仅支持导出公钥 `.crt` 供系统/浏览器/移动端手动信任（不会静默篡改系统证书库）。默认开启「根证书未信任时自动直通 HTTPS」（不断网，HTTPS 仅记录 `CONNECT` 隧道，信任后自动解密）；也可在工具栏一键切换「HTTPS 解密」开关。一键「抓包浏览器」自动注入根 CA 公钥指纹（`--ignore-certificate-errors-spki-list`），**无需安装系统证书即可直接解密 HTTPS**（隔离独立配置目录，不污染主浏览器）。支持 `whitelist` / `blacklist` / `bypass` 域名直通规则、SSL Pinning 域名建议、`allow_insecure_upstream` 上游自签跳过校验及 `TLS` 握手状态指示；Windows 系统代理仅在未开启回环抓包时追加 `<local>` 绕过。
- **Fiddler 式「拦截发送 / 拦截接收」与交互式改包放行（兼容全局拦截与名单单接口）**：
  - 工具栏提供独立的 **「拦截发送」**、**「拦截接收」** 开关与范围下拉（默认 **`全局拦截`**，零规则即可直接拦下所有发送/接收流量；可随时切换 **`名单拦截`** 仅拦截命中启用规则的接口），并支持在 `设置 → 抓包代理` 勾选「全局拦截时跳过图片/样式/字体等静态资源」。
  - 在已捕获接口的**详情栏顶栏**或**流量行右键菜单**点击「拦截发送」「拦截接收」（或「双向拦截此接口」），无需弹窗即可自动写入精确匹配规则并切入名单模式。
  - 请求/响应挂起时，**流量列表顶部会实时置顶高亮显示「待放行」行**（显示阶段、方法、URL 与自动放行倒计时）；即使中途切看其他已完成记录，也可随时点击该置顶行或工具栏 **「待放行 (N)」** 按钮切回编辑面板，不会误关总开关。
  - 挂起编辑面板内置 **Query 参数 KV 表**（与 URL 双向同步）、**Form 表单 KV 表**（`x-www-form-urlencoded` 自动识别）、**Headers KV 表 / JSON 代码视图切换**、JSON 格式化、响应状态码快捷预设（`200`/`400`/`401`/`403`/`404`/`500`）与 **`⌘↵` / `Ctrl+Enter` 快捷放行**；放行后后端自动剔除旧 `Content-Encoding` / `Transfer-Encoding` 并重算 `Content-Length`。保留 `32` 并发、`4 MB` 单报文缓冲与 `120s` 超时自动放行护栏，零 JS 沙箱。
- **一键「劫持到本地 Mock」与非阻塞自动改包规则**：抓包详情栏与右键菜单提供「劫持到本地 Mock」（自动保存为 Mock Stub、若本地 Mock 未启动则自动拉起，并启用 `MapLocalMock` 规则直接将命中流量转发到本地 Mock 端口，注入 `x-simmock-mapped-from` 溯源头，无需改前端/App 代码）。「改包规则」弹窗还支持 `MapLocalFile`（本地文件上限 `16 MB`）、`MapRemote`（远程域名/前缀重写）与 `Rewrite`（请求/响应头、Query、状态码、文本/正则替换，自动重算长度并剔除过期编码头），全程零 JS 沙箱。
- **手机端局域网抓包与扫码装证书**：点击工具栏「手机抓包」可一键切换局域网监听（`0.0.0.0:<port>` 与 `127.0.0.1:<port>` 互切），展示本机局域网 IP 与零依赖纯 SVG 二维码；代理内置只读证书下载入口（`http://<局域网IP>:<port>/cert` 与 `/ca.crt`），仅返回公开根证书并严禁暴露私钥。
- **弱网限速模拟、WebSocket 逐帧检视与噪音域名隐藏**：工具栏提供 `不限速` / `快速 4G` / `普通 3G` / `慢速 3G` / `高延迟` / `自定义限速`（支持 `设置 → 抓包代理` 微调延迟与上下行 KB/s）；WebSocket 握手成功后被动按 RFC 6455 解析记录收发数据帧（单连接上限 `200` 帧、单帧预览上限 `16 KB`），详情栏「WS 帧」标签页逐帧展示；行或域名树右键支持「隐藏此域名」，过滤栏随时恢复单个或清空隐藏列表。
- **重放、Diff 与双向联动**：支持单条 `Repeat`、并发 `Repeat Advanced`（1–100 次 / 1–10 并发 / 间隔与 P95 延迟统计）、`编辑并重放`（一键回填至 `API 调用` 快速标签页）、响应前后 Diff、脱敏 `Copy cURL`、以及 `转存到 Mock 服务` / `保存到请求集合`。
- **原生菜单、托盘与右键菜单**：macOS 顶部 `抓包 / Capture` 菜单与三端系统托盘实时同步抓包/系统代理/录制/断点状态；列表行、空白区、域名树与托盘均提供上下文右键菜单。
- **HAR 1.2 导入导出与脱敏**：默认开启导出敏感头脱敏（`<REDACTED>` 替换 `Authorization`、`Cookie`、`Set-Cookie`、`Proxy-Authorization`、`X-Api-Key`、`X-Auth-Token`）。
- **性能与小体积设计**：流式零缓冲透传（`2 MB` 旁路采样上限 + `gzip`/`deflate`/`br` 解压炸弹上限）、`50ms` IPC 批推与 `100ms/50` 条 SQLite WAL 批写、异步懒加载前端分块与 `28px` 固定行高虚拟滚动表格。

## 6. 快捷键速查

| 功能 | macOS | Windows / Linux |
| :--- | :--- | :--- |
| 打开命令面板 | `⌘K` | `Ctrl+K` |
| 发送当前请求 | `⌘Enter` | `Ctrl+Enter` |
| 保存当前模块资产（API 调用保存 `requests/`；Mock 服务保存 `apis/`） | `⌘S` | `Ctrl+S` |
| 开关实时流量抽屉 | `⌘J` | `Ctrl+J` |
| 打开接口抓包工作台 | `⇧⌘C` | `Ctrl+Shift+C` |
| 启停抓包代理 | `⇧⌘P` | `Ctrl+Shift+P` |
| 开关系统代理接管 | `⇧⌘Y` | `Ctrl+Shift+Y` |
| 开关抓包断点拦截 | `⇧⌘B` | `Ctrl+Shift+B` |
| 关闭当前请求标签页 | `⌘W` | `Ctrl+W` |
| 折叠 / 展开左侧边栏 | `⌘\` | `Ctrl+\` |
| 撤销编辑、集合树或调试历史删除操作（不抢占输入框/Monaco） | `⌘Z` | `Ctrl+Z` |
| 重做编辑、集合树或调试历史删除操作 | `⇧⌘Z` | `Ctrl+Shift+Z` / `Ctrl+Y` |

## 7. 常见问题排查

- **找不到 `simmock-cli` 压测引擎**：桌面端依次从 `SIMMOCK_CLI_PATH`、可执行文件同级目录、`resource_dir/binaries/`、开发工作区 `simmock-core/target/` 与系统 `PATH` 解析 `simmock-cli`；源码开发时先在 `simmock-core` 执行 `cargo build -p simmock-cli` 或设置 `SIMMOCK_CLI_PATH`。
- **非本机压测目标拦截**：出于安全防护，针对非回环地址执行压测时需在弹窗中完成二次目标确认。
- **HTTPS 抓包提示证书未信任或 TLS 握手失败**：在抓包工具栏点击证书状态徽标导出公钥 `.crt` 并按平台指南完成手动信任；对于启用 SSL Pinning 的应用或系统更新域名，右键域名选择「加入直通列表」。
- **抓包异常退出导致无法联网**：重新启动 SimMock Desktop，在顶部或抓包页横幅点击「一键恢复系统代理」即可按接管前快照还原；也可在系统网络设置中手动关闭 `127.0.0.1:8888` 代理。
