"""Workspace directory tree, API, and Stub CRUD routes."""

from __future__ import annotations

import pathlib
import re
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Request

from app.control.state import SidecarContext
from app.workspace.naming import api_file_slug, safe_dir_relpath, stub_file_slug

router = APIRouter(prefix="/api/control/workspaces/{workspace_id}", tags=["apis"])
_SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,96}$")


def _ctx(request: Request) -> SidecarContext:
    return request.app.state.ctx


def _validate_slug(slug: str, kind: str = "slug") -> str:
    if not _SAFE_SLUG_RE.fullmatch(slug):
        raise HTTPException(
            status_code=400,
            detail={"error": "invalid_slug", "message": f"非法的 {kind}：{slug}"},
        )
    return slug


async def _get_ws_root(ctx: SidecarContext, workspace_id: int) -> pathlib.Path:
    ws = await ctx.db.get_workspace(workspace_id)
    if ws is None:
        raise HTTPException(status_code=404, detail={"error": "workspace_not_found"})
    return pathlib.Path(ws["folder_path"])


@router.get("/tree")
async def get_workspace_tree(workspace_id: int, request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _get_ws_root(ctx, workspace_id)
    snap = ctx.store.load(root)
    return {
        "project": snap.project,
        "directories": snap.directories,
        "apis": snap.apis,
        "parse_errors": [{"file_path": e.file_path, "error": e.error} for e in snap.parse_errors],
    }


@router.post("/apis")
async def create_api(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    root = await _get_ws_root(ctx, workspace_id)
    method = str(body.get("method") or "GET").strip().upper()
    path = str(body.get("path") or "/").strip()
    if not path.startswith("/"):
        path = "/" + path
    snap = ctx.store.load(root)
    existing_slugs = {str(a.get("slug") or "") for a in snap.apis}
    slug = api_file_slug(method, path, existing_slugs)
    api_payload = {
        "slug": slug,
        "directory_path": str(body.get("directory_path") or ""),
        "method": method,
        "path": path,
        "match_type": str(body.get("match_type") or "exact"),
        "priority": int(body.get("priority") or 0),
        "name": str(body.get("name") or f"{method} {path}"),
        "description": str(body.get("description") or ""),
        "sort_order": int(body.get("sort_order") or len(snap.apis)),
        "assertions": list(body.get("assertions") or []),
    }
    stub_meta = dict(body.get("default_stub") or {"slug": "01-default", "name": "default", "status_code": 200, "response_format": "json", "is_default": True})
    tpl_raw = str(stub_meta.pop("response_body", body.get("response_body", "{}")))

    api_dir = root / safe_dir_relpath(api_payload["directory_path"])
    ctx.watcher.mark_self_write(api_dir / f"{slug}.api.json")
    ctx.watcher.mark_self_write(api_dir / f"{slug}.stubs" / f"{stub_meta.get('slug', '01-default')}.meta.json")
    api_path, tpl_path = ctx.store.save_api_and_stub(root, api_payload, stub_meta, tpl_raw)
    ctx.watcher.mark_self_write(api_path)
    ctx.watcher.mark_self_write(tpl_path)

    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    created_api = next((a for a in new_snap.apis if a["slug"] == slug), api_payload)
    return created_api


@router.put("/apis/{slug}")
async def update_api(workspace_id: int, slug: str, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    _validate_slug(slug, "api_slug")
    ctx = _ctx(request)
    root = await _get_ws_root(ctx, workspace_id)
    snap = ctx.store.load(root)
    target = next((a for a in snap.apis if a["slug"] == slug), None)
    if target is None:
        raise HTTPException(status_code=404, detail={"error": "api_not_found"})

    merged = {**target, **body, "slug": slug}
    old_dir = str(target.get("directory_path") or "")
    new_dir = str(merged.get("directory_path") or "")
    if old_dir != new_dir:
        # Move clean by recreating under new dir and removing old files
        examples = target.get("examples") or [{"slug": "01-default", "name": "default", "is_default": True, "response_body": "{}"}]
        ctx.store.delete_api(root, slug)
        for idx, ex in enumerate(examples, start=1):
            ex_slug = str(ex.get("slug") or stub_file_slug(str(ex.get("name") or "stub"), idx))
            ctx.store.save_api_and_stub(root, merged, {**ex, "slug": ex_slug}, str(ex.get("response_body") or ""))
    else:
        examples = target.get("examples") or []
        if examples:
            ex0 = examples[0]
            api_path, tpl_path = ctx.store.save_api_and_stub(root, merged, ex0, str(ex0.get("response_body") or ""))
            ctx.watcher.mark_self_write(api_path)
            ctx.watcher.mark_self_write(tpl_path)
        else:
            api_path, tpl_path = ctx.store.save_api_and_stub(root, merged, None, None)
            ctx.watcher.mark_self_write(api_path)
            ctx.watcher.mark_self_write(tpl_path)

    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    return next((a for a in new_snap.apis if a["slug"] == slug), merged)


@router.delete("/apis/{slug}")
async def delete_api(workspace_id: int, slug: str, request: Request) -> dict[str, Any]:
    _validate_slug(slug, "api_slug")
    ctx = _ctx(request)
    root = await _get_ws_root(ctx, workspace_id)
    deleted = ctx.store.delete_api(root, slug)
    if not deleted:
        raise HTTPException(status_code=404, detail={"error": "api_not_found"})
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    return {"deleted": True, "slug": slug}


@router.put("/apis/{slug}/stubs/{stub_slug}")
async def upsert_stub(
    workspace_id: int,
    slug: str,
    stub_slug: str,
    request: Request,
    body: dict[str, Any] = Body(...),
) -> dict[str, Any]:
    _validate_slug(slug, "api_slug")
    _validate_slug(stub_slug, "stub_slug")
    ctx = _ctx(request)
    root = await _get_ws_root(ctx, workspace_id)
    snap = ctx.store.load(root)
    target = next((a for a in snap.apis if a["slug"] == slug), None)
    if target is None:
        raise HTTPException(status_code=404, detail={"error": "api_not_found"})

    tpl_raw = str(body.get("response_body") if body.get("response_body") is not None else "{}")
    stub_meta = {**body, "slug": stub_slug}
    api_path, tpl_path = ctx.store.save_api_and_stub(root, target, stub_meta, tpl_raw)
    ctx.watcher.mark_self_write(api_path)
    ctx.watcher.mark_self_write(tpl_path)
    ctx.watcher.mark_self_write(tpl_path.parent / f"{stub_slug}.meta.json")

    await ctx.db.save_example_version(
        workspace_id=workspace_id,
        api_key=f"{target['method']}:{target['path']}",
        stub_slug=stub_slug,
        content_snapshot=tpl_raw,
    )

    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    updated_api = next((a for a in new_snap.apis if a["slug"] == slug), target)
    return next((e for e in updated_api.get("examples", []) if e["slug"] == stub_slug), stub_meta)


@router.delete("/apis/{slug}/stubs/{stub_slug}")
async def delete_stub(workspace_id: int, slug: str, stub_slug: str, request: Request) -> dict[str, Any]:
    _validate_slug(slug, "api_slug")
    _validate_slug(stub_slug, "stub_slug")
    ctx = _ctx(request)
    root = await _get_ws_root(ctx, workspace_id)
    snap = ctx.store.load(root)
    target = next((a for a in snap.apis if a["slug"] == slug), None)
    if target is None:
        raise HTTPException(status_code=404, detail={"error": "api_not_found"})
    api_dir = root / safe_dir_relpath(str(target.get("directory_path") or ""))
    stubs_dir = api_dir / f"{slug}.stubs"
    meta_file = stubs_dir / f"{stub_slug}.meta.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail={"error": "stub_not_found"})
    meta_file.unlink(missing_ok=True)
    for ext in (".template.json", ".template.txt", ".template.xml", ".template.html"):
        (stubs_dir / f"{stub_slug}{ext}").unlink(missing_ok=True)
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    return {"deleted": True, "stub_slug": stub_slug}
