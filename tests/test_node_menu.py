from __future__ import annotations

import json
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from microoflow import App, GraphError, HTMLView
from microoflow.graph import compile_graph
from microoflow.registry import NodeRegistry
from microoflow.server import MicrooflowHTTPServer


class SourceNode(BaseModel):
    """Produces configurable base text, flag, and tags."""

    input_text: str = "base default"
    input_flag: bool = True
    input_items: list[str] = ["a", "b"]
    output_summary: str

    def execute(self) -> None:
        self.output_summary = f"{self.input_text}|{self.input_flag}|{','.join(self.input_items)}"


class DownstreamNode(BaseModel):
    """Transforms incoming summary text."""

    input_summary: str
    input_prefix: str = "OUT"
    output_final: str

    def execute(self) -> None:
        self.output_final = f"{self.input_prefix}:{self.input_summary}"


# ---------------------------------------------------------------------------
# 1. Backend Single-Node / Target Subgraph Execution
# ---------------------------------------------------------------------------


class TestTargetNodeExecution:
    def test_compile_graph_target_node_filters_to_target_and_ancestors(self) -> None:
        reg = NodeRegistry()
        reg.register(SourceNode)
        reg.register(DownstreamNode)

        payload = {
            "nodes": [
                {"id": "n1", "type": "SourceNode", "values": {}},
                {"id": "n2", "type": "DownstreamNode", "values": {}},
                {"id": "n3", "type": "DownstreamNode", "values": {}},
                {"id": "indep", "type": "SourceNode", "values": {}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_summary", "target": "n2", "target_port": "input_summary"},
                {"id": "e2", "source": "n2", "source_port": "output_final", "target": "n3", "target_port": "input_summary"},
            ],
        }

        only_root = compile_graph({**payload, "target_node_id": "n1"}, reg)
        assert only_root.order == ["n1"]

        mid_sub = compile_graph({**payload, "target_node_id": "n2"}, reg)
        assert mid_sub.order == ["n1", "n2"]

        only_indep = compile_graph({**payload, "target_node_id": "indep"}, reg)
        assert only_indep.order == ["indep"]

        with pytest.raises(GraphError, match="Unknown target node"):
            compile_graph({**payload, "target_node_id": "missing"}, reg)

    def test_http_run_target_node_executes_only_selected_node(self, tmp_path: Path) -> None:
        app = App(title="Target Node Test").register(SourceNode, DownstreamNode)
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=tmp_path,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            sub = app.bus.subscribe()
            try:
                req = urllib.request.Request(
                    f"{base_url}/api/run",
                    data=json.dumps(
                        {
                            "target_node_id": "n1",
                            "nodes": [
                                {"id": "n1", "type": "SourceNode", "values": {"input_text": "single"}},
                                {"id": "n2", "type": "DownstreamNode", "values": {}},
                            ],
                            "edges": [
                                {"id": "e1", "source": "n1", "source_port": "output_summary", "target": "n2", "target_port": "input_summary"},
                            ],
                        }
                    ).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=3.0) as resp:
                    assert resp.status == 202
                    run_id = json.loads(resp.read().decode("utf-8"))["run_id"]

                deadline = time.monotonic() + 3.0
                finished = None
                while time.monotonic() < deadline:
                    raw = sub.get(timeout=1.0)
                    evt = json.loads(raw[len("data: ") :])
                    if evt["event"] == "run_finished":
                        finished = evt
                        break
                assert finished is not None
                assert finished["passed"] == 1
                assert finished["failed"] == 0
            finally:
                app.bus.unsubscribe(sub)

            assert app.runner.inspect_node(run_id, "n1") is not None
            assert app.runner.inspect_node(run_id, "n2") is None
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)


# ---------------------------------------------------------------------------
# 2. Browser E2E: Right-Click Mini-Dialog, Node Settings Modal & Delete
# ---------------------------------------------------------------------------


class TestNodeContextMenuAndSettingsE2E:
    def test_right_click_menu_run_settings_override_and_delete(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        app = App(title="Context Menu Studio").register(SourceNode, DownstreamNode)
        static_dir = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
                page.on(
                    "console",
                    lambda msg: errors.append(f"console.error: {msg.text}")
                    if msg.type == "error"
                    else None,
                )

                page.goto(base_url, wait_until="networkidle")

                # Add two independent nodes (SourceNode -> n1, DownstreamNode -> n2)
                page.locator(".palette-item").nth(0).dblclick()
                page.locator(".palette-item").nth(1).dblclick()

                # Move n2 aside so both headers are easy to target
                n2_header = page.locator('.mf-node[data-node-id="n2"] .mf-node-header')
                hb = n2_header.bounding_box()
                assert hb is not None
                page.mouse.move(hb["x"] + hb["width"] / 2, hb["y"] + hb["height"] / 2)
                page.mouse.down()
                page.mouse.move(hb["x"] + hb["width"] / 2 + 280, hb["y"] + hb["height"] / 2, steps=4)
                page.mouse.up()

                # 1. Right-click n1 header -> mini-dialog opens centered above n1
                n1_el = page.locator('.mf-node[data-node-id="n1"]')
                n1_header = n1_el.locator(".mf-node-header")
                n1_header.click(button="right")

                menu = page.locator(".mf-node-menu")
                menu.wait_for(state="visible", timeout=3000)
                assert menu.locator('[data-action="run"]').is_visible()
                assert menu.locator('[data-action="settings"]').is_visible()
                assert menu.locator('[data-action="delete"]').is_visible()

                menu_box = menu.bounding_box()
                n1_box = n1_el.bounding_box()
                assert menu_box is not None and n1_box is not None
                assert menu_box["y"] + menu_box["height"] <= n1_box["y"] + 2

                # 2. Click Settings icon -> Node Settings dialog opens with base config
                menu.locator('[data-action="settings"]').click()
                dialog = page.locator("#node-settings-dialog")
                dialog.wait_for(state="visible", timeout=3000)
                assert "SourceNode (n1)" in page.locator("#node-settings-title").text_content()

                # Invalid JSON in list field blocks apply and shows inline error
                page.locator("#ns-input-input_items").fill("[broken")
                page.locator("#btn-ns-apply").click()
                assert not page.locator("#node-settings-error").evaluate(
                    "el => el.classList.contains('hidden')"
                )
                assert dialog.evaluate("el => el.open") is True

                # Apply temporary overrides to n1 only
                page.locator("#ns-input-input_text").fill("temp override")
                page.locator("#ns-input-input_flag").uncheck()
                page.locator("#ns-input-input_items").fill('["x", "y"]')
                page.locator("#btn-ns-apply").click()
                assert dialog.evaluate("el => !el.open")

                # Verify n1 inline card inputs synced immediately
                assert (
                    n1_el.locator('.mf-port-row[data-port-name="input_text"] input').input_value()
                    == "temp override"
                )
                assert (
                    n1_el.locator('.mf-port-row[data-port-name="input_flag"] input').is_checked()
                    is False
                )
                assert (
                    n1_el.locator('.mf-port-row[data-port-name="input_items"] input').input_value()
                    == '["x","y"]'
                )

                # 3. Add a NEW SourceNode (n3) -> must still initialize from Python base defaults!
                page.locator(".palette-item").nth(0).dblclick()
                n3_el = page.locator('.mf-node[data-node-id="n3"]')
                assert (
                    n3_el.locator('.mf-port-row[data-port-name="input_text"] input').input_value()
                    == "base default"
                )
                assert (
                    n3_el.locator('.mf-port-row[data-port-name="input_flag"] input').is_checked()
                    is True
                )
                assert (
                    n3_el.locator('.mf-port-row[data-port-name="input_items"] input').input_value()
                    == '["a","b"]'
                )

                # 4. Right-click n1 -> Run icon runs ONLY n1 (using temporary settings), leaving n2 & n3 idle
                n1_header.click(button="right")
                menu.wait_for(state="visible", timeout=3000)
                menu.locator('[data-action="run"]').click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '1'",
                    timeout=5000,
                )
                assert n1_el.get_attribute("data-status") == "done"
                assert page.locator('.mf-node[data-node-id="n2"]').get_attribute("data-status") == "idle"
                assert n3_el.get_attribute("data-status") == "idle"

                # Left-clicking a done node must NOT open any floating output inspector clutter
                n1_header.click()
                assert page.locator(".mf-inspector").count() == 0

                # Output from temporary settings is visible in Execution Logs
                page.locator("#btn-logs").click()
                assert "temp override|False|x,y" in page.locator(".log-row.done").first.text_content()

                # 5. Reset to Defaults in Node Settings restores base config on n1
                n1_header.click(button="right")
                menu.locator('[data-action="settings"]').click()
                dialog.wait_for(state="visible", timeout=3000)
                page.locator("#btn-ns-reset").click()
                page.locator("#btn-ns-apply").click()
                assert (
                    n1_el.locator('.mf-port-row[data-port-name="input_text"] input').input_value()
                    == "base default"
                )
                assert (
                    n1_el.locator('.mf-port-row[data-port-name="input_flag"] input').is_checked()
                    is True
                )

                # 6. Lock canvas -> Delete button in mini-dialog is disabled
                page.locator("#btn-lock").click()
                n1_header.click(button="right")
                menu.wait_for(state="visible", timeout=3000)
                assert menu.locator('[data-action="delete"]').is_disabled()
                page.locator("#btn-lock").click()

                # 7. Unlock and Delete n1 via mini-dialog Delete icon
                n1_header.click(button="right")
                menu.wait_for(state="visible", timeout=3000)
                menu.locator('[data-action="delete"]').click()
                assert page.locator('.mf-node[data-node-id="n1"]').count() == 0
                assert menu.evaluate("el => el.classList.contains('hidden')")
                assert page.locator(".mf-node").count() == 2

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_double_click_node_opens_settings_and_respects_exclusions(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        class ZeroInputNode(BaseModel):
            """Node without configurable inputs."""

            output_val: str

            def execute(self) -> None:
                self.output_val = "<p>Hello HTML</p>"

        class PreviewHtmlNode(HTMLView, BaseModel):
            """Renders HTML preview."""

            input_html: str

        app = App(title="Double Click Settings Studio").register(
            SourceNode, DownstreamNode, ZeroInputNode, PreviewHtmlNode
        )
        static_dir = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 840})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
                page.on(
                    "console",
                    lambda msg: errors.append(f"console.error: {msg.text}")
                    if msg.type == "error"
                    else None,
                )

                page.goto(base_url, wait_until="networkidle")

                flow_payload = {
                    "version": 1,
                    "nodes": [
                        {"id": "n1", "type": "SourceNode", "x": 80, "y": 100, "values": {}},
                        {"id": "n2", "type": "DownstreamNode", "x": 420, "y": 100, "values": {}},
                        {"id": "n3", "type": "ZeroInputNode", "x": 80, "y": 380, "values": {}},
                        {"id": "n4", "type": "PreviewHtmlNode", "x": 420, "y": 380, "values": {}},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "source": "n3",
                            "source_port": "output_val",
                            "target": "n4",
                            "target_port": "input_html",
                        }
                    ],
                }
                page.locator("#file-load-input").set_input_files(
                    {
                        "name": "dblclick.flow.json",
                        "mimeType": "application/json",
                        "buffer": json.dumps(flow_payload).encode("utf-8"),
                    }
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 4",
                    timeout=5000,
                )

                dialog = page.locator("#node-settings-dialog")
                menu = page.locator(".mf-node-menu")
                n1_el = page.locator('.mf-node[data-node-id="n1"]')

                # 1. Double-click node header opens Node Settings and applies edit
                n1_el.locator(".mf-node-header").dblclick()
                dialog.wait_for(state="visible", timeout=3000)
                assert "SourceNode (n1)" in (page.locator("#node-settings-title").text_content() or "")
                page.locator("#ns-input-input_text").fill("dblclicked")
                page.locator("#btn-ns-apply").click()
                assert dialog.evaluate("el => !el.open")
                assert (
                    n1_el.locator('.mf-port-row[data-port-name="input_text"] input').input_value()
                    == "dblclicked"
                )

                # 2. Double-click port label in node body opens Node Settings and closes open NodeMenu
                page.locator('.mf-node[data-node-id="n2"] .mf-node-header').click(button="right")
                menu.wait_for(state="visible", timeout=3000)
                page.locator('.mf-node[data-node-id="n2"] .mf-port-name').first.dblclick()
                dialog.wait_for(state="visible", timeout=3000)
                assert "DownstreamNode (n2)" in (page.locator("#node-settings-title").text_content() or "")
                assert menu.evaluate("el => el.classList.contains('hidden')")
                page.locator("#btn-ns-cancel").click()

                # 3. Double-click zero-input node opens settings cleanly with empty message
                page.locator('.mf-node[data-node-id="n3"] .mf-node-header').dblclick()
                dialog.wait_for(state="visible", timeout=3000)
                assert page.locator("#node-settings-fields .ns-empty").is_visible()
                assert page.locator("#btn-ns-apply").is_disabled()
                page.locator("#btn-ns-close").click()

                # 4. Double-click inline <input> and port socket must NOT open Node Settings
                n1_el.locator('.mf-port-row[data-port-name="input_text"] input').dblclick()
                assert dialog.evaluate("el => !el.open")
                n1_el.locator('.mf-socket[data-direction="output"]').dblclick()
                assert dialog.evaluate("el => !el.open")

                # 5. Double-click inside View node output panel must NOT open Node Settings
                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '4'",
                    timeout=5000,
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node-output:not(.hidden)').length === 1",
                    timeout=5000,
                )
                page.locator('.mf-node[data-node-id="n4"] .mf-node-output-bar').dblclick()
                assert dialog.evaluate("el => !el.open")

                # 6. Double-click while canvas is locked still opens settings in read-only mode
                page.locator("#btn-lock").click()
                n1_el.locator(".mf-node-header").dblclick()
                dialog.wait_for(state="visible", timeout=3000)
                assert page.locator("#btn-ns-apply").is_disabled()
                assert page.locator("#ns-input-input_text").is_disabled()
                page.locator("#btn-ns-close").click()

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
