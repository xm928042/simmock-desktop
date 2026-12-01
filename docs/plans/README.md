# SimMock（桌面端）v1.0 实施计划总览

> **主设计文档（Spec）**：[2026-12-01-simmock-desktop-design.md](../specs/2026-12-01-simmock-desktop-design.md)  
> **桌面端设计系统（UI/UX 真源）**：[MASTER.md](../../design-system/simmock-desktop/MASTER.md)  
> **目标仓库**：`/Users/zhouxiongwang/Documents/SimMock-Desktop`（独立开源公开仓）  
> **协议兼容基准**：`SimMock Server`（`/Users/zhouxiongwang/Documents/SimMock`）

---

## 1. 本地环境基线与前置检查

| 工具 | 实测状态 | 说明 |
| :--- | :--- | :--- |
| **Python** | `Python 3.13.0`（已就绪） | 满足 Part 1（`simmock-engine`）与 Part 2（`sidecar`）最低 `>=3.11` 要求 |
| **Node.js** | `v24.15.0`（已就绪） | 满足 Part 3（Vue 3 + TS + Vite + Playwright 视觉审计）`>=22.18.0` 要求 |
| **Rust / Cargo** | **未检测到 `cargo`（未安装或未入 `PATH`）** | Part 1–3 可立即推进；开始 **Part 4** 前需安装 Rustup 及对应系统依赖（macOS Xcode CLT / Windows WebView2 + MSVC / Linux `libwebkit2gtk-4.1-dev` 等） |

> **开源协议待办**：首次在 `SimMock-Desktop` 执行 `git init` 时，需按用户最终拍板的协议（MIT 或 Apache-2.0）在根目录落盘 `LICENSE` 文件。

---

## 2. v1.0 模块化子计划与依赖顺序

按 `writing-plans` 的 **Scope Check** 原则，v1.0 拆为 **4 份独立可测子计划**，按以下依赖顺序推进，每份完成后均产出可独立运行与测试验证的软件子系统：

```text
[Part 1: simmock-engine 纯 Python 核心包]
   │  独立单测 + Golden Tests（与 SimMock Server 互验）
   ▼
[Part 2: Python Sidecar 运行时]
   │  Control API + 多端口 uvicorn + Git 工作区 + File Watcher + SQLite 4 表 + SSE
   ├───────────────────────────────────────────┐
   ▼                                           ▼
[Part 3: Vue 3 四区桌面 IDE 前端]        [Part 4: Tauri v2 壳 + 打包 CI]
   │  严格实现 MASTER.md 双主题/三端/5分辨率     │  看门狗/钥匙串/托盘/三端构建矩阵
   └───────────────────┬───────────────────────┘
                       ▼
           [v1.0 桌面端联调与全量验收]
```

| 子计划 | 文档链接 | 核心交付物 | 独立验收方式 |
| :--- | :--- | :--- | :--- |
| **Part 1** | [2026-12-01-v1-0-part1-simmock-engine.md](./2026-12-01-v1-0-part1-simmock-engine.md) | `packages/simmock-engine/`（模板引擎、路由匹配、`schema_version: 2` 协议、cURL/HAR/OpenAPI 导入导出、Golden Tests） | `pytest` 单元与 Golden 契约全绿（零 DB / 零 FastAPI 依赖） |
| **Part 2** | [2026-12-01-v1-0-part2-sidecar-runtime.md](./2026-12-01-v1-0-part2-sidecar-runtime.md) | `sidecar/`（4 表 SQLite WAL、Git 工作区读写、去抖 Watcher、单进程多端口运行时、Token/Origin 安全、代理调试、SSE 流量总线） | `pytest` + 真实环回多端口/SSE/stdin EOF 集成测试全绿 |
| **Part 3** | [2026-12-01-v1-0-part3-frontend-ide.md](./2026-12-01-v1-0-part3-frontend-ide.md) | `frontend/`（`MASTER.md` 双主题/跨 OS 设计系统底座、迁移 TS 核心工具、四区双态 IDE、实时流量抽屉、多分辨率视觉审计） | `vue-tsc --noEmit` + Node 单测 + Playwright **5 分辨率 × 2 主题** 布局审计全绿 |
| **Part 4** | [2026-12-01-v1-0-part4-tauri-shell-and-packaging.md](./2026-12-01-v1-0-part4-tauri-shell-and-packaging.md) | `src-tauri/` + `scripts/` + `.github/workflows/`（进程看门狗、OS 钥匙串+Linux 降级、原生托盘、Sidecar 打包、三端构建矩阵） | `cargo test` + 打包产物跨路径启动/零僵尸/三端显示验收 |

---

## 3. 后续版本边界（v1.1 / v1.2 留待 v1.0 验收后拆计划）

- **v1.1（口碑引爆版）**：`templatize` 离线规则转动态模板（含分页壳与枚举识别）、Mock vs 真实响应 Schema Diff、声明式轻量断言、只读 AI 模板助手（含 Ollama 兼容）、50 版模板本地快照回滚、轻量数据银行（变量 + HTTP + 本地 SQLite）与本地静态资源库。
- **v1.2（生态闭环版）**：基于 `smp_` Token 的双向 Pull/Push（逐接口三路冲突检测）、单项目可选本地自签 HTTPS 开关、`simmock` CLI 静态回放与导出子命令。
