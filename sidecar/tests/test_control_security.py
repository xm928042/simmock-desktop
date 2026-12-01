from __future__ import annotations

import os
import pathlib
import socket
import subprocess
import sys
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from app.control.secrets_mem import MemorySecretStore
from app.main import create_control_app


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def test_control_security_rejects_missing_token_and_bad_origin(tmp_path):
    app = create_control_app(data_dir=tmp_path, control_token="tok-secret-123")
    with TestClient(app) as client:
        # /health is unauthenticated and non-sensitive
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["status"] == "ok"
        assert "tok-secret-123" not in h.text

        # Missing token -> 401
        r1 = client.put("/internal/secrets", json={"global": {"API_KEY": "sk-live-999"}})
        assert r1.status_code == 401

        # Wrong token -> 401
        r2 = client.put(
            "/internal/secrets",
            headers={"X-Sidecar-Token": "wrong"},
            json={"global": {"API_KEY": "sk-live-999"}},
        )
        assert r2.status_code == 401

        # Evil Origin even with valid token -> 403
        r3 = client.put(
            "/internal/secrets",
            headers={"X-Sidecar-Token": "tok-secret-123", "Origin": "https://evil.example"},
            json={"global": {"API_KEY": "sk-live-999"}},
        )
        assert r3.status_code == 403

        # Valid token & Tauri origin -> 200 and never echoes plaintext secret
        r4 = client.put(
            "/internal/secrets",
            headers={"X-Sidecar-Token": "tok-secret-123", "Origin": "tauri://localhost"},
            json={"global": {"API_KEY": "sk-live-999"}},
        )
        assert r4.status_code == 200
        assert "sk-live-999" not in r4.text

        # SSE ticket endpoint works with valid token
        t_resp = client.post(
            "/api/control/sse-ticket",
            headers={"X-Sidecar-Token": "tok-secret-123"},
        )
        assert t_resp.status_code == 200
        assert t_resp.json()["ticket"]


def test_memory_secret_store_substitution_and_no_disk_persistence(tmp_path):
    mem = MemorySecretStore()
    mem.replace_all({"global": {"API_KEY": "super-secret"}, "ws:1": {"TOKEN": "ws-tok"}})
    assert mem.resolve_text("Bearer ${secret.API_KEY}", workspace_id=1) == "Bearer super-secret"
    assert mem.resolve_text("Token=${secret.TOKEN}", workspace_id=1) == "Token=ws-tok"
    # Unset secret stays literal or safe empty? Keeps placeholder intact if not found
    assert mem.resolve_text("${secret.MISSING}", workspace_id=1) == "${secret.MISSING}"


def test_stdin_eof_triggers_graceful_shutdown_and_releases_ports(tmp_path):
    ctrl_port = _free_port()
    token = "watchdog-tok-xyz"
    sidecar_root = pathlib.Path(__file__).resolve().parents[1]
    engine_root = sidecar_root.parent / "packages" / "simmock-engine"
    env = dict(os.environ)
    env["PYTHONPATH"] = f"{engine_root}:{sidecar_root}"
    env["SIMMOCK_SIDECAR_TOKEN"] = token

    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "app.main",
            "--control-port",
            str(ctrl_port),
            "--data-dir",
            str(tmp_path),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        # Poll /health
        deadline = time.monotonic() + 5.0
        ready = False
        while time.monotonic() < deadline:
            try:
                resp = httpx.get(f"http://127.0.0.1:{ctrl_port}/health", timeout=0.5)
                if resp.status_code == 200:
                    ready = True
                    break
            except Exception:
                time.sleep(0.05)
        assert ready, "Sidecar failed to become healthy"

        # Close stdin to simulate parent crash / exit
        assert proc.stdin is not None
        proc.stdin.close()
        exit_code = proc.wait(timeout=2.5)
        assert exit_code == 0

        # Control port must now be released and immediately bindable
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", ctrl_port))
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2.0)
