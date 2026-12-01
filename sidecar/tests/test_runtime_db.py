from __future__ import annotations

import aiosqlite
import pytest

from app.storage.runtime_db import RuntimeDB


@pytest.mark.asyncio
async def test_runtime_db_initializes_four_tables_in_wal_mode(tmp_path):
    db_path = tmp_path / "runtime.db"
    db = RuntimeDB(db_path)
    await db.init()

    async with aiosqlite.connect(db_path) as conn:
        cur = await conn.execute("PRAGMA journal_mode;")
        mode = (await cur.fetchone())[0]
        assert str(mode).lower() == "wal"

        cur = await conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
        )
        tables = [row[0] for row in await cur.fetchall()]
        assert tables == ["debug_history", "example_versions", "request_logs", "workspaces"]


@pytest.mark.asyncio
async def test_workspaces_port_override_and_log_and_history_retention(tmp_path):
    db = RuntimeDB(tmp_path / "runtime.db")
    await db.init()

    ws = await db.upsert_workspace(name="Orders", folder_path=str(tmp_path / "orders"))
    assert ws["id"] > 0
    await db.set_port_override(ws["id"], port=9101, lan_override=True)
    ws_list = await db.list_workspaces()
    assert ws_list[0]["local_port_override"] == 9101
    assert ws_list[0]["lan_override"] is True

    # Log retention trims oldest rows beyond max_rows
    for i in range(15):
        await db.append_request_log(
            {
                "workspace_id": ws["id"],
                "port": 9101,
                "method": "GET",
                "path": f"/orders/{i}",
                "status_code": 200,
                "latency_ms": 5,
                "match_source": "stub",
                "matched_example_name": "default",
            },
            max_rows=10,
        )
    logs, total = await db.query_request_logs(workspace_id=ws["id"], limit=50)
    assert total == 10
    assert logs[0]["path"] == "/orders/14"

    # Debug history trims beyond 200 rows
    for i in range(205):
        await db.save_debug_history(
            {
                "workspace_id": ws["id"],
                "method": "GET",
                "url": f"http://127.0.0.1:9101/item/{i}",
                "headers_json": "{}",
                "body_text": "",
                "env_id": "local",
                "last_response_json": "{}",
            }
        )
    hist = await db.list_debug_history(workspace_id=ws["id"], limit=250)
    assert len(hist) == 200
    assert hist[0]["url"].endswith("/item/204")
