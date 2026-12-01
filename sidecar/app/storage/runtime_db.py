"""Application-private SQLite WAL storage for the 4 runtime tables."""

from __future__ import annotations

import asyncio
import json
import pathlib
from datetime import datetime, timedelta, timezone
from typing import Any

import aiosqlite


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class RuntimeDB:
    """Async SQLite WAL store for workspaces, request_logs, example_versions, and debug_history."""

    def __init__(self, db_path: pathlib.Path | str) -> None:
        self.db_path = pathlib.Path(db_path)
        self._write_lock = asyncio.Lock()

    async def _connect(self) -> aiosqlite.Connection:
        conn = await aiosqlite.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = aiosqlite.Row
        await conn.execute("PRAGMA journal_mode=WAL;")
        await conn.execute("PRAGMA busy_timeout=5000;")
        await conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    async def init(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        async with self._write_lock:
            conn = await self._connect()
            try:
                await conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS workspaces (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        folder_path TEXT NOT NULL UNIQUE,
                        last_port INTEGER,
                        local_port_override INTEGER,
                        lan_override INTEGER,
                        auto_start INTEGER NOT NULL DEFAULT 0,
                        is_pinned INTEGER NOT NULL DEFAULT 0,
                        server_url TEXT NOT NULL DEFAULT '',
                        remote_project_id INTEGER,
                        last_synced_at TEXT,
                        last_sync_api_hashes TEXT NOT NULL DEFAULT '{}',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS request_logs (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        workspace_id INTEGER REFERENCES workspaces(id) ON DELETE CASCADE,
                        port INTEGER NOT NULL,
                        method TEXT NOT NULL,
                        path TEXT NOT NULL,
                        status_code INTEGER NOT NULL,
                        latency_ms INTEGER NOT NULL DEFAULT 0,
                        match_source TEXT NOT NULL DEFAULT 'miss',
                        matched_example_name TEXT NOT NULL DEFAULT '',
                        request_snapshot TEXT NOT NULL DEFAULT '{}',
                        response_snapshot TEXT NOT NULL DEFAULT '{}',
                        created_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_logs_ws_created ON request_logs(workspace_id, id DESC);

                    CREATE TABLE IF NOT EXISTS example_versions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                        api_key TEXT NOT NULL,
                        stub_slug TEXT NOT NULL,
                        content_snapshot TEXT NOT NULL,
                        created_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_versions_lookup ON example_versions(workspace_id, api_key, stub_slug, id DESC);

                    CREATE TABLE IF NOT EXISTS debug_history (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        workspace_id INTEGER REFERENCES workspaces(id) ON DELETE CASCADE,
                        method TEXT NOT NULL,
                        url TEXT NOT NULL,
                        headers_json TEXT NOT NULL DEFAULT '{}',
                        body_text TEXT NOT NULL DEFAULT '',
                        env_id TEXT NOT NULL DEFAULT '',
                        last_response_json TEXT NOT NULL DEFAULT '{}',
                        updated_at TEXT NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_debug_history_updated ON debug_history(id DESC);
                    """
                )
                await conn.commit()
            finally:
                await conn.close()

    @staticmethod
    def _row_to_ws(row: aiosqlite.Row) -> dict[str, Any]:
        return {
            "id": int(row["id"]),
            "name": row["name"],
            "folder_path": row["folder_path"],
            "last_port": row["last_port"],
            "local_port_override": row["local_port_override"],
            "lan_override": None if row["lan_override"] is None else bool(row["lan_override"]),
            "auto_start": bool(row["auto_start"]),
            "is_pinned": bool(row["is_pinned"]),
            "server_url": row["server_url"],
            "remote_project_id": row["remote_project_id"],
            "last_synced_at": row["last_synced_at"],
            "last_sync_api_hashes": json.loads(row["last_sync_api_hashes"] or "{}"),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    async def upsert_workspace(
        self,
        *,
        name: str,
        folder_path: str,
        local_port_override: int | None = None,
        lan_override: bool | None = None,
        last_port: int | None = None,
    ) -> dict[str, Any]:
        norm_path = str(pathlib.Path(folder_path).resolve())
        now = _utc_now_iso()
        async with self._write_lock:
            conn = await self._connect()
            try:
                cur = await conn.execute(
                    "SELECT * FROM workspaces WHERE folder_path = ?", (norm_path,)
                )
                existing = await cur.fetchone()
                if existing is None:
                    cur = await conn.execute(
                        """
                        INSERT INTO workspaces (
                            name, folder_path, last_port, local_port_override, lan_override,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            name,
                            norm_path,
                            last_port,
                            local_port_override,
                            None if lan_override is None else int(lan_override),
                            now,
                            now,
                        ),
                    )
                    ws_id = cur.lastrowid
                else:
                    ws_id = existing["id"]
                    await conn.execute(
                        "UPDATE workspaces SET name = ?, updated_at = ? WHERE id = ?",
                        (name, now, ws_id),
                    )
                await conn.commit()
                cur = await conn.execute("SELECT * FROM workspaces WHERE id = ?", (ws_id,))
                row = await cur.fetchone()
                assert row is not None
                return self._row_to_ws(row)
            finally:
                await conn.close()

    async def get_workspace(self, workspace_id: int) -> dict[str, Any] | None:
        conn = await self._connect()
        try:
            cur = await conn.execute("SELECT * FROM workspaces WHERE id = ?", (workspace_id,))
            row = await cur.fetchone()
            return self._row_to_ws(row) if row is not None else None
        finally:
            await conn.close()

    async def list_workspaces(self) -> list[dict[str, Any]]:
        conn = await self._connect()
        try:
            cur = await conn.execute(
                "SELECT * FROM workspaces ORDER BY is_pinned DESC, id ASC"
            )
            return [self._row_to_ws(r) for r in await cur.fetchall()]
        finally:
            await conn.close()

    async def set_port_override(
        self,
        workspace_id: int,
        *,
        port: int | None,
        lan_override: bool | None = None,
        last_port: int | None = None,
    ) -> None:
        now = _utc_now_iso()
        async with self._write_lock:
            conn = await self._connect()
            try:
                await conn.execute(
                    """
                    UPDATE workspaces
                    SET local_port_override = ?,
                        lan_override = COALESCE(?, lan_override),
                        last_port = COALESCE(?, last_port),
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        port,
                        None if lan_override is None else int(lan_override),
                        last_port,
                        now,
                        workspace_id,
                    ),
                )
                await conn.commit()
            finally:
                await conn.close()

    async def remove_workspace(self, workspace_id: int) -> None:
        async with self._write_lock:
            conn = await self._connect()
            try:
                await conn.execute("DELETE FROM workspaces WHERE id = ?", (workspace_id,))
                await conn.commit()
            finally:
                await conn.close()

    async def append_request_log(
        self,
        entry: dict[str, Any],
        *,
        max_rows: int = 5000,
        retention_days: int = 14,
    ) -> int:
        now = _utc_now_iso()
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, retention_days))).isoformat()
        req_snap = entry.get("request_snapshot")
        resp_snap = entry.get("response_snapshot")
        req_str = req_snap if isinstance(req_snap, str) else json.dumps(req_snap or {}, ensure_ascii=False)
        resp_str = resp_snap if isinstance(resp_snap, str) else json.dumps(resp_snap or {}, ensure_ascii=False)

        async with self._write_lock:
            conn = await self._connect()
            try:
                cur = await conn.execute(
                    """
                    INSERT INTO request_logs (
                        workspace_id, port, method, path, status_code, latency_ms,
                        match_source, matched_example_name, request_snapshot, response_snapshot, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        entry.get("workspace_id"),
                        int(entry.get("port") or 0),
                        str(entry.get("method") or "GET").upper(),
                        str(entry.get("path") or "/"),
                        int(entry.get("status_code") or 200),
                        int(entry.get("latency_ms") or 0),
                        str(entry.get("match_source") or "miss"),
                        str(entry.get("matched_example_name") or ""),
                        req_str,
                        resp_str,
                        now,
                    ),
                )
                row_id = int(cur.lastrowid or 0)
                await conn.execute("DELETE FROM request_logs WHERE created_at < ?", (cutoff,))
                if max_rows > 0:
                    await conn.execute(
                        """
                        DELETE FROM request_logs
                        WHERE id NOT IN (
                            SELECT id FROM request_logs ORDER BY id DESC LIMIT ?
                        )
                        """,
                        (max_rows,),
                    )
                await conn.commit()
                return row_id
            finally:
                await conn.close()

    async def query_request_logs(
        self,
        *,
        workspace_id: int | None = None,
        match_source: str | None = None,
        method: str | None = None,
        path_contains: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> tuple[list[dict[str, Any]], int]:
        where: list[str] = []
        params: list[Any] = []
        if workspace_id is not None:
            where.append("workspace_id = ?")
            params.append(workspace_id)
        if match_source:
            where.append("match_source = ?")
            params.append(match_source)
        if method:
            where.append("method = ?")
            params.append(method.upper())
        if path_contains:
            where.append("path LIKE ?")
            params.append(f"%{path_contains}%")
        clause = f"WHERE {' AND '.join(where)}" if where else ""

        conn = await self._connect()
        try:
            cur_cnt = await conn.execute(f"SELECT COUNT(*) FROM request_logs {clause}", params)
            total = int((await cur_cnt.fetchone())[0])
            cur = await conn.execute(
                f"SELECT * FROM request_logs {clause} ORDER BY id DESC LIMIT ? OFFSET ?",
                [*params, limit, offset],
            )
            items = [
                {
                    "id": int(r["id"]),
                    "workspace_id": r["workspace_id"],
                    "port": int(r["port"]),
                    "method": r["method"],
                    "path": r["path"],
                    "status_code": int(r["status_code"]),
                    "latency_ms": int(r["latency_ms"]),
                    "match_source": r["match_source"],
                    "matched_example_name": r["matched_example_name"],
                    "request_snapshot": json.loads(r["request_snapshot"] or "{}"),
                    "response_snapshot": json.loads(r["response_snapshot"] or "{}"),
                    "created_at": r["created_at"],
                }
                for r in await cur.fetchall()
            ]
            return items, total
        finally:
            await conn.close()

    async def clear_request_logs(self, workspace_id: int | None = None) -> None:
        async with self._write_lock:
            conn = await self._connect()
            try:
                if workspace_id is None:
                    await conn.execute("DELETE FROM request_logs")
                else:
                    await conn.execute("DELETE FROM request_logs WHERE workspace_id = ?", (workspace_id,))
                await conn.commit()
            finally:
                await conn.close()

    async def save_debug_history(self, entry: dict[str, Any], *, max_rows: int = 200) -> int:
        now = _utc_now_iso()
        async with self._write_lock:
            conn = await self._connect()
            try:
                cur = await conn.execute(
                    """
                    INSERT INTO debug_history (
                        workspace_id, method, url, headers_json, body_text,
                        env_id, last_response_json, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        entry.get("workspace_id"),
                        str(entry.get("method") or "GET").upper(),
                        str(entry.get("url") or ""),
                        str(entry.get("headers_json") or "{}"),
                        str(entry.get("body_text") or ""),
                        str(entry.get("env_id") or ""),
                        str(entry.get("last_response_json") or "{}"),
                        now,
                    ),
                )
                row_id = int(cur.lastrowid or 0)
                await conn.execute(
                    """
                    DELETE FROM debug_history
                    WHERE id NOT IN (
                        SELECT id FROM debug_history ORDER BY id DESC LIMIT ?
                    )
                    """,
                    (max_rows,),
                )
                await conn.commit()
                return row_id
            finally:
                await conn.close()

    async def list_debug_history(
        self,
        *,
        workspace_id: int | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        conn = await self._connect()
        try:
            if workspace_id is None:
                cur = await conn.execute(
                    "SELECT * FROM debug_history ORDER BY id DESC LIMIT ?", (limit,)
                )
            else:
                cur = await conn.execute(
                    "SELECT * FROM debug_history WHERE workspace_id = ? OR workspace_id IS NULL ORDER BY id DESC LIMIT ?",
                    (workspace_id, limit),
                )
            return [
                {
                    "id": int(r["id"]),
                    "workspace_id": r["workspace_id"],
                    "method": r["method"],
                    "url": r["url"],
                    "headers_json": r["headers_json"],
                    "body_text": r["body_text"],
                    "env_id": r["env_id"],
                    "last_response_json": r["last_response_json"],
                    "updated_at": r["updated_at"],
                }
                for r in await cur.fetchall()
            ]
        finally:
            await conn.close()

    async def delete_debug_history(self, item_id: int) -> None:
        async with self._write_lock:
            conn = await self._connect()
            try:
                await conn.execute("DELETE FROM debug_history WHERE id = ?", (item_id,))
                await conn.commit()
            finally:
                await conn.close()

    async def save_example_version(
        self,
        *,
        workspace_id: int,
        api_key: str,
        stub_slug: str,
        content_snapshot: str,
        max_versions: int = 50,
    ) -> int:
        now = _utc_now_iso()
        async with self._write_lock:
            conn = await self._connect()
            try:
                cur = await conn.execute(
                    """
                    INSERT INTO example_versions (
                        workspace_id, api_key, stub_slug, content_snapshot, created_at
                    ) VALUES (?, ?, ?, ?, ?)
                    """,
                    (workspace_id, api_key, stub_slug, content_snapshot, now),
                )
                row_id = int(cur.lastrowid or 0)
                await conn.execute(
                    """
                    DELETE FROM example_versions
                    WHERE workspace_id = ? AND api_key = ? AND stub_slug = ?
                      AND id NOT IN (
                          SELECT id FROM example_versions
                          WHERE workspace_id = ? AND api_key = ? AND stub_slug = ?
                          ORDER BY id DESC LIMIT ?
                      )
                    """,
                    (workspace_id, api_key, stub_slug, workspace_id, api_key, stub_slug, max_versions),
                )
                await conn.commit()
                return row_id
            finally:
                await conn.close()

    async def list_example_versions(
        self,
        *,
        workspace_id: int,
        api_key: str,
        stub_slug: str,
    ) -> list[dict[str, Any]]:
        conn = await self._connect()
        try:
            cur = await conn.execute(
                """
                SELECT * FROM example_versions
                WHERE workspace_id = ? AND api_key = ? AND stub_slug = ?
                ORDER BY id DESC
                """,
                (workspace_id, api_key, stub_slug),
            )
            return [
                {
                    "id": int(r["id"]),
                    "workspace_id": int(r["workspace_id"]),
                    "api_key": r["api_key"],
                    "stub_slug": r["stub_slug"],
                    "content_snapshot": r["content_snapshot"],
                    "created_at": r["created_at"],
                }
                for r in await cur.fetchall()
            ]
        finally:
            await conn.close()
