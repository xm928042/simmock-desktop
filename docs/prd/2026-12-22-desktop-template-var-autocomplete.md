# SimMock Desktop 模板变量与表达式自动联想 产品需求文档（PRD）

> **功能标识**：`desktop-template-var-autocomplete`  
> **创建日期**：`2026-12-22`  
> **状态**：`已锁版`  
> **涉及仓库**：`simmock-desktop`  
> **关联架构章节**：[simmock-architecture.md](file:///Users/zhouxiongwang/Documents/SimMock-Workspace/docs/architecture/simmock-architecture.md)

---

## 1. 背景与问题定义

- **要解决的真实痛点**：
  1. 在 `simmock-desktop` 的请求头（Headers）、Query Params、Path Variables、Auth、Body、Assertions、Mock Rules、Step Pipeline、Data Bank 与 Scenario 等表单输入中，用户键入 `${` 或 `${}` 时没有任何自动联想菜单，与 `simmock-server` 工作台的 `VarInput` / `VarTextArea` 体验存在明显差距；
  2. `MonacoTemplateEditor.vue` 当前硬编码了 7 个函数元数据（其中 `faker.id_card` 与 `simmock-faker` 真实方法名 `faker.id_card_cn` 不一致），且未接入工作区的环境变量、Data Bank 变量与接口提取变量，无法提供真实的 `${vars.*}` 与 `${faker.*}` 补全；
  3. 桌面端表单输入使用原生 `<datalist>` 仅支持整值匹配，无法识别光标前的 `${` 片段，更无法在 `${|}` 花括号内安全插入并避免产生双右括号 `}}`。
- **目标用户与使用场景**：桌面端 API 调试、本地 Mock 编写、Data Bank SQL/Redis 参数配置、多步场景编排用户。
- **核心价值与成功指标**：
  - 全工作台支持 `${...}` 实时补全与闭合变量悬浮预览；
  - 函数与 Faker 方法目录 100% 源自 `simmock-template` 与 `simmock-faker` 上游权威真源（41 个内置函数 + 33 个 Faker 方法 = 74 条），零硬编码漂移；
  - 零 Secret 明文泄露（钥匙串密钥仅展示键名与脱敏标记）。

---

## 2. 目标与非目标（Scope & Non-Goals）

### 2.1 本期目标（Goals）
- 新增 Tauri IPC 命令 `template_list_functions`，从 `simmock_template::builtin_function_catalog()` 与 `simmock_faker::method_catalog()` 动态导出完整双语函数目录。
- 实现桌面端纯 TS `${...}` 联想词法与候选排序引擎（`varSuggest.ts`），支持：
  - 激活环境变量 `${vars.<KEY>}`（含钥匙串仅键名条目）；
  - Data Bank 全局变量（`request` 模式 `${vars.<name>}` 与 `mock` 模式 `${vars.global.<name>}`）；
  - Data Bank 接口级变量、请求提取变量（`extractRules`）、步骤变量（`set_var`）及 Mock `capture_rules`（`${vars.interface.<name>}` / `${vars.<name>}`）；
  - 上下文命名空间（`vars.`、`request.` 二级 9 个字段、`path`、`faker.` 二级 33 个方法）；
  - 41 个内置模板函数与带参数函数光标自动定位到括号内。
- 实现零 `element-plus` 依赖的桌面原生 `VarInput.vue` 与 `VarTextArea.vue` 组件（`<Teleport to="body">` 浮层 + 主题 Token + 键盘导航 + 悬浮预览卡）。
- 修复并升级 `MonacoTemplateEditor.vue` 与 `tplCompletionProvider.ts`，同步环境变量、全局银行变量、接口级变量以及真实 74 条函数/Faker 目录。
- 在桌面端所有支持 `${...}` 模板的表单输入位置全量接线 `VarInput` / `VarTextArea`。

### 2.2 明确非目标（Non-Goals）
- 不修改 `simmock-core` 既有契约、模板语法或运行时变量求值语义；
- 不引入任何 `element-plus` 或 JS 表达式求值沙箱；
- 不向前端拉取、缓存或预览任何 OS 钥匙串密钥明文值；
- 不在单行普通表单框内嵌 Monaco 实例（保持轻量、低内存占用与双主题一致）。

---

## 3. 核心用户故事与端到端流程

### 3.1 用户故事
- 作为 **API 调试者**，我希望在 Headers / Params / Auth / URL / Body / Assertions 等输入框键入 `${` 或把光标放在 `${|}` 内时，自动弹出当前环境的变量（含钥匙串密钥名）、全局变量、提取变量、上下文与函数/Faker 列表，按 `Enter`/`Tab` 自动补全且不产生双 `}}`、不误触发送请求。
- 作为 **Mock 规则编写者**，我希望在 Monaco 模板编辑器和响应头/匹配规则编辑器中能联想出全部 41 个内置函数、33 个真实 Faker 方法及当前工作区的 `vars.*` / `vars.global.*` / `vars.interface.*` 变量。
- 作为 **安全敏感用户**，我希望密钥变量在联想列表和悬浮预览中始终只显示键名与脱敏提示，绝不暴露明文。

### 3.2 端到端交互流程

```mermaid
flowchart TD
    A["用户在输入框或 Monaco 键入 ${ 或移动光标至 ${|}"] --> B["提取 selectionStart 前的片段 typedTemplateFragment"]
    B --> C{"是否位于未闭合 ${ 片段内"}
    C -->|"是"| D["buildVarSuggestions 结合环境/银行/接口变量 + 74 条核心目录生成候选"]
    C -->|"否"| E{"是否存在静态常用建议"}
    E -->|"是"| F["展示常用 Header / Content-Type 建议"]
    E -->|"否"| G["收起浮层"]
    D --> H["Teleport fixed 浮层展示分组徽章与说明"]
    H --> I["键盘 ↑↓ / Enter / Tab 或鼠标选中"]
    I --> J["insertSuggestion 吞并右侧相邻 '}' 并精准定位光标"]
    J --> K{"是否选中命名空间前缀"}
    K -->|"是 (vars. / faker. / request.)"| D
    K -->|"否"| L["收起浮层并回写 v-model"]
```

---

## 4. 详细功能需求规格（Functional Requirements）

| 编号 | 需求模块 | 详细规则 |
| :--- | :--- | :--- |
| `FR-01` | 函数与 Faker 权威目录 IPC | 新增 `template_list_functions` Tauri 命令，返回 `simmock_template::builtin_function_catalog()`（41 条）+ `simmock_faker::method_catalog()`（33 条，前缀 `faker.`）的双语 `TemplateFunctionMeta[]`；浏览器预览模式与单测由 `createBrowserDemoTransport()` 提供静态兜底清单。 |
| `FR-02` | `${...}` 片段识别与双花括号防护 | `typedTemplateFragment(beforeCaret)` 支持任意光标位置及 `${|}` 中间态识别；`insertSuggestion` 检测 `text[caret] === '}'` 时自动吞并复用右侧 `}`，严禁生成 `${vars.foo}}`；带参数函数插入 `${fn()}` 并将光标落在括号内；命名空间（`vars.`、`faker.`、`request.`）插入后保持 `}` 在右、光标在 `.` 后并立即重开下一级候选。 |
| `FR-03` | 变量作用域映射 | 激活环境按 `activeEnvSlug` → `is_default` → 首环境解析；合并 `activeEnv.variables` 与 `secretKeyCache['env/' + slug]`；合并 `bank.variables`（`global`/`api`）与 `secretKeyCache['bank']`；支持当前请求 `extractRules`、Mock `capture_rules` 与 `set_var` 变量。`request` 模式优先展示 `${vars.<KEY>}`，`mock` 模式优先展示 `${vars.global.<name>}` 与 `${vars.interface.<name>}`。 |
| `FR-04` | 桌面原生 `VarInput` 与 `VarTextArea` | 纯 Vue 3 + `<Teleport to="body">` 实现（`z-index: 2500`），仅使用 `--sm-wb-*` / `--sm-*` CSS token，支持深/浅双主题与滚动/缩放自动重定位；候选展开时拦截 `ArrowUp`/`ArrowDown`/`Enter`/`Tab`/`Escape`，未展开时 `Enter` 透传 `@enter` 事件（保护 URL 栏回车发送）。 |
| `FR-05` | 轻量悬浮预览 | 鼠标悬停在含闭合 `${vars.*}` 的输入框 250ms 后，在鼠标旁展示只读提示卡（`z-index: 2600`），展示来源作用域与非密钥值；密钥显示锁图标与脱敏文案；未知变量给出未定义提示。 |
| `FR-06` | Monaco 补全升级与全局同步 | `MonacoTemplateEditor.vue` 移除硬编码函数列表，接入 `loadTemplateFunctionCatalog()` 并开启 `quickSuggestions` / `suggestOnTriggerCharacters` / `wordBasedSuggestions: 'off'`；`App.vue` 监听工作区快照、激活环境、钥匙串键名缓存与当前选中 Mock 接口，实时同步 `setCompletionEnvVars` / `setCompletionWorkspaceVars` / `setCompletionCaptureVars`，切工作区时清空旧变量。 |
| `FR-07` | 全量表单输入接线 | 覆盖 `KvTableEditor`（自动覆盖 Headers / Query / Path / Urlencoded / gRPC Metadata / Mock 响应头）、`HeadersEditor`、`ApiWorkbenchPane`（URL 栏与提取变量透传）、`AuthEditor`、`ProtocolBodyEditor`（Multipart Text Value & WebSocket 消息框）、`MockRulesEditor`、`StepPipelineEditor`、`AssertionsEditor`、`DataBankWorkbenchPane` 与 `ScenarioWorkbenchPane`。 |

---

## 5. 协议、数据契约与三仓职责分工

### 5.1 上游共享内核（`simmock-core`）
- 零代码改动；桌面端直接复用 `simmock-template::builtin_function_catalog()` 与 `simmock-faker::method_catalog()`（通过 `simmock-desktop/src-tauri/Cargo.toml` 锁定同一 git `rev`）。

### 5.2 桌面端宿主与前端（`simmock-desktop`）
- **Cargo 依赖**：新增 `simmock-faker`（远端 git `rev`，严禁提交本地 `path`）。
- **IPC 命令**：新增 `template_list_functions`（无入参，返回 `Result<Vec<TemplateFunctionMeta>, DesktopHostError>`），命令总数由 66 增至 67。
- **存储变更**：无纯文本工作区文件结构变化，无 SQLite Schema 变化。
- **钥匙串安全**：仅读取 `workspace.secretKeyCache` 中已缓存的键名数组，绝不调用 `get_secret` 回传明文到前端。

---

## 6. 边界条件、异常处理与错误文案

| 场景类别 | 具体边界用例 | 预期系统行为 |
| :--- | :--- | :--- |
| **花括号中间态** | 输入 `${}` 光标在 index 2，选中 `vars.API_TOKEN` | 吞并右侧 `}`，产出 `${vars.API_TOKEN}`，光标落于 `}` 之后 |
| **嵌套命名空间** | 在 `${}` 内选中 `vars.` / `faker.` / `request.` | 保持 `${vars.}`，光标位于 `.` 后，自动弹出二级候选 |
| **回车冲突** | URL 栏候选菜单展开时按 `Enter` | 仅完成补全并阻止发送请求；候选关闭后再按 `Enter` 触发发送 |
| **目录加载失败** | 非 Tauri 预览或异常情况加载函数目录失败 | 不毒化模块缓存，允许后续重试；变量联想仍正常可用 |
| **密钥脱敏** | `is_secret === true` 的环境变量或银行变量 | 候选列表与悬浮预览仅展示键名 + 锁图标 + 双语脱敏提示，绝不出现明文 |
| **工作区切换** | 从工作区 A 切换或关闭到工作区 B | 立即清空旧工作区的环境变量/银行变量/接口变量，防止串库联想 |

---

## 7. 安全、权限与性能约束

- **Secret 零泄露**：所有候选条目、悬浮卡片、状态 Store 与日志中均不包含真实密钥值。
- **XSS 防护**：全程使用 Vue 文本插值渲染候选与悬浮预览，严禁使用 `v-html`。
- **性能与内存护栏**：函数目录在前端模块级单例缓存并去重并发请求；单次联想候选最多截取 40 条；浮层统一通过 `Teleport` 挂载且组件卸载时立即清理滚动/缩放监听器与悬浮定时器。
- **设计系统规范**：零 `element-plus`、零 emoji、`<style scoped>` 零裸 hex/rgba、零 `backdrop-filter`、零 `z-index: 9999`。

---

## 8. 验收标准与测试矩阵

- **风险定档**：`T1/T2`（涉及 IPC 新增、公共输入组件、Monaco 补全与安全脱敏）。
- **自动化验证清单**：
  - [ ] Rust 单元测试验证 `collect_template_function_catalog()` 条数 == 74、无重名、含 `uuid` / `random_int` / `faker.id_card_cn` / `faker.name`、中英描述均非空；
  - [ ] `cargo test` 与 `cargo clippy --all-targets -- -D warnings` 全绿；
  - [ ] 前端 `var-suggest.test.mts` 覆盖片段识别、`${}` 吞并 `}` 防护、命名空间二级重开、带参函数光标定位、优先级排序、大小写不敏感匹配、密钥脱敏、工作区切换清理与 `faker.`/`vars.` Monaco 补全；
  - [ ] `host-client.test.mts` 同步校验 67 条 IPC 命令与 `templateListFunctions()`；
  - [ ] `npm test`（含 `workbench-hygiene.test.mts`、`design-tokens.test.mts`、`migrated-utils.test.mts`）、`vue-tsc --noEmit` 与 `npm run build` 全绿。

---

## 9. 依赖、风险与交付计划

- **交付范围**：单仓 `simmock-desktop`，不涉及 `simmock-core` 或 `simmock-server` 代码改动。
- **已知风险与缓解**：
  - `VarInput` 包裹层可能导致原有flex/grid宽度变化 → 外层 `.sm-var-input-wrap` 使用 `width: 100%; min-width: 0; display: flex;`，内部 `<input>` 吃满 `flex: 1; min-width: 0;`；
  - 浏览器预览模式下缺少真实 Tauri 后端 → `createBrowserDemoTransport()` 提供完整的内置函数 + 常用 Faker 兜底数组。
