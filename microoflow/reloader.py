from __future__ import annotations

import inspect
import os
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable

from .events import EventBus

IGNORED_DIR_NAMES = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".venv",
        "venv",
        "env",
        "node_modules",
        "dist",
        "build",
        "site-packages",
    }
)


@dataclass(frozen=True, slots=True)
class FileChangeSet:
    added: tuple[Path, ...]
    modified: tuple[Path, ...]
    removed: tuple[Path, ...]

    @property
    def any(self) -> bool:
        return bool(self.added or self.modified or self.removed)

    @property
    def all_paths(self) -> tuple[Path, ...]:
        return self.added + self.modified + self.removed


class FileWatcher:
    """Polling filesystem watcher tracking mtime_ns + size for extensions in roots/files."""

    def __init__(
        self,
        *,
        directories: Iterable[Path] = (),
        files: Iterable[Path] = (),
        extensions: Iterable[str] = (".py",),
        ignored_dirs: frozenset[str] = IGNORED_DIR_NAMES,
    ) -> None:
        self.directories = _dedupe_paths(directories)
        self.files = _dedupe_paths(files)
        self.extensions = frozenset(
            ext.lower() if ext.startswith(".") else f".{ext.lower()}"
            for ext in extensions
        )
        self.ignored_dirs = ignored_dirs
        self._snapshot: dict[Path, tuple[int, int]] = self.scan()

    def scan(self) -> dict[Path, tuple[int, int]]:
        state: dict[Path, tuple[int, int]] = {}

        for directory in self.directories:
            if not directory.is_dir():
                continue
            self._walk_dir(directory, state)

        for file_path in self.files:
            if self.extensions and file_path.suffix.lower() not in self.extensions:
                continue
            stat = _safe_stat(file_path)
            if stat is not None:
                state[file_path] = stat

        return state

    def _walk_dir(self, directory: Path, state: dict[Path, tuple[int, int]]) -> None:
        stack = [directory]
        while stack:
            current = stack.pop()
            try:
                with os.scandir(current) as entries:
                    for entry in entries:
                        name = entry.name
                        try:
                            if entry.is_dir(follow_symlinks=False):
                                if name in self.ignored_dirs or name.endswith(".egg-info"):
                                    continue
                                stack.append(Path(entry.path))
                            elif entry.is_file(follow_symlinks=False):
                                path = Path(entry.path)
                                if self.extensions and path.suffix.lower() not in self.extensions:
                                    continue
                                stat_res = entry.stat(follow_symlinks=False)
                                state[path] = (stat_res.st_mtime_ns, stat_res.st_size)
                        except OSError:
                            continue
            except OSError:
                continue

    def check(self) -> FileChangeSet:
        current = self.scan()
        added = tuple(sorted(p for p in current if p not in self._snapshot))
        removed = tuple(sorted(p for p in self._snapshot if p not in current))
        modified = tuple(
            sorted(
                p
                for p, meta in current.items()
                if p in self._snapshot and self._snapshot[p] != meta
            )
        )
        self._snapshot = current
        return FileChangeSet(added=added, modified=modified, removed=removed)


class StaticWatcher:
    """Watches microoflow static assets and broadcasts SSE live-reload notifications."""

    def __init__(
        self,
        static_dir: Path,
        bus: EventBus,
        *,
        poll_interval: float = 0.25,
        debounce_seconds: float = 0.10,
    ) -> None:
        self.static_dir = static_dir.resolve()
        self.bus = bus
        self.poll_interval = poll_interval
        self.debounce_seconds = debounce_seconds
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._watcher = FileWatcher(
            directories=[self.static_dir],
            extensions=(".html", ".css", ".js"),
        )

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._loop,
            name="microoflow-static-watcher",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=1.5)
        self._thread = None

    def _loop(self) -> None:
        pending_paths: set[Path] = set()
        last_change_ts = 0.0

        while not self._stop_event.wait(self.poll_interval):
            changes = self._watcher.check()
            if changes.any:
                pending_paths.update(changes.all_paths)
                last_change_ts = time.monotonic()
                continue

            if pending_paths and (time.monotonic() - last_change_ts) >= self.debounce_seconds:
                self._emit_changes(sorted(pending_paths))
                pending_paths.clear()

    def _emit_changes(self, paths: list[Path]) -> None:
        rel_files: list[str] = []
        only_css = True
        for path in paths:
            try:
                rel = path.relative_to(self.static_dir).as_posix()
            except ValueError:
                rel = path.name
            rel_files.append(rel)
            if path.suffix.lower() != ".css":
                only_css = False

        kind = "css" if only_css else "reload"
        self.bus.emit("static_changed", {"kind": kind, "files": rel_files})


class ProcessReloader:
    """Supervises a Microoflow server subprocess and restarts it on Python code changes."""

    def __init__(
        self,
        command: list[str],
        *,
        watch_dirs: Iterable[Path] = (),
        watch_files: Iterable[Path] = (),
        cwd: Path | None = None,
        poll_interval: float = 0.25,
        debounce_seconds: float = 0.15,
        suppress_browser_on_reload: bool = True,
        on_reload: Callable[[FileChangeSet], None] | None = None,
    ) -> None:
        self.command = list(command)
        self.cwd = (cwd or Path.cwd()).resolve()
        self.poll_interval = poll_interval
        self.debounce_seconds = debounce_seconds
        self.suppress_browser_on_reload = suppress_browser_on_reload
        self.on_reload = on_reload

        self._watcher = FileWatcher(
            directories=watch_dirs,
            files=watch_files,
            extensions=(".py",),
        )
        self._stop_event = threading.Event()
        self._proc_lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._reloads = 0

    @property
    def reload_count(self) -> int:
        return self._reloads

    def stop(self) -> None:
        self._stop_event.set()
        self._terminate_child()

    def run(self) -> int:
        self._spawn_child(is_reload=False)
        pending_added: list[Path] = []
        pending_modified: list[Path] = []
        pending_removed: list[Path] = []
        last_change_ts = 0.0
        logged_crash = False

        try:
            while not self._stop_event.wait(self.poll_interval):
                changes = self._watcher.check()
                if changes.any:
                    pending_added.extend(changes.added)
                    pending_modified.extend(changes.modified)
                    pending_removed.extend(changes.removed)
                    last_change_ts = time.monotonic()
                    continue

                if (
                    pending_added or pending_modified or pending_removed
                ) and (time.monotonic() - last_change_ts) >= self.debounce_seconds:
                    batch = FileChangeSet(
                        added=tuple(sorted(set(pending_added))),
                        modified=tuple(sorted(set(pending_modified))),
                        removed=tuple(sorted(set(pending_removed))),
                    )
                    pending_added.clear()
                    pending_modified.clear()
                    pending_removed.clear()
                    logged_crash = False
                    self._restart_for_changes(batch)
                    continue

                with self._proc_lock:
                    proc = self._proc
                if proc is not None and proc.poll() is not None and not logged_crash:
                    exit_code = proc.returncode
                    if exit_code != 0:
                        print(
                            f"[Microoflow] Server exited with code {exit_code}. "
                            "Waiting for Python file changes to reload...",
                            flush=True,
                        )
                        logged_crash = True
                    else:
                        # Clean exit (e.g. user/child stopped intentionally)
                        break
        except KeyboardInterrupt:
            print("\nShutting down Microoflow reloader...", flush=True)
        finally:
            self._terminate_child()

        return 0

    def _restart_for_changes(self, changes: FileChangeSet) -> None:
        rel_names = []
        for path in changes.all_paths[:3]:
            try:
                rel_names.append(path.relative_to(self.cwd).as_posix())
            except ValueError:
                rel_names.append(path.name)
        suffix = f" (+{len(changes.all_paths) - 3} more)" if len(changes.all_paths) > 3 else ""
        print(
            f"[Microoflow] Change detected in {', '.join(rel_names)}{suffix}; reloading...",
            flush=True,
        )
        self._terminate_child()
        self._reloads += 1
        if self.on_reload is not None:
            self.on_reload(changes)
        self._spawn_child(is_reload=True)

    def _spawn_child(self, *, is_reload: bool) -> None:
        env = os.environ.copy()
        env["MICROOFLOW_RELOAD_CHILD"] = "1"
        env["MICROOFLOW_CONTROL_STDIN"] = "1"
        if is_reload and self.suppress_browser_on_reload:
            env["MICROOFLOW_NO_BROWSER"] = "1"

        proc = subprocess.Popen(
            self.command,
            cwd=str(self.cwd),
            env=env,
            stdin=subprocess.PIPE,
            text=True,
        )
        with self._proc_lock:
            self._proc = proc

    def _terminate_child(self) -> None:
        with self._proc_lock:
            proc = self._proc
            self._proc = None
        if proc is None:
            return
        if proc.poll() is not None:
            _close_pipe(proc.stdin)
            return

        if proc.stdin is not None:
            try:
                proc.stdin.write("STOP\n")
                proc.stdin.flush()
            except OSError:
                pass
            _close_pipe(proc.stdin)

        try:
            proc.wait(timeout=3.0)
            return
        except subprocess.TimeoutExpired:
            pass

        proc.terminate()
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2.0)


def install_child_shutdown_hook(on_shutdown: Callable[[], None]) -> None:
    """Listens on stdin when launched by ProcessReloader so reload shuts down cleanly."""
    if os.environ.get("MICROOFLOW_CONTROL_STDIN") != "1":
        return

    def _wait_for_stop() -> None:
        try:
            while True:
                line = sys.stdin.readline()
                if line == "" or line.strip().upper() == "STOP":
                    on_shutdown()
                    return
        except Exception:
            on_shutdown()

    threading.Thread(
        target=_wait_for_stop,
        name="microoflow-reloader-ctl",
        daemon=True,
    ).start()


def collect_python_watch_targets(
    *,
    entry_script: Path | None = None,
    extra_files: Iterable[Path] = (),
    node_classes: Iterable[type[object]] = (),
    cwd: Path | None = None,
) -> tuple[list[Path], list[Path]]:
    """Builds deduplicated watch directories and explicit files for Python hot reload."""
    extra_list = list(extra_files)
    base_cwd = (cwd or Path.cwd()).resolve()
    is_fs_root = base_cwd == Path(base_cwd.anchor)
    is_home_dir = base_cwd == Path.home().resolve()
    has_explicit_sources = entry_script is not None or bool(extra_list)

    if (
        not _has_ignored_ancestor(base_cwd)
        and not is_fs_root
        and not (is_home_dir and has_explicit_sources)
    ):
        watch_dirs: list[Path] = [base_cwd]
    else:
        watch_dirs = []
    watch_files: list[Path] = []

    if entry_script is not None and entry_script.is_file():
        resolved_entry = entry_script.resolve()
        watch_files.append(resolved_entry)
        if not _has_ignored_ancestor(resolved_entry.parent):
            watch_dirs.append(resolved_entry.parent)

    for file_path in extra_list:
        resolved = file_path.resolve()
        watch_files.append(resolved)
        if resolved.is_file() and not _has_ignored_ancestor(resolved.parent):
            watch_dirs.append(resolved.parent)

    for cls in node_classes:
        try:
            src = inspect.getsourcefile(cls)
        except TypeError:
            src = None
        if src:
            src_path = Path(src).resolve()
            watch_files.append(src_path)
            if not _has_ignored_ancestor(src_path.parent):
                watch_dirs.append(src_path.parent)

    pkg_dir = Path(__file__).resolve().parent
    if not _has_ignored_ancestor(pkg_dir):
        watch_dirs.append(pkg_dir)

    return _dedupe_paths(watch_dirs), _dedupe_paths(watch_files)


def _has_ignored_ancestor(path: Path) -> bool:
    return any(part in IGNORED_DIR_NAMES for part in path.parts)


def _dedupe_paths(paths: Iterable[Path]) -> list[Path]:
    seen: set[Path] = set()
    ordered: list[Path] = []
    for p in paths:
        resolved = p.resolve()
        if resolved not in seen:
            seen.add(resolved)
            ordered.append(resolved)
    return ordered


def _safe_stat(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _close_pipe(pipe: object) -> None:
    if pipe is None:
        return
    try:
        pipe.close()  # type: ignore[attr-defined]
    except OSError:
        pass
