"""Lightweight static ReDoS and length safety checks for user-supplied regex patterns."""

from __future__ import annotations

import functools
import re

MAX_REGEX_LEN = 500
_QUANTIFIED_GROUP_RE = re.compile(r"\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*?{]")


@functools.lru_cache(maxsize=2048)
def compile_safe_regex(pattern: str, flags: int = 0) -> re.Pattern[str] | None:
    """Compile a pattern only if it satisfies length and nested-quantifier guards."""
    if not isinstance(pattern, str) or not pattern or len(pattern) > MAX_REGEX_LEN:
        return None
    if _QUANTIFIED_GROUP_RE.search(pattern):
        return None
    try:
        return re.compile(pattern, flags=flags)
    except re.error:
        return None
