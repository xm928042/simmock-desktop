"""Plain-text Git workspace reader/writer with verbatim template support and error isolation."""

from __future__ import annotations

import json
import os
import pathlib
import tempfile
from dataclasses import dataclass, field
from typing import Any

from simmock_engine.matcher.models import ApiSpec, ExampleSpec
from simmock_engine.protocol.schema_v2 import export_to_server_v2, validate_and_normalize_import

from app.workspace.naming import api_file_slug, safe_dir_relpath, stub_file_slug

_GITIGNORE_ENTRIES = (
    ".simmock.local.json",
    "*.local.env",
    ".DS_Store",
)
_FMT_EXT = {
    "json": ".template.json",
    "xml": ".template.xml",
    "html": ".template.html",
    "text": ".template.txt",
}


@dataclass(frozen=True)
class ParseErrorItem:
    """Single broken JSON/metadata file isolated during workspace load."""

    file_path: str
    error: str


@dataclass
class WorkspaceSnapshot:
    """In-memory snapshot of a Git-backed plain-text workspace."""

    root: pathlib.Path
    project: dict[str, Any]
    directories: list[str]
    apis: list[dict[str, Any]]
    parse_errors: list[ParseErrorItem] = field(default_factory=list)
    file_mtimes: dict[str, float] = field(default_factory=dict)

    def to_api_specs(self) -> list[ApiSpec]:
        specs: list[ApiSpec] = []
        for idx, api in enumerate(self.apis):
            ex_specs = tuple(
                ExampleSpec(
                    slug=str(ex.get("slug") or f"stub_{i}"),
                    name=str(ex.get("name") or f"stub_{i}"),
                    match_headers=dict(ex.get("match_headers") or {}),
                    match_query=dict(ex.get("match_query") or {}),
                    match_body=dict(ex.get("match_body") or {}),
                    match_path_params=dict(ex.get("match_path_params") or {}),
                    match_mode=str(ex.get("match_mode") or "all"),
                    sort_order=int(ex.get("sort_order") or i),
                    is_default=bool(ex.get("is_default", False)),
                    status_code=int(ex.get("status_code") or 200),
                    response_headers=dict(ex.get("response_headers") or {}),
                    response_body=str(ex.get("response_body") or ""),
                    response_format=str(ex.get("response_format") or "json"),
                    response_delay=int(ex.get("response_delay") or 0),
                    delay_strategy=str(ex.get("delay_strategy") or "fixed"),
                    delay_min=int(ex.get("delay_min") or 0),
                    delay_max=int(ex.get("delay_max") or 0),
                    asset_delivery=str(ex.get("asset_delivery") or "inline"),
                    is_recorded=bool(ex.get("is_recorded", False)),
                    pre_steps=list(ex.get("pre_steps") or []),
                    created_order=i,
                )
                for i, ex in enumerate(api.get("examples") or [])
            )
            specs.append(
                ApiSpec(
                    id_key=str(api.get("slug") or f"{api['method']}:{api['path']}"),
                    method=str(api.get("method") or "GET").upper(),
                    path=str(api.get("path") or "/"),
                    match_type=str(api.get("match_type") or "exact"),
                    priority=int(api.get("priority") or 0),
                    created_order=idx,
                    name=str(api.get("name") or ""),
                    description=str(api.get("description") or ""),
                    directory_path=str(api.get("directory_path") or ""),
                    sort_order=int(api.get("sort_order") or idx),
                    examples=ex_specs,
                    assertions=list(api.get("assertions") or []),
                )
            )
        return specs


def _atomic_write_text(path: pathlib.Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".simmock_tmp_", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _atomic_write_json(path: pathlib.Path, data: Any) -> None:
    _atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


class WorkspaceStore:
    """Reads and writes plain-text workspace folders."""

    def ensure_gitignore(self, root: pathlib.Path) -> None:
        gi_path = root / ".gitignore"
        existing = gi_path.read_text(encoding="utf-8") if gi_path.exists() else ""
        lines = existing.splitlines()
        changed = False
        for entry in _GITIGNORE_ENTRIES:
            if entry not in lines:
                lines.append(entry)
                changed = True
        if changed or not gi_path.exists():
            _atomic_write_text(gi_path, "\n".join(line for line in lines if line != "") + "\n")

    def save_project(self, root: pathlib.Path, project_meta: dict[str, Any]) -> pathlib.Path:
        root.mkdir(parents=True, exist_ok=True)
        (root / "apis" / "_root").mkdir(parents=True, exist_ok=True)
        (root / "bank").mkdir(parents=True, exist_ok=True)
        (root / "assets").mkdir(parents=True, exist_ok=True)
        self.ensure_gitignore(root)

        data = {
            "schema_version": 2,
            "code": str(project_meta.get("code") or root.name.lower() or "default"),
            "name": str(project_meta.get("name") or root.name or "Untitled"),
            "description": str(project_meta.get("description") or ""),
            "base_path": str(project_meta.get("base_path") or ""),
            "default_port": int(project_meta.get("default_port") or 9001),
            "lan_enabled": bool(project_meta.get("lan_enabled", False)),
            "global_headers": dict(project_meta.get("global_headers") or {}),
            "upstream_proxy": dict(project_meta.get("upstream_proxy") or {"enabled": False, "target": "", "record_on_miss": False}),
            "environments": list(project_meta.get("environments") or []),
            "faker_locale": str(project_meta.get("faker_locale") or "zh_CN"),
        }
        proj_file = root / "simmock.project.json"
        _atomic_write_json(proj_file, data)
        return proj_file

    def save_api_and_stub(
        self,
        root: pathlib.Path,
        api_dict: dict[str, Any],
        stub_meta: dict[str, Any] | None = None,
        template_raw: str | None = None,
    ) -> tuple[pathlib.Path, pathlib.Path]:
        self.ensure_gitignore(root)
        dir_path = str(api_dict.get("directory_path") or "")
        method = str(api_dict.get("method") or "GET").upper()
        path = str(api_dict.get("path") or "/")
        slug = str(api_dict.get("slug") or api_file_slug(method, path))
        if "/" in slug or "\\" in slug or ".." in slug:
            raise ValueError(f"Unsafe API slug: {slug}")

        api_dir = root / safe_dir_relpath(dir_path)
        api_file = api_dir / f"{slug}.api.json"
        api_payload = {
            "slug": slug,
            "directory_path": dir_path,
            "method": method,
            "path": path,
            "match_type": str(api_dict.get("match_type") or "exact"),
            "priority": int(api_dict.get("priority") or 0),
            "name": str(api_dict.get("name") or f"{method} {path}"),
            "description": str(api_dict.get("description") or ""),
            "sort_order": int(api_dict.get("sort_order") or 0),
            "pre_steps": list(api_dict.get("pre_steps") or []),
            "post_steps": list(api_dict.get("post_steps") or []),
            "assertions": list(api_dict.get("assertions") or []),
        }
        _atomic_write_json(api_file, api_payload)

        stubs_dir = api_dir / f"{slug}.stubs"
        stubs_dir.mkdir(parents=True, exist_ok=True)
        meta = dict(stub_meta or {"name": "default", "is_default": True})
        s_slug = str(meta.get("slug") or stub_file_slug(str(meta.get("name") or "default"), 1))
        if "/" in s_slug or "\\" in s_slug or ".." in s_slug:
            raise ValueError(f"Unsafe stub slug: {s_slug}")
        fmt = str(meta.get("response_format") or "json").lower()
        tpl_ext = _FMT_EXT.get(fmt, ".template.txt")
        tpl_filename = f"{s_slug}{tpl_ext}"

        meta_payload = {
            "slug": s_slug,
            "name": str(meta.get("name") or "default"),
            "match_headers": dict(meta.get("match_headers") or {}),
            "match_query": dict(meta.get("match_query") or {}),
            "match_body": dict(meta.get("match_body") or {}),
            "match_mode": str(meta.get("match_mode") or "all"),
            "match_path_params": dict(meta.get("match_path_params") or {}),
            "pre_steps": list(meta.get("pre_steps") or []),
            "status_code": int(meta.get("status_code") if meta.get("status_code") is not None else 200),
            "response_headers": dict(meta.get("response_headers") or {}),
            "response_format": fmt,
            "response_body_file": tpl_filename,
            "response_delay": int(meta.get("response_delay") or 0),
            "delay_strategy": str(meta.get("delay_strategy") or "fixed"),
            "delay_min": int(meta.get("delay_min") or 0),
            "delay_max": int(meta.get("delay_max") or 0),
            "asset_delivery": str(meta.get("asset_delivery") or "inline"),
            "is_recorded": bool(meta.get("is_recorded", False)),
            "sort_order": int(meta.get("sort_order") or 0),
            "is_default": bool(meta.get("is_default", False)),
        }
        _atomic_write_json(stubs_dir / f"{s_slug}.meta.json", meta_payload)

        raw_body = template_raw if template_raw is not None else str(meta.get("response_body") or "{}")
        body_to_write = raw_body
        if fmt == "json":
            try:
                parsed = json.loads(raw_body)
                body_to_write = json.dumps(parsed, ensure_ascii=False, indent=2) + "\n"
            except Exception:
                # Verbatim fallback for drafts with unquoted ${expr}
                body_to_write = raw_body

        tpl_path = stubs_dir / tpl_filename
        _atomic_write_text(tpl_path, body_to_write)
        return api_file, tpl_path

    def load(self, root: pathlib.Path) -> WorkspaceSnapshot:
        root = pathlib.Path(root).resolve()
        parse_errors: list[ParseErrorItem] = []
        file_mtimes: dict[str, float] = {}

        proj_file = root / "simmock.project.json"
        project: dict[str, Any] = {
            "code": root.name.lower() or "default",
            "name": root.name or "Untitled",
            "description": "",
            "base_path": "",
            "default_port": 9001,
            "lan_enabled": False,
            "global_headers": {},
            "upstream_proxy": {"enabled": False, "target": "", "record_on_miss": False},
            "environments": [],
            "faker_locale": "zh_CN",
        }
        if proj_file.exists():
            file_mtimes[str(proj_file)] = proj_file.stat().st_mtime
            try:
                loaded = json.loads(proj_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    project.update(loaded)
                else:
                    parse_errors.append(ParseErrorItem(str(proj_file), "Project root must be JSON object"))
            except Exception as exc:
                parse_errors.append(ParseErrorItem(str(proj_file), str(exc)))

        apis: list[dict[str, Any]] = []
        directories: set[str] = set()
        apis_root = root / "apis"
        if apis_root.exists():
            for api_file in sorted(apis_root.rglob("*.api.json")):
                file_mtimes[str(api_file)] = api_file.stat().st_mtime
                try:
                    api_obj = json.loads(api_file.read_text(encoding="utf-8"))
                    if not isinstance(api_obj, dict):
                        raise ValueError("API file must be a JSON object")
                except Exception as exc:
                    parse_errors.append(ParseErrorItem(str(api_file), str(exc)))
                    continue

                slug = str(api_obj.get("slug") or api_file.name.removesuffix(".api.json"))
                api_obj["slug"] = slug
                dir_path = str(api_obj.get("directory_path") or "")
                if dir_path:
                    directories.add(dir_path)

                stubs_dir = api_file.parent / f"{slug}.stubs"
                examples: list[dict[str, Any]] = []
                if stubs_dir.exists():
                    for meta_file in sorted(stubs_dir.glob("*.meta.json")):
                        file_mtimes[str(meta_file)] = meta_file.stat().st_mtime
                        try:
                            meta_obj = json.loads(meta_file.read_text(encoding="utf-8"))
                            if not isinstance(meta_obj, dict):
                                raise ValueError("Stub meta must be a JSON object")
                        except Exception as exc:
                            parse_errors.append(ParseErrorItem(str(meta_file), str(exc)))
                            continue
                        s_slug = str(meta_obj.get("slug") or meta_file.name.removesuffix(".meta.json"))
                        meta_obj["slug"] = s_slug
                        tpl_name = str(meta_obj.get("response_body_file") or "")
                        tpl_file = stubs_dir / tpl_name if tpl_name else None
                        if tpl_file and tpl_file.exists():
                            file_mtimes[str(tpl_file)] = tpl_file.stat().st_mtime
                            meta_obj["response_body"] = tpl_file.read_text(encoding="utf-8")
                        else:
                            meta_obj["response_body"] = str(meta_obj.get("response_body") or "")
                        examples.append(meta_obj)
                examples.sort(key=lambda e: (int(e.get("sort_order") or 0), str(e.get("slug") or "")))
                api_obj["examples"] = examples
                apis.append(api_obj)

        apis.sort(key=lambda a: (int(a.get("sort_order") or 0), str(a.get("slug") or "")))
        return WorkspaceSnapshot(
            root=root,
            project=project,
            directories=sorted(directories),
            apis=apis,
            parse_errors=parse_errors,
            file_mtimes=file_mtimes,
        )

    def delete_api(self, root: pathlib.Path, slug: str) -> bool:
        apis_root = pathlib.Path(root) / "apis"
        if not apis_root.exists():
            return False
        for api_file in apis_root.rglob(f"{slug}.api.json"):
            stubs_dir = api_file.parent / f"{slug}.stubs"
            if stubs_dir.exists():
                for child in stubs_dir.iterdir():
                    child.unlink(missing_ok=True)
                stubs_dir.rmdir()
            api_file.unlink(missing_ok=True)
            return True
        return False

    def to_server_v2_payload(self, root: pathlib.Path) -> dict[str, Any]:
        snap = self.load(root)
        return export_to_server_v2(snap.project, snap.apis, snap.directories)

    def import_from_v2_payload(
        self,
        root: pathlib.Path,
        payload: dict[str, Any],
        conflict_strategy: str = "rename",
    ) -> dict[str, int]:
        norm = validate_and_normalize_import(payload)
        snap = self.load(root)
        existing_by_key = {(a["method"].upper(), a["path"]): a for a in snap.apis}
        taken_paths = {(a["method"].upper(), a["path"]) for a in snap.apis}

        created = 0
        updated = 0
        skipped = 0

        for api in norm["apis"]:
            key = (api["method"].upper(), api["path"])
            target_path = api["path"]
            target_slug: str | None = None

            if key in existing_by_key:
                if conflict_strategy == "skip":
                    skipped += 1
                    continue
                if conflict_strategy == "overwrite":
                    old_slug = existing_by_key[key]["slug"]
                    self.delete_api(root, old_slug)
                    target_slug = old_slug
                    updated += 1
                else:
                    suffix = "-copy"
                    candidate = f"{target_path}{suffix}"
                    idx = 2
                    while (api["method"].upper(), candidate) in taken_paths:
                        candidate = f"{target_path}-copy-{idx}"
                        idx += 1
                    target_path = candidate
                    created += 1
            else:
                created += 1

            taken_paths.add((api["method"].upper(), target_path))
            api_copy = dict(api, path=target_path)
            if target_slug:
                api_copy["slug"] = target_slug

            examples = api_copy.get("examples") or [{"name": "default", "status_code": 200, "response_body": "{}", "is_default": True}]
            for idx, ex in enumerate(examples, start=1):
                ex_copy = dict(ex, slug=stub_file_slug(str(ex.get("name") or "stub"), idx))
                self.save_api_and_stub(root, api_copy, ex_copy, str(ex_copy.get("response_body") or ""))

        return {"created": created, "updated": updated, "skipped": skipped}
