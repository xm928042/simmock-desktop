from __future__ import annotations

import asyncio
import json
import socket

import httpx
import pytest
import uvicorn

from app.main import create_control_app


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.mark.asyncio
async def test_sse_ticket_single_use_live_traffic_logs_and_settings(tmp_path):
    ctrl_port = _free_port()
    mock_port = _free_port()
    token = "tok-sse-123"
    app = create_control_app(data_dir=tmp_path / "data", control_token=token)
    hdrs = {"X-Sidecar-Token": token}

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=ctrl_port, log_level="warning"))
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    srv_task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.02)

    base = f"http://127.0.0.1:{ctrl_port}"
    try:
        async with httpx.AsyncClient() as client:
            # Missing or bad ticket -> 401
            bad_sse = await client.get(f"{base}/api/control/traffic/stream")
            assert bad_sse.status_code == 401

            # Create & start workspace
            ws_res = await client.post(
                f"{base}/api/control/workspaces/create",
                headers=hdrs,
                json={"name": "SseWS", "folder_path": str(tmp_path / "ws"), "default_port": mock_port},
            )
            ws_id = ws_res.json()["id"]
            api_res = await client.post(
                f"{base}/api/control/workspaces/{ws_id}/apis",
                headers=hdrs,
                json={"method": "GET", "path": "/ping", "name": "Ping"},
            )
            assert api_res.status_code == 200
            await client.post(f"{base}/api/control/workspaces/{ws_id}/start", headers=hdrs)

            # Issue one-time ticket
            t_res = await client.post(f"{base}/api/control/sse-ticket", headers=hdrs)
            ticket = t_res.json()["ticket"]

            received_lines: list[str] = []

            async def _read_sse():
                async with client.stream("GET", f"{base}/api/control/traffic/stream?ticket={ticket}", timeout=5.0) as resp:
                    assert resp.status_code == 200
                    async for line in resp.aiter_lines():
                        if line.startswith("data:"):
                            received_lines.append(line[5:].strip())
                            if any("/ping" in x for x in received_lines):
                                break

            sse_task = asyncio.create_task(_read_sse())
            await asyncio.sleep(0.1)

            # Hit mock port -> triggers traffic SSE event
            m_resp = await client.get(f"http://127.0.0.1:{mock_port}/ping")
            assert m_resp.status_code == 200
            await asyncio.wait_for(sse_task, timeout=3.0)
            assert any(json.loads(item).get("path") == "/ping" for item in received_lines if item.startswith("{"))

            # Reusing same one-time ticket -> 401
            reuse_res = await client.get(f"{base}/api/control/traffic/stream?ticket={ticket}")
            assert reuse_res.status_code == 401

            # Logs query & clear
            logs_res = await client.get(f"{base}/api/control/logs?workspace_id={ws_id}", headers=hdrs)
            assert logs_res.status_code == 200
            assert logs_res.json()["total"] == 1
            await client.delete(f"{base}/api/control/logs?workspace_id={ws_id}", headers=hdrs)
            logs_res2 = await client.get(f"{base}/api/control/logs?workspace_id={ws_id}", headers=hdrs)
            assert logs_res2.json()["total"] == 0

            # Settings update syncs outbound denylist
            put_set = await client.put(
                f"{base}/api/control/settings",
                headers=hdrs,
                json={"outbound_denylist": ["10.99.99.99"], "language": "en-US"},
            )
            assert put_set.status_code == 200
            assert put_set.json()["outbound_denylist"] == ["10.99.99.99"]
            get_set = await client.get(f"{base}/api/control/settings", headers=hdrs)
            assert get_set.json()["language"] == "en-US"
    finally:
        server.should_exit = True
        await srv_task
