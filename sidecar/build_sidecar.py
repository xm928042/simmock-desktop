"""Cross-platform PyInstaller packager for SimMock Desktop Sidecar."""

from __future__ import annotations

import argparse
import pathlib
import platform
import shutil
import subprocess
import sys
import tempfile


REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SIDECAR_DIR = pathlib.Path(__file__).resolve().parent
ENGINE_SRC = REPO_ROOT / "packages" / "simmock-engine"
BINARIES_DIR = REPO_ROOT / "src-tauri" / "binaries"

HIDDEN_IMPORTS = [
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "watchfiles",
    "sqlite3",
    "aiosqlite",
    "jwt",
    "jsonpath_ng",
    "faker",
    "httpx",
    "yaml",
    "simmock_engine",
]


def detect_rust_target_triple(system: str | None = None, machine: str | None = None) -> str:
    sys_name = (system or platform.system()).lower()
    arch = (machine or platform.machine()).lower()

    if sys_name == "darwin":
        if arch in ("arm64", "aarch64"):
            return "aarch64-apple-darwin"
        return "x86_64-apple-darwin"
    if sys_name == "windows":
        if arch in ("arm64", "aarch64"):
            return "aarch64-pc-windows-msvc"
        return "x86_64-pc-windows-msvc"
    if arch in ("aarch64", "arm64"):
        return "aarch64-unknown-linux-gnu"
    return "x86_64-unknown-linux-gnu"


def sidecar_binary_name(triple: str) -> str:
    ext = ".exe" if "windows" in triple else ""
    return f"simmock-sidecar-{triple}{ext}"


def build_pyinstaller_cmd(triple: str, spec_dir: pathlib.Path | None = None) -> list[str]:
    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--onefile",
        "--noconfirm",
        "--clean",
        "--name",
        f"simmock-sidecar-{triple}",
        "--paths",
        str(SIDECAR_DIR),
        "--paths",
        str(ENGINE_SRC),
    ]
    if spec_dir is not None:
        cmd.extend(["--specpath", str(spec_dir)])
    for mod in HIDDEN_IMPORTS:
        cmd.extend(["--hidden-import", mod])
    cmd.append(str(SIDECAR_DIR / "app" / "main.py"))
    return cmd


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build SimMock sidecar binary for Tauri externalBin")
    parser.add_argument("--target", default=None, help="Override Rust target triple")
    parser.add_argument("--dry-run", action="store_true", help="Validate paths and print command only")
    args = parser.parse_args(argv)

    triple = args.target or detect_rust_target_triple()
    out_name = sidecar_binary_name(triple)
    dest_path = BINARIES_DIR / out_name
    entry = SIDECAR_DIR / "app" / "main.py"
    if not entry.is_file():
        raise FileNotFoundError(f"Sidecar entrypoint missing: {entry}")
    if not (ENGINE_SRC / "simmock_engine").is_dir():
        raise FileNotFoundError(f"Engine source directory missing: {ENGINE_SRC / 'simmock_engine'}")

    if args.dry_run:
        cmd = build_pyinstaller_cmd(triple)
        print(f"TARGET={triple}")
        print(f"DEST={dest_path}")
        print("CMD=" + " ".join(cmd))
        return 0

    with tempfile.TemporaryDirectory(prefix="simmock-pyi-") as tmpdir:
        tmp = pathlib.Path(tmpdir)
        cmd = build_pyinstaller_cmd(triple, spec_dir=tmp)
        subprocess.run(cmd, cwd=SIDECAR_DIR, check=True)
        built = SIDECAR_DIR / "dist" / out_name
        if not built.is_file():
            raise FileNotFoundError(f"Expected PyInstaller artifact not found: {built}")

        BINARIES_DIR.mkdir(parents=True, exist_ok=True)
        shutil.copy2(built, dest_path)
    print(f"BUILT_SIDECAR={dest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
