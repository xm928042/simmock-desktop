"""Sidecar global runtime settings routes."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Request

from app.control.state import SidecarContext

router = APIRouter(prefix="/api/control/settings", tags=["settings"])


def _ctx(request: Request) -> SidecarContext:
    return request.app.state.ctx


@router.get("")
async def get_settings(request: Request) -> dict[str, Any]:
    s = _ctx(request).settings
    return {
        "outbound_denylist": s.outbound_denylist,
        "log_retention_days": s.log_retention_days,
        "log_max_rows": s.log_max_rows,
        "language": s.language,
    }


@router.put("")
async def update_settings(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ctx = _ctx(request)
    s = ctx.settings
    if "outbound_denylist" in body and isinstance(body["outbound_denylist"], list):
        s.outbound_denylist = [str(x).strip() for x in body["outbound_denylist"] if str(x).strip()]
        ctx.runtime.set_outbound_denylist(tuple(s.outbound_denylist))
    if "log_retention_days" in body and body["log_retention_days"] is not None:
        s.log_retention_days = max(1, int(body["log_retention_days"]))
    if "log_max_rows" in body and body["log_max_rows"] is not None:
        s.log_max_rows = max(100, int(body["log_max_rows"]))
    if "language" in body and body["language"] in ("zh-CN", "en-US"):
        s.language = str(body["language"])
    s.save(ctx.data_dir / "settings.json")
    return {
        "outbound_denylist": s.outbound_denylist,
        "log_retention_days": s.log_retention_days,
        "log_max_rows": s.log_max_rows,
        "language": s.language,
    }
