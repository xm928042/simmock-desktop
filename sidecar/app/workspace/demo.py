"""Built-in out-of-the-box demo workspace generator."""

from __future__ import annotations

import json
import pathlib

from app.workspace.io import WorkspaceStore


def ensure_demo_workspace(base_dir: pathlib.Path) -> pathlib.Path:
    """Create the default `demo-orders` workspace if it does not yet exist."""
    demo_root = pathlib.Path(base_dir) / "demo-orders"
    if (demo_root / "simmock.project.json").exists():
        return demo_root

    store = WorkspaceStore()
    store.save_project(
        demo_root,
        {
            "code": "demo-orders",
            "name": "Demo Orders Service",
            "description": "Out-of-the-box SimMock Desktop demo workspace",
            "default_port": 9001,
            "lan_enabled": False,
            "global_headers": {"X-Powered-By": "SimMock"},
            "environments": [
                {"id": "local", "name": "Local Mock", "base_url": "http://127.0.0.1:9001", "variables": {}, "secret_keys": []},
                {"id": "dev", "name": "Dev Backend", "base_url": "http://127.0.0.1:8080", "variables": {}, "secret_keys": []},
            ],
        },
    )

    list_tpl = json.dumps(
        {
            "code": 0,
            "data": {
                "total": 3,
                "items": [
                    "${repeat(3)}",
                    {
                        "id": "${index + 1}",
                        "order_no": "ORD-${1000 + index}",
                        "customer": "${faker.name()}",
                        "status": "${random_choice(['PAID', 'PENDING'])}",
                    },
                ],
            },
        },
        ensure_ascii=False,
        indent=2,
    )
    store.save_api_and_stub(
        demo_root,
        {
            "directory_path": "/orders",
            "method": "GET",
            "path": "/orders",
            "match_type": "exact",
            "name": "List Orders",
            "sort_order": 0,
        },
        {
            "slug": "01-default",
            "name": "Paginated Orders",
            "status_code": 200,
            "response_format": "json",
            "is_default": True,
            "sort_order": 0,
        },
        list_tpl,
    )

    detail_tpl = json.dumps(
        {
            "$set": {"oid": "${path.id}"},
            "id": "${oid}",
            "vip": {"$if": "oid == '42'", "$then": True, "$else": False},
            "created_at": "${now_iso()}",
        },
        ensure_ascii=False,
        indent=2,
    )
    store.save_api_and_stub(
        demo_root,
        {
            "directory_path": "/orders",
            "method": "GET",
            "path": "/orders/{id}",
            "match_type": "template",
            "name": "Get Order Detail",
            "sort_order": 1,
        },
        {
            "slug": "01-default",
            "name": "Order Detail",
            "status_code": 200,
            "response_format": "json",
            "is_default": True,
            "sort_order": 0,
        },
        detail_tpl,
    )
    return demo_root
