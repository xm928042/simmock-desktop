from __future__ import annotations

import asyncio

import pytest

from app.workspace.io import WorkspaceSnapshot, WorkspaceStore
from app.workspace.watcher import WorkspaceWatcher


@pytest.mark.asyncio
async def test_watcher_reloads_on_external_edit_and_suppresses_self_write(tmp_path):
    store = WorkspaceStore()
    root = tmp_path / "ws"
    store.save_project(root, {"code": "ws", "name": "WS"})
    api_path, tpl_path = store.save_api_and_stub(
        root,
        {"directory_path": "", "method": "GET", "path": "/ping", "name": "Ping"},
        {"slug": "01-default", "name": "ok", "status_code": 200, "is_default": True},
        '{"v": 1}',
    )

    reloads: list[WorkspaceSnapshot] = []
    event = asyncio.Event()

    async def on_reload(ws_id: int, snap: WorkspaceSnapshot) -> None:
        reloads.append(snap)
        event.set()

    watcher = WorkspaceWatcher(store=store, debounce_ms=150)
    await watcher.start_watching(1, root, on_reload)
    try:
        # Allow watchfiles observer to settle
        await asyncio.sleep(0.25)

        # 1. Self-write suppressed
        watcher.mark_self_write(tpl_path, ttl_ms=300)
        tpl_path.write_text('{"v": 2}\n', encoding="utf-8")
        await asyncio.sleep(0.5)
        assert len(reloads) == 0

        # 2. External write triggers reload within 1s
        tpl_path.write_text('{"v": 3}\n', encoding="utf-8")
        await asyncio.wait_for(event.wait(), timeout=2.5)
        assert len(reloads) == 1
        assert '"v": 3' in reloads[0].apis[0]["examples"][0]["response_body"]
    finally:
        await watcher.stop_all()
