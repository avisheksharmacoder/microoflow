from __future__ import annotations

import json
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

                # Install steady-state DOM telemetry + rAF duration spy inside Chrome page
                page.evaluate(
                    """() => {
                      window.__mfPerf = { rect: 0, qsa: 0, style: 0, rafMaxMs: 0 };
                      const origRect = Element.prototype.getBoundingClientRect;
                      Element.prototype.getBoundingClientRect = function() {
                        window.__mfPerf.rect++;
                        return origRect.apply(this, arguments);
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
                page.evaluate("() => { window.__mfPerf = { rect: 0, qsa: 0, style: 0, rafMaxMs: 0 }; }")
                page.mouse.move(hdr["x"] + 160, hdr["y"] + 90, steps=20)
                page.wait_for_timeout(40)
                drag_counts = page.evaluate("() => window.__mfPerf")
                page.mouse.up()
                page.wait_for_timeout(40)
                assert drag_counts["rect"] == 0 and drag_counts["qsa"] == 0 and drag_counts["style"] == 0, drag_counts
                assert drag_counts["rafMaxMs"] < 8.0, f"Slow node drag rAF: {drag_counts}"

                # 2. Wire drag over 20 frames on visible node n2 output socket
                sb = page.locator(
                    '.mf-node[data-node-id="n2"] .mf-socket[data-direction="output"][data-port-name="output_out"]'
                ).bounding_box()
                assert sb is not None
                page.mouse.move(sb["x"] + sb["width"] / 2, sb["y"] + sb["height"] / 2)
                page.mouse.down()
                page.evaluate("() => { window.__mfPerf = { rect: 0, qsa: 0, style: 0, rafMaxMs: 0 }; }")
                page.mouse.move(sb["x"] + 100, sb["y"] + 50, steps=20)
                page.wait_for_timeout(40)
                wire_counts = page.evaluate("() => window.__mfPerf")
                page.mouse.up()
                page.wait_for_timeout(40)
                assert wire_counts["rect"] == 0 and wire_counts["qsa"] == 0 and wire_counts["style"] == 0, wire_counts
                assert wire_counts["rafMaxMs"] < 8.0, f"Slow wire drag rAF: {wire_counts}"

                # 3. Background canvas pan over 20 frames (empty gap at x=554, y=410)
                page.mouse.move(554, 410)
                page.mouse.down()
                page.evaluate("() => { window.__mfPerf = { rect: 0, qsa: 0, style: 0, rafMaxMs: 0 }; }")
                page.mouse.move(714, 510, steps=20)
                page.wait_for_timeout(40)
                pan_counts = page.evaluate("() => window.__mfPerf")
                page.mouse.up()
                page.wait_for_timeout(40)
                assert pan_counts["rect"] == 0 and pan_counts["qsa"] == 0 and pan_counts["style"] == 0, pan_counts
                assert pan_counts["rafMaxMs"] < 8.0, f"Slow pan rAF: {pan_counts}"

                _assert_all_edges_aligned(page, tolerance_px=2.5)

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
