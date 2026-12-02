from __future__ import annotations

import asyncio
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
from dataclasses import dataclass, field
from typing import Any, Callable, Coroutine

from pydantic import BaseModel, ValidationError

from .events import EventBus, make_preview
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


def _run_async_execute(
    execute_fn: Callable[[], Coroutine[Any, Any, Any]],
    stdout_buf: io.StringIO,
    stderr_buf: io.StringIO,
) -> None:
    async def _invoke() -> None:
        tok_out = _STDOUT_VAR.set(stdout_buf)
        tok_err = _STDERR_VAR.set(stderr_buf)
        try:
            await execute_fn()
        finally:
            _STDERR_VAR.reset(tok_err)
            _STDOUT_VAR.reset(tok_out)

    has_running_loop = False
    try:
        asyncio.get_running_loop()
        has_running_loop = True
    except RuntimeError:
        has_running_loop = False

    if not has_running_loop:
        asyncio.run(_invoke())
        return

    # Running inside an active event loop (e.g. Jupyter / FastAPI): run in a dedicated thread.
    exc_holder: list[BaseException] = []
    ctx_copy = contextvars.copy_context()

    def _worker() -> None:
        try:
            ctx_copy.run(asyncio.run, _invoke())
        except BaseException as exc:  # pragma: no cover - propagated below
            exc_holder.append(exc)

    thread = threading.Thread(
        target=_worker, name="microoflow-async-bridge", daemon=True
    )
    thread.start()
    thread.join()
    if exc_holder:
        raise exc_holder[0]


def _safe_deepcopy(value: Any) -> Any:
    if isinstance(value, IMMUTABLE_PRIMITIVES):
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


def _normalize_inspect_container(
    value: Any, *, _seen: set[int] | None = None, _depth: int = 0
) -> Any:
    """Normalizes dict keys, circular references, and non-JSON types for /api/inspect."""
    if _depth >= 32:
        return repr(value)
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (bytes, bytearray)):
        return f"<{type(value).__name__} {len(value)} bytes>"

    seen = _seen if _seen is not None else set()
    obj_id = id(value)
    if isinstance(value, (list, tuple, dict, set, frozenset)):
        if obj_id in seen:
            return f"<circular {type(value).__name__}>"
        seen.add(obj_id)
        try:
            if isinstance(value, list):
                return [
                    _normalize_inspect_container(item, _seen=seen, _depth=_depth + 1)
                    for item in value
                ]
            if isinstance(value, dict):
                out: dict[str | int | float | bool | None, Any] = {}
                for k, v in value.items():
                    norm_k = (
                        k
                        if (
                            k is None
                            or isinstance(k, (str, int, bool))
                            or (isinstance(k, float) and math.isfinite(k))
                        )
                        else str(k)
                    )
                    out[norm_k] = _normalize_inspect_container(
                        v, _seen=seen, _depth=_depth + 1
                    )
                return out
            return repr(value)
        finally:
            seen.remove(obj_id)
    return repr(value)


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
        normalized = _normalize_inspect_container(value)
        text = json.dumps(normalized, indent=2, ensure_ascii=False, default=repr)
        truncated = len(text) > max_chars
        return {
            "type": type_name,
            "length": len(value),
            "value": text[:max_chars],
            "truncated": truncated,
        }

    if isinstance(value, (tuple, set)):
        text = repr(value)
        truncated = len(text) > max_chars
        return {
            "type": type_name,
            "length": len(value),
            "value": text[:max_chars],
            "truncated": truncated,
        }

    text = repr(value)
    truncated = len(text) > max_chars
    return {"type": type_name, "value": text[:max_chars], "truncated": truncated}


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
        raw = repr(value)
        return {
            "python_type": "tuple",
            "length": len(value),
            "items": items,
            "repr": raw[:max_chars],
            "truncated": len(value) > max_items or len(raw) > max_chars,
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
        raw = repr(value)
        return {
            "python_type": type_name,
            "length": len(value),
            "repr": raw[:max_chars],
            "truncated": len(raw) > max_chars,
        }

    raw = repr(value)
    return {
        "python_type": type_name,
        "repr": raw[:max_chars],
        "truncated": len(raw) > max_chars,
    }


def _mark_downstream_blocked(
    start_id: str, dependents: dict[str, set[str]], blocked: set[str]
) -> None:
    stack = list(dependents.get(start_id, ()))
    while stack:
        nid = stack.pop()
        if nid not in blocked:
            blocked.add(nid)
            stack.extend(dependents.get(nid, ()))


class WorkflowRunner:
    """Executes compiled graphs on a dedicated worker thread with fresh per-run state."""

    def __init__(self, registry: NodeRegistry, bus: EventBus) -> None:
        self._registry = registry
        self._bus = bus
        self._lock = threading.Lock()
        self._running = False
        self._cancel_event = threading.Event()
        self._active_thread: threading.Thread | None = None
        self._last_context: RunContext | None = None

    def is_running(self) -> bool:
        with self._lock:
            return self._running

    def start_run(self, payload: dict[str, Any]) -> str:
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
                args=(compiled, ctx),
                name=f"microoflow-run-{run_id}",
                daemon=True,
            )
            self._active_thread = worker
            worker.start()
            return run_id

    def run_sync(self, payload: dict[str, Any]) -> RunContext:
        with self._lock:
            if self._running:
                raise GraphError("A workflow run is already in progress.")
            compiled = compile_graph(payload, self._registry)
            ctx = RunContext(run_id=uuid.uuid4().hex[:10])
            self._cancel_event.clear()
            self._last_context = ctx
            self._running = True
        self._execute_graph(compiled, ctx)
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

    def _execute_graph(self, graph: CompiledGraph, ctx: RunContext) -> None:
        total = len(graph.order)
        self._bus.emit("run_started", {"run_id": ctx.run_id, "total_nodes": total})
        blocked: set[str] = set()

        try:
            for node_id in graph.order:
                if self._cancel_event.is_set():
                    ctx.status = "cancelled"
                    break

                node_inst = graph.nodes[node_id]
                spec = self._registry.get(node_inst.type_name)

                if node_id in blocked:
                    record = NodeRunRecord(
                        node_id=node_id,
                        type_name=spec.type_name,
                        status="skipped",
                        duration_ms=0.0,
                        stdout="",
                        stderr="",
                        error="Skipped because an upstream node failed.",
                    )
                    ctx.records[node_id] = record
                    self._bus.emit(
                        "node_skipped",
                        {
                            "run_id": ctx.run_id,
                            "node_id": node_id,
                            "type_name": spec.type_name,
                            "reason": record.error,
                            "passed": ctx.passed,
                            "failed": ctx.failed,
                        },
                    )
                    continue

                self._bus.emit(
                    "node_running",
                    {"run_id": ctx.run_id, "node_id": node_id, "type_name": spec.type_name},
                )

                t0 = time.perf_counter()
                stdout_buf = io.StringIO()
                stderr_buf = io.StringIO()

                try:
                    validated_inputs = self._resolve_inputs(
                        node_id, node_inst.values, spec, graph, ctx
                    )
                    view_snapshot: Any = None
                    has_view = spec.view_kind is not None and spec.view_input_port is not None
                    if has_view and spec.view_input_port is not None:
                        raw_view_val = validated_inputs[spec.view_input_port]
                        view_snapshot = _safe_deepcopy(raw_view_val)
                    instance = spec.cls.model_construct(**validated_inputs)

                    with _capture_node_streams(stdout_buf, stderr_buf):
                        if spec.is_async:
                            _run_async_execute(instance.execute, stdout_buf, stderr_buf)
                        else:
                            instance.execute()

                    previews = self._validate_and_store_outputs(node_id, instance, spec, ctx)
                    if has_view:
                        ctx.view_data[node_id] = view_snapshot
                    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

                    ctx.passed += 1
                    record = NodeRunRecord(
                        node_id=node_id,
                        type_name=spec.type_name,
                        status="done",
                        duration_ms=elapsed_ms,
                        stdout=stdout_buf.getvalue(),
                        stderr=stderr_buf.getvalue(),
                        outputs_preview=previews,
                    )
                    ctx.records[node_id] = record
                    done_payload: dict[str, Any] = {
                        "run_id": ctx.run_id,
                        "node_id": node_id,
                        "type_name": spec.type_name,
                        "duration_ms": elapsed_ms,
                        "stdout": record.stdout[:1000],
                        "stderr": record.stderr[:1000],
                        "outputs": previews,
                        "passed": ctx.passed,
                        "failed": ctx.failed,
                    }
                    if spec.view_kind is not None:
                        done_payload["view_kind"] = spec.view_kind
                    self._bus.emit("node_done", done_payload)
                except Exception as exc:
                    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                    ctx.failed += 1
                    err_msg = self._format_error(exc)
                    record = NodeRunRecord(
                        node_id=node_id,
                        type_name=spec.type_name,
                        status="error",
                        duration_ms=elapsed_ms,
                        stdout=stdout_buf.getvalue(),
                        stderr=stderr_buf.getvalue(),
                        error=err_msg,
                    )
                    ctx.records[node_id] = record
                    _mark_downstream_blocked(node_id, graph.dependents, blocked)
                    self._bus.emit(
                        "node_error",
                        {
                            "run_id": ctx.run_id,
                            "node_id": node_id,
                            "type_name": spec.type_name,
                            "duration_ms": elapsed_ms,
                            "stdout": record.stdout[:1000],
                            "stderr": record.stderr[:1000],
                            "error": err_msg,
                            "passed": ctx.passed,
                            "failed": ctx.failed,
                        },
                    )

            if ctx.status == "running":
                ctx.status = "failed" if ctx.failed > 0 else "completed"
        finally:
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
        graph: CompiledGraph,
        ctx: RunContext,
    ) -> dict[str, Any]:
        resolved: dict[str, Any] = {}
        for port_name, port in spec.inputs.items():
            edge = graph.incoming.get((node_id, port_name))
            if edge is not None:
                src_key = (edge.source, edge.source_port)
                # Deep-copy wired mutable values so downstream edits never mutate upstream ctx.outputs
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

    def _validate_and_store_outputs(
        self,
        node_id: str,
        instance: Any,
        spec: NodeSpec,
        ctx: RunContext,
    ) -> dict[str, dict[str, Any]]:
        previews: dict[str, dict[str, Any]] = {}
        for port_name, port in spec.outputs.items():
            if port_name not in instance.__dict__:
                raise RuntimeError(
                    f"Output '{port_name}' was not assigned inside {spec.type_name}.execute()."
                )
            raw_out = instance.__dict__[port_name]
            validated_out = port.adapter.validate_python(raw_out, strict=True)
            ctx.outputs[(node_id, port_name)] = validated_out
            previews[port_name] = make_preview(validated_out)
        return previews

    @staticmethod
    def _format_error(exc: Exception) -> str:
        if isinstance(exc, ValidationError):
            lines = [f"{e['type']}: {e['msg']}" for e in exc.errors()]
            return "ValidationError — " + "; ".join(lines)
        tb = traceback.format_exception_only(type(exc), exc)
        return "".join(tb).strip()
