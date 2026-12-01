"""Timezone and datetime formatting helpers aligned with SimMock Server."""

from __future__ import annotations

from datetime import datetime, timezone, tzinfo
from typing import Any


def local_tz() -> tzinfo:
    """Return the host machine's local timezone."""
    return datetime.now().astimezone().tzinfo or timezone.utc


def now_local() -> datetime:
    """Return an aware datetime in the host machine's local timezone."""
    return datetime.now(local_tz())


def now_utc() -> datetime:
    """Return an aware datetime in UTC."""
    return datetime.now(timezone.utc)


def to_local_text(value: Any) -> Any:
    """Convert a datetime (naive assumed UTC) to local `YYYY-MM-DD HH:MM:SS` text."""
    if not isinstance(value, datetime):
        return value
    dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    return str(dt.astimezone(local_tz()).replace(tzinfo=None))


def localize_datetimes(value: Any, _seen: set[int] | None = None) -> Any:
    """Recursively convert leaf datetimes inside dicts/lists to local time text."""
    if isinstance(value, datetime):
        return to_local_text(value)
    if isinstance(value, dict):
        seen = _seen if _seen is not None else set()
        if id(value) in seen:
            return "<循环引用>"
        seen = seen | {id(value)}
        return {
            (to_local_text(k) if isinstance(k, datetime) else k): localize_datetimes(v, seen)
            for k, v in value.items()
        }
    if isinstance(value, list):
        seen = _seen if _seen is not None else set()
        if id(value) in seen:
            return ["<循环引用>"]
        seen = seen | {id(value)}
        return [localize_datetimes(v, seen) for v in value]
    return value


def utc_epoch(dt: datetime | None) -> float:
    """Convert naive (UTC) or aware datetime to UTC epoch seconds."""
    if dt is None:
        return 0.0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()
