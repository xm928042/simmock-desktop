from __future__ import annotations

import pytest

from simmock_engine.bilingual import BilingualError
from simmock_engine.protocol import (
    API_V2_FIELDS,
    EXAMPLE_V2_FIELDS,
    EXPORT_SCHEMA_VERSION,
    SUPPORTED_IMPORT_SCHEMA_VERSIONS,
    compute_api_canonical_hash,
    export_to_server_v2,
    validate_and_normalize_import,
)


def test_export_strips_desktop_extensions_and_matches_exact_field_counts():
    assert EXPORT_SCHEMA_VERSION == 2
    assert SUPPORTED_IMPORT_SCHEMA_VERSIONS == {1, 2}
    assert len(API_V2_FIELDS) == 11
    assert len(EXAMPLE_V2_FIELDS) == 19

    proj = {
        "code": "orders",
        "name": "Orders Service",
        "description": "Order mock",
        "global_headers": {"X-Service": "orders"},
        "default_port": 9001,
        "lan_enabled": True,
        "upstream_proxy": {"enabled": True, "target": "http://127.0.0.1:8080"},
        "environments": [{"id": "dev", "name": "Dev", "base_url": "http://127.0.0.1:8080"}],
    }
    api = {
        "directory_path": "/v1",
        "method": "get",
        "path": "/orders",
        "match_type": "exact",
        "priority": 0,
        "name": "List Orders",
        "description": "returns orders",
        "sort_order": 0,
        "pre_steps": [],
        "post_steps": [],
        "assertions": [{"target": "status", "operator": "equalTo", "expected": 200}],
        "examples": [
            {
                "name": "default",
                "status_code": 200,
                "response_body": '{"items":[]}',
                "is_default": True,
                "local_draft_note": "ignore me",
            }
        ],
    }

    payload = export_to_server_v2(proj, [api], ["/v1"])
    assert payload["schema_version"] == 2
    assert set(payload["project"].keys()) == {"code", "name", "description", "global_headers"}
    assert "default_port" not in payload["project"]
    assert "environments" not in payload["project"]
    assert len(payload["apis"]) == 1
    assert set(payload["apis"][0].keys()) == set(API_V2_FIELDS)
    assert "assertions" not in payload["apis"][0]
    assert set(payload["apis"][0]["examples"][0].keys()) == set(EXAMPLE_V2_FIELDS)
    assert "local_draft_note" not in payload["apis"][0]["examples"][0]
    assert payload["apis"][0]["method"] == "GET"


def test_import_normalizes_v1_and_v2_and_rejects_bad_versions_or_shapes():
    v1_payload = {
        "schema_version": 1,
        "project": {"code": "demo", "name": "Demo"},
        "apis": [
            {
                "method": "post",
                "path": "/items",
                "examples": [{"name": "ok", "status_code": 201, "response_body": "{}"}],
            }
        ],
    }
    normalized = validate_and_normalize_import(v1_payload)
    assert normalized["schema_version"] == 2
    assert normalized["apis"][0]["method"] == "POST"
    assert normalized["apis"][0]["examples"][0]["response_format"] == "json"

    with pytest.raises(BilingualError) as exc_ver:
        validate_and_normalize_import({"schema_version": 99, "project": {"code": "a", "name": "A"}, "apis": []})
    assert not any("\u4e00" <= ch <= "\u9fff" for ch in exc_ver.value.en)

    with pytest.raises(BilingualError):
        validate_and_normalize_import({"schema_version": 2, "project": {}, "apis": "bad"})


def test_compute_api_canonical_hash_is_order_independent():
    api_a = {
        "directory_path": "/v1",
        "method": "GET",
        "path": "/orders",
        "match_type": "exact",
        "priority": 0,
        "name": "Orders",
        "description": "",
        "sort_order": 0,
        "pre_steps": [],
        "post_steps": [],
        "examples": [
            {
                "name": "ok",
                "status_code": 200,
                "response_headers": {"B": "2", "A": "1"},
                "response_body": "{}",
                "is_default": True,
            }
        ],
    }
    api_b = {
        "examples": [
            {
                "is_default": True,
                "response_body": "{}",
                "response_headers": {"A": "1", "B": "2"},
                "status_code": 200,
                "name": "ok",
            }
        ],
        "post_steps": [],
        "pre_steps": [],
        "sort_order": 0,
        "description": "",
        "name": "Orders",
        "priority": 0,
        "match_type": "exact",
        "path": "/orders",
        "method": "get",
        "directory_path": "/v1",
    }
    assert compute_api_canonical_hash(api_a) == compute_api_canonical_hash(api_b)
