"""Control API authentication, WebView Origin guard, and one-time SSE tickets."""

from __future__ import annotations

import hmac
import secrets
import time

from fastapi import Request
from fastapi.responses import JSONResponse

_ALLOWED_ORIGINS = frozenset(
    {
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    }
)


def is_origin_allowed(origin: str | None) -> bool:
    """Allow absent Origin (native/httpx clients) or exact trusted WebView origins."""
    if origin is None or origin == "":
        return True
    return origin.strip().lower() in _ALLOWED_ORIGINS


def verify_sidecar_token(provided: str | None, expected: str) -> bool:
    """Constant-time token check."""
    if not provided or not expected:
        return False
    return hmac.compare_digest(provided, expected)


class SseTicketStore:
    """Single-use, short-lived ticket store for EventSource SSE authentication."""

    def __init__(self, ttl_seconds: float = 60.0) -> None:
        self._ttl = ttl_seconds
        self._tickets: dict[str, float] = {}

    def issue(self) -> str:
        self._prune()
        ticket = secrets.token_urlsafe(32)
        self._tickets[ticket] = time.monotonic() + self._ttl
        return ticket

    def consume(self, ticket: str | None) -> bool:
        self._prune()
        if not ticket:
            return False
        exp = self._tickets.pop(ticket, None)
        return exp is not None and exp > time.monotonic()

    def _prune(self) -> None:
        now = time.monotonic()
        expired = [k for k, exp in self._tickets.items() if exp <= now]
        for k in expired:
            self._tickets.pop(k, None)


def install_security_middleware(app, *, control_token: str) -> None:
    """Enforce Origin and X-Sidecar-Token on Control API and internal endpoints."""

    @app.middleware("http")
    async def _guard(request: Request, call_next):
        path = request.url.path
        if path == "/health":
            return await call_next(request)

        origin = request.headers.get("origin")
        if not is_origin_allowed(origin):
            return JSONResponse(
                status_code=403,
                content={"error": "forbidden_origin", "message": "受拒绝的请求来源 Origin"},
            )

        # SSE EventSource authenticates via single-use ticket query param
        if path == "/api/control/traffic/stream":
            return await call_next(request)

        if request.method == "OPTIONS":
            return await call_next(request)

        token = request.headers.get("x-sidecar-token")
        if not verify_sidecar_token(token, control_token):
            return JSONResponse(
                status_code=401,
                content={"error": "unauthorized", "message": "缺少或无效的 X-Sidecar-Token"},
            )

        return await call_next(request)
