from __future__ import annotations

import json
import socket

import httpx
from fastapi.testclient import TestClient

from app.main import create_control_app


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def test_workspace_crud_port_override_does_not_dirty_git_and_hot_reloads(tmp_path):
    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-1")
    hdrs = {"X-Sidecar-Token": "tok-1"}
    ws_dir = tmp_path / "my-proj"

    with TestClient(app) as client:
        p1 = _free_port()
        c_res = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "MyProj", "folder_path": str(ws_dir), "default_port": p1},
        )
        assert c_res.status_code == 200
        ws_id = c_res.json()["id"]

        # Rebind local port without dirtying simmock.project.json
        p2 = _free_port()
        put_res = client.put(
            f"/api/control/workspaces/{ws_id}/port",
            headers=hdrs,
            json={"port": p2, "persist_to_project": False},
        )
        assert put_res.status_code == 200
        proj_json = json.loads((ws_dir / "simmock.project.json").read_text(encoding="utf-8"))
        assert proj_json["default_port"] == p1

        # Create API & stub, start workspace, verify mock responds on p2
        api_res = client.post(
            f"/api/control/workspaces/{ws_id}/apis",
            headers=hdrs,
            json={"method": "GET", "path": "/items", "name": "List Items"},
        )
        assert api_res.status_code == 200
        slug = api_res.json()["slug"]

        stub_res = client.put(
            f"/api/control/workspaces/{ws_id}/apis/{slug}/stubs/01-default",
            headers=hdrs,
            json={"name": "OK", "status_code": 200, "response_format": "json", "response_body": '{"items":[1]}', "is_default": True},
        )
        assert stub_res.status_code == 200

        start_res = client.post(f"/api/control/workspaces/{ws_id}/start", headers=hdrs)
        assert start_res.status_code == 200
        assert start_res.json()["port"] == p2

        mock_resp = httpx.get(f"http://127.0.0.1:{p2}/items")
        assert mock_resp.status_code == 200
        assert mock_resp.json() == {"items": [1]}

        # Update stub -> hot reload immediately reflects
        stub_res2 = client.put(
            f"/api/control/workspaces/{ws_id}/apis/{slug}/stubs/01-default",
            headers=hdrs,
            json={"name": "OK", "status_code": 200, "response_format": "json", "response_body": '{"items":[1,2]}', "is_default": True},
        )
        assert stub_res2.status_code == 200
        assert httpx.get(f"http://127.0.0.1:{p2}/items").json() == {"items": [1, 2]}

        # Delete API -> 404
        del_res = client.delete(f"/api/control/workspaces/{ws_id}/apis/{slug}", headers=hdrs)
        assert del_res.status_code == 200
        assert httpx.get(f"http://127.0.0.1:{p2}/items").status_code == 404

        client.post(f"/api/control/workspaces/{ws_id}/stop", headers=hdrs)


def test_import_export_curl_har_openapi_and_simmock_v2_routes(tmp_path):
    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-1")
    hdrs = {"X-Sidecar-Token": "tok-1"}
    ws_dir = tmp_path / "imp-proj"

    with TestClient(app) as client:
        ws_id = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "ImportTest", "folder_path": str(ws_dir)},
        ).json()["id"]

        curl_res = client.post(
            f"/api/control/workspaces/{ws_id}/import/curl",
            headers=hdrs,
            json={"command": "curl -X POST https://api.test/v1/auth -d '{\"u\":\"a\"}'", "create_api": True},
        )
        assert curl_res.status_code == 200
        assert curl_res.json()["parsed"]["path"] == "/v1/auth"
        assert curl_res.json()["created_slug"]

        exp_v2 = client.get(f"/api/control/workspaces/{ws_id}/export/simmock", headers=hdrs)
        assert exp_v2.status_code == 200
        assert exp_v2.json()["schema_version"] == 2
        assert len(exp_v2.json()["apis"]) == 1

        exp_oa = client.get(f"/api/control/workspaces/{ws_id}/export/openapi", headers=hdrs)
        assert exp_oa.status_code == 200
        assert exp_oa.json()["openapi"].startswith("3.")


def test_create_workspace_allows_omitted_folder_path_and_strips_file_uri(tmp_path):
    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-1")
    hdrs = {"X-Sidecar-Token": "tok-1"}
    with TestClient(app) as client:
        res1 = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "Auto Workspace", "default_port": 9012},
        )
        assert res1.status_code == 200, res1.text
        folder1 = res1.json()["folder_path"]
        assert "workspaces" in folder1
        assert (tmp_path / "data" / "workspaces").exists()

        uri_dir = tmp_path / "custom dir"
        uri_dir.mkdir(parents=True)
        res2 = client.post(
            "/api/control/workspaces/open",
            headers=hdrs,
            json={"folder_path": uri_dir.as_uri()},
        )
        assert res2.status_code == 200, res2.text
        assert res2.json()["folder_path"] == str(uri_dir.resolve())


def test_import_curl_creates_api_by_default_and_simmock_accepts_bundle_or_data(tmp_path):
    app = create_control_app(data_dir=tmp_path / "data", control_token="tok-1")
    hdrs = {"X-Sidecar-Token": "tok-1"}
    with TestClient(app) as client:
        ws_id = client.post(
            "/api/control/workspaces/create",
            headers=hdrs,
            json={"name": "CurlDefault", "default_port": 9015},
        ).json()["id"]

        res = client.post(
            f"/api/control/workspaces/{ws_id}/import/curl",
            headers=hdrs,
            json={
                "command": "curl --url 'https://mcs.zijieapi.com/list' -H 'content-type: application/json' --data-raw '[{\"a\":1}]'"
            },
        )
        assert res.status_code == 200, res.text
        slug = res.json()["created_slug"]
        assert slug and slug.startswith("post-list-")

        tree = client.get(f"/api/control/workspaces/{ws_id}/tree", headers=hdrs).json()
        assert any(a["slug"] == slug and a["path"] == "/list" for a in tree["apis"])

        exported = client.get(f"/api/control/workspaces/{ws_id}/export/simmock", headers=hdrs).json()
        imp = client.post(
            f"/api/control/workspaces/{ws_id}/import/simmock",
            headers=hdrs,
            json={"data": exported, "conflict_strategy": "rename"},
        )
        assert imp.status_code == 200, imp.text
