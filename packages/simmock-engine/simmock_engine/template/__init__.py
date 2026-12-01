"""SimMock Desktop template engine (100% aligned with SimMock Server)."""

from __future__ import annotations

from typing import Any

from simmock_engine.outbound import OutboundPolicy, use_outbound_policy
from simmock_engine.template.context import build_default_context
from simmock_engine.template.engine import RenderTimeout, render_text, scan_placeholders
from simmock_engine.template.errors import TemplateEffectError, TemplateRenderError
from simmock_engine.template.json_ast import render_json


def render_template(
    body_text: str,
    *,
    response_format: str = "json",
    ctx: dict[str, Any] | None = None,
    outbound_policy: OutboundPolicy | None = None,
    faker_locales: tuple[str, ...] | None = None,
) -> tuple[str, list[str]]:
    """Render a JSON or text template using an isolated ContextVar outbound policy."""
    raw_ctx = dict(ctx or {})
    if "request" in raw_ctx and "vars" in raw_ctx:
        eval_ctx = raw_ctx
    else:
        default_locale = faker_locales[0] if faker_locales else None
        eval_ctx = build_default_context(
            method=str(raw_ctx.get("method", "GET")),
            path=str(raw_ctx.get("path", "/")),
            headers=raw_ctx.get("headers"),
            query=raw_ctx.get("query"),
            body=raw_ctx.get("body"),
            path_params=raw_ctx.get("path_params"),
            client_ip=raw_ctx.get("client_ip"),
            vars=raw_ctx.get("vars"),
            faker_locale=raw_ctx.get("faker_locale") or default_locale,
            upstream=raw_ctx.get("upstream"),
            strict_http_effects=bool(raw_ctx.get("strict_http_effects", False)),
        )
    warnings: list[str] = []
    with use_outbound_policy(outbound_policy):
        if response_format == "json":
            return render_json(body_text, eval_ctx), warnings
        return render_text(body_text, eval_ctx), warnings


__all__ = [
    "RenderTimeout",
    "TemplateEffectError",
    "TemplateRenderError",
    "build_default_context",
    "render_json",
    "render_template",
    "render_text",
    "scan_placeholders",
]
