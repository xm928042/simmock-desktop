"""SimMock Server schema_version=2 bidirectional serialization and validation."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from simmock_engine.bilingual import BilingualError
from simmock_engine.datetimes import now_utc

EXPORT_SCHEMA_VERSION = 2
SUPPORTED_IMPORT_SCHEMA_VERSIONS = {1, 2}

API_V2_FIELDS: tuple[str, ...] = (
    "directory_path",
    "method",
    "path",
    "match_type",
    "priority",
    "name",
    "description",
    "sort_order",
    "pre_steps",
    "post_steps",
    "examples",
)

EXAMPLE_V2_FIELDS: tuple[str, ...] = (
    "name",
    "match_headers",
    "match_query",
    "match_body",
    "match_mode",
    "match_path_params",
    "pre_steps",
    "status_code",
    "response_headers",
    "response_body",
    "response_format",
    "response_delay",
    "delay_strategy",
    "delay_min",
    "delay_max",
    "asset_delivery",
    "is_recorded",
    "sort_order",
    "is_default",
)

_ALLOWED_METHODS = frozenset({"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"})
_ALLOWED_MATCH_TYPES = frozenset({"exact", "template", "contains", "regex"})
_ALLOWED_FORMATS = frozenset({"json", "xml", "html", "text"})


def _as_dict(value: Any, field_name: str) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise BilingualError(
            "errors.protocol.invalidDictField",
            f"字段 {field_name} 必须是对象",
            f"Field {field_name} must be an object",
        )
    return dict(value)


def _as_list(value: Any, field_name: str) -> list[Any]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise BilingualError(
            "errors.protocol.invalidListField",
            f"字段 {field_name} 必须是数组",
            f"Field {field_name} must be an array",
        )
    return list(value)


def _as_int(value: Any, field_name: str, default: int = 0) -> int:
    if value is None:
        return default
    if isinstance(value, bool):
        raise BilingualError(
            "errors.protocol.invalidIntField",
            f"字段 {field_name} 必须是整数",
            f"Field {field_name} must be an integer",
        )
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise BilingualError(
            "errors.protocol.invalidIntField",
            f"字段 {field_name} 必须是整数",
            f"Field {field_name} must be an integer",
        ) from exc


def _norm_dir_path(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = "/" + "/".join(seg for seg in raw.strip().split("/") if seg)
    return "" if cleaned == "/" else cleaned


def serialize_example_v2(ex: dict[str, Any]) -> dict[str, Any]:
    """Serialize a stub dict into the exact 19-field SimMock Server v2 example schema."""
    if not isinstance(ex, dict):
        raise BilingualError(
            "errors.protocol.invalidExample",
            "响应模板条目必须是对象",
            "Example entry must be an object",
        )
    status_code = _as_int(ex.get("status_code"), "status_code", default=200)
    if status_code < 100 or status_code > 599:
        raise BilingualError(
            "errors.protocol.invalidStatusCode",
            f"status_code 必须在 100~599 之间：{status_code}",
            f"status_code must be between 100 and 599: {status_code}",
        )
    fmt = str(ex.get("response_format") or "json").lower()
    if fmt not in _ALLOWED_FORMATS:
        fmt = "json"
    mode = str(ex.get("match_mode") or "all").lower()
    if mode not in ("all", "any"):
        mode = "all"
    delay_strategy = str(ex.get("delay_strategy") or "fixed").lower()
    if delay_strategy not in ("fixed", "random"):
        delay_strategy = "fixed"
    asset_delivery = str(ex.get("asset_delivery") or "inline").lower()
    if asset_delivery not in ("inline", "attachment"):
        asset_delivery = "inline"

    return {
        "name": str(ex.get("name") or "default"),
        "match_headers": _as_dict(ex.get("match_headers"), "match_headers"),
        "match_query": _as_dict(ex.get("match_query"), "match_query"),
        "match_body": _as_dict(ex.get("match_body"), "match_body"),
        "match_mode": mode,
        "match_path_params": _as_dict(ex.get("match_path_params"), "match_path_params"),
        "pre_steps": _as_list(ex.get("pre_steps"), "example.pre_steps"),
        "status_code": status_code,
        "response_headers": _as_dict(ex.get("response_headers"), "response_headers"),
        "response_body": str(ex.get("response_body") if ex.get("response_body") is not None else ""),
        "response_format": fmt,
        "response_delay": _as_int(ex.get("response_delay"), "response_delay", default=0),
        "delay_strategy": delay_strategy,
        "delay_min": _as_int(ex.get("delay_min"), "delay_min", default=0),
        "delay_max": _as_int(ex.get("delay_max"), "delay_max", default=0),
        "asset_delivery": asset_delivery,
        "is_recorded": bool(ex.get("is_recorded", False)),
        "sort_order": _as_int(ex.get("sort_order"), "example.sort_order", default=0),
        "is_default": bool(ex.get("is_default", False)),
    }


def serialize_api_v2(api: dict[str, Any]) -> dict[str, Any]:
    """Serialize an API dict into the exact 11-field SimMock Server v2 schema (stripping desktop fields)."""
    if not isinstance(api, dict):
        raise BilingualError(
            "errors.protocol.invalidApi",
            "接口条目必须是对象",
            "API entry must be an object",
        )
    method = str(api.get("method") or "").strip().upper()
    if method not in _ALLOWED_METHODS:
        raise BilingualError(
            "errors.protocol.invalidMethod",
            f"不支持的 HTTP 方法：{method or '<空>'}",
            f"Unsupported HTTP method: {method or '<empty>'}",
        )
    path = api.get("path")
    if not isinstance(path, str) or not path.strip():
        raise BilingualError(
            "errors.protocol.invalidPath",
            "接口 path 不能为空",
            "API path must be a non-empty string",
        )
    match_type = str(api.get("match_type") or "exact").lower()
    if match_type not in _ALLOWED_MATCH_TYPES:
        raise BilingualError(
            "errors.protocol.invalidMatchType",
            f"不支持的 match_type：{match_type}",
            f"Unsupported match_type: {match_type}",
        )
    raw_examples = api.get("examples")
    if raw_examples is None:
        raw_examples = []
    if not isinstance(raw_examples, list):
        raise BilingualError(
            "errors.protocol.invalidExamples",
            "接口 examples 必须是数组",
            "API examples must be an array",
        )

    examples = [serialize_example_v2(ex) for ex in raw_examples]
    seen_default = False
    for ex in examples:
        if ex["is_default"]:
            if seen_default:
                ex["is_default"] = False
            else:
                seen_default = True

    return {
        "directory_path": _norm_dir_path(api.get("directory_path", "")),
        "method": method,
        "path": path.strip(),
        "match_type": match_type,
        "priority": _as_int(api.get("priority"), "priority", default=0),
        "name": str(api.get("name") or f"{method} {path.strip()}"),
        "description": str(api.get("description") or ""),
        "sort_order": _as_int(api.get("sort_order"), "sort_order", default=0),
        "pre_steps": _as_list(api.get("pre_steps"), "pre_steps"),
        "post_steps": _as_list(api.get("post_steps"), "post_steps"),
        "examples": examples,
    }


def export_to_server_v2(
    project_meta: dict[str, Any],
    apis: Sequence[dict[str, Any]],
    directories: Sequence[str] = (),
) -> dict[str, Any]:
    """Export workspace project, directories, and APIs to SimMock Server schema_version=2 JSON."""
    if not isinstance(project_meta, dict):
        raise BilingualError(
            "errors.protocol.invalidProject",
            "项目元信息必须是对象",
            "Project metadata must be an object",
        )
    clean_dirs = sorted({_norm_dir_path(d) for d in directories if _norm_dir_path(d)})
    serialized_apis = [serialize_api_v2(a) for a in apis]
    for a in serialized_apis:
        if a["directory_path"] and a["directory_path"] not in clean_dirs:
            clean_dirs.append(a["directory_path"])
    clean_dirs = sorted(set(clean_dirs))

    return {
        "schema_version": EXPORT_SCHEMA_VERSION,
        "exported_at": now_utc().isoformat(),
        "project": {
            "code": str(project_meta.get("code") or "default"),
            "name": str(project_meta.get("name") or "Untitled Project"),
            "description": str(project_meta.get("description") or ""),
            "global_headers": _as_dict(project_meta.get("global_headers"), "project.global_headers"),
        },
        "directories": clean_dirs,
        "apis": serialized_apis,
    }


def validate_and_normalize_import(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate an incoming SimMock JSON payload (v1 or v2) and normalize it to schema_version=2."""
    if not isinstance(payload, dict):
        raise BilingualError(
            "errors.protocol.invalidPayload",
            "导入文件根节点必须是 JSON 对象",
            "Import payload root must be a JSON object",
        )
    ver = payload.get("schema_version")
    if isinstance(ver, bool) or not isinstance(ver, int) or ver not in SUPPORTED_IMPORT_SCHEMA_VERSIONS:
        raise BilingualError(
            "errors.protocol.unsupportedSchemaVersion",
            f"不支持的 schema_version：{ver!r}（仅支持 {sorted(SUPPORTED_IMPORT_SCHEMA_VERSIONS)}）",
            f"Unsupported schema_version: {ver!r} (supported: {sorted(SUPPORTED_IMPORT_SCHEMA_VERSIONS)})",
        )
    raw_project = payload.get("project")
    if raw_project is None:
        raw_project = {}
    if not isinstance(raw_project, dict):
        raise BilingualError(
            "errors.protocol.invalidProject",
            "project 字段必须是对象",
            "The project field must be an object",
        )
    raw_apis = payload.get("apis")
    if not isinstance(raw_apis, list):
        raise BilingualError(
            "errors.protocol.invalidApis",
            "apis 字段必须是数组",
            "The apis field must be an array",
        )
    raw_dirs = payload.get("directories") or []
    if not isinstance(raw_dirs, list):
        raise BilingualError(
            "errors.protocol.invalidDirectories",
            "directories 字段必须是数组",
            "The directories field must be an array",
        )

    return export_to_server_v2(raw_project, raw_apis, raw_dirs)
