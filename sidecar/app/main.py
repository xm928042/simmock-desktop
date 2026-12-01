"""Sidecar FastAPI Control API entrypoint and stdin EOF watchdog."""

from __future__ import annotations

import argparse
import asyncio
import os
import pathlib
import sys
import threading
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

import uvicorn
from fastapi import Body, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.control import apis as apis_router
from app.control import port_io as port_io_router
from app.control import proxy as proxy_router
from app.control import settings as settings_router
from app.control import traffic as traffic_router
from app.control import workspaces as workspaces_router
from app.control.secrets_mem import MemorySecretStore
from app.control.security import SseTicketStore, install_security_middleware
from app.control.state import SidecarContext, SidecarSettings
from app.runtime.manager import RuntimeManager
from app.storage.runtime_db import RuntimeDB
from app.traffic.bus import TrafficBus
from app.workspace.io import WorkspaceStore
from app.workspace.watcher import WorkspaceWatcher


def create_control_app(
    *,
    data_dir: pathlib.Path,
    control_token: str,
) -> FastAPI:
    """Build the Control API FastAPI application."""
    resolved_dir = pathlib.Path(data_dir).resolve()
    db = RuntimeDB(resolved_dir / "runtime.db")
    store = WorkspaceStore()
    bus = TrafficBus()
    watcher = WorkspaceWatcher(store=store)
    runtime = RuntimeManager(db=db, bus=bus, store=store)
    secrets_store = MemorySecretStore()
    tickets = SseTicketStore()
    settings = SidecarSettings.load(resolved_dir / "settings.json")
    runtime.set_outbound_denylist(tuple(settings.outbound_denylist))

    ctx = SidecarContext(
        data_dir=resolved_dir,
        db=db,
        store=store,
        watcher=watcher,
        runtime=runtime,
        bus=bus,
        secrets=secrets_store,
        tickets=tickets,
        settings=settings,
    )

    @asynccontextmanager
    async def _lifespan(app_instance: FastAPI) -> AsyncIterator[None]:
        await db.init()
        app_instance.state.ctx = ctx
        yield
        await watcher.stop_all()
        await runtime.stop_all()

    app = FastAPI(title="SimMock Desktop Sidecar", docs_url=None, redoc_url=None, openapi_url=None, lifespan=_lifespan)
    app.state.ctx = ctx
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        ],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    install_security_middleware(app, control_token=control_token)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "pid": os.getpid()}

    @app.put("/internal/secrets")
    async def sync_secrets(payload: dict[str, dict[str, str]] = Body(...)) -> dict[str, Any]:
        ctx.secrets.replace_all(payload)
        return {"ok": True, "scopes": len(payload)}

    @app.post("/api/control/sse-ticket")
    async def issue_sse_ticket() -> dict[str, str]:
        return {"ticket": ctx.tickets.issue()}

    app.include_router(workspaces_router.router)
    app.include_router(apis_router.router)
    app.include_router(port_io_router.router)
    app.include_router(proxy_router.router)
    app.include_router(traffic_router.router)
    app.include_router(settings_router.router)

    return app


def start_stdin_watchdog(
    loop: asyncio.AbstractEventLoop,
    on_eof: Callable[[], Awaitable[None]],
) -> threading.Thread:
    """Monitor parent stdin pipe; on EOF, schedule graceful sidecar shutdown."""

    def _watch() -> None:
        try:
            while True:
                chunk = sys.stdin.buffer.read(1)
                if not chunk:
                    break
        except Exception:
            pass
        asyncio.run_coroutine_threadsafe(on_eof(), loop)

    t = threading.Thread(target=_watch, name="stdin-eof-watchdog", daemon=True)
    t.start()
    return t


async def _serve(control_port: int, data_dir: pathlib.Path, token: str) -> None:
    app = create_control_app(data_dir=data_dir, control_token=token)
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=control_port,
        log_level="warning",
        access_log=False,
    )
    server = uvicorn.Server(config)
    loop = asyncio.get_running_loop()

    async def _shutdown_on_eof() -> None:
        ctx: SidecarContext = app.state.ctx
        await ctx.watcher.stop_all()
        await ctx.runtime.stop_all()
        server.should_exit = True

    start_stdin_watchdog(loop, _shutdown_on_eof)
    await server.serve()


def create_dev_app() -> FastAPI:
    """Factory for `uvicorn app.main:create_dev_app --factory --reload` local dev mode."""
    data_dir_raw = os.environ.get("SIMMOCK_DATA_DIR", "").strip()
    token = os.environ.get("SIMMOCK_SIDECAR_TOKEN", "").strip()
    if not data_dir_raw:
        raise RuntimeError("Missing SIMMOCK_DATA_DIR for dev reload app")
    if not token:
        raise RuntimeError("Missing SIMMOCK_SIDECAR_TOKEN for dev reload app")
    return create_control_app(data_dir=pathlib.Path(data_dir_raw), control_token=token)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="SimMock Desktop Sidecar")
    parser.add_argument("--control-port", type=int, required=True)
    parser.add_argument("--data-dir", type=pathlib.Path, required=True)
    args = parser.parse_args(argv)

    token = os.environ.get("SIMMOCK_SIDECAR_TOKEN", "").strip()
    if not token:
        token = sys.stdin.readline().strip()
    if not token:
        raise SystemExit("Missing X-Sidecar-Token")

    asyncio.run(_serve(args.control_port, args.data_dir, token))


if __name__ == "__main__":
    main()
