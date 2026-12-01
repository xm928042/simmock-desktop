"""Memory-only secret store pushed by Tauri Rust keyring manager (never persisted)."""

from __future__ import annotations

import re
from typing import Any

_SECRET_REF_RE = re.compile(r"\$\{\s*secret\.([A-Za-z0-9_.-]+)\s*\}")


class MemorySecretStore:
    """Holds decrypted secrets purely in process RAM."""

    def __init__(self) -> None:
        self._scopes: dict[str, dict[str, str]] = {}

    def replace_all(self, payload: dict[str, dict[str, str]] | Any) -> None:
        if not isinstance(payload, dict):
            return
        cleaned: dict[str, dict[str, str]] = {}
        for scope, mapping in payload.items():
            if not isinstance(scope, str) or not isinstance(mapping, dict):
                continue
            cleaned[scope] = {str(k): str(v) for k, v in mapping.items() if isinstance(k, str)}
        self._scopes = cleaned

    def get_secret(self, key: str, *, workspace_id: int | None = None) -> str | None:
        if workspace_id is not None:
            ws_map = self._scopes.get(f"ws:{workspace_id}") or {}
            if key in ws_map:
                return ws_map[key]
        global_map = self._scopes.get("global") or {}
        return global_map.get(key)

    def resolve_text(self, text: str, *, workspace_id: int | None = None) -> str:
        if not text or "${secret." not in text:
            return text

        def _sub(match: re.Match[str]) -> str:
            key = match.group(1)
            val = self.get_secret(key, workspace_id=workspace_id)
            return val if val is not None else match.group(0)

        return _SECRET_REF_RE.sub(_sub, text)

    def resolve_dict(self, mapping: dict[str, str], *, workspace_id: int | None = None) -> dict[str, str]:
        return {k: self.resolve_text(str(v), workspace_id=workspace_id) for k, v in mapping.items()}

    def all_secret_values(self) -> tuple[str, ...]:
        vals: list[str] = []
        for mapping in self._scopes.values():
            for v in mapping.values():
                if v:
                    vals.append(v)
        return tuple(vals)
