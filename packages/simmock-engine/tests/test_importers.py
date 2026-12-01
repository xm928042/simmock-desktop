from __future__ import annotations

import json

import pytest

from simmock_engine.bilingual import BilingualError
from simmock_engine.importers import (
    ParsedCurlRequest,
    export_openapi,
    import_har,
    import_openapi,
    parse_curl,
)


def test_parse_curl_multiline_headers_query_and_raw_body():
    cmd = """curl -X POST 'https://api.example.com/v1/orders?dry_run=true&tag=a' \\
      -H 'Authorization: Bearer tok-123' \\
      -H "Content-Type: application/json" \\
      --data-raw '{"sku":"SKU-1","qty":2}'"""
    parsed = parse_curl(cmd)
    assert isinstance(parsed, ParsedCurlRequest)
    assert parsed.method == "POST"
    assert parsed.base_url == "https://api.example.com"
    assert parsed.path == "/v1/orders"
    assert parsed.query == {"dry_run": "true", "tag": "a"}
    assert parsed.headers["Authorization"] == "Bearer tok-123"
    assert json.loads(parsed.body_text or "{}") == {"sku": "SKU-1", "qty": 2}
    assert parsed.content_type == "application/json"


def test_parse_curl_defaults_to_post_when_data_present_and_rejects_non_curl():
    parsed = parse_curl("curl https://example.com/login -d 'user=alice'")
    assert parsed.method == "POST"
    assert parsed.path == "/login"

    with pytest.raises(BilingualError) as exc:
        parse_curl("wget https://example.com/a")
    assert not any("\u4e00" <= ch <= "\u9fff" for ch in exc.value.en)


def test_import_har_filters_static_assets_and_builds_apis():
    har = {
        "log": {
            "entries": [
                {
                    "request": {
                        "method": "GET",
                        "url": "https://shop.test/api/orders?page=1",
                        "headers": [{"name": "Accept", "value": "application/json"}],
                        "queryString": [{"name": "page", "value": "1"}],
                    },
                    "response": {
                        "status": 200,
                        "headers": [{"name": "Content-Type", "value": "application/json"}],
                        "content": {
                            "mimeType": "application/json",
                            "text": '{"items":[{"id":1}]}',
                        },
                    },
                },
                {
                    "request": {"method": "GET", "url": "https://shop.test/static/app.js"},
                    "response": {
                        "status": 200,
                        "content": {"mimeType": "application/javascript", "text": "console.log(1)"},
                    },
                },
                {
                    "request": {"method": "GET", "url": "https://shop.test/assets/logo.png"},
                    "response": {
                        "status": 200,
                        "content": {"mimeType": "image/png", "text": ""},
                    },
                },
            ]
        }
    }
    res = import_har(har, project_name="Shop Mock")
    assert res["project"]["name"] == "Shop Mock"
    assert len(res["apis"]) == 1
    assert res["skipped_static"] == 2
    api = res["apis"][0]
    assert api["method"] == "GET"
    assert api["path"] == "/api/orders"
    assert api["examples"][0]["status_code"] == 200


def test_openapi_yaml_and_json_roundtrip_with_x_mock_extensions():
    spec_yaml = """
openapi: 3.0.3
info:
  title: Payment API
  version: 1.0.0
paths:
  /payments/{id}:
    get:
      summary: Get payment
      tags:
        - payments
      responses:
        '200':
          description: OK
          content:
            application/json:
              example:
                id: "p-1"
                status: "PAID"
"""
    imported = import_openapi(spec_yaml)
    assert imported["schema_version"] == 2
    assert len(imported["apis"]) == 1
    api = imported["apis"][0]
    assert api["path"] == "/payments/{id}"
    assert api["match_type"] == "template"
    assert api["directory_path"] == "/payments"
    assert api["examples"][0]["status_code"] == 200

    exported = export_openapi(imported["project"], imported["apis"])
    assert exported["openapi"].startswith("3.")
    assert "/payments/{id}" in exported["paths"]
    reimported = import_openapi(exported)
    assert reimported["apis"][0]["path"] == "/payments/{id}"


def test_parse_curl_handles_chrome_url_data_raw_and_trailing_space_after_backslash():
    cmd = (
        "curl --url 'https://mcs.zijieapi.com/list' \\   \n"
        "  -H 'content-type: application/json; charset=UTF-8' \\\n"
        "  -H 'origin: https://antigravity.google' \\\n"
        "  --data-raw '[{\"events\":[{\"event\":\"abtest_exposure\"}]}]'"
    )
    parsed = parse_curl(cmd)
    assert parsed.method == "POST"
    assert parsed.path == "/list"
    assert parsed.content_type == "application/json"
    assert parsed.headers["origin"] == "https://antigravity.google"
    assert json.loads(parsed.body_text or "[]")[0]["events"][0]["event"] == "abtest_exposure"
