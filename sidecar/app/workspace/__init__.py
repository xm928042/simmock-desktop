"""Git-friendly plain-text workspace reader, writer, and file watcher."""

from app.workspace.demo import ensure_demo_workspace
from app.workspace.io import ParseErrorItem, WorkspaceSnapshot, WorkspaceStore
from app.workspace.naming import api_file_slug, safe_dir_relpath, stub_file_slug

__all__ = [
    "ParseErrorItem",
    "WorkspaceSnapshot",
    "WorkspaceStore",
    "api_file_slug",
    "ensure_demo_workspace",
    "safe_dir_relpath",
    "stub_file_slug",
]
