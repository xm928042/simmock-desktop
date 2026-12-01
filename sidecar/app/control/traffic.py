"""Live traffic SSE stream and historical request log routes."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from app.control.state import SidecarContext

router = APIRouter(prefix="/api/control", tags=["traffic"])


def _ctx(request: Request) -> SidecarContext:
    return request.app.state.ctx


@router.get("/traffic/stream")
async def stream_traffic(request: Request, ticket: str | None = None) -> StreamingResponse:
    ctx = _ctx(request)
    if not ctx.tickets.consume(ticket):
        raise HTTPException(
            status_code=401,
            detail={"error": "invalid_sse_ticket", "message": "SSE 一次性票据无效或已过期"},
        )

    async def _gen():
        yield "event: connected\ndata: {\"ok\": true}\n\n"
        sub = ctx.bus.subscribe()
        try:
            while True:
                try:
                    event = await asyncio.wait_for(sub.__anext__(), timeout=15.0)
                    ev_type = str(event.get("type") or "traffic")
                    yield f"event: {ev_type}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
                except StopAsyncIteration:
                    break
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                if await request.is_disconnected():
                    break
        finally:
            await sub.aclose()

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/logs")
async def query_logs(
    request: Request,
    workspace_id: int | None = None,
    match_source: str | None = None,
    method: str | None = None,
    path_contains: str | None = None,
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    ctx = _ctx(request)
    items, total = await ctx.db.query_request_logs(
        workspace_id=workspace_id,
        match_source=match_source,
        method=method,
        path_contains=path_contains,
        limit=min(max(1, limit), 500),
        offset=max(0, offset),
    )
    return {"items": items, "total": total}


@router.delete("/logs")
async def clear_logs(request: Request, workspace_id: int | None = None) -> dict[str, Any]:
    ctx = _ctx(request)
    await ctx.db.clear_request_logs(workspace_id=workspace_id)
    return {"cleared": True}
