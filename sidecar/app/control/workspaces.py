"""Workspace management and multi-port lifecycle routes."""

from __future__ import annotations

import pathlib
import re
import time
import urllib.parse
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Request

from app.control.state import SidecarContext
from app.runtime.manager import PortConflictError
from app.workspace.demo import ensure_demo_workspace

router = APIRouter(prefix="/api/control/workspaces", tags=["workspaces"])


def _ctx(request: Request) -> SidecarContext:
    return request.app.state.ctx


def _validate_port(raw_port: Any) -> int:
    if raw_port is None or isinstance(raw_port, bool):
        raise HTTPException(status_code=400, detail={"error": "invalid_port", "message": f"端口必须在 1~65535 之间：{raw_port}"})
    try:
        port = int(raw_port)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail={"error": "invalid_port", "message": f"端口必须是整数：{raw_port}"}) from exc
    if port < 1 or port > 65535:
        raise HTTPException(status_code=400, detail={"error": "invalid_port", "message": f"端口必须在 1~65535 之间：{port}"})
    return port


def _enrich_ws(ws: dict[str, Any], ctx: SidecarContext) -> dict[str, Any]:
    root = pathlib.Path(ws["folder_path"])
    snap = ctx.store.load(root) if root.exists() else None
    rt_status = ctx.runtime.get_status().get(ws["id"], {})
    eff_port = ws["local_port_override"] or (snap.project.get("default_port") if snap else None) or 9001
    eff_lan = (
        ws["lan_override"]
        if ws["lan_override"] is not None
        else (bool(snap.project.get("lan_enabled", False)) if snap else False)
    )
    return {
        **ws,
        "running": bool(rt_status.get("running", False)),
        "effective_port": int(rt_status.get("port") or eff_port),
        "effective_lan": bool(rt_status.get("lan_enabled", eff_lan)),
        "project": snap.project if snap else {},
        "parse_errors": [{"file_path": e.file_path, "error": e.error} for e in snap.parse_errors] if snap else [],
    }


@router.get("")
async def list_workspaces(request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    rows = await ctx.db.list_workspaces()
    return {"items": [_enrich_ws(r, ctx) for r in rows]}


@router.post("/init-demo")
async def init_demo_workspace(request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    existing = await ctx.db.list_workspaces()
    if existing:
        return {"items": [_enrich_ws(r, ctx) for r in existing], "created": False}
    demo_root = ensure_demo_workspace(ctx.data_dir / "workspaces")
    snap = ctx.store.load(demo_root)
    ws = await ctx.db.upsert_workspace(name=str(snap.project.get("name") or "Demo Orders"), folder_path=str(demo_root))
    await ctx.watcher.start_watching(ws["id"], demo_root, ctx.on_workspace_reloaded, initial_snapshot=snap)
    return {"items": [_enrich_ws(ws, ctx)], "created": True}


def _normalize_folder_path(raw: str) -> pathlib.Path:
    trimmed = raw.strip()
    if trimmed.startswith("file://"):
        parsed = urllib.parse.urlparse(trimmed)
        trimmed = urllib.parse.unquote(parsed.path)
    return pathlib.Path(trimmed).expanduser().resolve()


def _default_workspace_dir(ctx: SidecarContext, name: str) -> pathlib.Path:
    base = ctx.data_dir / "workspaces"
    slug = re.sub(r"[^a-z0-9_-]+", "-", name.lower()).strip("-") or f"ws-{int(time.time())}"
    candidate = base / slug
    idx = 2
    while candidate.exists() and any(candidate.iterdir()):
        candidate = base / f"{slug}-{idx}"
        idx += 1
    return candidate.resolve()


@router.post("/create")
async def create_workspace(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    name = str(body.get("name") or "").strip()
    raw_folder = str(body.get("folder_path") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail={"error": "invalid_input", "message": "工作区名称 name 不能为空"})
    raw_default_port = body.get("default_port") if "default_port" in body else 9001
    default_port = _validate_port(raw_default_port)
    root = _normalize_folder_path(raw_folder) if raw_folder else _default_workspace_dir(ctx, name)
    ctx.store.save_project(
        root,
        {
            "code": str(body.get("code") or root.name.lower()),
            "name": name,
            "description": str(body.get("description") or ""),
            "default_port": default_port,
            "base_path": str(body.get("base_path") or ""),
            "lan_enabled": bool(body.get("lan_enabled", False)),
        },
    )
    snap = ctx.store.load(root)
    ws = await ctx.db.upsert_workspace(name=name, folder_path=str(root))
    await ctx.watcher.start_watching(ws["id"], root, ctx.on_workspace_reloaded, initial_snapshot=snap)
    return _enrich_ws(ws, ctx)


@router.post("/open")
async def open_workspace(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    raw_folder = str(body.get("folder_path") or "").strip()
    if not raw_folder:
        raise HTTPException(status_code=400, detail={"error": "invalid_input", "message": "folder_path 不能为空"})
    root = _normalize_folder_path(raw_folder)
    if not root.exists() or not root.is_dir():
        raise HTTPException(status_code=404, detail={"error": "folder_not_found", "message": "目标目录不存在"})
    if not (root / "simmock.project.json").exists():
        ctx.store.save_project(root, {"name": root.name})
    snap = ctx.store.load(root)
    ws = await ctx.db.upsert_workspace(name=str(snap.project.get("name") or root.name), folder_path=str(root))
    await ctx.watcher.start_watching(ws["id"], root, ctx.on_workspace_reloaded, initial_snapshot=snap)
    return _enrich_ws(ws, ctx)


@router.put("/{workspace_id}/project")
async def update_project_meta(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    ws = await ctx.db.get_workspace(workspace_id)
    if ws is None:
        raise HTTPException(status_code=404, detail={"error": "workspace_not_found"})
    root = pathlib.Path(ws["folder_path"])
    snap = ctx.store.load(root)
    merged = {**snap.project, **body}
    proj_file = root / "simmock.project.json"
    ctx.watcher.mark_self_write(proj_file)
    ctx.store.save_project(root, merged)
    new_snap = ctx.store.load(root)
    ctx.watcher.update_known_snapshot(workspace_id, new_snap)
    await ctx.runtime.hot_reload(workspace_id, new_snap)
    if body.get("name"):
        ws = await ctx.db.upsert_workspace(name=str(body["name"]), folder_path=str(root))
    return _enrich_ws(ws, ctx)


@router.put("/{workspace_id}/port")
async def update_workspace_port(workspace_id: int, request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    ws = await ctx.db.get_workspace(workspace_id)
    if ws is None:
        raise HTTPException(status_code=404, detail={"error": "workspace_not_found"})
    port = _validate_port(body.get("port"))
    lan_enabled = body.get("lan_enabled")
    if lan_enabled is not None:
        lan_enabled = bool(lan_enabled)
    persist_to_project = bool(body.get("persist_to_project", False))

    if persist_to_project:
        root = pathlib.Path(ws["folder_path"])
        snap = ctx.store.load(root)
        proj = dict(snap.project)
        proj["default_port"] = port
        if lan_enabled is not None:
            proj["lan_enabled"] = lan_enabled
        ctx.watcher.mark_self_write(root / "simmock.project.json")
        ctx.store.save_project(root, proj)
        await ctx.db.set_port_override(workspace_id, port=None, lan_override=None)
    else:
        await ctx.db.set_port_override(workspace_id, port=port, lan_override=lan_enabled)

    ws_new = await ctx.db.get_workspace(workspace_id)
    assert ws_new is not None
    if workspace_id in ctx.runtime.get_status():
        root = pathlib.Path(ws_new["folder_path"])
        snap = ctx.store.load(root)
        eff_lan = bool(lan_enabled if lan_enabled is not None else snap.project.get("lan_enabled", False))
        try:
            await ctx.runtime.start_workspace(workspace_id, snapshot=snap, port=port, lan_enabled=eff_lan)
        except PortConflictError as exc:
            raise HTTPException(
                status_code=409,
                detail={"error": exc.code, "port": exc.port, "suggested_port": exc.suggested_port, "message": str(exc)},
            ) from exc
    return _enrich_ws(ws_new, ctx)


@router.post("/{workspace_id}/start")
async def start_workspace(workspace_id: int, request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    ws = await ctx.db.get_workspace(workspace_id)
    if ws is None:
        raise HTTPException(status_code=404, detail={"error": "workspace_not_found"})
    root = pathlib.Path(ws["folder_path"])
    snap = ctx.store.load(root)
    port = int(ws["local_port_override"] or snap.project.get("default_port") or 9001)
    lan = bool(ws["lan_override"] if ws["lan_override"] is not None else snap.project.get("lan_enabled", False))
    try:
        status = await ctx.runtime.start_workspace(workspace_id, snapshot=snap, port=port, lan_enabled=lan)
    except PortConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={"error": exc.code, "port": exc.port, "suggested_port": exc.suggested_port, "message": str(exc)},
        ) from exc
    await ctx.watcher.start_watching(workspace_id, root, ctx.on_workspace_reloaded, initial_snapshot=snap)
    return status


@router.post("/{workspace_id}/stop")
async def stop_workspace(workspace_id: int, request: Request) -> dict[str, Any]:
    ctx = _ctx(request)
    await ctx.runtime.stop_workspace(workspace_id)
    return {"workspace_id": workspace_id, "running": False}
