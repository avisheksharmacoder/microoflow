from __future__ import annotations

import json
import queue
import threading
import time
from typing import Any


def bounded_repr(
    value: Any,
    max_chars: int = 400,
    *,
    append_ellipsis: bool = True,
    _seen: set[int] | None = None,
    _depth: int = 0,
) -> tuple[str, bool]:
    """Formats a bounded repr string without traversing huge containers in full."""
    if max_chars <= 0:
        return ("..." if append_ellipsis else ""), True

    if value is None or isinstance(value, (bool, int, float)):
        raw = repr(value)
        if len(raw) > max_chars:
            return (raw[:max_chars] + "..." if append_ellipsis else raw[:max_chars]), True
        return raw, False

    if isinstance(value, str):
        raw = repr(value if len(value) <= max_chars + 2 else value[: max_chars + 2])
        if len(raw) > max_chars:
            return (raw[:max_chars] + "..." if append_ellipsis else raw[:max_chars]), True
        return raw, False

    if isinstance(value, (bytes, bytearray)):
        raw = repr(value if len(value) <= max_chars + 2 else value[: max_chars + 2])
        if len(raw) > max_chars:
            return (raw[:max_chars] + "..." if append_ellipsis else raw[:max_chars]), True
        return raw, False

    is_exact_container = type(value) in (list, tuple, set, frozenset, dict)
    if is_exact_container:
        seen = _seen if _seen is not None else set()
        obj_id = id(value)
        if obj_id in seen:
            if isinstance(value, list):
                return "[...]", False
            if isinstance(value, tuple):
                return "(...)", False
            if isinstance(value, frozenset):
                return "frozenset({...})", False
            return "{...}", False

        if len(value) == 0:
            if isinstance(value, list):
                return "[]", False
            if isinstance(value, tuple):
                return "()", False
            if isinstance(value, set):
                return "set()", False
            if isinstance(value, frozenset):
                return "frozenset()", False
            return "{}", False

        if _depth >= 4:
            if isinstance(value, list):
                stub = "[...]"
            elif isinstance(value, tuple):
                stub = "(...)"
            elif isinstance(value, frozenset):
                stub = "frozenset({...})"
            else:
                stub = "{...}"
            return (stub[:max_chars] + "..." if len(stub) > max_chars and append_ellipsis else stub[:max_chars]), True

        seen.add(obj_id)
        try:
            if isinstance(value, list):
                prefix, suffix = "[", "]"
            elif isinstance(value, tuple):
                prefix = "("
                suffix = ",)" if len(value) == 1 else ")"
            elif isinstance(value, set):
                prefix, suffix = "{", "}"
            elif isinstance(value, frozenset):
                prefix, suffix = "frozenset({", "})"
            else:
                prefix, suffix = "{", "}"

            parts: list[str] = []
            total_len = len(prefix)
            stopped_early = False
            budget_limit = max_chars + 1

            if isinstance(value, dict):
                for idx, (k, v) in enumerate(value.items()):
                    sep = ", " if idx > 0 else ""
                    rem = budget_limit - total_len - len(sep)
                    if rem <= 0:
                        stopped_early = True
                        break
                    k_txt, k_trunc = bounded_repr(
                        k, rem, append_ellipsis=False, _seen=seen, _depth=_depth + 1
                    )
                    rem_val = max(1, rem - len(k_txt) - 2)
                    v_txt, v_trunc = bounded_repr(
                        v, rem_val, append_ellipsis=False, _seen=seen, _depth=_depth + 1
                    )
                    entry = f"{sep}{k_txt}: {v_txt}"
                    parts.append(entry)
                    total_len += len(entry)
                    if k_trunc or v_trunc or total_len + len(suffix) > max_chars:
                        stopped_early = True
                        break
            else:
                for idx, item in enumerate(value):
                    sep = ", " if idx > 0 else ""
                    rem = budget_limit - total_len - len(sep)
                    if rem <= 0:
                        stopped_early = True
                        break
                    item_txt, item_trunc = bounded_repr(
                        item, rem, append_ellipsis=False, _seen=seen, _depth=_depth + 1
                    )
                    entry = f"{sep}{item_txt}"
                    parts.append(entry)
                    total_len += len(entry)
                    if item_trunc or total_len + len(suffix) > max_chars:
                        stopped_early = True
                        break

            full = prefix + "".join(parts) + suffix
            if stopped_early or len(full) > max_chars:
                sliced = full[:max_chars]
                return (sliced + "..." if append_ellipsis else sliced), True
            return full, False
        finally:
            seen.remove(obj_id)

    try:
        raw = repr(value)
    except Exception as exc:
        raw = f"<unrepresentable {type(value).__name__}: {exc}>"
    truncated = len(raw) > max_chars
    if truncated:
        return (raw[:max_chars] + "..." if append_ellipsis else raw[:max_chars]), True
    return raw, False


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

    if isinstance(value, (list, tuple, set, frozenset)):
        preview, truncated = bounded_repr(value, max_chars, append_ellipsis=True)
        return {
            "type": type_name,
            "length": len(value),
            "preview": preview,
            "truncated": truncated,
        }

    if isinstance(value, dict):
        preview, truncated = bounded_repr(value, max_chars, append_ellipsis=True)
        return {
            "type": "dict",
            "length": len(value),
            "preview": preview,
            "truncated": truncated,
        }

    preview, truncated = bounded_repr(value, max_chars, append_ellipsis=True)
    return {
        "type": type_name,
        "preview": preview,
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
