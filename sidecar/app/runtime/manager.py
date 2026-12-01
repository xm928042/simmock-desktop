"""Single-process multi-port Mock server lifecycle manager."""

from __future__ import annotations

import asyncio
import socket
from dataclasses import dataclass
from typing import Any

import uvicorn
from simmock_engine.outbound import DesktopOutboundPolicy

from app.runtime.mock_app import WorkspaceRuntimeState, build_workspace_mock_app
from app.storage.runtime_db import RuntimeDB
from app.traffic.bus import TrafficBus
from app.workspace.io import WorkspaceSnapshot, WorkspaceStore


class PortConflictError(RuntimeError):
    """Raised when a workspace target port is already occupied."""

    def __init__(self, port: int, suggested_port: int) -> None:
        super().__init__(f"Port {port} is already in use; suggested available port: {suggested_port}")
        self.code = "PORT_IN_USE"
        self.port = port
        self.suggested_port = suggested_port


def _find_free_port(preferred_start: int = 9001) -> int:
    for candidate in range(max(1024, preferred_start), max(1024, preferred_start) + 100):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", candidate))
                return candidate
            except OSError:
                continue
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _is_port_bindable(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


@dataclass
class _RunningServer:
    state: WorkspaceRuntimeState
    server: uvicorn.Server
    task: asyncio.Task[None]


class RuntimeManager:
    """Manages per-workspace uvicorn Mock servers on a single asyncio event loop."""

    def __init__(
        self,
        *,
        db: RuntimeDB,
        bus: TrafficBus,
        store: WorkspaceStore,
    ) -> None:
        self.db = db
        self.bus = bus
        self.store = store
        self._servers: dict[int, _RunningServer] = {}
        self._locks: dict[int, asyncio.Lock] = {}
        self._outbound_denylist: tuple[str, ...] = ()

    def set_outbound_denylist(self, denylist: tuple[str, ...]) -> None:
        self._outbound_denylist = tuple(denylist)

    def _lock_for(self, workspace_id: int) -> asyncio.Lock:
        if workspace_id not in self._locks:
            self._locks[workspace_id] = asyncio.Lock()
        return self._locks[workspace_id]

    def get_active_ports(self) -> set[int]:
        return {entry.state.port for entry in self._servers.values()}

    def get_status(self) -> dict[int, dict[str, Any]]:
        return {
            ws_id: {
                "running": True,
                "port": entry.state.port,
                "lan_enabled": entry.state.lan_enabled,
            }
            for ws_id, entry in self._servers.items()
        }

    def _make_outbound_policy(self) -> DesktopOutboundPolicy:
        return DesktopOutboundPolicy(
            allow_private=True,
            denylist=self._outbound_denylist,
            self_ports_provider=self.get_active_ports,
        )

    async def start_workspace(
        self,
        workspace_id: int,
        *,
        snapshot: WorkspaceSnapshot,
        port: int,
        lan_enabled: bool = False,
    ) -> dict[str, Any]:
        async with self._lock_for(workspace_id):
            existing = self._servers.get(workspace_id)
            if existing is not None:
                if existing.state.port == port and existing.state.lan_enabled == lan_enabled:
                    await self.hot_reload(workspace_id, snapshot)
                    return {"workspace_id": workspace_id, "port": port, "lan_enabled": lan_enabled, "running": True}
                await self._stop_unlocked(workspace_id)

            # Check conflict against other running workspaces or external processes
            if port in self.get_active_ports():
                raise PortConflictError(port, _find_free_port(port + 1))

            host = "0.0.0.0" if lan_enabled else "127.0.0.1"
            if not _is_port_bindable(host, port):
                raise PortConflictError(port, _find_free_port(port + 1))

            state = WorkspaceRuntimeState(
                workspace_id=workspace_id,
                port=port,
                lan_enabled=lan_enabled,
                snapshot=snapshot,
                api_specs=snapshot.to_api_specs(),
            )
            asgi_app = build_workspace_mock_app(
                state,
                db=self.db,
                bus=self.bus,
                store=self.store,
                outbound_policy_factory=self._make_outbound_policy,
            )
            config = uvicorn.Config(
                asgi_app,
                host=host,
                port=port,
                log_level="warning",
                access_log=False,
            )
            server = uvicorn.Server(config)
            server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
            task = asyncio.create_task(server.serve(), name=f"mock-ws-{workspace_id}")

            for _ in range(150):
                if server.started:
                    break
                if task.done():
                    exc = task.exception()
                    raise PortConflictError(port, _find_free_port(port + 1)) from exc
                await asyncio.sleep(0.02)

            if not server.started:
                server.should_exit = True
                await asyncio.sleep(0.05)
                raise PortConflictError(port, _find_free_port(port + 1))

            self._servers[workspace_id] = _RunningServer(state=state, server=server, task=task)
            return {"workspace_id": workspace_id, "port": port, "lan_enabled": lan_enabled, "running": True}

    async def _stop_unlocked(self, workspace_id: int) -> None:
        entry = self._servers.pop(workspace_id, None)
        if entry is None:
            return
        entry.server.should_exit = True
        try:
            await asyncio.wait_for(entry.task, timeout=2.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            entry.task.cancel()

    async def stop_workspace(self, workspace_id: int) -> None:
        async with self._lock_for(workspace_id):
            await self._stop_unlocked(workspace_id)

    async def hot_reload(self, workspace_id: int, snapshot: WorkspaceSnapshot) -> None:
        entry = self._servers.get(workspace_id)
        if entry is not None:
            entry.state.snapshot = snapshot
            entry.state.api_specs = snapshot.to_api_specs()

    async def stop_all(self) -> None:
        for ws_id in list(self._servers.keys()):
            await self.stop_workspace(ws_id)
