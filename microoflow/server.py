from __future__ import annotations

import json
import mimetypes
import queue
import threading
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from .events import EventBus
from .graph import GraphError
from .registry import NodeContractError, NodeRegistry
from .runner import WorkflowRunner

MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024

MIME_MAP = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


class MicrooflowHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        title: str,
        registry: NodeRegistry,
        runner: WorkflowRunner,
        bus: EventBus,
        static_dir: Path,
        boot_id: str | None = None,
    ) -> None:
        self.studio_title = title
        self.registry = registry
        self.runner = runner
        self.bus = bus
        self.static_dir = static_dir.resolve()
        self.boot_id = boot_id or uuid.uuid4().hex[:8]
        self._closing = threading.Event()
        super().__init__(server_address, MicrooflowRequestHandler)

    def shutdown(self) -> None:
        self._closing.set()
        self.bus.wake_all()
        super().shutdown()


class MicrooflowRequestHandler(BaseHTTPRequestHandler):
    server: MicrooflowHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        # Keep terminal clean unless debugging
        return

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/nodes":
            schema = self.server.registry.export_schema()
            schema["title"] = self.server.studio_title
            schema["boot_id"] = self.server.boot_id
            self._send_json(HTTPStatus.OK, schema)
            return

        if path == "/api/events":
            self._handle_sse()
            return

        if path.startswith("/api/inspect/"):
            parts = path.strip("/").split("/")
            if len(parts) == 4:
                try:
                    data = self.server.runner.inspect_node(
                        unquote(parts[2]), unquote(parts[3])
                    )
                except Exception as exc:
                    self._send_json(
                        HTTPStatus.INTERNAL_SERVER_ERROR,
                        {"error": f"Failed to inspect node: {exc}"},
                    )
                    return
                if data is not None:
                    self._send_json(HTTPStatus.OK, data)
                    return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Run record not found."})
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/run":
            body = self._read_json_body()
            if body is None:
                return
            try:
                run_id = self.server.runner.start_run(body)
            except (GraphError, NodeContractError) as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            self._send_json(HTTPStatus.ACCEPTED, {"run_id": run_id})
            return

        if path == "/api/stop":
            stopped = self.server.runner.stop()
            self._send_json(HTTPStatus.OK, {"stopped": stopped})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint."})

    def _handle_sse(self) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()

        sub, closed_ev = self.server.bus.subscribe_stream()
        try:
            hello = json.dumps(
                {"event": "server_hello", "boot_id": self.server.boot_id},
                ensure_ascii=False,
            )
            self.wfile.write(f"retry: 350\n: connected\n\ndata: {hello}\n\n".encode("utf-8"))
            self.wfile.flush()
            while not self.server._closing.is_set() and not closed_ev.is_set():
                try:
                    msg = sub.get(timeout=15.0)
                    if not msg or closed_ev.is_set():
                        break
                    self.wfile.write(msg.encode("utf-8"))
                    self.wfile.flush()
                except queue.Empty:
                    if closed_ev.is_set():
                        break
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.close_connection = True
            self.server.bus.unsubscribe(sub)

    def _serve_static(self, url_path: str) -> None:
        rel = "index.html" if url_path in ("/", "") else unquote(url_path).lstrip("/")
        candidate = (self.server.static_dir / rel).resolve()

        # Prevent directory traversal outside static_dir
        if not candidate.is_relative_to(self.server.static_dir) or not candidate.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": f"File not found: {rel}"})
            return

        ext = candidate.suffix.lower()
        content_type = (
            MIME_MAP.get(ext)
            or mimetypes.guess_type(str(candidate))[0]
            or "application/octet-stream"
        )
        data = candidate.read_bytes()

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > MAX_REQUEST_BODY_BYTES:
                raise ValueError("Invalid Content-Length.")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("JSON body must be an object.")
            return data
        except Exception as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"Invalid JSON: {exc}"})
            return None

    def _send_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
        try:
            text = json.dumps(payload, ensure_ascii=False, allow_nan=False)
        except ValueError:
            text = json.dumps(payload, ensure_ascii=False)
        encoded = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)
