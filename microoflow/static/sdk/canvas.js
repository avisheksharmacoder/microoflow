import { buildBezierPath, distanceSq } from "./geometry.js";
import { copyTextSafe } from "./renderers/base.js";
import { getRenderer } from "./renderers/index.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const SNAP_RADIUS_PX = 22;
const WIRE_DELETE_BTN_SIZE = 30;

/**
 * Lightweight Microoflow Canvas SDK:
 * Renders 20px rounded nodes, left/right ports, fluid curved wires, and drag interactions.
 */
export class CanvasSDK {
  constructor({
    stageEl,
    nodeLayerEl,
    wireEdgesEl,
    wirePreviewEl,
    store,
    viewport,
    onNotify,
    onOpenOutputViewer,
    onOpenNodeSettings,
  }) {
    this.stageEl = stageEl;
    this.nodeLayerEl = nodeLayerEl;
    this.wireEdgesEl = wireEdgesEl;
    this.wirePreviewEl = wirePreviewEl;
    this.store = store;
    this.viewport = viewport;
    this.onNotify = onNotify || (() => {});
    this.onOpenOutputViewer = onOpenOutputViewer || (() => {});
    this.onOpenNodeSettings = onOpenNodeSettings || (() => {});

    this.nodeEls = new Map(); // nodeId -> HTMLElement
    this.edgeEls = new Map(); // edgeId -> { group, hit, visible }
    this._socketEls = new Map(); // nodeId -> { inputs: Map, outputs: Map }
    this._nodeLayouts = new Map(); // nodeId -> { width, height, dirty, inputs: Map, outputs: Map }

    this._dragNode = null;
    this._wireDrag = null;
    this._wireTargetCache = null;
    this._nodeDragRaf = null;
    this._wireDragRaf = null;
    this._edgeFlushRaf = null;
    this._pendingEdgeNodes = new Set();
    this._inBatch = false;
    this._wireDeleteState = null; // { edgeId, worldX, worldY }
    this._wireDeleteBtn = this._createWireDeleteButton();
    this.stageEl.appendChild(this._wireDeleteBtn);

    this._bindStore();
    this._bindStageEvents();
  }

  getNodeBounds(nodeId) {
    const node = this.store.nodes.get(nodeId);
    if (!node) return null;
    const layout = this._ensureNodeLayout(nodeId);
    return {
      x: node.x,
      y: node.y,
      width: layout ? layout.width : 256,
      height: layout ? layout.height : 140,
      status: node.status,
    };
  }

  invalidateAllLayouts() {
    for (const layout of this._nodeLayouts.values()) {
      layout.dirty = true;
    }
  }

  _invalidateNodeLayout(nodeId) {
    const layout = this._nodeLayouts.get(nodeId);
    if (layout) layout.dirty = true;
  }

  _ensureNodeLayout(nodeId) {
    const layout = this._nodeLayouts.get(nodeId);
    if (!layout) return null;
    if (layout.dirty) return this._measureNodeLayout(nodeId);
    return layout;
  }

  _measureNodeLayout(nodeId) {
    const el = this.nodeEls.get(nodeId);
    const sockets = this._socketEls.get(nodeId);
    const layout = this._nodeLayouts.get(nodeId);
    if (!el || !sockets || !layout) return null;

    const nodeRect = el.getBoundingClientRect();
    const offsetW = el.offsetWidth;
    const offsetH = el.offsetHeight;
    if (nodeRect.width === 0 && offsetW === 0) return layout;

    const scale = this.viewport.scale || 1;
    layout.width = offsetW || nodeRect.width / scale;
    layout.height = offsetH || nodeRect.height / scale;

    for (const [sockMap, destMap] of [
      [sockets.inputs, layout.inputs],
      [sockets.outputs, layout.outputs],
    ]) {
      destMap.clear();
      for (const [portName, sockEl] of sockMap.entries()) {
        const sr = sockEl.getBoundingClientRect();
        destMap.set(portName, {
          dx: (sr.left + sr.width * 0.5 - nodeRect.left) / scale,
          dy: (sr.top + sr.height * 0.5 - nodeRect.top) / scale,
        });
      }
    }

    layout.dirty = false;
    return layout;
  }

  _getPortWorldPoint(nodeId, portName, direction) {
    const node = this.store.nodes.get(nodeId);
    const layout = this._ensureNodeLayout(nodeId);
    if (!node || !layout) return null;
    const map = direction === "input" ? layout.inputs : layout.outputs;
    const off = map.get(portName);
    if (!off) return null;
    return { x: node.x + off.dx, y: node.y + off.dy };
  }

  _cancelPendingRafs() {
    if (this._nodeDragRaf) {
      cancelAnimationFrame(this._nodeDragRaf);
      this._nodeDragRaf = null;
    }
    if (this._wireDragRaf) {
      cancelAnimationFrame(this._wireDragRaf);
      this._wireDragRaf = null;
    }
    if (this._edgeFlushRaf) {
      cancelAnimationFrame(this._edgeFlushRaf);
      this._edgeFlushRaf = null;
    }
    this._pendingEdgeNodes.clear();
  }

  _bindStore() {
    this.store.on("node:add", (node) => this._mountNode(node));
    this.store.on("node:remove", (node) => this._unmountNode(node.id));
    this.store.on("node:status", (node) => this._syncNodeStatus(node));
    this.store.on("node:view", (node) => this._syncNodeView(node));
    this.store.on("node:values", (node) => this._syncNodeInputs(node));

    this.store.on("edge:add", (edge) => {
      this._setPortWiredState(edge.target, edge.target_port, true);
      this._mountEdge(edge);
      if (!this._inBatch) {
        this._scheduleEdgeRefresh(edge.target);
      }
    });

    this.store.on("edge:remove", (edge) => {
      if (this._wireDeleteState?.edgeId === edge.id) {
        this._closeWireDeleteButton();
      }
      this._unmountEdge(edge.id);
      this._setPortWiredState(edge.target, edge.target_port, false);
      if (!this._inBatch) {
        this._scheduleEdgeRefresh(edge.target);
      }
    });

    this.store.on("node:move", (node) => {
      if (!this._wireDeleteState) return;
      const activeEdge = this.store.edges.get(this._wireDeleteState.edgeId);
      if (!activeEdge || activeEdge.source === node.id || activeEdge.target === node.id) {
        this._closeWireDeleteButton();
      }
    });

    this.store.on("graph:batch:start", () => {
      this._inBatch = true;
    });

    this.store.on("graph:batch:end", () => {
      this._inBatch = false;
      this._pendingEdgeNodes.clear();
      if (this._edgeFlushRaf) {
        cancelAnimationFrame(this._edgeFlushRaf);
        this._edgeFlushRaf = null;
      }
      this._batchUpdateAllEdges();
    });

    this.store.on("selection:change", (sel) => {
      this._syncSelection(sel);
      if (
        this._wireDeleteState &&
        (!sel || sel.kind !== "edge" || sel.id !== this._wireDeleteState.edgeId)
      ) {
        this._closeWireDeleteButton();
      }
    });
    this.store.on("lock:change", (locked) => {
      this.stageEl.classList.toggle("locked", locked);
      if (this._wireDeleteState) {
        this._syncWireDeleteButtonState();
      }
    });
    this.store.on("node:contextmenu", () => this._closeWireDeleteButton());
    this.store.on("node:menu:toggle", () => this._closeWireDeleteButton());
    this.store.on("node:settings:open", () => this._closeWireDeleteButton());

    this.store.on("graph:reset", () => {
      this._closeWireDeleteButton();
      this._dragNode = null;
      this._wireDrag = null;
      this._wireTargetCache = null;
      this._cancelPendingRafs();
      this.nodeLayerEl.innerHTML = "";
      this.wireEdgesEl.innerHTML = "";
      this.nodeEls.clear();
      this.edgeEls.clear();
      this._socketEls.clear();
      this._nodeLayouts.clear();
    });

    this.store.on("graph:sync", () => this._syncGraphDOM());
  }

  _syncGraphDOM() {
    this._closeWireDeleteButton();
    this._dragNode = null;
    if (this._wireDrag) {
      this._wireDrag = null;
      this._wireTargetCache = null;
      this.wirePreviewEl.classList.add("hidden");
      this.wirePreviewEl.setAttribute("d", "");
    }
    this._cancelPendingRafs();

    this.nodeLayerEl.innerHTML = "";
    this.wireEdgesEl.innerHTML = "";
    this.nodeEls.clear();
    this.edgeEls.clear();
    this._socketEls.clear();
    this._nodeLayouts.clear();

    for (const node of this.store.nodes.values()) {
      this._mountNode(node);
    }
    for (const edge of this.store.edges.values()) {
      this._setPortWiredState(edge.target, edge.target_port, true);
      this._mountEdge(edge, { skipPath: true });
    }
    this._syncSelection(this.store.selected);
    this._batchUpdateAllEdges();
  }

  _bindStageEvents() {
    this.stageEl.addEventListener("pointerdown", (e) => {
      if (e.target === this.stageEl || e.target === this.viewport.worldEl) {
        this.store.select(null);
      }
    });

    window.addEventListener("pointermove", (e) => {
      if (this._dragNode) this._onNodeDragMove(e);
      if (this._wireDrag) this._onWireDragMove(e);
    });

    window.addEventListener("pointerup", (e) => {
      if (this._dragNode) this._onNodeDragEnd();
      if (this._wireDrag) this._onWireDragEnd(e);
    });

    window.addEventListener("pointerdown", (e) => {
      if (this._wireDeleteState && !this._wireDeleteBtn.contains(e.target)) {
        this._closeWireDeleteButton();
      }
    });

    this.viewport.onChange(() => {
      if (this._wireDeleteState) {
        this._repositionWireDeleteButton();
      }
    });

    window.addEventListener("resize", () => {
      if (this._wireDeleteState) {
        this.viewport.invalidateStageRect();
        this._repositionWireDeleteButton();
      }
    });

    // Delete selected node or wire via Delete / Backspace, or dismiss wire delete button on Escape
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this._wireDeleteState) {
        this._closeWireDeleteButton();
        return;
      }
      if (this.store.locked) return;
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      const sel = this.store.selected;
      if (!sel) return;
      e.preventDefault();
      if (sel.kind === "node") this.store.removeNode(sel.id);
      if (sel.kind === "edge") this.store.removeEdge(sel.id);
    });
  }

  /* ---------------- Node Rendering & Drag ---------------- */

  _mountNode(node) {
    const schema = this.store.getSchema(node.type);
    if (!schema) return;

    const el = document.createElement("div");
    el.className = "mf-node";
    if (schema.view_kind) {
      el.classList.add("mf-node-view");
      el.dataset.viewKind = schema.view_kind;
    }
    el.dataset.nodeId = node.id;
    el.dataset.status = node.status;
    el.style.transform = `translate3d(${node.x}px, ${node.y}px, 0)`;

    // Header
    const header = document.createElement("div");
    header.className = "mf-node-header";
    header.innerHTML = `
      <div class="mf-node-title-wrap">
        <span class="mf-status-dot"></span>
        <span class="mf-node-title"></span>
      </div>
      <div class="mf-node-header-right">
        <span class="mf-node-meta"></span>
        <button type="button" class="icon-btn mf-node-menu-trigger" title="Node Actions (Run / Settings / Delete)" aria-label="Node Actions">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="2"></circle>
            <circle cx="12" cy="12" r="2"></circle>
            <circle cx="19" cy="12" r="2"></circle>
          </svg>
        </button>
      </div>
    `;
    header.querySelector(".mf-node-title").textContent = schema.type_name;

    const menuTrigger = header.querySelector(".mf-node-menu-trigger");
    menuTrigger.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
    });
    menuTrigger.addEventListener("dblclick", (e) => {
      e.stopPropagation();
    });
    menuTrigger.addEventListener("click", (e) => {
      e.stopPropagation();
      this._closeWireDeleteButton();
      this.store.emit("node:menu:toggle", { nodeId: node.id, event: e });
    });

    header.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      this.store.select({ kind: "node", id: node.id });
      if (this.store.locked) return;

      this.viewport.invalidateStageRect();
      const worldStart = this.viewport.clientToWorld(e.clientX, e.clientY);
      this._dragNode = {
        id: node.id,
        offsetX: worldStart.x - node.x,
        offsetY: worldStart.y - node.y,
        clientX: e.clientX,
        clientY: e.clientY,
      };
    });

    el.addEventListener("pointerdown", (e) => {
      if (e.button === 0) {
        this.store.select({ kind: "node", id: node.id });
      }
    });

    el.addEventListener("contextmenu", (e) => {
      if (e.target.closest('input:not([type="checkbox"]), textarea, select')) return;
      e.preventDefault();
      e.stopPropagation();
      this.store.select({ kind: "node", id: node.id });
      this.store.emit("node:contextmenu", { nodeId: node.id, event: e });
    });

    el.addEventListener("dblclick", (e) => {
      if (this._wireDrag) return;
      const targetEl = e.target?.closest ? e.target : e.target?.parentElement;
      if (
        targetEl?.closest(
          "input, textarea, select, button, a, label, .mf-socket, .mf-node-output"
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      this.store.select({ kind: "node", id: node.id });
      this.store.emit("node:dblclick", { nodeId: node.id, event: e });
      this.onOpenNodeSettings(node.id);
    });

    // Body: left input ports, right output ports
    this._socketEls.set(node.id, { inputs: new Map(), outputs: new Map() });
    this._nodeLayouts.set(node.id, {
      width: 256,
      height: 140,
      dirty: true,
      inputs: new Map(),
      outputs: new Map(),
    });

    const body = document.createElement("div");
    body.className = "mf-node-body";

    const inCol = document.createElement("div");
    inCol.className = "mf-ports-col mf-ports-in";
    for (const port of schema.inputs) {
      inCol.appendChild(this._createInputPortRow(node, port));
    }

    const outCol = document.createElement("div");
    outCol.className = "mf-ports-col mf-ports-out";
    for (const port of schema.outputs) {
      outCol.appendChild(this._createOutputPortRow(node, port));
    }

    body.append(inCol, outCol);

    const outputPanel = document.createElement("div");
    outputPanel.className = "mf-node-output hidden";
    outputPanel.innerHTML = `
      <div class="mf-node-output-bar">
        <div class="mf-node-output-meta">
          <span class="mf-view-badge"></span>
          <span class="mf-view-summary"></span>
        </div>
        <div class="mf-node-output-actions">
          <button type="button" class="icon-btn mf-view-btn toggle-raw hidden" title="Toggle Source View" aria-label="Toggle Source View" aria-pressed="false">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="16 18 22 12 16 6"></polyline>
              <polyline points="8 6 2 12 8 18"></polyline>
            </svg>
          </button>
          <button type="button" class="icon-btn mf-view-btn copy" title="Copy Output" aria-label="Copy Output">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
          </button>
          <button type="button" class="icon-btn mf-view-btn expand" title="Expand Output" aria-label="Expand Output">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="15 3 21 3 21 9"></polyline>
              <polyline points="9 21 3 21 3 15"></polyline>
              <line x1="21" y1="3" x2="14" y2="10"></line>
              <line x1="3" y1="21" x2="10" y2="14"></line>
            </svg>
          </button>
        </div>
      </div>
      <div class="mf-node-output-scroll"></div>
    `;
    outputPanel.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this._closeWireDeleteButton();
    });
    outputPanel.addEventListener("contextmenu", (e) => e.stopPropagation());
    outputPanel.querySelector(".mf-view-btn.toggle-raw").addEventListener("click", (e) => {
      e.stopPropagation();
      const cur = this.store.nodes.get(node.id);
      if (!cur?.viewData) return;
      this.store.setNodeViewRaw(node.id, !cur.viewRaw);
    });
    outputPanel.querySelector(".mf-view-btn.copy").addEventListener("click", (e) => {
      e.stopPropagation();
      const cur = this.store.nodes.get(node.id);
      if (!cur?.viewData?.payload) return;
      const renderer = getRenderer(cur.viewData.kind);
      const text = renderer.getCopyText(cur.viewData.payload);
      copyTextSafe(text, {
        onSuccess: () => this.onNotify("Copied output to clipboard"),
        onError: () => this.onNotify("Clipboard copy failed", "error"),
      });
    });
    outputPanel.querySelector(".mf-view-btn.expand").addEventListener("click", (e) => {
      e.stopPropagation();
      this.onOpenOutputViewer(node.id);
    });

    const errStrip = document.createElement("div");
    errStrip.className = "mf-node-error-strip hidden";

    el.append(header, body, outputPanel, errStrip);
    this.nodeLayerEl.appendChild(el);
    this.nodeEls.set(node.id, el);
    if (node.viewData) {
      this._syncNodeView(node);
    }
  }

  _createInputPortRow(node, port) {
    const row = document.createElement("div");
    row.className = "mf-port-row in";
    row.dataset.portName = port.name;
    row.dataset.direction = "input";

    const socket = document.createElement("span");
    socket.className = "mf-socket";
    socket.dataset.nodeId = node.id;
    socket.dataset.portName = port.name;
    socket.dataset.direction = "input";
    socket.dataset.typeKind = port.type_kind;
    socket.title = `${port.label}: ${port.type_label}`;
    this._socketEls.get(node.id)?.inputs.set(port.name, socket);

    // Dragging an already-wired input port detaches and smoothly rewires it
    socket.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      this._closeWireDeleteButton();
      if (this.store.locked) return;
      const incoming = this.store.getIncomingEdge(node.id, port.name);
      if (!incoming) return;
      const { source, source_port } = incoming;
      this.store.removeEdge(incoming.id);
      this._beginWireDrag(source, source_port, e.clientX, e.clientY);
    });

    const content = document.createElement("div");
    content.className = "mf-port-content";

    const labelRow = document.createElement("div");
    labelRow.className = "mf-port-label-row";
    const nameSpan = document.createElement("span");
    nameSpan.className = "mf-port-name";
    nameSpan.textContent = port.label;
    const typeSpan = document.createElement("span");
    typeSpan.className = "mf-port-type";
    typeSpan.textContent = port.type_label;
    labelRow.append(nameSpan, typeSpan);

    const wiredBadge = document.createElement("span");
    wiredBadge.className = "mf-port-wired-badge";
    wiredBadge.textContent = "connected";

    const inputWrap = document.createElement("div");
    inputWrap.className = "mf-port-input-wrap";
    inputWrap.appendChild(this._createInlineInput(node, port));

    content.append(labelRow, wiredBadge, inputWrap);
    row.append(socket, content);
    return row;
  }

  _createInlineInput(node, port) {
    const val = node.values[port.name];

    if (port.type_kind === "bool") {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "mf-port-checkbox";
      cb.checked = typeof val === "string"
        ? ["true", "1", "yes"].includes(val.trim().toLowerCase())
        : Boolean(val);
      cb.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        this._closeWireDeleteButton();
      });
      cb.addEventListener("change", () => this.store.setNodeValue(node.id, port.name, cb.checked));
      return cb;
    }

    const input = document.createElement("input");
    input.className = "mf-port-input";
    input.type = port.type_kind === "int" || port.type_kind === "float" ? "number" : "text";
    if (port.type_kind === "float") input.step = "any";
    input.value = val !== null && val !== undefined ? String(val) : "";
    input.placeholder = port.type_kind === "list"
      ? "[...]"
      : port.type_kind === "dict"
        ? "{...}"
        : port.required
          ? "required"
          : String(port.default ?? "");

    input.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this._closeWireDeleteButton();
    });
    input.addEventListener("input", () => {
      this.store.setNodeValue(node.id, port.name, input.value);
    });
    return input;
  }

  _createOutputPortRow(node, port) {
    const row = document.createElement("div");
    row.className = "mf-port-row out";
    row.dataset.portName = port.name;
    row.dataset.direction = "output";

    const content = document.createElement("div");
    content.className = "mf-port-content";
    const labelRow = document.createElement("div");
    labelRow.className = "mf-port-label-row";

    const typeSpan = document.createElement("span");
    typeSpan.className = "mf-port-type";
    typeSpan.textContent = port.type_label;
    const nameSpan = document.createElement("span");
    nameSpan.className = "mf-port-name";
    nameSpan.textContent = port.label;
    labelRow.append(typeSpan, nameSpan);
    content.appendChild(labelRow);

    const socket = document.createElement("span");
    socket.className = "mf-socket";
    socket.dataset.nodeId = node.id;
    socket.dataset.portName = port.name;
    socket.dataset.direction = "output";
    socket.dataset.typeKind = port.type_kind;
    socket.title = `${port.label}: ${port.type_label}`;
    this._socketEls.get(node.id)?.outputs.set(port.name, socket);

    socket.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      this._closeWireDeleteButton();
      if (this.store.locked) return;
      this._beginWireDrag(node.id, port.name, e.clientX, e.clientY);
    });

    row.append(content, socket);
    return row;
  }

  _unmountNode(nodeId) {
    const el = this.nodeEls.get(nodeId);
    if (el) el.remove();
    this.nodeEls.delete(nodeId);
    this._socketEls.delete(nodeId);
    this._nodeLayouts.delete(nodeId);
    this._pendingEdgeNodes.delete(nodeId);
  }

  _onNodeDragMove(e) {
    this._dragNode.clientX = e.clientX;
    this._dragNode.clientY = e.clientY;
    if (this._nodeDragRaf) return;
    this._nodeDragRaf = requestAnimationFrame(() => this._applyNodeDragFrame());
  }

  _applyNodeDragFrame() {
    this._nodeDragRaf = null;
    const drag = this._dragNode;
    if (!drag) return;

    const worldPt = this.viewport.clientToWorld(drag.clientX, drag.clientY);
    const nx = worldPt.x - drag.offsetX;
    const ny = worldPt.y - drag.offsetY;

    this.store.moveNode(drag.id, nx, ny);
    const el = this.nodeEls.get(drag.id);
    if (el) el.style.transform = `translate3d(${Math.round(nx)}px, ${Math.round(ny)}px, 0)`;
    this._refreshEdgesForNode(drag.id);
  }

  _onNodeDragEnd() {
    if (this._nodeDragRaf) {
      cancelAnimationFrame(this._nodeDragRaf);
      this._applyNodeDragFrame();
    }
    this._dragNode = null;
  }

  _syncNodeStatus(node) {
    const el = this.nodeEls.get(node.id);
    if (!el) return;
    el.dataset.status = node.status;

    const meta = el.querySelector(".mf-node-meta");
    if (meta) {
      meta.textContent = node.durationMs !== null ? `${node.durationMs}ms` : "";
    }

    const errStrip = el.querySelector(".mf-node-error-strip");
    let layoutChanged = false;
    if (errStrip) {
      const wasHidden = errStrip.classList.contains("hidden");
      const prevText = errStrip.textContent;
      if (node.error) {
        errStrip.textContent = node.error;
        errStrip.classList.remove("hidden");
        layoutChanged = wasHidden || prevText !== node.error;
      } else {
        errStrip.textContent = "";
        errStrip.classList.add("hidden");
        layoutChanged = !wasHidden;
      }
    }
    const outputEl = el.querySelector(".mf-node-output");
    if (outputEl && node.viewData === null && !outputEl.classList.contains("hidden")) {
      const scrollEl = outputEl.querySelector(".mf-node-output-scroll");
      if (scrollEl) scrollEl.textContent = "";
      outputEl.classList.add("hidden");
      layoutChanged = true;
    }
    if (layoutChanged) {
      this._invalidateNodeLayout(node.id);
      this._scheduleEdgeRefresh(node.id);
    }
  }

  _syncNodeView(node) {
    const el = this.nodeEls.get(node.id);
    if (!el) return;
    const outputEl = el.querySelector(".mf-node-output");
    if (!outputEl) return;

    const scrollEl = outputEl.querySelector(".mf-node-output-scroll");
    if (!node.viewData || !node.viewData.payload) {
      if (!outputEl.classList.contains("hidden")) {
        if (scrollEl) scrollEl.textContent = "";
        outputEl.classList.add("hidden");
        this._invalidateNodeLayout(node.id);
        this._scheduleEdgeRefresh(node.id);
      }
      return;
    }

    const renderer = getRenderer(node.viewData.kind);
    const canToggleRaw = renderer.supportsRawToggle();
    const isRaw = canToggleRaw && Boolean(node.viewRaw);
    const toggleBtn = outputEl.querySelector(".mf-view-btn.toggle-raw");
    if (toggleBtn) {
      const labels = typeof renderer.getModeLabels === "function"
        ? renderer.getModeLabels()
        : { rendered: "Rendered", raw: "Raw" };
      toggleBtn.classList.toggle("hidden", !canToggleRaw);
      toggleBtn.classList.toggle("active", isRaw);
      toggleBtn.setAttribute("aria-pressed", String(isRaw));
      toggleBtn.title = isRaw ? `Show ${labels.rendered}` : `Show ${labels.raw}`;
    }
    const badgeEl = outputEl.querySelector(".mf-view-badge");
    const summaryEl = outputEl.querySelector(".mf-view-summary");
    if (badgeEl) {
      badgeEl.textContent = renderer.getBadge(node.viewData.payload);
      badgeEl.dataset.viewKind = node.viewData.kind;
    }
    if (summaryEl) {
      summaryEl.textContent = renderer.getSummary(node.viewData.payload);
    }
    if (scrollEl) {
      renderer.render(scrollEl, node.viewData.payload, { mode: "inline", raw: isRaw });
    }
    outputEl.classList.remove("hidden");
    this._invalidateNodeLayout(node.id);
    this._scheduleEdgeRefresh(node.id);
  }

  _syncNodeInputs(node) {
    const el = this.nodeEls.get(node.id);
    const schema = this.store.getSchema(node.type);
    if (!el || !schema) return;

    for (const port of schema.inputs) {
      const row = el.querySelector(`.mf-port-row.in[data-port-name="${CSS.escape(port.name)}"]`);
      if (!row) continue;
      const val = node.values[port.name];
      if (port.type_kind === "bool") {
        const cb = row.querySelector(".mf-port-checkbox");
        if (cb) {
          cb.checked = typeof val === "string"
            ? ["true", "1", "yes"].includes(val.trim().toLowerCase())
            : Boolean(val);
        }
      } else {
        const input = row.querySelector(".mf-port-input");
        if (input) {
          input.value = val !== null && val !== undefined ? String(val) : "";
        }
      }
    }
  }

  _setPortWiredState(nodeId, portName, isWired) {
    const el = this.nodeEls.get(nodeId);
    if (!el) return;
    const row = el.querySelector(`.mf-port-row.in[data-port-name="${CSS.escape(portName)}"]`);
    if (row) {
      row.classList.toggle("wired", isWired);
      this._invalidateNodeLayout(nodeId);
    }
  }

  _syncSelection(sel) {
    for (const [id, el] of this.nodeEls.entries()) {
      el.classList.toggle("selected", sel?.kind === "node" && sel.id === id);
    }
    for (const [id, item] of this.edgeEls.entries()) {
      item.group.classList.toggle("selected", sel?.kind === "edge" && sel.id === id);
    }
  }

  /* ---------------- Curved Wire Rendering & Dragging ---------------- */

  _findSocket(nodeId, portName, direction) {
    const entry = this._socketEls.get(nodeId);
    if (!entry) return null;
    return (direction === "input" ? entry.inputs : entry.outputs).get(portName) || null;
  }

  _mountEdge(edge, { skipPath = false } = {}) {
    const group = document.createElementNS(SVG_NS, "g");
    group.classList.add("wire-group");
    group.dataset.edgeId = edge.id;

    const hit = document.createElementNS(SVG_NS, "path");
    hit.classList.add("wire-hit");

    const visible = document.createElementNS(SVG_NS, "path");
    visible.classList.add("wire-visible");
    visible.style.stroke = `var(--type-${edge.type_kind}, var(--type-any))`;

    hit.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      e.stopPropagation();
      if (e.button === 0 || (this._wireDeleteState && this._wireDeleteState.edgeId !== edge.id)) {
        this._closeWireDeleteButton();
      }
      this.store.select({ kind: "edge", id: edge.id });
    });

    hit.addEventListener("click", (e) => {
      e.stopPropagation();
      this.store.select({ kind: "edge", id: edge.id });
    });

    group.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.store.select({ kind: "edge", id: edge.id });
      this._openWireDeleteButton(edge.id, e.clientX, e.clientY);
    });

    group.append(hit, visible);
    this.wireEdgesEl.appendChild(group);
    this.edgeEls.set(edge.id, { group, hit, visible });
    if (!this._inBatch && !skipPath) {
      this._updateEdgePath(edge);
    }
  }

  _unmountEdge(edgeId) {
    const entry = this.edgeEls.get(edgeId);
    if (entry) entry.group.remove();
    this.edgeEls.delete(edgeId);
  }

  _updateEdgePath(edge) {
    const entry = this.edgeEls.get(edge.id);
    if (!entry) return;
    const p1 = this._getPortWorldPoint(edge.source, edge.source_port, "output");
    const p2 = this._getPortWorldPoint(edge.target, edge.target_port, "input");
    if (!p1 || !p2) return;

    const d = buildBezierPath(p1.x, p1.y, p2.x, p2.y);
    entry.hit.setAttribute("d", d);
    entry.visible.setAttribute("d", d);
  }

  _scheduleEdgeRefresh(nodeId) {
    this._pendingEdgeNodes.add(nodeId);
    if (this._edgeFlushRaf) return;
    this._edgeFlushRaf = requestAnimationFrame(() => this._flushPendingEdges());
  }

  _flushPendingEdges() {
    this._edgeFlushRaf = null;
    if (this._pendingEdgeNodes.size === 0) return;

    const nodeIds = Array.from(this._pendingEdgeNodes);
    this._pendingEdgeNodes.clear();

    const edgesToUpdate = new Set();
    const nodesToMeasure = new Set(nodeIds);
    for (const nodeId of nodeIds) {
      for (const edge of this.store.getEdgesForNode(nodeId)) {
        edgesToUpdate.add(edge);
        nodesToMeasure.add(edge.source);
        nodesToMeasure.add(edge.target);
      }
    }

    // Read pass: measure dirty layouts once
    for (const nid of nodesToMeasure) {
      this._ensureNodeLayout(nid);
    }
    // Write pass: update affected SVG paths once
    for (const edge of edgesToUpdate) {
      this._updateEdgePath(edge);
    }
  }

  _refreshEdgesForNode(nodeId) {
    for (const edge of this.store.getEdgesForNode(nodeId)) {
      this._updateEdgePath(edge);
    }
  }

  _batchUpdateAllEdges() {
    for (const nodeId of this.nodeEls.keys()) {
      this._ensureNodeLayout(nodeId);
    }
    for (const edge of this.store.edges.values()) {
      this._updateEdgePath(edge);
    }
  }

  refreshAllEdges() {
    this.invalidateAllLayouts();
    this._batchUpdateAllEdges();
  }

  _buildWireTargetCache(excludeNodeId) {
    const targets = [];
    for (const [nodeId, sockets] of this._socketEls.entries()) {
      if (nodeId === excludeNodeId) continue;
      const node = this.store.nodes.get(nodeId);
      const layout = this._ensureNodeLayout(nodeId);
      if (!node || !layout) continue;

      for (const [portName, socketEl] of sockets.inputs.entries()) {
        const off = layout.inputs.get(portName);
        if (!off) continue;
        targets.push({
          socketEl,
          nodeId,
          portName,
          worldX: node.x + off.dx,
          worldY: node.y + off.dy,
        });
      }
    }
    return targets;
  }

  _beginWireDrag(sourceId, sourcePort, clientX, clientY) {
    this._closeWireDeleteButton();
    this.viewport.invalidateStageRect();
    const srcSock = this._findSocket(sourceId, sourcePort, "output");
    const startWorld = this._getPortWorldPoint(sourceId, sourcePort, "output");
    if (!srcSock || !startWorld) return;
    const typeKind = srcSock.dataset.typeKind || "any";

    this._wireTargetCache = this._buildWireTargetCache(sourceId);
    this._wireDrag = {
      sourceId,
      sourcePort,
      startWorld,
      snapTarget: null,
      clientX,
      clientY,
    };

    this.wirePreviewEl.style.stroke = `var(--type-${typeKind}, var(--accent))`;
    this.wirePreviewEl.classList.remove("hidden");
    this._updateWirePreview(clientX, clientY);
  }

  _onWireDragMove(e) {
    this._wireDrag.clientX = e.clientX;
    this._wireDrag.clientY = e.clientY;
    if (this._wireDragRaf) return;
    this._wireDragRaf = requestAnimationFrame(() => {
      this._wireDragRaf = null;
      if (this._wireDrag) {
        this._updateWirePreview(this._wireDrag.clientX, this._wireDrag.clientY);
      }
    });
  }

  _updateWirePreview(clientX, clientY) {
    const drag = this._wireDrag;
    if (!drag) return;

    // Clear previous magnetic highlight
    if (drag.snapTarget?.socketEl) {
      drag.snapTarget.socketEl.classList.remove("snap-target");
      drag.snapTarget = null;
    }

    const nearest = this._findNearestInputSocket(clientX, clientY);
    let endWorld = this.viewport.clientToWorld(clientX, clientY);

    if (nearest) {
      const check = this.store.canConnect(
        drag.sourceId,
        drag.sourcePort,
        nearest.nodeId,
        nearest.portName
      );
      if (check.ok) {
        nearest.socketEl.classList.add("snap-target");
        drag.snapTarget = nearest;
        endWorld = { x: nearest.worldX, y: nearest.worldY };
      }
    }

    const d = buildBezierPath(drag.startWorld.x, drag.startWorld.y, endWorld.x, endWorld.y);
    this.wirePreviewEl.setAttribute("d", d);
  }

  _onWireDragEnd(e) {
    const hadPendingMove = Boolean(this._wireDragRaf);
    if (this._wireDragRaf) {
      cancelAnimationFrame(this._wireDragRaf);
      this._wireDragRaf = null;
    }
    if (hadPendingMove || e.clientX !== this._wireDrag.clientX || e.clientY !== this._wireDrag.clientY) {
      this._updateWirePreview(e.clientX, e.clientY);
    }

    const drag = this._wireDrag;
    this._wireDrag = null;
    this.wirePreviewEl.classList.add("hidden");
    this.wirePreviewEl.setAttribute("d", "");

    if (drag.snapTarget) {
      drag.snapTarget.socketEl.classList.remove("snap-target");
      this._wireTargetCache = null;
      this.store.addEdge(
        drag.sourceId,
        drag.sourcePort,
        drag.snapTarget.nodeId,
        drag.snapTarget.portName
      );
      return;
    }

    // If dropped near an incompatible/cyclic input port, pulse red and notify
    const hovered = this._findNearestInputSocket(e.clientX, e.clientY);
    this._wireTargetCache = null;
    if (hovered) {
      const check = this.store.canConnect(
        drag.sourceId,
        drag.sourcePort,
        hovered.nodeId,
        hovered.portName
      );
      if (!check.ok) {
        hovered.socketEl.classList.add("port-reject");
        setTimeout(() => hovered.socketEl.classList.remove("port-reject"), 420);
        this.onNotify(check.reason, "error");
      }
    }
  }

  _findNearestInputSocket(clientX, clientY) {
    const targets = this._wireTargetCache;
    if (!targets || targets.length === 0) return null;

    const stageRect = this.viewport.getStageRect();
    const sx = clientX - stageRect.left;
    const sy = clientY - stageRect.top;
    const vp = this.viewport;

    const maxSq = SNAP_RADIUS_PX * SNAP_RADIUS_PX;
    let best = null;
    let bestDistSq = maxSq;

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const cx = t.worldX * vp.scale + vp.x;
      const cy = t.worldY * vp.scale + vp.y;
      const dSq = distanceSq(sx, sy, cx, cy);
      if (dSq <= bestDistSq) {
        bestDistSq = dSq;
        best = t;
      }
    }
    return best;
  }

  _createWireDeleteButton() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mf-wire-delete-btn hidden";
    btn.title = "Delete Connection";
    btn.setAttribute("aria-label", "Delete Connection");
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="3 6 5 6 21 6"></polyline>
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
        <path d="M10 11v6"></path>
        <path d="M14 11v6"></path>
        <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
      </svg>
    `;
    btn.addEventListener("pointerdown", (e) => e.stopPropagation());
    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const edgeId = this._wireDeleteState?.edgeId;
      if (!edgeId) return;
      if (this.store.locked) {
        this.onNotify("Unlock canvas to delete connections.", "error");
        return;
      }
      this._closeWireDeleteButton();
      this.store.removeEdge(edgeId);
    });
    return btn;
  }

  _openWireDeleteButton(edgeId, clientX, clientY) {
    if (!this.store.edges.has(edgeId)) {
      this._closeWireDeleteButton();
      return;
    }
    this.viewport.invalidateStageRect();
    const worldPt = this.viewport.clientToWorld(clientX, clientY);
    this._wireDeleteState = { edgeId, worldX: worldPt.x, worldY: worldPt.y };
    this._syncWireDeleteButtonState();
    this._wireDeleteBtn.classList.remove("hidden");
    this._repositionWireDeleteButton();
  }

  _closeWireDeleteButton() {
    if (!this._wireDeleteState && this._wireDeleteBtn.classList.contains("hidden")) {
      return;
    }
    this._wireDeleteState = null;
    this._wireDeleteBtn.classList.add("hidden");
    this._wireDeleteBtn.style.visibility = "";
  }

  _syncWireDeleteButtonState() {
    const locked = this.store.locked;
    this._wireDeleteBtn.disabled = locked;
    this._wireDeleteBtn.title = locked
      ? "Unlock canvas to delete connection"
      : "Delete Connection";
  }

  _repositionWireDeleteButton() {
    const state = this._wireDeleteState;
    if (!state) return;

    const stageRect = this.viewport.getStageRect();
    const stageW = stageRect.width;
    const stageH = stageRect.height;
    const sx = state.worldX * this.viewport.scale + this.viewport.x;
    const sy = state.worldY * this.viewport.scale + this.viewport.y;
    const size = WIRE_DELETE_BTN_SIZE;
    const half = size / 2;

    if (sx < -half || sx > stageW + half || sy < -half || sy > stageH + half) {
      this._wireDeleteBtn.style.visibility = "hidden";
      return;
    }
    this._wireDeleteBtn.style.visibility = "visible";

    const pad = 4;
    const left = Math.max(pad, Math.min(stageW - size - pad, sx - half));
    const top = Math.max(pad, Math.min(stageH - size - pad, sy - half));
    this._wireDeleteBtn.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }
}

