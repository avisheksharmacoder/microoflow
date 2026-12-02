from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from microoflow import App, __version__, cli
from microoflow.reloader import ProcessReloader, collect_python_watch_targets
from microoflow.server import MicrooflowHTTPServer

REPO_ROOT = Path(__file__).resolve().parent.parent


def _write_cli_app(target_dir: Path, filename: str = "demo_app.py") -> Path:
    app_file = target_dir / filename
    app_file.write_text(
        f"""
import sys
sys.path.insert(0, {str(REPO_ROOT)!r})
from pydantic import BaseModel
from microoflow import App

class DoubleNode(BaseModel):
    input_n: int = 3
    output_val: int

    def execute(self) -> None:
        self.output_val = self.input_n * 2

class FailOnNegative(BaseModel):
    input_val: int
    output_ok: int

    def execute(self) -> None:
        if self.input_val < 0:
            raise ValueError("negative value rejected")
        self.output_ok = self.input_val

app = App(title="CLI Test").register(DoubleNode, FailOnNegative)
""",
        encoding="utf-8",
    )
    return app_file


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


class TestCliEntrypointAndRun:
    def test_python_m_microoflow_help_and_version(self) -> None:
        help_proc = subprocess.run(
            [sys.executable, "-m", "microoflow", "--help"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert help_proc.returncode == 0
        assert "serve" in help_proc.stdout
        assert "run" in help_proc.stdout

        ver_proc = subprocess.run(
            [sys.executable, "-m", "microoflow", "--version"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert ver_proc.returncode == 0
        assert __version__ in ver_proc.stdout

    def test_cli_run_success_and_node_failure_exit_codes(self, tmp_path: Path) -> None:
        _write_cli_app(tmp_path)

        ok_flow = tmp_path / "ok.flow.json"
        ok_flow.write_text(
            json.dumps(
                {
                    "version": 1,
                    "nodes": [
                        {"id": "n1", "type": "DoubleNode", "values": {"input_n": 5}},
                        {"id": "n2", "type": "FailOnNegative", "values": {}},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "source": "n1",
                            "source_port": "output_val",
                            "target": "n2",
                            "target_port": "input_val",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        res_ok = subprocess.run(
            [sys.executable, "-m", "microoflow", "run", "demo_app:app", str(ok_flow)],
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert res_ok.returncode == 0, res_ok.stderr
        assert "completed (2 passed, 0 failed)" in res_ok.stdout

        # Also accept UTF-8 BOM files (common on Windows PowerShell / Notepad)
        bom_flow = tmp_path / "ok_bom.flow.json"
        bom_flow.write_bytes(b"\xef\xbb\xbf" + ok_flow.read_bytes())
        res_bom = subprocess.run(
            [sys.executable, "-m", "microoflow", "run", "demo_app:app", str(bom_flow)],
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert res_bom.returncode == 0, res_bom.stderr
        assert "completed (2 passed, 0 failed)" in res_bom.stdout

        fail_flow = tmp_path / "fail.flow.json"
        fail_flow.write_text(
            json.dumps(
                {
                    "version": 1,
                    "nodes": [
                        {"id": "n1", "type": "DoubleNode", "values": {"input_n": -4}},
                        {"id": "n2", "type": "FailOnNegative", "values": {}},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "source": "n1",
                            "source_port": "output_val",
                            "target": "n2",
                            "target_port": "input_val",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        res_fail = subprocess.run(
            [sys.executable, "-m", "microoflow", "run", "demo_app:app", str(fail_flow)],
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert res_fail.returncode == 1
        assert "failed (1 passed, 1 failed)" in res_fail.stdout
        assert "[ERROR] FailOnNegative (n2):" in res_fail.stdout
        assert "negative value rejected" in res_fail.stdout

    @pytest.mark.parametrize(
        "filename,content",
        [
            ("missing.flow.json", None),
            ("corrupt.flow.json", "{not valid json"),
            ("list_root.flow.json", "[]"),
            ("scalar_root.flow.json", "123"),
            (
                "cycle.flow.json",
                json.dumps(
                    {
                        "nodes": [
                            {"id": "n1", "type": "DoubleNode", "values": {}},
                            {"id": "n2", "type": "DoubleNode", "values": {}},
                        ],
                        "edges": [
                            {
                                "id": "e1",
                                "source": "n1",
                                "source_port": "output_val",
                                "target": "n2",
                                "target_port": "input_n",
                            },
                            {
                                "id": "e2",
                                "source": "n2",
                                "source_port": "output_val",
                                "target": "n1",
                                "target_port": "input_n",
                            },
                        ],
                    }
                ),
            ),
            (
                "unknown_node.flow.json",
                json.dumps({"nodes": [{"id": "n1", "type": "Ghost", "values": {}}], "edges": []}),
            ),
        ],
    )
    def test_cli_run_rejects_invalid_flows_without_traceback(
        self, tmp_path: Path, filename: str, content: str | None
    ) -> None:
        _write_cli_app(tmp_path)
        flow_path = tmp_path / filename
        if content is not None:
            flow_path.write_text(content, encoding="utf-8")

        proc = subprocess.run(
            [sys.executable, "-m", "microoflow", "run", "demo_app:app", str(flow_path)],
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert proc.returncode == 1
        assert "Traceback" not in proc.stderr
        assert "Error running workflow" in proc.stderr

    @pytest.mark.parametrize(
        "bad_target",
        ["no_colon", ":app", "demo_app:", "missing_mod:app", "demo_app:not_an_app"],
    )
    def test_cli_rejects_invalid_targets_cleanly(
        self, tmp_path: Path, bad_target: str
    ) -> None:
        _write_cli_app(tmp_path)
        extra_file = tmp_path / "demo_app.py"
        extra_file.write_text(
            extra_file.read_text(encoding="utf-8") + "\nnot_an_app = 42\n",
            encoding="utf-8",
        )
        flow_path = tmp_path / "empty.flow.json"
        flow_path.write_text('{"nodes": [], "edges": []}', encoding="utf-8")

        proc = subprocess.run(
            [sys.executable, "-m", "microoflow", "run", bad_target, str(flow_path)],
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert proc.returncode != 0
        assert "Traceback" not in proc.stderr

    def test_cli_load_app_handles_syntax_error_cleanly(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        bad_mod = tmp_path / "syntax_broken_mod.py"
        bad_mod.write_text("def broken(:\n", encoding="utf-8")
        monkeypatch.chdir(tmp_path)
        monkeypatch.syspath_prepend(str(tmp_path))

        with pytest.raises(SystemExit) as exc_info:
            cli._load_app("syntax_broken_mod:app")
        assert "Failed to import 'syntax_broken_mod'" in str(exc_info.value)


class TestAppStartupAndReloaderEdgeCases:
    def test_app_start_port_in_use_exits_cleanly_with_helpful_error(
        self, capsys: pytest.CaptureFixture[str]
    ) -> None:
        # Hold an exclusive socket on an ephemeral port (without SO_REUSEADDR)
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            blocker.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        busy_port = int(blocker.getsockname()[1])

        try:
            app = App(title="Busy Port", host="127.0.0.1", port=busy_port)
            with pytest.raises(SystemExit) as exc_info:
                app.start(open_browser=False, reload=False, watch_static=False)
            assert exc_info.value.code == 1
            captured = capsys.readouterr()
            assert "--port" in captured.err
            assert str(busy_port) in captured.err
        finally:
            blocker.close()

    def test_app_start_host_0000_and_ephemeral_port_opens_loopback_url(
        self, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
    ) -> None:
        opened_urls: list[str] = []
        monkeypatch.delenv("MICROOFLOW_NO_BROWSER", raising=False)
        monkeypatch.setattr("microoflow.app.webbrowser.open", lambda u: opened_urls.append(u) or True)

        def _short_serve(server_self: MicrooflowHTTPServer, poll_interval: float = 0.5) -> None:
            deadline = time.monotonic() + 2.0
            while not opened_urls and time.monotonic() < deadline:
                time.sleep(0.05)

        monkeypatch.setattr(MicrooflowHTTPServer, "serve_forever", _short_serve)

        app = App(title="Bind All", host="0.0.0.0", port=0)
        app.start(open_browser=True, reload=False, watch_static=False)

        out = capsys.readouterr().out
        assert len(opened_urls) == 1
        opened = opened_urls[0]
        assert opened.startswith("http://127.0.0.1:")
        assert not opened.endswith(":0")
        assert "0.0.0.0" not in opened
        assert opened in out
        assert "bound to 0.0.0.0:" in out

    def test_python_m_package_mode_reloads_relative_imports_cleanly(
        self, tmp_path: Path
    ) -> None:
        port = _find_free_port()
        pkg_dir = tmp_path / "mypkg"
        pkg_dir.mkdir()
        (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
        helper = pkg_dir / "helper.py"
        helper.write_text('TAG = "rel-v1"\n', encoding="utf-8")
        (pkg_dir / "app_entry.py").write_text(
            f"""
import sys
sys.path.insert(0, {str(REPO_ROOT)!r})
from pydantic import BaseModel
from microoflow import App
from .helper import TAG

class EchoTag(BaseModel):
    output_tag: str

    def execute(self) -> None:
        self.output_tag = TAG

app = App(title="Pkg Reloader", host="127.0.0.1", port={port}).register(EchoTag)

if __name__ == "__main__":
    app.start(open_browser=False)
""",
            encoding="utf-8",
        )

        env = os.environ.copy()
        env["PYTHONPATH"] = f"{tmp_path}{os.pathsep}{REPO_ROOT}"
        proc = subprocess.Popen(
            [sys.executable, "-m", "mypkg.app_entry"],
            cwd=str(tmp_path),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        base_url = f"http://127.0.0.1:{port}"
        try:
            info1 = _wait_for_json(f"{base_url}/api/nodes", timeout=8.0)
            boot1 = info1["boot_id"]

            req1 = urllib.request.Request(
                f"{base_url}/api/run",
                data=json.dumps({"nodes": [{"id": "n1", "type": "EchoTag", "values": {}}], "edges": []}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req1, timeout=3.0) as resp:
                run1 = json.loads(resp.read().decode("utf-8"))["run_id"]
            insp1 = _wait_for_json(f"{base_url}/api/inspect/{run1}/n1", timeout=4.0)
            assert insp1["outputs"]["output_tag"]["value"] == "rel-v1"

            # Edit relative-imported helper module; reloader must restart with -m mypkg.app_entry
            time.sleep(0.15)
            helper.write_text('TAG = "rel-v2"\n', encoding="utf-8")

            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                try:
                    info2 = _wait_for_json(f"{base_url}/api/nodes", timeout=1.0)
                    if info2["boot_id"] != boot1:
                        break
                except AssertionError:
                    pass
                time.sleep(0.1)
            else:
                raise AssertionError("Timed out waiting for -m package reload.")

            req2 = urllib.request.Request(
                f"{base_url}/api/run",
                data=json.dumps({"nodes": [{"id": "n1", "type": "EchoTag", "values": {}}], "edges": []}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req2, timeout=3.0) as resp:
                run2 = json.loads(resp.read().decode("utf-8"))["run_id"]
            insp2 = _wait_for_json(f"{base_url}/api/inspect/{run2}/n1", timeout=4.0)
            assert insp2["outputs"]["output_tag"]["value"] == "rel-v2"
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=4.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2.0)

    def test_collect_python_watch_targets_skips_home_dir_when_explicit_entry_given(
        self, tmp_path: Path
    ) -> None:
        entry = tmp_path / "script.py"
        entry.write_text("x = 1\n", encoding="utf-8")
        home_dir = Path.home().resolve()
        dirs, files = collect_python_watch_targets(entry_script=entry, cwd=home_dir)
        assert entry.resolve() in files
        assert tmp_path.resolve() in dirs
        assert home_dir not in dirs
