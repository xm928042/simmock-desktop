"""HAR (HTTP Archive) batch importer."""

from __future__ import annotations

from typing import Any
from urllib.parse import parse_qsl, urlsplit

from simmock_engine.bilingual import BilingualError
from simmock_engine.protocol.schema_v2 import export_to_server_v2

_STATIC_EXTS = (
    ".js",
    ".mjs",
    ".css",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".svg",
    ".ico",
    ".woff",
    ".woff2",
    ".ttf",
    ".eot",
    ".map",
)
_STATIC_MIMES = (
    "text/css",
    "application/javascript",
    "text/javascript",
    "application/x-javascript",
    "image/",
    "font/",
)


def _is_static_entry(path: str, mime: str) -> bool:
    low_path = path.lower()
    if any(low_path.endswith(ext) for ext in _STATIC_EXTS):
        return True
    low_mime = mime.split(";", 1)[0].strip().lower()
    return any(low_mime.startswith(prefix) for prefix in _STATIC_MIMES)


def _headers_dict(items: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    if not isinstance(items, list):
        return out
    for item in items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name or name.startswith(":"):
            continue
        if name.lower() in {"content-length", "host", "connection", "transfer-encoding"}:
            continue
        out[name] = str(item.get("value") or "")
    return out


def _derive_dir(path: str) -> str:
    segs = [s for s in path.split("/") if s]
    return f"/{segs[0]}" if len(segs) >= 2 else ""


def _guess_format(mime: str, body: str) -> str:
    low = mime.lower()
    if "json" in low:
        return "json"
    if "xml" in low:
        return "xml"
    if "html" in low:
        return "html"
    stripped = body.lstrip()
    if stripped.startswith("{") or stripped.startswith("["):
        return "json"
    return "text"


def import_har(
    har_payload: dict[str, Any],
    *,
    project_name: str = "Imported HAR",
    project_code: str = "imported-har",
) -> dict[str, Any]:
    """Import HTTP API calls from a HAR JSON dict into normalized schema_version=2 structure."""
    if not isinstance(har_payload, dict) or not isinstance(har_payload.get("log"), dict):
        raise BilingualError(
            "errors.importer.invalidHar",
            "HAR 文件格式无效：缺少 log 对象",
            "Invalid HAR file: missing log object",
        )
    entries = har_payload["log"].get("entries")
    if not isinstance(entries, list):
        raise BilingualError(
            "errors.importer.invalidHarEntries",
            "HAR 文件格式无效：log.entries 必须是数组",
            "Invalid HAR file: log.entries must be an array",
        )

    grouped: dict[tuple[str, str], dict[str, Any]] = {}
    skipped_static = 0
    skipped_invalid = 0

    for entry in entries:
        if not isinstance(entry, dict):
            skipped_invalid += 1
            continue
        req = entry.get("request") or {}
        resp = entry.get("response") or {}
        raw_url = req.get("url")
        method = str(req.get("method") or "GET").upper()
        if not isinstance(raw_url, str) or not raw_url.strip():
            skipped_invalid += 1
            continue
        parts = urlsplit(raw_url)
        path = parts.path or "/"
        content = resp.get("content") or {}
        mime = str(content.get("mimeType") or "")
        if _is_static_entry(path, mime):
            skipped_static += 1
            continue

        raw_text = str(content.get("text") or "")
        if str(content.get("encoding") or "").lower() == "base64" and raw_text:
            import base64
            import binascii

            try:
                body_text = base64.b64decode(raw_text, validate=False).decode("utf-8", errors="replace")
            except (binascii.Error, ValueError):
                body_text = raw_text
        else:
            body_text = raw_text
        resp_headers = _headers_dict(resp.get("headers"))
        raw_status = int(resp.get("status") or 0)
        status_code = raw_status if 100 <= raw_status <= 599 else 200
        key = (method, path)
        if key not in grouped:
            grouped[key] = {
                "directory_path": _derive_dir(path),
                "method": method,
                "path": path,
                "match_type": "exact",
                "priority": 0,
                "name": f"{method} {path}",
                "description": "",
                "sort_order": len(grouped),
                "pre_steps": [],
                "post_steps": [],
                "examples": [],
            }
        ex_list = grouped[key]["examples"]
        query_items = {
            str(q.get("name")): {"operator": "equalTo", "value": str(q.get("value") or "")}
            for q in (req.get("queryString") or [])
            if isinstance(q, dict) and q.get("name")
        }
        if not query_items and parts.query:
            query_items = {
                k: {"operator": "equalTo", "value": v}
                for k, v in parse_qsl(parts.query, keep_blank_values=True)
            }
        ex_list.append(
            {
                "name": f"HAR {status_code}" + (f" #{len(ex_list) + 1}" if ex_list else ""),
                "match_query": query_items if len(ex_list) > 0 else {},
                "status_code": status_code,
                "response_headers": resp_headers,
                "response_body": body_text,
                "response_format": _guess_format(mime, body_text),
                "is_default": len(ex_list) == 0,
                "sort_order": len(ex_list),
            }
        )

    payload = export_to_server_v2(
        {"code": project_code, "name": project_name},
        list(grouped.values()),
    )
    payload["skipped_static"] = skipped_static
    payload["skipped_invalid"] = skipped_invalid
    return payload
