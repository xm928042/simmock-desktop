# SimMock Engine (`packages/simmock-engine`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 抽离并构建零数据库、零 FastAPI 依赖的纯 Python 共享核心包 `packages/simmock-engine/`，覆盖可编程模板引擎、多级路由条件匹配、`SimMock Server` `schema_version: 2` 导入导出契约、cURL/HAR/OpenAPI 导入导出及跨仓 Golden Tests。

**Architecture:** 从 `/Users/zhouxiongwang/Documents/SimMock/backend/app/` 解耦 `template/` 与 `mock_router.py` 匹配算法，消除仅有的 3 处 `app.*` 耦合（双语错误、本地时区、可注入 `OutboundPolicy`），通过纯内存数据模型与标准化契约接口输出给桌面 Sidecar（后续亦可反哺 `SimMock Server`）。

**Tech Stack:** Python `>=3.11`（实测 `3.13.0`）、`Jinja2==3.1.4`、`Faker==30.6.0`、`httpx==0.27.2`、`jsonpath-ng==1.7.0`、`PyYAML`（OpenAPI YAML 解析可选支持）、`pytest==8.3.3`

**Spec:** [2026-12-01-simmock-desktop-design.md](../specs/2026-12-01-simmock-desktop-design.md)（§3.1、§4.2、§5.1、§5.2、§6.1、§7.2-A）

## Global Constraints

- `packages/simmock-engine/` 必须保持 **零 SQLAlchemy / 零 FastAPI / 零数据库驱动依赖**。
- 严格对齐 `SimMock Server` 的 `EXPORT_SCHEMA_VERSION = 2`（兼容 `SUPPORTED_IMPORT_SCHEMA_VERSIONS = {1, 2}`）、`_serialize_api` 11 字段与 `_serialize_example` 19 字段。
- 双语错误契约：异常默认 `str(err)` 为简体中文，`.en` 属性为纯英文且绝不混入中文字符。
- 时间函数 `now()` / `now_iso()` 输出运行宿主机本地时区 aware datetime，存储/协议时间戳用 UTC/ISO8601。
- 桌面端默认 `OutboundPolicy` 允许访问 `127.0.0.1` 与内网网段，但强制保留 `denylist` 拦截与「透传/HTTP 函数不得回环调用自身已绑定 Mock 监听端口」防自循环校验。

## Review Focus

1. 模板引擎中未加引号的 `${expr}`、半成品草稿或非法 JSON 混合占位符，以及恶意深度递归 / 超出 `10000` 上限的 `$repeat` 预算越界必须抛出带双语上下文的 `TemplateRenderError` 而不挂死进程。
2. 模板 HTTP 函数（`http_get` / `http_try` / `http_require`）触发 `OutboundBlocked` 或自循环端口拦截时，错误语义必须明确区分安全策略拒绝与通用连接失败，不能被吞成模糊 `None`（`http_try`/`http_require` 须返回 `ssrf_blocked` 或抛出明确异常）。
3. 路径匹配优先级冲突（`exact > template > contains > regex` → 高 `priority` → `template` 参数数多优先 / `regex` 模式更长优先 → 创建序）与同路由多 Stub 精确度排序（条件数 → 强约束数 → 命中值长度 → `sort_order`）必须 100% 稳定。
4. `schema_version: 2` 导出/导入遇到桌面端扩展字段（`port`、`lan_enabled`、`upstream_proxy`、`environments`、`assertions`）时必须干净剥离；历史 `schema_version: 1` 可兼容导入；`schema_version: 99` 或缺失必需字段必须拒绝。
5. 跨平台时区与双语错误契约：同一异常对象 `str(err)` 与 `err.en` 分离完整，测试覆盖英文文案不含任意 `\u4e00-\u9fff` 汉字及 `now()` 含非空 `tzinfo`。

---

### Task 1: 包骨架、`bilingual`、`datetimes` 与可注入 `OutboundPolicy`

**Files:**
- Create: `packages/simmock-engine/pyproject.toml`
- Create: `packages/simmock-engine/simmock_engine/__init__.py`
- Create: `packages/simmock-engine/simmock_engine/bilingual.py`
- Create: `packages/simmock-engine/simmock_engine/datetimes.py`
- Create: `packages/simmock-engine/simmock_engine/outbound.py`
- Test: `packages/simmock-engine/tests/test_foundation.py`

**Interfaces:**
- Consumes: 标准库 `ipaddress`, `socket`, `datetime`, `re`, `zoneinfo`
- Produces:
  - `BilingualText(zh: str, en: str)`、`BilingualError(key: str, zh: str, en: str)`
  - `local_tz() -> tzinfo`、`now_local() -> datetime`、`now_utc() -> datetime`
  - `OutboundPolicy(Protocol): def assert_url_allowed(self, url: str) -> None`
  - `OutboundBlocked(BilingualError)`（含 `code: str`，如 `"denylist_blocked"` / `"self_loop_blocked"` / `"private_blocked"`）
  - `DesktopOutboundPolicy(allow_private: bool = True, allowlist: tuple[str, ...] = (), denylist: tuple[str, ...] = (), self_ports_provider: Callable[[], set[int]] | None = None)`
  - `StrictServerOutboundPolicy(...)`（供对齐服务端严格策略测试）

- [ ] **Step 1: 编写失败测试（Review Focus #2、#5）**

在 `packages/simmock-engine/tests/test_foundation.py` 写入测试：
```python
def test_bilingual_error_keeps_zh_and_en_separated():
    err = OutboundBlocked("errors.outbound.blocked", "命中出站黑名单", "Blocked by outbound denylist", code="denylist_blocked")
    assert "命中" in str(err)
    assert err.en == "Blocked by outbound denylist"
    assert not any("\u4e00" <= ch <= "\u9fff" for ch in err.en)

def test_local_tz_returns_aware_datetime():
    dt = now_local()
    assert dt.tzinfo is not None

def test_desktop_outbound_allows_loopback_unless_self_mock_port_or_denylisted():
    policy = DesktopOutboundPolicy(denylist=("10.9.9.9",), self_ports_provider=lambda: {9001})
    policy.assert_url_allowed("http://127.0.0.1:8080/api/ping")
    with pytest.raises(OutboundBlocked) as exc1:
        policy.assert_url_allowed("http://127.0.0.1:9001/orders")
    assert exc1.value.code == "self_loop_blocked"
    with pytest.raises(OutboundBlocked) as exc2:
        policy.assert_url_allowed("http://10.9.9.9/secret")
    assert exc2.value.code == "denylist_blocked"
```

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && python3 -m pytest tests/test_foundation.py -v`  
Expected: FAIL（`ModuleNotFoundError: No module named 'simmock_engine'`）

- [ ] **Step 3: 创建 `pyproject.toml` 与基础模块**

1. 在 `packages/simmock-engine/pyproject.toml` 声明包名 `simmock-engine`、`requires-python = ">=3.11"`、核心依赖 `Jinja2==3.1.4`、`Faker==30.6.0`、`httpx==0.27.2`、`jsonpath-ng==1.7.0`、`PyYAML>=6.0` 及可选 `dev` 依赖 `pytest>=8.3`。
2. 在 `bilingual.py` 实现 `BilingualText` 与 `BilingualError`。
3. 在 `datetimes.py` 迁移 `local_tz()` 与 `now_local()` / `now_utc()`（参考 `/Users/zhouxiongwang/Documents/SimMock/backend/app/utils/datetimes.py`）。
4. 在 `outbound.py` 实现 `OutboundPolicy` 协议、`OutboundBlocked` 与 `DesktopOutboundPolicy`（解析 URL host/port、校验 `denylist`、比对本机环回/自身地址 + `self_ports_provider()` 阻断自循环）。

- [ ] **Step 4: 安装可编辑包并复跑测试**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && python3 -m pip install -e ".[dev]" && pytest tests/test_foundation.py -v`  
Expected: PASS（3 passed）

- [ ] **Step 5: Commit**

```bash
git add packages/simmock-engine/pyproject.toml packages/simmock-engine/simmock_engine/ packages/simmock-engine/tests/test_foundation.py
git commit -m "feat(engine): add simmock-engine skeleton, bilingual errors, datetimes, and outbound policy"
```

---

### Task 2: 解耦迁移核心模板引擎（`simmock_engine/template`）

**Files:**
- Create: `packages/simmock-engine/simmock_engine/template/__init__.py`
- Create: `packages/simmock-engine/simmock_engine/template/budget.py`
- Create: `packages/simmock-engine/simmock_engine/template/context.py`
- Create: `packages/simmock-engine/simmock_engine/template/directive_scan.py`
- Create: `packages/simmock-engine/simmock_engine/template/engine.py`
- Create: `packages/simmock-engine/simmock_engine/template/errors.py`
- Create: `packages/simmock-engine/simmock_engine/template/faker_doc.py`
- Create: `packages/simmock-engine/simmock_engine/template/faker_doc_en.py`
- Create: `packages/simmock-engine/simmock_engine/template/faker_locales.py`
- Create: `packages/simmock-engine/simmock_engine/template/func_errors.py`
- Create: `packages/simmock-engine/simmock_engine/template/json_ast.py`
- Create: `packages/simmock-engine/simmock_engine/template/manual.py`
- Create: `packages/simmock-engine/simmock_engine/template/sandbox.py`
- Create: `packages/simmock-engine/simmock_engine/template/functions/{__init__,encode_fns,faker_fns,http_fns,id_fns,random_fns,time_fns,utils_fns}.py`
- Test: `packages/simmock-engine/tests/test_template_engine.py`

**Interfaces:**
- Consumes: `simmock_engine.bilingual`, `simmock_engine.datetimes`, `simmock_engine.outbound.OutboundPolicy`
- Produces:
  - `render_template(body_text: str, *, response_format: str, ctx: dict[str, Any], outbound_policy: OutboundPolicy | None = None, faker_locales: tuple[str, ...] | None = None) -> tuple[str, list[str]]`
  - `render_json_ast(node: Any, ctx: dict[str, Any], ...) -> Any`
  - `TemplateRenderError(BilingualError)`（含 `line`, `col`, `path` 字段）
  - `scan_template_directives(text: str) -> list[dict[str, Any]]`

- [ ] **Step 1: 编写失败测试（Review Focus #1、#2）**

在 `packages/simmock-engine/tests/test_template_engine.py` 写入测试：
```python
def test_render_directives_if_set_repeat_switch_raw_and_unquoted_draft():
    tpl = '{"$set": {"uid": "${request.path.id}"}, "id": "${uid}", "items": {"$repeat": {"count": 2}, "$item": {"idx": "${index}"}}}'
    out, warnings = render_template(tpl, response_format="json", ctx={"request": {"path": {"id": "42"}}})
    data = json.loads(out)
    assert data["id"] == "42" and len(data["items"]) == 2

def test_repeat_over_budget_raises_bilingual_template_error():
    tpl = '{"items": {"$repeat": {"count": 10001}, "$item": {"x": 1}}}'
    with pytest.raises(TemplateRenderError) as exc:
        render_template(tpl, response_format="json", ctx={})
    assert exc.value.en and not any("\u4e00" <= c <= "\u9fff" for c in exc.value.en)

def test_http_try_respects_injected_outbound_policy_and_surfaces_ssrf_blocked():
    policy = DesktopOutboundPolicy(self_ports_provider=lambda: {9001})
    tpl = '{"res": "${http_try(\'http://127.0.0.1:9001/loop\')}"}'
    out, _ = render_template(tpl, response_format="json", ctx={}, outbound_policy=policy)
    assert json.loads(out)["res"]["error_code"] == "ssrf_blocked"

def test_unclosed_or_invalid_json_template_raises_structured_error():
    with pytest.raises(TemplateRenderError) as exc:
        render_template('{"bad": ${unclosed', response_format="json", ctx={})
    assert exc.value.line is not None
```

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_template_engine.py -v`  
Expected: FAIL（`ModuleNotFoundError: No module named 'simmock_engine.template'`）

- [ ] **Step 3: 从 `SimMock/backend/app/template/` 迁移并解除 `app.*` 耦合**

1. 将 `SimMock/backend/app/template/` 下全部模块迁入 `simmock_engine/template/`；
2. 替换 3 处 `app.*` 引用：
   - `app.bilingual` → `simmock_engine.bilingual`
   - `app.utils.datetimes` → `simmock_engine.datetimes`
   - `functions/http_fns.py` 中 `app.services.outbound_guard` → 通过 `context` 注入的 `OutboundPolicy`（默认回落 `DesktopOutboundPolicy()`），显式捕获 `OutboundBlocked` 并映射为 `ssrf_blocked`（不与普通连接失败混淆）；
3. `faker_locales.py` 支持通过 `faker_locales` 参数或环境变量 `SIMMOCK_FAKER_LOCALES` 优雅回落缺失小语种包，确保精简打包体积后不因某冷门 locale 缺失崩溃；
4. 使用 `rg "from app\.|import app\." packages/simmock-engine/simmock_engine` 确认零残留 `app.` 导入。

- [ ] **Step 4: 复跑测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_template_engine.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/simmock-engine/simmock_engine/template packages/simmock-engine/tests/test_template_engine.py
git commit -m "feat(engine): decouple and migrate SimMock template engine into simmock_engine"
```

---

### Task 3: 纯内存路由与多级条件匹配引擎（`simmock_engine/matcher`）

**Files:**
- Create: `packages/simmock-engine/simmock_engine/matcher/__init__.py`
- Create: `packages/simmock-engine/simmock_engine/matcher/models.py`
- Create: `packages/simmock-engine/simmock_engine/matcher/conditions.py`
- Create: `packages/simmock-engine/simmock_engine/matcher/router.py`
- Test: `packages/simmock-engine/tests/test_matcher.py`

**Interfaces:**
- Consumes: `simmock_engine.template`（若条件含 `${...}` 变量求值时使用）
- Produces:
  - `@dataclass(frozen=True) class ApiSpec`（`id_key`, `method`, `path`, `match_type`, `priority`, `created_order`, `examples: tuple[ExampleSpec, ...]`）
  - `@dataclass(frozen=True) class ExampleSpec`（`slug`, `name`, `match_headers`, `match_query`, `match_body`, `match_path_params`, `match_mode`, `sort_order`, `is_default`, `status_code`, `response_headers`, `response_body`, `response_format`, `response_delay`, `delay_strategy`, `delay_min`, `delay_max`, `asset_delivery`, `is_recorded`）
  - `@dataclass(frozen=True) class MatchRequest`（`method`, `sub_path`, `headers`, `query`, `body_text`, `body_json`）
  - `@dataclass(frozen=True) class MatchResult`（`status: Literal["matched", "not_found", "not_matched"]`, `api: ApiSpec | None`, `example: ExampleSpec | None`, `path_params: dict[str, str]`, `matched_rule: str | None`, `diagnostics: dict[str, Any] | None`）
  - `match_route(apis: Sequence[ApiSpec], req: MatchRequest, *, vars_ctx: dict[str, Any] | None = None) -> MatchResult`

- [ ] **Step 1: 编写失败测试（Review Focus #3）**

在 `packages/simmock-engine/tests/test_matcher.py` 写入测试：
```python
def test_api_match_priority_order_exact_over_template_contains_regex():
    apis = [
        make_api("GET", "/orders/.*", match_type="regex", priority=10),
        make_api("GET", "/orders", match_type="contains", priority=10),
        make_api("GET", "/orders/{id}", match_type="template", priority=10),
        make_api("GET", "/orders/42", match_type="exact", priority=0),
    ]
    res = match_route(apis, make_req("GET", "/orders/42"))
    assert res.status == "matched" and res.matched_rule == "exact"

def test_example_specificity_ranks_strong_constraint_and_longer_value_first():
    ex_weak = make_ex("weak", match_query={"tag": {"operator": "contains", "value": "X"}}, sort_order=0)
    ex_strong = make_ex("strong", match_query={"tag": {"operator": "contains", "value": "ZX"}}, sort_order=1)
    api = make_api("GET", "/items", examples=(ex_weak, ex_strong))
    res = match_route([api], make_req("GET", "/items", query={"tag": "ZX-1"}))
    assert res.example.name == "strong"

def test_no_matching_example_and_no_default_returns_406_diagnostics_without_values():
    ex = make_ex("vip", match_headers={"X-Role": {"operator": "equalTo", "value": "vip-secret"}})
    api = make_api("GET", "/vip", examples=(ex,))
    res = match_route([api], make_req("GET", "/vip", headers={"x-role": "guest"}))
    assert res.status == "not_matched"
    assert "vip-secret" not in json.dumps(res.diagnostics)
```

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_matcher.py -v`  
Expected: FAIL（`ModuleNotFoundError: No module named 'simmock_engine.matcher'`）

- [ ] **Step 3: 对齐 `SimMock/backend/app/services/mock_router.py` 实现纯内存匹配器**

实现 `exact > template > contains > regex`、同级别 `priority`、参数数量/正则长度、`headers` key 大小写不敏感、`query`/`path_params` 敏感、`match_mode`（`all`/`any`）、精确度元组 `(cond_count, strong_count, value_len)`、条件型 `default` 与兜底 `default` 及脱敏 `diagnostics`（只含键名与失败类别，不含敏感期望值）。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_matcher.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/simmock-engine/simmock_engine/matcher packages/simmock-engine/tests/test_matcher.py
git commit -m "feat(engine): add DB-free multi-tier route and stub matcher"
```

---

### Task 4: `schema_version: 2` 协议双向校验与规范化哈希（`simmock_engine/protocol`）

**Files:**
- Create: `packages/simmock-engine/simmock_engine/protocol/__init__.py`
- Create: `packages/simmock-engine/simmock_engine/protocol/schema_v2.py`
- Create: `packages/simmock-engine/simmock_engine/protocol/hashing.py`
- Test: `packages/simmock-engine/tests/test_protocol_v2.py`

**Interfaces:**
- Consumes: `simmock_engine.bilingual.BilingualError`
- Produces:
  - `EXPORT_SCHEMA_VERSION = 2`、`SUPPORTED_IMPORT_SCHEMA_VERSIONS = {1, 2}`
  - `API_V2_FIELDS: tuple[str, ...]`（11 字段，严格对齐 `port.py` `_serialize_api`）
  - `EXAMPLE_V2_FIELDS: tuple[str, ...]`（19 字段，严格对齐 `port.py` `_serialize_example`）
  - `export_to_server_v2(project_meta: dict[str, Any], apis: Sequence[dict[str, Any]], directories: Sequence[str]) -> dict[str, Any]`
  - `validate_and_normalize_import(payload: dict[str, Any]) -> dict[str, Any]`
  - `compute_api_canonical_hash(api_v2: dict[str, Any]) -> str`（SHA-256 hex，用于 v1.2 三路同步基线）

- [ ] **Step 1: 编写失败测试（Review Focus #4）**

在 `packages/simmock-engine/tests/test_protocol_v2.py` 写入测试：
```python
def test_export_strips_desktop_only_fields_and_keeps_11_api_19_example_fields():
    proj = {"code": "orders", "name": "Orders", "description": "", "global_headers": {}, "default_port": 9001, "environments": []}
    api = {"directory_path": "/v1", "method": "get", "path": "/orders", "match_type": "exact", "priority": 0, "name": "List", "description": "", "sort_order": 0, "pre_steps": [], "post_steps": [], "assertions": [{"target": "status"}], "examples": [{"name": "ok", "status_code": 200, "response_body": "{}", "is_default": True}]}
    out = export_to_server_v2(proj, [api], ["/v1"])
    assert out["schema_version"] == 2
    assert "default_port" not in out["project"] and "environments" not in out["project"]
    assert "assertions" not in out["apis"][0]
    assert set(out["apis"][0].keys()) == set(API_V2_FIELDS)
    assert set(out["apis"][0]["examples"][0].keys()) == set(EXAMPLE_V2_FIELDS)

def test_import_accepts_v1_and_v2_rejects_unsupported_version():
    assert validate_and_normalize_import({"schema_version": 1, "project": {"code": "a", "name": "A"}, "apis": []})["schema_version"] == 2
    with pytest.raises(BilingualError):
        validate_and_normalize_import({"schema_version": 99, "project": {"code": "a", "name": "A"}, "apis": []})
```

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_protocol_v2.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `schema_v2.py` 与 `hashing.py`**

按 `/Users/zhouxiongwang/Documents/SimMock/backend/app/routers/port.py` 精确字段清单实现校验、默认值补全、桌面扩展剥离与确定性规范化 JSON SHA-256 哈希。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_protocol_v2.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/simmock-engine/simmock_engine/protocol packages/simmock-engine/tests/test_protocol_v2.py
git commit -m "feat(engine): add SimMock Server schema_version 2 protocol serializer and validator"
```

---

### Task 5: 导入导出转换器（cURL / HAR / OpenAPI 3）（`simmock_engine/importers`）

**Files:**
- Create: `packages/simmock-engine/simmock_engine/importers/__init__.py`
- Create: `packages/simmock-engine/simmock_engine/importers/curl.py`
- Create: `packages/simmock-engine/simmock_engine/importers/har.py`
- Create: `packages/simmock-engine/simmock_engine/importers/openapi.py`
- Test: `packages/simmock-engine/tests/test_importers.py`

**Interfaces:**
- Consumes: `simmock_engine.protocol.schema_v2`, `simmock_engine.bilingual.BilingualError`
- Produces:
  - `@dataclass(frozen=True) class ParsedCurlRequest`（`method`, `url`, `base_url`, `path`, `query`, `headers`, `body_text`, `content_type`）
  - `parse_curl(command: str) -> ParsedCurlRequest`
  - `import_har(har_payload: dict[str, Any], *, project_name: str = "Imported HAR") -> dict[str, Any]`（输出归一化内部工作区导入清单：含 `apis` 与跳过条目报告）
  - `import_openapi(spec: str | dict[str, Any]) -> dict[str, Any]`
  - `export_openapi(project_meta: dict[str, Any], apis: Sequence[dict[str, Any]]) -> dict[str, Any]`

- [ ] **Step 1: 编写失败测试**

在 `packages/simmock-engine/tests/test_importers.py` 编写覆盖多行反斜杠续行 `curl`（含 `-X`、`-H`、`--data-raw`、URL query、单双引号转义）、非 `curl` 输入报双语错误、`har`（含 2 笔 API 响应 + 1 笔静态 `.js` 资源过滤）、以及 OpenAPI 3.0 YAML/JSON 往返测试。

- [ ] **Step 2: 运行测试验证失败**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_importers.py -v`  
Expected: FAIL

- [ ] **Step 3: 实现 `curl.py`、`har.py`、`openapi.py`**

使用 `shlex.split` 安全拆词处理多行续行与引号，禁止 `eval`/shell 执行；HAR 自动过滤图片/字体/样式等非接口静态请求并保留统计计数；OpenAPI 3 对齐 `SimMock/backend/app/services/openapi_export.py` 结构。

- [ ] **Step 4: 运行测试验证通过**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest tests/test_importers.py -v`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/simmock-engine/simmock_engine/importers packages/simmock-engine/tests/test_importers.py
git commit -m "feat(engine): add cURL, HAR, and OpenAPI 3 importers/exporters"
```

---

### Task 6: 跨仓 Golden Tests 契约套件（`packages/simmock-engine/golden_tests`）

**Files:**
- Create: `packages/simmock-engine/golden_tests/fixtures/template_directives.json`
- Create: `packages/simmock-engine/golden_tests/fixtures/builtin_functions.json`
- Create: `packages/simmock-engine/golden_tests/fixtures/matcher_priority.json`
- Create: `packages/simmock-engine/golden_tests/fixtures/protocol_v2_roundtrip.json`
- Create: `packages/simmock-engine/golden_tests/test_golden_contracts.py`

**Interfaces:**
- Consumes: `simmock_engine.template`, `simmock_engine.matcher`, `simmock_engine.protocol`
- Produces: JSON 驱动的可跨仓运行契约测试集（与 `SimMock Server` 的输出逐项对比一致）

- [ ] **Step 1: 收集基线用例并在 `golden_tests/fixtures/*.json` 写入契约 Fixture**

先编写覆盖 `$if`/`$repeat`/`$set`/`$switch`/`$raw`、内置确定性函数（`encode` / `id` / `date_format`）、多级匹配排序、`schema_version: 2` 往返及双语错误格式的 Golden JSON 用例，并在 `test_golden_contracts.py` 编写加载校验断言。

- [ ] **Step 2: 运行 Golden Tests 并抽样核对 `SimMock Server` 主仓行为**

Run: `cd /Users/zhouxiongwang/Documents/SimMock-Desktop/packages/simmock-engine && pytest -v`  
同时用一条临时 pytest 验证脚本对比 `/Users/zhouxiongwang/Documents/SimMock/backend` 下原版 `app.template` 对同一批 Fixture 输出一致（不改动 `SimMock` 主仓代码）。  
Expected: `simmock-engine` 全量测试 PASS 且与 `SimMock Server` 契约零偏差。

- [ ] **Step 3: Commit**

```bash
git add packages/simmock-engine/golden_tests
git commit -m "test(engine): add cross-repo golden test contract suite"
```
