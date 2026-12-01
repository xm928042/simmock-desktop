from __future__ import annotations

import json
import time

from fastapi.testclient import TestClient

from app.control.security import SseTicketStore
from app.main import create_control_app


def test_t2_origin_bypass_and_invalid_ports_and_corrupt_project_json(tmp_path):
    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-t2")
    hdrs = {"X-Sidecar-Token": "tok-t2"}

    with TestClient(app) as client:
        # 1. Origin spoofing / null origin rejected 403
        for bad_origin in ("null", "http://localhost.evil.com", "https://tauri.localhost.attacker.com", "http://127.0.0.1:5173.evil.com"):
            r = client.get("/api/control/workspaces", headers={**hdrs, "Origin": bad_origin})
            assert r.status_code == 403, f"Origin {bad_origin} was not rejected"

        # 2. Invalid ports rejected cleanly with 400 (never 500)
        ws_dir = tmp_path / "ws"
        for bad_port in (0, -1, 70000):
            r = client.post(
                "/api/control/workspaces/create",
                headers=hdrs,
                json={"name": "BadPort", "folder_path": str(ws_dir), "default_port": bad_port},
            )
            assert r.status_code == 400

        # 3. Valid workspace, then corrupt simmock.project.json -> list/tree return parse_errors without 500
        ok_res = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "Good", "folder_path": str(ws_dir), "default_port": 9123},
        )
        assert ok_res.status_code == 200
        ws_id = ok_res.json()["id"]

        (ws_dir / "simmock.project.json").write_text("{corrupt!", encoding="utf-8")
        list_res = client.get("/api/control/workspaces", headers=hdrs)
        assert list_res.status_code == 200
        assert len(list_res.json()["items"][0]["parse_errors"]) == 1

        tree_res = client.get(f"/api/control/workspaces/{ws_id}/tree", headers=hdrs)
        assert tree_res.status_code == 200
        assert len(tree_res.json()["parse_errors"]) == 1


def test_t2_path_traversal_blocked_in_slugs_and_from_response(tmp_path):
    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-t2")
    hdrs = {"X-Sidecar-Token": "tok-t2"}
    ws_dir = tmp_path / "ws"

    with TestClient(app) as client:
        ws_id = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "SafeWS", "folder_path": str(ws_dir), "default_port": 9124},
        ).json()["id"]
        api_res = client.post(
            f"/api/control/workspaces/{ws_id}/apis",
            headers=hdrs,
            json={"method": "GET", "path": "/ok", "name": "OK"},
        )
        slug = api_res.json()["slug"]

        # Traversal stub slug on save_stub_from_response must be rejected 400
        bad_save = client.post(
            f"/api/control/workspaces/{ws_id}/apis/{slug}/stubs/from-response",
            headers=hdrs,
            json={"slug": "../../pwn", "name": "Evil", "status_code": 200, "response_body": "{}"},
        )
        assert bad_save.status_code == 400
        assert not (tmp_path / "pwn.meta.json").exists()

        # Traversal on PUT stub_slug (URL encoded or raw) must be rejected 400/404
        bad_put = client.put(
            f"/api/control/workspaces/{ws_id}/apis/{slug}/stubs/..evil",
            headers=hdrs,
            json={"name": "Evil", "status_code": 200, "response_body": "{}"},
        )
        assert bad_put.status_code == 400


def test_t2_sse_ticket_expiry_and_proxy_send_dirty_port_or_denylist_redaction(tmp_path):
    tickets = SseTicketStore(ttl_seconds=0.05)
    t = tickets.issue()
    time.sleep(0.08)
    assert tickets.consume(t) is False

    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-t2")
    hdrs = {"X-Sidecar-Token": "tok-t2"}
    with TestClient(app) as client:
        ws_id = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "SecWS", "folder_path": str(tmp_path / "ws"), "default_port": 9125},
        ).json()["id"]
        client.put(
            "/internal/secrets",
            headers=hdrs,
            json={f"ws:{ws_id}": {"KEY": "ultra-secret-val-123"}},
        )
        # Update denylist and verify proxy-send rejects & never echoes secret
        client.put(
            "/api/control/settings",
            headers=hdrs,
            json={"outbound_denylist": ["10.8.8.8"]},
        )
        deny_res = client.post(
            "/api/control/proxy-send",
            headers=hdrs,
            json={
                "workspace_id": ws_id,
                "method": "GET",
                "url": "http://10.8.8.8/secret?k=${secret.KEY}",
            },
        )
        assert deny_res.status_code == 400
        assert "ultra-secret-val-123" not in deny_res.text

        # Non-integer port returns 400 instead of 500
        bad_port = client.put(
            f"/api/control/workspaces/{ws_id}/port",
            headers=hdrs,
            json={"port": "not-a-number"},
        )
        assert bad_port.status_code == 400
