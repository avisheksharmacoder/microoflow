# Microoflow V1 Release & UX Issue Tracker

Living checklist of remaining engineering, packaging, testing, and Studio UX items to complete before tagging **`v1.0.0`** (plus post-V1 ideas).

**Current Baseline**
- **Package version:** `0.2.0` ([`pyproject.toml`](../pyproject.toml))
- **Built-in Views:** 8 (`MarkdownView`, `HTMLView`, `CsvView`, `JsonView`, `DictView`, `ListView`, `TableView`, `DataView`)
- **Automated tests:** 142 `pytest` tests (unit, runtime, CLI, hot-reload, workflows, views, Playwright Chrome E2E) + 35 Node JS SDK/renderer tests (`MICROOFLOW_PERF_STRICT=1`)

---

## P0 — V1 Release, Packaging & Test Blockers

- [x] **MF-01 · Add `LICENSE` file**
  - Added MIT [`LICENSE`](../LICENSE) in the repository root and included `/LICENSE` in `sdist` (`pyproject.toml`).
- [x] **MF-02 · Add `.gitignore` and initialize Git repository**
  - Added [`.gitignore`](../.gitignore) and initialized the Git repository (`origin/main`).
- [ ] **MF-03 · Finalize `pyproject.toml` metadata & bump to `1.0.0`**
  - Added `authors`, `keywords`, `classifiers`, and `dev` tooling in [`pyproject.toml`](../pyproject.toml); finalize author/email, `[project.urls]`, and bump `version` (`0.2.0` -> `1.0.0`) before publishing.
- [x] **MF-04 · Verify clean wheel/sdist build & fresh-venv install**
  - Built wheel/sdist via `python -m build`, verified `twine check` passes, and verified `microoflow run` / `microoflow serve` inside an isolated venv outside the source tree.
- [x] **MF-05 · Expand [`README.md`](../README.md)**
  - Documented installation, CLI (`microoflow serve`, `microoflow run`, `python -m microoflow`), all 8 `*View` mixins, Studio features, and headless execution.
- [x] **MF-06 · Add direct tests for `microoflow run` CLI and cancellation/stop flows**
  - Added [`tests/test_cli.py`](../tests/test_cli.py), [`tests/test_edge_cases.py`](../tests/test_edge_cases.py), and [`tests/test_server_and_sse.py`](../tests/test_server_and_sse.py) covering `microoflow run`, `python -m microoflow`, `WorkflowRunner.stop()` (for both `start_run()` and `run_sync()`), `POST /api/stop`, SSE overflow closure, and Python runtime edge cases.

---

## P1 — High-Impact Studio UX & Data Safety

- [x] **MF-07 · Auto-persist canvas graph across normal page refreshes (`localStorage`)**
  - Implemented debounced `localStorage` draft persistence (`microoflow_draft_v1`) with `pagehide`/`beforeunload` flush in [`draft_store.js`](../microoflow/static/sdk/draft_store.js) (`DraftPersistence`, `sanitizeSavedState`, `applySavedState`) and integrated into [`app.js`](../microoflow/static/studio/app.js), prioritized behind `sessionStorage` (`HOT_STATE_KEY`) during static hot-reloads; inline card edits via `store.setNodeValue` emit `"graph:change"`.
- [ ] **MF-08 · Add Unsaved Changes indicator, workflow naming, and Clear Canvas button**
  - `#btn-save` currently hardcodes download filename `"workflow.flow.json"` ([`app.js`](../microoflow/static/studio/app.js)).
  - Add editable workflow title/filename, unsaved indicator (`*`), `beforeunload` warning when dirty, and a **Clear Canvas** action with confirmation.
- [x] **MF-09 · Inspect full outputs, `stdout`, and `stderr` for non-`*View` nodes**
  - Added full-inspection modal (`#log-inspect-dialog`) in [`logs_panel.js`](../microoflow/static/sdk/logs_panel.js) (`LogsPanel.inspectNode`), triggered from `Inspect` / `truncated · Inspect` pills in Execution Logs to fetch `GET /api/inspect/{run_id}/{node_id}` (up to `100 KB` outputs, `stdout`, and `stderr`, with cached run-data fallback).
- [x] **MF-10 · Add "Fit to Content" viewport button**
  - Added `ViewportController.fitBounds(...)` in [`viewport.js`](../microoflow/static/sdk/viewport.js) and the **Fit-to-View** button (`#btn-zoom-fit`) in [`index.html`](../microoflow/static/index.html) and [`app.js`](../microoflow/static/studio/app.js), framing canvas nodes with padding alongside `100%` (`#btn-zoom-reset`).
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
- [ ] **MF-16 · Quick wire disconnect & edge tooltip** *(partially completed)*
  - [x] Right-clicking a wire opens a round delete icon button (`.mf-wire-delete-btn`) at the clicked point to disconnect it in one click.
  - [ ] Remaining: add a hover edge tooltip showing `source.port -> target.port`.
- [ ] **MF-17 · Fix clipboard error handling & add View export/download**
  - [`canvas.js`](../microoflow/static/sdk/canvas.js), [`output_viewer.js`](../microoflow/static/sdk/output_viewer.js), and [`markdown.js`](../microoflow/static/sdk/renderers/markdown.js) ignore clipboard promise rejections (`catch(() => {})`) and always show `"Copied"`. Await/handle `writeText()` failures cleanly and add a **Download** button in `OutputViewerDialog` (`.html`, `.md`, `.csv`, `.json`, `.txt`).
- [ ] **MF-18 · Execution Logs filtering, timestamps, and click-to-focus node** *(partially completed)*
  - [x] Added status filter chips (`All`, `Errors`, `Done`, `Skipped`) with live counts (`#log-filter-bar`), execution timestamps, `Locate` click-to-center (`viewport.centerOn(...)`), `Copy`, structured `STDOUT`/`STDERR`/`ERROR`/`OUTPUTS` sections, and an 80% full-screen maximize/restore toggle (`#btn-logs-maximize`) in [`logs_panel.js`](../microoflow/static/sdk/logs_panel.js).
  - [ ] Remaining: text search filter across logs and optional run history preservation across runs.
- [x] **MF-19 · Friendly port-in-use error handling on server startup**
  - [`App.start()`](../microoflow/app.py) catches `OSError` on bind and prints an actionable message suggesting `--port` / `App(port=...)` before exiting cleanly (`SystemExit(1)`).
- [x] **MF-20 · Discoverable header actions & touch/trackpad friendliness**
  - Added a header `⋯` trigger button (`.mf-node-menu-trigger`) in [`canvas.js`](../microoflow/static/sdk/canvas.js) ([`studio.css`](../microoflow/static/studio.css) hover/selected/touch visibility) paired with `NodeMenu.toggle(...)` in [`node_menu.js`](../microoflow/static/sdk/node_menu.js) so trackpad and touch users can toggle the Run / Settings / Delete menu without right-clicking.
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

