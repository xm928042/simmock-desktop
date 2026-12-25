# SimMock Desktop 工作区按名称建目录与指纹索引 产品需求文档（PRD）

> **功能标识**：`workspace-named-folder-layout`（干净命名，禁止附带任何数字版本后缀）  
> **创建日期**：`2026-12-24`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：此前 `simmock-desktop` 新建工作区时会直接把 `simmock.project.json`、`.gitignore`、`apis/`、`assets/`、`bank/`、`datasets/`、`environments/`、`load_plans/`、`protos/`、`requests/`、`scenarios/` 等 10 余个文件与目录散落到用户所选目录根部；若改用固定子目录名 `simmockdata`，又无法直观体现工作区名称，也不符合 JetBrains/Xcode/Bruno/Obsidian 等开发工具「存放位置 + 名称」的标准心智，且同一父目录下难以共存多个工作区。
- **目标用户与使用场景**：覆盖使用 `simmock-desktop` 的开发者与测试工程师，在本地工作区目录或代码仓库中创建、命名、打开与索引多个 SimMock 工作区。
- **核心价值与成功指标**：
  - 新建工作区统一创建/复用 `<存放位置>/<清洗后工作区名称>/`，父目录零散落文件且支持同目录共存多个工作区；
  - 同名目录或直选同名目录绝不嵌套 `<名称>/<名称>`，且绝不覆写已有 `simmock.project.json`；
  - 打开目录以固定指纹文件 `simmock.project.json` 索引，支持直接打开工作区目录、单子工作区父目录自动打开，以及多子工作区父目录清晰歧义提示（零深层递归扫描）。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 实现跨平台安全的 `sanitize_workspace_dir_name`（Rust）与 `sanitizeWorkspaceDirName`（前端），保留中英文/Unicode/数字/空格/连字符/下划线/中间点号，规避非法字符与 Windows 保留设备名。
- 新建工作区统一落在 `<存放位置>/<工作区名称>/`，并对空同名目录直接复用、对已初始化工作区返回 `desktop.workspace_already_exists`、对同名普通文件或危险符号链接返回 `desktop.invalid_workspace_path`。
- 打开工作区以 `simmock.project.json` 为指纹：直选工作区目录直接打开；直选父目录时仅做一级直接子目录轻量检查（跳过隐藏项与越界/悬空符号链接），命中 1 个自动打开、命中多个返回 `desktop.workspace_selection_ambiguous` 并列出候选目录名、命中 0 个返回 `desktop.not_found`。
- `CreateWorkspaceModal.vue` 明确区分「存放位置（父目录）」与「工作区名称」，选完父目录后不再自动用父目录名覆盖 `name` / `projectCode`，实时预览最终路径 `<存放位置>/<工作区名称>`。
- 同步更新浏览器预览模拟层（`hostClient.ts`）、用户手册与全量自动化测试。
- 将当前工作区根目录下散落的 `Desktop-test` 测试数据一次性迁移至 `/Users/zhouxiongwang/Documents/SimMock-Workspace/Desktop-test/`。

### 2.2 明确非目标（Non-Goals）
- 不修改 `simmock-core`、`simmock-server` 或 `simmock-cli` 契约与实现。
- 不做深层递归目录扫描（避免误扫 `node_modules/`、`target/` 等大目录）。
- 不修改 `RuntimeDb` SQLite 表结构（仍通过 `workspaces.root_path` 记录规范化后的实际工作区目录路径）。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为 **开发者**，我希望在新建工作区时选择存放位置 `/repos/workspaces` 并填写名称 `Desktop-test`（或中文名 `订单服务`），系统只在该位置下生成 `Desktop-test/`（或 `订单服务/`），以便目录清晰且支持存放多个工作区。
- 作为 **开发者**，我希望当同一目录下已存在同名空目录或我直接选中同名目录时，系统直接复用而不产生 `<名称>/<名称>` 嵌套；若已存在 `simmock.project.json` 则提示改用打开目录以免覆盖。
- 作为 **测试工程师**，我希望打开自定义名称的工作区时无需记忆固定文件夹名：既可以直接选工作区目录本身，也可以选包含单个工作区的外层父目录自动打开；当父目录下有多个工作区时获得清晰的候选目录列表提示。

### 3.2 端到端业务流程与状态机

```mermaid
flowchart TD
    A["用户选择目录 selected_path"] --> B{"操作类型"}
    B -->|"新建工作区"| C["sanitize_workspace_dir_name(name, project_code)"]
    C --> C1{"selected_path 根部已有 simmock.project.json?"}
    C1 -->|"是"| E1["返回 desktop.workspace_already_exists"]
    C1 -->|"否"| C2{"末段已与 dir_name 同名 (ASCII 忽略大小写)?"}
    C2 -->|"是"| D1["复用 selected_path（不嵌套）"]
    C2 -->|"否"| C3{"检查子项 dir_name"}
    C3 -->|"不存在"| D2["目标设为 selected_path/dir_name"]
    C3 -->|"普通文件或越界/悬空/自引用符号链接"| E2["返回 desktop.invalid_workspace_path"]
    C3 -->|"目录且含 simmock.project.json"| E1
    C3 -->|"目录且无 simmock.project.json"| D3["复用已有同名目录"]
    D1 --> W["save_workspace 写入目标目录并 open_workspace"]
    D2 --> W
    D3 --> W

    B -->|"打开工作区"| O["检查 selected_path/simmock.project.json"]
    O -->|"存在"| OK1["直接打开 selected_path"]
    O -->|"不存在"| O1["扫描一级直接子项（跳过隐藏项与越界/悬空链接）"]
    O1 -->|"命中 1 个"| OK2["自动打开该唯一子工作区"]
    O1 -->|"命中多个"| E3["返回 desktop.workspace_selection_ambiguous（列出候选子目录名）"]
    O1 -->|"命中 0 个"| E4["返回 desktop.not_found"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则（前置条件、输入、处理逻辑、输出与默认行为） |
| :--- | :--- | :--- |
| `FR-01` | 默认目录名与清洗 | 定义 `DEFAULT_WORKSPACE_DIR_NAME = "simmock-workspace"`；`sanitize_workspace_dir_name(workspace_name, project_code)` 优先清洗 `workspace_name`，为空/无效回退 `project_code`，仍无效回退默认名。保留 Unicode/中英文/数字/空格/`-`/`_`/中间 `.`；控制字符与 `/ \ : * ? " < > \|` 替换为 `-`；去除首尾空白与尾部 `.`；按字符截断 80 字后再次去除尾部空白与 `.`；全 `.` 视为无效；Windows 保留设备名（忽略大小写及首 `.` 后扩展名）追加 `-workspace`。 |
| `FR-02` | 新建目录解析 | `resolve_create_workspace_data_root(selected_path, workspace_name, project_code)`：空路径或非目录报错；`selected_path` 自身含 `simmock.project.json` 报 `desktop.workspace_already_exists`；末段已匹配 `dir_name`（ASCII 忽略大小写，忽略尾部 `/` 与 `/.`）直接复用；检查子项 `dir_name`——不存在待创建，空/未初始化目录复用，含 `simmock.project.json` 报 `desktop.workspace_already_exists`，普通文件或越界/悬空/自引用符号链接报 `desktop.invalid_workspace_path`。对尚不存在的路径同样避免二次拼接。 |
| `FR-03` | 指纹索引打开 | `resolve_open_workspace_data_root(selected_path)`：路径不存在报 `desktop.not_found`；自身含 `simmock.project.json` 直接返回；否则仅扫描一级直接子项（跳过 `.` 开头隐藏项；符号链接仅在 `ensure_symlink_contained` 通过且非自引用且为含 `simmock.project.json` 的目录时收集，越界/悬空安全跳过）。按规范化路径去重并按子目录名排序：1 个自动打开，多个返回 `desktop.workspace_selection_ambiguous`（中英双语列出目录名），0 个返回 `desktop.not_found`。 |
| `FR-04` | 运行时去重与监听收敛 | `DesktopHostRuntime::open_workspace` / `create_workspace` 在 `spawn_blocking` 中调用上述解析函数；`RuntimeDb.workspaces.root_path`、`open_workspaces` 缓存键、文件监听器与压测子进程 `asset_root` / `sqlite_root` 全部绑定规范化后的实际工作区目录。 |
| `FR-05` | 打开 / 新建统一弹窗体验 | `CreateWorkspaceModal.vue` 统一收口为「打开或新建工作区」单一弹窗入口（欢迎页、顶栏 `+`、侧边栏空状态不再并列独立的「打开目录」按钮；系统菜单仍保留 `⌘O` / `Ctrl+O` 快捷打开目录）。选完目录后仅更新 `rootPath`，不再覆盖 `name` / `projectCode`；浏览器预览模式默认填入 `/demo-workspace`。选择或输入目录后立即调用只读 `workspace_inspect_folder` 探测目录根部 `simmock.project.json`：命中有效工作区时自动回填「项目标识」「工作区名称」「默认端口」并锁定这三个字段、展示信息提示并将主操作按钮切换为「打开工作区」（点击或回车直接打开，切回未初始化目录时无损恢复先前草稿）；命中损坏/非法清单或非目录路径时立即提示并阻止提交；当所选为普通父目录但填写名称/标识后的目标子目录 `<parent>/<dir_name>` 已存在工作区（或损坏清单/非目录）时带防抖即时预警并提供「直接打开该工作区」按钮（不覆写用户正在输入的值）。 |
| `FR-06` | 浏览器预览模拟层对齐 | `hostClient.ts` 在 `workspaceCreate` 中以 `resolveWorkspaceDataDirPreview` 生成 `root_path` 并校验冲突；在 `workspaceOpen` 中先精确匹配 `root_path`，未命中则按 `getDirectParentDir` 匹配唯一子项或抛出 `desktop.workspace_selection_ambiguous`；新增 `workspaceInspectFolder` 模拟实现，精确匹配 `root_path` 返回 `existing_workspace` 及元数据，未命中返回 `empty_or_new`（不误扫一级子目录）。 |

### 4.1 桌面端交互规格（`simmock-desktop`，类 Postman 布局）
- **入口位置**：欢迎页、顶栏工作区选择器 `+`、左侧请求集合空状态统一收口为单一的「打开 / 新建工作区」按钮（弹窗内已去掉重复的「打开已有目录」按钮；系统菜单仍保留 `文件 → 打开工作区目录…` `⌘O` / `Ctrl+O` 快捷入口）。
- **表单字段与即时反馈**：
  - 「工作区目录」支持选择已有工作区目录自动识别并回填打开，或选择外层目录创建同名子目录；
  - 填写「工作区名称」（或「项目标识」）后，下方即时显示只读路径预览：`将创建或复用目录：{path}`；若尚未填写名称与标识，则提示：`请选择存放位置并填写工作区名称，将在该位置下创建同名子目录`。
- **纯文本落盘结构**：`<存放位置>/<工作区名称>/` 内包含 `simmock.project.json`、`.gitignore` 与全部 9 个资产子目录，父目录零散落。

### 4.2 服务端与团队协作规格（`simmock-server`）
- 本期不涉及 `simmock-server` 变更。

### 4.3 CLI 行为规格（`simmock-cli`）
- 本期不涉及 `simmock-cli` 变更；CLI 直接传入具体工作区目录 `<存放位置>/<工作区名称>` 即可加载 `simmock.project.json`。

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 无改动；契约格式、`schemas/simmock-project.schema.json`、`contracts.ts` 与 Golden Tests 保持不变。

### 5.2 桌面端宿主与存储（`simmock-desktop`）
- **纯文本目录结构**：
  ```text
  <parent-folder>/
  └── <workspace-name>/           # 按工作区名称命名（同名未初始化目录直接复用）
      ├── simmock.project.json    # 固定指纹清单与项目元数据（严禁包含明文密钥）
      ├── .gitignore
      ├── environments/
      ├── requests/
      ├── apis/
      ├── bank/
      ├── scenarios/
      ├── load_plans/
      ├── assets/
      ├── datasets/
      └── protos/
  ```
- **应用私有 SQLite (WAL)**：表结构不变，`workspaces.root_path` 持久化规范化后的实际工作区目录路径。
- **OS 钥匙串凭据槽位**：无变更；严禁明文 Secret 落盘。

### 5.3 服务端存储与接口（`simmock-server`）
- 无变更。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为与双语提示规范 |
| :--- | :--- | :--- |
| **空值 / 非法路径** | 空存放位置、目标路径为普通文件 | 返回 `desktop.invalid_workspace_path` 双语提示 |
| **名称含特殊字符 / Windows 保留名** | `order/service:v1`、`..`、`CON`、`aux.txt`、` 订单服务. ` | `sanitize_workspace_dir_name` 安全清洗为跨平台合法目录名且不产生路径穿越 |
| **同名目录已存在（空）** | `<parent>/<name>/` 存在且无 `simmock.project.json` | 直接复用该目录初始化，绝不嵌套 `<name>/<name>` |
| **同名目录已存在（已初始化）** | `<parent>/<name>/simmock.project.json` 已存在 | 新建返回 `desktop.workspace_already_exists`，绝不覆写；直选该目录或单子项父目录可正常打开 |
| **父目录含多个工作区** | `<parent>/alpha/` 与 `<parent>/beta/` 均含 `simmock.project.json` | 打开 `<parent>` 返回 `desktop.workspace_selection_ambiguous`，中英双语列出 `alpha, beta` 引导点选 |
| **同名普通文件 / 危险符号链接** | 子项 `<name>` 为普通文件、悬空/自引用/越界符号链接 | 新建时以 `desktop.invalid_workspace_path` 拦截；打开扫描父目录时安全跳过越界/悬空符号链接 |
| **隐藏目录** | `.git/`、`.cache/`、`.simmock-cache/` | 打开父目录指纹扫描直接跳过 `.` 开头目录 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：继续沿用 `save_workspace` / `load_workspace` 既有的明文密钥与 `smp_` Token 硬拦截。
- **符号链接与路径穿越防护**：子项名称经严格清洗且禁止路径分隔符与 `..`；创建和打开阶段均强制 `fs::symlink_metadata` + `ensure_symlink_contained` + 自引用校验，防止逃逸读写或循环引用。
- **性能与监听器收敛**：打开父目录仅执行一级 `read_dir` + `simmock.project.json` 存在性检查，绝不递归深扫；文件监听器仅监听具体工作区目录，不监听外层父目录。

---

## 8. 验收标准与测试矩阵（Acceptance Criteria & Test Matrix）

- **风险定档**：`T2`（涉及工作区持久化根目录命名清洗、指纹索引、符号链接安全与 E2E 路径契约）。
- **Golden Tests 增量用例**：不涉及 `simmock-core`，无需改动。
- **端到端验收清单**：
  - [ ] `/Users/zhouxiongwang/Documents/SimMock-Workspace/Desktop-test/` 完整迁移 11 项资产且根目录其余项目文件无损
  - [ ] Rust `workspace_store.rs` 单元测试覆盖清洗规则、同名复用、防嵌套、文件冲突、符号链接拦截、单子项自动打开、多子项歧义报错与越界链接跳过
  - [ ] Rust `workspace_store.rs` 与 `host_runtime.rs` 测试覆盖 `inspect_workspace_folder`（空/不存在目录、仅子目录含工作区的父目录、split 与 monolithic 有效清单自动回填、非法/错 format/含 `smp_` token/非文件/越界或悬空符号链接、非目录路径）
  - [ ] Rust `host_runtime.rs` 集成测试覆盖父目录零散落、单工作区双入口去重、多工作区共存与歧义报错、空同名目录复用、重复创建防覆写
  - [ ] `desktop_host_e2e.rs` 全量通过（断言 `E2E Studio` 目录结构）
  - [ ] 前端 `workspace-path.test.mts` 与 `host-client.test.mts`（含 71 条 `HOST_IPC_COMMANDS` 注册与 `workspaceInspectFolder`）全量通过，`vue-tsc --noEmit` 与 `npm run build` 退出码 0
  - [ ] `USER_MANUAL.md` 同步更新

---

## 9. 依赖、风险与拓扑交付计划

- **拓扑交付顺序**：仅涉及 `simmock-desktop` 单仓 + 本地 `Desktop-test` 迁移：
  1. 迁移 `Desktop-test` 散落文件并更新 PRD；
  2. 更新 `workspace_store.rs`、`host_runtime.rs`、`desktop_host_e2e.rs`；
  3. 更新 `workspacePath.ts`、`CreateWorkspaceModal.vue`、中英 i18n、`hostClient.ts` 及前端测试；
  4. 更新 `USER_MANUAL.md` 并执行全量验证。
- **已知风险与缓解措施**：
  - `CreateWorkspaceModal` 不再自动用父目录名填充名称，避免用户把工作区误建成 `<parent>/<parent>`；
  - 既有未提交的无关文件保持原样不触碰。
- **待决问题（Open Questions）**：无（方案已由用户确认）。
