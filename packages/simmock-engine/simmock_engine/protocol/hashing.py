"""Deterministic canonical hashing for per-API sync conflict detection."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from simmock_engine.protocol.schema_v2 import serialize_api_v2


def compute_api_canonical_hash(api_v2: dict[str, Any]) -> str:
    """Compute a deterministic SHA-256 hex digest for a normalized API dict."""
    canonical = serialize_api_v2(api_v2)
    encoded = json.dumps(
        canonical,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()
