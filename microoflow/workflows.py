from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

from .reloader import IGNORED_DIR_NAMES

WORKFLOW_SUFFIX = ".flow.json"
MAX_WORKFLOW_NAME_LEN = 80
_VALID_WORKFLOW_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$")
_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)


class WorkflowStorageError(ValueError):
    """Raised when a saved workflow request is invalid, missing, or conflicts."""

    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


def _strip_ignored_ancestor(path: Path) -> Path:
    """Returns the directory above the outermost ignored dir (e.g. .venv), or path."""
    parts = path.parts
    for idx, part in enumerate(parts):
        if part in IGNORED_DIR_NAMES or part.endswith(".egg-info"):
            if idx > 0:
                return Path(*parts[:idx])
            break
    return path


def resolve_project_root(
    *,
    module_file: Path | None = None,
    module_name: str | None = None,
    cwd: Path | None = None,
) -> Path:
    """Determines the project root directory independently of caller working directory."""
    resolved_file: Path | None = None
    resolved_mod_name: str | None = module_name

    if module_file is not None and module_file.is_file():
        resolved_file = module_file.resolve()
    else:
        arg0 = sys.argv[0] if sys.argv else ""
        main_mod = sys.modules.get("__main__")
        main_file = getattr(main_mod, "__file__", None)
        main_spec = getattr(main_mod, "__spec__", None)
        spec_name = getattr(main_spec, "name", None)

        if isinstance(main_file, str) and main_file:
            candidate = Path(main_file).resolve()
            is_pytest = "pytest" in candidate.stem.lower() or (
                bool(arg0) and "pytest" in Path(arg0).stem.lower()
            )
            is_cli = spec_name in ("microoflow.cli", "microoflow.__main__") or (
                candidate.parent == Path(__file__).resolve().parent
                and candidate.name in ("cli.py", "__main__.py")
            )
            if not is_pytest and not is_cli and candidate.is_file():
                resolved_file = candidate
                if (
                    resolved_mod_name is None
                    and isinstance(spec_name, str)
                    and spec_name
                    and spec_name != "__main__"
                ):
                    resolved_mod_name = spec_name

    if resolved_file is not None:
        parent_dir = resolved_file.parent
        # If the script lives inside an ignored folder like .venv, anchor above it
        for ancestor in (parent_dir, *parent_dir.parents):
            if ancestor.name in IGNORED_DIR_NAMES or ancestor.name.endswith(".egg-info"):
                stripped = _strip_ignored_ancestor(parent_dir)
                if stripped != parent_dir:
                    return stripped.resolve()
                break

        # For package modules (e.g. pkg/__init__.py or pkg.sub.app), walk up to the import root
        dot_depth = resolved_mod_name.count(".") if resolved_mod_name else 0
        init_depth = 1 if resolved_file.name == "__init__.py" else 0
        total_depth = dot_depth + init_depth
        if total_depth > 0:
            root = parent_dir
            for _ in range(total_depth):
                if root.parent == root:
                    break
                root = root.parent
            return root.resolve()

        return parent_dir.resolve()

    return (cwd or Path.cwd()).resolve()


def normalize_workflow_name(raw: Any) -> str:
    """Validates and normalizes a user-supplied workflow name (without extension)."""
    if not isinstance(raw, str):
        raise WorkflowStorageError("Workflow name must be a string.", status_code=400)

    name = raw.strip()
    low = name.lower()
    if low.endswith(WORKFLOW_SUFFIX):
        name = name[: -len(WORKFLOW_SUFFIX)].strip()
    elif low.endswith(".json"):
        name = name[: -len(".json")].strip()

    if not name:
        raise WorkflowStorageError("Workflow name cannot be empty.", status_code=400)
    if len(name) > MAX_WORKFLOW_NAME_LEN:
        raise WorkflowStorageError(
            f"Workflow name cannot exceed {MAX_WORKFLOW_NAME_LEN} characters.",
            status_code=400,
        )
    if "/" in name or "\\" in name or "\x00" in name or ".." in name:
        raise WorkflowStorageError("Workflow name contains invalid characters.", status_code=400)
    if name.startswith(".") or name.endswith("."):
        raise WorkflowStorageError(
            "Workflow name cannot start or end with a period.", status_code=400
        )
    if not _VALID_WORKFLOW_NAME_RE.match(name):
        raise WorkflowStorageError(
            "Workflow name may only use letters, numbers, spaces, '-', '_', and '.'.",
            status_code=400,
        )
    stem_head = name.split(".", 1)[0].strip().upper()
    if stem_head in _WINDOWS_RESERVED_NAMES:
        raise WorkflowStorageError(
            f"'{name}' is a reserved system name.", status_code=400
        )
    return name


def _reject_non_finite_json(constant: str) -> Any:
    raise WorkflowStorageError(
        f"Workflow JSON cannot contain non-finite value '{constant}'.",
        status_code=400,
    )


def _validate_workflow_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise WorkflowStorageError("Workflow payload must be a JSON object.", status_code=400)
    nodes = payload.get("nodes")
    edges = payload.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list):
        raise WorkflowStorageError(
            "Workflow payload must include 'nodes' and 'edges' lists.",
            status_code=400,
        )
    if not all(isinstance(n, dict) for n in nodes) or not all(
        isinstance(e, dict) for e in edges
    ):
        raise WorkflowStorageError(
            "Every entry in 'nodes' and 'edges' must be a JSON object.",
            status_code=400,
        )
    return {
        "version": payload.get("version", 1) if isinstance(payload.get("version"), int) else 1,
        "nodes": nodes,
        "edges": edges,
    }


class WorkflowStore:
    """Stores named .flow.json workflows strictly within a fixed project directory."""

    def __init__(self, workflows_dir: Path) -> None:
        self._dir = Path(workflows_dir).resolve()
        self._lock = threading.Lock()

    @property
    def workflows_dir(self) -> Path:
        return self._dir

    def set_workflows_dir(self, workflows_dir: Path) -> None:
        with self._lock:
            self._dir = Path(workflows_dir).resolve()

    def _resolve_workflow_path(self, raw_name: Any) -> tuple[str, Path]:
        clean_name = normalize_workflow_name(raw_name)
        root = self._dir.resolve()
        raw_path = root / f"{clean_name}{WORKFLOW_SUFFIX}"
        if raw_path.is_symlink():
            raise WorkflowStorageError("Symlinked workflow files are not allowed.", status_code=400)
        candidate = raw_path.resolve()
        if candidate.parent != root or not candidate.is_relative_to(root):
            raise WorkflowStorageError("Invalid workflow path.", status_code=400)
        return clean_name, raw_path

    def list_workflows(self) -> list[dict[str, Any]]:
        with self._lock:
            root = self._dir.resolve()
            if not root.is_dir():
                return []

            items: list[dict[str, Any]] = []
            for entry in root.iterdir():
                if not entry.name.endswith(WORKFLOW_SUFFIX) or entry.is_symlink():
                    continue
                try:
                    resolved = entry.resolve()
                    if resolved.parent != root or not resolved.is_file():
                        continue
                    stem = entry.name[: -len(WORKFLOW_SUFFIX)]
                    normalize_workflow_name(stem)
                    stat = resolved.stat()
                except (OSError, WorkflowStorageError):
                    continue
                items.append(
                    {
                        "name": stem,
                        "filename": entry.name,
                        "updated_at": stat.st_mtime,
                    }
                )
            items.sort(key=lambda item: (item["name"].casefold(), item["name"]))
            return items

    def load_workflow(self, raw_name: Any) -> dict[str, Any]:
        with self._lock:
            clean_name, path = self._resolve_workflow_path(raw_name)
            if not path.is_file():
                raise WorkflowStorageError(
                    f"Saved workflow '{clean_name}' was not found.", status_code=404
                )
            try:
                raw_text = path.read_text(encoding="utf-8-sig")
                data = json.loads(raw_text, parse_constant=_reject_non_finite_json)
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise WorkflowStorageError(
                    f"Failed to read workflow '{clean_name}': {exc}", status_code=400
                ) from exc
            validated = _validate_workflow_payload(data)
            return {"name": clean_name, "filename": path.name, "workflow": validated}

    def save_workflow(
        self, raw_name: Any, payload: Any, *, overwrite: bool = True
    ) -> dict[str, Any]:
        validated = _validate_workflow_payload(payload)
        try:
            text = json.dumps(validated, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
        except (TypeError, ValueError) as exc:
            raise WorkflowStorageError(
                f"Workflow payload is not JSON-serializable: {exc}", status_code=400
            ) from exc

        with self._lock:
            clean_name, path = self._resolve_workflow_path(raw_name)
            root = self._dir.resolve()
            root.mkdir(parents=True, exist_ok=True)
            if not overwrite and path.exists():
                raise WorkflowStorageError(
                    f"Workflow '{clean_name}' already exists.", status_code=409
                )

            fd, tmp_name = tempfile.mkstemp(
                prefix=".microoflow_", suffix=".tmp", dir=str(root)
            )
            tmp_path = Path(tmp_name)
            try:
                with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                    handle.write(text)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_path, path)
            except Exception:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
                raise

            return {"name": clean_name, "filename": path.name}

    def rename_workflow(self, old_raw_name: Any, new_raw_name: Any) -> dict[str, Any]:
        with self._lock:
            old_clean, old_path = self._resolve_workflow_path(old_raw_name)
            new_clean, new_path = self._resolve_workflow_path(new_raw_name)

            if not old_path.is_file():
                raise WorkflowStorageError(
                    f"Saved workflow '{old_clean}' was not found.", status_code=404
                )
            if old_clean == new_clean:
                return {"name": new_clean, "filename": new_path.name}

            if new_path.exists() and not os.path.samefile(old_path, new_path):
                raise WorkflowStorageError(
                    f"Workflow '{new_clean}' already exists.", status_code=409
                )

            os.replace(old_path, new_path)
            return {"name": new_clean, "filename": new_path.name}

    def delete_workflow(self, raw_name: Any) -> dict[str, Any]:
        with self._lock:
            clean_name, path = self._resolve_workflow_path(raw_name)
            if not path.is_file():
                raise WorkflowStorageError(
                    f"Saved workflow '{clean_name}' was not found.", status_code=404
                )
            path.unlink()
            return {"deleted": True, "name": clean_name}
