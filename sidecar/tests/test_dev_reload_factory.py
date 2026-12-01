from __future__ import annotations

import pathlib

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.main import create_dev_app


def test_create_dev_app_requires_env_vars(monkeypatch: pytest.MonkeyPatch, tmp_path: pathlib.Path) -> None:
    monkeypatch.delenv("SIMMOCK_DATA_DIR", raising=False)
    monkeypatch.setenv("SIMMOCK_SIDECAR_TOKEN", "dev-token")
    with pytest.raises(RuntimeError, match="SIMMOCK_DATA_DIR"):
        create_dev_app()

    monkeypatch.setenv("SIMMOCK_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("SIMMOCK_SIDECAR_TOKEN", raising=False)
    with pytest.raises(RuntimeError, match="SIMMOCK_SIDECAR_TOKEN"):
        create_dev_app()


def test_create_dev_app_health_and_token_auth(monkeypatch: pytest.MonkeyPatch, tmp_path: pathlib.Path) -> None:
    monkeypatch.setenv("SIMMOCK_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SIMMOCK_SIDECAR_TOKEN", "dev-reload-secret")

    app = create_dev_app()
    assert isinstance(app, FastAPI)

    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"

        unauth = client.post("/api/control/sse-ticket")
        assert unauth.status_code == 401

        authed = client.post(
            "/api/control/sse-ticket",
            headers={"X-Sidecar-Token": "dev-reload-secret"},
        )
        assert authed.status_code == 200
        assert isinstance(authed.json().get("ticket"), str)
