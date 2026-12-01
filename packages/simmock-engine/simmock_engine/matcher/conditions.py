"""Condition parsing, disabling, and variable rendering helpers."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from simmock_engine.matcher.models import ExampleSpec

_EXISTENCE_OPERATORS = ("exists", "absent")
_REF_RE = re.compile(r"\$\{\s*([^{}]+?)\s*\}")


@dataclass(frozen=True)
class RenderedCond:
    """Rendered result for a single condition value."""

    raw: str
    rendered: str | None
    error: str | None
    missing: tuple[str, ...] = ()


def headers_lower(d: dict[str, Any] | None) -> dict[str, Any]:
    """Lowercase all header keys for case-insensitive lookup."""
    if not d:
        return {}
    return {str(k).lower(): v for k, v in d.items()}


def parse_cond(cond: Any) -> tuple[str, Any]:
    """Parse a condition spec into `(operator, expected_value)`."""
    if isinstance(cond, str):
        return "equalTo", cond
    if isinstance(cond, dict):
        return str(cond.get("operator", "equalTo")), cond.get("value", "")
    return "equalTo", ""


def cond_disabled(cond: Any) -> bool:
    """Return True when a condition is explicitly disabled (`enabled: false` or `disabled: true`)."""
    if not isinstance(cond, dict):
        return False
    enabled = cond.get("enabled")
    if enabled is not None:
        return not enabled
    return cond.get("disabled") is True


def condition_key(group: str, key: Any) -> tuple[str, str]:
    """Canonical lookup key in `rendered` dictionary."""
    text = str(key)
    return (group, text.lower() if group == "headers" else text)


def _group_has_enabled_cond(group: Any) -> bool:
    if not isinstance(group, dict):
        return False
    return any(not cond_disabled(cond) for cond in group.values())


def has_enabled_conditions(example: ExampleSpec) -> bool:
    """Return True if at least one enabled match condition exists."""
    return any(
        _group_has_enabled_cond(g)
        for g in (
            example.match_headers,
            example.match_query,
            example.match_body,
            example.match_path_params,
        )
    )


def _resolve_var_path(expr: str, vars_ctx: dict[str, Any]) -> tuple[bool, Any]:
    parts = [p.strip() for p in expr.split(".") if p.strip()]
    if not parts:
        return False, None
    cur: Any = vars_ctx
    if parts[0] == "vars":
        parts = parts[1:]
    for seg in parts:
        if isinstance(cur, dict) and seg in cur:
            cur = cur[seg]
        else:
            return False, None
    return True, cur


def render_conditions(
    example: ExampleSpec,
    vars_ctx: dict[str, Any],
) -> dict[tuple[str, str], RenderedCond]:
    """Render `${vars.*}` placeholders inside enabled conditions."""
    out: dict[tuple[str, str], RenderedCond] = {}
    groups = (
        ("headers", headers_lower(example.match_headers)),
        ("query", example.match_query or {}),
        ("body", example.match_body or {}),
        ("path", example.match_path_params or {}),
    )
    for group_name, mapping in groups:
        for k, cond in mapping.items():
            if cond_disabled(cond):
                continue
            op, val = parse_cond(cond)
            raw = val if isinstance(val, str) else str(val)
            if op in _EXISTENCE_OPERATORS or "${" not in raw:
                out[condition_key(group_name, k)] = RenderedCond(
                    raw=raw, rendered=raw, error=None
                )
                continue
            missing: list[str] = []

            def _sub(match: re.Match[str]) -> str:
                expr = match.group(1)
                found, resolved = _resolve_var_path(expr, vars_ctx)
                if not found:
                    missing.append(expr)
                    return ""
                return str(resolved)

            rendered_val = _REF_RE.sub(_sub, raw)
            if missing:
                out[condition_key(group_name, k)] = RenderedCond(
                    raw=raw,
                    rendered=None,
                    error="variable_undefined",
                    missing=tuple(missing),
                )
            else:
                out[condition_key(group_name, k)] = RenderedCond(
                    raw=raw, rendered=rendered_val, error=None
                )
    return out


def condition_actual_text(actual: Any) -> str | None:
    """Normalize an actual value to match string comparison semantics."""
    if actual is None:
        return None
    if isinstance(actual, bool):
        return "true" if actual else "false"
    return str(actual)


def check_condition(
    actual: Any,
    operator: str,
    expected: Any,
    case_insensitive: bool = False,
) -> bool:
    """Evaluate a single match condition."""
    if operator == "absent":
        return actual is None
    if operator == "exists":
        return actual is not None
    if actual is None:
        return False
    actual_str = condition_actual_text(actual)
    assert actual_str is not None
    expected_str = str(expected)
    if case_insensitive and operator != "matches":
        actual_str = actual_str.lower()
        expected_str = expected_str.lower()
    if operator == "equalTo":
        return actual_str == expected_str
    if operator == "notEqual":
        return actual_str != expected_str
    if operator == "contains":
        return expected_str in actual_str
    if operator == "notContains":
        return expected_str not in actual_str
    if operator == "matches":
        from simmock_engine.matcher.regex_safety import compile_safe_regex

        window = actual_str[:65536]
        flags = re.IGNORECASE if case_insensitive else 0
        pat = compile_safe_regex(expected_str, flags=flags)
        if pat is None:
            return False
        return bool(pat.search(window))
    return actual_str == expected_str


def build_condition_results(
    example: ExampleSpec,
    headers: dict[str, str] | None,
    query: dict[str, str] | None,
    body_json: Any,
    body_text: str | None,
    path_params: dict[str, str] | None,
    vars_ctx: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Evaluate each enabled condition and return per-rule results for UI diagnostics."""
    from simmock_engine.matcher.router import parse_body, resolve_json_path

    rendered = render_conditions(example, vars_ctx) if vars_ctx is not None else None
    rows: list[dict[str, Any]] = []
    parsed_body = body_json if body_json is not None else parse_body(body_text)[0]

    def _add(group: str, key: str, cond: Any, actual: Any) -> None:
        if cond_disabled(cond):
            return
        operator, expected = parse_cond(cond)
        raw = expected if isinstance(expected, str) else str(expected)
        rc = rendered.get(condition_key(group, key)) if rendered is not None else None
        error = rc.error if rc is not None else None
        missing = list(rc.missing) if rc is not None else []
        shown_rendered = rc.rendered if rc is not None else None
        if error is not None:
            shown_rendered = None
            ok = False
        else:
            if rc is not None and rc.rendered is not None:
                expected = rc.rendered
            ci = isinstance(cond, dict) and bool(cond.get("caseInsensitive", False))
            ok = check_condition(actual, operator, expected, ci)
        rows.append(
            {
                "group": group,
                "key": key,
                "operator": operator,
                "raw": raw,
                "rendered": shown_rendered,
                "actual": condition_actual_text(actual),
                "ok": ok,
                "error": error,
                "missing": missing,
            }
        )

    req_h = headers_lower(headers)
    for k, cond in headers_lower(example.match_headers).items():
        _add("headers", k, cond, req_h.get(k))
    for k, cond in (example.match_query or {}).items():
        _add("query", k, cond, (query or {}).get(k))
    for field_path, cond in (example.match_body or {}).items():
        _add(
            "body",
            field_path,
            cond,
            resolve_json_path(parsed_body, field_path, raw_body=body_text),
        )
    for k, cond in (example.match_path_params or {}).items():
        _add("path", k, cond, (path_params or {}).get(k))
    return rows
