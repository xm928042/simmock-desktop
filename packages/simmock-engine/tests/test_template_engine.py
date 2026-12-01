from __future__ import annotations

import json

import pytest

from simmock_engine.outbound import DesktopOutboundPolicy
from simmock_engine.template import (
    TemplateRenderError,
    build_default_context,
    render_json,
    render_template,
    render_text,
    scan_placeholders,
)


def test_render_directives_set_if_switch_raw_and_repeat():
    tpl = json.dumps(
        {
            "$set": {"uid": "${path.id}", "tier": "vip"},
            "id": "${uid}",
            "badge": {
                "$if": "tier == 'vip'",
                "$then": "VIP-${uid}",
                "$else": "NORMAL",
            },
            "level": {
                "$switch": [
                    {"$if": "tier == 'vip'", "$then": 1},
                    {"$else": 0},
                ]
            },
            "literal": {"$raw": {"keep": "${not_evaluated}"}},
            "items": [
                "${repeat(2)}",
                {"idx": "${index}", "owner": "${uid}"},
            ],
        }
    )
    out, warnings = render_template(
        tpl,
        response_format="json",
        ctx={"path_params": {"id": "42"}},
    )
    assert warnings == []
    data = json.loads(out)
    assert data["id"] == "42"
    assert data["badge"] == "VIP-42"
    assert data["level"] == 1
    assert data["literal"] == {"keep": "${not_evaluated}"}
    assert data["items"] == [
        {"idx": 0, "owner": "42"},
        {"idx": 1, "owner": "42"},
    ]


def test_repeat_over_budget_raises_bilingual_template_error():
    tpl = json.dumps({"items": ["${repeat(10001)}", {"x": 1}]})
    with pytest.raises(TemplateRenderError) as exc:
        render_template(tpl, response_format="json")
    assert exc.value.message_en
    assert not any("\u4e00" <= c <= "\u9fff" for c in exc.value.message_en)


def test_http_try_respects_injected_outbound_policy_and_surfaces_ssrf_blocked():
    policy = DesktopOutboundPolicy(self_ports_provider=lambda: {9001})
    tpl = '{"res": ${http_try("http://127.0.0.1:9001/loop")}}'
    out, _ = render_template(tpl, response_format="json", outbound_policy=policy)
    res = json.loads(out)["res"]
    assert res["ok"] is False
    assert res["error"] == "ssrf_blocked"


def test_http_require_raises_when_blocked_by_outbound_policy():
    policy = DesktopOutboundPolicy(denylist=("10.9.9.9",))
    tpl = '{"res": ${http_require("http://10.9.9.9/secret")}}'
    with pytest.raises(TemplateRenderError) as exc:
        render_template(tpl, response_format="json", outbound_policy=policy)
    assert "ssrf_blocked" in str(exc.value)
    assert "ssrf_blocked" in (exc.value.message_en or "")


def test_unclosed_placeholder_and_invalid_json_raise_structured_error():
    with pytest.raises(TemplateRenderError) as exc:
        render_template('{"bad": "${unclosed"', response_format="json")
    assert exc.value.message_en

    with pytest.raises(TemplateRenderError):
        render_template('{"bad": ', response_format="json")


def test_render_text_and_faker_and_scan_placeholders():
    ctx = build_default_context(query={"name": "alice"})
    rendered = render_text("hello ${request.query.name} / ${faker.name()}", ctx)
    assert rendered.startswith("hello alice / ")
    tokens = scan_placeholders("a ${x} b $${lit}")
    assert [expr for _, _, expr in tokens if expr is not None] == ["x"]
    # Ensure render_json is also directly importable
    assert json.loads(render_json('{"ok": true}', ctx)) == {"ok": True}
