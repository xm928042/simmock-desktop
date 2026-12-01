"""HTTP 调用函数。

设计：
- 同步 httpx.Client，方便在同步模板里直接调用
- 默认超时 3 秒；用户可在调用时覆盖
- SSRF 黑名单：localhost、127.0.0.0/8、169.254.0.0/16、内网 RFC1918 段
- 失败统一返回 None（不抛异常），避免一个模板调用挂掉整个响应

返回结构：dict 形式 {status, headers, text, json}
- text 一定有
- json 仅当响应 Content-Type 是 application/json 且解析成功时存在，否则为 None
"""

from __future__ import annotations

import logging
import socket
import ssl
from typing import Any

import httpx

from simmock_engine.outbound import OutboundBlocked, get_active_outbound_policy
from simmock_engine.template.errors import TemplateEffectError

logger = logging.getLogger(__name__)

_ORIG_SYNC_CLIENT = httpx.Client
_MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024
_MIN_HTTP_TIMEOUT_S = 0.1
_MAX_HTTP_TIMEOUT_S = 30.0

#: 具备运行时副作用的模板函数（**单一真源**）。
#:
#: deny 包装、静态扫描、手册与 ``_HEADER_FN_NAMES`` 的 http 子集都从这里派生；
#: ``export()`` 也按本元组生成，避免「实现了但没注册 / 注册了但没声明」分叉。
HTTP_EFFECT_FUNCTIONS: tuple[str, ...] = (
    "http_get",
    "http_post",
    "http_request",
    "http_try",
    "http_require",
)

#: ``http_try`` / ``http_require`` 的 typed 失败码。
#: ``ssrf_blocked`` 只能由 ``_safe_url`` 拒绝产生，不得被吞成 ``connection_error``。
_HTTP_ERROR_MESSAGES: dict[str, str] = {
    "invalid_url": "URL 无效：只支持 http/https，且必须包含主机名",
    "ssrf_blocked": "目标地址命中内网/保留网段，已被 SSRF 防护拦截",
    "dns_error": "域名解析失败",
    "timeout": "请求超时",
    "tls_error": "TLS 握手或证书校验失败",
    "connection_error": "连接失败",
    "http_status": "上游返回 HTTP 错误状态码",
}

_HTTP_ERROR_MESSAGES_EN: dict[str, str] = {
    "invalid_url": "invalid URL: only http/https with a hostname are allowed",
    "ssrf_blocked": "the target is a private/reserved address and was blocked by SSRF protection",
    "dns_error": "DNS resolution failed",
    "timeout": "the request timed out",
    "tls_error": "TLS handshake or certificate verification failed",
    "connection_error": "connection failed",
    "http_status": "the upstream returned an HTTP error status",
}


def _safe_url(url: str) -> bool:
    """统一出站防护检查：委托给当前激活的 OutboundPolicy。"""
    try:
        get_active_outbound_policy().assert_url_allowed(url)
        return True
    except (OutboundBlocked, ValueError):
        return False


def _normalize_bytes(
    status_code: int,
    headers: Any,
    raw_bytes: bytes,
    encoding: str | None = None,
    *,
    truncated: bool = False,
) -> dict[str, Any]:
    try:
        body_text = raw_bytes.decode(encoding or "utf-8", errors="replace")
    except LookupError:
        body_text = raw_bytes.decode("utf-8", errors="replace")
    body_json: Any = None
    hdrs = dict(headers)
    if not truncated:
        ctype = headers.get("content-type", "") if hasattr(headers, "get") else ""
        if "application/json" in str(ctype).lower():
            try:
                import json as _json

                body_json = _json.loads(body_text)
            except Exception:
                body_json = None
    return {
        "status": status_code,
        "headers": hdrs,
        "text": body_text,
        "json": body_json,
    }


def _normalize(response: httpx.Response) -> dict[str, Any]:
    raw_bytes = getattr(response, "content", b"")
    if isinstance(raw_bytes, bytes) and len(raw_bytes) > _MAX_HTTP_RESPONSE_BYTES:
        return _normalize_bytes(
            response.status_code,
            response.headers,
            raw_bytes[:_MAX_HTTP_RESPONSE_BYTES],
            getattr(response, "encoding", None),
            truncated=True,
        )
    body_text = response.text
    body_json: Any = None
    ctype = response.headers.get("content-type", "")
    if "application/json" in ctype.lower():
        try:
            body_json = response.json()
        except Exception:
            body_json = None
    return {
        "status": response.status_code,
        "headers": dict(response.headers),
        "text": body_text,
        "json": body_json,
    }


def _error_message(
    code: str, *, status: int | None = None, exc: Exception | None = None
) -> str:
    base = _HTTP_ERROR_MESSAGES.get(code, "HTTP 请求失败")
    if code == "http_status" and status is not None:
        base = f"{base} {status}"
    if exc is not None:
        base = f"{base}（{type(exc).__name__}）"
    return base


def _error_message_en(code: str, *, status: int | None = None) -> str:
    base = _HTTP_ERROR_MESSAGES_EN.get(code, "the HTTP request failed")
    if code == "http_status" and status is not None:
        base = f"{base} {status}"
    return base


def _exception_chain(exc: BaseException):
    """异常与其 cause/context 链（有界），用于识别 TLS/DNS 根因。"""
    seen: set[int] = set()
    current: BaseException | None = exc
    for _ in range(8):
        if current is None or id(current) in seen:
            return
        seen.add(id(current))
        yield current
        current = current.__cause__ or current.__context__


def _classify_request_exception(exc: Exception) -> str:
    if isinstance(exc, httpx.TimeoutException):
        return "timeout"
    if isinstance(exc, getattr(httpx, "InvalidURL", ())):
        return "invalid_url"
    for item in _exception_chain(exc):
        if isinstance(item, ssl.SSLError):
            return "tls_error"
        if isinstance(item, socket.gaierror):
            return "dns_error"
    return "connection_error"


def _request_attempt(
    method: str,
    url: str,
    *,
    json: Any = None,
    data: Any = None,
    headers: dict[str, str] | None = None,
    timeout: float = 3.0,
) -> tuple[dict[str, Any] | None, str | None, str]:
    """执行一次 HTTP 调用，返回 ``(normalized, error_code, message)``。

    ``http_request`` 只取第一个元素维持 None 契约；``http_try`` /
    ``http_require`` 需要 typed 原因，共用本函数而不是各自复制一份防护逻辑
    （复制出来的第二份必然与第一份漂移）。
    """
    try:
        get_active_outbound_policy().assert_url_allowed(url)
    except OutboundBlocked as exc:
        code = exc.code if exc.code in ("invalid_url", "dns_error") else "ssrf_blocked"
        return None, code, _error_message(code)
    except ValueError:
        return None, "invalid_url", _error_message("invalid_url")
    req_kwargs: dict[str, Any] = {
        "headers": dict(headers or {}),
        "json": json,
        "data": data,
    }
    try:
        try:
            eff_timeout = max(_MIN_HTTP_TIMEOUT_S, min(float(timeout), _MAX_HTTP_TIMEOUT_S))
        except (TypeError, ValueError):
            eff_timeout = 3.0
        with httpx.Client(timeout=eff_timeout, follow_redirects=False, trust_env=False) as client:
            if isinstance(client, _ORIG_SYNC_CLIENT):
                with client.stream(method.upper(), url, **req_kwargs) as response:
                    chunks: list[bytes] = []
                    total = 0
                    truncated = False
                    for chunk in response.iter_bytes():
                        if total + len(chunk) > _MAX_HTTP_RESPONSE_BYTES:
                            chunks.append(chunk[: _MAX_HTTP_RESPONSE_BYTES - total])
                            truncated = True
                            break
                        chunks.append(chunk)
                        total += len(chunk)
                    return (
                        _normalize_bytes(
                            response.status_code,
                            response.headers,
                            b"".join(chunks),
                            response.encoding,
                            truncated=truncated,
                        ),
                        None,
                        "",
                    )
            response = client.request(method.upper(), url, **req_kwargs)
        return _normalize(response), None, ""
    except Exception as exc:  # noqa: BLE001 —— 失败原因要归成 typed code
        code = _classify_request_exception(exc)
        return None, code, _error_message(code, exc=exc)


def _response_shape(normalized: dict[str, Any]) -> dict[str, Any]:
    """的响应字段：``{status, headers, text, json}``（没有 ``body``）。"""
    return {
        "status": normalized.get("status"),
        "headers": normalized.get("headers") or {},
        "text": normalized.get("text") or "",
        "json": normalized.get("json"),
    }


def _try_failure(
    code: str, normalized: dict[str, Any] | None = None
) -> dict[str, Any]:
    """``http_try`` 的失败形状：``ok=False`` + ``error=<typed>``。

        网络类错误没有任何响应事实，``status/headers/text/json`` 取空值；
        ``http_status`` 失败带真实响应。
    """
    base = (
        _response_shape(normalized)
        if normalized is not None
        else {"status": None, "headers": {}, "text": "", "json": None}
    )
    return {"ok": False, **base, "error": code}


def http_request(
    method: str,
    url: str,
    *,
    json: Any = None,
    data: Any = None,
    headers: dict[str, str] | None = None,
    timeout: float = 3.0,
) -> dict[str, Any] | None:
    """通用 HTTP 调用入口；任何异常一律返回 None。

    关键字参数名与顺序**照手册**（`http_request(method, url, json=None, data=None,
    headers=None, timeout=3)`）——教了就得能用。参数名 `json` 只在本函数内遮蔽
    json 模块，函数体不使用该模块。
    """
    normalized, _code, _message = _request_attempt(
        method, url, json=json, data=data, headers=headers, timeout=timeout
    )
    return normalized


def http_get(
    url: str,
    headers: dict[str, str] | None = None,
    timeout: float = 3.0,
) -> dict[str, Any] | None:
    return http_request("GET", url, headers=headers, timeout=timeout)


def http_post(
    url: str,
    json: Any = None,
    data: Any = None,
    headers: dict[str, str] | None = None,
    timeout: float = 3.0,
) -> dict[str, Any] | None:
    return http_request(
        "POST", url, json=json, data=data, headers=headers, timeout=timeout
    )


def http_try(
    url: str,
    headers: dict[str, str] | None = None,
    timeout: float = 3.0,
    *,
    method: str = "GET",
    json: Any = None,
    data: Any = None,
) -> dict[str, Any]:
    """非抛出式 HTTP 调用：失败返回 ``ok=False``，供模板用 ``$if`` 分支处理。

    成功：``{ok:true, status, headers, text, json, error:null}``；
    失败：``{ok:false, status, headers, text, json, error:<typed>}``
    （网络类错误字段为空；``http_status`` 带真实响应）。``json`` 只在
    Content-Type 为 JSON 且可解析时有值，``text`` 永远是原文。
    """
    normalized, code, _message = _request_attempt(
        method, url, json=json, data=data, headers=headers, timeout=timeout
    )
    if normalized is None:
        return _try_failure(code or "connection_error")
    status = int(normalized.get("status") or 0)
    if status >= 400:
        return _try_failure("http_status", normalized)
    return {"ok": True, **_response_shape(normalized), "error": None}


def http_require(
    url: str,
    headers: dict[str, str] | None = None,
    timeout: float = 3.0,
    *,
    method: str = "GET",
    json: Any = None,
    data: Any = None,
) -> dict[str, Any]:
    """严格 HTTP 调用：任何失败都抛 ``TemplateEffectError``。

        HTTP >=400 也算失败。错误码固定 ``template_effect_failed``，
        原始 typed 原因写在 message 里；成功返回 ``{status, headers, text, json}``。
    """
    normalized, code, message = _request_attempt(
        method, url, json=json, data=data, headers=headers, timeout=timeout
    )
    status: int | None = None
    if normalized is not None:
        status = int(normalized.get("status") or 0)
        if status < 400:
            return _response_shape(normalized)
        code = "http_status"
        message = _error_message("http_status", status=status)
    code = code or "connection_error"
    message = message or _error_message(code)
    raise TemplateEffectError(
        f"HTTP 请求失败（{code}）：{message}",
        message_en=(
            f"HTTP request failed ({code}): "
            f"{_error_message_en(code, status=status)}"
        ),
    )


_STRICT_MARKER = "__strict_http_effects__"


def wrap_strict_http_effects(ctx: dict[str, Any]) -> dict[str, Any]:
    """返回把 ``http_try`` 失败转成 ``TemplateEffectError`` 的上下文副本。

        ``strict_http_effects`` 是**上下文构造**的属性（不是
        ``render_text`` 的临时 kwarg），所以包装放在这里供 ``build_default_context``
        使用，跨 spawn 边界同样生效。只影响 ``http_try``：``http_get/http_post/
        http_request`` 的 None 契约与 ``http_require`` 的抛错行为都不变。

        ⚠️ 必须用**副本**：同一次预览里 CT 走 strict、body 走非 strict，
        直接改调用方 ctx 会让 body 也变成 strict。
    """
    if "http_try" not in ctx:
        return ctx
    base = ctx.get("http_try")
    if not callable(base) or getattr(base, _STRICT_MARKER, False):
        return ctx

    def _strict_http_try(*args: Any, **kwargs: Any) -> Any:
        result = base(*args, **kwargs)
        if isinstance(result, dict) and result.get("ok") is True:
            return result
        code = result.get("error") if isinstance(result, dict) else None
        code = code or "connection_error"
        raise TemplateEffectError(
            f"HTTP 副作用失败（{code}）",
            message_en=f"HTTP effect failed ({code})",
        )

    setattr(_strict_http_try, _STRICT_MARKER, True)
    wrapped = dict(ctx)
    wrapped["http_try"] = _strict_http_try
    return wrapped


def export() -> dict[str, object]:
    """从 ``HTTP_EFFECT_FUNCTIONS`` 派生，保证注册面与声明面单一真源。"""
    return {name: globals()[name] for name in HTTP_EFFECT_FUNCTIONS}
