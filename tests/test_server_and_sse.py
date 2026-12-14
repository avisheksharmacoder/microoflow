from __future__ import annotations

import json
import socket
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from microoflow import App
from microoflow.server import MicrooflowHTTPServer


class TupleDictNode(BaseModel):
    output_data: dict[Any, Any]

    def execute(self) -> None:
        self.output_data = {(1, 2): "ok", "plain": [1, 2]}


class WaitNode(BaseModel):
    output_done: bool

    def execute(self) -> None:
        time.sleep(0.15)
        self.output_done = True


class TailNode(BaseModel):
    input_done: bool
    output_done: bool

    def execute(self) -> None:
        self.output_done = self.input_done


def _start_server(app: App, static_dir: Path) -> tuple[MicrooflowHTTPServer, str, int, threading.Thread]:
    server = MicrooflowHTTPServer(
        ("127.0.0.1", 0),
        title=app.title,
        registry=app.registry,
        runner=app.runner,
        bus=app.bus,
        static_dir=static_dir,
    )
    host, port = server.server_address
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    )
    thread.start()
    return server, host, port, thread


class TestServerValidationSecurityAndSSE:
    def test_event_bus_evicts_full_queue_and_signals_stream_close(self) -> None:
        app = App(title="Bus Overflow")
        slow_q, closed_ev = app.bus.subscribe_stream()
        healthy_q = app.bus.subscribe()

        try:
            for idx in range(260):
                app.bus.emit("burst", {"seq": idx})
                # Keep healthy subscriber drained so only slow_q overflows
                while not healthy_q.empty():
                    healthy_q.get_nowait()

            assert closed_ev.is_set() is True
            assert slow_q not in app.bus._subscribers
            assert healthy_q in app.bus._subscribers

            # Sentinel "" was queued so a blocked reader wakes immediately
            items = []
            while not slow_q.empty():
                items.append(slow_q.get_nowait())
            assert "" in items

            app.bus.emit("after", {"ok": True})
            last = healthy_q.get_nowait()
            assert json.loads(last[len("data: ") :].strip())["event"] == "after"
        finally:
            app.bus.unsubscribe(slow_q)
            app.bus.unsubscribe(healthy_q)

    def test_sse_overflow_closes_slow_subscriber_instead_of_hanging(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        app = App(title="SSE Overflow")
        healthy_sub = app.bus.subscribe()

        # Stall the SSE handler thread on sub.get() until 260 events overflow its queue
        stall_entered = threading.Event()
        stall_release = threading.Event()
        orig_subscribe_stream = app.bus.subscribe_stream

        class _GatedQueue:
            def __init__(self, inner: Any) -> None:
                self._inner = inner
                self._first = True

            def get(self, timeout: float | None = None) -> str:
                if self._first:
                    self._first = False
                    stall_entered.set()
                    stall_release.wait(timeout=3.0)
                return self._inner.get(timeout=timeout)

            def __getattr__(self, name: str) -> Any:
                return getattr(self._inner, name)

        def _gated_subscribe_stream() -> tuple[Any, threading.Event]:
            q, ev = orig_subscribe_stream()
            return _GatedQueue(q), ev

        monkeypatch.setattr(app.bus, "subscribe_stream", _gated_subscribe_stream)
        server, host, port, thread = _start_server(app, tmp_path)

        try:
            sock = socket.create_connection((host, port), timeout=3.0)
            try:
                sock.sendall(
                    b"GET /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
                )
                initial = b""
                while b"server_hello" not in initial:
                    chunk = sock.recv(4096)
                    assert chunk, "SSE stream closed prematurely"
                    initial += chunk

                assert stall_entered.wait(timeout=2.0)
                for idx in range(260):
                    app.bus.emit("burst_test", {"seq": idx})
                    while not healthy_sub.empty():
                        healthy_sub.get_nowait()
                stall_release.set()

                # Server must exit SSE loop immediately upon closed_ev and close TCP socket
                sock.settimeout(2.0)
                t0 = time.monotonic()
                while True:
                    chunk = sock.recv(65536)
                    if not chunk:
                        break
                assert (time.monotonic() - t0) < 1.5
            finally:
                stall_release.set()
                sock.close()

            # Healthy subscribers continue receiving new events cleanly
            while not healthy_sub.empty():
                healthy_sub.get_nowait()
            app.bus.emit("after_overflow", {"ok": True})
            raw = healthy_sub.get(timeout=1.0)
            evt = json.loads(raw[len("data: ") :].strip())
            assert evt["event"] == "after_overflow"
            assert evt["ok"] is True
        finally:
            app.bus.unsubscribe(healthy_sub)
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_http_errors_stop_endpoint_inspect_tuple_keys_and_static_traversal(
        self, tmp_path: Path
    ) -> None:
        (tmp_path / "index.html").write_text("<h1>OK</h1>", encoding="utf-8")
        secret_outside = tmp_path.parent / "outside_secret.txt"
        secret_outside.write_text("SECRET", encoding="utf-8")

        app = App(title="HTTP Security").register(TupleDictNode, WaitNode, TailNode)
        server, host, port, thread = _start_server(app, tmp_path)
        base_url = f"http://{host}:{port}"

        try:
            # 1. Invalid JSON and non-object JSON body -> 400
            for body in (b"{bad", b"[]", b'"str"'):
                req = urllib.request.Request(
                    f"{base_url}/api/run",
                    data=body,
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with pytest.raises(urllib.error.HTTPError) as exc:
                    urllib.request.urlopen(req, timeout=3.0)
                assert exc.value.code == 400

            # 2. Unknown POST path -> 404
            req_404 = urllib.request.Request(
                f"{base_url}/api/unknown", data=b"{}", method="POST"
            )
            with pytest.raises(urllib.error.HTTPError) as exc404:
                urllib.request.urlopen(req_404, timeout=3.0)
            assert exc404.value.code == 404

            # 3. Path traversal blocked on static endpoint -> 404
            for bad_path in (
                "/../outside_secret.txt",
                "/%2e%2e/outside_secret.txt",
                "/C:/Windows/win.ini",
            ):
                with pytest.raises(urllib.error.HTTPError) as trav_exc:
                    urllib.request.urlopen(f"{base_url}{bad_path}", timeout=3.0)
                assert trav_exc.value.code == 404

            # 4. Run TupleDictNode and verify /api/inspect returns valid JSON (no 500)
            ctx = app.runner.run_sync(
                {"nodes": [{"id": "n1", "type": "TupleDictNode", "values": {}}], "edges": []}
            )
            with urllib.request.urlopen(
                f"{base_url}/api/inspect/{ctx.run_id}/n1", timeout=3.0
            ) as resp:
                assert resp.status == 200
                parsed = json.loads(resp.read().decode("utf-8"))
                assert "(1, 2)" in parsed["outputs"]["output_data"]["value"]

            # 5. POST /api/stop idle vs running
            req_idle_stop = urllib.request.Request(
                f"{base_url}/api/stop", data=b"{}", method="POST"
            )
            with urllib.request.urlopen(req_idle_stop, timeout=3.0) as resp:
                assert json.loads(resp.read().decode("utf-8")) == {"stopped": False}

            run_req = urllib.request.Request(
                f"{base_url}/api/run",
                data=json.dumps(
                    {
                        "nodes": [
                            {"id": "w1", "type": "WaitNode", "values": {}},
                            {"id": "t1", "type": "TailNode", "values": {}},
                        ],
                        "edges": [
                            {
                                "id": "e1",
                                "source": "w1",
                                "source_port": "output_done",
                                "target": "t1",
                                "target_port": "input_done",
                            }
                        ],
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(run_req, timeout=3.0) as resp:
                assert resp.status == 202

            stop_req = urllib.request.Request(
                f"{base_url}/api/stop", data=b"{}", method="POST"
            )
            with urllib.request.urlopen(stop_req, timeout=3.0) as resp:
                assert json.loads(resp.read().decode("utf-8")) == {"stopped": True}

            deadline = time.monotonic() + 3.0
            while app.runner.is_running() and time.monotonic() < deadline:
                time.sleep(0.02)
            assert app.runner._last_context is not None
            assert app.runner._last_context.status == "cancelled"

            # 6. Static asset serving returns ETag + Cache-Control: no-cache and honors If-None-Match -> 304
            css_file = tmp_path / "studio.css"
            css_file.write_text("body { color: #111; }\n", encoding="utf-8")
            with urllib.request.urlopen(f"{base_url}/studio.css", timeout=3.0) as resp:
                assert resp.status == 200
                etag = resp.headers.get("ETag")
                assert etag
                assert resp.headers.get("Cache-Control") == "no-cache"
                assert b"#111" in resp.read()

            req_304 = urllib.request.Request(
                f"{base_url}/studio.css",
                headers={"If-None-Match": etag},
            )
            with pytest.raises(urllib.error.HTTPError) as exc304:
                urllib.request.urlopen(req_304, timeout=3.0)
            assert exc304.value.code == 304

            time.sleep(0.02)
            css_file.write_text("body { color: #222222; }\n", encoding="utf-8")
            req_updated = urllib.request.Request(
                f"{base_url}/studio.css",
                headers={"If-None-Match": etag},
            )
            with urllib.request.urlopen(req_updated, timeout=3.0) as resp2:
                assert resp2.status == 200
                assert resp2.headers.get("ETag") != etag
                assert b"#222222" in resp2.read()
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
            if secret_outside.exists():
                secret_outside.unlink()
