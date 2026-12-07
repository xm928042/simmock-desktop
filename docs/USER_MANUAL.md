# SimMock Desktop 用户手册 / User Manual

## 1. 核心工作流（5 步闭环）

1. **打开或新建 Git 友好工作区（Workspace）**：首次打开会自动初始化包含示例接口的本地工作区；也可点击顶栏工作区选择器新建或打开已有 Git 仓库目录。
2. **启动本地多协议 Mock 服务**：点击顶栏服务启停开关即可在本地端口（默认 `9000`）监听实时请求，单端口统一承载 **HTTP / GraphQL / SSE / WebSocket / HTTP/2 gRPC**；端口冲突时支持一键切换端口。
3. **编写动态 Mock 模板与匹配规则**：在 `Collections` 编辑区使用 `$set` / `$if` / `$then` / `$else` / `$switch` / `$raw` / `repeat()` 指令及 `${faker_zh.*}` / `${request.*}` 原生 `minijinja` 沙箱表达式；配置多 Stub 匹配条件（Header / Query / Path / Body）及 `templatize` 一键逆向生成模板。
4. **多协议在线调试与存为分身**：直接通过原生 Rust `simmock-core` 执行器发起请求（无浏览器 CORS 限制，遵循桌面 `OutboundPolicy` 与黑名单规则），检视前后置步骤与响应 `Schema Diff`，并支持一键「存为 Stub」或动态 `Templatize` 回写工作区。
5. **三段式场景、独立压测与双向同步**：
   - 在 `Scenarios` 编排 `Setup` -> `Main` -> `Teardown` 三段步骤，并结合 `Data Bank`（MySQL / PostgreSQL / SQLite / Redis）提取环境变量；
   - 在 `Load Runner` 通过独立子进程 `simmock-cli worker --stdio-ipc` 运行 `fixed_vu` / `constant_rps` / `ramping` / `spike` 压测（非回环目标需二次确认）；导出目录亦完全兼容 `simmock-cli load --remote-workers` 分布式集群发压；
   - 在 `Environment Manager` 与 `Sync & History` 管理 `Local` / `Server` 双轨环境并与 **SimMock Server** 执行三路哈希对比同步。

## 2. Git 友好型工作区目录结构

```text
my-workspace/
├── simmock.project.json      # 工作区清单与项目元数据（ProjectMeta 与目录树 directories，严禁包含明文密钥）
├── environments/             # Local / Server 双轨环境变量定义（仅保存 is_secret 元数据标记，不含密文）
├── apis/                     # 多协议接口与 Stub 模板定义
├── bank/                     # 数据银行数据源与操作声明（凭据仅存 OS 钥匙串）
├── scenarios/                # 三段式场景编排文件
├── load_plans/               # 压测计划配置
├── assets/
│   └── assets.json           # 外部资源清单索引（Proto / CSV 等）
├── datasets/                 # CSV 参数化数据集文件
└── protos/                   # gRPC .proto 服务定义文件
```

- 外部编辑器（VS Code / Git pull）修改工作区文件后，Rust 原生文件监听器会自动防抖重载；若前端存在未保存草稿（`isDirty`），界面会提示选择「保留本地改动」或「采用外部文件」，绝不静默覆盖未保存编辑。

## 3. 环境变量、数据源凭据与 OS 钥匙串安全隔离

- 普通环境变量与配置写入工作区纯文本 JSON，可安全纳入 Git 版本控制与团队 Review。
- 敏感环境变量密钥、数据库/Redis 密码与 **SimMock Server** 同步 Token 统一通过 `keyring` 存入操作系统原生钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service；Linux 无 Secret Service 时降级为应用私有目录 `0600` 机器密钥加密文件），绝不写入工作区磁盘、Git 或前端 Storage。
- 服务端同步授权的 `managed_by_server` 系统预设数据源在桌面端以只读脱敏占位呈现，不污染本地 `Local` 环境。

## 4. 实时流量与持久化日志（Live Traffic & SQLite WAL）

- 底部可折叠抽屉实时接收本地 Mock 网关流量，支持暂停缓冲、四维筛选、详情 Diff 比对、`Copy cURL`、一键 `Save as Stub` 与 `Templatize`。
- 历史日志、搜索索引缓存、Stub 历史快照（最多保留 50 份）与同步基线存储于应用私有 SQLite（`WAL` 模式），与 Git 工作区物理隔离。

## 5. 快捷键速查

| 功能 | macOS | Windows / Linux |
| :--- | :--- | :--- |
| 打开命令面板 | `⌘K` | `Ctrl+K` |
| 保存当前接口模板 | `⌘S` | `Ctrl+S` |
| 折叠 / 展开左侧工作区树 | `⌘\` | `Ctrl+\` |

## 6. 常见问题排查

- **找不到 `simmock-cli` 压测引擎**：桌面端依次从 `SIMMOCK_CLI_PATH`、可执行文件同级目录、`resource_dir/binaries/`、开发工作区 `simmock-core/target/` 与系统 `PATH` 解析 `simmock-cli`；源码开发时先在 `simmock-core` 执行 `cargo build -p simmock-cli` 或设置 `SIMMOCK_CLI_PATH`。
- **非本机压测目标拦截**：出于安全防护，针对非回环地址执行压测时需在弹窗中完成二次目标确认。
