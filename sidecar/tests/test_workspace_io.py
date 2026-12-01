from __future__ import annotations

import json

from app.workspace.demo import ensure_demo_workspace
from app.workspace.io import WorkspaceStore
from app.workspace.naming import api_file_slug


def test_api_file_slug_is_lowercase_ascii_and_disambiguates_case_collisions():
    s1 = api_file_slug("GET", "/Users/{id}")
    s2 = api_file_slug("GET", "/users/{id}")
    assert s1 == s1.lower() and s1.isascii()
    assert s2 == s2.lower() and s2.isascii()
    assert s1 != s2  # Different hash suffix avoids case-insensitive FS collision


def test_workspace_store_draft_template_verbatim_and_broken_json_isolation(tmp_path):
    store = WorkspaceStore()
    root = tmp_path / "proj"
    store.save_project(
        root,
        {
            "code": "orders",
            "name": "Orders",
            "default_port": 9001,
            "environments": [{"id": "local", "name": "Local Mock"}],
        },
    )
    assert (root / ".gitignore").exists()
    gitignore_txt = (root / ".gitignore").read_text(encoding="utf-8")
    assert ".simmock.local.json" in gitignore_txt

    draft_tpl = '{"user": ${user_id}, "unclosed_draft": '
    api_path, tpl_path = store.save_api_and_stub(
        root,
        {
            "directory_path": "/orders",
            "method": "GET",
            "path": "/orders/{id}",
            "match_type": "template",
            "name": "Get Order",
        },
        {
            "slug": "01-draft",
            "name": "Draft",
            "status_code": 200,
            "response_format": "json",
            "is_default": True,
        },
        draft_tpl,
    )
    assert tpl_path.read_text(encoding="utf-8") == draft_tpl

    # Save a second valid API, then corrupt the first .api.json
    store.save_api_and_stub(
        root,
        {"directory_path": "/orders", "method": "POST", "path": "/orders", "name": "Create Order"},
        {"slug": "01-ok", "name": "OK", "status_code": 201, "response_format": "json", "is_default": True},
        '{"ok": true}',
    )
    api_path.write_text("{broken json", encoding="utf-8")

    snap = store.load(root)
    assert len(snap.parse_errors) == 1
    assert str(api_path.name) in snap.parse_errors[0].file_path
    assert len(snap.apis) == 1
    assert snap.apis[0]["path"] == "/orders"
    assert snap.apis[0]["examples"][0]["response_body"].strip().startswith("{")


def test_workspace_v2_roundtrip_and_demo_workspace(tmp_path):
    demo_root = ensure_demo_workspace(tmp_path)
    store = WorkspaceStore()
    snap = store.load(demo_root)
    assert not snap.parse_errors
    assert len(snap.apis) >= 2

    v2 = store.to_server_v2_payload(demo_root)
    assert v2["schema_version"] == 2
    assert "default_port" not in v2["project"]

    target_root = tmp_path / "imported"
    store.save_project(target_root, {"code": "imp", "name": "Imported"})
    summary = store.import_from_v2_payload(target_root, v2)
    assert summary["created"] == len(v2["apis"])
    reloaded = store.load(target_root)
    assert len(reloaded.apis) == len(snap.apis)
    # Valid JSON templates are pretty-formatted on disk
    raw_first_tpl = reloaded.apis[0]["examples"][0]["response_body"]
    assert isinstance(json.loads(raw_first_tpl), (dict, list))
