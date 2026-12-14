from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import contextvars
import copy
import io
import json
import math
import sys
import threading
import time
import traceback
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine

from pydantic import BaseModel, ValidationError

from .events import EventBus, bounded_repr, make_preview
from .graph import CompiledGraph, GraphError, compile_graph
from .registry import NodeContractError, NodeRegistry, NodeSpec, PortSpec

MUTABLE_CONTAINERS = (list, dict, set, bytearray)
IMMUTABLE_PRIMITIVES = (bool, int, float, str, bytes, type(None))
JS_MAX_SAFE_INT = 9_007_199_254_740_991

_STDOUT_VAR: contextvars.ContextVar[io.StringIO | None] = contextvars.ContextVar(
    "microoflow_stdout", default=None
)
_STDERR_VAR: contextvars.ContextVar[io.StringIO | None] = contextvars.ContextVar(
    "microoflow_stderr", default=None
)
_STREAM_LOCK = threading.Lock()
_STREAM_DEPTH = 0
_ORIG_STDOUT: Any = None
_ORIG_STDERR: Any = None


class _ContextStreamProxy:
    """Routes sys.stdout/stderr per-context so unrelated threads are never captured."""

    def __init__(
        self, fallback: Any, var: contextvars.ContextVar[io.StringIO | None]
    ) -> None:
        self._fallback = fallback
        self._var = var

    def _target(self) -> Any:
        buf = self._var.get()
        return buf if buf is not None else self._fallback

    def write(self, data: str) -> int:
        return int(self._target().write(data))

    def writelines(self, lines: Any) -> None:
        self._target().writelines(lines)

    def flush(self) -> None:
        self._target().flush()

    def isatty(self) -> bool:
        buf = self._var.get()
        if buf is not None:
            return False
        return bool(getattr(self._fallback, "isatty", lambda: False)())

    def __getattr__(self, name: str) -> Any:
        target = self._target()
        if target is not None and hasattr(target, name):
            return getattr(target, name)
        return getattr(self._fallback, name)


@contextlib.contextmanager
def _capture_node_streams(stdout_buf: io.StringIO, stderr_buf: io.StringIO) -> Any:
    global _STREAM_DEPTH, _ORIG_STDOUT, _ORIG_STDERR
    with _STREAM_LOCK:
        if _STREAM_DEPTH == 0:
            _ORIG_STDOUT = sys.stdout
            _ORIG_STDERR = sys.stderr
            sys.stdout = _ContextStreamProxy(_ORIG_STDOUT, _STDOUT_VAR)  # type: ignore[assignment]
            sys.stderr = _ContextStreamProxy(_ORIG_STDERR, _STDERR_VAR)  # type: ignore[assignment]
        _STREAM_DEPTH += 1

    tok_out = _STDOUT_VAR.set(stdout_buf)
    tok_err = _STDERR_VAR.set(stderr_buf)
    try:
        yield
    finally:
        _STDERR_VAR.reset(tok_err)
        _STDOUT_VAR.reset(tok_out)
        with _STREAM_LOCK:
            _STREAM_DEPTH -= 1
            if _STREAM_DEPTH == 0:
                sys.stdout = _ORIG_STDOUT
                sys.stderr = _ORIG_STDERR
                _ORIG_STDOUT = None
                _ORIG_STDERR = None


class _RunAsyncLoop:
    """Single per-run asyncio event loop executed on one dedicated daemon thread."""

    def __init__(self, run_id: str) -> None:
        self._run_id = run_id
        self._loop: asyncio.AbstractEventLoop | None = None
        self._ready = threading.Event()
        self._thread: threading.Thread | None = None
        self._start_error: BaseException | None = None
        self._lock = threading.Lock()

    def _ensure_started(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._loop is None:
                self._ready.clear()
                self._start_error = None
                thread = threading.Thread(
                    target=self._run_loop,
                    name=f"microoflow-async-{self._run_id}",
                    daemon=True,
                )
                self._thread = thread
                thread.start()
                self._ready.wait()
                if self._start_error is not None:
                    raise RuntimeError("Failed to start async event loop.") from self._start_error
                if self._loop is None:
                    raise RuntimeError("Async event loop failed to initialize.")
            return self._loop

    def _run_loop(self) -> None:
        loop: asyncio.AbstractEventLoop | None = None
        try:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
        except BaseException as exc:
            self._start_error = exc
            return
        finally:
            self._ready.set()

        try:
            loop.run_forever()
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.run_until_complete(loop.shutdown_asyncgens())
        finally:
            asyncio.set_event_loop(None)
            loop.close()

    def run_coro(
        self,
        execute_fn: Callable[[], Coroutine[Any, Any, Any]],
        stdout_buf: io.StringIO,
        stderr_buf: io.StringIO,
    ) -> None:
        loop = self._ensure_started()

        async def _invoke() -> None:
            tok_out = _STDOUT_VAR.set(stdout_buf)
            tok_err = _STDERR_VAR.set(stderr_buf)
            try:
                await execute_fn()
            finally:
                _STDERR_VAR.reset(tok_err)
                _STDOUT_VAR.reset(tok_out)

        fut = asyncio.run_coroutine_threadsafe(_invoke(), loop)
        fut.result()

    def close(self) -> None:
        with self._lock:
            loop = self._loop
            thread = self._thread
            self._loop = None
            self._thread = None
        if loop is not None:
            with contextlib.suppress(RuntimeError):
                loop.call_soon_threadsafe(loop.stop)
        if thread is not None:
            thread.join(timeout=5.0)


def _is_deeply_immutable(value: Any, *, _depth: int = 0) -> bool:
    if isinstance(value, IMMUTABLE_PRIMITIVES):
        return True
    if _depth >= 16:
        return False
    if type(value) in (tuple, frozenset):
        return all(_is_deeply_immutable(item, _depth=_depth + 1) for item in value)
    return False


def _safe_deepcopy(value: Any) -> Any:
    if _is_deeply_immutable(value):
        return value
    if isinstance(value, BaseModel):
        try:
            return value.model_copy(deep=True)
        except Exception:
            pass
    try:
        return copy.deepcopy(value)
    except TypeError:
        return value


def _materialize_port_default(port: PortSpec, resolved_so_far: dict[str, Any]) -> Any:
    if port.default_factory is not None:
        if port.default_factory_takes_data:
            return port.default_factory(dict(resolved_so_far))
        return port.default_factory()
    return _safe_deepcopy(port.default)


@dataclass(slots=True)
class NodeRunRecord:
    node_id: str
    type_name: str
    status: str  # "done" | "error" | "skipped"
    duration_ms: float
    stdout: str
    stderr: str
    outputs_preview: dict[str, dict[str, Any]] = field(default_factory=dict)
    error: str | None = None


@dataclass(slots=True)
class RunContext:
    run_id: str
    status: str = "running"  # "running" | "completed" | "cancelled" | "failed"
    passed: int = 0
    failed: int = 0
    outputs: dict[tuple[str, str], Any] = field(default_factory=dict)
    records: dict[str, NodeRunRecord] = field(default_factory=dict)
    view_data: dict[str, Any] = field(default_factory=dict)


def _coerce_ui_value(
    raw: Any, port: PortSpec, resolved_so_far: dict[str, Any] | None = None
) -> Any:
    """Allows JSON literals in list/dict inputs typed into HTML text fields."""
    if raw is None and port.default_factory is not None:
        return _materialize_port_default(port, resolved_so_far or {})
    if isinstance(raw, str):
        if raw == "" and port.type_kind != "str" and port.has_default:
            return _materialize_port_default(port, resolved_so_far or {})
        if port.type_kind in ("list", "dict"):
            stripped = raw.strip()
            if stripped:
                try:
                    return json.loads(stripped)
                except json.JSONDecodeError:
                    return raw
        if port.type_kind == "bool":
            low = raw.strip().lower()
            if low in ("true", "1", "yes"):
                return True
            if low in ("false", "0", "no"):
                return False
    return raw


def _format_inspect_dict_key(k: Any) -> str:
    if k is None:
        return '"null"'
    if isinstance(k, bool):
        return '"true"' if k else '"false"'
    if isinstance(k, int):
        return f'"{k}"'
    if isinstance(k, float) and math.isfinite(k):
        return json.dumps(str(k), ensure_ascii=False)
    if isinstance(k, str):
        return json.dumps(k, ensure_ascii=False)
    return json.dumps(str(k), ensure_ascii=False)


class _BoundedInspectJsonWriter:
    """Streams indent=2 inspect JSON and halts traversal once max_chars is exceeded."""

    def __init__(self, max_chars: int) -> None:
        self.max_chars = max_chars
        self.chunks: list[str] = []
        self.total = 0
        self.stopped = False
        self.seen: set[int] = set()

    def _emit(self, text: str) -> bool:
        self.chunks.append(text)
        self.total += len(text)
        if self.total > self.max_chars:
            self.stopped = True
            return False
        return True

    def write(self, value: Any, depth: int = 0) -> bool:
        if self.stopped:
            return False
        if depth >= 32:
            return self._emit(json.dumps(repr(value), ensure_ascii=False))
        if value is None or isinstance(value, (bool, int, float)):
            return self._emit(json.dumps(value, ensure_ascii=False))
        if isinstance(value, str):
            rem = max(0, self.max_chars + 1 - self.total)
            slice_val = value if len(value) <= rem else value[:rem]
            return self._emit(json.dumps(slice_val, ensure_ascii=False))
        if isinstance(value, (bytes, bytearray)):
            return self._emit(
                json.dumps(f"<{type(value).__name__} {len(value)} bytes>", ensure_ascii=False)
            )

        if isinstance(value, (list, dict)):
            obj_id = id(value)
            if obj_id in self.seen:
                return self._emit(json.dumps(f"<circular {type(value).__name__}>", ensure_ascii=False))
            if len(value) == 0:
                return self._emit("[]" if isinstance(value, list) else "{}")

            self.seen.add(obj_id)
            try:
                child_indent = "  " * (depth + 1)
                close_indent = "  " * depth
                if isinstance(value, list):
                    if not self._emit("[\n"):
                        return False
                    last_idx = len(value) - 1
                    for idx, item in enumerate(value):
                        if not self._emit(child_indent):
                            return False
                        if not self.write(item, depth + 1):
                            return False
                        if idx < last_idx:
                            if not self._emit(",\n"):
                                return False
                    return self._emit(f"\n{close_indent}]")

                if not self._emit("{\n"):
                    return False
                last_idx = len(value) - 1
                for idx, (k, v) in enumerate(value.items()):
                    key_tok = _format_inspect_dict_key(k)
                    if not self._emit(f"{child_indent}{key_tok}: "):
                        return False
                    if not self.write(v, depth + 1):
                        return False
                    if idx < last_idx:
                        if not self._emit(",\n"):
                            return False
                return self._emit(f"\n{close_indent}}}")
            finally:
                self.seen.remove(obj_id)

        if isinstance(value, (tuple, set, frozenset)):
            rem = max(0, self.max_chars + 1 - self.total)
            txt, _ = bounded_repr(value, rem, append_ellipsis=False)
            return self._emit(json.dumps(txt, ensure_ascii=False))

        rem = max(0, self.max_chars + 1 - self.total)
        txt, _ = bounded_repr(value, rem, append_ellipsis=False)
        return self._emit(json.dumps(txt, ensure_ascii=False))


def _dump_bounded_inspect_json(value: Any, max_chars: int) -> tuple[str, bool]:
    writer = _BoundedInspectJsonWriter(max_chars)
    writer.write(value, 0)
    raw = "".join(writer.chunks)
    truncated = writer.stopped or len(raw) > max_chars
    return (raw[:max_chars] if truncated else raw), truncated


def _serialize_inspect_value(value: Any, max_chars: int = 100_000) -> dict[str, Any]:
    """Serializes full node output values on demand for /api/inspect without bloating SSE."""
    type_name = type(value).__name__

    if isinstance(value, str):
        truncated = len(value) > max_chars
        return {
            "type": "str",
            "length": len(value),
            "value": value[:max_chars],
            "truncated": truncated,
        }

    if isinstance(value, (bytes, bytearray)):
        preview = f"<{type_name} {len(value)} bytes>"
        return {"type": type_name, "length": len(value), "value": preview, "truncated": True}

    if isinstance(value, (list, dict)):
        text, truncated = _dump_bounded_inspect_json(value, max_chars)
        return {
            "type": type_name,
            "length": len(value),
            "value": text,
            "truncated": truncated,
        }

    if isinstance(value, (tuple, set, frozenset)):
        text, truncated = bounded_repr(value, max_chars, append_ellipsis=False)
        return {
            "type": type_name,
            "length": len(value),
            "value": text,
            "truncated": truncated,
        }

    text, truncated = bounded_repr(value, max_chars, append_ellipsis=False)
    return {"type": type_name, "value": text, "truncated": truncated}


def _to_json_safe(
    value: Any,
    *,
    max_chars: int = 200_000,
    max_items: int = 5_000,
    _depth: int = 0,
) -> Any:
    """Converts nested Python values into RFC-8259 JSON-safe structures."""
    if _depth >= 12:
        return repr(value)[:max_chars]
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value if abs(value) <= JS_MAX_SAFE_INT else str(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else repr(value)
    if isinstance(value, str):
        return value if len(value) <= max_chars else value[:max_chars]
    if isinstance(value, (bytes, bytearray)):
        return f"<{type(value).__name__} {len(value)} bytes>"
    if isinstance(value, (list, tuple)):
        return [
            _to_json_safe(item, max_chars=max_chars, max_items=max_items, _depth=_depth + 1)
            for item in value[:max_items]
        ]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for idx, (k, v) in enumerate(value.items()):
            if idx >= max_items:
                break
            out[str(k)] = _to_json_safe(
                v, max_chars=max_chars, max_items=max_items, _depth=_depth + 1
            )
        return out
    return repr(value)[:max_chars]


def _serialize_view_value(
    value: Any,
    *,
    max_chars: int = 200_000,
    max_items: int = 5_000,
    _depth: int = 0,
) -> dict[str, Any]:
    """Serializes View input values with explicit Python type metadata for Studio renderers."""
    type_name = type(value).__name__

    if _depth >= 12:
        raw = repr(value)
        return {
            "python_type": type_name,
            "data": None,
            "repr": raw[:max_chars],
            "truncated": len(raw) > max_chars,
        }

    if value is None:
        return {"python_type": "NoneType", "data": None, "repr": "None", "truncated": False}

    if isinstance(value, bool):
        return {"python_type": "bool", "data": value, "repr": repr(value), "truncated": False}

    if isinstance(value, int):
        safe = abs(value) <= JS_MAX_SAFE_INT
        return {
            "python_type": "int",
            "data": value if safe else str(value),
            "safe_int": safe,
            "repr": str(value),
            "truncated": False,
        }

    if isinstance(value, float):
        finite = math.isfinite(value)
        return {
            "python_type": "float",
            "data": value if finite else None,
            "non_finite": not finite,
            "repr": repr(value),
            "truncated": False,
        }

    if isinstance(value, str):
        return {
            "python_type": "str",
            "length": len(value),
            "data": value[:max_chars],
            "truncated": len(value) > max_chars,
        }

    if isinstance(value, (bytes, bytearray)):
        summary = f"<{type_name} {len(value)} bytes>"
        return {
            "python_type": type_name,
            "length": len(value),
            "data": summary,
            "repr": summary,
            "truncated": True,
        }

    if isinstance(value, tuple):
        items = [
            _serialize_view_value(
                item, max_chars=max_chars, max_items=max_items, _depth=_depth + 1
            )
            for item in value[:max_items]
        ]
        raw, repr_trunc = bounded_repr(value, max_chars, append_ellipsis=False)
        return {
            "python_type": "tuple",
            "length": len(value),
            "items": items,
            "repr": raw,
            "truncated": len(value) > max_items or repr_trunc,
        }

    if isinstance(value, list):
        data = _to_json_safe(
            value, max_chars=max_chars, max_items=max_items, _depth=_depth
        )
        return {
            "python_type": "list",
            "length": len(value),
            "data": data,
            "truncated": len(value) > max_items,
        }

    if isinstance(value, dict):
        data: dict[str, Any] = {}
        entries: list[dict[str, Any]] = []
        for idx, (k, v) in enumerate(value.items()):
            if idx >= max_items:
                break
            key_str = str(k)
            safe_val = _to_json_safe(
                v, max_chars=max_chars, max_items=max_items, _depth=_depth + 1
            )
            data[key_str] = safe_val
            entries.append(
                {
                    "key": key_str,
                    "key_repr": repr(k),
                    "key_type": type(k).__name__,
                    "value_type": type(v).__name__,
                    "value": safe_val,
                }
            )
        return {
            "python_type": "dict",
            "length": len(value),
            "data": data,
            "entries": entries,
            "truncated": len(value) > max_items,
        }

    if isinstance(value, (set, frozenset)):
        raw, truncated = bounded_repr(value, max_chars, append_ellipsis=False)
        return {
            "python_type": type_name,
            "length": len(value),
            "repr": raw,
            "truncated": truncated,
        }

    raw, truncated = bounded_repr(value, max_chars, append_ellipsis=False)
    return {
        "python_type": type_name,
        "repr": raw,
        "truncated": truncated,
    }


@dataclass(slots=True)
class _NodeOutcome:
    node_id: str
    type_name: str
    status: str  # "done" | "error"
    duration_ms: float
    stdout: str
    stderr: str
    outputs: dict[str, Any] = field(default_factory=dict)
    previews: dict[str, dict[str, Any]] = field(default_factory=dict)
    view_snapshot: Any = None
    view_kind: str | None = None
    error: str | None = None


class WorkflowRunner:
    """Executes compiled graphs on a dedicated worker thread with fresh per-run state."""

    def __init__(
        self, registry: NodeRegistry, bus: EventBus, *, max_workers: int = 4
    ) -> None:
        if not isinstance(max_workers, int) or isinstance(max_workers, bool) or max_workers < 1:
            raise ValueError("max_workers must be a positive integer.")
        self._registry = registry
        self._bus = bus
        self._max_workers = max_workers
        self._lock = threading.Lock()
        self._running = False
        self._cancel_event = threading.Event()
        self._active_thread: threading.Thread | None = None
        self._last_context: RunContext | None = None

    def _resolve_worker_count(
        self, payload: dict[str, Any], max_workers: int | None
    ) -> int:
        if max_workers is not None:
            if (
                not isinstance(max_workers, int)
                or isinstance(max_workers, bool)
                or max_workers < 1
            ):
                raise ValueError("max_workers must be a positive integer.")
            return max_workers
        raw = payload.get("max_workers") if isinstance(payload, dict) else None
        if raw is not None:
            if not isinstance(raw, int) or isinstance(raw, bool) or raw < 1:
                raise GraphError("'max_workers' must be a positive integer.")
            return raw
        return self._max_workers

    def is_running(self) -> bool:
        with self._lock:
            return self._running

    def start_run(
        self, payload: dict[str, Any], *, max_workers: int | None = None
    ) -> str:
        workers = self._resolve_worker_count(payload, max_workers)
        with self._lock:
            if self._running:
                raise GraphError("A workflow run is already in progress.")
            compiled = compile_graph(payload, self._registry)
            run_id = uuid.uuid4().hex[:10]
            ctx = RunContext(run_id=run_id)
            self._cancel_event.clear()
            self._last_context = ctx
            self._running = True

            worker = threading.Thread(
                target=self._execute_graph,
                args=(compiled, ctx, workers),
                name=f"microoflow-run-{run_id}",
                daemon=True,
            )
            self._active_thread = worker
            worker.start()
            return run_id

    def run_sync(
        self, payload: dict[str, Any], *, max_workers: int | None = None
    ) -> RunContext:
        workers = self._resolve_worker_count(payload, max_workers)
        with self._lock:
            if self._running:
                raise GraphError("A workflow run is already in progress.")
            compiled = compile_graph(payload, self._registry)
            ctx = RunContext(run_id=uuid.uuid4().hex[:10])
            self._cancel_event.clear()
            self._last_context = ctx
            self._running = True
        self._execute_graph(compiled, ctx, workers)
        return ctx

    def stop(self) -> bool:
        with self._lock:
            if self._running:
                self._cancel_event.set()
                return True
            return False

    def inspect_node(self, run_id: str, node_id: str) -> dict[str, Any] | None:
        ctx = self._last_context
        if ctx is None or ctx.run_id != run_id:
            return None
        record = ctx.records.get(node_id)
        if record is None:
            return None

        full_outputs: dict[str, dict[str, Any]] = {}
        for port_name, preview in record.outputs_preview.items():
            key = (node_id, port_name)
            if key in ctx.outputs:
                full_outputs[port_name] = _serialize_inspect_value(ctx.outputs[key])
            else:
                full_outputs[port_name] = preview

        result: dict[str, Any] = {
            "run_id": run_id,
            "node_id": record.node_id,
            "type_name": record.type_name,
            "status": record.status,
            "duration_ms": record.duration_ms,
            "stdout": record.stdout,
            "stderr": record.stderr,
            "outputs": full_outputs,
            "error": record.error,
        }
        try:
            spec = self._registry.get(record.type_name)
        except NodeContractError:
            spec = None
        if spec is not None and spec.view_kind is not None and node_id in ctx.view_data:
            result["view"] = {
                "kind": spec.view_kind,
                "port": spec.view_input_port,
                "payload": _serialize_view_value(ctx.view_data[node_id]),
            }
        return result

    def _snapshot_wired_inputs(
        self,
        node_id: str,
        spec: NodeSpec,
        graph: CompiledGraph,
        ctx: RunContext,
    ) -> dict[str, Any]:
        wired_raw: dict[str, Any] = {}
        for port_name in spec.inputs:
            edge = graph.incoming.get((node_id, port_name))
            if edge is not None:
                src_key = (edge.source, edge.source_port)
                # Deep-copy wired mutable values before worker dispatch so downstream edits never mutate ctx.outputs
                wired_raw[port_name] = _safe_deepcopy(ctx.outputs[src_key])
        return wired_raw

    def _run_node_isolated(
        self,
        node_id: str,
        ui_values: dict[str, Any],
        spec: NodeSpec,
        wired_raw: dict[str, Any],
        async_loop: _RunAsyncLoop,
    ) -> _NodeOutcome:
        t0 = time.perf_counter()
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()

        try:
            validated_inputs = self._resolve_inputs(
                node_id, ui_values, spec, wired_raw=wired_raw
            )
            view_snapshot: Any = None
            has_view = spec.view_kind is not None and spec.view_input_port is not None
            if has_view and spec.view_input_port is not None:
                view_snapshot = _safe_deepcopy(validated_inputs[spec.view_input_port])
            instance = spec.cls.model_construct(**validated_inputs)

            with _capture_node_streams(stdout_buf, stderr_buf):
                if spec.is_async:
                    async_loop.run_coro(instance.execute, stdout_buf, stderr_buf)
                else:
                    instance.execute()

            outputs: dict[str, Any] = {}
            previews: dict[str, dict[str, Any]] = {}
            for port_name, port in spec.outputs.items():
                if port_name not in instance.__dict__:
                    raise RuntimeError(
                        f"Output '{port_name}' was not assigned inside {spec.type_name}.execute()."
                    )
                raw_out = instance.__dict__[port_name]
                validated_out = port.adapter.validate_python(raw_out, strict=True)
                outputs[port_name] = validated_out
                previews[port_name] = make_preview(validated_out)

            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return _NodeOutcome(
                node_id=node_id,
                type_name=spec.type_name,
                status="done",
                duration_ms=elapsed_ms,
                stdout=stdout_buf.getvalue(),
                stderr=stderr_buf.getvalue(),
                outputs=outputs,
                previews=previews,
                view_snapshot=view_snapshot if has_view else None,
                view_kind=spec.view_kind,
            )
        except Exception as exc:
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return _NodeOutcome(
                node_id=node_id,
                type_name=spec.type_name,
                status="error",
                duration_ms=elapsed_ms,
                stdout=stdout_buf.getvalue(),
                stderr=stderr_buf.getvalue(),
                error=self._format_error(exc),
            )

    def _record_node_outcome(
        self,
        outcome: _NodeOutcome,
        ctx: RunContext,
        graph_nodes: dict[str, Any],
        scoped_dependents: dict[str, list[str]],
        remaining_deps: dict[str, int],
        ready: deque[str],
        blocked: set[str],
        settled: set[str],
    ) -> None:
        nid = outcome.node_id
        settled.add(nid)

        if outcome.status == "done":
            for port_name, val in outcome.outputs.items():
                ctx.outputs[(nid, port_name)] = val
            if outcome.view_kind is not None:
                ctx.view_data[nid] = outcome.view_snapshot
            ctx.passed += 1
            record = NodeRunRecord(
                node_id=nid,
                type_name=outcome.type_name,
                status="done",
                duration_ms=outcome.duration_ms,
                stdout=outcome.stdout,
                stderr=outcome.stderr,
                outputs_preview=outcome.previews,
            )
            ctx.records[nid] = record
            done_payload: dict[str, Any] = {
                "run_id": ctx.run_id,
                "node_id": nid,
                "type_name": outcome.type_name,
                "duration_ms": outcome.duration_ms,
                "stdout": record.stdout[:1000],
                "stderr": record.stderr[:1000],
                "outputs": outcome.previews,
                "passed": ctx.passed,
                "failed": ctx.failed,
            }
            if outcome.view_kind is not None:
                done_payload["view_kind"] = outcome.view_kind
            self._bus.emit("node_done", done_payload)

            for dep_id in scoped_dependents.get(nid, ()):
                if dep_id in blocked or dep_id in settled:
                    continue
                remaining_deps[dep_id] -= 1
                if remaining_deps[dep_id] == 0 and not self._cancel_event.is_set():
                    ready.append(dep_id)
            return

        ctx.failed += 1
        record = NodeRunRecord(
            node_id=nid,
            type_name=outcome.type_name,
            status="error",
            duration_ms=outcome.duration_ms,
            stdout=outcome.stdout,
            stderr=outcome.stderr,
            error=outcome.error,
        )
        ctx.records[nid] = record
        self._bus.emit(
            "node_error",
            {
                "run_id": ctx.run_id,
                "node_id": nid,
                "type_name": outcome.type_name,
                "duration_ms": outcome.duration_ms,
                "stdout": record.stdout[:1000],
                "stderr": record.stderr[:1000],
                "error": outcome.error,
                "passed": ctx.passed,
                "failed": ctx.failed,
            },
        )

        if self._cancel_event.is_set():
            return

        # Mark all scoped downstream dependents skipped once in topological breadth order
        skip_queue: deque[str] = deque(scoped_dependents.get(nid, ()))
        while skip_queue:
            dep_id = skip_queue.popleft()
            if dep_id in blocked or dep_id in settled:
                continue
            blocked.add(dep_id)
            settled.add(dep_id)
            dep_spec = self._registry.get(graph_nodes[dep_id].type_name)
            skip_rec = NodeRunRecord(
                node_id=dep_id,
                type_name=dep_spec.type_name,
                status="skipped",
                duration_ms=0.0,
                stdout="",
                stderr="",
                error="Skipped because an upstream node failed.",
            )
            ctx.records[dep_id] = skip_rec
            self._bus.emit(
                "node_skipped",
                {
                    "run_id": ctx.run_id,
                    "node_id": dep_id,
                    "type_name": dep_spec.type_name,
                    "reason": skip_rec.error,
                    "passed": ctx.passed,
                    "failed": ctx.failed,
                },
            )
            for child_id in scoped_dependents.get(dep_id, ()):
                if child_id not in blocked and child_id not in settled:
                    skip_queue.append(child_id)

    def _execute_graph(
        self, graph: CompiledGraph, ctx: RunContext, max_workers: int = 1
    ) -> None:
        total = len(graph.order)
        self._bus.emit("run_started", {"run_id": ctx.run_id, "total_nodes": total})

        order_set = set(graph.order)
        order_index = {nid: idx for idx, nid in enumerate(graph.order)}
        remaining_deps: dict[str, int] = {nid: 0 for nid in graph.order}
        scoped_dependents: dict[str, list[str]] = {nid: [] for nid in graph.order}
        for src_id in graph.order:
            deps_sorted = sorted(
                (dst_id for dst_id in graph.dependents.get(src_id, ()) if dst_id in order_set),
                key=lambda nid: order_index[nid],
            )
            scoped_dependents[src_id] = deps_sorted
            for dst_id in deps_sorted:
                remaining_deps[dst_id] += 1

        ready: deque[str] = deque(nid for nid in graph.order if remaining_deps[nid] == 0)
        blocked: set[str] = set()
        settled: set[str] = set()
        async_loop = _RunAsyncLoop(ctx.run_id)

        try:
            if max_workers == 1 or total <= 1:
                while ready:
                    if self._cancel_event.is_set():
                        ctx.status = "cancelled"
                        break
                    node_id = ready.popleft()
                    if node_id in blocked or node_id in settled:
                        continue
                    node_inst = graph.nodes[node_id]
                    spec = self._registry.get(node_inst.type_name)
                    self._bus.emit(
                        "node_running",
                        {"run_id": ctx.run_id, "node_id": node_id, "type_name": spec.type_name},
                    )
                    wired_raw = self._snapshot_wired_inputs(node_id, spec, graph, ctx)
                    outcome = self._run_node_isolated(
                        node_id, node_inst.values, spec, wired_raw, async_loop
                    )
                    self._record_node_outcome(
                        outcome,
                        ctx,
                        graph.nodes,
                        scoped_dependents,
                        remaining_deps,
                        ready,
                        blocked,
                        settled,
                    )
            else:
                effective_workers = min(max_workers, total)
                in_flight: dict[concurrent.futures.Future[_NodeOutcome], str] = {}
                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=effective_workers,
                    thread_name_prefix=f"microoflow-w-{ctx.run_id}",
                ) as executor:
                    while (ready and not self._cancel_event.is_set()) or in_flight:
                        while (
                            ready
                            and not self._cancel_event.is_set()
                            and len(in_flight) < effective_workers
                        ):
                            node_id = ready.popleft()
                            if node_id in blocked or node_id in settled:
                                continue
                            node_inst = graph.nodes[node_id]
                            spec = self._registry.get(node_inst.type_name)
                            self._bus.emit(
                                "node_running",
                                {
                                    "run_id": ctx.run_id,
                                    "node_id": node_id,
                                    "type_name": spec.type_name,
                                },
                            )
                            wired_raw = self._snapshot_wired_inputs(node_id, spec, graph, ctx)
                            fut = executor.submit(
                                self._run_node_isolated,
                                node_id,
                                node_inst.values,
                                spec,
                                wired_raw,
                                async_loop,
                            )
                            in_flight[fut] = node_id

                        if not in_flight:
                            break

                        done_futs, _ = concurrent.futures.wait(
                            in_flight.keys(),
                            return_when=concurrent.futures.FIRST_COMPLETED,
                        )
                        for fut in done_futs:
                            in_flight.pop(fut, None)
                            outcome = fut.result()
                            self._record_node_outcome(
                                outcome,
                                ctx,
                                graph.nodes,
                                scoped_dependents,
                                remaining_deps,
                                ready,
                                blocked,
                                settled,
                            )

                if self._cancel_event.is_set() and len(settled) < total:
                    ctx.status = "cancelled"

            if ctx.status == "running":
                ctx.status = "failed" if ctx.failed > 0 else "completed"
        finally:
            async_loop.close()
            # Clear running state before emitting run_finished so immediate re-runs succeed
            with self._lock:
                self._running = False
                if self._active_thread is threading.current_thread():
                    self._active_thread = None
            self._bus.emit(
                "run_finished",
                {
                    "run_id": ctx.run_id,
                    "status": ctx.status,
                    "passed": ctx.passed,
                    "failed": ctx.failed,
                },
            )

    def _resolve_inputs(
        self,
        node_id: str,
        ui_values: dict[str, Any],
        spec: NodeSpec,
        graph: CompiledGraph | None = None,
        ctx: RunContext | None = None,
        *,
        wired_raw: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        resolved: dict[str, Any] = {}
        for port_name, port in spec.inputs.items():
            if wired_raw is not None and port_name in wired_raw:
                resolved[port_name] = port.adapter.validate_python(
                    wired_raw[port_name], strict=True
                )
            elif graph is not None and ctx is not None and (node_id, port_name) in graph.incoming:
                edge = graph.incoming[(node_id, port_name)]
                src_key = (edge.source, edge.source_port)
                raw_val = _safe_deepcopy(ctx.outputs[src_key])
                resolved[port_name] = port.adapter.validate_python(raw_val, strict=True)
            elif port_name in ui_values:
                coerced = _coerce_ui_value(ui_values[port_name], port, resolved)
                resolved[port_name] = port.adapter.validate_python(coerced, strict=False)
            elif port.has_default:
                default_val = _materialize_port_default(port, resolved)
                resolved[port_name] = port.adapter.validate_python(default_val, strict=False)
            else:
                raise ValueError(f"Missing required input '{port_name}'.")
        return resolved

    @staticmethod
    def _format_error(exc: Exception) -> str:
        if isinstance(exc, ValidationError):
            lines = [f"{e['type']}: {e['msg']}" for e in exc.errors()]
            return "ValidationError — " + "; ".join(lines)
        tb = traceback.format_exception_only(type(exc), exc)
        return "".join(tb).strip()
