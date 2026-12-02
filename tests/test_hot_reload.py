from __future__ import annotations

import json
import os
import queue
import shutil
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from microoflow import App, cli
from microoflow.events import EventBus
from microoflow.reloader import (
    FileWatcher,
    ProcessReloader,
    StaticWatcher,
    collect_python_watch_targets,
)
from microoflow.server import MicrooflowHTTPServer

REPO_ROOT = str(Path(__file__).resolve().parent.parent)


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _wait_for_json(url: str, timeout: float = 8.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status == 200:
                    return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            last_err = exc
        time.sleep(0.08)
    raise AssertionError(f"Timed out waiting for {url}: {last_err}")


def _wait_until(predicate: Any, timeout: float = 8.0, step: float = 0.08) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(step)
    raise AssertionError("Timed out waiting for predicate.")


# ---------------------------------------------------------------------------
# 1. FileWatcher & Watch Scope Tests
# ---------------------------------------------------------------------------


class TestFileWatcher:
    def test_detects_added_modified_and_removed_python_files(self, tmp_path: Path) -> None:
        app_file = tmp_path / "app.py"
        app_file.write_text("x = 1\n", encoding="utf-8")

        watcher = FileWatcher(directories=[tmp_path], extensions=(".py",))
        assert not watcher.check().any

        # Add a new Python file
        helper_file = tmp_path / "helper.py"
        helper_file.write_text("y = 2\n", encoding="utf-8")
        added = watcher.check()
        assert added.added == (helper_file.resolve(),)
        assert not added.modified
        assert not added.removed

        # Non-Python file is ignored
        (tmp_path / "notes.txt").write_text("ignored\n", encoding="utf-8")
        assert not watcher.check().any

        # Modify existing Python file (bump size & mtime_ns)
        time.sleep(0.02)
        app_file.write_text("x = 12345\n", encoding="utf-8")
        modified = watcher.check()
        assert modified.modified == (app_file.resolve(),)

        # Remove Python file
        helper_file.unlink()
        removed = watcher.check()
        assert removed.removed == (helper_file.resolve(),)

    def test_ignores_virtualenv_and_pycache_unless_explicitly_watched(
        self, tmp_path: Path
    ) -> None:
        venv_dir = tmp_path / ".venv"
        pycache_dir = tmp_path / "__pycache__"
        venv_dir.mkdir()
        pycache_dir.mkdir()

        explicit_venv_script = venv_dir / "main.py"
        explicit_venv_script.write_text("v = 1\n", encoding="utf-8")

        watcher = FileWatcher(
            directories=[tmp_path],
            files=[explicit_venv_script],
            extensions=(".py",),
        )
        assert not watcher.check().any

        # Random files inside ignored dirs must not trigger reload
        (venv_dir / "other_pkg.py").write_text("a = 1\n", encoding="utf-8")
        (pycache_dir / "app.cpython-312.pyc").write_bytes(b"123")
        assert not watcher.check().any

        # Explicit entry script inside .venv IS still watched
        time.sleep(0.02)
        explicit_venv_script.write_text("v = 200\n", encoding="utf-8")
        changes = watcher.check()
        assert changes.modified == (explicit_venv_script.resolve(),)

    def test_collect_python_watch_targets_includes_node_source_file(
        self, tmp_path: Path
    ) -> None:
        class LocalNode(BaseModel):
            output_x: int

            def execute(self) -> None:
                self.output_x = 1

        entry = tmp_path / "entry.py"
        entry.write_text("# entry\n", encoding="utf-8")
        dirs, files = collect_python_watch_targets(
            entry_script=entry,
            node_classes=[LocalNode],
            cwd=tmp_path,
        )
        assert tmp_path.resolve() in dirs
        assert entry.resolve() in files
        assert Path(__file__).resolve() in files


# ---------------------------------------------------------------------------
# 2. StaticWatcher & SSE Live Reload Events
# ---------------------------------------------------------------------------


class TestStaticWatcherAndSSE:
    def test_static_watcher_distinguishes_css_from_js_and_html(self, tmp_path: Path) -> None:
        static_dir = tmp_path / "static"
        sdk_dir = static_dir / "sdk"
        sdk_dir.mkdir(parents=True)
        css_file = static_dir / "studio.css"
        js_file = sdk_dir / "canvas.js"
        html_file = static_dir / "index.html"
        css_file.write_text("body { color: #fff; }\n", encoding="utf-8")
        js_file.write_text("export const x = 1;\n", encoding="utf-8")
        html_file.write_text("<html></html>\n", encoding="utf-8")

        bus = EventBus()
        sub = bus.subscribe()
        watcher = StaticWatcher(static_dir, bus, poll_interval=0.05, debounce_seconds=0.05)
        watcher.start()
        try:
            time.sleep(0.08)
            css_file.write_text("body { color: #000; background: #fff; }\n", encoding="utf-8")

            raw_css_evt = sub.get(timeout=3.0)
            css_evt = json.loads(raw_css_evt[len("data: ") :].strip())
            assert css_evt["event"] == "static_changed"
            assert css_evt["kind"] == "css"
            assert "studio.css" in css_evt["files"]

            time.sleep(0.08)
            js_file.write_text("export const x = 42;\n", encoding="utf-8")
            raw_js_evt = sub.get(timeout=3.0)
            js_evt = json.loads(raw_js_evt[len("data: ") :].strip())
            assert js_evt["event"] == "static_changed"
            assert js_evt["kind"] == "reload"
            assert "sdk/canvas.js" in js_evt["files"]
        finally:
            watcher.stop()
            bus.unsubscribe(sub)

    def test_sse_hello_boot_id_and_fast_shutdown(self, tmp_path: Path) -> None:
        app = App(title="SSE Reload Test")
        static_dir = tmp_path / "static"
        static_dir.mkdir()
        (static_dir / "studio.css").write_text("body {}\n", encoding="utf-8")

        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
            boot_id="boot1234",
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()
        watcher = StaticWatcher(static_dir, app.bus, poll_interval=0.05, debounce_seconds=0.05)
        watcher.start()

        try:
            nodes_payload = _wait_for_json(f"{base_url}/api/nodes")
            assert nodes_payload["boot_id"] == "boot1234"

            with urllib.request.urlopen(f"{base_url}/api/events", timeout=3.0) as sse_resp:
                assert sse_resp.readline().decode("utf-8").strip() == "retry: 350"
                assert sse_resp.readline().decode("utf-8").strip() == ": connected"
                assert sse_resp.readline().decode("utf-8").strip() == ""
                hello_line = sse_resp.readline().decode("utf-8")
                hello = json.loads(hello_line[len("data: ") :])
                assert hello == {"event": "server_hello", "boot_id": "boot1234"}
                sse_resp.readline()  # trailing blank line

                time.sleep(0.08)
                (static_dir / "studio.css").write_text("body { margin: 0; }\n", encoding="utf-8")
                evt_line = ""
                while not evt_line.startswith("data: "):
                    evt_line = sse_resp.readline().decode("utf-8")
                evt = json.loads(evt_line[len("data: ") :])
                assert evt["event"] == "static_changed"
                assert evt["kind"] == "css"
        finally:
            watcher.stop()
            t0 = time.monotonic()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
            assert (time.monotonic() - t0) < 1.5


# ---------------------------------------------------------------------------
# 3. Subprocess ProcessReloader End-to-End Tests
# ---------------------------------------------------------------------------


class TestProcessReloader:
    def test_reloads_on_python_edit_and_recovers_from_syntax_error(
        self, tmp_path: Path
    ) -> None:
        port = _find_free_port()
        script = tmp_path / "live_app.py"
        script.write_text(
            f"""
import sys
sys.path.append({REPO_ROOT!r})
from pydantic import BaseModel
from microoflow import App

class Greeter(BaseModel):
    input_name: str = "world"
    output_msg: str

    def execute(self) -> None:
        self.output_msg = f"v1:{{self.input_name}}"

app = App(title="Live V1", host="127.0.0.1", port={port}).register(Greeter)
if __name__ == "__main__":
    app.start(open_browser=False)
""",
            encoding="utf-8",
        )

        reloader = ProcessReloader(
            [sys.executable, str(script)],
            watch_dirs=[tmp_path],
            watch_files=[script],
            cwd=tmp_path,
            poll_interval=0.08,
            debounce_seconds=0.05,
        )
        thread = threading.Thread(target=reloader.run, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{port}"

        try:
            # 1. Verify initial boot
            info1 = _wait_for_json(f"{base_url}/api/nodes", timeout=8.0)
            boot1 = info1["boot_id"]
            assert [n["type_name"] for n in info1["nodes"]] == ["Greeter"]

            # 2. Edit Python file: change output from v1 -> v2 and add SecondNode
            script.write_text(
                f"""
import sys
sys.path.append({REPO_ROOT!r})
from pydantic import BaseModel
from microoflow import App

class Greeter(BaseModel):
    input_name: str = "world"
    output_msg: str

    def execute(self) -> None:
        self.output_msg = f"v2:{{self.input_name}}"

class SecondNode(BaseModel):
    input_x: int = 5
    output_y: int

    def execute(self) -> None:
        self.output_y = self.input_x * 2

app = App(title="Live V2", host="127.0.0.1", port={port}).register(Greeter, SecondNode)
if __name__ == "__main__":
    app.start(open_browser=False)
""",
                encoding="utf-8",
            )

            def _got_v2() -> dict[str, Any] | None:
                try:
                    data = _wait_for_json(f"{base_url}/api/nodes", timeout=1.0)
                    if data["boot_id"] != boot1 and len(data["nodes"]) == 2:
                        return data
                except AssertionError:
                    return None
                return None

            info2 = _wait_until(_got_v2, timeout=8.0)
            boot2 = info2["boot_id"]
            assert info2["title"] == "Live V2"
            assert [n["type_name"] for n in info2["nodes"]] == ["Greeter", "SecondNode"]
            assert reloader.reload_count >= 1

            # Execute Greeter via /api/run and confirm v2 code ran
            req = urllib.request.Request(
                f"{base_url}/api/run",
                data=json.dumps(
                    {
                        "nodes": [{"id": "n1", "type": "Greeter", "values": {"input_name": "hot"}}],
                        "edges": [],
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=3.0) as resp:
                run_id = json.loads(resp.read().decode("utf-8"))["run_id"]

            def _inspected_v2() -> dict[str, Any] | None:
                try:
                    return _wait_for_json(f"{base_url}/api/inspect/{run_id}/n1", timeout=0.5)
                except AssertionError:
                    return None

            inspected = _wait_until(_inspected_v2, timeout=5.0)
            assert inspected["outputs"]["output_msg"]["value"] == "v2:hot"

            # 3. Introduce a SyntaxError -> child crashes, supervisor stays alive and recovers when fixed
            time.sleep(0.1)
            script.write_text("def broken(:\n", encoding="utf-8")
            _wait_until(lambda: reloader.reload_count >= 2, timeout=6.0)
            assert thread.is_alive()

            # Fix SyntaxError and add RecoveredNode
            time.sleep(0.1)
            script.write_text(
                f"""
import sys
sys.path.append({REPO_ROOT!r})
from pydantic import BaseModel
from microoflow import App

class RecoveredNode(BaseModel):
    output_ok: bool

    def execute(self) -> None:
        self.output_ok = True

app = App(title="Recovered", host="127.0.0.1", port={port}).register(RecoveredNode)
if __name__ == "__main__":
    app.start(open_browser=False)
""",
                encoding="utf-8",
            )

            def _got_recovered() -> dict[str, Any] | None:
                try:
                    data = _wait_for_json(f"{base_url}/api/nodes", timeout=1.0)
                    if data["boot_id"] != boot2 and data["title"] == "Recovered":
                        return data
                except AssertionError:
                    return None
                return None

            info3 = _wait_until(_got_recovered, timeout=8.0)
            assert [n["type_name"] for n in info3["nodes"]] == ["RecoveredNode"]
        finally:
            reloader.stop()
            thread.join(timeout=5.0)
            assert not thread.is_alive()


# ---------------------------------------------------------------------------
# 4. CLI Reload Integration Tests
# ---------------------------------------------------------------------------


class TestCliReloadFlags:
    def test_cli_serve_invokes_process_reloader_by_default_and_respects_no_reload(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        monkeypatch.delenv("MICROOFLOW_RELOAD_CHILD", raising=False)
        captured: dict[str, Any] = {}

        class FakeReloader:
            def __init__(self, command: list[str], **kwargs: Any) -> None:
                captured["command"] = command
                captured["kwargs"] = kwargs

            def run(self) -> int:
                captured["ran"] = True
                return 0

        monkeypatch.setattr(cli, "ProcessReloader", FakeReloader)
        rc = cli.main(["serve", "main:app", "--port", "9012", "--no-browser"])
        assert rc == 0
        assert captured["ran"] is True
        assert captured["command"] == [
            sys.executable,
            "-m",
            "microoflow.cli",
            "serve",
            "main:app",
            "--port",
            "9012",
            "--no-browser",
        ]

        # With --no-reload, calls app.start(..., reload=False, watch_static=False) directly
        start_calls: list[dict[str, Any]] = []
        fake_app = App(title="Fake")
        monkeypatch.setattr(
            fake_app,
            "start",
            lambda **kw: start_calls.append(kw),
        )
        monkeypatch.setattr(cli, "_load_app", lambda target: fake_app)
        rc2 = cli.main(["serve", "main:app", "--no-reload", "--no-browser"])
        assert rc2 == 0
        assert start_calls == [
            {"open_browser": False, "reload": False, "watch_static": False}
        ]


# ---------------------------------------------------------------------------
# 5. Headless Chrome Browser E2E: Live Schema Hot-Swap & UI Static Reload
# ---------------------------------------------------------------------------


class TestBrowserHotReloadE2E:
    def test_browser_hot_swaps_python_nodes_and_css_without_losing_canvas(
        self, tmp_path: Path
    ) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        port = _find_free_port()
        script = tmp_path / "browser_live_app.py"
        script.write_text(
            f"""
import sys
sys.path.append({REPO_ROOT!r})
from pydantic import BaseModel
from microoflow import App

class TransformNode(BaseModel):
    input_msg: str = "hello"
    output_res: str

    def execute(self) -> None:
        self.output_res = self.input_msg

app = App(title="Studio Hot", host="127.0.0.1", port={port}).register(TransformNode)
if __name__ == "__main__":
    app.start(open_browser=False)
""",
            encoding="utf-8",
        )

        reloader = ProcessReloader(
            [sys.executable, str(script)],
            watch_dirs=[tmp_path],
            watch_files=[script],
            cwd=tmp_path,
            poll_interval=0.08,
            debounce_seconds=0.05,
        )
        thread = threading.Thread(target=reloader.run, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{port}"

        try:
            _wait_for_json(f"{base_url}/api/nodes", timeout=8.0)

            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                page_errors: list[str] = []
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                page.goto(base_url, wait_until="networkidle")
                assert page.locator(".palette-item").count() == 1

                # Add TransformNode to canvas and customize its input value
                page.locator(".palette-item").first.dblclick()
                assert page.locator(".mf-node").count() == 1
                msg_input = page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input')
                msg_input.fill("kept-across-reload")

                # Edit Python file: add input_upper port + execute logic + BonusNode
                script.write_text(
                    f"""
import sys
sys.path.append({REPO_ROOT!r})
from pydantic import BaseModel
from microoflow import App

class TransformNode(BaseModel):
    input_msg: str = "hello"
    input_upper: bool = True
    output_res: str

    def execute(self) -> None:
        self.output_res = self.input_msg.upper() if self.input_upper else self.input_msg

class BonusNode(BaseModel):
    input_x: int = 1
    output_y: int

    def execute(self) -> None:
        self.output_y = self.input_x + 1

app = App(title="Studio Hot V2", host="127.0.0.1", port={port}).register(TransformNode, BonusNode)
if __name__ == "__main__":
    app.start(open_browser=False)
""",
                    encoding="utf-8",
                )

                # Browser auto-reconnects via SSE server_hello and reconciles canvas + palette
                page.wait_for_function(
                    "() => document.querySelectorAll('.palette-item').length === 2",
                    timeout=10000,
                )
                assert page.locator(".mf-node").count() == 1
                kept_val = page.locator(
                    '.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input'
                ).input_value()
                assert kept_val == "kept-across-reload"
                assert (
                    page.locator(
                        '.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_upper"] input[type="checkbox"]'
                    ).count()
                    == 1
                )

                # Run updated workflow directly in the Studio without refreshing page
                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '1'",
                    timeout=5000,
                )
                page.locator("#btn-logs").click()
                assert "KEPT-ACROSS-RELOAD" in page.locator(".log-row.done").first.text_content()
                assert page.locator(".mf-inspector").count() == 0

                browser.close()
                assert page_errors == []
        finally:
            reloader.stop()
            thread.join(timeout=5.0)

    def test_browser_static_css_hotswap_and_js_reload_restores_state(
        self, tmp_path: Path
    ) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        class SampleNode(BaseModel):
            input_label: str = "demo"
            output_label: str

            def execute(self) -> None:
                self.output_label = self.input_label

        src_static = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        tmp_static = tmp_path / "static"
        shutil.copytree(src_static, tmp_static)

        app = App(title="Static Hot").register(SampleNode)
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=tmp_static,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()
        watcher = StaticWatcher(tmp_static, app.bus, poll_interval=0.05, debounce_seconds=0.05)
        watcher.start()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                page_errors: list[str] = []
                page.on("pageerror", lambda err: page_errors.append(str(err)))

                page.goto(base_url, wait_until="networkidle")
                page.locator(".palette-item").first.dblclick()
                page.locator('.mf-node[data-node-id="n1"] input').fill("keep-me")

                # 1. CSS change hot-swaps stylesheet href with ?v= without reloading page
                css_file = tmp_static / "studio.css"
                css_file.write_text(
                    css_file.read_text(encoding="utf-8") + "\n/* hot-test */\n",
                    encoding="utf-8",
                )
                page.wait_for_function(
                    "() => (document.querySelector('link[rel=\"stylesheet\"]')?.getAttribute('href') || '').includes('?v=')",
                    timeout=5000,
                )
                assert page.locator('.mf-node[data-node-id="n1"] input').input_value() == "keep-me"

                # 2. JS change triggers full page reload while preserving canvas state via sessionStorage
                js_file = tmp_static / "sdk" / "geometry.js"
                js_file.write_text(
                    js_file.read_text(encoding="utf-8") + "\n// hot-reload-test\n",
                    encoding="utf-8",
                )
                page.wait_for_function(
                    "() => document.getElementById('toast')?.textContent === 'UI reloaded'",
                    timeout=6000,
                )
                assert page.locator(".mf-node").count() == 1
                assert page.locator('.mf-node[data-node-id="n1"] input').input_value() == "keep-me"

                browser.close()
                assert page_errors == []
        finally:
            watcher.stop()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
