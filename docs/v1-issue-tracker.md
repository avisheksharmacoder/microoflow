# Microoflow V1 Release & UX Issue Tracker

Living checklist of remaining engineering, packaging, testing, and Studio UX items to complete before tagging **`v1.0.0`** (plus post-V1 ideas).

**Current Baseline**
- **Package version:** `0.1.0` ([`pyproject.toml`](../pyproject.toml))
- **Built-in Views:** 8 (`MarkdownView`, `HTMLView`, `CsvView`, `JsonView`, `DictView`, `ListView`, `TableView`, `DataView`)
- **Automated tests:** 62 `pytest` tests (unit, runtime, hot-reload, views, Playwright Chrome E2E) + 21 Node JS SDK/renderer tests (`MICROOFLOW_PERF_STRICT=1`)

---

## P0 — V1 Release, Packaging & Test Blockers

- [x] **MF-01 · Add `LICENSE` file**
  - Added MIT [`LICENSE`](../LICENSE) in the repository root and included `/LICENSE` in `sdist` (`pyproject.toml`).
- [ ] **MF-02 · Add `.gitignore` and initialize Git repository**
  - Added [`.gitignore`](../.gitignore); initialize `git init` when ready to push.
- [ ] **MF-03 · Finalize `pyproject.toml` metadata & bump to `1.0.0`**
  - Added `authors`, `keywords`, `classifiers`, and `dev` tooling in [`pyproject.toml`](../pyproject.toml); finalize author/email, `[project.urls]`, and bump `version` (`0.1.0` -> `1.0.0`) before publishing.
- [x] **MF-04 · Verify clean wheel/sdist build & fresh-venv install**
  - Built wheel/sdist via `python -m build`, verified `twine check` passes, and verified `microoflow run` / `microoflow serve` inside an isolated venv outside the source tree.
- [x] **MF-05 · Expand [`README.md`](../README.md)**
  - Documented installation, CLI (`microoflow serve`, `microoflow run`, `python -m microoflow`), all 8 `*View` mixins, Studio features, and headless execution.
- [x] **MF-06 · Add direct tests for `microoflow run` CLI and cancellation/stop flows**
  - Added [`tests/test_cli.py`](../tests/test_cli.py), [`tests/test_edge_cases.py`](../tests/test_edge_cases.py), and [`tests/test_server_and_sse.py`](../tests/test_server_and_sse.py) covering `microoflow run`, `python -m microoflow`, `WorkflowRunner.stop()` (for both `start_run()` and `run_sync()`), `POST /api/stop`, SSE overflow closure, and Python runtime edge cases.

---

## P1 — High-Impact Studio UX & Data Safety

- [ ] **MF-07 · Auto-persist canvas graph across normal page refreshes (`localStorage`)**
  - [`microoflow/static/studio/app.js`](../microoflow/static/studio/app.js) only saves `HOT_STATE_KEY` in `sessionStorage` on `static_changed` hot-reloads; manual refresh (`F5`) or tab reload discards the graph.
  - Persist graph, viewport, and lock state continuously (debounced) to `localStorage`, and ensure inline card edits (`store.setNodeValue` in [`canvas.js`](../microoflow/static/sdk/canvas.js)) emit `"graph:change"` so dirty state stays accurate.
- [ ] **MF-08 · Add Unsaved Changes indicator, workflow naming, and Clear Canvas button**
  - `#btn-save` currently hardcodes download filename `"workflow.flow.json"` ([`app.js`](../microoflow/static/studio/app.js)).
  - Add editable workflow title/filename, unsaved indicator (`*`), `beforeunload` warning when dirty, and a **Clear Canvas** action with confirmation.
- [ ] **MF-09 · Inspect full outputs, `stdout`, and `stderr` for non-`*View` nodes**
  - `GET /api/inspect/{run_id}/{node_id}` ([`microoflow/server.py`](../microoflow/server.py)) already returns full outputs (`100 KB`), `stdout`, and `stderr` for every node, but standard nodes only display 400-char truncated previews in Execution Logs.
  - Add an **Inspect** action in `NodeMenu` (or status chip click) opening a modal/drawer view for standard nodes.
- [ ] **MF-10 · Add "Fit to Content" viewport button**
  - `ViewportController.reset()` ([`viewport.js`](../microoflow/static/sdk/viewport.js)) always resets to `(0, 0, 1)`, even if nodes are placed off-screen.
  - Add a Fit-to-View button in the bottom-left HUD (using cached `CanvasSDK.getNodeBounds()` to compute bounding box with padding).
- [ ] **MF-11 · Undo / Redo history stack (`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`)**
  - Add bounded command/snapshot history in [`GraphStore`](../microoflow/static/sdk/store.js) covering add/remove/move node, add/remove edge, and value edits (coalescing continuous drags into a single history step on `pointerup`).
- [ ] **MF-12 · Keyboard shortcuts & quick help popover**
  - Support `Ctrl/Cmd+Enter` (Run workflow), `Ctrl/Cmd+S` (Save JSON), `/` or `Ctrl/Cmd+K` (Focus node search), `Ctrl/Cmd+D` (Duplicate selected node), `F` (Fit View), `L` (Toggle lock), and `Escape` (close active menu/clear selection).
  - Guard all shortcuts when typing inside `<input>`, `<textarea>`, `<select>`, or open `<dialog>` modals.
- [ ] **MF-13 · Isolate single-node run statuses (`target_node_id`)**
  - Running one node from [`NodeMenu`](../microoflow/static/sdk/node_menu.js) triggers `store.resetRunStatuses()` ([`app.js`](../microoflow/static/studio/app.js)), wiping previous run indicators and View panels on unrelated nodes.
  - Reset only the target node and its upstream/downstream affected subgraph (or preserve unrelated node states).

---

## P2 — Canvas, Wiring, Viewers & Execution Logs Polish

- [ ] **MF-14 · Multi-node marquee selection, group drag & Duplicate**
  - [`GraphStore.selected`](../microoflow/static/sdk/store.js) only tracks one `{ kind, id }`. Support `Shift+click` and canvas marquee box selection, moving multiple selected nodes together (with zero-DOM-read `CanvasSDK` drag budget preserved), bulk delete, and node duplication.
- [ ] **MF-15 · Compatible/incompatible socket highlighting during wire drag**
  - [`CanvasSDK`](../microoflow/static/sdk/canvas.js) already pre-builds `_wireTargetCache` at wire-drag start. Mark compatible input sockets vs incompatible/cyclic sockets visually while dragging a wire (zero `getBoundingClientRect` per frame).
- [ ] **MF-16 · Quick wire disconnect & edge tooltip**
  - Deleting a wire currently requires clicking it and pressing `Delete`/`Backspace` (or detaching from the input socket). Add right-click / quick delete handle on wires and a hover label showing `source.port -> target.port`.
- [ ] **MF-17 · Fix clipboard error handling & add View export/download**
  - [`canvas.js`](../microoflow/static/sdk/canvas.js), [`output_viewer.js`](../microoflow/static/sdk/output_viewer.js), and [`markdown.js`](../microoflow/static/sdk/renderers/markdown.js) ignore clipboard promise rejections (`catch(() => {})`) and always show `"Copied"`. Await/handle `writeText()` failures cleanly and add a **Download** button in `OutputViewerDialog` (`.html`, `.md`, `.csv`, `.json`, `.txt`).
- [ ] **MF-18 · Execution Logs filtering, timestamps, and click-to-focus node**
  - Add status filter chips (`All`, `Done`, `Error`, `Skipped`), search filter, run history preservation option (currently clears on each run in [`app.js`](../microoflow/static/studio/app.js)), and clicking a log row to center the viewport on that node (`viewport.centerOn(...)`).
- [x] **MF-19 · Friendly port-in-use error handling on server startup**
  - [`App.start()`](../microoflow/app.py) catches `OSError` on bind and prints an actionable message suggesting `--port` / `App(port=...)` before exiting cleanly (`SystemExit(1)`).
- [ ] **MF-20 · Discoverable header actions & touch/trackpad friendliness**
  - Add a subtle `⋯` / gear icon button on `.mf-node-header` on hover so users on trackpads/touch devices discover the Run / Settings / Duplicate / Delete menu without knowing right-click exists.
- [ ] **MF-21 · Optional inline card width/height resize for View nodes**
  - Nodes are fixed at `256px` wide ([`studio.css`](../microoflow/static/studio.css)) and inline `.mf-node-output-scroll` caps at `190px` tall. Consider optional expanded card width or drag-resize handle (while invalidating `CanvasSDK._nodeLayouts` cleanly).

---

## P3 — Runtime Enhancements & Post-V1 Ideas

- [ ] **MF-22 · Optional concurrent execution for independent DAG branches**
  - [`WorkflowRunner._execute_graph`](../microoflow/runner.py) currently executes `graph.order` sequentially in one thread. Supporting concurrent execution for independent branches (e.g., `ThreadPoolExecutor` / `asyncio` task group for I/O-bound nodes) would speed up multi-branch scraping/API flows while keeping `EventBus` emissions thread-safe.
- [ ] **MF-23 · Auto-layout / "Tidy Graph" (DAG topological arrangement)**
  - Arrange nodes into clean left-to-right topological columns with vertical spacing based on cached `_nodeLayouts` sizes.
- [ ] **MF-24 · Bounded run history & SSE event replay on reconnect**
  - [`WorkflowRunner`](../microoflow/runner.py) keeps only `_last_context` (older run inspections return `404`). Retain a bounded ring buffer of recent `RunContext`s and replay recent events if an SSE client reconnects mid-run.
- [ ] **MF-25 · Opt-in interactive `HTMLView` / `WidgetView` mode (explicitly deferred past static V1)**
  - Keep `HTMLView` strictly static/sanitized (`sandbox=""`) for V1. Post-V1, consider an opt-in interactive widget mode using `sandbox="allow-scripts"` (without `allow-same-origin`) + a `postMessage` bridge if trusted client-side JS mini-apps are desired.
- [ ] **MF-26 · Reloader warning for non-entry helper modules inside ignored directories**
  - [`collect_python_watch_targets`](../microoflow/reloader.py) watches `entry_script` and registered `node_classes` files explicitly even inside `.venv`, while non-node helper modules placed inside `IGNORED_DIR_NAMES` (like `.venv`) aren't walked automatically. Surface a startup note or allow explicit `watch_files` configuration on `App.start()`.

