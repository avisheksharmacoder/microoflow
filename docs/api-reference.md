# Microoflow API & Studio Reference

Microoflow is a pure-Python visual workflow runtime and zero-bundler web Studio built around plain Pydantic `BaseModel` classes. Developers define typed nodes in Python, wire them together visually in Microoflow Studio (or programmatically via `.flow.json`), and execute them either through the Studio UI or headlessly from Python / CLI.

- **Python requirement:** `>= 3.10`
- **Core dependency:** `pydantic >= 2.7, < 3.0`
- **Public package exports:** `from microoflow import App, GraphError, NodeContractError, NodeRunRecord, RunContext, WorkflowStorageError, WorkflowStore, MarkdownView, HTMLView, CsvView, JsonView, DictView, ListView, TableView, DataView, __version__`
- **Runnable examples:** See [docs/examples/README.md](examples/README.md) for 6 single-file example apps.

---

## 1. Quickstart

```python
from pydantic import BaseModel
from microoflow import App


class TextSource(BaseModel):
    """Provides input text for downstream nodes."""

    input_text: str = "hello microoflow"
    output_text: str

    def execute(self) -> None:
        self.output_text = self.input_text.strip().upper()


class CharCounter(BaseModel):
    """Counts characters in the incoming string."""

    input_text: str
    output_count: int

    def execute(self) -> None:
        print(f"Counting {len(self.input_text)} chars")
        self.output_count = len(self.input_text)


app = App(title="Text Pipeline").register(TextSource, CharCounter)

if __name__ == "__main__":
    app.start()
```

Run it directly or via the CLI:

```bash
python main.py
# or
microoflow serve main:app
```

---

## 2. Node Authoring Syntax (The Pydantic Contract)

Every Microoflow node is a standard `pydantic.BaseModel` subclass inspected at `app.register(...)` time. Violating any contract rule raises `NodeContractError`.

### 2.1 Class Rules & Metadata

| Rule | Details |
| :--- | :--- |
| **Base class** | Must inherit from `pydantic.BaseModel`. |
| **Node type name** | `cls.__name__` becomes the node's unique `type_name` in the registry, palette, and `.flow.json` files. Re-registering a class with the same name overwrites the previous definition. |
| **Node description** | Optional class docstring (cleaned via `inspect.cleandoc`) displayed in the Studio left palette and searchable in the palette filter. Omitting it leaves the description empty instead of inheriting `BaseModel` or `*View` docs. |
| **Required method** | Must define a callable `execute(self)` method (`def execute(self):` or `async def execute(self):`). |

### 2.2 Fields as Input & Output Ports

Microoflow maps every Pydantic model field directly to a visual socket on the node card:

- **Prefix rule (strict):** Every declared model field **must** begin with `input` or `output`. Any other field name raises `NodeContractError`.
  - Fields starting with `input` become **left-side input ports**.
  - Fields starting with `output` become **right-side output ports**.
- **Port limit:** A node may define at most **5 inputs** and **5 outputs** (`MAX_PORTS_PER_SIDE = 5`). Exceeding 5 on either side raises `NodeContractError`.
- **Label stripping:**
  - `input_<name>` displays as `<name>` in the UI (e.g., `input_url` → `url`).
  - `output_<name>` displays as `<name>` in the UI (e.g., `output_html` → `html`).
  - Fields without an underscore immediately after the prefix keep their full name as the label (e.g., `input1` → `input1`, `outputCount` → `outputCount`).
  - Internal port IDs in `.flow.json` edges and node `values` always use the **full Python field name** (e.g., `"input_url"`, `"output_html"`).

### 2.3 Defaults, Factories & Required Inputs

- **Optional inputs:** Provide a default value or `pydantic.Field(default_factory=...)`.
  - Default values pre-populate the inline editors on newly added Studio nodes.
  - Mutable defaults (`list`, `dict`, `set`, `bytearray`) are automatically deep-copied before each node run so default objects are never mutated across runs.
- **Required inputs:** Omit the default value (e.g., `input_url: str`).
  - Required inputs must either receive an incoming wire or have a value entered in the Studio inline field / JSON `values` map. Otherwise, runtime fails with `ValueError: Missing required input '<port_name>'.`
- **Outputs:** Declare output fields without defaults (e.g., `output_title: str`).
  - During execution, Microoflow instantiates the node via `cls.model_construct(...)` so unassigned output fields do not fail pre-execution validation.

```python
from typing import Any
from pydantic import BaseModel, Field


class BuildPayload(BaseModel):
    """Demonstrates defaults, factories, required fields, and label stripping."""

    input_url: str                                          # required, label: "url"
    input_retries: int = 2                                  # optional, label: "retries"
    input_tags: list[str] = Field(default_factory=list)     # mutable factory, label: "tags"
    input1: bool = True                                     # no underscore, label: "input1"

    output_data: dict[str, Any]                             # label: "data"
    output_ok: bool                                         # label: "ok"

    def execute(self) -> None:
        self.output_data = {"url": self.input_url, "tags": self.input_tags}
        self.output_ok = self.input_retries > 0
```

### 2.4 Implementing `execute(self)` (Sync & Async)

Both synchronous and asynchronous `execute` methods are supported out of the box:

```python
import asyncio
from pydantic import BaseModel


class AsyncFetcher(BaseModel):
    input_delay_ms: int = 50
    output_status: str

    async def execute(self) -> None:
        await asyncio.sleep(self.input_delay_ms / 1000)
        self.output_status = "ready"
```

**Execution rules inside `execute(self)`:**

1. **Assign every declared output:** Every `output*` field must be explicitly assigned (`self.output_... = ...`) during `execute()`. Failing to assign an output raises `RuntimeError: Output '<port_name>' was not assigned inside <TypeName>.execute().`
2. **Fresh instance per run:** Each execution creates a brand-new model instance via `model_construct(**validated_inputs)`. Instance state does not leak between runs.
3. **`stdout` & `stderr` capture:** Any `print(...)` calls or writes to `sys.stdout` / `sys.stderr` inside `execute()` are captured per node, streamed in SSE events (truncated to 1,000 characters), displayed in the Studio Execution Logs drawer, and stored in full on `NodeRunRecord` (returned up to 100 KB via `/api/inspect/{run_id}/{node_id}`).

### 2.5 Native Output View Components (`*View`)

Microoflow provides 8 built-in output component mixins (`MarkdownView`, `HTMLView`, `CsvView`, `JsonView`, `DictView`, `ListView`, `TableView`, `DataView`) that can be inherited alongside `pydantic.BaseModel` in either base order. Declare any `input*` field with a compatible type; the framework automatically handles `execute()` (as a terminal sink or single-output pass-through when one `output*` field is declared) and renders the component natively on the node card with an expand-to-dialog modal in Studio:

```python
from typing import Any
from pydantic import BaseModel
from microoflow import App, MarkdownView, HTMLView, TableView, JsonView, DataView

class ReportView(MarkdownView, BaseModel):
    input_data: str

class RowsTable(TableView, BaseModel):
    input_rows: list[dict[str, Any]] | str
```

| View Mixin | Allowed Input `type_kind`s | Studio Renderer |
| :--- | :--- | :--- |
| `MarkdownView` | `str`, `any` | Raw-JS Markdown renderer (headings, lists, blockquotes, code blocks, GFM tables, safe links) + Raw toggle |
| `HTMLView` | `str`, `any` | Sandboxed HTML preview (`<iframe sandbox="">`) + pure-JS syntax-highlighted HTML source toggle |
| `CsvView` | `str`, `any` | Monospace raw CSV text with line numbers and delimiter/row/column stats |
| `JsonView` | `str`, `dict`, `list`, `any` | Pretty-printed JSON with token coloring (`str`, `dict`, `list` of dicts/JSONs) |
| `DictView` | `dict`, `any` | Structured Python `dict` raw view with key/value type tags |
| `ListView` | `list`, `any` | Indexed Python `list` raw view |
| `TableView` | `str`, `list`, `dict`, `any` | Native sticky-header HTML table (`list[dict]`, `list[list]`, columnar `dict`, CSV) with modal filter & sort |
| `DataView` | `str`, `int`, `float`, `bool`, `any` | Python object data view (`str`, `int`, `bool`, `float`, `tuple` kept as `any`, `None`, fallback objects) |

---

## 3. Type System, Port Colors & Validation

Microoflow uses Pydantic `TypeAdapter`s paired with static port classification (`type_kind`) to validate connections before execution and values during execution.

### 3.1 Annotation Classification (`type_kind`)

| Python Annotation | `type_kind` | Studio Socket / Wire Color | Notes |
| :--- | :--- | :--- | :--- |
| `str` | `"str"` | Sky Blue (`#38bdf8`) | Text input in Studio |
| `int` | `"int"` | Violet (`#a78bfa`) | Numeric input in Studio (`bool` is checked first so `bool` is not treated as `int`) |
| `float` | `"float"` | Purple (`#c084fc`) | Numeric input with `step="any"` |
| `bool` | `"bool"` | Amber (`#fbbf24`) | Checkbox input in Studio |
| `list`, `list[T]` | `"list"` | Emerald (`#34d399`) | Text input accepting JSON array literals (e.g. `[1, 2, 3]`) |
| `dict`, `dict[K, V]` | `"dict"` | Orange (`#fb923c`) | Text input accepting JSON object literals (e.g. `{"k": "v"}`) |
| `Any`, custom classes, multi-type unions, unannotated | `"any"` | Slate (`#94a3b8`) | Compatible with all ports at compile time; still validated by `TypeAdapter` at runtime |

**Wrapper annotations:**

- `Annotated[T, ...]`: Unwraps `T` to determine `type_kind` (e.g., `Annotated[int, Field(gt=0)]` classifies as `"int"` while keeping Pydantic constraints in the `TypeAdapter`).
- `Optional[T]` / `T | None`: Extracts `T` for `type_kind` while preserving the full union label (e.g., `str | None`) and validating `None` or `T` at runtime.

### 3.2 Wire Compatibility Rules

Two ports can be connected if `are_types_compatible(src_kind, dst_kind)` returns `True`:

1. **Exact match:** `src_kind == dst_kind` (e.g., `str -> str`, `list -> list`).
2. **Wildcard `any`:** `src_kind == "any"` or `dst_kind == "any"`.
3. **Numeric widening:** `src_kind == "int"` and `dst_kind == "float"`.

All other combinations (including `float -> int` and `bool -> int`) are blocked both when dragging wires in the Studio and during `compile_graph()` (`GraphError`).

### 3.3 Strict vs. Lax Runtime Validation

Microoflow applies different validation strictness depending on where a value comes from:

| Data Path | Mode | Behavior |
| :--- | :--- | :--- |
| **Node outputs** | `strict=True` | Exact type enforcement via Pydantic `TypeAdapter`. Assigning `"123"` or `True` to an `int` output fails with `ValidationError`. |
| **Wired inputs** | `strict=True` | Upstream outputs are strictly validated against the downstream `TypeAdapter`. For example, an `Any` output producing `"42"` wired into an `int` input passes graph compilation (`any -> int`) but fails at runtime with `ValidationError`. |
| **Unwired UI / JSON inputs** | Pre-coerced + `strict=False` | Enables typing values into HTML inputs or storing strings in JSON: empty `""` on non-`str` ports with a default falls back to a copy of `port.default`; `list`/`dict` strings are parsed with `json.loads()`; `bool` strings `"true"/"1"/"yes"` and `"false"/"0"/"no"` map to `bool`; Pydantic lax validation coerces numeric strings like `"42"` to `int` or `"2.5"` to `float`. |

---

## 4. Graph Topology & Execution Semantics

- **Directed Acyclic Graph (DAG) only:** Self-loops (`n1 -> n1`) and multi-node cycles are rejected in Studio when wiring and raise `GraphError` during `compile_graph()`. Nodes execute in topological order (`graphlib.TopologicalSorter`).
- **Single wire per input port:** Each input port accepts at most one incoming wire. Connecting a new wire to an already-wired input replaces the existing edge in Studio and raises `GraphError` if duplicated in raw JSON.
- **Multi-target fan-out isolation:** One output port may fan out to multiple downstream inputs. When `fanout > 1` and the output value is a mutable container (`list`, `dict`, `set`, `bytearray`), the runner deep-copies the value per consumer so in-place mutations in one branch do not affect sibling branches or the upstream recorded output.
- **Error isolation & downstream skipping:** When a node fails, its status becomes `"error"`, all transitive downstream dependents are marked `"skipped"`, and independent branches continue running.
- **Target-node subgraph execution:** Passing `"target_node_id": "<node_id>"` in a workflow payload (or clicking **Run** in a node's right-click menu) filters compilation via `compile_graph()` to execute only that node and its upstream ancestors (`GraphError` if the target ID does not exist).
- **Single active run & cooperative stop:** `WorkflowRunner` allows one active run at a time (starting a concurrent run raises `GraphError`). Calling `stop()` (or clicking **Stop** in Studio) sets a cancellation flag checked before each node executes, setting run status to `"cancelled"`.

---

## 5. Python API Reference

### 5.1 `microoflow.App`

```python
from microoflow import App
```

```python
App(
    title: str = "Microoflow Studio",
    host: str = "127.0.0.1",
    port: int = 8765,
)
```

- **Attributes:**
  - `title: str` — Shown in the Studio header and browser `<title>`.
  - `host: str` — HTTP server bind address.
  - `port: int` — HTTP server bind port.
  - `registry: NodeRegistry` — Registered node specifications.
  - `bus: EventBus` — SSE pub/sub broker for run lifecycle events.
  - `runner: WorkflowRunner` — Graph compiler and executor.
- **Methods:**
  - `app.register(*node_classes: type[BaseModel]) -> App`
    Registers one or more Pydantic node classes and returns `self` for method chaining. Raises `NodeContractError` on invalid node definitions.
  - `app.run_file(path: str | Path) -> RunContext`
    Reads a `.flow.json` (or `.json`) workflow file and runs it synchronously without starting the HTTP server. Raises `OSError`, `json.JSONDecodeError`, `GraphError`, or `NodeContractError` if the file or graph is invalid.
  - `app.start(open_browser: bool = True, *, reload: bool = True, watch_static: bool | None = None) -> None`
    Starts `MicrooflowHTTPServer` at `http://{host}:{port}`, opens the default web browser after `0.35s` when `open_browser=True` (suppressed automatically on reload restarts via `MICROOFLOW_NO_BROWSER=1`), and blocks until `Ctrl+C`.
    - `reload`: When `True` and invoked as a `.py` script (outside `pytest` or `-c`/`-m`), spawns a `ProcessReloader` supervisor that restarts the server when Python source files change and recovers automatically after syntax errors are fixed.
    - `watch_static`: Defaults to `reload` (or `True` inside a reload child). Starts `StaticWatcher` over `microoflow/static/` to hot-swap CSS or reload the Studio UI on HTML/JS edits.

### 5.2 Runner & Execution Records (`microoflow.runner`)

- **`app.runner.run_sync(payload: dict[str, Any]) -> RunContext`**
  Compiles and executes a workflow dictionary synchronously, returning a `RunContext`.
- **`app.runner.start_run(payload: dict[str, Any]) -> str`**
  Compiles the workflow dictionary, launches execution on a daemon worker thread, and returns `run_id`.
- **`app.runner.stop() -> bool`**
  Requests cooperative cancellation of an active run. Returns `True` if a run was active.
- **`app.runner.is_running() -> bool`**
  Returns `True` while a background run thread is alive.
- **`app.runner.inspect_node(run_id: str, node_id: str) -> dict[str, Any] | None`**
  Returns full serialized outputs (capped at 100,000 characters), `stdout`, `stderr`, `duration_ms`, `status`, and `error` for `node_id` in `run_id`. Only the most recent run's `RunContext` is kept; stale `run_id`s or missing `node_id`s return `None`.

**`RunContext` fields:**

- `run_id: str` (10-char hex UUID prefix)
- `status: str` (`"running" | "completed" | "cancelled" | "failed"`)
- `passed: int`
- `failed: int`
- `outputs: dict[tuple[str, str], Any]` — Keyed by `(node_id, output_port_name)`
- `records: dict[str, NodeRunRecord]` — Keyed by `node_id`

**`NodeRunRecord` fields:**

- `node_id: str`
- `type_name: str`
- `status: str` (`"done" | "error" | "skipped"`)
- `duration_ms: float`
- `stdout: str`
- `stderr: str`
- `outputs_preview: dict[str, dict[str, Any]]`
- `error: str | None`

### 5.3 Exceptions (`microoflow`)

- `NodeContractError(ValueError)`: Raised when registering an invalid node class or referencing an unregistered node type.
- `GraphError(ValueError)`: Raised when a workflow payload has malformed structure, duplicate node IDs, missing node/port references, self-loops, cycles, duplicate incoming wires, incompatible port types, or when starting a run while another is already running.

---

## 6. CLI Reference

Installed entry point: `microoflow` (`microoflow.cli:main`).

### `microoflow serve`

Starts the local Microoflow Studio HTTP server for an `App` instance referenced as `module:attribute` (the current working directory is added to `sys.path` automatically). Automatic Python + static hot reloading is enabled by default.

```bash
microoflow serve main:app
microoflow serve package.module:app --host 0.0.0.0 --port 9000 --no-browser --no-reload
```

| Option | Description |
| :--- | :--- |
| `target` | Required `module:attr` import path to a `microoflow.App` instance (e.g., `main:app`). |
| `--host` | Override `app.host` (default: app setting / `127.0.0.1`). |
| `--port` | Override `app.port` (default: app setting / `8765`). |
| `--no-browser` | Do not automatically open a browser tab on startup. |
| `--no-reload` | Disable automatic Python `ProcessReloader` and static file hot reloading. |

### `microoflow run`

Executes a saved `.flow.json` workflow headlessly and exits `0` if `failed == 0`, or `1` if any node failed or an error occurred.

```bash
microoflow run main:app workflow.flow.json
```

---

## 7. Workflow JSON Format (`.flow.json`)

Workflow files saved from the Studio or passed to `app.run_file()` / `POST /api/run` / `runner.run_sync()` use this JSON schema:

```json
{
  "version": 1,
  "nodes": [
    {
      "id": "n1",
      "type": "TextSource",
      "x": 120,
      "y": 140,
      "values": {
        "input_text": "hello microoflow"
      }
    },
    {
      "id": "n2",
      "type": "CharCounter",
      "x": 460,
      "y": 140,
      "values": {}
    }
  ],
  "edges": [
    {
      "id": "e1",
      "source": "n1",
      "source_port": "output_text",
      "target": "n2",
      "target_port": "input_text"
    }
  ]
}
```

- **Node fields:**
  - `id` (required, unique non-empty string)
  - `type` (required, must match a registered node's `type_name`)
  - `values` (optional object mapping input field names to inline values; defaults to `{}`)
  - `x`, `y` (numeric Studio canvas coordinates; optional for headless execution)
- **Edge fields:**
  - `id` (optional string; auto-generated as `edge_<idx>` during compilation if omitted)
  - `source` (source node `id`)
  - `source_port` (full output field name on source node)
  - `target` (target node `id`)
  - `target_port` (full input field name on target node)
- **Optional top-level execution field:**
  - `target_node_id` (optional node `id` string; runs only that node and its upstream ancestors)

---

## 8. Microoflow Studio Guide

Microoflow Studio runs in the browser at `http://<host>:<port>` with zero build tooling.

### 8.1 Left Palette Pane
- **Saved Workflows (top list):** Lists `<name>.flow.json` workflows stored in the project's `saved_workflows/` folder (showing up to 3 items at once with scrolling). Click an item to load it onto the canvas, click the pencil icon to rename it, or click the trash icon to delete it permanently after a 2-step confirmation.
- **Search:** Type in `"Filter registered nodes..."` to filter nodes by class name or docstring description.
- **Spawn nodes:** Drag a node card onto the canvas, or **double-click** a card to spawn it at the center of the current viewport.
- **Collapse / Expand:** Click `<` in the pane header to collapse the palette and maximize canvas space; use the floating top-left `>` button to expand it again.
- **Settings (gear icon):** Switch between **Dark** and **Light** themes and choose the UI font (**Clean Sans**, **Developer Mono**, **Soft Rounded**). Settings persist in browser `localStorage` (`microoflow_settings_v1`).

### 8.2 Canvas & Node Interactions
- **Pan:** Drag any empty area of the canvas background (left or middle mouse button), or click/drag inside the bottom-right **Mini-Map**.
- **Zoom & Fit-to-View:** Scroll the mouse wheel (cursor-anchored, 25%–200%), or use the bottom-left `+`, `100%` (reset to origin), **Fit** (`#btn-zoom-fit`, frames all canvas nodes with padding), and `-` buttons.
- **Move nodes:** Drag a node's header bar.
- **Wire ports:** Drag from a right-side output socket to a left-side input socket (magnetic snap activates within 22px for valid connections; incompatible or cyclic targets pulse red and display an error toast).
- **Rewire an input:** Drag an already-wired input socket to detach the existing wire and re-route it from its original output.
- **Edit inline inputs:** Unwired inputs render inline controls (`checkbox` for `bool`, `number` for `int`/`float`, `text` for `str`/`list`/`dict`/`any`). Wired inputs hide their inline control and show `connected`.
- **Select & delete:** Click a node or wire to select it, then press `Delete` or `Backspace` to remove it (disabled when typing inside inputs or when the canvas is locked). You can also right-click directly on a wire to open a round delete icon at the clicked point and click it to delete the connection.
- **Lock editing:** Toggle the bottom-left padlock icon to prevent accidental adding, moving, wiring, or deleting on the canvas while keeping pan/zoom and Run active.
- **Draft Auto-Save (Refresh Safety):** Canvas graph, viewport transform, lock state, and active workflow metadata are continuously debounced-saved to `localStorage` (`microoflow_draft_v1`) and flushed on `pagehide` / `beforeunload`, restoring your workspace across normal page refreshes (while static hot-reloads prioritize `sessionStorage` `microoflow_hot_state_v1`).

### 8.3 Running, Node Context Menu, Logs & Hot Reload
- **Run / Stop (top-right pill):** Click **Run** to execute the canvas graph (`POST /api/run`). While running, the button turns into **Stop** (`POST /api/stop`).
- **Save / Export / Load (top-right pill):** Click the **Save** icon (or press `Ctrl+S` / `Cmd+S`) to save the canvas directly into `<project_root>/saved_workflows/<name>.flow.json` (prompts for a name on first save, then overwrites on subsequent saves). Use **Export** to download a standalone `.flow.json` file, or **Load** to pick a local `.json` file from disk.
- **Node Mini-Menu (Right-Click or Header `⋯`) & Double-Click Settings:** Double-clicking a node card (outside inline inputs, sockets, and output view panels) opens the **Node Settings** modal directly. Right-clicking a node card (outside editable text inputs) — or clicking the `⋯` trigger button (`.mf-node-menu-trigger`) on a node's header on hover, selection, or touch devices — toggles a floating action pill above the node with three actions:
  - **Run Node:** Executes only that node and its upstream dependencies (`target_node_id`).
  - **Node Settings:** Opens the **Node Settings** modal showing the node's docstring, `wired (<source_id>)` / `required` badges, and type-appropriate editors (including multi-line `<textarea>` for `list`/`dict` JSON or long text). Validates JSON before applying; **Apply** updates only that node instance while new nodes keep Python base defaults, and **Reset to Defaults** restores Python defaults.
  - **Delete Node:** Removes the node and its attached wires (disabled when the canvas is locked).
- **Execution status indicators:** Nodes highlight by status (`running` blue pulse, `done` green with duration in `ms`, `error` red with inline error strip, `skipped` dimmed).
- **Execution Logs drawer & Inspect modal:** The bottom-left terminal badge shows live pass/fail counters (`0` / `0`) and toggles the collapsible log drawer. It includes status filter chips (`All`, `Errors`, `Done`, `Skipped`) with live counts (`#log-filter-bar`), an **80% full-screen maximize/restore** toggle (`#btn-logs-maximize`, exited via restore, `Escape`, or backdrop click), execution timestamps, structured `STDOUT` / `STDERR` / `ERROR` / `OUTPUTS` sections, selectable text, per-entry **Copy**, and **Locate** (centers the viewport on the node via `viewport.centerOn`). Clicking **Inspect** (or `truncated · Inspect` on truncated streams/outputs) opens the full-content Inspect modal (`#log-inspect-dialog`) backed by `GET /api/inspect/{run_id}/{node_id}` (with cached run-data fallback).
- **Live Hot Reloading:**
  - **Python edits:** When the backend restarts, SSE `server_hello` (`boot_id` change) triggers `GET /api/nodes` + `store.syncSchemas()`, refreshing the palette while preserving canvas nodes, positions, and compatible input values and dropping removed nodes or incompatible wires.
  - **CSS edits:** Reloads `<link rel="stylesheet">` in place without resetting canvas state.
  - **HTML / JS edits:** Saves the graph, viewport transform, and lock state to `sessionStorage` (`microoflow_hot_state_v1`), reloads the page, and restores the canvas cleanly.

---

## 9. HTTP & SSE Server Endpoints

`MicrooflowHTTPServer` exposes the following endpoints alongside static Studio assets:

| Method & Path | Response | Description |
| :--- | :--- | :--- |
| `GET /api/nodes` | `200 OK` JSON | Returns `{"nodes": [...], "title": "<studio_title>", "boot_id": "<8-char hex>"}` with every registered node's `type_name`, `description`, `is_async`, `inputs`, and `outputs` schemas. |
| `GET /api/events` | `200 OK` (`text/event-stream`) | Server-Sent Events stream delivering `server_hello` on connect, `static_changed`, and live run lifecycle events (`run_started`, `node_running`, `node_done`, `node_error`, `node_skipped`, `run_finished`) plus `: ping` keepalives every 15s. |
| `GET /api/inspect/{run_id}/{node_id}` | `200 OK` / `404 Not Found` | Returns full serialized outputs (100,000-char cap; `bytes`/`bytearray` summarized as `<bytes N bytes>`), `stdout`, `stderr`, `duration_ms`, `status`, and `error` for the active run's node. |
| `POST /api/run` | `202 Accepted` / `400 Bad Request` | Accepts workflow JSON (`nodes`, `edges`, optional `target_node_id`), validates and compiles the graph, starts background execution, and returns `{"run_id": "..."}` (or `{"error": "..."}` on `GraphError` / `NodeContractError` / invalid JSON). |
| `POST /api/stop` | `200 OK` JSON | Signals cancellation for the active run and returns `{"stopped": true \| false}`. |
| `GET /api/workflows` | `200 OK` JSON | Lists saved project workflows from `saved_workflows/` (`{"workflows": [{"name": "...", "filename": "...", "updated_at": ...}]}`). |
| `GET /api/workflows/{name}` | `200 OK` / `400` / `404` | Loads a named `.flow.json` workflow from `saved_workflows/`. |
| `POST /api/workflows/save` | `200 OK` / `400` / `409` | Saves `{"name": "...", "workflow": {...}, "overwrite": true \| false}` into `saved_workflows/<name>.flow.json`. |
| `POST /api/workflows/rename` | `200 OK` / `400` / `404` / `409` | Renames `{"old_name": "...", "new_name": "..."}` inside `saved_workflows/`. |
| `POST /api/workflows/delete` | `200 OK` / `400` / `404` | Deletes `{"name": "..."}` from `saved_workflows/`. |

### SSE Event Payloads (`GET /api/events`)

- On initial connect, the stream sends `retry: 350`, `: connected`, and `data: {"event": "server_hello", "boot_id": "<8-char hex>"}\n\n`.
- All `EventBus` frames are formatted as `data: <json>\n\n` with common fields `"event"` and `"ts"` (epoch seconds):
  - `static_changed`: `kind` (`"css" | "reload"`), `files` (relative paths under `static/`)
  - `run_started`: `run_id`, `total_nodes`
  - `node_running`: `run_id`, `node_id`, `type_name`
  - `node_done`: `run_id`, `node_id`, `type_name`, `duration_ms`, `stdout` (<= 1000 chars), `stderr` (<= 1000 chars), `outputs` (previews <= 400 chars), `passed`, `failed`
  - `node_error`: `run_id`, `node_id`, `type_name`, `duration_ms`, `stdout` (<= 1000 chars), `stderr` (<= 1000 chars), `error`, `passed`, `failed`
  - `node_skipped`: `run_id`, `node_id`, `type_name`, `reason`, `passed`, `failed`
  - `run_finished`: `run_id`, `status` (`"completed" | "failed" | "cancelled"`), `passed`, `failed`

---

## 10. Single-File Example Apps

See [docs/examples/README.md](examples/README.md) for runnable, stdlib-only single-file applications covering all Microoflow capabilities:

- [ex01_views_showcase.py](examples/ex01_views_showcase.py) — All 8 `*View` mixins, `TableView` pass-through, `Annotated` / `Optional` / `Field(default_factory=...)`, and custom objects in `DataView`.
- [ex02_async_and_errors.py](examples/ex02_async_and_errors.py) — `async def execute(self)`, mutable fan-out isolation, `stdout`/`stderr` capture, and downstream error skipping.
- [ex03_csv_sqlite_report.py](examples/ex03_csv_sqlite_report.py) — CSV ingestion, in-memory `sqlite3` aggregation, and multi-view reporting.
- [ex04_headless_runner.py](examples/ex04_headless_runner.py) — Programmatic `app.runner.run_sync()`, `target_node_id` subgraph runs, `WorkflowStore`, `app.run_file()`, and `GraphError` handling.
- [ex05_log_triage_incident_hub.py](examples/ex05_log_triage_incident_hub.py) — Production log triage, p95 SLA computation, incident clustering, runbook matching, and a 5-panel Studio dashboard.
- [ex06_repo_code_quality_scanner.py](examples/ex06_repo_code_quality_scanner.py) — Local Python `ast` codebase quality & dependency scanner with pass-through `TableView` release gate and CSV/Markdown/HTML scorecards.
