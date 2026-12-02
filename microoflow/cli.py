from __future__ import annotations

import argparse
import importlib
import importlib.util
import os
import sys
from pathlib import Path

from . import __version__
from .app import App
from .reloader import ProcessReloader, collect_python_watch_targets
from .workflows import resolve_project_root


def _validate_target(target: str) -> tuple[str, str]:
    if ":" not in target:
        raise SystemExit(
            f"Invalid target '{target}'. Expected 'module:attribute' (e.g. main:app)."
        )
    module_name, attr_name = target.split(":", 1)
    if not module_name or not attr_name:
        raise SystemExit(
            f"Invalid target '{target}'. Expected 'module:attribute' (e.g. main:app)."
        )
    return module_name, attr_name


def _locate_module_file(module_name: str) -> Path | None:
    cwd = os.getcwd()
    if cwd not in sys.path:
        sys.path.insert(0, cwd)
    try:
        spec = importlib.util.find_spec(module_name)
    except Exception:
        return None
    if spec is None or not spec.origin or spec.origin == "built-in":
        return None
    path = Path(spec.origin)
    return path.resolve() if path.is_file() else None


def _load_app(target: str) -> App:
    """Loads an App instance from a 'module:attribute' reference (e.g., main:app)."""
    module_name, attr_name = _validate_target(target)

    cwd = os.getcwd()
    if cwd not in sys.path:
        sys.path.insert(0, cwd)

    try:
        module = importlib.import_module(module_name)
    except Exception as exc:
        raise SystemExit(f"Failed to import '{module_name}': {exc}") from exc

    obj = getattr(module, attr_name, None)
    if not isinstance(obj, App):
        raise SystemExit(f"'{target}' is not a microoflow.App instance.")
    module_file_raw = getattr(module, "__file__", None)
    module_file = Path(module_file_raw) if isinstance(module_file_raw, str) else None
    obj.set_project_root(
        resolve_project_root(module_file=module_file, module_name=module_name)
    )
    return obj


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="microoflow", description="Microoflow Studio & headless runner."
    )
    parser.add_argument(
        "--version", action="version", version=f"%(prog)s {__version__}"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    serve_p = sub.add_parser("serve", help="Start the local Microoflow Studio server.")
    serve_p.add_argument(
        "target", help="App import path in 'module:attr' form (e.g. main:app)."
    )
    serve_p.add_argument(
        "--host", default=None, help="Bind host (default: app setting / 127.0.0.1)."
    )
    serve_p.add_argument(
        "--port", type=int, default=None, help="Bind port (default: app setting / 8765)."
    )
    serve_p.add_argument(
        "--no-browser", action="store_true", help="Do not auto-open browser tab."
    )
    serve_p.add_argument(
        "--no-reload",
        action="store_true",
        help="Disable automatic hot live reloading on code changes.",
    )

    run_p = sub.add_parser("run", help="Run a saved .flow.json workflow headlessly.")
    run_p.add_argument(
        "target", help="App import path in 'module:attr' form (e.g. main:app)."
    )
    run_p.add_argument("flow", type=Path, help="Path to workflow .flow.json file.")

    args = parser.parse_args(argv)

    if args.command == "serve":
        module_name, _ = _validate_target(args.target)
        is_child = os.environ.get("MICROOFLOW_RELOAD_CHILD") == "1"
        if not args.no_reload and not is_child:
            child_cmd = [sys.executable, "-m", "microoflow.cli", "serve", args.target]
            if args.host is not None:
                child_cmd.extend(["--host", args.host])
            if args.port is not None:
                child_cmd.extend(["--port", str(args.port)])
            if args.no_browser:
                child_cmd.append("--no-browser")

            target_file = _locate_module_file(module_name)
            watch_dirs, watch_files = collect_python_watch_targets(
                extra_files=(target_file,) if target_file is not None else (),
            )
            return ProcessReloader(
                child_cmd,
                watch_dirs=watch_dirs,
                watch_files=watch_files,
                suppress_browser_on_reload=True,
            ).run()

        app = _load_app(args.target)
        if args.host is not None:
            app.host = args.host
        if args.port is not None:
            app.port = args.port
        app.start(
            open_browser=not args.no_browser,
            reload=False,
            watch_static=False if args.no_reload else None,
        )
        return 0

    if args.command == "run":
        app = _load_app(args.target)
        try:
            ctx = app.run_file(args.flow)
        except (OSError, ValueError) as exc:
            print(f"Error running workflow '{args.flow}': {exc}", file=sys.stderr)
            return 1
        print(f"Run {ctx.run_id}: {ctx.status} ({ctx.passed} passed, {ctx.failed} failed)")
        for rec in ctx.records.values():
            if rec.error:
                print(f"  [ERROR] {rec.type_name} ({rec.node_id}): {rec.error}")
        return 0 if ctx.failed == 0 else 1

    return 1


if __name__ == "__main__":
    raise SystemExit(main())

