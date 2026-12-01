"""Cross-platform lowercase ASCII naming helpers for Git workspace files."""

from __future__ import annotations

import hashlib
import pathlib
import re

_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def api_file_slug(
    method: str,
    path: str,
    existing_slugs: set[str] | None = None,
) -> str:
    """Return a deterministic, case-collision-safe lowercase ASCII slug for an API."""
    m = (method or "get").strip().lower()
    raw_path = (path or "/").strip()
    base = _NON_ALNUM_RE.sub("-", raw_path.lower()).strip("-") or "root"
    base = base[:48].strip("-") or "root"
    digest = hashlib.sha256(f"{m.upper()}:{raw_path}".encode("utf-8")).hexdigest()[:6]
    candidate = f"{m}-{base}-{digest}"
    if existing_slugs and candidate in existing_slugs:
        idx = 2
        while f"{candidate}-{idx}" in existing_slugs:
            idx += 1
        candidate = f"{candidate}-{idx}"
    return candidate


def stub_file_slug(name: str, index: int = 1) -> str:
    """Return a deterministic lowercase ASCII slug for a stub file."""
    clean = _NON_ALNUM_RE.sub("-", (name or "stub").lower()).strip("-") or "stub"
    clean = clean[:40].strip("-") or "stub"
    return f"{index:02d}-{clean}"


def safe_dir_relpath(directory_path: str) -> pathlib.Path:
    """Map an API directory_path (e.g. '/orders/v1') safely under `apis/`."""
    segs = [
        _NON_ALNUM_RE.sub("-", seg.lower()).strip("-") or "dir"
        for seg in (directory_path or "").split("/")
        if seg and seg not in {".", ".."}
    ]
    if not segs:
        return pathlib.Path("apis") / "_root"
    return pathlib.Path("apis").joinpath(*segs)
