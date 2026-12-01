"""Pure in-memory route and example selection engine."""

from __future__ import annotations

import functools
import json
import re
import xml.etree.ElementTree as ET
from collections.abc import Sequence
from typing import Any
from urllib.parse import parse_qsl

from simmock_engine.matcher.conditions import (
    RenderedCond,
    check_condition,
    cond_disabled,
    condition_key,
    has_enabled_conditions,
    headers_lower,
    parse_cond,
    render_conditions,
)
from simmock_engine.matcher.diagnostics import (
    MATCH_DIAG_MAX_CONDITIONS,
    MAX_ALLOWED_METHODS,
    build_api_lookup_diagnostics,
    build_match_diagnostics,
    failure_row,
)
from simmock_engine.matcher.models import ApiSpec, ExampleSpec, MatchRequest, MatchResult

_MATCH_TYPE_WEIGHT = {"exact": 4, "template": 3, "contains": 2, "regex": 1}
_TEMPLATE_PARAM_RE = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")
_MULTIPART_NAME_RE = re.compile(r'(?:^|;)\s*name="([^"]*)"')
_MATCH_DIAG_SAMPLES = 6


@functools.lru_cache(maxsize=2048)
def _template_to_regex(api_path: str) -> tuple[re.Pattern[str], int]:
    parts: list[str] = []
    pos = 0
    count = 0
    for m in _TEMPLATE_PARAM_RE.finditer(api_path):
        parts.append(re.escape(api_path[pos : m.start()]))
        parts.append(f"(?P<{m.group(1)}>[^/]+)")
        count += 1
        pos = m.end()
    parts.append(re.escape(api_path[pos:]))
    return re.compile("^" + "".join(parts) + "$"), count


def _match_exact(api_path: str, sub_path: str) -> dict[str, str] | None:
    return {} if api_path == sub_path else None


def _match_template(api_path: str, sub_path: str) -> dict[str, str] | None:
    try:
        pattern, _ = _template_to_regex(api_path)
    except re.error:
        return None
    m = pattern.fullmatch(sub_path)
    if not m:
        return None
    return {k: v for k, v in m.groupdict().items() if v is not None}


def _match_contains(api_path: str, sub_path: str) -> dict[str, str] | None:
    if not api_path:
        return None
    return {} if api_path in sub_path else None


def _match_regex(api_path: str, sub_path: str) -> dict[str, str] | None:
    from simmock_engine.matcher.regex_safety import compile_safe_regex

    pattern = compile_safe_regex(api_path)
    if pattern is None:
        return None
    m = pattern.fullmatch(sub_path)
    if not m:
        return None
    return {k: v for k, v in m.groupdict().items() if v is not None}


def _try_match_path(api: ApiSpec, sub_path: str) -> dict[str, str] | None:
    if api.match_type == "exact":
        return _match_exact(api.path, sub_path)
    if api.match_type == "template":
        return _match_template(api.path, sub_path)
    if api.match_type == "contains":
        return _match_contains(api.path, sub_path)
    if api.match_type == "regex":
        return _match_regex(api.path, sub_path)
    return None


def _rank_key(api: ApiSpec, path_params: dict[str, str]) -> tuple[int, int, int, int]:
    specificity = 0
    if api.match_type == "template":
        specificity = len(path_params)
    elif api.match_type in ("regex", "contains"):
        specificity = len(api.path)
    return (
        _MATCH_TYPE_WEIGHT.get(api.match_type, 0),
        api.priority,
        specificity,
        -api.created_order,
    )


def _xml_elem_to_value(elem: ET.Element) -> Any:
    children = list(elem)
    text = (elem.text or "").strip()
    if not children:
        if elem.attrib:
            d: dict[str, Any] = {f"@{k}": v for k, v in elem.attrib.items()}
            if text:
                d["#text"] = text
            return d
        return text
    d = {}
    for child in children:
        v = _xml_elem_to_value(child)
        if child.tag in d:
            if not isinstance(d[child.tag], list):
                d[child.tag] = [d[child.tag]]
            d[child.tag].append(v)
        else:
            d[child.tag] = v
    for k, v in elem.attrib.items():
        d[f"@{k}"] = v
    return d


def _parse_multipart(body: str) -> dict[str, str] | None:
    first_line, sep, _rest = body.partition("\r\n")
    if not sep or not first_line.startswith("--"):
        return None
    boundary = first_line[2:]
    if not boundary or len(boundary) > 200 or any(ch in boundary for ch in '"\'();, \t'):
        return None
    delimiter = f"--{boundary}"
    if not body.rstrip().endswith(f"{delimiter}--"):
        return None
    form: dict[str, str] = {}
    for raw in body.split(delimiter):
        part = raw
        if part.startswith("\r\n"):
            part = part[2:]
        if part.endswith("\r\n"):
            part = part[:-2]
        if not part or part == "--":
            continue
        head, sep2, payload = part.partition("\r\n\r\n")
        if not sep2:
            continue
        name: str | None = None
        is_file = False
        for line in head.split("\r\n"):
            low = line.lower()
            if not low.startswith("content-disposition:"):
                continue
            m = _MULTIPART_NAME_RE.search(line)
            if m:
                name = m.group(1)
            if "filename=" in low:
                is_file = True
        if name and not is_file:
            form[name] = payload
    return form or None


def parse_body(body: str | None) -> tuple[Any, str]:
    """Parse JSON / XML / multipart / form body without raising."""
    if not body:
        return None, "empty"
    try:
        return json.loads(body), "json"
    except (json.JSONDecodeError, TypeError, RecursionError):
        pass
    if body.lstrip().startswith("<"):
        try:
            root = ET.fromstring(body)
            return {root.tag: _xml_elem_to_value(root)}, "xml"
        except (ET.ParseError, RecursionError):
            return None, "text"
    if body.startswith("--"):
        mp = _parse_multipart(body)
        if mp is not None:
            return mp, "form"
    if "=" in body:
        try:
            pairs = parse_qsl(body, keep_blank_values=True)
            if pairs:
                return {k: v for k, v in pairs}, "form"
        except (ValueError, TypeError):
            pass
    return None, "text"


def resolve_json_path(body_json: Any, path: str, raw_body: str | None = None) -> Any:
    """Resolve dot/index paths such as `$.items[0].sku` or `$raw`."""
    if path == "$raw":
        return raw_body
    clean = path.lstrip("@").lstrip("$").lstrip(".")
    if not clean:
        return body_json
    cur = body_json
    for seg in clean.split("."):
        m = re.match(r"^(\w+)\[(\d+)\]$", seg)
        if m:
            key, idx = m.group(1), int(m.group(2))
            if not isinstance(cur, dict) or key not in cur:
                return None
            cur = cur[key]
            if not isinstance(cur, list) or idx >= len(cur):
                return None
            cur = cur[idx]
        else:
            if not isinstance(cur, dict) or seg not in cur:
                return None
            cur = cur[seg]
    return cur


def _example_match_score(
    example: ExampleSpec,
    headers: dict[str, str],
    query: dict[str, str],
    body_json: Any,
    body_text: str | None,
    path_params: dict[str, str] | None,
    *,
    rendered: dict[tuple[str, str], RenderedCond] | None = None,
    failed: list[dict[str, Any]] | None = None,
) -> tuple[int, int, int] | None:
    mode_any = (example.match_mode or "all") == "any"
    results: list[tuple[bool, bool, int]] = []
    declared = 0

    def _collect(row: dict[str, Any]) -> None:
        if failed is not None and len(failed) <= MATCH_DIAG_MAX_CONDITIONS:
            failed.append(row)

    def _one(actual: Any, cond: Any, group: str, key: Any) -> None:
        nonlocal declared
        declared += 1
        if cond_disabled(cond):
            return
        operator, expected = parse_cond(cond)
        strong = operator in ("equalTo", "matches")
        rc = rendered.get(condition_key(group, key)) if rendered is not None else None
        if rc is not None and rc.error:
            results.append((False, strong, 0))
            if failed is not None:
                _collect(failure_row(group, key, operator, actual, rc.error, rc.missing))
            return
        if rc is not None and rc.rendered is not None:
            expected = rc.rendered
        ci = isinstance(cond, dict) and bool(cond.get("caseInsensitive", False))
        ok = check_condition(actual, operator, expected, ci)
        vlen = len(str(expected)) if operator in ("equalTo", "contains", "matches") else 0
        results.append((ok, strong, vlen))
        if failed is not None and not ok:
            _collect(failure_row(group, key, operator, actual, None, ()))

    if example.match_headers:
        req_h = headers_lower(headers)
        for k, cond in headers_lower(example.match_headers).items():
            _one(req_h.get(k), cond, "headers", k)

    if example.match_query:
        for k, cond in example.match_query.items():
            _one(query.get(k), cond, "query", k)

    if example.match_body:
        parsed = body_json if body_json is not None else parse_body(body_text)[0]
        for field_path, cond in example.match_body.items():
            _one(resolve_json_path(parsed, field_path, raw_body=body_text), cond, "body", field_path)

    if example.match_path_params:
        req_p = path_params or {}
        for k, cond in example.match_path_params.items():
            _one(req_p.get(k), cond, "path", k)

    if mode_any:
        hits = [r for r in results if r[0]]
        if not hits:
            if declared and not results:
                return (0, 0, 0)
            return None
        return (len(hits), sum(1 for r in hits if r[1]), sum(r[2] for r in hits))

    for ok, _, _ in results:
        if not ok:
            return None
    return (len(results), sum(1 for r in results if r[1]), sum(r[2] for r in results))


def _effective_default(examples: Sequence[ExampleSpec]) -> ExampleSpec | None:
    if not examples or any(ex.is_default for ex in examples):
        return None
    return min(examples, key=lambda ex: (ex.sort_order, ex.created_order))


def select_example(
    examples: Sequence[ExampleSpec],
    headers: dict[str, str],
    query: dict[str, str],
    body_text: str | None = None,
    path_params: dict[str, str] | None = None,
    *,
    body_json: Any = None,
    vars_ctx: dict[str, Any] | None = None,
    diagnostics: list[dict[str, Any]] | None = None,
) -> ExampleSpec | None:
    """Pick the highest-specificity matching example or conditional/unconditional default."""
    ordered = sorted(examples, key=lambda e: (e.sort_order, e.created_order))
    fallback = _effective_default(ordered)
    scored: list[tuple[tuple[int, int, int], int, int, int, ExampleSpec]] = []

    for idx, ex in enumerate(ordered):
        is_default = ex.is_default or ex is fallback
        mode = "any" if (ex.match_mode or "all") == "any" else "all"
        if not is_default and not has_enabled_conditions(ex):
            if diagnostics is not None and len(diagnostics) < _MATCH_DIAG_SAMPLES:
                diagnostics.append(
                    {
                        "slug": ex.slug,
                        "name": ex.name,
                        "is_default": False,
                        "mode": mode,
                        "reason": "no_enabled_conditions",
                        "failed": [],
                    }
                )
            continue

        rendered = render_conditions(ex, vars_ctx) if vars_ctx is not None else None
        failed_rows: list[dict[str, Any]] | None = (
            [] if diagnostics is not None and len(diagnostics) < _MATCH_DIAG_SAMPLES else None
        )
        score = _example_match_score(
            ex,
            headers,
            query,
            body_json,
            body_text,
            path_params,
            rendered=rendered,
            failed=failed_rows,
        )
        if score is not None:
            scored.append((score, 0 if is_default else 1, -ex.sort_order, -idx, ex))
        elif failed_rows is not None and diagnostics is not None:
            diagnostics.append(
                {
                    "slug": ex.slug,
                    "name": ex.name,
                    "is_default": is_default,
                    "mode": mode,
                    "reason": "conditions_failed",
                    "failed": failed_rows[:MATCH_DIAG_MAX_CONDITIONS],
                    "failed_truncated": len(failed_rows) > MATCH_DIAG_MAX_CONDITIONS,
                }
            )

    if not scored:
        return None
    scored.sort(key=lambda item: (item[0], item[1], item[2], item[3]), reverse=True)
    return scored[0][4]


def _api_not_found_diagnostics(apis: Sequence[ApiSpec], method: str, sub_path: str) -> dict[str, Any]:
    upper = method.upper()
    allowed: list[str] = []
    for api in apis:
        if _try_match_path(api, sub_path) is None:
            continue
        cfg = api.method.upper()
        if cfg != upper and cfg not in allowed:
            allowed.append(cfg)
            if len(allowed) >= MAX_ALLOWED_METHODS:
                break
    if allowed:
        return build_api_lookup_diagnostics("method_not_matched", allowed_methods=allowed)
    return build_api_lookup_diagnostics("path_not_matched")


def match_route(
    apis: Sequence[ApiSpec],
    req: MatchRequest,
    *,
    vars_ctx: dict[str, Any] | None = None,
) -> MatchResult:
    """Match an incoming HTTP request against candidate APIs and their Stubs."""
    req_method = req.method.upper()
    candidates: list[tuple[tuple[int, int, int, int], ApiSpec, dict[str, str]]] = []
    for api in apis:
        if api.method.upper() != req_method:
            continue
        params = _try_match_path(api, req.sub_path)
        if params is not None:
            candidates.append((_rank_key(api, params), api, params))

    if not candidates:
        return MatchResult(
            status="not_found",
            api=None,
            example=None,
            diagnostics=_api_not_found_diagnostics(apis, req_method, req.sub_path),
        )

    candidates.sort(key=lambda item: item[0], reverse=True)
    _, best_api, path_params = candidates[0]

    if not best_api.examples:
        return MatchResult(
            status="not_matched",
            api=best_api,
            example=None,
            path_params=path_params,
            matched_rule=best_api.match_type,
            diagnostics=build_match_diagnostics("no_response_templates", []),
        )

    diag_samples: list[dict[str, Any]] = []
    ex = select_example(
        best_api.examples,
        req.headers,
        req.query,
        req.body_text,
        path_params,
        body_json=req.body_json,
        vars_ctx=vars_ctx,
        diagnostics=diag_samples,
    )
    if ex is None:
        return MatchResult(
            status="not_matched",
            api=best_api,
            example=None,
            path_params=path_params,
            matched_rule=best_api.match_type,
            diagnostics=build_match_diagnostics("conditions_failed", diag_samples),
        )

    return MatchResult(
        status="matched",
        api=best_api,
        example=ex,
        path_params=path_params,
        matched_rule=best_api.match_type,
        diagnostics=None,
    )
