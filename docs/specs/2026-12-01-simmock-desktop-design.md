# SimMock（桌面端）产品与架构设计文档

> **文档状态**：待审阅（Draft for Approval）  
> **日期**：2026-12-01  
> **目标仓库**：`/Users/zhouxiongwang/Documents/SimMock-Desktop`（独立开源公开仓）  
> **关联团队平台**：`SimMock Server`（`/Users/zhouxiongwang/Documents/SimMock`，私有仓，保持 MySQL 唯一方言）

---

## 1. 产品意图与品牌体系（Intent & Why）

### 1.1 品牌双轨定位

| 品牌名 | 产品形态 | 仓库与许可 | 目标场景 |
| :--- | :--- | :--- | :--- |
| **SimMock** | 开源跨平台桌面 IDE（`SimMock-Desktop`） | 独立公开仓（MIT / Apache-2.0） | 个人开发者 / 测试工程师本机多服务 Mock、API 调试、Git 协同、离线联调 |
| **SimMock Server** | 私有化企业团队平台（原 `SimMock` 主仓） | 独立私有仓 | 多团队共享工作台、RBAC 权限审计、统一托管 AI/MySQL 数据源、高并发 Mock |

### 1.2 为什么做这个桌面端（产品漏斗）

SimMock 最核心的竞争壁垒是**可编程响应模板引擎**（Jinja2 沙箱 + `$if`/`$repeat`/`$set`/`$switch`/`$raw` + 30+ 内置函数 + Faker），而不是“返回静态假 JSON”。但在团队私有化 Web 形态下，个人开发者与外部开源社区的试用门槛偏高。

将桌面端做成 **「Bruno + Mockoon 的结合体」**，同时解决三个诉求：
1. **对外开源破圈**：以「纯文本 Git 友好工作区 + 多项目独立端口 Mock + 可编程动态模板 + 一键规则转活模板 + 契约 Diff」形成相对 Mockoon（只 Mock 不调真实接口）和 Postman/Bruno（Mock 能力薄弱且只返回死 JSON）的鲜明差异化。
2. **本机日常高频提效**：在一个桌面工作台内用「发真实请求 → 一键转动态模板 → 本地多端口 Mock + 透传 → 契约 Diff」走完前后端联调全周期，替代散落的本地假数据脚本和多个工具来回切换。
3. **与 `SimMock Server` 双向闭环**：个人工程 100% 兼容 `SimMock Server` 导出协议（`schema_version: 2`），当需要多人协作、跨机共享或连内网企业数据库时自然升级至 `SimMock Server`；团队成员也可通过 `smp_` Token 将远端项目 Pull 到本地离线写模板、调试后再安全 Push 回团队版，使桌面端成为 `SimMock Server` 的官方 **Local Companion**。

### 1.3 五步联调闭环

1. **调（Send）**：同一接口页顶部一键切换环境（`Local Mock` / `Dev 本地后端` / `Staging`），经本机 Sidecar `httpx` 代发请求（无浏览器 CORS 限制），带入变量与环境变量，运行声明式轻断言。
2. **捕（Capture）**：调通真实接口后一键「存为 Stub」，并支持离线规则引擎 `templatize` 将静态 JSON 折叠成 `$repeat` + Faker/内置函数活模板（勾选确认后再写入）。
3. **造（Mock）**：为每个项目工作区绑定独立本地端口（如订单 `:9001`、支付 `:9002`）并行运行；支持多级匹配条件、固定/随机/弱网延迟、未命中透传真实上游及流量录制。
4. **验（Verify）**：真实后端就绪后切回真实环境再发请求，执行 **Schema Diff**（对比当前 Stub 期望结构与真实响应的缺失字段 / 多余字段 / 类型漂移 / 数组结构漂移）。
5. **同步（Sync）**：v1.0 支持 `SimMock Server` 原生 JSON（`schema_version: 2`）与 OpenAPI 3 导入导出；v1.2 支持基于 `smp_` Token 的接口级三路冲突检测 Pull / Push。

---

## 2. 目标、非目标与反目标（Goals / Non-Goals / Anti-Goals）

### 2.1 目标（Goals）
- **开箱即用**：首次启动自动创建默认本地工作区并预置演示项目（含 `$repeat` 分页、路径参数条件分支、延迟模拟与变量联动），30 秒内无需任何外部服务即可点「发送」体验完整闭环。
- **Bruno 式 Git 友好真源**：每个项目是一个本地文件夹，目录与接口拆分为人类可读的纯文本 JSON 文件，支持随业务仓库提交进 Git，并监听外部 `git pull` / 编辑器修改自动热重载。
- **Mockoon 式多服务独立端口与托盘**：支持同时打开和启停多个项目，各自绑定独立本地端口，系统托盘实时展示各服务端口状态与请求计数并支持一键启停。
- **底部实时流量面板**：无需切走当前接口页即可在底部折叠抽屉看到各个端口的实时请求与命中/透传明细，点击任一条流量直接「存为 Stub / 重放 / 对比差异」。
- **100% 模板引擎同源**：通过独立共享引擎包 `packages/simmock-engine/` 与 Golden Test 契约测试集，保证同一份模板在桌面端与 `SimMock Server` 上语法、内置函数、报错行为完全一致。
- **跨平台分发**：首发覆盖 **macOS（Apple Silicon arm64 + Intel x64）**、**Windows（x64）**，并兼容 **Linux（AppImage / deb）**。

### 2.2 非目标（Non-Goals）
- **无用户与协作后台**：不做账号注册/登录、JWT、RBAC 角色、成员管理、项目 API Token 签发、协作评论、审计日志、回收站。
- **不做重型 Postman 替代品**：不做 JS 脚本沙箱（`pm.test` / `pm.environment`）、不做多页无归属临时 Tab 浏览器（仅保留 1 个轻量「快速调试」草稿区）、不做 GraphQL / gRPC / WebSocket 全协议、不做 Collection 批量压测 Runner 或 CI 报表。
- **AI 保持只读不写**：不做 AI 直接写库/改接口/删 Stub、不做 V2 多步审批 Agent 工作流、不做会话落库/图片生成/用量账单；仅保留单一 OpenAI 兼容配置（支持本机 Ollama/vLLM）做语法问答与模板生成/修复（用户手动点击填入）。
- **不内置重型数据库驱动与运维组件**：v1.0~v1.1 数据银行不打包 MySQL / PostgreSQL / Redis 驱动（仅支持变量 + HTTP 操作 + 本地 SQLite 只读/可控写入数据源）、无 S3 对象存储、无 Prometheus `/metrics`、无多进程渲染池。
- **不做系统级抓包代理**：不做类似 Charles / Proxyman 的系统代理 MITM 劫持。
- **v1.0 不强制内置自签 HTTPS**：避免首版被操作系统根证书弹窗、Windows 杀软误报与跨平台信任链维护拖慢交付（本地自签 HTTPS 开关延后至 v1.2 可选项）。

### 2.3 反目标（Anti-Goals / 失败红线）
1. **沦为“阉割版 SimMock Server”或“缩水版 Postman”**：必须坚持 Mock-first 与本地 Git 优先心智，不堆企业后台菜单，也不跟 Postman 拼全能测试套件。
2. **敏感凭据泄露进 Git**：任何 AI API Key、`SimMock Server` 的 `smp_` Token、环境私密变量（Secret）**严禁**写入可进 Git 的工作区文件。
3. **模板引擎分叉**：绝对不允许复制一份代码后各自魔改导致同一模板在桌面端和 `SimMock Server` 渲染结果不一致。
4. **僵尸进程占端口**：桌面应用正常退出或崩溃后，绝不允许残留 Python Sidecar 进程继续占用用户本地端口（如 `:9001`）。
5. **静默覆盖团队数据**：v1.2 向 `SimMock Server` Push 同步时，绝不允许未经比对与确认就静默覆盖同事在远端改过的接口。

---

## 3. 硬约束与安全边界（Constraints）

### 3.1 仓库隔离与兼容约束
- **双仓隔离**：桌面端必须放在独立公开仓 `SimMock-Desktop`，**严禁**将 SQLite 运行态或桌面适配代码混入 `SimMock Server` 主仓（主仓长期遵守 MySQL 唯一方言约束）。
- **`SimMock Server` 协议零改造兼容**：
  - 严格对齐 `SimMock Server` 的 `backend/app/routers/port.py` 导出/导入协议：`EXPORT_SCHEMA_VERSION = 2`（兼容 `SUPPORTED_IMPORT_SCHEMA_VERSIONS = {1, 2}`）。
  - 远端同步使用 `SimMock Server` 既有的 `smp_` Project API Token（`Authorization: Bearer smp_...`），其中 `/export` 与 `/import-preview` 走读权限，`/import` 走 `write` scope。v1.0~v1.2 不要求改动 `SimMock Server` 后端接口。

### 3.2 本地安全与网络边界
1. **Control API 进程间认证**：
   - Tauri 启动时向操作系统申请一个本机环回空闲端口，并生成一次性 256-bit 随机高熵令牌（`X-Sidecar-Token`），通过环境变量或 stdin 传给 Python Sidecar。
   - Sidecar 的 Control API 仅绑定 `127.0.0.1:<control_port>`，所有管理路由（SSE 与 `/health` 的非敏感探活除外；SSE 通过短期/一次性票据或同源自定义请求机制校验，`X-Sidecar-Token` 仅在内存中持有）强制校验令牌并拒绝非受信任 `Origin`（仅允许 Tauri WebView Origin），防止用户浏览器访问恶意网页时发起本地 CSRF / DNS 重绑攻击。
2. **Mock 端口监听隔离**：
   - 每个项目的 Mock HTTP 服务**默认绑定 `127.0.0.1:<project_port>`**。
   - 仅当用户在项目配置中显式开启「允许局域网访问（LAN）」时，该项目的 Mock 服务才绑定 `0.0.0.0:<project_port>` 供手机真机或局域网同事调用；**Control API 永远锁死在 `127.0.0.1`，绝不对局域网暴露**。
3. **出站代理与防自循环**：
   - 桌面端面向本地联调，因此代理发请求与未命中透传**默认允许访问 `127.0.0.1` 与私网网段**（与团队版公网 SaaS 隔离策略不同），但仍保留用户可配置的出站黑名单与透传防自循环检测（拦截指向自身 Mock 监听端口的递归请求）。
4. **本地静态资源安全**：
   - 沿用 `SimMock` 现有的文件名净化、MIME 嗅探与防 XSS 策略（HTML/SVG 等高危文本资源响应头默认强制下载或沙箱处理，不直接同源内联执行）。

### 3.3 跨平台约束（macOS / Windows / Linux）
- **路径**：禁止硬编码 `/` 或 `~/.simmock`；Rust 侧统一使用 Tauri `PathResolver`（`app_data_dir()`、`app_log_dir()`），工作区路径统一经 `pathlib.Path` 规范化处理（兼容 Windows 盘符与大小写不敏感文件系统）。
- **凭据存储**：Rust 侧封装统一 Secret 接口（基于 `keyring` crate：macOS Keychain / Windows Credential Manager / Linux Secret Service）；当 Linux 桌面环境缺少 D-Bus Secret Service（如部分轻量窗口管理器或无头环境）时，自动降级为应用私有目录下的 `0600` 权限机器密钥加密存储文件（并向用户提示）。
- **托盘与窗口生命周期**：统一基于 Tauri v2 原生 `TrayIcon`；关闭主窗口默认最小化到托盘（可在设置中切换为直接退出），点击托盘「退出」才真正触发清理所有 Mock 端口与 Sidecar 进程。

---

## 4. 技术路线与仓库拓扑比选（Approaches）

### 4.1 桌面端框架比选

| 方案 | 架构组成 | 优势 | 代价与风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 A（已选定）** | **Tauri v2 (Rust) + Vue 3 (TS/Monaco) + 单一 Python Sidecar (FastAPI)** | 1. 100% 复用原版 Python 模板引擎与核心前端工具链；<br>2. 常驻内存约 60–90MB，系统托盘与原生钥匙串体验优秀；<br>3. Sidecar 本身也是纯 Python FastAPI 服务，可复用到命令行或独立服务 | 1. 安装包约 45–70MB（需按需裁剪 Faker locale）；<br>2. 需少量 Rust 胶水代码管理 Sidecar 生命周期与系统 API；<br>3. 需兼顾 macOS WebKit / Windows WebView2 / Linux WebKitGTK 样式与 Monaco 兼容 | **采用** |
| **方案 B（备选淘汰）** | Electron + Vue 3 + Python Sidecar | 全平台 Chromium 100% 一致，全栈 TS 无需写 Rust，前端零 WebView 兼容风险 | 安装包 130–180MB，常驻内存 250–400MB，与轻量级常驻本地 Mock 托盘工具的心智冲突 | 淘汰（仅作极端 WebKit 阻塞时的回退兜底） |
| **方案 C（否决）** | Tauri v2 + 纯 Rust 重写模板引擎 | 安装包 < 15MB、冷启动极快 | 必须从零重写 Jinja2 沙箱 + `$if`/`$repeat`/`$set`/`$switch`/`$raw` + 30+ 函数 + Faker，工期翻 3–5 倍，且几乎无法保证与 `SimMock Server` 100% 边缘兼容 | 否决 |

### 4.2 仓库拓扑比选

| 方案 | 组织方式 | 优势 | 劣势 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **独立公开两仓 + 内嵌共享内核包（已选定）** | `SimMock`（私有 Server 仓） + `SimMock-Desktop`（公开桌面仓，内含 `packages/simmock-engine/`） | 1. 公开仓无企业私有历史与敏感代码泄露风险；<br>2. `simmock-engine` 独立解耦，通过 Golden Tests 锁死模板 100% 同源；<br>3. 免除同时维护 3 个 Git 仓库的复杂度 | 跨仓同步引擎改动时需手动发布/拉取 `simmock-engine` 版本并重跑 Golden Tests | **采用** |
| 单仓 Monorepo（否决） | 把桌面端塞进当前 `SimMock` 仓 | 初期改一行代码同时生效 | 无法直接开源、commit 历史污染、与主仓 MySQL 唯一方言及企业后台约束冲突 | 否决 |

---

## 5. 系统架构与仓内模块划分（Decided Architecture）

### 5.1 `SimMock-Desktop` 仓库目录结构

```text
SimMock-Desktop/
├── packages/
│   └── simmock-engine/          # 纯 Python 共享核心包（零 DB / 零 FastAPI 依赖）
│       ├── simmock_engine/
│       │   ├── template/        # 从主仓抽离的 Jinja2 沙箱、JSON 指令、30+ 内置函数、Faker
│       │   ├── templatize/      # 静态 JSON 规则转动态模板引擎
│       │   ├── schema_diff/     # Mock vs 真实响应结构比对引擎
│       │   ├── matcher/         # 请求路由与 Header/Query/Path/Body 条件匹配引擎
│       │   ├── protocol/        # schema_version: 2 导出/导入校验与归一化器
│       │   ├── outbound.py      # 可注入出站策略抽象与默认本地安全策略
│       │   └── bilingual.py     # 中英双列错误基元与本地时区工具
│       └── golden_tests/        # 与 SimMock Server 共享的模板/匹配契约测试集
├── sidecar/                     # Python 本地运行时（单一进程管所有工作区与多端口）
│   ├── app/
│   │   ├── main.py              # 启动入口（Control API + 生命周期 + stdin EOF 守护）
│   │   ├── control/             # 管理端路由（项目/工作区、接口、调试代理、cURL/HAR、同步、AI）
│   │   ├── runtime/             # 多端口 uvicorn.Server 管理器（动态绑定独立本地端口）
│   │   ├── workspace/           # 纯文本文件夹读写器 + 去抖 File Watcher
│   │   ├── storage/             # 应用私有 SQLite 运行态（日志、本地快照、草稿历史）
│   │   ├── bank/                # 轻量数据银行（变量、HTTP 操作、只读/可控写 SQLite 源）
│   │   └── traffic/             # 内存 SSE 实时流量总线
├── frontend/                    # Vue 3 + TypeScript + Vite + Monaco Editor + Element Plus
│   └── src/
│       ├── utils/               # 从主仓纯净迁移的 TS 核心逻辑（tplCompletion / matchOps 等）
│       ├── stores/              # 工作区、运行时端口、实时流量、草稿、AI 助手状态
│       └── views/               # 四区桌面 IDE 视图
├── src-tauri/                   # Tauri v2 (Rust) 原生桌面壳
│   └── src/
│       ├── main.rs              # 窗口与启动编排
│       ├── sidecar.rs           # 端口探测、一次性 Token 注入、进程看门狗、健康检查
│       ├── tray.rs              # 系统托盘菜单与各项目实时状态同步
│       └── secrets.rs           # OS 钥匙串封装（含 Linux 无 Secret Service 降级）
└── docs/
    ├── specs/                   # 架构与需求设计文档
    └── manual/                  # 中英文桌面用户手册
```

### 5.2 `packages/simmock-engine/` 共享内核抽离方案

经对 `SimMock/backend/app/template/`（共 19 个文件）的耦合检查，现有模板引擎**完全不依赖 SQLAlchemy、FastAPI 或 MySQL**，仅存在 3 处极轻的外部引用，抽离方式如下：
1. `app.bilingual`（仅依赖标准库 `re`）：直接移入 `simmock_engine.bilingual`。
2. `app.utils.datetimes.local_tz`：直接移入 `simmock_engine.datetimes`。
3. `app.services.outbound_guard`（仅被 `functions/http_fns.py` 引用）：在 `simmock_engine.outbound` 定义 `OutboundPolicy` 协议接口，允许宿主注入策略（`SimMock Server` 注入其严格的公网 SSRF 策略；桌面端注入「允许本机/内网但保留黑名单与自循环防护」的策略）。
4. **Faker 包体控制**：保留核心中英文及常用区域 provider，构建桌面 Sidecar 时通过按需打包策略（裁剪冷门小语种 provider，提供按需配置开关）压缩安装包体积。
5. **同源保障机制**：在 `packages/simmock-engine/golden_tests/` 沉淀覆盖 `$if` / `$repeat` / `$set` / `$switch` / `$raw`、预算护栏、内置函数、错误双语、多级匹配优先级的 JSON 用例集；v1.0 期两仓各自运行同一套 Golden Tests 保证 100% 行为一致；待架构稳定后，`SimMock Server` 也可平滑改为直接依赖同一版本的 `simmock-engine`。

### 5.3 单一 Python Sidecar 运行时与 Tauri 看门狗

```text
[Tauri Rust 主进程]
  ├─ 1. 探测空闲端口 control_port，生成 256-bit control_token
  ├─ 2. 启动 python sidecar（传参 --control-port，stdin/env 传 token）
  ├─ 3. 轮询 GET 127.0.0.1:<control_port>/health 直到 ready（超时报友好错误与日志入口）
  ├─ 4. 注入 control_port + control_token 给前端内存态（仅 IPC 获取，不写入 localStorage）
  └─ 5. 维持 stdin 管道；应用退出时发优雅关闭指令 → 超时强制 kill 进程树
        │
[Python Sidecar 单进程单事件循环]
  ├─ 监听 stdin EOF（父进程意外崩溃断管时立即自行优雅退出并释放所有端口）
  ├─ Control API (uvicorn #0, 127.0.0.1:<control_port>)
  └─ RuntimeManager (asyncio.Lock 保护端口表)
       ├─ Workspace A → uvicorn.Server #1 (127.0.0.1:9001 或 0.0.0.0:9001)
       ├─ Workspace B → uvicorn.Server #2 (127.0.0.1:9002)
       └─ ... 同一事件循环毫秒级 start / stop / hot-reload
```

- **彻底移除 `FOR UPDATE`**：桌面端为单用户单进程运行时，所有涉及文件写入或 SQLite 事务的并发操作统一使用进程内 `asyncio.Lock`（按工作区粒度加锁），不再使用任何数据库行锁语法。
- **端口冲突处理**：启动某工作区 Mock 服务时若目标端口被外部进程占用，Sidecar 返回结构化错误码与进程提示，前端高亮端口徽标并引导一键「自动分配可用端口」或手动修改。
- **独立端口根路径与可选 `base_path` `[默认裁决]`**：每个项目的独立本地端口默认从根路径直接匹配接口（如 `http://127.0.0.1:9001/orders/42`，零侵入业务代码）；同时支持在 `simmock.project.json` 中配置可选 `base_path`（默认 `""`，可设为 `"/api"` 或 `"/mock/orders"` 以无痛兼容从 `SimMock Server` 迁来的调用方）。
- **端口配置归属防 Git 脏 diff `[默认裁决]`**：`simmock.project.json` 记录团队推荐端口 `default_port`；用户因本机端口冲突临时改绑的端口、本机自启及 LAN 覆盖存入 `runtime.db` 的 `workspaces.local_port_override`，不污染 Git 工作区（界面提供显式按钮「写回项目默认端口」）。

---

## 6. 双层存储与纯文本工作区规范（Storage & Workspace Contract）

桌面端采用**「纯文本工作区（可进 Git 真源）+ 应用私有运行态（SQLite WAL + OS 钥匙串）」**双层分离架构。

### 6.1 层 1：纯文本工作区文件夹（Git 友好真源）

用户既可在应用默认根目录（如 `<用户文档或Home>/SimMock-Workspaces/`）零配置新建项目，也可直接打开任意现有代码库下的子目录（例如 `my-app/mock/`）。

#### 标准目录布局

```text
<workspace-root>/
├── simmock.project.json           # 项目元信息、端口、LAN 开关、透传配置、全局 Header、环境定义（不含 Secret）
├── .gitignore                     # 初始化工作区时自动确保忽略 .simmock.local.json / *.local.env
├── bank/
│   ├── variables.json             # 项目全局变量与接口变量元数据
│   ├── operations.json            # 数据银行 HTTP / SQLite 操作资产定义
│   └── datasources.json           # 本地 SQLite 数据源定义（仅相对路径或文件配置）
├── assets/                        # 本地静态资源文件与索引（assets.json）
└── apis/
    ├── _root/                     # 根目录（无子目录归属）的接口
    └── orders/                    # 对应目录路径 /orders
        ├── _dir.json              # 目录元信息（排序等）
        ├── get-orders.api.json    # 接口元数据、前后置步骤、声明式断言、目录归属
        └── get-orders.stubs/      # 该接口下的所有 Stub
            ├── 01-default.meta.json
            ├── 01-default.template.json   # 独立响应体模板文件（Git diff 极其干净）
            ├── 02-empty.meta.json
            └── 02-empty.template.json
```

#### 核心文件设计原则

1. **为什么把 `*.meta.json` 和 `*.template.json` 拆开**：
   - 将几十行的 JSON 模板直接塞进转义字符串里放进单文件，Git diff 根本没法做 Code Review。
   - 当 `response_format == "json"` 时，`*.template.json` 直接以合法、格式化后的 JSON（保留 `$if` / `$repeat` / `$set` 键与 `${...}` 表达式）原生落盘，在 VS Code 或 GitHub PR 里完全可读、可高亮；非 JSON 格式按 `*.template.txt` / `.xml` / `.html` 存储。
2. **文件命名与跨平台去重 `[默认裁决]`**：
   - 接口文件统一命名为全小写 ASCII `<method>-<sanitized_slug>[-<6位稳定哈希>].api.json`（含正则/路径参数或同目录重名时自动附短哈希，避免 macOS/Windows 大小写不敏感文件系统冲突）；文件内部仍以 `method + path` 为逻辑主键，文件夹相对路径为 `directory_path`。
   - `bank/operations.json` 与 `assets/assets.json` 使用稳定字符串 `key`/`id`（保留可选 `legacy_id` 兼容 `schema_version: 2`）。
3. **模板文件原文读写容错 `[默认裁决]`**：
   - `*.template.json` 按原始 UTF-8 文本落盘与读取（不强制通过 `json.loads()` 才能保存），允许用户保存含未加引号 `${expr}` 或尚未写完的草稿模板；仅当内容为合法 JSON 时才自动 2-space 格式化，非法 JSON 原样落盘并在编辑器展示语法警告。
4. **File Watcher 热重载与防自写回环**：
   - Sidecar 使用文件监听（去抖 150ms）监视已打开的工作区目录：当用户用 `git pull` 或外部编辑器改动接口/模板文件时，自动重新加载内存路由并刷新前端树；
   - 桌面端自身写盘前登记短暂写标记窗口（或比较内容 Hash），忽略自身写盘触发的文件事件，避免无意义重载与编辑光标跳动。
   - **损坏 JSON 容错隔离 `[默认裁决]`**：外部编辑或 `git pull` 导致某文件 JSON 语法损坏时，不中断同项目其他正常接口运行，只在界面该接口旁标出红色解析错误徽标并允许用户定位修复。

#### 与 `SimMock Server` `schema_version: 2` 的 1:1 映射契约

导出给 `SimMock Server` 或执行 Push 时，由 `simmock_engine.protocol` 执行确定性双向映射，严格对齐 `SimMock/backend/app/routers/port.py`：
- **项目级映射**：`project.code`、`project.name`、`project.description`、`project.global_headers` 1:1 映射；桌面端扩展字段（`port`、`lan_enabled`、`upstream_proxy`、`environments`、`faker_locale`）仅存于 `simmock.project.json`，导出至 Server `schema_version: 2` 时剥离，不污染 Server 导入校验。
- **接口级映射（对齐 `_serialize_api` 11 字段）**：`directory_path`、`method`、`path`、`match_type`、`priority`、`name`、`description`、`sort_order`、`pre_steps`、`post_steps`、`examples`；桌面端特有字段 `assertions` 保存在 `*.api.json` 中，导出至 Server 时剥离（导入 Server 时若本地已有对应接口则保留本地 `assertions`）。
- **Stub 级映射（对齐 `_serialize_example` 19 字段）**：`name`、`match_headers`、`match_query`、`match_body`、`match_mode`、`match_path_params`、`pre_steps`、`status_code`、`response_headers`、`response_body`（从 `*.template.*` 读取）、`response_format`、`response_delay`、`delay_strategy`、`delay_min`、`delay_max`、`asset_delivery`、`is_recorded`、`sort_order`、`is_default`。
- **数据银行与静态资源导入说明**：v1.0~v1.2 的 Server 原生协议（`schema_version: 2`）本身不包含数据银行与静态资源；从 Server 导入含 MySQL/PG 等非 SQLite 数据源引用（如步骤 `op_id`）时给出明确跳过与占位提醒；数据银行与静态资源跨端同步预留给后续 `schema_version: 3`。

### 6.2 层 2：应用私有运行态（SQLite WAL + OS 钥匙串）

应用私有目录（Tauri `app_data_dir()`）下的 `runtime.db`（开启 `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;`）**仅存 4 张运行态表**，绝不存储本应进 Git 的接口/模板真源：

| 表名 | 职责 | 关键字段与清理策略 |
| :--- | :--- | :--- |
| `workspaces` | 已打开/收藏的本地工作区注册表与同步基线 | `id`, `name`, `folder_path` (UNIQUE), `last_port`, `is_pinned`, `server_url`, `remote_project_id`, `last_synced_at`, `last_sync_api_hashes` (JSON，按 `(method, path)` 存快照 Hash) |
| `request_logs` | 本地调用与透传日志明细 | `id`, `workspace_id`, `port`, `method`, `path`, `status_code`, `latency_ms`, `match_source` (stub/proxy/miss), `matched_example_name`, `request_snapshot`, `response_snapshot`, `created_at`；支持按天数/最大条数自动滚动清理 |
| `example_versions` | 本地模板历史版本快照 | `id`, `workspace_id`, `api_key` (`METHOD:path`), `stub_slug`, `content_snapshot`, `created_at`；每条 Stub 保留最近 50 版，支持对比与一键回滚 |
| `debug_history` | 快速调试草稿与最近请求历史 | `id`, `workspace_id` (可空，支持全局草稿), `method`, `url`, `headers_json`, `body_text`, `env_id`, `last_response_json`, `updated_at`；滚动保留最近 200 条 |

#### 凭据与密钥隔离（OS 钥匙串）

- 通过 Rust `keyring` 统一管理三类敏感凭据：
  1. AI 助手 API Key（按全局单配置 Key 槽位存储）
  2. `SimMock Server` 同步用的 `smp_` Project API Token（按 `workspace_id` 隔离存储）
  3. 环境私密变量（按 `workspace_id + env_id + var_key` 存储）
- 在纯文本工作区 `simmock.project.json` 的 `environments` 中，仅保存**非敏感变量名占位**（如 `secret_keys: ["API_TOKEN"]`），运行时 Sidecar 按需向 Tauri IPC（或注入的受控 Secret Store）解析 `${secret.API_TOKEN}`，确保即使把整个项目文件夹推到公开 GitHub 仓库也**零密钥泄露风险**。
- **Rust 单一钥匙串拥有者 + Sidecar 纯内存同步 `[默认裁决]`**：Tauri Rust 是 OS 钥匙串的唯一读写方（Python 侧不引入跨平台 keyring 原生依赖）；Sidecar `/health` 就绪后以及用户每次增删改 Secret 后，由 Rust 经受 `X-Sidecar-Token` 保护的 Control API 内部端点将 Secret 同步至 Sidecar 纯内存字典（永不落盘、永不进日志、永不回显前端）。

---

## 7. 功能详细设计与四区桌面 IDE 架构

### 7.1 四区双态桌面 IDE 布局

```text
┌─────────────────────────────────────────────────────────────────────────────────────┐
│ [顶栏服务状态]  🟢 订单服务 :9001 [■ 停止]  ·  ⚪ 支付服务 :9002 [▶ 启动]   [+ 打开目录] │
├──┬──────────────────────┬───────────────────────────────────────────────────────────┤
│  │ ▾ 订单服务 (Git目录)  │ [Env: 🟢 Local Mock (:9001) ▾] [GET] [/orders/{id}] [发送]    │
│接│  🔍 搜索 / 粘 cURL    ├───────────────────────────────────────────────────────────┤
│口│  📝 快速调试 (草稿)   │  [Mock 规则与模板 (3)]    [调试 · 模板化 · Schema Diff]       │
│  │  ▾ 订单模块           │  ┌──────────────────────────┬──────────────────────────────┐ │
│银│    GET /orders       │  │ 请求参数 / Header / 断言   │ 真实响应 200 OK · 64ms       │ │
│行│   *GET /orders/{id}  │  │ ✓ status == 200           │ [存为 Stub] [一键转活模板]    │ │
│  │    POST /orders      │  │ ✓ $.code == 0             │ [与 Stub 做 Schema Diff]     │ │
│日│  ▾ 静态资源           │  │ ✓ latency < 500ms         │ {"code":0,"data":{"total":2… │ │
│志│                      │  └──────────────────────────┴──────────────────────────────┘ │
│  │                      ├───────────────────────────────────────────────────────────┤
│设│                      │ ▾ 实时流量 (Live Traffic · :9001)    [仅未命中] [过滤] [清空]  │
│置│  [🔄 同步团队版]      │ 16:52:01 GET /orders/42  → 200 [Stub:默认] [重放] [改模板]   │
└──┴──────────────────────┴───────────────────────────────────────────────────────────┘
```

- **最左窄图标栏（4 项）**：`接口工作台`（默认）、`数据银行与变量`、`完整历史日志`、`设置`（含单模型 AI 配置、出站黑名单、默认日志保留、语言切换）。
- **左栏（工作区导航）**：多项目快速切换器、`Cmd/Ctrl + K` 全局模糊搜与 cURL 粘贴直建入口、1 个轻量「快速调试」草稿区、目录树（支持从「快速调试」一键归档保存为项目接口）、底部 `同步 SimMock Server` 入口。
- **主工作区（双态合一）**：
  - 顶部统一请求栏：同一个接口页上无缝切换环境（`Local Mock` / `Dev` / `Staging`），点击「发送」走本机 Sidecar 代发请求。
  - 双主 Tab：`Mock 规则与模板`（多级匹配条件、可编程模板 Monaco 编辑器、延迟策略、历史版本快照回滚、极简只读 AI 问答侧栏）与 `调试 · 模板化 · Schema Diff`（请求编辑器、声明式轻断言结果、真实响应查看、「存为 Stub / 转活模板 / Schema Diff」操作区）。
- **底部实时流量抽屉**：通过 SSE 订阅各运行端口的实时命中与透传记录，单点流量的「存为 Stub」可直接把刚刚来自前端联调的真实/未命中请求沉淀为接口 Stub。

### 7.2 核心新增功能规格

#### A. cURL 粘贴直建 & HAR 批量导入
- **cURL 解析**：支持在左栏搜索框、快速调试区或新建接口弹窗直接粘贴 `curl ...` 命令（覆盖常见 `-X`、`-H`、`-d`/`--data`/`--data-raw`、Query 参数），自动拆解出 Method、Path、Query、Headers、Body，并询问「仅填入快速调试」或「创建为接口 + 默认环境」。
- **HAR 批量导入**：支持导入浏览器/代理导出的 `.har` 文件，按 URL Path 自动生成目录树与接口，默认将响应体保存为初始 Stub，并提供勾选「批量规则模板化」一键把大数组与常见字段转成动态模板。

#### B. 离线规则转动态模板引擎（`templatize`，v1.1）
- 纯 Python 确定性转换器（不依赖 AI、零网络延迟、输出完全可读的候选变更清单由用户勾选确认）：
  1. **分页包装识别**：自动识别常见外层分页壳（如 `data.list` / `items` / `records` / `rows` 配合同级 `total` / `count` / `pageSize` 字段），数组折叠为 `$repeat` 后，联动建议将 `total` 保持为合理整数或与变量绑定，避免分页字段与列表长度穿帮。
  2. **数组折叠**：长度 `≥ 2` 且键集合 Jaccard 相似度 `≥ 70%` 的对象数组，自动合并为 `{"$repeat": {"count": N}, "$item": {...}}`，递增整数 `id` 自动转换为 `${index + 1}`。
  3. **小基数枚举识别**：同一数组内若某字符串/数字字段仅有少量离散取值（例如 `"PAID"` / `"PENDING"` / `"CANCELLED"`），建议转为 `${random_choice(["PAID", "PENDING", "CANCELLED"])}`。
  4. **语义字段双重命中**（字段名关键词 + 值正则/格式同时命中）：
     - `phone` / `mobile` + 11 位手机号 → `${faker.phone_number()}`
     - `email` + 邮箱格式 → `${faker.email()}`
     - `name` / `username` / `nickname` → `${faker.name()}`
     - `city` / `address` → `${faker.city()}` / `${faker.address()}`
     - `uuid` / `trace_id` / `request_id` + UUID → `${uuid()}`
     - `created_at` / `updated_at` / `*_time` + ISO 时间或 10/13 位时间戳 → `${now_iso()}` / `${now_ms()}`
- **与 AI 的协同**：规则转化后的模板，如果用户开启了只读 AI 助手，可继续让 AI 基于自然语言补充 `$if` 条件分支。

#### C. Schema Diff 与声明式轻量断言（v1.1）
- **Schema Diff**：将当前选定 Stub 渲染产出的 JSON（期望契约）与真实后端响应 JSON 做递归结构对比，输出四类清晰高亮标注：`缺失字段 (Missing)`、`多余字段 (Extra)`、`类型不一致 (Type Mismatch)`、`数组元素结构漂移`。
- **声明式轻量断言**：保存在 `<slug>.api.json` 的 `assertions` 字段中（纯文本进 Git）：
  ```json
  [
    { "target": "status", "operator": "equalTo", "expected": 200 },
    { "target": "jsonpath", "path": "$.code", "operator": "equalTo", "expected": 0 },
    { "target": "latency_ms", "operator": "lt", "expected": 500 }
  ]
  ```
  复用 `simmock-engine` 的条件操作符，每次点击「发送」自动执行并在响应栏上方显示通过率（如 `3/3 通过`）。

#### D. 极简只读 AI 模板助手（v1.1）
- 仅支持设置页配置 1 个 OpenAI 兼容接口（`base_url`、`model`、以及存入 OS 钥匙串的 `api_key`），天然兼容本机 Ollama / LM Studio / vLLM。
- **只读边界**：仅提供「模板语法问答（注入精简模板手册上下文）」与「根据需求/真实样本生成或修复模板片段」；产出片段提供「一键填入编辑器」或「查看 Diff」，必须由用户显式保存才会写入工作区文件。对话记录仅存于前端内存/草稿，不写 SQLite。

#### E. 与 `SimMock Server` 双向 Pull / Push 同步（v1.2）
- 复用 `SimMock Server` 现有的 `/api/v1/projects/{id}/export` 与 `/import` 接口 + `smp_` Token（Token 存 OS 钥匙串，`server_url` 与 `remote_project_id` 存 SQLite `workspaces`）。
- **逐接口三路冲突检测（避免整项目 Hash 误报）**：
  - 每次 Pull 成功时，将远端按 `(method, path)` 规范化序列化后的各接口 Hash 存入 `workspaces.last_sync_api_hashes`。
  - Push 前先自动拉取一次远端最新 `/export`：
    - 对每个接口分别计算 `base_hash`（上次同步）、`local_hash`（当前本地）、`remote_hash`（远端最新）。
    - 仅 `local != base && remote == base` 的接口默认勾选推送；
    - 对 `local != base && remote != base && local != remote` 的接口明确标红为**双方冲突**，展示接口级差异摘要，强制由用户选择「覆盖远端 / 跳过保留远端 / 取消」，绝不静默覆盖；
    - 推送调用 Server `/import` 时仅提交用户确认的接口子集配合 `conflict_strategy: "overwrite"`（未变更或跳过的接口不传，避免多余改动）。

### 7.3 前端代码复用与重建策略

- **直接迁移复用（纯 TS 逻辑层）**：从 `SimMock/frontend/src/utils/` 迁移无管理后台耦合的核心模块：`tplCompletion.ts`、`tplCompletionProvider.ts`、`fnText.ts`、`matchOps.ts`、`matchRuleLabel.ts`、`pickRule.ts`、`previewMarkers.ts`、`jsonPretty.ts`、`httpBodyFormat.ts`、`opCaptureRules.ts`、`captureTargets.ts`、`codeFormat.ts` 等及其对应的 Node 单元测试。
- **重写精简（视图与状态层）**：面向四区桌面 IDE 重新组织 Vue 3 页面与 Pinia store，移除登录守卫、401 自动踢出、RBAC 权限指令、个人中心、用户管理、审计日志、统计报表视图；补充系统托盘状态同步与实时流量 SSE 监听。

---

## 8. 分阶段研发路线图（v1.0 ~ v1.2）

| 阶段 | 核心目标 | 关键交付物 | 核心验收标准 |
| :--- | :--- | :--- | :--- |
| **v1.0（桌面 MVP 开源首发）** | 跑通「Bruno 式 Git 工作区 + Mockoon 式多端口托盘 + SimMock 可编程模板 + 代理调试」 | • `simmock-engine` 独立包抽离 + Golden Tests 双仓互验<br>• Tauri v2 壳（看门狗、托盘、OS 钥匙串、文件对话框）<br>• 单 Sidecar 多端口异步运行 + File Watcher + SQLite 运行态 4 表<br>• 四区双态 IDE + 底部实时流量抽屉 + 快速调试草稿<br>• 代理发请求 + 一键存 Stub + 未命中透传录制 + cURL 粘贴 / HAR 导入<br>• `schema_version: 2` / OpenAPI 3 互通 + 内置 Demo 工作区<br>• macOS / Windows / Linux 跨平台构建流水线 | 首次打开 30 秒内跑通 Demo；可同时启停 `:9001` 与 `:9002` 两个项目；外部 `git pull` 修改模板后 1 秒内热重载生效；关闭应用后零残留 Python 进程；导出 JSON 可无损导入 `SimMock Server` |
| **v1.1（口碑引爆版）** | 打穿「真实 JSON 一键变活模板 + 联调契约校验 + 轻量数据银行」 | • `templatize` 规则转动态模板（含分页识别与枚举识别）<br>• Mock vs 真实响应 Schema Diff<br>• 声明式轻量断言<br>• 极简只读 AI 模板助手（含 Ollama 兼容）<br>• 50 版模板本地快照对比/回滚<br>• 轻量数据银行（变量 + HTTP + 本地 SQLite）与本地静态资源库 | 开发者无需死背模板语法即可 1 键将真实响应转成 `$repeat` + Faker 模板；联调时 1 键检出字段缺失/类型漂移；AI 生成代码不经确认绝不写盘 |
| **v1.2（生态闭环版）** | 升级为 `SimMock Server` 官方 Local Companion 并补齐进阶网络 | • 基于 `smp_` Token 的双向 Pull/Push（逐接口三路冲突检测）<br>• 单项目可选本地自签 HTTPS 端口开关<br>• `simmock` CLI 静态回放与导出子命令（供 CI 无头复用工作区目录） | 团队成员可将 `SimMock Server` 项目 Pull 到桌面端离线改模板再安全 Push 回远端，不误覆盖同事未冲突改动 |

---

## 9. 留给实施者的边界（Left to the Builder）

以下工程实现细节在规划阶段故意保持开放，由实施阶段结合实测决定：
1. **Sidecar 打包工具选择**：`python-build-standalone` vs `PyInstaller --onedir` 在 macOS/Windows/Linux 三端下的实际冷启动耗时、包体大小（含 Faker 裁剪）与杀软兼容实测选型。
2. **Sidecar SQLite 访问层**：`runtime.db` 仅有 4 张表，实施者可选择直接用轻量 `aiosqlite` 手写参数化 SQL，或用 SQLAlchemy Core。
3. **UI 视觉细节（已收敛至独立设计系统真源）**：桌面端整体视觉风格、Light/Dark 双主题 `--sm-*` token（与 `SimMock Server` 保持家族一致）、Lucide 矢量图标（零 emoji）、macOS/Windows/Linux 三端字体/DPI/标题栏/滚动条/WebView 适配以及 5 档桌面分辨率响应式规范已由 `/ui-ux-pro-max` 收敛至 [design-system/simmock-desktop/MASTER.md](../../design-system/simmock-desktop/MASTER.md)，实施阶段严格以此为准。
4. **Pinia Store 与内部 DTO 命名**：前端内部状态拆分粒度及 Control API 路径细节（只要满足本文档确定的能力边界与 Token 安全校验即可）。
5. **代码签名与自动更新托管**：macOS Notarization、Windows 代码签名及 GitHub Releases 自动更新清单的 CI 配置细节。

---

## 10. Builder Check 默认裁决汇总

以下 6 项在设计审查阶段由默认裁决落盘，审阅时如有异议可直接推翻调整：

1. **独立端口根路径与可选 `base_path` `[默认裁决]`**（见 §5.3）：各项目独立本地端口默认从根路径直接匹配接口，并支持可选 `base_path` 兼容旧迁移调用方。
2. **端口配置归属防 Git 脏 diff `[默认裁决]`**（见 §5.3）：`simmock.project.json` 存团队推荐端口 `default_port`，本机临时改绑/自启/LAN 覆盖存 `runtime.db` 的 `workspaces.local_port_override`，不污染 Git。
3. **文件命名与跨平台去重 `[默认裁决]`**（见 §6.1）：接口文件采用全小写 ASCII `<method>-<sanitized_slug>[-<6位稳定哈希>].api.json` 避免大小写不敏感文件系统冲突；操作/资源使用稳定字符串键。
4. **模板文件原文读写容错 `[默认裁决]`**（见 §6.1）：`*.template.json` 按原始 UTF-8 文本落盘与读取，允许保存未加引号 `${expr}` 或草稿，仅合法 JSON 时自动 2-space 格式化。
5. **损坏 JSON 容错隔离 `[默认裁决]`**（见 §6.1）：单文件语法损坏不中断同项目其余接口服务，界面标红提示定位修复。
6. **Rust 单一钥匙串拥有者 + Sidecar 纯内存同步 `[默认裁决]`**（见 §6.2）：Tauri Rust 统一读写 OS 钥匙串并在 Sidecar `/health` 就绪与 Secret 变更时经受 `X-Sidecar-Token` 保护的控制面端点同步进 Sidecar 纯内存字典。
