# Tauri v2 Native Shell & Cross-Platform Packaging (`src-tauri`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建 Tauri v2 原生桌面壳 `src-tauri/`、Python Sidecar 打包脚本及 macOS / Windows / Linux 三端 CI 构建流水线，提供进程看门狗、跨平台 OS 钥匙串（含 Linux 降级）、原生系统托盘动态菜单、三端窗口标题栏/防闪屏适配及单实例保护。

**Architecture:** Tauri Rust 主进程作为唯一原生调度者：启动时分配随机空闲 `control_port` 与 256-bit `X-Sidecar-Token`，拉起打包后的 Python Sidecar 并通过 stdin 管道保持看门狗；待 `/health` 就绪后将钥匙串中的 Secrets 通过 `PUT /internal/secrets` 同步给 Sidecar 纯内存；应用托盘菜单与关闭最小化行为全走 Tauri v2 原生 API。

**Tech Stack:** Rust (`stable`) + Tauri `v2`、`tauri-plugin-single-instance`、`tauri-plugin-dialog`、`keyring` crate（Windows/macOS/Linux 原生凭据）+ 本地 `0600` 机器密钥加密文件降级、`reqwest`（Rust 调 Sidecar `/health` 与 `/internal/secrets`）、PyInstaller `--onedir`（或 `python-build-standalone`，Task 5 实测对比包体与冷启动后定稿）、GitHub Actions

**Spec:**
- 主设计文档：[2026-12-01-simmock-desktop-design.md](../specs/2026-12-01-simmock-desktop-design.md)（§3.2、§3.3、§5.3、§6.2、§8、§9、§10）
- 桌面端跨 OS 窗口规范：[MASTER.md](../../design-system/simmock-desktop/MASTER.md)（§2.1、§3.2、§4）

## Global Constraints

- **窗口与防白闪尺寸**：`tauri.conf.json` 硬锁 `minWidth: 1024, minHeight: 680`，默认启动 `1360 × 860` 居中；macOS 条件开启 `titleBarStyle: "Overlay"`，Windows / Linux 使用系统原生标题栏；启动窗口初始 `backgroundColor` 同步当前持久化主题偏好（Light `#f8fafc` / Dark `#17181b`）。
- **零僵尸进程**：主进程正常退出或 `SIGKILL` 崩溃后，Sidecar 必须在 2 秒内经 stdin EOF 自动退出并释放全部 Mock 端口。
- **Rust 单一钥匙串拥有者**：Python Sidecar 永不直接访问系统钥匙串；所有 Secret 增删改查只通过 Rust `secrets.rs`，并在 `/health` 就绪与每次变更时经 `PUT /internal/secrets` 同步进 Sidecar 内存。
- **跨平台路径**：禁止硬编码 `/` 或 `~/.simmock`，Rust 一律经 Tauri `PathResolver`（`app_data_dir()` / `app_log_dir()` / `resource_dir()`）拼接。

## Review Focus

1. 主进程异常崩溃或 `SIGKILL` 后，Python Sidecar 必须在 2 秒内感知 stdin EOF 自动优雅退出并释放端口，再次启动应用不得因端口残留而失败。
2. Linux 桌面环境缺少 D-Bus Secret Service（如部分轻量 WM / headless）时，`secrets.rs` 自动无感降级为应用私有目录 `0600` 权限机器密钥加密存储，并向前端返回 `keyringFallbackActive: true` 触发温和提示。
3. Sidecar 二进制缺失、端口探测失败或 `/health` 超过 15 秒未就绪时，前端不得白屏卡死，必须能读取诊断信息、打开日志目录并点击「重试启动 Sidecar」。
4. 单实例锁：重复双击启动桌面应用时禁止启动第二个进程争抢 `runtime.db`，必须唤醒并聚焦已有主窗口。
5. 包含空格与中文字符的目录路径（例如 `/Users/测试 User/My SimMock Work/` 或 `C:\Users\张三\Mock Data\`）下，Sidecar 定位、工作区打开与命令行参数传递均能正常运行且不发生转义截断。

---

### Task 1: Rust 环境核查、`src-tauri/` 骨架与三端窗口/单实例/平台信息 IPC

**Files:**
- Create: `src-tauri/Cargo.toml`
- Create: `src-tauri/tauri.conf.json`
- Create: `src-tauri/build.rs`
- Create: `src-tauri/src/lib.rs`
- Create: `src-tauri/src/main.rs`
- Create: `src-tauri/src/platform.rs`

**Interfaces:**
- Consumes: `MASTER.md` §2.1 & §3.2 & §4
- Produces Tauri IPC commands:
  - `get_platform_info() -> PlatformInfo { os: "macos" | "windows" | "linux", keyring_fallback_active: bool }`
  - `set_window_theme_bg(theme: "light" | "dark") -> Result<(), String>`（持久化供下次启动前设原生底色防白闪）
  - `open_logs_dir() -> Result<(), String>`

- [ ] **Step 1: 安装并确认 Rust / Tauri v2 编译环境（前置动作）**

若本机尚未安装 `cargo`，安装 `rustup`（`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`）并校验 `rustc --version && cargo --version`。

- [ ] **Step 2: 编写 `platform.rs` 单元测试**

测试平台字符串映射与 `theme_bg_rgba("dark")` / `theme_bg_rgba("light")` 返回与 `MASTER.md` 完全一致的背景 RGBA（`#17181b` / `#f8fafc`）。

- [ ] **Step 3: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test platform`  
Expected: FAIL

- [ ] **Step 4: 创建 `Cargo.toml`、`tauri.conf.json`、`platform.rs` 与主入口骨架**

配置 `minWidth: 1024, minHeight: 680, width: 1360, height: 860`、注册 `tauri-plugin-single-instance` 唤醒已有窗口（Review Focus #4）、在 macOS 构建配置上启用 `Overlay` 标题栏。

- [ ] **Step 5: 运行 `cargo test` 验证通过并 Commit**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test platform`  
Expected: PASS

```bash
git add src-tauri/Cargo.toml src-tauri/tauri.conf.json src-tauri/build.rs src-tauri/src/main.rs src-tauri/src/lib.rs src-tauri/src/platform.rs
git commit -m "feat(tauri): initialize Tauri v2 shell with single-instance lock and platform window config"
```

---

### Task 2: `sidecar.rs` —— 端口探测、256-bit Token 注入、看门狗与诊断恢复

**Files:**
- Create: `src-tauri/src/sidecar.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `sidecar` 可执行入口（开发期走 `.venv/bin/python -m app.main`，打包期走 `resource_dir()/sidecar`）、`reqwest`
- Produces:
  - `pub struct SidecarManager`（持子进程句柄、`stdin` 管道、`control_port: u16`、`control_token: String`、`status: Ready | Starting | Failed(String)`）
  - `get_sidecar_connection() -> Result<SidecarConnection { port: u16, token: String, status: String, last_error: Option<String> }, String>`
  - `restart_sidecar() -> Result<SidecarConnection, String>`（供启动超时或异常时 UI 一键恢复）

- [ ] **Step 1: 编写失败测试（Review Focus #1、#3、#5）**

在 `src-tauri/src/sidecar.rs` `#[cfg(test)]` 编写测试：
- 验证 `generate_control_token()` 生成 64 位十六进制（256-bit）随机串；
- 验证 `find_free_loopback_port()` 返回可绑定且立刻释放的端口；
- 启动一个带空格和中文目录路径 `--data-dir` 参数的真实 Python 测试子进程，轮询 `/health` 就绪后丢弃 `stdin` 句柄，断言子进程在 2 秒内自退出。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test sidecar`  
Expected: FAIL

- [ ] **Step 3: 实现 `sidecar.rs` 并在 `lib.rs` 注册生命周期与优雅退出钩子**

使用 `Command::args([...])` 数组传参（绝不拼 shell 字符串，避免含空格/中文路径断裂）；应用 `RunEvent::Exit` 时关闭 stdin 并等待最多 1.5s，超时执行子进程树强杀。

- [ ] **Step 4: 运行测试验证通过并 Commit**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test sidecar`  
Expected: PASS

```bash
git add src-tauri/src/sidecar.rs src-tauri/src/lib.rs
git commit -m "feat(tauri): add SidecarManager with 256-bit token, health gate, and stdin watchdog"
```

---

### Task 3: `secrets.rs` —— 跨平台 OS 钥匙串（含 Linux `0600` 降级）与 Sidecar 内存同步

**Files:**
- Create: `src-tauri/src/secrets.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `keyring` crate、`aes-gcm`（或 `chacha20poly1305`）+ 本机应用机器密钥、`SidecarManager`
- Produces Tauri IPC commands:
  - `set_secret(scope: String, key: String, value: String) -> Result<bool, String>`（返回是否触发了文件降级）
  - `delete_secret(scope: String, key: String) -> Result<(), String>`
  - `list_secret_keys(scope: String) -> Result<Vec<String>, String>`（只返回键名列表，永不向前端返回 Secret 明文）
  - `sync_secrets_to_sidecar(sidecar: &SidecarManager) -> Result<(), String>`（调 `PUT http://127.0.0.1:<control_port>/internal/secrets`，带 `X-Sidecar-Token`）

- [ ] **Step 1: 编写失败测试（Review Focus #2）**

在 `src-tauri/src/secrets.rs` `#[cfg(test)]` 编写测试：注入一个始终返回 `NoStorageAccess` 错误的 mock keyring backend，验证自动降级写入 `app_data_dir()/secrets.enc`、Unix 下文件权限为 `0600`、能正确加密存储与读取，并标记 `keyring_fallback_active = true`。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test secrets`  
Expected: FAIL

- [ ] **Step 3: 实现 `secrets.rs` 并接入启动就绪后同步与变更实时同步**

索引键清单单独加密或随密文存放，确保 `list_secret_keys` 无需明文回显即可列出已存 Secret key；`sync_secrets_to_sidecar` 在 Sidecar `/health` 就绪瞬间及每次 `set_secret` / `delete_secret` 后自动推送。

- [ ] **Step 4: 运行测试验证通过并 Commit**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test secrets`  
Expected: PASS

```bash
git add src-tauri/src/secrets.rs src-tauri/src/lib.rs
git commit -m "feat(tauri): add cross-platform keyring secrets store with Linux 0600 fallback"
```

---

### Task 4: `tray.rs` 与原生文件对话框及关闭行为

**Files:**
- Create: `src-tauri/src/tray.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `tauri::tray::TrayIconBuilder`, `tauri-plugin-dialog`, `SidecarManager`
- Produces Tauri IPC commands & tray events:
  - `update_tray_services(services: Vec<TrayServiceItem>) -> Result<(), String>`（动态更新托盘菜单中各项目端口、运行状态与总请求计数，点击可直接在托盘启停或唤起主窗口）
  - `set_close_behavior(minimize_to_tray: bool) -> Result<(), String>`
  - `pick_folder() -> Result<Option<String>, String>`、`pick_file(...)`、`save_file(...)`

- [ ] **Step 1: 编写托盘菜单模型组装单测**

测试给定 2 个运行中项目（`:9001`、`12 reqs`）和 1 个已停止项目（`:9002`）时，菜单项文本与 action ID 生成格式正确。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test tray`  
Expected: FAIL

- [ ] **Step 3: 实现 `tray.rs` 与原生对话框封装**

窗口关闭事件 `CloseRequested` 根据 `minimize_to_tray` 决定隐藏窗口还是执行全量清理退出；托盘「退出 SimMock」始终真正清理所有 Mock 服务与 Sidecar 后退出。

- [ ] **Step 4: 运行 `cargo test` 并验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/src-tauri && cargo test`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/tray.rs src-tauri/src/lib.rs
git commit -m "feat(tauri): add dynamic system tray menu, close-to-tray, and native file dialogs"
```

---

### Task 5: Python Sidecar 打包脚本（含 Faker 按需裁剪与路径实测）

**Files:**
- Create: `scripts/build-sidecar.py`
- Create: `scripts/verify-sidecar-bundle.py`
- Modify: `src-tauri/tauri.conf.json`（配置 `bundle.resources` / `externalBin`）

**Interfaces:**
- Consumes: `packages/simmock-engine/`, `sidecar/`
- Produces: 目标平台自包含 Sidecar 目录/二进制（`dist-sidecar/simmock-sidecar[.exe]`）及包体/冷启动校验报告

- [ ] **Step 1: 编写打包验证脚本 `scripts/verify-sidecar-bundle.py`（Review Focus #5）**

脚本校验：① 打包产物总大小 `< 90MB`（通过排除 Faker 冷门小语种 provider，仅默认保留 `en_US` / `zh_CN` / `zh_TW` / `ja_JP` 等常用 locale）；② 将打包产物复制到含**空格与中文**的临时目录（如 `/tmp/SimMock 打包测试/sidecar`）中拉起；③ `/health` 冷启动就绪时间 `< 5s`，并能在断掉 stdin 后 2 秒内自退出。

- [ ] **Step 2: 实现 `scripts/build-sidecar.py`（基于 PyInstaller `--onedir` 实测冷启动与杀软友好度）**

明确收集 `simmock_engine`、`sidecar/app`、`jinja2`、`httpx`、`aiosqlite`、`watchfiles` 及裁剪后的 `faker.providers` 数据文件。

- [ ] **Step 3: 本地执行构建与验证脚本**

Run:
```bash
cd /Users/zhouxiongwang/Documents/SimMock-Desktop && \
python3 scripts/build-sidecar.py && \
python3 scripts/verify-sidecar-bundle.py
```
Expected: 打包成功，包体与冷启动、空格中文路径启动与 stdin EOF 退出全部 PASS。

- [ ] **Step 4: Commit**

```bash
git add scripts/build-sidecar.py scripts/verify-sidecar-bundle.py src-tauri/tauri.conf.json
git commit -m "build(sidecar): add PyInstaller bundle script with Faker locale pruning and path verification"
```

---

### Task 6: 三端跨平台 CI 构建矩阵与 v1.0 全量端到端验收

**Files:**
- Create: `.github/workflows/build-release.yml`
- Create: `docs/release-checklist-v1.0.md`

**Interfaces:**
- Consumes: `packages/simmock-engine`, `sidecar`, `frontend`, `src-tauri`, `scripts/build-sidecar.py`
- Produces:
  - 覆盖 `macos-latest` (`aarch64-apple-darwin` + `x86_64-apple-darwin`)、`windows-latest` (`x86_64-pc-windows-msvc`)、`ubuntu-22.04` (`x86_64-unknown-linux-gnu` AppImage/deb) 的自动测试 + 打包 Workflow；
  - 对应主设计文档 §8 v1.0 验收标准与 `MASTER.md` 三端显示一致性的发布前实测清单。

- [ ] **Step 1: 编写 `.github/workflows/build-release.yml` 与 `docs/release-checklist-v1.0.md`**

Workflow 中先跑 `simmock-engine` pytest（含 Golden Tests）→ `sidecar` pytest → `frontend` `npm test && vue-tsc --noEmit && npm run build && npm run test:audit-layout` → `build-sidecar.py` → `tauri-action` 出三端安装包。

- [ ] **Step 2: 本地执行 `cargo tauri build`（当前宿主机 macOS）并跑通 v1.0 冒烟闭环**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop && cargo tauri build`  
并按 `docs/release-checklist-v1.0.md` 实测：① 首次打开 30 秒内跑通 Demo；② 同时启停 `:9001` 与 `:9002`；③ 外部修改 `*.template.json` 后 1 秒内热重载生效；④ 导出 JSON 可无损导入 `SimMock Server`；⑤ 退出应用后 `ps aux | grep simmock-sidecar` 零残留；⑥ Light/Dark 切换及 Compact (`1024×680`) 与高分屏展示无异常。

- [ ] **Step 3: Commit**

```bash
git add .github/workflows/build-release.yml docs/release-checklist-v1.0.md
git commit -m "ci: add macOS/Windows/Linux Tauri build matrix and v1.0 release checklist"
```
