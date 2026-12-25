# 接口抓包高级联动、自动改包规则与局域网移动端抓包 产品需求文档（PRD）

> **功能标识**：`capture-advanced-rules-and-mobile`  
> **创建日期**：`2026-12-25`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`（零修改 `simmock-core` 与 `simmock-server`）  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. 当前桌面端抓包虽已支持 HTTP/HTTPS 捕获、系统代理接管、一键抓包浏览器/代理终端及请求/响应断点，但在日常高频联调中仍缺乏「抓包 → 立即劫持到本地动态 Mock」的零代码改向闭环；
  2. 独立抓包浏览器在未安装系统根证书时无法直接解密 HTTPS；
  3. 仅依赖挂起式断点处理重复改包操作繁琐，缺少非阻塞自动改包规则（`MapLocalMock` / `MapLocalFile` / `MapRemote` / `Rewrite`）；
  4. 缺少手机端（iOS / Android）局域网抓包监听切换、扫码指引与代理内置 `/ca.crt` 证书下载入口；
  5. 缺少弱网限速（Throttling）、WebSocket 逐帧消息解析及噪音域名快速隐藏能力；
  6. Windows 系统代理在开启回环抓包时仍硬编码追加 `<local>`，且并发测试存在临时端口偶发竞态，同时缺少 macOS Release 打包与 Windows 11 虚拟机实测闭环。
- **目标用户与使用场景**：桌面端前后端开发、移动 App 联调与 QA 测试工程师；用于真实网站/App 接口动态 Mock 替换、弱网超时验证、WebSocket 协议排错及跨平台打包验收。
- **核心价值与成功指标**：
  - 点击「劫持到本地 Mock」后，不修改客户端代码即可让命中请求直达本地 Mock 并返回 Faker/模板动态响应；
  - 未安装系统根证书时，通过「抓包浏览器」利用根 CA SPKI 指纹直接解密 HTTPS；
  - 全部抓包与自动规则处理保持零 JS 沙箱、零 Secret/私钥泄露，前端懒加载分块维持轻量。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- `FR-01` 抓包一键「转存并劫持到本地 Mock」（`MapLocalMock`）；
- `FR-02` 抓包浏览器免装系统证书解密 HTTPS（`--ignore-certificate-errors-spki-list`）；
- `FR-03` 非阻塞自动改包规则引擎（`MapLocalMock` / `MapLocalFile` / `MapRemote` / `Rewrite`）；
- `FR-04` 手机端局域网抓包（一键切换 `0.0.0.0:<port>`、局域网 IP 探测、纯 SVG 二维码与代理内置 `/ca.crt` / `/cert` 下载页）；
- `FR-05` 弱网限速模拟（`Off` / `Fast4g` / `Regular3g` / `Slow3g` / `HighLatency` / `Custom`）；
- `FR-06` WebSocket 逐帧旁路解析与详情页签展示；
- `FR-07` 噪音域名快速隐藏与恢复胶囊；
- `FR-08` Windows `<local>` 代理绕过修复、端口重绑并发测试稳定化、macOS Release `.app` 打包与 PD `Windows 11` 虚拟机实测。

### 2.2 明确非目标（Non-Goals）
- 不修改 `simmock-core` 或 `simmock-server` 代码与契约；
- 不引入 JS 脚本引擎（禁止 `pm.*`、`eval`、`new Function`）；
- 不实现需 Apple 商业签名授权的 macOS Network Extension 内核扩展；
- 不静默篡改操作系统根证书库，不导出或明文暴露 CA 私钥。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为前端/App 开发者，我希望在抓包列表右键「劫持到本地 Mock」，以便在不改客户端代码的情况下直接返回动态 Faker/模板 Mock 数据。
- 作为 macOS/Windows 用户，我希望点击「抓包浏览器」无需安装系统根证书即可直接解密 HTTPS，并在开着 VPN/TUN 模式时开箱即用。
- 作为测试工程师，我希望配置自动改包规则（改头、改 Query、替换响应体、映射本地文件或远端测试域）和弱网预设，无需逐次手动点断点放行。
- 作为移动端开发者，我希望一键开放局域网监听并用手机扫二维码下载 `.crt` 根证书，完成手机端抓包配置。
- 作为 WebSocket 开发者，我希望在检视器查看每条收发帧的方向、Opcode 与载荷，并能隐藏高频噪音域名聚焦业务接口。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["客户端请求进入抓包代理"] --> B{"是否请求代理自身 /ca.crt 或 /cert?"}
    B -->|"是"| C["返回公开根证书或引导页（断言无私钥）"]
    B -->|"否"| D["应用弱网延迟与上行节流"]
    D --> E{"命中 RewriteEngine 自动规则?"}
    E -->|"MapLocalFile"| F["安全读取本地文件(上限16MB)直接响应"]
    E -->|"MapLocalMock"| G["改写目标至 127.0.0.1:mock_port 注入来源头"]
    E -->|"MapRemote"| H["重写 scheme/host/port/path 前缀转发"]
    E -->|"Rewrite"| I["改写请求头/Query/Body 并按需改写响应"]
    E -->|"未命中"| J["常规流式透传（按 download_kbps 平滑限速）"]
    G --> K["记录 matched_rule 并落库 SQLite WAL"]
    H --> K
    I --> K
    J --> K
    F --> K
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 劫持到本地 Mock | 检视器与行右键提供「劫持到本地 Mock」：自动将接口保存至当前工作区 Mock 路由/Stub；若本地 Mock 未启动则自动尝试启动；写入并启用 `MapLocalMock` 规则指向 `127.0.0.1:<mock_port>`，代理转发时注入 `x-simmock-mapped-from` 头并在列表行展示规则徽标。 |
| `FR-02` | SPKI 免装证书浏览器 | `mitm_ca.rs` 使用纯安全 Rust 解析 X.509 DER 提取 `SubjectPublicKeyInfo` 并计算 SHA-256 Base64 指纹；拉起独立 Chromium 浏览器时附带 `--ignore-certificate-errors-spki-list=<spki>`，同时标记运行时 `spki_browser_launched = true`（`stop()` 复位）以便未信任系统 CA 时该浏览器仍可解密 HTTPS。 |
| `FR-03` | 自动改包规则引擎 | 纯 Rust `RewriteEngine` 支持 4 类非阻塞规则：`map_local_mock`、`map_local_file`、`map_remote`、`rewrite`（支持 `set/remove` 请求或响应头、Query、替换请求/响应 Body 与状态码）。支持通配符/正则匹配、HTTP 方法过滤、启用开关与排序；规则持久化至 SQLite `capture_rewrite_rules` 表。 |
| `FR-04` | 局域网与扫码装证书 | `CaptureLanInfo` 自动探测本机主局域网 IPv4 地址；支持弹窗一键切换 `0.0.0.0:<port>` / `127.0.0.1:<port>`；前端以零外部依赖纯 TypeScript 生成 SVG 二维码（严禁 `v-html`）；代理内置 `GET /ca.crt`、`GET /simmock-ca.crt`、`GET /cert` 与移动端引导 HTML 页面，严格断言仅输出公钥不含私钥。 |
| `FR-05` | 弱网限速模拟 | `CaptureSettings` 支持 `off` / `fast_4g` / `regular_3g` / `slow_3g` / `high_latency` / `custom` 预设及自定义 `latency_ms` / `download_kbps` / `upload_kbps`；代理转发前注入延迟与上行节流，响应分片按 `16 KB` 粒度平滑限速。 |
| `FR-06` | WebSocket 逐帧解析 | 纯安全 Rust RFC 6455 增量解码器 `WsFrameParser` 在原样双向转发字节流的同时旁路解码 Text/Binary/Ping/Pong/Close 帧（支持 Mask 解码与跨 TCP 分包拼帧）；单连接最多保留 `200` 帧、单帧预览上限 `16 KB`，持久化至 `ws_frames_json` 并在检视器提供独立「WebSocket 帧」页签。 |
| `FR-07` | 噪音域名快速隐藏 | 列表行与域名树右键提供「隐藏此域名」，写入 `settings.hidden_hosts`（大小写不敏感持久化）；过滤栏显示「已隐藏 N 个域名」胶囊，支持逐个恢复或一键清空。 |
| `FR-08` | 跨平台收口与实测 | 修复 Windows `ProxyOverride` 仅在保留回环项时才追加 `<local>`；为端口重绑测试增加串行锁与可用端口重试消除并行竞态；完成 macOS Release `.app` 打包体积验证并在 PD `Windows 11` 虚拟机验证 Windows 构建与测试。 |

### 4.1 桌面端交互规格（`simmock-desktop`）
- **工具栏入口**：新增「改包规则」（带启用数量角标）、「弱网」`SmSelect` 下拉预设、「手机抓包」按钮。
- **行与域名树右键**：新增「劫持到本地 Mock」、「隐藏此域名」。
- **检视器**：主操作区新增「劫持到本地 Mock」主按钮；当选中项为 WebSocket 或存在帧数据时显示「WebSocket 帧」页签。
- **弹窗**：新增 `CaptureRewriteRulesModal.vue` 与 `CaptureMobileQrModal.vue`；`SettingsModal.vue`「代理抓包」页签新增自定义弱网参数、局域网接入开关、根 CA SPKI 指纹只读展示及已隐藏域名管理。
- **风格纪律**：全部使用 `--sm-*` 令牌与 `SmSelect`，零原生 `<select>`、零 `v-html`、零 `as any`、零硬编码颜色与 emoji。

### 4.2 服务端与 CLI 规格
- 本期仅在 `simmock-desktop` 独立闭环，不涉及 `simmock-server` 与 `simmock-cli`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 零修改。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯文本工作区**：仅在用户触发「劫持到本地 Mock」时通过既有 `workspace` 机制将 Mock 路由/Stub 写入 `apis/`，不写入抓包缓存或 CA 材料。
- **应用私有 SQLite (WAL)**：
  - 新增 `capture_rewrite_rules` 表（`id`, `name`, `enabled`, `kind`, `url_pattern`, `is_regex`, `methods_json`, `target_url`, `local_file_path`, `mock_port`, `mock_path_override`, `actions_json`, `sort_order`）；
  - 幂等升级 `capture_entries` 表（检测并按需追加 `matched_rule TEXT` 与 `ws_frames_json TEXT NOT NULL DEFAULT '[]'`）；
  - `capture_settings` JSON 新增默认兼容字段：`throttle_profile`、`throttle_latency_ms`、`throttle_download_kbps`、`throttle_upload_kbps`、`hidden_hosts`。
- **OS 钥匙串**：保持原有 `capture/upstream-proxy` 槽位不变，绝不存储或导出 CA 私钥。
- **IPC 命令**：新增 `capture_list_rewrite_rules`、`capture_save_rewrite_rule`、`capture_delete_rewrite_rule`、`capture_get_lan_info`（桌面端合计 `113` 个命令）。

### 5.3 服务端存储与接口（`simmock-server`）
- 零修改。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范（无 500 逃逸） |
| :--- | :--- | :--- |
| **非法改包规则** | 正则无效、MapRemote URL 含账密或非法协议、MapLocalFile 路径为空 | 结构化校验返回双语错误 `capture.invalid_rewrite_rule` |
| **Mock 未启动** | `MapLocalMock` 规则的 `mock_port == 0` | 返回明确双语提示引导启动本地 Mock 服务 |
| **本地文件过大或缺失** | `MapLocalFile` 文件不存在或超过 `16 MB` | 返回 `502`/`404` 语义抓包错误条目并记录 `error_code`，不拖垮代理 |
| **证书下载安全** | 请求 `/ca.crt` 时检测到 `PRIVATE KEY` | 立即拒绝返回 `500` 保护错误，严禁私钥泄漏 |
| **WebSocket 异常帧** | 非法长度、截断包或超过 `200` 帧 | 安全跳过/截断预览，保持原 TCP 字节流正常透传不中断连接 |
| **并发端口测试竞态** | 并行测试中临时端口被瞬时占用 | 测试辅助使用串行锁并重新分配空闲端口，杜绝 flaky |

---

## 7. 安全、权限与性能约束

- **Secret 与私钥零泄露**：`/ca.crt` 端点与 `CaInfo` 仅暴露公钥及 SHA-256/SPKI 哈希；`MapRemote` 禁止 URL 内嵌账号密码；导出与 cURL 维持默认敏感头脱敏。
- **零 JS 沙箱**：自动改包规则完全使用声明式数据结构与 Rust 正则/字符串操作。
- **出站与防自循环安全**：`MapLocalMock` 显式允许转发至本机 `127.0.0.1:<mock_port>` 并保留 `CAPTURE_HOP_HEADER` 环路保护；普通请求指向代理自身监听端口（非 `/ca.crt`、`/cert`）仍返回 `508 Loop Detected`。
- **性能与资源护栏**：WS 逐帧旁路解析限制 `200` 帧 / `16 KB` 单帧预览；`MapLocalFile` 读取上限 `16 MB`；响应改写解压上限 `4 MB`；二维码纯 TS SVG 生成零外部依赖；前端抓包页维持异步懒加载。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2`（TLS SPKI、局域网暴露、自动改包改写、并发流控与跨平台实测）。
- **端到端验收清单**：
  - [ ] SPKI SHA-256 Base64 纯 Rust 计算与 `openssl` 结果字节级一致，抓包浏览器免装证书可解密 HTTPS
  - [ ] `MapLocalMock` / `MapLocalFile` / `MapRemote` / `Rewrite` 单测与代理 E2E 全部通过
  - [ ] `/ca.crt` 与 `/cert` 返回公开证书/页面且绝不含私钥
  - [ ] 弱网延迟与限速实测生效
  - [ ] WebSocket 逐帧解析捕获客户端与服务端双向文本帧
  - [ ] Windows `<local>` 绕过逻辑随 `capture_loopback` 正确切换
  - [ ] Rust `cargo clippy --all-targets -- -D warnings && cargo test` 全绿（0 warning、0 flaky）
  - [ ] 前端 `vue-tsc --noEmit && npm test && npm run build` 全绿（113 命令校验与二维码单测通过）
  - [ ] macOS Release `.app` 打包与体积记录完成
  - [ ] PD `Windows 11` 虚拟机实测情况如实记录并汇报

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：仅涉及 `simmock-desktop` 单仓（先 Rust 后端与单测 → 再 Vue 前端与单测 → 最后 macOS Release 打包与 PD Windows 11 实测）。
- **已知风险与缓解措施**：
  - PD `Windows 11` 为 ARM64 且当前未预装 Rust/MSVC 工具链，如需管理员 UAC 或外网下载受阻将如实汇报阻塞并给出可复现步骤；
  - `0.0.0.0` 局域网监听仅在用户主动切换手机抓包开关时开启，默认仍锁定 `127.0.0.1`。
- **待决问题（Open Questions）**：无。
