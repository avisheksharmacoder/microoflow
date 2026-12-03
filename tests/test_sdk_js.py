from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

JS_TEST_DIR = Path(__file__).resolve().parent / "js"
REPO_ROOT = Path(__file__).resolve().parent.parent


def _run_node_test(test_file: Path) -> None:
    node_bin = shutil.which("node")
    if node_bin is None:
        pytest.fail("Node.js binary not found on PATH; required to run JS SDK tests.")

    proc = subprocess.run(
        [node_bin, "--test", str(test_file)],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        pytest.fail(
            f"Node test '{test_file.name}' failed (exit {proc.returncode}):\n"
            f"{proc.stdout}\n{proc.stderr}"
        )


def test_js_store_and_geometry() -> None:
    _run_node_test(JS_TEST_DIR / "store_and_geometry.test.mjs")


def test_js_canvas_sdk_viewport_minimap_and_node_menu() -> None:
    _run_node_test(JS_TEST_DIR / "canvas_sdk_dom.test.mjs")


def test_js_output_renderers_and_viewer() -> None:
    _run_node_test(JS_TEST_DIR / "renderers.test.mjs")


def test_js_workflows_panel() -> None:
    _run_node_test(JS_TEST_DIR / "workflows_panel.test.mjs")


def test_js_logs_panel() -> None:
    _run_node_test(JS_TEST_DIR / "logs_panel.test.mjs")


def test_js_draft_store() -> None:
    _run_node_test(JS_TEST_DIR / "draft_store.test.mjs")


