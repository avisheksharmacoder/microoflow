from __future__ import annotations

import json
import queue
import threading
import time
from typing import Any


def make_preview(value: Any, max_chars: int = 400) -> dict[str, Any]:
    """Produces a compact, JSON-safe summary so large payloads never stall the UI."""
    type_name = type(value).__name__

    if value is None or isinstance(value, (bool, int, float)):
        return {"type": type_name, "preview": repr(value), "truncated": False}

    if isinstance(value, str):
        truncated = len(value) > max_chars
        text = value[:max_chars] + ("..." if truncated else "")
        return {
            "type": "str",
            "length": len(value),
            "preview": text,
            "truncated": truncated,
        }

    if isinstance(value, (bytes, bytearray)):
        return {
            "type": type_name,
            "length": len(value),
            "preview": f"<{type_name} {len(value)} bytes>",
            "truncated": True,
        }

    if isinstance(value, (list, tuple, set)):
        raw = repr(value)
        truncated = len(raw) > max_chars
        return {
            "type": type_name,
            "length": len(value),
            "preview": raw[:max_chars] + ("..." if truncated else ""),
            "truncated": truncated,
        }

    if isinstance(value, dict):
        raw = repr(value)
        truncated = len(raw) > max_chars
        return {
            "type": "dict",
            "length": len(value),
            "preview": raw[:max_chars] + ("..." if truncated else ""),
            "truncated": truncated,
        }

    raw = repr(value)
    truncated = len(raw) > max_chars
    return {
        "type": type_name,
        "preview": raw[:max_chars] + ("..." if truncated else ""),
        "truncated": truncated,
    }


class EventBus:
    """Thread-safe pub/sub broker streaming SSE payloads to connected studio tabs."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: list[queue.Queue[str]] = []
        self._closed_signals: dict[int, threading.Event] = {}

    def subscribe(self) -> queue.Queue[str]:
        q, _ = self.subscribe_stream()
        return q

    def subscribe_stream(self) -> tuple[queue.Queue[str], threading.Event]:
        q: queue.Queue[str] = queue.Queue(maxsize=256)
        closed = threading.Event()
        with self._lock:
            self._subscribers.append(q)
            self._closed_signals[id(q)] = closed
        return q, closed

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)
            self._closed_signals.pop(id(q), None)

    def wake_all(self) -> None:
        """Signals active SSE subscriber loops to exit cleanly on server shutdown."""
        with self._lock:
            for q in self._subscribers:
                ev = self._closed_signals.get(id(q))
                if ev is not None:
                    ev.set()
                _signal_queue_close(q)

    def emit(self, event_type: str, payload: dict[str, Any]) -> None:
        envelope = {
            "event": event_type,
            "ts": round(time.time(), 3),
            **payload,
        }
        try:
            serialized = json.dumps(envelope, ensure_ascii=False, allow_nan=False)
        except ValueError:
            serialized = json.dumps(envelope, ensure_ascii=False)
        message = f"data: {serialized}\n\n"
        with self._lock:
            dead: list[queue.Queue[str]] = []
            for q in self._subscribers:
                try:
                    q.put_nowait(message)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self._subscribers.remove(q)
                ev = self._closed_signals.pop(id(q), None)
                if ev is not None:
                    ev.set()
                _signal_queue_close(q)


def _signal_queue_close(q: queue.Queue[str]) -> None:
    try:
        q.put_nowait("")
        return
    except queue.Full:
        pass
    try:
        q.get_nowait()
        q.put_nowait("")
    except (queue.Empty, queue.Full):
        pass
