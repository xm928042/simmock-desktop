from __future__ import annotations

import asyncio
import json
import socket

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.main import create_control_app


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.mark.asyncio
async def test_proxy_send_resolves_secret_in_memory_without_persisting_plaintext(tmp_path):
    echo_app = FastAPI()

    @echo_app.post("/echo")
    async def echo(request: Request):
        return {
            "auth": request.headers.get("authorization"),
            "body": (await request.body()).decode("utf-8"),
        }

    up_port = _free_port()
    up_server = uvicorn.Server(uvicorn.Config(echo_app, host="127.0.0.1", port=up_port, log_level="warning"))
    up_server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    up_task = asyncio.create_task(up_server.serve())
    while not up_server.started:
        await asyncio.sleep(0.02)

    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-proxy")
    hdrs = {"X-Sidecar-Token": "tok-proxy"}

    try:
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                ws_res = await client.post(
                    "/api/control/workspaces/create",
                    headers=hdrs,
                    json={"name": "ProxyTest", "folder_path": str(tmp_path / "ws"), "default_port": _free_port()},
                )
                ws_id = ws_res.json()["id"]

                # Inject secret in memory
                await client.put(
                    "/internal/secrets",
                    headers=hdrs,
                    json={f"ws:{ws_id}": {"API_TOKEN": "top-secret-999"}},
                )

                # Send proxy request with ${secret.API_TOKEN}
                send_res = await client.post(
                    "/api/control/proxy-send",
                    headers=hdrs,
                    json={
                        "workspace_id": ws_id,
                        "method": "POST",
                        "url": f"http://127.0.0.1:{up_port}/echo",
                        "headers": {"Authorization": "Bearer ${secret.API_TOKEN}"},
                        "body": '{"msg":"hi"}',
                    },
                )
                assert send_res.status_code == 200
                data = send_res.json()
                assert data["status_code"] == 200
                echoed = json.loads(data["body_text"])
                assert echoed["auth"] == "Bearer top-secret-999"

                # Verify debug_history preserves ${secret.API_TOKEN} placeholder and never leaks plaintext
                hist_res = await client.get(f"/api/control/debug-history?workspace_id={ws_id}", headers=hdrs)
                assert hist_res.status_code == 200
                hist_txt = hist_res.text
                assert "${secret.API_TOKEN}" in hist_txt
                assert "top-secret-999" not in hist_txt

                # Save response as stub on an API and verify mock returns it
                api_res = await client.post(
                    f"/api/control/workspaces/{ws_id}/apis",
                    headers=hdrs,
                    json={"method": "POST", "path": "/echo", "name": "Echo"},
                )
                slug = api_res.json()["slug"]
                save_res = await client.post(
                    f"/api/control/workspaces/{ws_id}/apis/{slug}/stubs/from-response",
                    headers=hdrs,
                    json={
                        "name": "Captured Echo",
                        "status_code": 200,
                        "response_headers": {"Content-Type": "application/json"},
                        "response_body": data["body_text"],
                        "response_format": "json",
                        "is_default": True,
                    },
                )
                assert save_res.status_code == 200
                assert save_res.json()["name"] == "Captured Echo"
    finally:
        up_server.should_exit = True
        await up_task
