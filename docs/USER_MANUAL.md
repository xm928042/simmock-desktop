# SimMock Desktop 用户手册 / User Manual

## 1. 核心工作流（双工作台 + 6 步闭环）

1. **打开或新建 Git 友好工作区（Workspace）**：首次打开会自动初始化包含示例接口的本地工作区；也可点击顶栏工作区选择器新建或打开已有 Git 仓库目录。打开仅包含 `apis/` 的存量工作区时，原有路由全部归属「Mock 服务」，可在「API 调用」空状态按需新建或一键复制生成初始请求集合。
2. **在「API 调用」进行日常联调**：左侧默认进入独立的 **API 调用**工作台，支持五协议（**HTTP / GraphQL / SSE / WebSocket / HTTP/2 gRPC**）请求调试、集合目录与本地历史记录（`集合 | 历史` 切换，持久化至应用私有 SQLite WAL，支持重放与存为集合）、环境变量替换、HTTP 断言、一键 **「填入本地 Mock 地址」**、在途请求 **「取消」** 以及升级版复制 cURL；请求草稿独立持久化至 `requests/`，保存时绝不修改 `apis/` 或重启运行中的 Mock 服务。
   - **完整请求编辑器**：`Params`（自动识别 URL 路径变量 `:id`/`{id}` + 查询参数批量编辑）、`Headers`（自动生成默认请求头 `SimMock-Request-Id`、`Host`、`User-Agent`、`Connection`、`Accept`、`Accept-Encoding`、`Cache-Control`、`Content-Length`、`Content-Type` 与 Auth 预览，支持显隐切换、单行开关、自定义同名覆盖划线提示，以及原生 Header 键名与按键名智能值联想下拉）、`Auth`（Bearer / Basic / API Key 与明文密钥风险提示）、`Body`（统一 10 模式下拉切换：`none / json / text / xml / html / javascript / raw / multipart / urlencoded / binary`，含文件选择上传）、`Assertions`、`Extract`（零 JS 沙箱声明式响应提取至本地环境或 OS 钥匙串）以及 `Settings`（超时、重定向、最大响应体积、自动解压、本机自签名 TLS 跳过校验）。
   - **全工作台 `${...}` 变量与表达式自动联想（按场景精准收口）**：URL、Headers、Params、Auth（含 API Key 名称）、Multipart（含字段 Key）、WebSocket、Assertions、Mock Rules、Step Pipeline、Data Bank SQL/Redis 参数、Scenario 与 Monaco 模板编辑器统一内置基于单一真源引擎的 `VarInput` / `VarTextArea`（共享浮层与右上角 `{x}` 快捷入口）与悬浮预览（动态拉取 `simmock-core` 全部 41 个内置函数 + 33 个 Faker 方法，共 74 条元数据）；按场景真实运行时能力收口候选——**Mock JSON 响应体**开放全部能力、**主动发请求**隐藏无上下文的 `request.*`、**匹配条件**支持 `${vars.*}` + `${request.*}`（支持跨字段签名比对如 `${md5(request.body.id + vars.global.secret)}`）与确定性纯函数并屏蔽随机/`faker.*`/`http_*`、**断言**保留 `${vars.*}` 与确定性纯函数、**数据银行变量/步骤/压测**屏蔽 `request.*` 与 `http_*`（接口前后置步骤保留 `request.*`）；桌面端主动发请求同步注入 `vars.global.*` 与 `vars.interface.*` 子对象并兼容扁平 `vars.<key>`；报错信息附带具体字段位置、表达式及不可用原因；支持 12 语种 Faker 命名空间与常见别名（如 `faker_jp.` → `faker_ja.`、`faker_cn.` → `faker_zh.`、`faker_us.` → `faker_en_us.`）自动纠偏与 `cn_only` 过滤，带必填参内置函数补全自动填入经实测可执行的默认参数占位符并高亮选区；数据银行变量值支持受限递归展开（默认最多 3 层，环引用报错 `template.var_cycle_detected`），HTTP/GraphQL/SSE/WS/gRPC 请求头、Multipart Key、API Key 名称及 Mock 响应头均支持 `${...}` 动态 Key 渲染；输入 `${` 或光标置于 `${|}` 内即可联想当前激活环境变量、OS 钥匙串密钥名（仅键名脱敏展示，绝不暴露明文）、数据银行变量与接口提取变量，自动吞并右侧相邻 `}` 避免双右括号，并在候选展开时拦截 `Enter`/`Tab` 防止误发请求。
   - **响应检视器**：支持只读 Monaco 代码折叠/行号/`⌘F` 搜索与自动换行切换（大于 2 MiB 自动截断提示并引导下载）、`Preview`（图片 Blob 预览、严格 `sandbox=""` 隔离 HTML 预览与二进制下载卡片）、二进制安全 **「下载保存」**、`Cookies` 解析表以及 `gzip`/`br` 解压与重定向次数徽标。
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
my-workspace/
├── simmock.project.json      # 工作区清单与项目元数据（ProjectMeta 与目录树 directories，严禁包含明文密钥）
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

## 5. 快捷键速查

| 功能 | macOS | Windows / Linux |
| :--- | :--- | :--- |
| 打开命令面板 | `⌘K` | `Ctrl+K` |
| 发送当前请求 | `⌘Enter` | `Ctrl+Enter` |
| 保存当前模块资产（API 调用保存 `requests/`；Mock 服务保存 `apis/`） | `⌘S` | `Ctrl+S` |
| 开关实时流量抽屉 | `⌘J` | `Ctrl+J` |
| 关闭当前请求标签页 | `⌘W` | `Ctrl+W` |
| 折叠 / 展开左侧边栏 | `⌘\` | `Ctrl+\` |
| 撤销编辑或集合树操作（不抢占输入框/Monaco） | `⌘Z` | `Ctrl+Z` |
| 重做编辑或集合树操作 | `⇧⌘Z` | `Ctrl+Shift+Z` / `Ctrl+Y` |

## 6. 常见问题排查

- **找不到 `simmock-cli` 压测引擎**：桌面端依次从 `SIMMOCK_CLI_PATH`、可执行文件同级目录、`resource_dir/binaries/`、开发工作区 `simmock-core/target/` 与系统 `PATH` 解析 `simmock-cli`；源码开发时先在 `simmock-core` 执行 `cargo build -p simmock-cli` 或设置 `SIMMOCK_CLI_PATH`。
- **非本机压测目标拦截**：出于安全防护，针对非回环地址执行压测时需在弹窗中完成二次目标确认。
