"""Per-workspace ASGI mock request handler."""

from __future__ import annotations

import asyncio
import json
import random
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import FastAPI, Request, Response
from simmock_engine.matcher import MatchRequest, match_route
from simmock_engine.outbound import DesktopOutboundPolicy, OutboundBlocked
from simmock_engine.template import TemplateRenderError, render_template

from app.storage.runtime_db import RuntimeDB
from app.traffic.bus import TrafficBus
from app.workspace.io import WorkspaceSnapshot, WorkspaceStore

_HOP_BY_HOP = frozenset({"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade", "content-length", "host"})


@dataclass
class WorkspaceRuntimeState:
    """Mutable hot-reloaded state for a running workspace mock server."""

    workspace_id: int
    port: int
    lan_enabled: bool
    snapshot: WorkspaceSnapshot
    api_specs: list[Any]


def _strip_base_path(raw_path: str, base_path: str) -> str | None:
    bp = (base_path or "").strip()
    if not bp or bp == "/":
        return raw_path
    if not bp.startswith("/"):
        bp = "/" + bp
    bp = bp.rstrip("/")
    if raw_path == bp:
        return "/"
    if raw_path.startswith(bp + "/"):
        return raw_path[len(bp) :]
    return None


def _media_type_for(fmt: str, resp_headers: dict[str, Any]) -> str:
    for k, v in resp_headers.items():
        if str(k).lower() == "content-type" and v:
            return str(v)
    return {
        "json": "application/json; charset=utf-8",
        "xml": "application/xml; charset=utf-8",
        "html": "text/html; charset=utf-8",
    }.get(fmt, "text/plain; charset=utf-8")


def build_workspace_mock_app(
    state: WorkspaceRuntimeState,
    *,
    db: RuntimeDB,
    bus: TrafficBus,
    store: WorkspaceStore,
    outbound_policy_factory: Callable[[], DesktopOutboundPolicy],
    on_recorded_stub: Callable[[int, WorkspaceSnapshot], None] | None = None,
) -> FastAPI:
    """Create the ASGI FastAPI app serving mock and optional proxy-on-miss requests."""
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    async def _emit_log(
        *,
        method: str,
        path: str,
        status_code: int,
        latency_ms: int,
        match_source: str,
        matched_example_name: str,
        req_headers: dict[str, str],
        req_body: str,
        resp_body: str,
    ) -> None:
        event = {
            "workspace_id": state.workspace_id,
            "workspace_name": str(state.snapshot.project.get("name") or ""),
            "port": state.port,
            "method": method,
            "path": path,
            "status_code": status_code,
            "latency_ms": latency_ms,
            "match_source": match_source,
            "matched_example_name": matched_example_name,
            "request_snapshot": {"headers": req_headers, "body": req_body[:4096]},
            "response_snapshot": {"body": resp_body[:4096]},
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        bus.publish(event)
        await db.append_request_log(event)

    @app.api_route("/{full_path:path}", methods=["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])
    async def handle_mock(request: Request, full_path: str = "") -> Response:
        t0 = time.monotonic()
        raw_path = "/" + full_path.lstrip("/")
        base_path = str(state.snapshot.project.get("base_path") or "")
        sub_path = _strip_base_path(raw_path, base_path)
        req_headers = {k: v for k, v in request.headers.items()}
        query = {k: v for k, v in request.query_params.items()}
        body_bytes = await request.body()
        body_text = body_bytes.decode("utf-8", errors="replace")

        if sub_path is None:
            latency_ms = int((time.monotonic() - t0) * 1000)
            payload = json.dumps({"error": "base_path_mismatch", "expected_base_path": base_path})
            await _emit_log(
                method=request.method,
                path=raw_path,
                status_code=404,
                latency_ms=latency_ms,
                match_source="miss",
                matched_example_name="",
                req_headers=req_headers,
                req_body=body_text,
                resp_body=payload,
            )
            return Response(content=payload, status_code=404, media_type="application/json")

        match_res = match_route(
            state.api_specs,
            MatchRequest(
                method=request.method,
                sub_path=sub_path,
                headers=req_headers,
                query=query,
                body_text=body_text,
            ),
        )

        if match_res.status == "matched" and match_res.example is not None:
            ex = match_res.example
            delay_ms = 0
            if ex.delay_strategy == "random" and ex.delay_max > ex.delay_min >= 0:
                delay_ms = random.randint(ex.delay_min, ex.delay_max)
            elif ex.response_delay > 0:
                delay_ms = ex.response_delay
            if delay_ms > 0:
                await asyncio.sleep(min(delay_ms, 30_000) / 1000.0)

            policy = outbound_policy_factory()
            faker_locale = str(state.snapshot.project.get("faker_locale") or "zh_CN")
            try:
                rendered_body, _ = render_template(
                    ex.response_body,
                    response_format=ex.response_format,
                    ctx={
                        "method": request.method,
                        "path": sub_path,
                        "headers": req_headers,
                        "query": query,
                        "body": body_text,
                        "path_params": match_res.path_params,
                        "faker_locale": faker_locale,
                    },
                    outbound_policy=policy,
                )
                status_code = ex.status_code
            except TemplateRenderError as exc:
                status_code = 500
                rendered_body = json.dumps(
                    {"error": "template_render_error", "message": str(exc), "message_en": exc.message_en},
                    ensure_ascii=False,
                )

            merged_headers: dict[str, str] = {}
            for k, v in (state.snapshot.project.get("global_headers") or {}).items():
                merged_headers[str(k)] = str(v)
            for k, v in (ex.response_headers or {}).items():
                merged_headers[str(k)] = str(v)
            # Filter unsafe hop-by-hop headers
            safe_headers = {k: v for k, v in merged_headers.items() if k.lower() not in _HOP_BY_HOP}
            media_type = _media_type_for(ex.response_format, safe_headers)
            latency_ms = int((time.monotonic() - t0) * 1000)
            await _emit_log(
                method=request.method,
                path=raw_path,
                status_code=status_code,
                latency_ms=latency_ms,
                match_source="stub",
                matched_example_name=ex.name,
                req_headers=req_headers,
                req_body=body_text,
                resp_body=rendered_body,
            )
            return Response(content=rendered_body, status_code=status_code, headers=safe_headers, media_type=media_type)

        # Optional upstream proxy on miss
        proxy_cfg = state.snapshot.project.get("upstream_proxy") or {}
        if match_res.status == "not_found" and proxy_cfg.get("enabled") and proxy_cfg.get("target"):
            target_base = str(proxy_cfg["target"]).rstrip("/")
            target_url = f"{target_base}{sub_path}"
            if request.url.query:
                target_url = f"{target_url}?{request.url.query}"
            policy = outbound_policy_factory()
            try:
                policy.assert_url_allowed(target_url)
            except OutboundBlocked as exc:
                err_body = json.dumps({"error": exc.code, "message": str(exc), "message_en": exc.en}, ensure_ascii=False)
                latency_ms = int((time.monotonic() - t0) * 1000)
                await _emit_log(
                    method=request.method,
                    path=raw_path,
                    status_code=502,
                    latency_ms=latency_ms,
                    match_source="proxy",
                    matched_example_name="",
                    req_headers=req_headers,
                    req_body=body_text,
                    resp_body=err_body,
                )
                return Response(content=err_body, status_code=502, media_type="application/json")

            fwd_headers = {k: v for k, v in req_headers.items() if k.lower() not in _HOP_BY_HOP}
            try:
                async with httpx.AsyncClient(timeout=15.0, follow_redirects=False, trust_env=False) as client:
                    up_resp = await client.request(
                        request.method,
                        target_url,
                        headers=fwd_headers,
                        content=body_bytes,
                    )
            except httpx.HTTPError as exc:
                err_body = json.dumps({"error": "upstream_error", "message": str(exc)})
                latency_ms = int((time.monotonic() - t0) * 1000)
                await _emit_log(
                    method=request.method,
                    path=raw_path,
                    status_code=502,
                    latency_ms=latency_ms,
                    match_source="proxy",
                    matched_example_name="",
                    req_headers=req_headers,
                    req_body=body_text,
                    resp_body=err_body,
                )
                return Response(content=err_body, status_code=502, media_type="application/json")

            up_body = up_resp.text
            up_headers = {k: v for k, v in up_resp.headers.items() if k.lower() not in _HOP_BY_HOP}
            if proxy_cfg.get("record_on_miss") and up_resp.status_code < 500:
                ct = up_resp.headers.get("content-type", "")
                fmt = "json" if "json" in ct.lower() else "text"
                store.save_api_and_stub(
                    state.snapshot.root,
                    {"directory_path": "", "method": request.method, "path": sub_path, "match_type": "exact", "name": f"{request.method} {sub_path}"},
                    {"slug": "01-recorded", "name": "Recorded", "status_code": up_resp.status_code, "response_format": fmt, "is_recorded": True, "is_default": True},
                    up_body,
                )
                new_snap = store.load(state.snapshot.root)
                state.snapshot = new_snap
                state.api_specs = new_snap.to_api_specs()
                if on_recorded_stub:
                    on_recorded_stub(state.workspace_id, new_snap)

            latency_ms = int((time.monotonic() - t0) * 1000)
            await _emit_log(
                method=request.method,
                path=raw_path,
                status_code=up_resp.status_code,
                latency_ms=latency_ms,
                match_source="proxy",
                matched_example_name="",
                req_headers=req_headers,
                req_body=body_text,
                resp_body=up_body,
            )
            return Response(content=up_resp.content, status_code=up_resp.status_code, headers=up_headers)

        status_code = 406 if match_res.status == "not_matched" else 404
        miss_body = json.dumps({"error": match_res.status, "diagnostics": match_res.diagnostics or {}}, ensure_ascii=False)
        latency_ms = int((time.monotonic() - t0) * 1000)
        await _emit_log(
            method=request.method,
            path=raw_path,
            status_code=status_code,
            latency_ms=latency_ms,
            match_source="miss",
            matched_example_name="",
            req_headers=req_headers,
            req_body=body_text,
            resp_body=miss_body,
        )
        return Response(content=miss_body, status_code=status_code, media_type="application/json")

    return app
