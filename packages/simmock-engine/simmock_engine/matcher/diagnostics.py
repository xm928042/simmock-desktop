"""Redacted 404/406 match diagnostics (never exposes expected or actual values)."""

from __future__ import annotations

from typing import Any

MATCH_DIAG_MAX_EXAMPLES = 5
MATCH_DIAG_MAX_CONDITIONS = 6
MATCH_DIAG_MAX_VARS = 4
MAX_ALLOWED_METHODS = 10


def failure_kind(operator: str, actual: Any, error: str | None) -> str:
    """Classify condition failure without exposing values."""
    if error == "variable_undefined":
        return "variable_undefined"
    if error:
        return "bad_expr"
    if operator == "absent":
        return "unexpected"
    if actual is None:
        return "missing"
    return "mismatch"


def failure_row(
    group: str,
    key: Any,
    operator: str,
    actual: Any,
    error: str | None,
    missing: tuple[str, ...],
) -> dict[str, Any]:
    """Build one redacted failure item (group, key, operator, kind, optional missing_vars)."""
    row: dict[str, Any] = {
        "group": group,
        "key": str(key),
        "operator": operator,
        "kind": failure_kind(operator, actual, error),
    }
    if missing:
        row["missing_vars"] = list(missing[:MATCH_DIAG_MAX_VARS])
    return row


def build_api_lookup_diagnostics(
    reason: str,
    *,
    allowed_methods: list[str] | None = None,
) -> dict[str, Any]:
    """Build 404 lookup failure payload."""
    out: dict[str, Any] = {"reason": reason}
    if allowed_methods:
        out["allowed_methods"] = allowed_methods[:MAX_ALLOWED_METHODS]
    return out


def build_match_diagnostics(
    reason: str,
    failed_examples: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build bounded, redacted 406 diagnostics payload."""
    items = (failed_examples or [])[:MATCH_DIAG_MAX_EXAMPLES]
    return {
        "reason": reason,
        "examples": items,
        "truncated": len(failed_examples or []) > MATCH_DIAG_MAX_EXAMPLES,
    }
