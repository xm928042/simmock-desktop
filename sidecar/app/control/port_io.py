"""Import & export Control API routes (cURL, HAR, OpenAPI 3, SimMock v2)."""

from __future__ import annotations

import pathlib
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Request
from simmock_engine.bilingual import BilingualError
from simmock_engine.importers import export_openapi, import_har, import_openapi, parse_curl

from app.control.state import SidecarContext
from app.workspace.naming import api_file_slug

router = APIRouter(prefix="/api/control/workspaces/{workspace_id}", tags=["port_io"])


def _ctx(request: Request) -> SidecarContext:
    return request.app.state.ctx


async def _ws_root(ctx: SidecarContext, workspace_id: int) -> pathlib.Path:
    ws = await ctx.db.get_workspace(workspace_id)
    if ws is None:
        raise HTTPException(status_code=404, detail={"error": "workspace_not_found"})
    return pathlib.Path(ws["folder_path"])


@router.post("/import/curl")
async def import_curl_route(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _ws_root(ctx, workspace_id)
    cmd = str(body.get("command") or "")
    try:
        parsed = parse_curl(cmd)
    except BilingualError as exc:
        raise HTTPException(status_code=400, detail={"error": exc.key, "message": str(exc), "message_en": exc.en}) from exc

    created_slug: str | None = None
    if body.get("create_api", True):
        snap = ctx.store.load(root)
        existing_slugs = {str(a.get("slug") or "") for a in snap.apis}
        slug = api_file_slug(parsed.method, parsed.path, existing_slugs)
        api_path, tpl_path = ctx.store.save_api_and_stub(
            root,
            {
                "slug": slug,
                "directory_path": str(body.get("directory_path") or ""),
                "method": parsed.method,
                "path": parsed.path,
                "match_type": "exact",
                "name": f"{parsed.method} {parsed.path}",
            },
            {"slug": "01-default", "name": "default", "status_code": 200, "response_format": "json", "is_default": True},
            '{"ok": true}',
        )
        ctx.watcher.mark_self_write(api_path)
        ctx.watcher.mark_self_write(tpl_path)
        new_snap = ctx.store.load(root)
        ctx.watcher.update_known_snapshot(workspace_id, new_snap)
        await ctx.runtime.hot_reload(workspace_id, new_snap)
        created_slug = slug

    return {"parsed": asdict(parsed), "created_slug": created_slug}


@router.post("/import/har")
async def import_har_route(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _ws_root(ctx, workspace_id)
    har_data = body.get("har") if isinstance(body.get("har"), dict) else body
    strategy = str(body.get("conflict_strategy") or "rename")
    try:
        normalized = import_har(har_data)
        summary = ctx.store.import_from_v2_payload(root, normalized, conflict_strategy=strategy)
    except BilingualError as exc:
        raise HTTPException(status_code=400, detail={"error": exc.key, "message": str(exc), "message_en": exc.en}) from exc
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    return {**summary, "skipped_static": normalized.get("skipped_static", 0)}


@router.post("/import/openapi")
async def import_openapi_route(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _ws_root(ctx, workspace_id)
    spec = body.get("spec")
    strategy = str(body.get("conflict_strategy") or "rename")
    try:
        normalized = import_openapi(spec if spec is not None else body)
        summary = ctx.store.import_from_v2_payload(root, normalized, conflict_strategy=strategy)
    except BilingualError as exc:
        raise HTTPException(status_code=400, detail={"error": exc.key, "message": str(exc), "message_en": exc.en}) from exc
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    return summary


@router.post("/import/simmock")
async def import_simmock_route(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _ws_root(ctx, workspace_id)
    payload = body.get("data") or body.get("bundle") or body
    if not isinstance(payload, dict):
        payload = body
    strategy = str(body.get("conflict_strategy") or "rename")
    try:
        summary = ctx.store.import_from_v2_payload(root, payload, conflict_strategy=strategy)
    except BilingualError as exc:
        raise HTTPException(status_code=400, detail={"error": exc.key, "message": str(exc), "message_en": exc.en}) from exc
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    return summary


@router.get("/export/simmock")
async def export_simmock_route(workspace_id: int, request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _ws_root(ctx, workspace_id)
    return ctx.store.to_server_v2_payload(root)


@router.get("/export/openapi")
async def export_openapi_route(workspace_id: int, request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _ws_root(ctx, workspace_id)
    snap = ctx.store.load(root)
    return export_openapi(snap.project, snap.apis)
