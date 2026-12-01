from __future__ import annotations

import base64
import json
import time

import pytest

from simmock_engine.bilingual import BilingualError
from simmock_engine.importers import import_har, import_openapi, parse_curl
from simmock_engine.matcher import ApiSpec, ExampleSpec, MatchRequest, match_route
from simmock_engine.outbound import DesktopOutboundPolicy, OutboundBlocked, StrictServerOutboundPolicy
from simmock_engine.protocol import export_to_server_v2, validate_and_normalize_import


def test_strict_outbound_fails_closed_on_dns_resolution_failure(monkeypatch):
    def _fail_dns(*_args, **_kwargs):
        raise OSError("NXDOMAIN")

    monkeypatch.setattr("simmock_engine.outbound.socket.getaddrinfo", _fail_dns)
    strict = StrictServerOutboundPolicy(allow_private=False)
    with pytest.raises(OutboundBlocked) as exc:
        strict.assert_url_allowed("http://nonexistent.invalid/api")
    assert exc.value.code == "dns_error"


def test_desktop_outbound_blocks_trailing_dot_ipv6_and_wildcard_self_loops_and_denylist_dot():
    policy = DesktopOutboundPolicy(
        denylist=("evil.test",),
        self_ports_provider=lambda: {9001},
    )
    for loop_url in (
        "http://localhost.:9001/orders",
        "http://[::1]:9001/orders",
        "http://0.0.0.0:9001/orders",
    ):
        with pytest.raises(OutboundBlocked) as exc:
            policy.assert_url_allowed(loop_url)
        assert exc.value.code == "self_loop_blocked"

    with pytest.raises(OutboundBlocked) as exc_deny:
        policy.assert_url_allowed("https://sub.evil.test./x")
    assert exc_deny.value.code == "denylist_blocked"


def test_matcher_rejects_oversized_or_catastrophic_regex_quickly():
    t0 = time.monotonic()
    huge_regex = "^/" + ("a" * 600)
    api_huge = ApiSpec(
        id_key="huge",
        method="GET",
        path=huge_regex,
        match_type="regex",
        examples=(ExampleSpec(slug="d", name="d", is_default=True),),
    )
    res_huge = match_route([api_huge], MatchRequest(method="GET", sub_path="/" + ("a" * 600)))
    assert res_huge.status == "not_found"

    redos_ex = ExampleSpec(
        slug="redos",
        name="redos",
        match_query={"q": {"operator": "matches", "value": r"^(a+)+$"}},
    )
    api_cond = ApiSpec(id_key="cond", method="GET", path="/test", examples=(redos_ex,))
    res_redos = match_route(
        [api_cond],
        MatchRequest(method="GET", sub_path="/test", query={"q": "a" * 30 + "!"}),
    )
    elapsed_ms = (time.monotonic() - t0) * 1000
    assert res_redos.status == "not_matched"
    assert elapsed_ms < 200.0


def test_matcher_vars_ctx_xml_multipart_and_case_insensitive():
    ex_xml = ExampleSpec(
        slug="xml_hit",
        name="xml_hit",
        match_headers={"X-Env": {"operator": "equalTo", "value": "${vars.global.env}", "caseInsensitive": True}},
        match_body={"order.id": {"operator": "equalTo", "value": "99"}},
    )
    api = ApiSpec(id_key="xml", method="POST", path="/xml", examples=(ex_xml,))
    res_ok = match_route(
        [api],
        MatchRequest(
            method="POST",
            sub_path="/xml",
            headers={"x-env": "STAGING"},
            body_text="<order><id>99</id></order>",
        ),
        vars_ctx={"global": {"env": "staging"}, "interface": {}},
    )
    assert res_ok.status == "matched"

    res_missing_var = match_route(
        [api],
        MatchRequest(
            method="POST",
            sub_path="/xml",
            headers={"x-env": "staging"},
            body_text="<order><id>99</id></order>",
        ),
        vars_ctx={"global": {}, "interface": {}},
    )
    assert res_missing_var.status == "not_matched"
    diag_json = json.dumps(res_missing_var.diagnostics)
    assert "variable_undefined" in diag_json
    assert "staging" not in diag_json

    ex_mp = ExampleSpec(
        slug="mp",
        name="mp",
        match_body={"fieldA": {"operator": "equalTo", "value": "val1"}},
    )
    mp_body = "--b1\r\nContent-Disposition: form-data; name=\"fieldA\"\r\n\r\nval1\r\n--b1--\r\n"
    res_mp = match_route(
        [ApiSpec(id_key="mp", method="POST", path="/mp", examples=(ex_mp,))],
        MatchRequest(method="POST", sub_path="/mp", body_text=mp_body),
    )
    assert res_mp.status == "matched"


def test_protocol_rejects_dirty_types_with_bilingual_error_and_normalizes_multiple_defaults():
    dirty_cases = [
        {"code": "a", "name": "A", "global_headers": ["bad"]},
        {"code": "a", "name": "A"},
    ]
    with pytest.raises(BilingualError) as exc1:
        export_to_server_v2(dirty_cases[0], [])
    assert not any("\u4e00" <= c <= "\u9fff" for c in exc1.value.en)

    for bad_api in (
        {"method": "GET", "path": "/x", "priority": "bad"},
        {"method": "GET", "path": "/x", "pre_steps": "not-list"},
        {"method": "GET", "path": "/x", "examples": [{"name": "a", "status_code": "bad"}]},
        {"method": "GET", "path": "/x", "examples": [{"name": "a", "status_code": 99}]},
        {"method": "GET", "path": "/x", "examples": [{"name": "a", "response_headers": ["bad"]}]},
    ):
        with pytest.raises(BilingualError) as exc:
            export_to_server_v2(dirty_cases[1], [bad_api])
        assert not any("\u4e00" <= c <= "\u9fff" for c in exc.value.en)

    multi_default = {
        "schema_version": 2,
        "project": {"code": "a", "name": "A"},
        "apis": [
            {
                "method": "GET",
                "path": "/x",
                "examples": [
                    {"name": "d1", "is_default": True, "response_body": "1"},
                    {"name": "d2", "is_default": True, "response_body": "2"},
                ],
            }
        ],
    }
    norm = validate_and_normalize_import(multi_default)
    defaults = [e["is_default"] for e in norm["apis"][0]["examples"]]
    assert defaults == [True, False]


def test_importers_handle_equals_flags_har_base64_and_deep_openapi():
    parsed = parse_curl(
        'curl --request=PUT --url=https://api.test/items/1 --header="X-Key: k1" --data-raw=\'{"ok":true}\''
    )
    assert parsed.method == "PUT"
    assert parsed.path == "/items/1"
    assert parsed.headers["X-Key"] == "k1"
    assert parsed.body_text == '{"ok":true}'

    b64_payload = base64.b64encode(b'{"hello":"world"}').decode("ascii")
    har = {
        "log": {
            "entries": [
                "not-a-dict",
                {
                    "request": {"method": "GET", "url": "https://api.test/b64"},
                    "response": {
                        "status": 0,
                        "content": {"mimeType": "application/json", "text": b64_payload, "encoding": "base64"},
                    },
                },
            ]
        }
    }
    har_out = import_har(har)
    assert har_out["skipped_invalid"] == 1
    assert har_out["apis"][0]["examples"][0]["status_code"] == 200
    assert json.loads(har_out["apis"][0]["examples"][0]["response_body"]) == {"hello": "world"}

    deep_schema: dict = {"type": "object", "properties": {}}
    cur = deep_schema
    for i in range(30):
        nxt: dict = {"type": "object", "properties": {}}
        cur["properties"][f"k{i}"] = nxt
        cur = nxt
    spec = {
        "openapi": "3.0.1",
        "info": {"title": "Deep"},
        "paths": {
            "/deep": {
                "get": {
                    "responses": {
                        "default": {
                            "description": "fallback",
                            "content": {"application/json": {"schema": deep_schema}},
                        }
                    }
                }
            }
        },
    }
    oa = import_openapi(spec)
    assert oa["apis"][0]["examples"][0]["status_code"] == 200
