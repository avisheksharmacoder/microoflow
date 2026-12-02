# Microoflow Drag-and-Drop Stack Optimization Plan

## 1. Objective & Scope

Optimize Microoflow Studio’s drag-and-drop canvas, wire-routing, mini-map, and in-memory graph store so large workflows (**150–500+ nodes**) remain fluid at 60fps+ with **zero changes** to:

- Python node authoring syntax (`BaseModel`, `input*`/`output*`, `execute(self)`)
- Workflow serialization format (`.flow.json` v1)
- Studio visual design, CSS layout, or user interaction semantics
- Backend runtime APIs or HTTP/SSE endpoints

All optimizations are confined to the browser-side Canvas SDK and Studio wiring:

- [microoflow/static/sdk/store.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/store.js)
- [microoflow/static/sdk/viewport.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/viewport.js)
- [microoflow/static/sdk/canvas.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/canvas.js)
- [microoflow/static/sdk/geometry.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/geometry.js)
- [microoflow/static/sdk/minimap.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/minimap.js)
- [microoflow/static/sdk/node_menu.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/node_menu.js)
- [microoflow/static/studio/app.js](file:///c:/Python-projects/microflow/microoflow/static/studio/app.js)

---

## 2. Current Bottleneck Audit

| Area | Current Implementation | Complexity / Cost |
| :--- | :--- | :--- |
| **Edge lookups & cycle checks** (`store.js`) | `getIncomingEdge`, `getEdgesForNode`, `removeNode`, and `wouldCreateCycle` linearly scan `this.edges.values()`; `wouldCreateCycle` also uses `queue.shift()`. | $O(E)$ per lookup, $O(V \cdot E)$ per cycle check during wire hover. |
| **Stage rect reads** (`viewport.js`, `geometry.js`, `minimap.js`) | `clientToWorld()`, `zoomByStep()`, `centerOn()`, `wheel`, `getPortWorldCenter()`, and `MiniMap.draw()` call `stageEl.getBoundingClientRect()` repeatedly. | Synchronous layout read on every raw `pointermove`, `wheel`, and draw frame. |
| **Node drag loop** (`canvas.js`) | `_onNodeDragMove` calls `clientToWorld` before `rAF`, then inside `rAF` writes `el.style.transform` and immediately calls `getPortWorldCenter()` (`socketEl.getBoundingClientRect()` + `stageEl.getBoundingClientRect()`) twice per attached edge. | Forced synchronous style/layout thrash inside drag frames. |
| **Wire drag loop** (`canvas.js`) | `_onWireDragMove` is unthrottled (fires on every raw `pointermove`) and calls `_findNearestInputSocket`, which runs `nodeLayerEl.querySelectorAll('.mf-socket[data-direction="input"]')` + `getBoundingClientRect()` on every socket on the canvas. | $O(N_{\text{ports}})$ DOM query + layout reads on every mouse event (120Hz+). |
| **Mini-map rendering** (`minimap.js`) | `MiniMap.draw()` calls `getComputedStyle(document.documentElement)`, `stageEl.getBoundingClientRect()`, and `canvasSDK.getNodeBounds(id)` (`el.offsetWidth`/`offsetHeight`) for every node on every pan/zoom/drag frame. | Full-graph layout/style reads on every viewport movement. |
| **Bulk graph loads** (`store.js`, `canvas.js`) | `loadJSON()` adds nodes and edges one by one; each `edge:add` schedules an independent `requestAnimationFrame` and reads layout synchronously inside `_mountEdge`. | $N$ interleaved DOM write/read reflows + $E$ separate `rAF` callbacks. |

---

## 3. Detailed Implementation Plan

### Phase 0 — Baseline Regression & Phase-Gate Test Suite (Complete Before Refactoring)
**Targets:**
- [tests/js/dom_harness.mjs](file:///c:/Python-projects/microflow/tests/js/dom_harness.mjs)
- [tests/js/store_and_geometry.test.mjs](file:///c:/Python-projects/microflow/tests/js/store_and_geometry.test.mjs)
- [tests/js/canvas_sdk_dom.test.mjs](file:///c:/Python-projects/microflow/tests/js/canvas_sdk_dom.test.mjs)
- [tests/test_sdk_js.py](file:///c:/Python-projects/microflow/tests/test_sdk_js.py)
- [tests/test_studio_e2e.py](file:///c:/Python-projects/microflow/tests/test_studio_e2e.py)

Lock in automated coverage for **all existing Studio & Canvas behaviors** before modifying production code so regressions cannot slip in:

1. **Always-on JS SDK suite (`tests/test_sdk_js.py` -> `node --test`):**
   - Runs natively in Node on every `pytest` run (never skipped even when `playwright` is absent).
   - Guards `GraphStore`, `geometry.js`, `ViewportController`, `CanvasSDK`, `MiniMap`, and `NodeMenu`/`NodeSettingsDialog`.
   - Verifies live SVG Bezier endpoint accuracy (`< 0.5px`) across zoom/pan, node drag, fast flicks, `.wired` height collapse/expand, error-strip expansion, font change, left-pane collapse, and `syncSchemas()` rebuilds.
2. **Browser E2E regression & stress suite (`tests/test_studio_e2e.py`):**
   - Guards palette search, HTML5 drag-and-drop, wire snap/rejection/cycle-block, input detachment & rewiring, `Delete`/`Backspace` vs. focused `<input>`, `#btn-lock`, zoom/pan, mini-map click, left-pane collapse, theme/font switching, error-strip resizing, `.flow.json` load, and 250-node/400-edge Chrome execution (runs whenever `playwright` is installed).

---

### Phase 1 — Indexed Adjacency & Batch Lifecycle in `GraphStore`
**Target:** [microoflow/static/sdk/store.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/store.js)

#### 1.1 Internal Index Structures
Add private index maps alongside `this.edges` in `GraphStore.constructor()` (keeping `this.nodes` and `this.edges` public Maps unchanged):

```js
this._outgoingByNode = new Map(); // sourceId -> Set<Edge>
this._incomingByNode = new Map(); // targetId -> Set<Edge>
this._incomingByPort = new Map(); // targetId -> Map<targetPort, Edge>
```

Nested `Map<targetId, Map<targetPort, Edge>>` prevents delimiter collisions regardless of node ID or port name characters and requires no string allocation during lookup.

#### 1.2 Single-Source Index Maintenance Helpers
Every mutation to `this.edges` must flow through internal helpers so indexes never drift:

- `_indexEdge(edge)`:
  - Add `edge` to `this._outgoingByNode` bucket for `edge.source` (creating `Set` if absent).
  - Add `edge` to `this._incomingByNode` bucket for `edge.target` (creating `Set` if absent).
  - Set `edge` in `this._incomingByPort` bucket for `edge.target` at key `edge.target_port`.
- `_unindexEdge(edge)`:
  - Delete `edge` from `_outgoingByNode.get(edge.source)`; remove empty `Set`.
  - Delete `edge` from `_incomingByNode.get(edge.target)`; remove empty `Set`.
  - Delete `edge.target_port` from `_incomingByPort.get(edge.target)`; remove empty inner `Map`.
- `_clearEdgeIndexes()`:
  - Call `.clear()` on `_outgoingByNode`, `_incomingByNode`, and `_incomingByPort`.

**Audit all `this.edges` mutation sites in `store.js`:**
1. `addEdge(...)`: call `this._indexEdge(edge)` right after `this.edges.set(edge.id, edge)`.
2. `removeEdge(edgeId)`: call `this._unindexEdge(edge)` right after `this.edges.delete(edgeId)`.
3. `clear()`: call `this._clearEdgeIndexes()` right after `this.edges.clear()`.
4. `syncSchemas(schemaList)`: currently calls `this.edges.delete(edge.id)` directly in **two** loops (node removal and incompatible-edge pruning). Update both paths to also call `this._unindexEdge(edge)` so hot-reloading Python node definitions never leaves stale index entries.

#### 1.3 O(1) Lookups & O(V + E) Cycle Detection
- `getIncomingEdge(targetId, targetPort)`:
  - `return this._incomingByPort.get(targetId)?.get(targetPort) || null;` ($O(1)$).
- `getEdgesForNode(nodeId)`:
  - Combine `this._outgoingByNode.get(nodeId)` and `this._incomingByNode.get(nodeId)` into a new array ($O(\text{deg}(v))$, noting `source !== target` invariant prevents duplicates).
- `removeNode(nodeId)`:
  - Replace `Array.from(this.edges.values())` scan with `for (const edge of this.getEdgesForNode(nodeId)) this.removeEdge(edge.id);`.
- `wouldCreateCycle(sourceId, targetId)`:
  - Use an index-cursor queue (`let head = 0; while (head < queue.length)`) instead of `queue.shift()`.
  - Traverse `const outgoing = this._outgoingByNode.get(current); if (!outgoing) continue;` instead of scanning `this.edges.values()`.
  - Complexity drops from $O(V \cdot E)$ to $O(V + E)$ over reachable subgraph only.

#### 1.4 Batch Brackets for `loadJSON()`
In `loadJSON(payload)`:
- Wrap the node/edge insertion loops in:
  ```js
  this.emit("graph:batch:start", null);
  try {
    // existing clear + addNode + addEdge loops
  } finally {
    this.emit("graph:batch:end", null);
  }
  ```
- Existing `"node:add"`, `"edge:add"`, and `"graph:reset"` events still fire identically for any listener, while batch-aware subscribers (`CanvasSDK`, `MiniMap`) defer layout measurement and canvas redraw until `graph:batch:end`.

---

### Phase 2 — Stage Rect Caching via `ResizeObserver` in `ViewportController`
**Target:** [microoflow/static/sdk/viewport.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/viewport.js)

#### 2.1 Cached Stage Metrics
Add fields in `ViewportController.constructor`:

```js
this._stageRect = null;
this._stageRectDirty = true;
```

Add methods:
- `invalidateStageRect()`: sets `this._stageRectDirty = true`.
- `getStageRect()`:
  - If `!this._stageRect || this._stageRectDirty`:
    `this._stageRect = this.stageEl.getBoundingClientRect();`
    `this._stageRectDirty = false;`
  - Return `this._stageRect`.

#### 2.2 Automatic Invalidation Triggers
- In `_bindEvents()`:
  - If `typeof ResizeObserver !== "undefined"`, observe `this.stageEl` with `() => { this._stageRectDirty = true; }`. Because `#canvas-stage` is `flex: 1` inside `.studio`, collapsing/expanding `#left-pane` (including its 160ms CSS width transition) and resizing the browser window automatically invalidate `_stageRect`.
  - Also bind `window.addEventListener("resize", () => this.invalidateStageRect())` as a fallback.
  - Refresh once at gesture start (`pointerdown` for background pan) via `this.invalidateStageRect()` in case an embedding container shifted `stageEl` coordinates without changing its dimensions.
- Replace direct `this.stageEl.getBoundingClientRect()` calls in `clientToWorld()`, `zoomByStep()`, `centerOn()`, and the `wheel` listener with `this.getStageRect()`.

---

### Phase 3 — Cached Port Offsets, FastDOM Batching & Coalesced Drag in `CanvasSDK`
**Targets:** [microoflow/static/sdk/canvas.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/canvas.js), [microoflow/static/sdk/geometry.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/geometry.js)

#### 3.1 Socket Element Map & Local Node Layout Cache
Add internal maps in `CanvasSDK.constructor`:

```js
this._socketEls = new Map();   // nodeId -> { inputs: Map<port, el>, outputs: Map<port, el> }
this._nodeLayouts = new Map(); // nodeId -> { width, height, dirty, inputs: Map<port, {dx, dy}>, outputs: Map<port, {dx, dy}> }
this._inBatch = false;
this._pendingEdgeNodes = new Set();
this._edgeFlushRaf = null;
this._nodeDragRaf = null;
this._wireDragRaf = null;
```

1. **Populate `_socketEls` on mount:**
   - Inside `_createInputPortRow` and `_createOutputPortRow`, register `socket` in `this._socketEls.get(node.id).inputs` / `.outputs`.
   - Update `_findSocket(nodeId, portName, direction)` to perform an $O(1)$ Map lookup instead of `el.querySelector('.mf-socket[...]')`.
2. **Initialize lazy layout entry in `_mountNode`:**
   - Create `_nodeLayouts.set(node.id, { width: 256, height: 140, dirty: true, inputs: new Map(), outputs: new Map() })`.
   - Do **not** read `getBoundingClientRect()` during `_mountNode` so bulk node creation performs zero synchronous reflows.
3. **Implement `_measureNodeLayout(nodeId)` & `_ensureNodeLayout(nodeId)`:**
   - Guard: `const el = this.nodeEls.get(nodeId); if (!el || !el.isConnected) return null;`
   - Compute `const nodeRect = el.getBoundingClientRect();` and `const scale = this.viewport.scale || 1;`.
   - If `nodeRect.width === 0 && el.offsetWidth === 0` (element not laid out), return existing layout without clearing `dirty`.
   - Store `layout.width = el.offsetWidth; layout.height = el.offsetHeight;`.
   - For each `[portName, sockEl]` in `sockets.inputs` and `sockets.outputs`:
     - `const sRect = sockEl.getBoundingClientRect();`
     - `dx = (sRect.left + sRect.width * 0.5 - nodeRect.left) / scale;`
     - `dy = (sRect.top + sRect.height * 0.5 - nodeRect.top) / scale;`
     - Store `{ dx, dy }` in `layout.inputs` / `layout.outputs`.
   - Set `layout.dirty = false`.
4. **Pure-arithmetic world port coordinates (`_getPortWorldPoint`):**
   ```js
   _getPortWorldPoint(nodeId, portName, direction) {
     const node = this.store.nodes.get(nodeId);
     const layout = this._ensureNodeLayout(nodeId);
     const map = direction === "input" ? layout?.inputs : layout?.outputs;
     const off = map?.get(portName);
     if (!node || !off) return null;
     return { x: node.x + off.dx, y: node.y + off.dy };
   }
   ```
   - Update `_updateEdgePath(edge)` to use `_getPortWorldPoint(edge.source, edge.source_port, "output")` and `_getPortWorldPoint(edge.target, edge.target_port, "input")`.
   - Update `getNodeBounds(nodeId)` to read `width` and `height` from `_ensureNodeLayout(nodeId)`.

#### 3.2 Exhaustive Layout Cache Invalidation Matrix
Because CSS rules change node height/port positions only on specific mutations, mark layouts dirty **only** at these exact sites:

| Event / Mutation | Action | Reason |
| :--- | :--- | :--- |
| `_mountNode(node)` | Initialize `{ dirty: true }` | Node newly added to DOM. |
| `_unmountNode(nodeId)` | Delete from `_nodeLayouts` & `_socketEls` | Prevent memory leaks. |
| `_setPortWiredState(nodeId, portName, isWired)` | Mark `nodeId` layout `dirty = true` | `.mf-port-row.wired .mf-port-input-wrap { display: none; }` collapses row height and shifts ports below it. |
| `_syncNodeStatus(node)` | Mark `nodeId` layout `dirty = true` when `node.error` is truthy or `.mf-node-error-strip` was previously visible | Error strip changes card height (no-op when error strip stays hidden). |
| `refreshAllEdges()` | Call `invalidateAllLayouts()` before updating edges | Handles Studio font switches (`applySettings`) and CSS hot-reloads (`reloadStylesheets`). |
| `graph:reset` / `_syncGraphDOM()` | Clear `_nodeLayouts` & `_socketEls`, reset `_pendingEdgeNodes` & cancel pending RAFs | Clean slate across reset/schema sync. |

#### 3.3 Coalesced Node Drag Loop (Zero DOM Reads Per Frame)
Update `_mountNode` header `pointerdown`, `_onNodeDragMove`, and `_onNodeDragEnd`:

- On header `pointerdown`:
  - Call `this.viewport.invalidateStageRect()` once.
  - Initialize `this._dragNode = { id: node.id, offsetX, offsetY, clientX: e.clientX, clientY: e.clientY }`.
- On `_onNodeDragMove(e)`:
  - Update `this._dragNode.clientX = e.clientX; this._dragNode.clientY = e.clientY;`.
  - If `!this._nodeDragRaf`, schedule `this._nodeDragRaf = requestAnimationFrame(() => this._applyNodeDragFrame())`. (Avoid cancelling/rescheduling `rAF` multiple times per frame on high-polling mice.)
- Inside `_applyNodeDragFrame()`:
  - Clear `this._nodeDragRaf = null`.
  - Compute `worldPt = this.viewport.clientToWorld(drag.clientX, drag.clientY)` (uses cached `_stageRect`).
  - Call `this.store.moveNode(drag.id, nx, ny)` and update `el.style.transform = translate3d(...)`.
  - Call `this._refreshEdgesForNode(drag.id)` — reads cached `(dx, dy)` offsets only, **zero** `getBoundingClientRect()` calls, only SVG `d` writes.
- On `_onNodeDragEnd()`:
  - If `this._nodeDragRaf` is active, cancel it and call `_applyNodeDragFrame()` synchronously so fast pointer-up flicks never lose the final coordinates, then set `this._dragNode = null`.

#### 3.4 FastDOM Read/Write Batching for Edge Refreshes & Bulk Loads
- Add `_scheduleEdgeRefresh(nodeId)`: adds `nodeId` to `this._pendingEdgeNodes` and schedules a single `this._edgeFlushRaf` to flush all affected edges in two phases:
  1. **Read pass:** `_ensureNodeLayout(nid)` for every dirty endpoint node touched by pending edges.
  2. **Write pass:** deduplicate edges in a `Set` and call `_updateEdgePath(edge)` for each once.
- Replace `requestAnimationFrame(() => this._refreshEdgesForNode(...))` in `edge:add`, `edge:remove`, and `_syncNodeStatus` with `this._scheduleEdgeRefresh(...)`.
- Hook `graph:batch:start` / `graph:batch:end`:
  - During `this._inBatch === true`: `_mountEdge` skips synchronous `_updateEdgePath(edge)`, and `edge:add` skips queueing individual `rAF`s.
  - On `graph:batch:end`: set `this._inBatch = false` and call `this.refreshAllEdges()` (1 read pass across all dirty nodes, then 1 SVG write pass across all edges).
- In `refreshAllEdges()`:
  - First run `for (const id of this.nodeEls.keys()) this._ensureNodeLayout(id);` (all reads), then `for (const edge of this.store.edges.values()) this._updateEdgePath(edge);` (all writes).

#### 3.5 `rAF`-Throttled Wire Drag with Pre-Cached World Target Coordinates
- In `_beginWireDrag(sourceId, sourcePort, clientX, clientY)`:
  - Call `this.viewport.invalidateStageRect()`.
  - If an existing input edge was just detached (`canvas.js:233`), its target node’s layout was marked dirty by `_setPortWiredState(..., false)` — `_ensureNodeLayout` re-measures that node cleanly now.
  - Build `this._wireTargetCache` by iterating `this._socketEls` (zero `querySelectorAll`):
    - Ensure each candidate node’s layout is measured once (`_ensureNodeLayout(nodeId)`), excluding `nodeId === sourceId`.
    - Store `{ socketEl, nodeId, portName, worldX: node.x + off.dx, worldY: node.y + off.dy }`.
  - Compute `startWorld` from `_getPortWorldPoint(sourceId, sourcePort, "output")`.
  - Store `clientX`, `clientY` on `_wireDrag`.
- In `_onWireDragMove(e)`:
  - Update `this._wireDrag.clientX = e.clientX; this._wireDrag.clientY = e.clientY;`.
  - If `!this._wireDragRaf`, schedule `this._wireDragRaf = requestAnimationFrame(() => { this._wireDragRaf = null; if (this._wireDrag) this._updateWirePreview(this._wireDrag.clientX, this._wireDrag.clientY); })`.
- In `_findNearestInputSocket(clientX, clientY)`:
  - Read `stageRect = this.viewport.getStageRect()` once.
  - Convert pointer to stage-relative screen coordinates: `sx = clientX - stageRect.left`, `sy = clientY - stageRect.top`.
  - Iterate `this._wireTargetCache` and project each cached world socket to screen space using current `viewport.x`, `viewport.y`, `viewport.scale`:
    ```js
    const cx = target.worldX * vp.scale + vp.x;
    const cy = target.worldY * vp.scale + vp.y;
    ```
    Using world coordinates projected via live `viewport` ensures wheel-zooming mid-wire-drag stays 100% accurate with **zero** DOM reads.
  - Compare `distanceSq(sx, sy, cx, cy) <= SNAP_RADIUS_PX * SNAP_RADIUS_PX` (preserving exact 22 screen-pixel snap radius).
- In `_updateWirePreview`:
  - When `check.ok` snaps to `nearest`, set `endWorld = { x: nearest.worldX, y: nearest.worldY }` directly without calling `getPortWorldCenter()`.
- In `_onWireDragEnd(e)`:
  - Cancel `this._wireDragRaf` if pending, run final `_updateWirePreview(e.clientX, e.clientY)` if a move was pending so fast flick-drops snap/reject accurately, then clear `this._wireTargetCache` inside cleanup (also clear in `_syncGraphDOM` and `graph:reset`).
- Keep `getPortWorldCenter` exported in [geometry.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/geometry.js) as a backwards-compatible helper.

---

### Phase 4 — Theme & Rect Caching in `MiniMap`, `NodeMenu`, and `app.js`
**Targets:** [microoflow/static/sdk/minimap.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/minimap.js), [microoflow/static/sdk/node_menu.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/node_menu.js), [microoflow/static/studio/app.js](file:///c:/Python-projects/microflow/microoflow/static/studio/app.js)

#### 4.1 `MiniMap` Optimizations
- **Theme color cache:**
  - Add `this._colors = null` and `this._colorsDirty = true`.
  - Add `invalidateTheme()` method that sets `this._colorsDirty = true`.
  - `_getThemeColors()` calls `getComputedStyle(document.documentElement)` **only** when `this._colorsDirty` is `true`, caching `{ bg, nodeFill, accent, ok, err }`.
  - Observe `document.documentElement` with `MutationObserver` (`attributes: true, attributeFilter: ["data-theme"]`) to auto-invalidate on theme toggle.
- **Zero-layout-read `draw()`:**
  - Replace `this.stageEl.getBoundingClientRect()` with `this.viewport.getStageRect()`.
  - `this.canvasSDK.getNodeBounds(id)` now reads from `CanvasSDK._nodeLayouts` (zero `offsetWidth`/`offsetHeight` reads).
  - For tiny scaled rectangles (`rw < 4 || rh < 4`), draw `ctx.fillRect(rx, ry, rw, rh)` instead of computing rounded-corner arcs.
- **Scrubbing rect cache:**
  - On `pointerdown`, cache `this._canvasRect = this.canvasEl.getBoundingClientRect()`; use it in `_panToEvent(e)` and clear on `pointerup`/`pointercancel`.
- **Batch suppression:**
  - Listen to `graph:batch:start` (`this._batchDepth++`) and `graph:batch:end` (`this._batchDepth = 0; this.scheduleDraw()`) so `loadJSON` schedules 1 mini-map draw instead of $N$.

#### 4.2 `NodeMenu` & `app.js` Integration
- In [node_menu.js](file:///c:/Python-projects/microflow/microoflow/static/sdk/node_menu.js) (`NodeMenu.reposition()`):
  - Read `stageW`/`stageH` from `this.viewport.getStageRect()` (`width`, `height`) and node bounds from `this.canvasSDK.getNodeBounds()` (already cached).
- In [studio/app.js](file:///c:/Python-projects/microflow/microoflow/static/studio/app.js):
  - Inside `reloadStylesheets()` `load` listener (`app.js:463-466`), call `minimap.invalidateTheme()` before `minimap.scheduleDraw()` and `canvasSDK.invalidateAllLayouts()` before `canvasSDK.refreshAllEdges()`.
  - Inside `applySettings()` (`app.js:127-128`), call `minimap.invalidateTheme()` before `minimap.scheduleDraw()`, and call `canvasSDK.invalidateAllLayouts()` before `canvasSDK.refreshAllEdges()` when font changes.
  - Inside `setPaneCollapsed()` (`app.js:162`), call `viewport.invalidateStageRect()` before `minimap.scheduleDraw()` (alongside `ResizeObserver`).

---

## 4. Edge-Case & Invariant Checklist

1. **Detaching a wired input port (`_createInputPortRow` `pointerdown`):**
   `store.removeEdge(incoming.id)` triggers `_setPortWiredState(..., false)`, revealing `.mf-port-input-wrap` and increasing row height before `_beginWireDrag` runs. Because `_setPortWiredState` marks the node layout dirty, `_beginWireDrag`’s `_ensureNodeLayout` re-measures that single node and captures updated socket coordinates for both `_wireTargetCache` and downstream edges.
2. **Fast pointer release (`pointerup` before next `rAF`):**
   Both `_onNodeDragEnd` and `_onWireDragEnd` flush/cancel their pending `rAF` using the final event coordinates so quick drags never fall short of the drop point.
3. **Zooming via wheel while dragging a wire:**
   `_wireTargetCache` stores world coordinates and projects them to screen space on every preview frame using live `viewport.x`, `viewport.y`, and `viewport.scale`.
4. **Live schema hot-swap (`store.syncSchemas`) & CSS hot-reload (`static_changed`):**
   - `syncSchemas` keeps `_outgoingByNode`, `_incomingByNode`, and `_incomingByPort` consistent when pruning deleted nodes or incompatible edges.
   - `_syncGraphDOM()` clears and rebuilds `_nodeLayouts` and `_socketEls` cleanly.
   - CSS hot-reload invalidates theme colors and all node layouts on stylesheet `load`.
5. **Cancelled batch or malformed JSON in `loadJSON()`:**
   `try ... finally` guarantees `graph:batch:end` always runs even if an error is thrown partway through.

---

## 5. Verification, Per-Phase Gates & Benchmarking Plan

### 5.1 Mandatory Per-Phase Test Gate Matrix

Every phase must pass the full `pytest` suite (`.venv\Scripts\python.exe -m pytest -v`) plus its phase-specific checks before proceeding:

| Phase | Required Automated Tests | Pass Criteria |
| :--- | :--- | :--- |
| **Phase 0 (Baseline)** | [tests/test_runtime.py](file:///c:/Python-projects/microflow/tests/test_runtime.py), [tests/test_hot_reload.py](file:///c:/Python-projects/microflow/tests/test_hot_reload.py), [tests/test_node_menu.py](file:///c:/Python-projects/microflow/tests/test_node_menu.py), [tests/test_sdk_js.py](file:///c:/Python-projects/microflow/tests/test_sdk_js.py), [tests/test_studio_e2e.py](file:///c:/Python-projects/microflow/tests/test_studio_e2e.py) | 100% pass on existing behavior before any SDK optimization edits. |
| **Phase 1 (`GraphStore`)** | [store_and_geometry.test.mjs](file:///c:/Python-projects/microflow/tests/js/store_and_geometry.test.mjs) (`GraphStore` edge replacement, `syncSchemas` pruning, `loadJSON`/`toJSON` seq preservation, 250-step randomized oracle parity) | Zero divergence between indexed lookups / `wouldCreateCycle` and brute-force oracle; balanced `graph:batch:start`/`end`. |
| **Phase 2 (`ViewportController`)** | [canvas_sdk_dom.test.mjs](file:///c:/Python-projects/microflow/tests/js/canvas_sdk_dom.test.mjs) (`ViewportController` cursor-anchored zoom, left/middle pan, `#left-pane` collapse rect shift) | `clientToWorld` exact across pane collapse & resize; `0` stale stage rects. |
| **Phase 3 (`CanvasSDK` & `geometry.js`)** | [canvas_sdk_dom.test.mjs](file:///c:/Python-projects/microflow/tests/js/canvas_sdk_dom.test.mjs) + [test_studio_e2e.py](file:///c:/Python-projects/microflow/tests/test_studio_e2e.py) (node drag at multiple zooms, fast drag flicks, wire 22px snap, type/cycle reject, detach/rewire `.wired` shift, mid-drag zoom, error strip, font switch, lock/delete, 250-node bulk load) | `< 0.5px` SVG endpoint parity in JS suite (`< 2.0px` in Chrome E2E); `0` `querySelectorAll` and `0` `getBoundingClientRect` calls during steady-state drag/wire frames. |
| **Phase 4 (`MiniMap`, `NodeMenu`, `app.js`)** | [canvas_sdk_dom.test.mjs](file:///c:/Python-projects/microflow/tests/js/canvas_sdk_dom.test.mjs) (`MiniMap & NodeMenu` theme invalidation, scrubbing, right-click & settings sync) + `MICROOFLOW_PERF_STRICT=1` | `MiniMap` updates colors on `data-theme` change & CSS hot-reload; `0` `offsetSize` and `0` `getComputedStyle` calls during steady-state pan/drag/wire frames. |

### 5.2 Strict Performance Budget Enforcement (`MICROOFLOW_PERF_STRICT=1`)

Once Phases 1–4 are complete, run the JS SDK suite with strict DOM-read/query budgets enabled (and flip `STRICT_PERF` to always-on in [canvas_sdk_dom.test.mjs](file:///c:/Python-projects/microflow/tests/js/canvas_sdk_dom.test.mjs)):

```bash
MICROOFLOW_PERF_STRICT=1 node --test tests/js/*.test.mjs
.venv\Scripts\python.exe -m pytest -v
```

Target thresholds on the **250-node / 400-edge** stress scenario:
- `querySelectorAll` during wire drag: **0** calls per `pointermove` frame.
- `getBoundingClientRect` / `offsetWidth` / `offsetHeight` / `getComputedStyle` during steady-state node drag, wire drag, and pan/zoom frames: **0** calls per frame.
- Noticeable drop in Node 250-node/400-edge bulk load + 90-frame interaction duration from the unoptimized Phase 0 baseline (~8–10s in DOM harness) down to sub-second execution, and `< 4ms` per frame in real Chrome.
