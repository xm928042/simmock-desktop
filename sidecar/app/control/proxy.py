"""CORS-free proxy debugger, debug history, and one-click save-as-stub routes."""

from __future__ import annotations

import json
import pathlib
import time
from typing import Any

import httpx
from fastapi import APIRouter, Body, HTTPException, Request
from simmock_engine.outbound import DesktopOutboundPolicy, OutboundBlocked

from app.control.apis import _validate_slug
from app.control.state import SidecarContext
from app.workspace.naming import stub_file_slug

router = APIRouter(prefix="/api/control", tags=["proxy"])


def _ctx(request: Request) -> SidecarContext:
    return request.app.state.ctx


def _redact_secrets(text: str, secrets_values: tuple[str, ...]) -> str:
    out = text
    for val in secrets_values:
        if val and len(val) >= 3 and val in out:
            out = out.replace(val, "***REDACTED***")
    return out


@router.post("/proxy-send")
async def proxy_send(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    ws_id_raw = body.get("workspace_id")
    ws_id = int(ws_id_raw) if ws_id_raw is not None else None
    method = str(body.get("method") or "GET").strip().upper()
    raw_url = str(body.get("url") or "").strip()
    if not raw_url:
        raise HTTPException(status_code=400, detail={"error": "invalid_url", "message": "url 不能为空"})

    raw_headers = body.get("headers") or {}
    if not isinstance(raw_headers, dict):
        raise HTTPException(status_code=400, detail={"error": "invalid_headers", "message": "headers 必须是对象"})
    raw_body = body.get("body")
    raw_body_str = "" if raw_body is None else (raw_body if isinstance(raw_body, str) else json.dumps(raw_body, ensure_ascii=False))

    # Resolve environment plain variables first if workspace_id & env_id provided
    env_vars: dict[str, str] = {}
    env_id = str(body.get("env_id") or "")
    if ws_id is not None:
        ws = await ctx.db.get_workspace(ws_id)
        if ws is not None:
            snap = ctx.store.load(pathlib.Path(ws["folder_path"]))
            for env_item in snap.project.get("environments") or []:
                if isinstance(env_item, dict) and str(env_item.get("id") or "") == env_id:
                    env_vars = {str(k): str(v) for k, v in (env_item.get("variables") or {}).items()}
                    break

    def _resolve_all(txt: str) -> str:
        out = txt
        for k, v in env_vars.items():
            out = out.replace(f"${{env.{k}}}", v).replace(f"${{vars.{k}}}", v)
        return ctx.secrets.resolve_text(out, workspace_id=ws_id)

    eff_url = _resolve_all(raw_url)
    eff_headers = {str(k): _resolve_all(str(v)) for k, v in raw_headers.items()}
    eff_body = _resolve_all(raw_body_str)

    # Proxy-send intentionally allows calling own local Mock ports while still enforcing user denylist
    policy = DesktopOutboundPolicy(allow_private=True, denylist=tuple(ctx.settings.outbound_denylist))
    try:
        policy.assert_url_allowed(eff_url)
    except OutboundBlocked as exc:
        raise HTTPException(status_code=400, detail={"error": exc.code, "message": str(exc), "message_en": exc.en}) from exc

    t0 = time.monotonic()
    try:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=False, trust_env=False) as client:
            resp = await client.request(
                method,
                eff_url,
                headers=eff_headers,
                content=eff_body.encode("utf-8") if eff_body else None,
            )
    except httpx.HTTPError as exc:
        err_msg = _redact_secrets(str(exc), ctx.secrets.all_secret_values())
        raise HTTPException(status_code=502, detail={"error": "proxy_request_failed", "message": err_msg}) from exc

    latency_ms = int((time.monotonic() - t0) * 1000)
    resp_headers = {k: v for k, v in resp.headers.items()}
    result = {
        "status_code": resp.status_code,
        "headers": resp_headers,
        "body_text": resp.text,
        "latency_ms": latency_ms,
    }

    secret_vals = ctx.secrets.all_secret_values()
    redacted_resp = {
        "status_code": resp.status_code,
        "headers": {k: _redact_secrets(str(v), secret_vals) for k, v in resp_headers.items()},
        "body_text": _redact_secrets(resp.text[:16384], secret_vals),
        "latency_ms": latency_ms,
    }
    await ctx.db.save_debug_history(
        {
            "workspace_id": ws_id,
            "method": method,
            "url": raw_url,
            "headers_json": json.dumps(raw_headers, ensure_ascii=False),
            "body_text": raw_body_str,
            "env_id": env_id,
            "last_response_json": json.dumps(redacted_resp, ensure_ascii=False),
        }
    )
    return result


@router.get("/debug-history")
async def list_debug_history(request: Request, workspace_id: int | None = None, limit: int = 50) -> dict[str, Any]:
    ctx = _ctx(request)
    items = await ctx.db.list_debug_history(workspace_id=workspace_id, limit=min(max(1, limit), 200))
    return {"items": items}


@router.delete("/debug-history/{item_id}")
async def delete_debug_history(item_id: int, request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    await ctx.db.delete_debug_history(item_id)
    return {"deleted": True, "id": item_id}


@router.post("/workspaces/{workspace_id}/apis/{slug}/stubs/from-response")
async def save_stub_from_response(
    workspace_id: int,
    slug: str,
    request: Request,
    body: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    _validate_slug(slug, "api_slug")
    ctx = _ctx(request)
    ws = await ctx.db.get_workspace(workspace_id)
    if ws is None:
        raise HTTPException(status_code=404, detail={"error": "workspace_not_found"})
    root = pathlib.Path(ws["folder_path"])
    snap = ctx.store.load(root)
    target = next((a for a in snap.apis if a["slug"] == slug), None)
    if target is None:
        raise HTTPException(status_code=404, detail={"error": "api_not_found"})

    idx = len(target.get("examples") or []) + 1
    stub_name = str(body.get("name") or f"Captured {idx}")
    raw_slug = body.get("slug")
    if raw_slug is not None:
        s_slug = _validate_slug(str(raw_slug), "stub_slug")
    else:
        s_slug = stub_file_slug(stub_name, idx)
    tpl_raw = str(body.get("response_body") if body.get("response_body") is not None else "")
    stub_meta = {
        "slug": s_slug,
        "name": stub_name,
        "status_code": int(body.get("status_code") or 200),
        "response_headers": dict(body.get("response_headers") or {}),
        "response_format": str(body.get("response_format") or "json"),
        "is_default": bool(body.get("is_default", False)),
        "is_recorded": True,
        "sort_order": idx - 1,
    }
    api_path, tpl_path = ctx.store.save_api_and_stub(root, target, stub_meta, tpl_raw)
    ctx.watcher.mark_self_write(api_path)
    ctx.watcher.mark_self_write(tpl_path)
    ctx.watcher.mark_self_write(tpl_path.parent / f"{s_slug}.meta.json")
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    updated_api = next((a for a in new_snap.apis if a["slug"] == slug), target)
    return next((e for e in updated_api.get("examples", []) if e["slug"] == s_slug), stub_meta)
