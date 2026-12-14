from __future__ import annotations

import json
import sys
import threading
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from microoflow import App
from microoflow.server import MicrooflowHTTPServer


class SourceNode(BaseModel):
    """Emits a text greeting and integer count."""

    input_msg: str = "hello"
    input_count: int = 2
    output_text: str
    output_num: int

    def execute(self) -> None:
        self.output_text = f"{self.input_msg}x{self.input_count}"
        self.output_num = self.input_count


class TransformNode(BaseModel):
    """Transforms text with two inputs."""

    input_a: str = "A"
    input_b: str = "B"
    output_out: str

    def execute(self) -> None:
        self.output_out = f"{self.input_a}+{self.input_b}"


class FailNode(BaseModel):
    """Always fails to verify error-strip expansion."""

    input_reason: str = "boom"
    output_val: str

    def execute(self) -> None:
        raise RuntimeError(self.input_reason)


def _start_studio_server() -> tuple[MicrooflowHTTPServer, str, threading.Thread]:
    app = App(title="Studio E2E").register(SourceNode, TransformNode, FailNode)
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
    return server, base_url, thread


def _assert_all_edges_aligned(page: Any, tolerance_px: float = 2.0) -> None:
    mismatches = page.evaluate(
        """(tol) => {
          const world = document.getElementById("canvas-world");
          const stage = document.getElementById("canvas-stage");
          const stageRect = stage.getBoundingClientRect();
          const tr = /translate3d\\(\\s*([-\\d.]+)px\\s*,\\s*([-\\d.]+)px/.exec(world.style.transform || "");
          const sc = /scale\\(\\s*([-\\d.]+)\\s*\\)/.exec(world.style.transform || "");
          const vx = tr ? Number(tr[1]) : 0;
          const vy = tr ? Number(tr[2]) : 0;
          const vs = sc ? Number(sc[1]) : 1;

          const problems = [];
          for (const g of document.querySelectorAll("#wire-edges .wire-group")) {
            const path = g.querySelector(".wire-visible");
            const d = path?.getAttribute("d") || "";
            const m = /^M\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+C\\s+[-\\d.]+\\s+[-\\d.]+,\\s+[-\\d.]+\\s+[-\\d.]+,\\s+([-\\d.]+)\\s+([-\\d.]+)$/.exec(d.trim());
            if (!m) {
              problems.push(`Invalid path for ${g.dataset.edgeId}: ${d}`);
              continue;
            }
            const sx1 = stageRect.left + vx + Number(m[1]) * vs;
            const sy1 = stageRect.top + vy + Number(m[2]) * vs;
            const sx2 = stageRect.left + vx + Number(m[3]) * vs;
            const sy2 = stageRect.top + vy + Number(m[4]) * vs;

            // Find matching socket rects via edge metadata in DOM? Verify against closest sockets
            const allOut = Array.from(document.querySelectorAll('.mf-socket[data-direction="output"]'));
            const allIn = Array.from(document.querySelectorAll('.mf-socket[data-direction="input"]'));
            const minOut = Math.min(...allOut.map((el) => {
              const r = el.getBoundingClientRect();
              return Math.hypot((r.left + r.width / 2) - sx1, (r.top + r.height / 2) - sy1);
            }));
            const minIn = Math.min(...allIn.map((el) => {
              const r = el.getBoundingClientRect();
              return Math.hypot((r.left + r.width / 2) - sx2, (r.top + r.height / 2) - sy2);
            }));
            if (minOut > tol || minIn > tol) {
              problems.push(`${g.dataset.edgeId}: minOut=${minOut.toFixed(2)}, minIn=${minIn.toFixed(2)}`);
            }
          }
          return problems;
        }""",
        tolerance_px,
    )
    assert mismatches == [], f"Edge alignment mismatches: {mismatches}"


class TestStudioDragDropE2E:
    def test_palette_drag_wire_rewire_node_drag_delete_and_run(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        server, base_url, thread = _start_studio_server()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.on(
                    "console",
                    lambda msg: errors.append(msg.text) if msg.type == "error" else None,
                )
                page.goto(base_url, wait_until="networkidle")

                # 1. Palette search filter & HTML5 drag-and-drop onto canvas
                page.locator("#node-search").fill("greeting")
                assert page.locator(".palette-item").count() == 1
                page.locator("#node-search").fill("")
                assert page.locator(".palette-item").count() == 3

                page.locator(".palette-item", has_text="SourceNode").drag_to(
                    page.locator("#canvas-stage"),
                    target_position={"x": 220, "y": 240},
                )
                page.locator(".palette-item", has_text="TransformNode").drag_to(
                    page.locator("#canvas-stage"),
                    target_position={"x": 620, "y": 240},
                )
                page.locator(".palette-item", has_text="TransformNode").drag_to(
                    page.locator("#canvas-stage"),
                    target_position={"x": 620, "y": 500},
                )
                assert page.locator(".mf-node").count() == 3

                # 2. Wire SourceNode.output_text -> TransformNode(n2).input_a
                out_sock = page.locator(
                    '.mf-node[data-node-id="n1"] .mf-socket[data-direction="output"][data-port-name="output_text"]'
                ).bounding_box()
                in_sock_a = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="input"][data-port-name="input_a"]'
                ).bounding_box()
                assert out_sock is not None and in_sock_a is not None

                page.mouse.move(out_sock["x"] + out_sock["width"] / 2, out_sock["y"] + out_sock["height"] / 2)
                page.mouse.down()
                page.mouse.move(in_sock_a["x"] + in_sock_a["width"] / 2 + 8, in_sock_a["y"] + in_sock_a["height"] / 2, steps=8)
                page.mouse.up()

                assert page.locator("#wire-edges .wire-group").count() == 1
                assert page.locator('.mf-node[data-node-id="n2"] .mf-port-row.in[data-port-name="input_a"]').evaluate(
                    "el => el.classList.contains('wired')"
                )
                _assert_all_edges_aligned(page)

                # 3. Drag n2 node header and verify connected edge follows accurately
                n2_hdr = page.locator('.mf-node[data-node-id="n2"] .mf-node-header').bounding_box()
                assert n2_hdr is not None
                page.mouse.move(n2_hdr["x"] + n2_hdr["width"] / 2, n2_hdr["y"] + n2_hdr["height"] / 2)
                page.mouse.down()
                page.mouse.move(n2_hdr["x"] + 90, n2_hdr["y"] - 60, steps=10)
                page.mouse.up()
                page.wait_for_timeout(50)
                _assert_all_edges_aligned(page)

                # 4. Incompatible drop (output_num int -> input_b str) shows error toast
                out_num = page.locator(
                    '.mf-node[data-node-id="n1"] .mf-socket[data-direction="output"][data-port-name="output_num"]'
                ).bounding_box()
                in_sock_b = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="input"][data-port-name="input_b"]'
                ).bounding_box()
                assert out_num is not None and in_sock_b is not None
                page.mouse.move(out_num["x"] + out_num["width"] / 2, out_num["y"] + out_num["height"] / 2)
                page.mouse.down()
                page.mouse.move(in_sock_b["x"] + in_sock_b["width"] / 2, in_sock_b["y"] + in_sock_b["height"] / 2, steps=6)
                page.mouse.up()
                assert page.locator("#wire-edges .wire-group").count() == 1
                assert "mismatch" in (page.locator("#toast").text_content() or "").lower()

                # 5. Backspace inside inline input must NOT delete node
                msg_input = page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input')
                msg_input.click()
                page.keyboard.press("Backspace")
                assert page.locator(".mf-node").count() == 3

                # 6. Detach wired n2.input_a and rewire to n3.input_a
                in_a_now = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="input"][data-port-name="input_a"]'
                ).bounding_box()
                in_a_n3 = page.locator(
                    '.mf-node[data-node-id="n3"] .mf-socket[data-direction="input"][data-port-name="input_a"]'
                ).bounding_box()
                assert in_a_now is not None and in_a_n3 is not None
                page.mouse.move(in_a_now["x"] + in_a_now["width"] / 2, in_a_now["y"] + in_a_now["height"] / 2)
                page.mouse.down()
                page.mouse.move(in_a_n3["x"] + in_a_n3["width"] / 2, in_a_n3["y"] + in_a_n3["height"] / 2, steps=8)
                page.mouse.up()
                assert not page.locator('.mf-node[data-node-id="n2"] .mf-port-row.in[data-port-name="input_a"]').evaluate(
                    "el => el.classList.contains('wired')"
                )
                assert page.locator('.mf-node[data-node-id="n3"] .mf-port-row.in[data-port-name="input_a"]').evaluate(
                    "el => el.classList.contains('wired')"
                )
                _assert_all_edges_aligned(page)

                # 7. Cycle rejection: wire n2.output_out -> n3.input_b, then attempt n3.output_out -> n2.input_b
                out_n2 = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="output"][data-port-name="output_out"]'
                ).bounding_box()
                in_b_n3 = page.locator(
                    '.mf-node[data-node-id="n3"] .mf-socket[data-direction="input"][data-port-name="input_b"]'
                ).bounding_box()
                assert out_n2 is not None and in_b_n3 is not None
                page.mouse.move(out_n2["x"] + out_n2["width"] / 2, out_n2["y"] + out_n2["height"] / 2)
                page.mouse.down()
                page.mouse.move(in_b_n3["x"] + in_b_n3["width"] / 2, in_b_n3["y"] + in_b_n3["height"] / 2, steps=6)
                page.mouse.up()
                assert page.locator("#wire-edges .wire-group").count() == 2

                out_n3 = page.locator(
                    '.mf-node[data-node-id="n3"] .mf-socket[data-direction="output"][data-port-name="output_out"]'
                ).bounding_box()
                in_a_n2 = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="input"][data-port-name="input_a"]'
                ).bounding_box()
                assert out_n3 is not None and in_a_n2 is not None
                page.mouse.move(out_n3["x"] + out_n3["width"] / 2, out_n3["y"] + out_n3["height"] / 2)
                page.mouse.down()
                page.mouse.move(in_a_n2["x"] + in_a_n2["width"] / 2, in_a_n2["y"] + in_a_n2["height"] / 2, steps=6)
                page.mouse.up()
                assert page.locator("#wire-edges .wire-group").count() == 2
                assert "cycle" in (page.locator("#toast").text_content() or "").lower()

                # 8. Select an edge via click and delete it with Delete key
                page.locator("#wire-edges .wire-group .wire-hit").last.click(force=True)
                page.keyboard.press("Delete")
                assert page.locator("#wire-edges .wire-group").count() == 1

                # 9. Lock button blocks dragging n2
                page.locator("#btn-lock").click()
                n2_before = page.locator('.mf-node[data-node-id="n2"]').bounding_box()
                n2_hdr_now = page.locator('.mf-node[data-node-id="n2"] .mf-node-header').bounding_box()
                assert n2_before is not None and n2_hdr_now is not None
                page.mouse.move(n2_hdr_now["x"] + n2_hdr_now["width"] / 2, n2_hdr_now["y"] + n2_hdr_now["height"] / 2)
                page.mouse.down()
                page.mouse.move(n2_hdr_now["x"] + 120, n2_hdr_now["y"] + 80, steps=6)
                page.mouse.up()
                n2_after = page.locator('.mf-node[data-node-id="n2"]').bounding_box()
                assert n2_after is not None
                assert abs(n2_after["x"] - n2_before["x"]) < 1
                page.locator("#btn-lock").click()

                # 10. Run workflow and verify stats
                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '3'",
                    timeout=5000,
                )

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_viewport_minimap_collapse_theme_font_error_strip_and_save_load(
        self, tmp_path: Path
    ) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        server, base_url, thread = _start_studio_server()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.goto(base_url, wait_until="networkidle")

                # Load a pre-built workflow via #file-load-input
                flow_path = tmp_path / "sample.flow.json"
                flow_path.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "nodes": [
                                {"id": "n1", "type": "FailNode", "x": 120, "y": 140, "values": {}},
                                {"id": "n2", "type": "TransformNode", "x": 480, "y": 140, "values": {}},
                            ],
                            "edges": [
                                {
                                    "id": "e1",
                                    "source": "n1",
                                    "source_port": "output_val",
                                    "target": "n2",
                                    "target_port": "input_a",
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                page.locator("#file-load-input").set_input_files(str(flow_path))
                page.wait_for_timeout(80)
                assert page.locator(".mf-node").count() == 2
                assert page.locator("#wire-edges .wire-group").count() == 1
                _assert_all_edges_aligned(page)

                # Collapse left pane, zoom in, switch theme + font, and verify alignment
                page.locator("#btn-pane-collapse").click()
                page.wait_for_timeout(220)
                page.locator("#btn-zoom-in").click()
                assert page.locator("#btn-zoom-reset").text_content() != "100%"

                page.locator("#btn-settings-collapsed").click()
                page.locator('[data-theme-choice="light"]').click()
                page.locator("#font-select").select_option("mono")
                page.locator('#settings-dialog .settings-footer button[type="submit"]').click()
                page.wait_for_timeout(80)
                _assert_all_edges_aligned(page)

                # Run failing pipeline -> error strip expands FailNode -> wire stays aligned
                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-failed').textContent === '1'",
                    timeout=5000,
                )
                page.wait_for_timeout(80)
                _assert_all_edges_aligned(page)

                # Mini-map click pans viewport
                mm_box = page.locator("#minimap-canvas").bounding_box()
                assert mm_box is not None
                before_transform = page.locator("#canvas-world").evaluate("el => el.style.transform")
                page.mouse.click(mm_box["x"] + 25, mm_box["y"] + 25)
                page.wait_for_timeout(50)
                after_transform = page.locator("#canvas-world").evaluate("el => el.style.transform")
                assert after_transform != before_transform

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_large_graph_250_nodes_drag_and_pan_responsive(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        server, base_url, thread = _start_studio_server()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.goto(base_url, wait_until="networkidle")

                nodes = [
                    {
                        "id": f"n{i + 1}",
                        "type": "TransformNode",
                        "x": (i % 10) * 320,
                        "y": (i // 10) * 220,
                        "values": {},
                    }
                    for i in range(250)
                ]
                edges = []
                seq = 1
                for i in range(249):
                    if len(edges) >= 400:
                        break
                    edges.append(
                        {
                            "id": f"e{seq}",
                            "source": f"n{i + 1}",
                            "source_port": "output_out",
                            "target": f"n{i + 2}",
                            "target_port": "input_a",
                        }
                    )
                    seq += 1
                    if i + 10 < 250 and len(edges) < 400:
                        edges.append(
                            {
                                "id": f"e{seq}",
                                "source": f"n{i + 1}",
                                "source_port": "output_out",
                                "target": f"n{i + 11}",
                                "target_port": "input_b",
                            }
                        )
                        seq += 1

                # Load via file-load-input
                payload_json = json.dumps({"version": 1, "nodes": nodes, "edges": edges})
                page.locator("#file-load-input").set_input_files(
                    {
                        "name": "stress.flow.json",
                        "mimeType": "application/json",
                        "buffer": payload_json.encode("utf-8"),
                    }
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 250",
                    timeout=10000,
                )
                page.wait_for_timeout(100)

                # Verify CSS containment & scoped will-change at rest vs during active node drag
                resting_styles = page.evaluate(
                    """() => {
                      const s1 = getComputedStyle(document.querySelector('.mf-node[data-node-id="n1"]'));
                      const s2 = getComputedStyle(document.querySelector('.mf-node[data-node-id="n2"]'));
                      return {
                        c1: s1.contain,
                        w1: s1.willChange,
                        c2: s2.contain,
                        w2: s2.willChange,
                      };
                    }"""
                )
                assert resting_styles["c1"] == "layout style"
                assert resting_styles["w1"] == "auto"
                assert resting_styles["c2"] == "layout style"
                assert resting_styles["w2"] == "auto"

                # Install steady-state DOM telemetry + rAF duration spy inside Chrome page
                page.evaluate(
                    """() => {
                      window.__mfPerf = { rect: 0, qs: 0, qsa: 0, style: 0, rafMaxMs: 0 };
                      const origRect = Element.prototype.getBoundingClientRect;
                      Element.prototype.getBoundingClientRect = function() {
                        window.__mfPerf.rect++;
                        return origRect.apply(this, arguments);
                      };
                      const origQs = Element.prototype.querySelector;
                      Element.prototype.querySelector = function() {
                        window.__mfPerf.qs++;
                        return origQs.apply(this, arguments);
                      };
                      const origQsa = Element.prototype.querySelectorAll;
                      Element.prototype.querySelectorAll = function() {
                        window.__mfPerf.qsa++;
                        return origQsa.apply(this, arguments);
                      };
                      const origStyle = window.getComputedStyle;
                      window.getComputedStyle = function() {
                        window.__mfPerf.style++;
                        return origStyle.apply(this, arguments);
                      };
                      const origRaf = window.requestAnimationFrame;
                      window.requestAnimationFrame = function(cb) {
                        return origRaf.call(window, (ts) => {
                          const t0 = performance.now();
                          try { return cb(ts); }
                          finally {
                            const dt = performance.now() - t0;
                            if (dt > window.__mfPerf.rafMaxMs) window.__mfPerf.rafMaxMs = dt;
                          }
                        });
                      };
                    }"""
                )

                # 1. Node drag over 20 frames on 250-node / 400-edge graph
                hdr = page.locator('.mf-node[data-node-id="n1"] .mf-node-header').bounding_box()
                assert hdr is not None
                page.mouse.move(hdr["x"] + hdr["width"] / 2, hdr["y"] + hdr["height"] / 2)
                page.mouse.down()
                assert page.locator('.mf-node[data-node-id="n1"]').evaluate(
                    "el => el.classList.contains('dragging')"
                )
                page.evaluate("() => { window.__mfPerf = { rect: 0, qs: 0, qsa: 0, style: 0, rafMaxMs: 0 }; }")
                page.mouse.move(hdr["x"] + 160, hdr["y"] + 90, steps=20)
                page.wait_for_timeout(40)
                drag_counts = page.evaluate("() => window.__mfPerf")
                page.mouse.up()
                page.wait_for_timeout(40)
                assert not page.locator('.mf-node[data-node-id="n1"]').evaluate(
                    "el => el.classList.contains('dragging')"
                )
                assert drag_counts["rect"] == 0 and drag_counts["qs"] == 0 and drag_counts["qsa"] == 0 and drag_counts["style"] == 0, drag_counts
                assert drag_counts["rafMaxMs"] < 8.0, f"Slow node drag rAF: {drag_counts}"

                # 2. Wire drag over 20 frames on visible node n2 output socket
                sb = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="output"][data-port-name="output_out"]'
                ).bounding_box()
                assert sb is not None
                page.mouse.move(sb["x"] + sb["width"] / 2, sb["y"] + sb["height"] / 2)
                page.mouse.down()
                page.evaluate("() => { window.__mfPerf = { rect: 0, qs: 0, qsa: 0, style: 0, rafMaxMs: 0 }; }")
                page.mouse.move(sb["x"] + 100, sb["y"] + 50, steps=20)
                page.wait_for_timeout(40)
                wire_counts = page.evaluate("() => window.__mfPerf")
                page.mouse.up()
                page.wait_for_timeout(40)
                assert wire_counts["rect"] == 0 and wire_counts["qs"] == 0 and wire_counts["qsa"] == 0 and wire_counts["style"] == 0, wire_counts
                assert wire_counts["rafMaxMs"] < 8.0, f"Slow wire drag rAF: {wire_counts}"

                # 3. Background canvas pan over 20 frames (empty gap at x=554, y=410)
                page.mouse.move(554, 410)
                page.mouse.down()
                page.evaluate("() => { window.__mfPerf = { rect: 0, qs: 0, qsa: 0, style: 0, rafMaxMs: 0 }; }")
                page.mouse.move(714, 510, steps=20)
                page.wait_for_timeout(40)
                pan_counts = page.evaluate("() => window.__mfPerf")
                page.mouse.up()
                page.wait_for_timeout(40)
                assert pan_counts["rect"] == 0 and pan_counts["qs"] == 0 and pan_counts["qsa"] == 0 and pan_counts["style"] == 0, pan_counts
                assert pan_counts["rafMaxMs"] < 8.0, f"Slow pan rAF: {pan_counts}"

                _assert_all_edges_aligned(page, tolerance_px=2.5)

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_wire_click_selects_and_right_click_round_delete_removes_link(
        self, tmp_path: Path
    ) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        server, base_url, thread = _start_studio_server()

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

                flow_path = tmp_path / "wires.flow.json"
                flow_path.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "nodes": [
                                {"id": "n1", "type": "SourceNode", "x": 80, "y": 140, "values": {}},
                                {"id": "n2", "type": "TransformNode", "x": 520, "y": 100, "values": {}},
                                {"id": "n3", "type": "TransformNode", "x": 520, "y": 380, "values": {}},
                            ],
                            "edges": [
                                {
                                    "id": "e1",
                                    "source": "n1",
                                    "source_port": "output_text",
                                    "target": "n2",
                                    "target_port": "input_a",
                                },
                                {
                                    "id": "e2",
                                    "source": "n1",
                                    "source_port": "output_text",
                                    "target": "n3",
                                    "target_port": "input_a",
                                },
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                page.locator("#file-load-input").set_input_files(str(flow_path))
                page.wait_for_function(
                    "() => document.querySelectorAll('#wire-edges .wire-group').length === 2",
                    timeout=5000,
                )

                def _wire_screen_point(edge_id: str, ratio: float) -> dict[str, float]:
                    return page.evaluate(
                        """([eid, t]) => {
                          const vis = document.querySelector(`#wire-edges .wire-group[data-edge-id="${eid}"] .wire-visible`);
                          const world = document.getElementById("canvas-world");
                          const stage = document.getElementById("canvas-stage");
                          const sr = stage.getBoundingClientRect();
                          const tr = /translate3d\\(\\s*([-\\d.]+)px\\s*,\\s*([-\\d.]+)px/.exec(world.style.transform || "");
                          const sc = /scale\\(\\s*([-\\d.]+)\\s*\\)/.exec(world.style.transform || "");
                          const vx = tr ? Number(tr[1]) : 0;
                          const vy = tr ? Number(tr[2]) : 0;
                          const vs = sc ? Number(sc[1]) : 1;
                          const pt = vis.getPointAtLength(vis.getTotalLength() * t);
                          return { x: sr.left + vx + pt.x * vs, y: sr.top + vy + pt.y * vs };
                        }""",
                        [edge_id, ratio],
                    )

                delete_btn = page.locator(".mf-wire-delete-btn")

                # 1. Single left-click on e1 selects it without opening the delete icon
                p_sel = _wire_screen_point("e1", 0.35)
                page.mouse.click(p_sel["x"], p_sel["y"])
                assert page.locator('#wire-edges .wire-group[data-edge-id="e1"]').evaluate(
                    "el => el.classList.contains('selected')"
                )
                assert delete_btn.evaluate("el => el.classList.contains('hidden')")

                # 2. Right-click at an exact off-center point on e1 shows round delete icon centered there
                p_ctx = _wire_screen_point("e1", 0.72)
                page.mouse.click(p_ctx["x"], p_ctx["y"], button="right")
                delete_btn.wait_for(state="visible", timeout=3000)

                btn_box = delete_btn.bounding_box()
                assert btn_box is not None
                assert abs(btn_box["width"] - btn_box["height"]) < 0.5
                assert abs((btn_box["x"] + btn_box["width"] / 2) - p_ctx["x"]) <= 2.0
                assert abs((btn_box["y"] + btn_box["height"] / 2) - p_ctx["y"]) <= 2.0
                assert delete_btn.evaluate("el => getComputedStyle(el).borderRadius") in ("999px", "50%")
                assert delete_btn.evaluate("el => getComputedStyle(el).backgroundColor") == "rgba(255, 92, 114, 0.5)"

                # Live wheel zoom while open scales the delete button uniformly around its wire anchor
                page.mouse.move(p_ctx["x"], p_ctx["y"])
                page.mouse.wheel(0, -120)
                page.mouse.wheel(0, -120)
                page.wait_for_function(
                    "() => Number(/scale\\(([\\d.]+)\\)/.exec(document.getElementById('canvas-world').style.transform)[1]) > 1.15",
                    timeout=3000,
                )
                wheel_in_box = delete_btn.bounding_box()
                wheel_in_scale = page.evaluate(
                    "() => Number(/scale\\(([\\d.]+)\\)/.exec(document.getElementById('canvas-world').style.transform)[1])"
                )
                assert wheel_in_box is not None and wheel_in_scale > 1.15
                assert abs(wheel_in_box["width"] - wheel_in_box["height"]) < 0.5
                assert abs(wheel_in_box["width"] - 30 * wheel_in_scale) <= 1.5
                p_ctx_wheel = _wire_screen_point("e1", 0.72)
                assert abs((wheel_in_box["x"] + wheel_in_box["width"] / 2) - p_ctx_wheel["x"]) <= 2.0
                assert abs((wheel_in_box["y"] + wheel_in_box["height"] / 2) - p_ctx_wheel["y"]) <= 2.0

                # Zooming in/out via canvas zoom controls also scales newly opened wire delete buttons
                page.locator("#btn-zoom-reset").click()
                page.locator("#btn-zoom-in").click()
                page.locator("#btn-zoom-in").click()
                p_ctx_zoomed_in = _wire_screen_point("e1", 0.72)
                page.mouse.click(p_ctx_zoomed_in["x"], p_ctx_zoomed_in["y"], button="right")
                delete_btn.wait_for(state="visible", timeout=3000)
                zoomed_in_box = delete_btn.bounding_box()
                zoomed_in_scale = page.evaluate(
                    "() => Number(/scale\\(([\\d.]+)\\)/.exec(document.getElementById('canvas-world').style.transform)[1])"
                )
                assert zoomed_in_box is not None and zoomed_in_scale > 1.2
                assert abs(zoomed_in_box["width"] - zoomed_in_box["height"]) < 0.5
                assert abs(zoomed_in_box["width"] - 30 * zoomed_in_scale) <= 1.5

                page.locator("#btn-zoom-reset").click()
                page.locator("#btn-zoom-out").click()
                page.locator("#btn-zoom-out").click()
                p_ctx_zoomed_out = _wire_screen_point("e1", 0.72)
                page.mouse.click(p_ctx_zoomed_out["x"], p_ctx_zoomed_out["y"], button="right")
                delete_btn.wait_for(state="visible", timeout=3000)
                zoomed_out_box = delete_btn.bounding_box()
                zoomed_out_scale = page.evaluate(
                    "() => Number(/scale\\(([\\d.]+)\\)/.exec(document.getElementById('canvas-world').style.transform)[1])"
                )
                assert zoomed_out_box is not None and zoomed_out_scale < 1.0
                assert abs(zoomed_out_box["width"] - zoomed_out_box["height"]) < 0.5
                assert abs(zoomed_out_box["width"] - 30 * zoomed_out_scale) <= 1.5

                # 3. Clicking the zoomed round delete icon removes e1 and restores unwired state on n2.input_a
                delete_btn.click()
                page.locator("#btn-zoom-reset").click()
                page.wait_for_function(
                    "() => document.querySelectorAll('#wire-edges .wire-group').length === 1",
                    timeout=3000,
                )
                assert page.locator('#wire-edges .wire-group[data-edge-id="e1"]').count() == 0
                assert delete_btn.evaluate("el => el.classList.contains('hidden')")
                assert not page.locator('.mf-node[data-node-id="n2"] .mf-port-row.in[data-port-name="input_a"]').evaluate(
                    "el => el.classList.contains('wired')"
                )

                # 4. Locked canvas disables the round delete icon; unlocking enables it and deletes e2
                page.locator("#btn-lock").click()
                p_e2 = _wire_screen_point("e2", 0.55)
                page.mouse.click(p_e2["x"], p_e2["y"], button="right")
                delete_btn.wait_for(state="visible", timeout=3000)
                assert delete_btn.is_disabled()
                assert page.locator('#wire-edges .wire-group[data-edge-id="e2"]').count() == 1

                page.locator("#btn-lock").click()
                # Re-open after unlocking (clicking #btn-lock closed the floating button as an outside click)
                page.mouse.click(p_e2["x"], p_e2["y"], button="right")
                delete_btn.wait_for(state="visible", timeout=3000)
                assert not delete_btn.is_disabled()

                # Light theme also renders 50% translucent red background (--err-half) with white icon
                page.locator("#btn-settings").click()
                page.locator('[data-theme-choice="light"]').click()
                page.locator("#settings-dialog button.pill-btn.primary").click()
                page.mouse.click(p_e2["x"], p_e2["y"], button="right")
                delete_btn.wait_for(state="visible", timeout=3000)
                assert delete_btn.evaluate("el => getComputedStyle(el).backgroundColor") == "rgba(225, 57, 84, 0.5)"
                assert delete_btn.evaluate("el => getComputedStyle(el).color") == "rgb(255, 255, 255)"

                delete_btn.click()
                assert page.locator("#wire-edges .wire-group").count() == 0

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_saved_workflows_left_pane_ctrl_s_scroll_rename_and_two_step_delete(
        self, tmp_path: Path
    ) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        class NoDocNode(BaseModel):
            input_x: int = 1
            output_y: int

            def execute(self) -> None:
                self.output_y = self.input_x

        wf_dir = tmp_path / "saved_workflows"
        app = App(title="Saved Workflows E2E", workflows_dir=wf_dir).register(
            SourceNode, TransformNode, NoDocNode
        )
        static_dir = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
            workflow_store=app.workflow_store,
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

                # Folder is not created prematurely on boot
                assert not wf_dir.exists()
                assert page.locator("#saved-workflows-count").text_content() == "0"

                # Undocumented Python node hides palette & settings description instead of showing BaseModel docs
                no_doc_desc = page.locator(".palette-item", has_text="NoDocNode").locator(".palette-item-desc")
                assert no_doc_desc.evaluate("el => el.classList.contains('hidden')")
                assert (no_doc_desc.text_content() or "") == ""

                # Top-right Save icon sits between dividers right beside Run button
                top_right_order = page.evaluate(
                    """() => Array.from(document.querySelector('.floating-pill.top-right').children)
                    .map(el => el.id || el.className)"""
                )
                save_idx = top_right_order.index("btn-save-project")
                assert top_right_order[save_idx - 1] == "pill-divider"
                assert top_right_order[save_idx + 1] == "pill-divider"
                assert top_right_order.index("btn-run") < save_idx < top_right_order.index("btn-load")

                # Add a node, edit its value, and save via Ctrl+S
                page.locator(".palette-item", has_text="SourceNode").dblclick()
                page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input').fill("saved_v1")
                page.keyboard.press("Control+s")
                page.locator("#workflow-name-dialog").wait_for(state="visible", timeout=3000)
                page.locator("#wf-name-input").fill("alpha")
                page.locator("#btn-wf-name-submit").click()
                page.wait_for_function(
                    "() => document.querySelectorAll('.saved-workflow-item').length === 1",
                    timeout=3000,
                )
                assert (wf_dir / "alpha.flow.json").is_file()

                # Update node value and press Ctrl+S again -> overwrites immediately without modal
                page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input').fill("saved_v2")
                page.keyboard.press("Control+s")
                page.wait_for_function(
                    "() => (document.getElementById('toast').textContent || '').includes('alpha.flow.json')",
                    timeout=3000,
                )
                assert page.locator("#workflow-name-dialog").evaluate("el => !el.open")
                saved_alpha = json.loads((wf_dir / "alpha.flow.json").read_text(encoding="utf-8"))
                assert saved_alpha["nodes"][0]["values"]["input_msg"] == "saved_v2"

                # Save 3 more workflows via API/UI so 4 items exist -> list caps at 3 visible & scrolls
                for extra_name, msg_val in [("beta", "from_beta"), ("gamma", "from_gamma"), ("delta", "from_delta")]:
                    app.workflow_store.save_workflow(
                        extra_name,
                        {
                            "version": 1,
                            "nodes": [
                                {"id": "n1", "type": "SourceNode", "x": 100, "y": 100, "values": {"input_msg": msg_val}},
                            ],
                            "edges": [],
                        },
                    )
                page.reload(wait_until="networkidle")
                page.wait_for_function(
                    "() => document.querySelectorAll('.saved-workflow-item').length === 4",
                    timeout=5000,
                )
                scroll_metrics = page.evaluate(
                    """() => {
                      const el = document.getElementById('saved-workflows-list');
                      return { clientH: el.clientHeight, scrollH: el.scrollHeight };
                    }"""
                )
                assert scroll_metrics["clientH"] <= 106
                assert scroll_metrics["scrollH"] > scroll_metrics["clientH"]

                # Click "beta" to load it immediately onto canvas
                page.locator('.saved-workflow-item[data-workflow-name="beta"]').click()
                page.wait_for_function(
                    "() => Boolean(document.querySelector('.saved-workflow-item[data-workflow-name=\"beta\"].active')) && document.querySelectorAll('.mf-node').length === 1",
                    timeout=3000,
                )
                assert (
                    page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input').input_value()
                    == "from_beta"
                )
                assert page.locator('.saved-workflow-item[data-workflow-name="beta"]').evaluate(
                    "el => el.classList.contains('active')"
                )

                # UX layout check: rename & delete icon buttons sit comfortably inside workflow item without touching borders
                beta_item = page.locator('.saved-workflow-item[data-workflow-name="beta"]')
                beta_rename = beta_item.locator(".saved-wf-btn.rename")
                beta_delete = beta_item.locator(".saved-wf-btn.delete")
                beta_rename.hover()
                item_box = beta_item.bounding_box()
                ren_box = beta_rename.bounding_box()
                del_box = beta_delete.bounding_box()
                assert item_box is not None and ren_box is not None and del_box is not None
                assert ren_box["width"] <= 21 and ren_box["height"] <= 21
                assert del_box["width"] <= 21 and del_box["height"] <= 21
                assert ren_box["y"] >= item_box["y"] + 4
                assert ren_box["y"] + ren_box["height"] <= item_box["y"] + item_box["height"] - 4
                assert del_box["y"] >= item_box["y"] + 4
                assert del_box["y"] + del_box["height"] <= item_box["y"] + item_box["height"] - 4
                assert del_box["x"] + del_box["width"] <= item_box["x"] + item_box["width"] - 5
                assert ren_box["x"] + ren_box["width"] <= del_box["x"] - 2

                # Rename "delta" -> "zeta" via pencil icon
                page.locator('.saved-workflow-item[data-workflow-name="delta"] .saved-wf-btn.rename').click()
                page.locator("#workflow-name-dialog").wait_for(state="visible", timeout=3000)
                page.locator("#wf-name-input").fill("zeta")
                page.locator("#btn-wf-name-submit").click()
                page.wait_for_function(
                    "() => Boolean(document.querySelector('.saved-workflow-item[data-workflow-name=\"zeta\"]'))",
                    timeout=3000,
                )
                assert not (wf_dir / "delta.flow.json").exists()
                assert (wf_dir / "zeta.flow.json").is_file()

                # Delete "zeta" -> requires 2 confirmation dialogs
                page.locator('.saved-workflow-item[data-workflow-name="zeta"] .saved-wf-btn.delete').click()
                del_dialog = page.locator("#workflow-delete-dialog")
                del_dialog.wait_for(state="visible", timeout=3000)
                assert page.locator("#wf-delete-step-badge").text_content() == "Step 1 of 2"
                page.locator("#btn-wf-delete-confirm").click()
                assert page.locator("#wf-delete-step-badge").text_content() == "Step 2 of 2"
                assert (wf_dir / "zeta.flow.json").is_file()
                page.locator("#btn-wf-delete-confirm").click()
                page.wait_for_function(
                    "() => !document.querySelector('.saved-workflow-item[data-workflow-name=\"zeta\"]')",
                    timeout=3000,
                )
                assert not (wf_dir / "zeta.flow.json").exists()
                assert page.locator("#saved-workflows-count").text_content() == "3"

                # Undocumented node hides #node-settings-desc cleanly in Node Settings dialog
                page.locator(".palette-item", has_text="NoDocNode").dblclick()
                page.locator('.mf-node[data-node-id="n2"] .mf-node-header').dblclick()
                page.locator("#node-settings-dialog").wait_for(state="visible", timeout=3000)
                assert page.locator("#node-settings-desc").evaluate("el => el.classList.contains('hidden')")
                page.locator("#btn-ns-close").click()

                # Lock canvas: blocks loading a different saved workflow from left pane, but Save button still works
                page.locator("#btn-lock").click()
                page.locator('.saved-workflow-item[data-workflow-name="alpha"]').click()
                assert page.locator("#toast").text_content() and "unlock" in page.locator("#toast").text_content().lower()
                assert page.locator('.saved-workflow-item[data-workflow-name="beta"]').evaluate(
                    "el => el.classList.contains('active')"
                )

                # UX layout check: rename & delete icon buttons sit comfortably inside workflow item without touching borders
                beta_item = page.locator('.saved-workflow-item[data-workflow-name="beta"]')
                beta_rename = beta_item.locator(".saved-wf-btn.rename")
                beta_delete = beta_item.locator(".saved-wf-btn.delete")
                beta_rename.hover()
                item_box = beta_item.bounding_box()
                ren_box = beta_rename.bounding_box()
                del_box = beta_delete.bounding_box()
                assert item_box is not None and ren_box is not None and del_box is not None
                assert ren_box["width"] <= 21 and ren_box["height"] <= 21
                assert del_box["width"] <= 21 and del_box["height"] <= 21
                assert ren_box["y"] >= item_box["y"] + 4
                assert ren_box["y"] + ren_box["height"] <= item_box["y"] + item_box["height"] - 4
                assert del_box["y"] >= item_box["y"] + 4
                assert del_box["y"] + del_box["height"] <= item_box["y"] + item_box["height"] - 4
                assert del_box["x"] + del_box["width"] <= item_box["x"] + item_box["width"] - 5
                assert ren_box["x"] + ren_box["width"] <= del_box["x"] - 2
                page.locator("#btn-save-project").click()
                page.wait_for_function(
                    "() => (document.getElementById('toast').textContent || '').includes('beta.flow.json')",
                    timeout=3000,
                )
                saved_beta = json.loads((wf_dir / "beta.flow.json").read_text(encoding="utf-8"))
                assert len(saved_beta["nodes"]) == 2

                # Unlock, clear all nodes from active "beta", rebuild, and verify Save Choice dialog ("Save as New" vs "Save to Current")
                page.locator("#btn-lock").click()
                for nid in ["n1", "n2"]:
                    page.locator(f'.mf-node[data-node-id="{nid}"] .mf-node-header').click()
                    page.keyboard.press("Delete")
                assert page.locator(".mf-node").count() == 0

                page.locator(".palette-item", has_text="TransformNode").dblclick()
                page.locator('.mf-node .mf-port-row[data-port-name="input_a"] input').fill("rebuilt_val")
                page.keyboard.press("Control+s")
                choice_dialog = page.locator("#workflow-save-choice-dialog")
                choice_dialog.wait_for(state="visible", timeout=3000)

                # Save as New creates a new workflow while keeping original "beta" intact
                page.locator("#btn-wf-choice-new").click()
                page.locator("#workflow-name-dialog").wait_for(state="visible", timeout=3000)
                assert page.locator("#wf-name-input").input_value() == ""
                page.locator("#wf-name-input").fill("beta_new")
                page.locator("#btn-wf-name-submit").click()
                page.wait_for_function(
                    "() => Boolean(document.querySelector('.saved-workflow-item[data-workflow-name=\"beta_new\"]'))",
                    timeout=3000,
                )
                assert len(json.loads((wf_dir / "beta.flow.json").read_text(encoding="utf-8"))["nodes"]) == 2
                beta_new_json = json.loads((wf_dir / "beta_new.flow.json").read_text(encoding="utf-8"))
                assert beta_new_json["nodes"][0]["type"] == "TransformNode"
                assert beta_new_json["nodes"][0]["values"]["input_a"] == "rebuilt_val"

                # Clear "beta_new" again, add SourceNode, and choose "Save to Current"
                page.locator(".mf-node .mf-node-header").click()
                page.keyboard.press("Delete")
                page.locator(".palette-item", has_text="SourceNode").dblclick()
                page.locator("#btn-save-project").click()
                choice_dialog.wait_for(state="visible", timeout=3000)
                with page.expect_response(
                    lambda r: r.url.endswith("/api/workflows/save") and r.status == 200,
                    timeout=5000,
                ):
                    page.locator("#btn-wf-choice-overwrite").click()
                page.wait_for_function(
                    "() => !document.getElementById('workflow-save-choice-dialog').open",
                    timeout=3000,
                )
                overwritten_json = json.loads((wf_dir / "beta_new.flow.json").read_text(encoding="utf-8"))
                assert overwritten_json["nodes"][0]["type"] == "SourceNode"

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_execution_logs_drawer_maximize_80_percent_stderr_filters_and_inspect(
        self, tmp_path: Path
    ) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        class VerboseLogNode(BaseModel):
            """Emits long stdout, stderr, and >400 char output for logs testing."""

            input_tag: str = "alpha"
            output_text: str

            def execute(self) -> None:
                print(f"STDOUT_HEAD_{self.input_tag}_" + ("s" * 1050) + "_STDOUT_TAIL")
                print(f"STDERR_WARN_{self.input_tag}_" + ("e" * 1050) + "_STDERR_TAIL", file=sys.stderr)
                self.output_text = f"FULL_OUT_{self.input_tag}_" + ("X" * 520) + "_OUT_TAIL"

        class ErrLogNode(BaseModel):
            """Prints stderr and raises an exception."""

            input_msg: str = "boom_logs"
            output_val: str

            def execute(self) -> None:
                print("ERR_NODE_STDERR_DETAIL", file=sys.stderr)
                raise RuntimeError(self.input_msg)

        app = App(title="Logs E2E").register(VerboseLogNode, ErrLogNode, TransformNode)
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

                # 1. Idle logs drawer shows empty state and allows text selection
                page.locator("#btn-logs").click()
                drawer = page.locator("#log-drawer")
                drawer.wait_for(state="visible", timeout=3000)
                assert page.locator("#log-empty").is_visible()
                assert drawer.evaluate("el => getComputedStyle(el).userSelect") == "text"
                page.locator("#btn-logs-close").click()

                # 2. Load graph with off-screen n1, failing n2, and skipped downstream n3
                flow_path = tmp_path / "logs_test.flow.json"
                flow_path.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "nodes": [
                                {"id": "n1", "type": "VerboseLogNode", "x": 2200, "y": 1400, "values": {}},
                                {"id": "n2", "type": "ErrLogNode", "x": 120, "y": 140, "values": {}},
                                {"id": "n3", "type": "TransformNode", "x": 480, "y": 140, "values": {}},
                            ],
                            "edges": [
                                {
                                    "id": "e1",
                                    "source": "n2",
                                    "source_port": "output_val",
                                    "target": "n3",
                                    "target_port": "input_a",
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                page.locator("#file-load-input").set_input_files(str(flow_path))
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 3",
                    timeout=5000,
                )

                # 3. Run workflow and verify done / error / skipped rows & stderr rendering
                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '1' && document.getElementById('stat-failed').textContent === '1'",
                    timeout=5000,
                )

                page.locator("#btn-logs").click()
                drawer.wait_for(state="visible", timeout=3000)

                done_row = page.locator(".log-row.done")
                err_row = page.locator(".log-row.error")
                skip_row = page.locator(".log-row.skipped")
                assert done_row.count() == 1
                assert err_row.count() == 1
                assert skip_row.count() == 1

                assert "STDOUT_HEAD_alpha" in (done_row.text_content() or "")
                assert "STDERR_WARN_alpha" in (done_row.text_content() or "")
                assert done_row.locator(".log-trunc-badge").is_visible()
                assert "ERR_NODE_STDERR_DETAIL" in (err_row.text_content() or "")
                assert "boom_logs" in (err_row.text_content() or "")

                log_styles = page.evaluate(
                    """() => {
                        const pick = (sel) => {
                            const el = document.querySelector(sel);
                            const c = el ? getComputedStyle(el) : null;
                            return c ? {
                                bg: c.backgroundColor,
                                borderLeftWidth: c.borderLeftWidth,
                                color: c.color,
                            } : null;
                        };
                        return {
                            doneRow: pick('.log-row.done'),
                            errRow: pick('.log-row.error'),
                            skipRow: pick('.log-row.skipped'),
                            outputsSec: pick('.log-section.outputs'),
                            outputsLabel: pick('.log-section.outputs .log-section-label'),
                            outKey: pick('.log-section.outputs .log-output-key'),
                            outType: pick('.log-section.outputs .log-output-type'),
                            outPreview: pick('.log-section.outputs .log-output-preview'),
                            errSec: pick('.log-section.error'),
                            errLabel: pick('.log-section.error .log-section-label'),
                            errPre: pick('.log-section.error .log-section-pre'),
                            skipSec: pick('.log-section.skipped'),
                            skipLabel: pick('.log-section.skipped .log-section-label'),
                            skipText: pick('.log-section.skipped .log-section-text'),
                        };
                    }"""
                )
                assert log_styles["doneRow"]["borderLeftWidth"] == "1px"
                assert log_styles["errRow"]["borderLeftWidth"] == "1px"
                assert log_styles["skipRow"]["borderLeftWidth"] == "1px"
                assert log_styles["outputsSec"]["bg"] == "rgba(45, 212, 143, 0.05)"
                assert log_styles["outputsSec"]["borderLeftWidth"] == "0px"
                assert log_styles["outputsLabel"]["color"] == "rgb(45, 212, 143)"
                assert log_styles["outKey"]["color"] == "rgb(45, 212, 143)"
                assert log_styles["outType"]["color"] == "rgb(45, 212, 143)"
                assert log_styles["outPreview"]["color"] == "rgb(238, 241, 248)"
                assert log_styles["errSec"]["borderLeftWidth"] == "0px"
                assert log_styles["errLabel"]["color"] == "rgb(255, 92, 114)"
                assert log_styles["errPre"]["color"] == "rgb(238, 241, 248)"
                assert log_styles["skipSec"]["bg"] == "rgba(245, 185, 66, 0.05)"
                assert log_styles["skipSec"]["borderLeftWidth"] == "0px"
                assert log_styles["skipLabel"]["color"] == "rgb(245, 185, 66)"
                assert log_styles["skipText"]["color"] == "rgb(238, 241, 248)"

                # 4. Status filters isolate Errors / Done / Skipped cleanly
                assert page.locator('[data-count-for="all"]').text_content() == "3"
                assert page.locator('[data-count-for="error"]').text_content() == "1"
                page.locator('[data-log-filter="error"]').click()
                assert err_row.is_visible()
                assert not done_row.is_visible()
                assert not skip_row.is_visible()
                page.locator('[data-log-filter="all"]').click()
                assert done_row.is_visible()
                assert skip_row.is_visible()

                # 5. Maximize icon button expands logs drawer to 80% full-screen (width & height)
                compact_box = drawer.bounding_box()
                assert compact_box is not None and compact_box["height"] <= 300

                page.locator("#btn-logs-maximize").click()
                assert drawer.evaluate("el => el.classList.contains('maximized')")
                assert page.locator("#log-drawer-backdrop").is_visible()
                max_box = drawer.bounding_box()
                vp = page.evaluate("() => ({ w: window.innerWidth, h: window.innerHeight })")
                assert max_box is not None
                assert abs(max_box["width"] - vp["w"] * 0.8) <= 2.5, max_box
                assert abs(max_box["height"] - vp["h"] * 0.8) <= 2.5, max_box

                # Escape restores compact drawer without closing it
                page.keyboard.press("Escape")
                assert not drawer.evaluate("el => el.classList.contains('maximized')")
                assert drawer.is_visible()
                restored_box = drawer.bounding_box()
                assert restored_box is not None and restored_box["height"] <= 300

                # 6. Locate button centers off-screen node n1 inside the visible stage
                done_row.locator('[data-action="locate"]').click()
                page.wait_for_timeout(50)
                assert page.locator('.mf-node[data-node-id="n1"]').evaluate(
                    "el => el.classList.contains('selected')"
                )
                n1_box = page.locator('.mf-node[data-node-id="n1"]').bounding_box()
                stage_box = page.locator("#canvas-stage").bounding_box()
                assert n1_box is not None and stage_box is not None
                n1_cx = n1_box["x"] + n1_box["width"] / 2
                n1_cy = n1_box["y"] + n1_box["height"] / 2
                assert stage_box["x"] <= n1_cx <= stage_box["x"] + stage_box["width"]
                assert stage_box["y"] <= n1_cy <= stage_box["y"] + stage_box["height"]

                # 7. Inspect button (and truncated badge) fetches /api/inspect and displays full >400 char output & full stdout/stderr
                done_row.locator('.log-action-btn[data-action="inspect"]').click()
                inspect_dialog = page.locator("#log-inspect-dialog")
                inspect_dialog.wait_for(state="visible", timeout=3000)
                page.wait_for_function(
                    "() => (document.getElementById('li-body')?.textContent || '').includes('_OUT_TAIL')",
                    timeout=5000,
                )
                inspect_text = page.locator("#li-body").text_content() or ""
                assert "_STDOUT_TAIL" in inspect_text
                assert "_STDERR_TAIL" in inspect_text
                assert "_OUT_TAIL" in inspect_text
                page.locator("#li-btn-done").click()
                assert not inspect_dialog.evaluate("el => el.open")

                # Clicking truncated badge also opens full inspection modal
                done_row.locator(".log-trunc-badge").click()
                inspect_dialog.wait_for(state="visible", timeout=3000)
                page.wait_for_function(
                    "() => (document.getElementById('li-body')?.textContent || '').includes('_OUT_TAIL')",
                    timeout=5000,
                )
                page.locator("#li-btn-close").click()
                assert not inspect_dialog.evaluate("el => el.open")

                # 8. Clear resets log rows back to empty state
                page.locator("#btn-logs-clear").click()
                assert page.locator(".log-row").count() == 0
                assert page.locator("#log-empty").is_visible()

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_refresh_safety_local_storage_draft_persistence(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        server, base_url, thread = _start_studio_server()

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

                # 1. Build unsaved graph: 2 nodes, wire, inline edit, move, zoom, and lock
                page.locator(".palette-item", has_text="SourceNode").drag_to(
                    page.locator("#canvas-stage"),
                    target_position={"x": 220, "y": 240},
                )
                page.locator(".palette-item", has_text="TransformNode").drag_to(
                    page.locator("#canvas-stage"),
                    target_position={"x": 620, "y": 240},
                )
                out_sock = page.locator(
                    '.mf-node[data-node-id="n1"] .mf-socket[data-direction="output"][data-port-name="output_text"]'
                ).bounding_box()
                in_sock = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="input"][data-port-name="input_a"]'
                ).bounding_box()
                assert out_sock is not None and in_sock is not None
                page.mouse.move(out_sock["x"] + out_sock["width"] / 2, out_sock["y"] + out_sock["height"] / 2)
                page.mouse.down()
                page.mouse.move(in_sock["x"] + in_sock["width"] / 2, in_sock["y"] + in_sock["height"] / 2, steps=6)
                page.mouse.up()

                page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input').fill("draft_kept_val")
                page.locator("#btn-zoom-in").click()
                page.locator("#btn-lock").click()
                zoom_before = page.locator("#btn-zoom-reset").text_content()
                world_before = page.locator("#canvas-world").evaluate("el => el.style.transform")

                # 2. Immediately reload page (pagehide flush) without manual Ctrl+S
                page.reload(wait_until="networkidle")
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 2",
                    timeout=5000,
                )
                assert page.locator("#wire-edges .wire-group").count() == 1
                assert (
                    page.locator('.mf-node[data-node-id="n1"] .mf-port-row[data-port-name="input_msg"] input').input_value()
                    == "draft_kept_val"
                )
                assert page.locator("#btn-zoom-reset").text_content() == zoom_before
                assert page.locator("#canvas-world").evaluate("el => el.style.transform") == world_before
                assert page.locator("#btn-lock").get_attribute("aria-pressed") == "true"
                _assert_all_edges_aligned(page)

                # 3. Unlock, delete all nodes, reload -> canvas remains empty
                page.locator("#btn-lock").click()
                for nid in ["n1", "n2"]:
                    page.locator(f'.mf-node[data-node-id="{nid}"] .mf-node-header').click()
                    page.keyboard.press("Delete")
                assert page.locator(".mf-node").count() == 0

                page.reload(wait_until="networkidle")
                assert page.locator(".mf-node").count() == 0
                assert page.locator("#empty-hint").is_visible()

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_fit_to_view_and_header_menu_trigger_discoverability(self, tmp_path: Path) -> None:
        playwright = pytest.importorskip("playwright.sync_api")
        server, base_url, thread = _start_studio_server()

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

                # 1. Load workflow whose nodes are far off-screen
                flow_path = tmp_path / "offscreen.flow.json"
                flow_path.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "nodes": [
                                {"id": "n1", "type": "SourceNode", "x": -900, "y": -500, "values": {}},
                                {"id": "n2", "type": "TransformNode", "x": 2400, "y": 1500, "values": {}},
                            ],
                            "edges": [
                                {
                                    "id": "e1",
                                    "source": "n1",
                                    "source_port": "output_text",
                                    "target": "n2",
                                    "target_port": "input_a",
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                page.locator("#file-load-input").set_input_files(str(flow_path))
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 2",
                    timeout=5000,
                )

                # 2. Click Fit-to-View -> frames both off-screen nodes inside #canvas-stage
                page.locator("#btn-zoom-fit").click()
                page.wait_for_timeout(40)
                stage_box = page.locator("#canvas-stage").bounding_box()
                assert stage_box is not None
                for nid in ("n1", "n2"):
                    nb = page.locator(f'.mf-node[data-node-id="{nid}"]').bounding_box()
                    assert nb is not None
                    assert nb["x"] >= stage_box["x"] - 1
                    assert nb["y"] >= stage_box["y"] - 1
                    assert nb["x"] + nb["width"] <= stage_box["x"] + stage_box["width"] + 1
                    assert nb["y"] + nb["height"] <= stage_box["y"] + stage_box["height"] + 1
                assert page.locator("#btn-zoom-reset").text_content() != "100%"
                _assert_all_edges_aligned(page)

                # 100% reset button still resets strictly to (0, 0, 1)
                page.locator("#btn-zoom-reset").click()
                assert page.locator("#btn-zoom-reset").text_content() == "100%"
                reset_transform = page.locator("#canvas-world").evaluate("el => el.style.transform")
                assert "translate3d(0px, 0px, 0px)" in reset_transform
                assert "scale(1)" in reset_transform

                # Fit again so n1 is clearly visible and interactable
                page.locator("#btn-zoom-fit").click()
                page.wait_for_timeout(40)

                # 3. Left-click subtle header ... trigger opens NodeMenu & runs single node
                trigger = page.locator('.mf-node[data-node-id="n1"] .mf-node-menu-trigger')
                assert trigger.is_visible()
                trigger.click()
                menu = page.locator(".mf-node-menu")
                menu.wait_for(state="visible", timeout=3000)

                # Second click on trigger toggles menu closed
                trigger.click()
                assert menu.evaluate("el => el.classList.contains('hidden')")

                # Open via trigger and execute single node via Run button
                trigger.click()
                menu.wait_for(state="visible", timeout=3000)
                menu.locator('[data-action="run"]').click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '1'",
                    timeout=5000,
                )

                # Dragging via center of node header still moves node cleanly
                hdr = page.locator('.mf-node[data-node-id="n1"] .mf-node-header').bounding_box()
                n1_before = page.locator('.mf-node[data-node-id="n1"]').bounding_box()
                assert hdr is not None and n1_before is not None
                page.mouse.move(hdr["x"] + hdr["width"] / 2, hdr["y"] + hdr["height"] / 2)
                page.mouse.down()
                page.mouse.move(hdr["x"] + hdr["width"] / 2 + 60, hdr["y"] + hdr["height"] / 2 + 40, steps=6)
                page.mouse.up()
                n1_after = page.locator('.mf-node[data-node-id="n1"]').bounding_box()
                assert n1_after is not None
                assert abs((n1_after["x"] - n1_before["x"]) - 60) < 3

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
