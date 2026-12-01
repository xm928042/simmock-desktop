from __future__ import annotations

import json
import pathlib

from simmock_engine.matcher import ApiSpec, ExampleSpec, MatchRequest, match_route
from simmock_engine.protocol import (
    API_V2_FIELDS,
    EXAMPLE_V2_FIELDS,
    compute_api_canonical_hash,
    export_to_server_v2,
    validate_and_normalize_import,
)
from simmock_engine.template import render_template

_FIXTURES = pathlib.Path(__file__).parent / "fixtures"


def _load(name: str):
    return json.loads((_FIXTURES / name).read_text(encoding="utf-8"))


def test_golden_template_directives():
    for case in _load("template_directives.json"):
        out, _ = render_template(
            case["template"],
            response_format=case["format"],
            ctx=case["ctx"],
        )
        if case["format"] == "json":
            assert json.loads(out) == case["expected"], case["id"]
        else:
            assert out == case["expected_text"], case["id"]


def test_golden_builtin_functions():
    for case in _load("builtin_functions.json"):
        out, _ = render_template(
            case["template"],
            response_format=case["format"],
            ctx=case["ctx"],
        )
        assert json.loads(out) == case["expected"], case["id"]


def test_golden_matcher_priority():
    for case in _load("matcher_priority.json"):
        apis = [
            ApiSpec(
                id_key=a["id_key"],
                method=a["method"],
                path=a["path"],
                match_type=a.get("match_type", "exact"),
                priority=a.get("priority", 0),
                created_order=a.get("created_order", 0),
                examples=tuple(
                    ExampleSpec(
                        slug=ex["slug"],
                        name=ex["name"],
                        is_default=ex.get("is_default", False),
                        match_query=ex.get("match_query", {}),
                    )
                    for ex in a.get("examples", [])
                ),
            )
            for a in case["apis"]
        ]
        req_raw = case["request"]
        res = match_route(
            apis,
            MatchRequest(
                method=req_raw["method"],
                sub_path=req_raw["sub_path"],
                query=req_raw.get("query", {}),
            ),
        )
        assert res.status == case["expected_status"], case["id"]
        assert res.api is not None and res.api.id_key == case["expected_api_id"], case["id"]
        assert res.example is not None and res.example.slug == case["expected_stub"], case["id"]


def test_golden_protocol_v2_roundtrip():
    raw = _load("protocol_v2_roundtrip.json")
    exported = export_to_server_v2(raw["project"], raw["apis"], raw["directories"])
    assert set(exported["apis"][0].keys()) == set(API_V2_FIELDS)
    assert set(exported["apis"][0]["examples"][0].keys()) == set(EXAMPLE_V2_FIELDS)
    reimported = validate_and_normalize_import(exported)
    assert compute_api_canonical_hash(exported["apis"][0]) == compute_api_canonical_hash(
        reimported["apis"][0]
    )
