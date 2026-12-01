from __future__ import annotations

import asyncio
import json
import socket

import httpx
import pytest
from fastapi import FastAPI
import uvicorn

from app.runtime.manager import PortConflictError, RuntimeManager
from app.storage.runtime_db import RuntimeDB
from app.traffic.bus import TrafficBus
from app.workspace.io import WorkspaceStore


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.mark.asyncio
async def test_multi_port_mock_base_path_hot_reload_and_traffic_logging(tmp_path):
    db = RuntimeDB(tmp_path / "runtime.db")
    await db.init()
    bus = TrafficBus()
    store = WorkspaceStore()
    mgr = RuntimeManager(db=db, bus=bus, store=store)

    ws1_dir = tmp_path / "ws1"
    ws2_dir = tmp_path / "ws2"
    store.save_project(ws1_dir, {"code": "orders", "name": "Orders", "base_path": ""})
    store.save_api_and_stub(
        ws1_dir,
        {"directory_path": "", "method": "GET", "path": "/orders/{id}", "match_type": "template", "name": "Order"},
        {"slug": "01-def", "name": "default", "status_code": 200, "is_default": True},
        '{"id": "${path.id}", "src": "ws1"}',
    )

    store.save_project(ws2_dir, {"code": "pay", "name": "Pay", "base_path": "/api"})
    store.save_api_and_stub(
        ws2_dir,
        {"directory_path": "", "method": "GET", "path": "/pay", "match_type": "exact", "name": "Pay"},
        {"slug": "01-def", "name": "default", "status_code": 200, "is_default": True},
        '{"paid": true}',
    )

    w1 = await db.upsert_workspace(name="Orders", folder_path=str(ws1_dir))
    w2 = await db.upsert_workspace(name="Pay", folder_path=str(ws2_dir))
    p1, p2 = _free_port(), _free_port()

    events: list[dict] = []

    async def _collect():
        async for ev in bus.subscribe():
            events.append(ev)
            if len(events) >= 2:
                break

    sub_task = asyncio.create_task(_collect())
    await asyncio.sleep(0.05)

    try:
        await mgr.start_workspace(w1["id"], snapshot=store.load(ws1_dir), port=p1)
        await mgr.start_workspace(w2["id"], snapshot=store.load(ws2_dir), port=p2)
        assert mgr.get_active_ports() == {p1, p2}

        async with httpx.AsyncClient() as client:
            r1 = await client.get(f"http://127.0.0.1:{p1}/orders/42")
            assert r1.status_code == 200
            assert r1.json() == {"id": "42", "src": "ws1"}

            r2 = await client.get(f"http://127.0.0.1:{p2}/api/pay")
            assert r2.status_code == 200
            assert r2.json() == {"paid": True}

            # Hot reload ws1 without restarting port
            store.save_api_and_stub(
                ws1_dir,
                {"directory_path": "", "method": "GET", "path": "/orders/{id}", "match_type": "template", "name": "Order"},
                {"slug": "01-def", "name": "default", "status_code": 200, "is_default": True},
                '{"id": "${path.id}", "src": "ws1-reloaded"}',
            )
            await mgr.hot_reload(w1["id"], store.load(ws1_dir))
            r1_new = await client.get(f"http://127.0.0.1:{p1}/orders/99")
            assert r1_new.json() == {"id": "99", "src": "ws1-reloaded"}

        await asyncio.wait_for(sub_task, timeout=2.0)
        assert len(events) >= 2
        logs, total = await db.query_request_logs(workspace_id=w1["id"])
        assert total == 2
        assert logs[0]["match_source"] == "stub"
    finally:
        sub_task.cancel()
        await mgr.stop_all()
        assert mgr.get_active_ports() == set()


@pytest.mark.asyncio
async def test_port_conflict_returns_structured_error_and_suggestion(tmp_path):
    db = RuntimeDB(tmp_path / "runtime.db")
    await db.init()
    mgr = RuntimeManager(db=db, bus=TrafficBus(), store=WorkspaceStore())
    ws_dir = tmp_path / "ws"
    WorkspaceStore().save_project(ws_dir, {"code": "c", "name": "C"})
    w = await db.upsert_workspace(name="C", folder_path=str(ws_dir))

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    occupied = int(sock.getsockname()[1])

    try:
        with pytest.raises(PortConflictError) as exc:
            await mgr.start_workspace(w["id"], snapshot=WorkspaceStore().load(ws_dir), port=occupied)
        assert exc.value.code == "PORT_IN_USE"
        assert exc.value.suggested_port != occupied
        assert exc.value.suggested_port > 0
    finally:
        sock.close()
        await mgr.stop_all()


@pytest.mark.asyncio
async def test_upstream_proxy_on_miss_and_self_loop_guard(tmp_path):
    # Spin up a tiny real upstream FastAPI server
    upstream_app = FastAPI()

    @upstream_app.get("/hello")
    async def hello():
        return {"from": "real-upstream"}

    up_port = _free_port()
    up_server = uvicorn.Server(uvicorn.Config(upstream_app, host="127.0.0.1", port=up_port, log_level="warning"))
    up_server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    up_task = asyncio.create_task(up_server.serve())
    while not up_server.started:
        await asyncio.sleep(0.02)

    db = RuntimeDB(tmp_path / "runtime.db")
    await db.init()
    store = WorkspaceStore()
    mgr = RuntimeManager(db=db, bus=TrafficBus(), store=store)

    ws_dir = tmp_path / "proxy_ws"
    store.save_project(
        ws_dir,
        {
            "code": "px",
            "name": "ProxyWS",
            "upstream_proxy": {"enabled": True, "target": f"http://127.0.0.1:{up_port}", "record_on_miss": True},
        },
    )
    w = await db.upsert_workspace(name="ProxyWS", folder_path=str(ws_dir))
    mock_port = _free_port()

    try:
        await mgr.start_workspace(w["id"], snapshot=store.load(ws_dir), port=mock_port)
        async with httpx.AsyncClient() as client:
            res = await client.get(f"http://127.0.0.1:{mock_port}/hello")
            assert res.status_code == 200
            assert res.json() == {"from": "real-upstream"}

            # Subsequent call should now match the recorded stub!
            res2 = await client.get(f"http://127.0.0.1:{mock_port}/hello")
            assert res2.status_code == 200
            logs, _ = await db.query_request_logs(workspace_id=w["id"])
            assert logs[0]["match_source"] == "stub"

            # Self-loop target pointing to own mock port must be blocked
            loop_dir = tmp_path / "loop_ws"
            store.save_project(
                loop_dir,
                {
                    "code": "lp",
                    "name": "LoopWS",
                    "upstream_proxy": {"enabled": True, "target": f"http://127.0.0.1:{mock_port}", "record_on_miss": False},
                },
            )
            wl = await db.upsert_workspace(name="LoopWS", folder_path=str(loop_dir))
            lp_port = _free_port()
            await mgr.start_workspace(wl["id"], snapshot=store.load(loop_dir), port=lp_port)
            loop_res = await client.get(f"http://127.0.0.1:{lp_port}/anything")
            assert loop_res.status_code == 502
            assert loop_res.json()["error"] == "self_loop_blocked"
    finally:
        await mgr.stop_all()
        up_server.should_exit = True
        await up_task
