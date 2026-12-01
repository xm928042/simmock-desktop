"""Safe, shell-free cURL command parser."""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass, field
from urllib.parse import parse_qsl, urlsplit

from simmock_engine.bilingual import BilingualError

_LINE_CONT_RE = re.compile(r"\\[ \t]*\r?\n")


@dataclass(frozen=True)
class ParsedCurlRequest:
    """Normalized HTTP request extracted from a cURL command."""

    method: str
    url: str
    base_url: str
    path: str
    query: dict[str, str] = field(default_factory=dict)
    headers: dict[str, str] = field(default_factory=dict)
    body_text: str | None = None
    content_type: str | None = None


def _take_arg(tokens: list[str], idx: int) -> tuple[str, int]:
    if idx + 1 >= len(tokens):
        raise BilingualError(
            "errors.importer.curlMissingArg",
            f"cURL 参数 {tokens[idx]} 缺少值",
            f"cURL flag {tokens[idx]} is missing a value",
        )
    return tokens[idx + 1], idx + 2


def parse_curl(command: str) -> ParsedCurlRequest:
    """Parse a cURL command string into a `ParsedCurlRequest` without executing a shell."""
    if not isinstance(command, str) or not command.strip():
        raise BilingualError(
            "errors.importer.curlEmpty",
            "cURL 命令不能为空",
            "cURL command must not be empty",
        )
    normalized = _LINE_CONT_RE.sub(" ", command.strip())
    try:
        tokens = shlex.split(normalized, posix=True)
    except ValueError as exc:
        raise BilingualError(
            "errors.importer.curlSyntax",
            f"cURL 引号或转义语法错误：{exc}",
            f"Invalid cURL quoting or escaping: {exc}",
        ) from exc

    if not tokens or tokens[0].lower() not in {"curl", "curl.exe"}:
        raise BilingualError(
            "errors.importer.notCurl",
            "输入内容不是合法的 curl 命令（需以 curl 开头）",
            "Input is not a valid curl command (must start with curl)",
        )

    expanded: list[str] = [tokens[0]]
    _EQ_FLAGS = (
        "--request=",
        "--header=",
        "--data=",
        "--data-raw=",
        "--data-binary=",
        "--data-ascii=",
        "--url=",
        "--user-agent=",
        "--cookie=",
    )
    for tok in tokens[1:]:
        if tok.startswith(_EQ_FLAGS):
            flag, val = tok.split("=", 1)
            expanded.extend((flag, val))
        else:
            expanded.append(tok)
    tokens = expanded

    explicit_method: str | None = None
    force_get = False
    headers: dict[str, str] = {}
    body_parts: list[str] = []
    url: str | None = None

    i = 1
    while i < len(tokens):
        tok = tokens[i]
        if tok in {"-X", "--request"}:
            val, i = _take_arg(tokens, i)
            explicit_method = val.strip().upper()
        elif tok.startswith("-X") and len(tok) > 2:
            explicit_method = tok[2:].strip().upper()
            i += 1
        elif tok in {"-H", "--header"}:
            val, i = _take_arg(tokens, i)
            if ":" in val:
                k, v = val.split(":", 1)
                headers[k.strip()] = v.strip()
        elif tok in {"-d", "--data", "--data-raw", "--data-binary", "--data-ascii"}:
            val, i = _take_arg(tokens, i)
            body_parts.append(val)
        elif tok in {"-G", "--get"}:
            force_get = True
            i += 1
        elif tok == "--url":
            val, i = _take_arg(tokens, i)
            url = val
        elif tok in {"-A", "--user-agent"}:
            val, i = _take_arg(tokens, i)
            headers["User-Agent"] = val
        elif tok in {"-b", "--cookie"}:
            val, i = _take_arg(tokens, i)
            headers["Cookie"] = val
        elif tok in {"-k", "--insecure", "-L", "--location", "-s", "--silent", "-i", "--include", "-v", "--verbose", "--compressed"}:
            i += 1
        elif tok.startswith("-"):
            # Skip unknown option value when followed by a non-flag argument that isn't the URL
            if "=" in tok or i + 1 >= len(tokens) or tokens[i + 1].startswith(("http://", "https://", "/")):
                i += 1
            else:
                i += 2
        else:
            if url is None:
                url = tok
            i += 1

    if not url:
        raise BilingualError(
            "errors.importer.curlMissingUrl",
            "未能从 cURL 命令中解析出请求 URL",
            "Could not find target URL in cURL command",
        )

    if not re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", url):
        url = "http://" + url

    parts = urlsplit(url)
    base_url = f"{parts.scheme}://{parts.netloc}" if parts.netloc else ""
    path = parts.path or "/"
    query = {k: v for k, v in parse_qsl(parts.query, keep_blank_values=True)}

    body_text = "&".join(body_parts) if body_parts else None
    if force_get and body_text:
        for k, v in parse_qsl(body_text, keep_blank_values=True):
            query[k] = v
        body_text = None

    method = explicit_method or ("GET" if force_get else ("POST" if body_text is not None else "GET"))

    content_type: str | None = None
    for k, v in headers.items():
        if k.lower() == "content-type":
            content_type = v.split(";", 1)[0].strip().lower()
            break
    if content_type is None and body_text is not None:
        stripped = body_text.lstrip()
        if stripped.startswith("{") or stripped.startswith("["):
            content_type = "application/json"

    return ParsedCurlRequest(
        method=method,
        url=url,
        base_url=base_url,
        path=path,
        query=query,
        headers=headers,
        body_text=body_text,
        content_type=content_type,
    )
