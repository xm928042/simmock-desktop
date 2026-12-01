"""Part 4 T2 contract, security, and packaging verification tests."""

from __future__ import annotations

import json
import pathlib
import re
import subprocess
import sys

import yaml

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
FRONTEND_BRIDGE = REPO_ROOT / "frontend" / "src" / "services" / "desktopBridge.ts"
TAURI_DIR = REPO_ROOT / "src-tauri"
TAURI_CONF = TAURI_DIR / "tauri.conf.json"
RUST_SRC = TAURI_DIR / "src"


def test_ipc_command_parity_between_frontend_and_rust() -> None:
    bridge_src = FRONTEND_BRIDGE.read_text(encoding="utf-8")
    invoked = set(re.findall(r"tauriInvoke(?:<[^>]+>)?\(\s*'([a-z0-9_]+)'", bridge_src))
    assert len(invoked) == 12, f"Expected 12 frontend IPC calls, got {sorted(invoked)}"

    commands_rs = (RUST_SRC / "commands.rs").read_text(encoding="utf-8")
    declared = set(
        re.findall(r"#\[tauri::command\]\s+pub\s+(?:async\s+)?fn\s+([a-z0-9_]+)", commands_rs)
    )
    assert invoked == declared, f"Mismatch invoked vs declared: {invoked ^ declared}"

    lib_rs = (RUST_SRC / "lib.rs").read_text(encoding="utf-8")
    handler_match = re.search(r"tauri::generate_handler!\[([\s\S]*?)\]", lib_rs)
    assert handler_match is not None
    registered = set(re.findall(r"commands::([a-z0-9_]+)", handler_match.group(1)))
    assert invoked == registered, f"Mismatch invoked vs registered: {invoked ^ registered}"


def test_tauri_config_enforces_desktop_bounds_and_strict_csp() -> None:
    conf = json.loads(TAURI_CONF.read_text(encoding="utf-8"))
    win = conf["app"]["windows"][0]
    assert win["width"] == 1360
    assert win["height"] == 860
    assert win["minWidth"] == 1024
    assert win["minHeight"] == 680

    csp = conf["app"]["security"]["csp"]
    assert "unsafe-eval" not in csp
    assert "http://127.0.0.1:*" in csp
    assert "binaries/simmock-sidecar" in conf["bundle"]["externalBin"]

    for icon_rel in conf["bundle"]["icon"]:
        icon_file = TAURI_DIR / icon_rel
        assert icon_file.is_file(), f"Missing icon asset: {icon_file}"
        assert icon_file.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"


def test_rust_security_hygiene_and_master_theme_bg() -> None:
    for fname in ("commands.rs", "sidecar.rs", "keyring.rs", "tray.rs"):
        src = (RUST_SRC / fname).read_text(encoding="utf-8")
        prod_only = src.split("#[cfg(test)]")[0]
        assert ".unwrap()" not in prod_only, f"Forbidden .unwrap() in production code of {fname}"

    sidecar_rs = (RUST_SRC / "sidecar.rs").read_text(encoding="utf-8")
    assert 'arg("--token")' not in sidecar_rs
    assert 'env("SIMMOCK_SIDECAR_TOKEN", &token)' in sidecar_rs

    commands_rs = (RUST_SRC / "commands.rs").read_text(encoding="utf-8")
    assert "(248, 250, 252)" in commands_rs  # #f8fafc
    assert "(23, 24, 27)" in commands_rs  # #17181b


def test_build_sidecar_dry_run_for_all_platforms() -> None:
    script = REPO_ROOT / "sidecar" / "build_sidecar.py"
    for target in (
        "aarch64-apple-darwin",
        "x86_64-pc-windows-msvc",
        "x86_64-unknown-linux-gnu",
    ):
        res = subprocess.run(
            [sys.executable, str(script), "--dry-run", "--target", target],
            capture_output=True,
            text=True,
            check=False,
        )
        assert res.returncode == 0, res.stderr
        assert f"TARGET={target}" in res.stdout
        if "windows" in target:
            assert f"simmock-sidecar-{target}.exe" in res.stdout


def test_release_workflow_and_docs_present() -> None:
    wf_path = REPO_ROOT / ".github" / "workflows" / "release.yml"
    wf = yaml.safe_load(wf_path.read_text(encoding="utf-8"))
    matrix = wf["jobs"]["build-desktop"]["strategy"]["matrix"]["include"]
    targets = {item["target"] for item in matrix}
    assert {
        "aarch64-apple-darwin",
        "x86_64-apple-darwin",
        "x86_64-pc-windows-msvc",
        "x86_64-unknown-linux-gnu",
    }.issubset(targets)

    readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
    manual = (REPO_ROOT / "docs" / "USER_MANUAL.md").read_text(encoding="utf-8")
    assert "X-Sidecar-Token" in readme
    assert "simmock.json" in manual
    assert "钥匙串" in manual
