"""Shared Sidecar application context and reload wiring."""

from __future__ import annotations

import json
import pathlib
from dataclasses import dataclass, field
from typing import Any

from app.control.secrets_mem import MemorySecretStore
from app.control.security import SseTicketStore
from app.runtime.manager import RuntimeManager
from app.storage.runtime_db import RuntimeDB
from app.traffic.bus import TrafficBus
from app.workspace.io import WorkspaceSnapshot, WorkspaceStore
from app.workspace.watcher import WorkspaceWatcher


@dataclass
class SidecarSettings:
    """Non-sensitive sidecar settings persisted in data_dir/settings.json."""

    outbound_denylist: list[str] = field(default_factory=list)
    log_retention_days: int = 14
    log_max_rows: int = 5000
    language: str = "zh-CN"

    @classmethod
    def load(cls, path: pathlib.Path) -> "SidecarSettings":
        if not path.exists():
            return cls()
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                return cls()
            return cls(
                outbound_denylist=[str(x) for x in (raw.get("outbound_denylist") or []) if str(x).strip()],
                log_retention_days=max(1, int(raw.get("log_retention_days") or 14)),
                log_max_rows=max(100, int(raw.get("log_max_rows") or 5000)),
                language=str(raw.get("language") or "zh-CN"),
            )
        except Exception:
            return cls()

    def save(self, path: pathlib.Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            json.dumps(
                {
                    "outbound_denylist": self.outbound_denylist,
                    "log_retention_days": self.log_retention_days,
                    "log_max_rows": self.log_max_rows,
                    "language": self.language,
                },
                ensure_ascii=False,
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )


@dataclass
class SidecarContext:
    data_dir: pathlib.Path
    db: RuntimeDB
    store: WorkspaceStore
    watcher: WorkspaceWatcher
    runtime: RuntimeManager
    bus: TrafficBus
    secrets: MemorySecretStore
    tickets: SseTicketStore
    settings: SidecarSettings

    async def on_workspace_reloaded(self, workspace_id: int, snapshot: WorkspaceSnapshot) -> None:
        await self.runtime.hot_reload(workspace_id, snapshot)
        self.bus.publish(
            {
                "type": "workspace_reloaded",
                "workspace_id": workspace_id,
                "parse_errors": [{"file_path": e.file_path, "error": e.error} for e in snapshot.parse_errors],
            }
        )
