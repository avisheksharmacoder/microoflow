from __future__ import annotations

import json
import os
import sys
import threading
import webbrowser
from pathlib import Path

from pydantic import BaseModel

from .events import EventBus
from .registry import NodeRegistry
from .reloader import (
    ProcessReloader,
    StaticWatcher,
    _has_ignored_ancestor,
    collect_python_watch_targets,
    install_child_shutdown_hook,
)
from .runner import RunContext, WorkflowRunner
from .server import MicrooflowHTTPServer


def _resolve_reload_target() -> tuple[list[str] | None, Path | None]:
    arg0 = sys.argv[0] if sys.argv else ""
    if not arg0 or arg0 in ("-c", "-m"):
        return None, None
    candidate = Path(arg0)
    if "pytest" in candidate.stem.lower():
        return None, None

    main_mod = sys.modules.get("__main__")
    main_spec = getattr(main_mod, "__spec__", None)
    spec_name = getattr(main_spec, "name", None)
    if isinstance(spec_name, str) and spec_name and spec_name != "__main__":
        origin = getattr(main_spec, "origin", None)
        entry_path = (
            Path(origin).resolve()
            if isinstance(origin, str) and Path(origin).is_file()
            else (candidate.resolve() if candidate.is_file() else None)
        )
        return [sys.executable, "-m", spec_name, *sys.argv[1:]], entry_path

    if candidate.suffix.lower() != ".py" or not candidate.is_file():
        return None, None
    return [sys.executable, *sys.argv], candidate.resolve()


class App:
    """Microoflow application entry point."""

    def __init__(
        self,
        title: str = "Microoflow Studio",
        host: str = "127.0.0.1",
        port: int = 8765,
    ) -> None:
        self.title = title
        self.host = host
        self.port = port
        self.registry = NodeRegistry()
        self.bus = EventBus()
        self.runner = WorkflowRunner(self.registry, self.bus)
        self._static_dir = Path(__file__).parent / "static"

    def register(self, *node_classes: type[BaseModel]) -> App:
        for cls in node_classes:
            self.registry.register(cls)
        return self

    def run_file(self, path: str | Path) -> RunContext:
        """Executes a saved .json workflow headlessly without opening the Studio."""
        payload = json.loads(Path(path).read_text(encoding="utf-8-sig"))
        return self.runner.run_sync(payload)

    def start(
        self,
        open_browser: bool = True,
        *,
        reload: bool = True,
        watch_static: bool | None = None,
    ) -> None:
        is_child = os.environ.get("MICROOFLOW_RELOAD_CHILD") == "1"
        if reload and not is_child:
            reload_cmd, entry_script = _resolve_reload_target()
            if reload_cmd is not None:
                watch_dirs, watch_files = collect_python_watch_targets(
                    entry_script=entry_script,
                    node_classes=(s.cls for s in self.registry.all_specs()),
                )
                reloader = ProcessReloader(
                    reload_cmd,
                    watch_dirs=watch_dirs,
                    watch_files=watch_files,
                    suppress_browser_on_reload=True,
                )
                reloader.run()
                return

        try:
            server = MicrooflowHTTPServer(
                (self.host, self.port),
                title=self.title,
                registry=self.registry,
                runner=self.runner,
                bus=self.bus,
                static_dir=self._static_dir,
            )
        except OSError as exc:
            print(
                f"[Microoflow] Unable to bind {self.host}:{self.port} ({exc}). "
                "Another server may already be using this port; pass --port <port> "
                "or App(port=...) to use a different port.",
                file=sys.stderr,
                flush=True,
            )
            raise SystemExit(1) from exc

        install_child_shutdown_hook(server.shutdown)

        enable_static_watch = (
            ((reload or is_child) and not _has_ignored_ancestor(self._static_dir))
            if watch_static is None
            else watch_static
        )
        static_watcher: StaticWatcher | None = None
        if enable_static_watch and self._static_dir.is_dir():
            static_watcher = StaticWatcher(self._static_dir, self.bus)
            static_watcher.start()

        actual_host, actual_port = server.server_address[:2]
        client_host = (
            "127.0.0.1" if actual_host in ("0.0.0.0", "::", "") else actual_host
        )
        url = f"http://{client_host}:{actual_port}"
        bind_note = (
            f" (bound to {actual_host}:{actual_port})"
            if actual_host != client_host
            else ""
        )
        registered = ", ".join(s.type_name for s in self.registry.all_specs()) or "(none)"
        mode_note = " (hot reload active)" if enable_static_watch else ""
        print(f"{self.title} running at {url}{bind_note}{mode_note}", flush=True)
        print(f"Registered nodes: {registered}", flush=True)
        print("Press Ctrl+C to stop.", flush=True)

        should_open_browser = open_browser and os.environ.get("MICROOFLOW_NO_BROWSER") != "1"
        browser_timer: threading.Timer | None = None
        if should_open_browser:
            browser_timer = threading.Timer(0.35, lambda: webbrowser.open(url))
            browser_timer.start()

        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nShutting down Microoflow Studio...")
        finally:
            if browser_timer is not None:
                browser_timer.cancel()
            if static_watcher is not None:
                static_watcher.stop()
            self.bus.wake_all()
            self.runner.stop()
            server.server_close()
