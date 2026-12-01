from __future__ import annotations

import json

from simmock_engine.matcher import ApiSpec, ExampleSpec, MatchRequest, match_route


def _ex(
    name: str,
    *,
    is_default: bool = False,
    sort_order: int = 0,
    match_mode: str = "all",
    match_headers: dict | None = None,
    match_query: dict | None = None,
    match_body: dict | None = None,
    match_path_params: dict | None = None,
) -> ExampleSpec:
    return ExampleSpec(
        slug=name,
        name=name,
        is_default=is_default,
        sort_order=sort_order,
        match_mode=match_mode,
        match_headers=match_headers or {},
        match_query=match_query or {},
        match_body=match_body or {},
        match_path_params=match_path_params or {},
        status_code=200,
        response_headers={},
        response_body="{}",
        response_format="json",
    )


def _api(
    method: str,
    path: str,
    *,
    match_type: str = "exact",
    priority: int = 0,
    created_order: int = 0,
    examples: tuple[ExampleSpec, ...] = (),
) -> ApiSpec:
    return ApiSpec(
        id_key=f"{method}:{path}:{created_order}",
        method=method,
        path=path,
        match_type=match_type,
        priority=priority,
        created_order=created_order,
        examples=examples or (_ex("default", is_default=True),),
    )


def test_api_match_priority_order_exact_over_template_contains_regex():
    apis = [
        _api("GET", "/orders/.*", match_type="regex", priority=10, created_order=1),
        _api("GET", "/orders", match_type="contains", priority=10, created_order=2),
        _api("GET", "/orders/{id}", match_type="template", priority=10, created_order=3),
        _api("GET", "/orders/42", match_type="exact", priority=0, created_order=4),
    ]
    res = match_route(apis, MatchRequest(method="GET", sub_path="/orders/42"))
    assert res.status == "matched"
    assert res.matched_rule == "exact"
    assert res.api is not None and res.api.path == "/orders/42"


def test_template_param_count_and_regex_length_tiebreakers():
    t1 = _api("GET", "/users/{id}/profile", match_type="template", created_order=1)
    t2 = _api("GET", "/users/{uid}/items/{iid}", match_type="template", created_order=2)
    res_t = match_route([t1, t2], MatchRequest(method="GET", sub_path="/users/1/items/2"))
    assert res_t.api is t2
    assert res_t.path_params == {"uid": "1", "iid": "2"}

    r1 = _api("GET", r"/v1/.*", match_type="regex", created_order=1)
    r2 = _api("GET", r"/v1/orders/\d+", match_type="regex", created_order=2)
    res_r = match_route([r1, r2], MatchRequest(method="GET", sub_path="/v1/orders/99"))
    assert res_r.api is r2


def test_example_specificity_ranks_strong_and_longer_value_first():
    ex_weak = _ex("weak", match_query={"tag": {"operator": "contains", "value": "X"}}, sort_order=0)
    ex_strong = _ex("strong", match_query={"tag": {"operator": "contains", "value": "ZX"}}, sort_order=1)
    ex_equal = _ex("exact_tag", match_query={"tag": {"operator": "equalTo", "value": "ZX"}}, sort_order=2)
    api = _api("GET", "/items", examples=(ex_weak, ex_strong, ex_equal))

    res = match_route([api], MatchRequest(method="GET", sub_path="/items", query={"tag": "ZX"}))
    assert res.example is ex_equal

    res2 = match_route([api], MatchRequest(method="GET", sub_path="/items", query={"tag": "ZX-9"}))
    assert res2.example is ex_strong


def test_headers_case_insensitive_and_disabled_cond_and_any_mode_and_body():
    ex_disabled = _ex(
        "disabled_all",
        match_headers={"X-Role": {"operator": "equalTo", "value": "admin", "enabled": False}},
    )
    ex_any = _ex(
        "any_hit",
        match_mode="any",
        match_headers={"X-Client": {"operator": "equalTo", "value": "ios"}},
        match_body={"$.items[0].sku": {"operator": "equalTo", "value": "A1"}},
    )
    ex_def = _ex("fallback", is_default=True)
    api = _api("POST", "/checkout", examples=(ex_disabled, ex_any, ex_def))

    res = match_route(
        [api],
        MatchRequest(
            method="POST",
            sub_path="/checkout",
            headers={"x-client": "android"},
            body_text='{"items":[{"sku":"A1"}]}',
        ),
    )
    assert res.example is ex_any

    # Non-default with all conditions disabled is skipped; falls back to default
    res_def = match_route(
        [api],
        MatchRequest(method="POST", sub_path="/checkout", headers={"x-role": "admin"}),
    )
    assert res_def.example is ex_def


def test_conditional_default_does_not_fallback_and_406_diagnostics_redact_values():
    ex_vip = _ex(
        "vip",
        is_default=True,
        match_headers={"X-Secret-Token": {"operator": "equalTo", "value": "top-secret-123"}},
    )
    api = _api("GET", "/vip", examples=(ex_vip,))
    res = match_route(
        [api],
        MatchRequest(method="GET", sub_path="/vip", headers={"x-secret-token": "wrong-guess"}),
    )
    assert res.status == "not_matched"
    assert res.example is None
    diag_str = json.dumps(res.diagnostics, ensure_ascii=False)
    assert "top-secret-123" not in diag_str
    assert "wrong-guess" not in diag_str
    assert "x-secret-token" in diag_str.lower()


def test_method_mismatch_gives_404_diagnostics_with_allowed_methods():
    api = _api("POST", "/orders")
    res = match_route([api], MatchRequest(method="GET", sub_path="/orders"))
    assert res.status == "not_found"
    assert res.diagnostics is not None
    assert res.diagnostics["reason"] == "method_not_matched"
    assert res.diagnostics["allowed_methods"] == ["POST"]
