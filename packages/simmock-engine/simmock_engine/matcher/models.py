"""Immutable in-memory data models for route and stub matching."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal


@dataclass(frozen=True)
class ExampleSpec:
    """In-memory stub specification aligned with SimMock ApiExample fields."""

    slug: str
    name: str
    match_headers: dict[str, Any] = field(default_factory=dict)
    match_query: dict[str, Any] = field(default_factory=dict)
    match_body: dict[str, Any] = field(default_factory=dict)
    match_path_params: dict[str, Any] = field(default_factory=dict)
    match_mode: str = "all"
    sort_order: int = 0
    is_default: bool = False
    status_code: int = 200
    response_headers: dict[str, Any] = field(default_factory=dict)
    response_body: str = ""
    response_format: str = "json"
    response_delay: int = 0
    delay_strategy: str = "fixed"
    delay_min: int = 0
    delay_max: int = 0
    asset_delivery: str = "inline"
    is_recorded: bool = False
    pre_steps: list[dict[str, Any]] = field(default_factory=list)
    created_order: int = 0


@dataclass(frozen=True)
class ApiSpec:
    """In-memory API specification aligned with SimMock Api fields."""

    id_key: str
    method: str
    path: str
    match_type: str = "exact"
    priority: int = 0
    created_order: int = 0
    name: str = ""
    description: str = ""
    directory_path: str = ""
    sort_order: int = 0
    examples: tuple[ExampleSpec, ...] = ()
    assertions: list[dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class MatchRequest:
    """Normalized incoming HTTP request passed into `match_route`."""

    method: str
    sub_path: str
    headers: dict[str, str] = field(default_factory=dict)
    query: dict[str, str] = field(default_factory=dict)
    body_text: str | None = None
    body_json: Any = None


@dataclass(frozen=True)
class MatchResult:
    """Result of matching a request against a list of `ApiSpec`."""

    status: Literal["matched", "not_found", "not_matched"]
    api: ApiSpec | None
    example: ExampleSpec | None
    path_params: dict[str, str] = field(default_factory=dict)
    matched_rule: str | None = None
    diagnostics: dict[str, Any] | None = None
