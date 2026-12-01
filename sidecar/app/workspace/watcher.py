"""Debounced workspace file watcher with self-write and unchanged-state suppression."""

from __future__ import annotations

import asyncio
import hashlib
import json
import pathlib
import time
from collections.abc import Awaitable, Callable

from watchfiles import Change, awatch

from app.workspace.io import WorkspaceSnapshot, WorkspaceStore

ReloadCallback = Callable[[int, WorkspaceSnapshot], Awaitable[None]]


def _is_ignored_path(path_str: str) -> bool:
    p = pathlib.Path(path_str)
    if ".git" in p.parts or ".DS_Store" in p.parts:
        return True
    if p.name.startswith(".simmock_tmp_"):
        return True
    return False


def _snapshot_digest(snap: WorkspaceSnapshot) -> str:
    payload = {
        "project": snap.project,
        "directories": snap.directories,
        "apis": snap.apis,
        "errors": [(e.file_path, e.error) for e in snap.parse_errors],
    }
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


class WorkspaceWatcher:
    """Watches opened Git workspace folders and triggers debounced hot reloads."""

    def __init__(self, *, store: WorkspaceStore, debounce_ms: int = 150) -> None:
        self.store = store
        self.debounce_ms = debounce_ms
        self._self_writes: dict[pathlib.Path, float] = {}
        self._last_digests: dict[int, str] = {}
        self._tasks: dict[int, tuple[asyncio.Event, asyncio.Task[None]]] = {}

    def mark_self_write(self, file_path: pathlib.Path | str, ttl_ms: int = 350) -> None:
        norm = pathlib.Path(file_path).resolve()
        self._self_writes[norm] = time.monotonic() + (ttl_ms / 1000.0)

    def update_known_snapshot(self, workspace_id: int, snapshot: WorkspaceSnapshot) -> None:
        self._last_digests[workspace_id] = _snapshot_digest(snapshot)

    def _is_self_write(self, path_str: str) -> bool:
        now = time.monotonic()
        expired = [k for k, exp in self._self_writes.items() if exp <= now]
        for k in expired:
            self._self_writes.pop(k, None)
        norm = pathlib.Path(path_str).resolve()
        exp = self._self_writes.get(norm)
        return exp is not None and exp > now

    async def start_watching(
        self,
        workspace_id: int,
        root: pathlib.Path,
        on_reload: ReloadCallback,
        *,
        initial_snapshot: WorkspaceSnapshot | None = None,
    ) -> None:
        await self.stop_watching(workspace_id)
        stop_event = asyncio.Event()
        resolved_root = pathlib.Path(root).resolve()
        snap0 = initial_snapshot if initial_snapshot is not None else self.store.load(resolved_root)
        self._last_digests[workspace_id] = _snapshot_digest(snap0)

        async def _runner() -> None:
            def _filter(_change: Change, p: str) -> bool:
                return not _is_ignored_path(p)

            async for changes in awatch(
                resolved_root,
                debounce=self.debounce_ms,
                stop_event=stop_event,
                watch_filter=_filter,
            ):
                changed_paths = [p for _chg, p in changes]
                if not changed_paths:
                    continue
                if all(self._is_self_write(p) for p in changed_paths):
                    snapshot = self.store.load(resolved_root)
                    self._last_digests[workspace_id] = _snapshot_digest(snapshot)
                    continue
                snapshot = self.store.load(resolved_root)
                digest = _snapshot_digest(snapshot)
                if digest == self._last_digests.get(workspace_id):
                    continue
                self._last_digests[workspace_id] = digest
                await on_reload(workspace_id, snapshot)

        task = asyncio.create_task(_runner(), name=f"watcher-{workspace_id}")
        self._tasks[workspace_id] = (stop_event, task)

    async def stop_watching(self, workspace_id: int) -> None:
        entry = self._tasks.pop(workspace_id, None)
        if entry is None:
            return
        stop_event, task = entry
        stop_event.set()
        try:
            await asyncio.wait_for(task, timeout=2.0)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            task.cancel()

    async def stop_all(self) -> None:
        ids = list(self._tasks.keys())
        for ws_id in ids:
            await self.stop_watching(ws_id)
