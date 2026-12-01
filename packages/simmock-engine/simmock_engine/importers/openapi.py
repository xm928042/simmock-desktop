"""OpenAPI 3.0 / 3.1 importer and exporter (with x-mock-* fidelity extensions)."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from typing import Any

import yaml

from simmock_engine.bilingual import BilingualError
from simmock_engine.protocol.schema_v2 import export_to_server_v2

_PATH_PARAM_RE = re.compile(r"\{([^{}]+)\}")
_TEMPLATE_KEYS = {"$set", "$if", "$then", "$else", "$switch", "$raw"}
_HTTP_METHODS = ("get", "post", "put", "delete", "patch", "head", "options")
_FORMAT_CT = {
    "json": "application/json",
    "xml": "application/xml",
    "html": "text/html",
    "text": "text/plain",
}


def _parse_spec(spec: str | dict[str, Any]) -> dict[str, Any]:
    if isinstance(spec, dict):
        return spec
    if not isinstance(spec, str) or not spec.strip():
        raise BilingualError(
            "errors.importer.emptyOpenapi",
            "OpenAPI 文档不能为空",
            "OpenAPI specification must not be empty",
        )
    text = spec.strip()
    if text.startswith("{"):
        try:
            loaded = json.loads(text)
            if isinstance(loaded, dict):
                return loaded
        except json.JSONDecodeError:
            pass
    try:
        loaded = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise BilingualError(
            "errors.importer.invalidOpenapi",
            f"OpenAPI YAML/JSON 解析失败：{exc}",
            f"Failed to parse OpenAPI YAML/JSON: {exc}",
        ) from exc
    if not isinstance(loaded, dict):
        raise BilingualError(
            "errors.importer.invalidOpenapiRoot",
            "OpenAPI 根节点必须是对象",
            "OpenAPI root must be an object",
        )
    return loaded


def _guess_format_from_ct(ct: str) -> str:
    low = ct.lower()
    if "json" in low:
        return "json"
    if "xml" in low:
        return "xml"
    if "html" in low:
        return "html"
    return "text"


def _serialize_example_val(val: Any) -> str:
    if isinstance(val, str):
        return val
    return json.dumps(val, ensure_ascii=False, indent=2)


_MAX_SCHEMA_DEPTH = 12


def _schema_to_stub(schema: Any, depth: int = 0) -> Any:
    if depth >= _MAX_SCHEMA_DEPTH or not isinstance(schema, dict):
        return None
    if "example" in schema:
        return schema["example"]
    typ = schema.get("type")
    if typ == "object" or "properties" in schema:
        props = schema.get("properties") or {}
        if not isinstance(props, dict):
            return {}
        return {k: _schema_to_stub(v, depth + 1) for k, v in props.items()}
    if typ == "array":
        item = _schema_to_stub(schema.get("items") or {}, depth + 1)
        return [item] if item is not None else []
    if typ == "integer":
        return 0
    if typ == "number":
        return 0.0
    if typ == "boolean":
        return False
    return "string"


def _extract_examples(op: dict[str, Any]) -> list[dict[str, Any]]:
    responses = op.get("responses")
    if not isinstance(responses, dict) or not responses:
        return [
            {
                "name": "default",
                "status_code": 200,
                "response_body": "{}",
                "response_format": "json",
                "is_default": True,
                "sort_order": 0,
            }
        ]

    out: list[dict[str, Any]] = []
    for status_raw, resp_obj in responses.items():
        if not isinstance(resp_obj, dict):
            continue
        try:
            status_code = int(status_raw)
        except (TypeError, ValueError):
            status_code = 200
        content = resp_obj.get("content")
        if not isinstance(content, dict) or not content:
            out.append(
                {
                    "name": f"HTTP {status_code}",
                    "status_code": status_code,
                    "response_body": "",
                    "response_format": "text",
                    "is_default": len(out) == 0,
                    "sort_order": len(out),
                }
            )
            continue

        for ct, media in content.items():
            if not isinstance(media, dict):
                continue
            fmt = _guess_format_from_ct(str(ct))
            examples_map = media.get("examples")
            if isinstance(examples_map, dict) and examples_map:
                for ex_key, ex_obj in examples_map.items():
                    if not isinstance(ex_obj, dict):
                        continue
                    match_obj = ex_obj.get("x-mock-match") or {}
                    delay_obj = ex_obj.get("x-mock-delay") or {}
                    delay_strategy = str(delay_obj.get("strategy") or "fixed")
                    out.append(
                        {
                            "name": str(ex_obj.get("summary") or ex_key),
                            "status_code": int(ex_obj.get("x-mock-status") or status_code),
                            "response_format": str(ex_obj.get("x-mock-response-format") or fmt),
                            "response_headers": dict(ex_obj.get("x-mock-headers") or {}),
                            "response_body": _serialize_example_val(ex_obj.get("value", "")),
                            "match_mode": str(ex_obj.get("x-mock-match-mode") or "all"),
                            "match_headers": dict(match_obj.get("headers") or {}),
                            "match_query": dict(match_obj.get("query") or {}),
                            "match_body": dict(match_obj.get("body") or {}),
                            "match_path_params": dict(match_obj.get("path_params") or {}),
                            "delay_strategy": delay_strategy,
                            "response_delay": int(delay_obj.get("ms") or 0) if delay_strategy == "fixed" else 0,
                            "delay_min": int(delay_obj.get("min_ms") or 0),
                            "delay_max": int(delay_obj.get("max_ms") or 0),
                            "is_default": bool(ex_obj.get("x-mock-is-default", len(out) == 0)),
                            "sort_order": len(out),
                        }
                    )
            else:
                if "example" in media:
                    body_val = media["example"]
                else:
                    body_val = _schema_to_stub(media.get("schema"))
                out.append(
                    {
                        "name": f"HTTP {status_code}",
                        "status_code": status_code,
                        "response_format": fmt,
                        "response_body": _serialize_example_val(body_val if body_val is not None else {}),
                        "is_default": len(out) == 0,
                        "sort_order": len(out),
                    }
                )
    if out and not any(ex.get("is_default") for ex in out):
        out[0]["is_default"] = True
    return out


def import_openapi(spec: str | dict[str, Any]) -> dict[str, Any]:
    """Import OpenAPI 3.x YAML/JSON into normalized SimMock schema_version=2 payload."""
    doc = _parse_spec(spec)
    ver = str(doc.get("openapi") or "")
    if not ver.startswith("3."):
        raise BilingualError(
            "errors.importer.unsupportedOpenapi",
            f"仅支持 OpenAPI 3.x（当前为 {ver or '<缺失>'}）",
            f"Only OpenAPI 3.x is supported (got {ver or '<missing>'})",
        )
    paths = doc.get("paths")
    if not isinstance(paths, dict):
        raise BilingualError(
            "errors.importer.invalidOpenapiPaths",
            "OpenAPI 缺少 paths 对象",
            "OpenAPI specification is missing paths object",
        )

    info = doc.get("info") if isinstance(doc.get("info"), dict) else {}
    proj_name = str(info.get("title") or "OpenAPI Project")
    proj_code = str(doc.get("x-mock-project-code") or re.sub(r"[^a-z0-9-]+", "-", proj_name.lower()).strip("-") or "openapi")

    apis: list[dict[str, Any]] = []
    for raw_path, path_item in paths.items():
        if not isinstance(path_item, dict):
            continue
        path = str(raw_path)
        if not path.startswith("/"):
            path = "/" + path
        for method in _HTTP_METHODS:
            op = path_item.get(method)
            if not isinstance(op, dict):
                continue
            tags = op.get("tags") or []
            dir_path = f"/{str(tags[0]).strip('/')}" if isinstance(tags, list) and tags and tags[0] else ""
            if not dir_path:
                segs = [s for s in path.split("/") if s and not s.startswith("{")]
                if segs:
                    dir_path = f"/{segs[0]}"
            match_type = str(op.get("x-mock-match-type") or ("template" if _PATH_PARAM_RE.search(path) else "exact"))
            apis.append(
                {
                    "directory_path": dir_path,
                    "method": method.upper(),
                    "path": path,
                    "match_type": match_type,
                    "priority": int(op.get("x-mock-priority") or 0),
                    "name": str(op.get("summary") or f"{method.upper()} {path}"),
                    "description": str(op.get("description") or ""),
                    "sort_order": int(op.get("x-mock-sort-order") or len(apis)),
                    "pre_steps": list(op.get("x-mock-pre-steps") or []),
                    "post_steps": list(op.get("x-mock-post-steps") or []),
                    "examples": _extract_examples(op),
                }
            )

    return export_to_server_v2(
        {
            "code": proj_code,
            "name": proj_name,
            "description": str(info.get("description") or ""),
        },
        apis,
    )


def _has_template_marker(value: Any) -> bool:
    if isinstance(value, str):
        return "${" in value
    if isinstance(value, dict):
        return any((isinstance(k, str) and k in _TEMPLATE_KEYS) or _has_template_marker(v) for k, v in value.items())
    if isinstance(value, list):
        return any(_has_template_marker(v) for v in value)
    return False


def export_openapi(project_meta: dict[str, Any], apis: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Export SimMock project & APIs to an OpenAPI 3.1.0 dict with x-mock-* extensions."""
    paths: dict[str, dict[str, Any]] = {}
    for idx, api in enumerate(apis):
        path = str(api.get("path") or "/")
        if not path.startswith("/"):
            path = "/" + path
        method = str(api.get("method") or "GET").lower()
        responses: dict[str, Any] = {}
        for ex_idx, ex in enumerate(api.get("examples") or []):
            status = str(int(ex.get("status_code") or 200))
            fmt = str(ex.get("response_format") or "json")
            ct = _FORMAT_CT.get(fmt, "text/plain")
            raw_body = str(ex.get("response_body") or "")
            parsed = None
            try:
                parsed = json.loads(raw_body)
            except Exception:
                parsed = None
            static = parsed is not None and not _has_template_marker(parsed)
            ex_obj: dict[str, Any] = {
                "summary": str(ex.get("name") or f"stub_{ex_idx + 1}"),
                "value": parsed if static else raw_body,
                "x-mock-is-default": bool(ex.get("is_default", False)),
                "x-mock-status": int(ex.get("status_code") or 200),
                "x-mock-response-format": fmt,
                "x-mock-match-mode": str(ex.get("match_mode") or "all"),
                "x-mock-match": {
                    "headers": ex.get("match_headers") or {},
                    "query": ex.get("match_query") or {},
                    "body": ex.get("match_body") or {},
                    "path_params": ex.get("match_path_params") or {},
                },
            }
            if not static:
                ex_obj["x-mock-template"] = True
            if ex.get("response_headers"):
                ex_obj["x-mock-headers"] = ex["response_headers"]
            media = responses.setdefault(status, {"description": "Mock response", "content": {}})
            content = media["content"].setdefault(ct, {"examples": {}})
            content["examples"][f"example_{ex_idx + 1}"] = ex_obj

        params = [
            {"name": name, "in": "path", "required": True, "schema": {"type": "string"}}
            for name in dict.fromkeys(_PATH_PARAM_RE.findall(path))
        ]
        dir_path = str(api.get("directory_path") or "").strip("/")
        op: dict[str, Any] = {
            "operationId": f"api_{idx + 1}",
            "summary": str(api.get("name") or f"{method.upper()} {path}"),
            "tags": [dir_path] if dir_path else [],
            "parameters": params,
            "responses": responses or {"default": {"description": "No stubs configured"}},
            "x-mock-match-type": str(api.get("match_type") or "exact"),
            "x-mock-priority": int(api.get("priority") or 0),
            "x-mock-sort-order": int(api.get("sort_order") or idx),
        }
        if api.get("description"):
            op["description"] = api["description"]
        paths.setdefault(path, {})[method] = op

    return {
        "openapi": "3.1.0",
        "info": {
            "title": str(project_meta.get("name") or project_meta.get("code") or "SimMock Project"),
            "version": "1.0.0",
            "description": str(project_meta.get("description") or ""),
        },
        "paths": paths,
        "x-mock-project-code": str(project_meta.get("code") or "default"),
    }
