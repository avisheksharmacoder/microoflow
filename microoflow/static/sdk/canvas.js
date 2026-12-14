import {
  buildNodeCardElement,
  syncNodeInputsDom,
  syncNodeStatusDom,
  syncNodeViewDom,
} from "./canvas_node_view.js";
import {
  computeWireDeletePosition,
  createEdgeSvgGroup,
  createWireDeleteButtonElement,
  findNearestWireTarget,
} from "./canvas_wires.js";
import { buildBezierPath } from "./geometry.js";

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
    this._nodeRefs = new Map(); // nodeId -> cached DOM element references

    this._dragNode = null;
    this._wireDrag = null;
    this._wireTargetCache = null;
    this._nodeDragRaf = null;
    this._wireDragRaf = null;
    this._edgeFlushRaf = null;
    this._pendingEdgeNodes = new Set();
    this._inBatch = false;
    this._batchNodeFrag = null;
    this._batchEdgeFrag = null;
    this._wireDeleteState = null; // { edgeId, worldX, worldY }
    this._wireDeleteBtn = createWireDeleteButtonElement({
      onDeleteClick: (e) => {
        e.stopPropagation();
        const edgeId = this._wireDeleteState?.edgeId;
        if (!edgeId) return;
        if (this.store.locked) {
          this.onNotify("Unlock canvas to delete connections.", "error");
          return;
        }
        this._closeWireDeleteButton();
        this.store.removeEdge(edgeId);
      },
    });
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
      this._batchNodeFrag = document.createDocumentFragment();
      this._batchEdgeFrag = document.createDocumentFragment();
    });

    this.store.on("graph:batch:end", () => {
      this._flushBatchFragments();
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
      this.nodeLayerEl.textContent = "";
      this.wireEdgesEl.textContent = "";
      this.nodeEls.clear();
      this.edgeEls.clear();
      this._socketEls.clear();
      this._nodeLayouts.clear();
      this._nodeRefs.clear();
      if (this._inBatch) {
        this._batchNodeFrag = document.createDocumentFragment();
        this._batchEdgeFrag = document.createDocumentFragment();
      } else {
        this._batchNodeFrag = null;
        this._batchEdgeFrag = null;
      }
    });

    this.store.on("graph:sync", () => this._syncGraphDOM());
  }

  _flushBatchFragments() {
    if (this._batchNodeFrag) {
      if (this._batchNodeFrag.hasChildNodes()) {
        this.nodeLayerEl.appendChild(this._batchNodeFrag);
      }
      this._batchNodeFrag = null;
    }
    if (this._batchEdgeFrag) {
      if (this._batchEdgeFrag.hasChildNodes()) {
        this.wireEdgesEl.appendChild(this._batchEdgeFrag);
      }
      this._batchEdgeFrag = null;
    }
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

    this.nodeLayerEl.textContent = "";
    this.wireEdgesEl.textContent = "";
    this.nodeEls.clear();
    this.edgeEls.clear();
    this._socketEls.clear();
    this._nodeLayouts.clear();
    this._nodeRefs.clear();
    this._batchNodeFrag = null;
    this._batchEdgeFrag = null;

    const nodeFrag = document.createDocumentFragment();
    const edgeFrag = document.createDocumentFragment();
    for (const node of this.store.nodes.values()) {
      this._mountNode(node, nodeFrag);
    }
    for (const edge of this.store.edges.values()) {
      this._setPortWiredState(edge.target, edge.target_port, true);
      this._mountEdge(edge, { skipPath: true, targetParent: edgeFrag });
    }
    if (nodeFrag.hasChildNodes()) this.nodeLayerEl.appendChild(nodeFrag);
    if (edgeFrag.hasChildNodes()) this.wireEdgesEl.appendChild(edgeFrag);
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

    window.addEventListener("pointercancel", (e) => {
      if (this._dragNode) this._onNodeDragEnd();
      if (this._wireDrag) this._onWireDragEnd(e);
    });

    window.addEventListener("blur", () => {
      if (this._dragNode) this._onNodeDragEnd();
      if (this._wireDrag) {
        this._onWireDragEnd({
          clientX: this._wireDrag.clientX,
          clientY: this._wireDrag.clientY,
        });
      }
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

  _mountNode(node, targetParent = null) {
    const schema = this.store.getSchema(node.type);
    if (!schema) return;

    const socketMap = { inputs: new Map(), outputs: new Map() };
    const refs = {
      metaEl: null,
      errorStripEl: null,
      outputEl: null,
      outputToggleBtn: null,
      outputBadgeEl: null,
      outputSummaryEl: null,
      outputScrollEl: null,
      inputRows: new Map(),
      inputControls: new Map(),
    };
    this._socketEls.set(node.id, socketMap);
    this._nodeRefs.set(node.id, refs);
    this._nodeLayouts.set(node.id, {
      width: 256,
      height: 140,
      dirty: true,
      inputs: new Map(),
      outputs: new Map(),
    });

    const el = buildNodeCardElement(node, schema, {
      store: this.store,
      socketMap,
      refs,
      onNotify: this.onNotify,
      onOpenOutputViewer: this.onOpenOutputViewer,
      onOpenNodeSettings: this.onOpenNodeSettings,
      onCloseWireDelete: () => this._closeWireDeleteButton(),
      onBeginWireDrag: (srcId, srcPort, cx, cy) => this._beginWireDrag(srcId, srcPort, cx, cy),
      isWireDragging: () => Boolean(this._wireDrag),
      onStartNodeDrag: (targetNode, e) => {
        this.viewport.invalidateStageRect();
        const worldStart = this.viewport.clientToWorld(e.clientX, e.clientY);
        this.nodeEls.get(targetNode.id)?.classList.add("dragging");
        this._dragNode = {
          id: targetNode.id,
          offsetX: worldStart.x - targetNode.x,
          offsetY: worldStart.y - targetNode.y,
          clientX: e.clientX,
          clientY: e.clientY,
        };
      },
    });

    const container = targetParent || (this._inBatch && this._batchNodeFrag) || this.nodeLayerEl;
    container.appendChild(el);
    this.nodeEls.set(node.id, el);
    if (node.viewData) {
      this._syncNodeView(node);
    }
  }

  _unmountNode(nodeId) {
    const el = this.nodeEls.get(nodeId);
    if (el) el.remove();
    this.nodeEls.delete(nodeId);
    this._socketEls.delete(nodeId);
    this._nodeLayouts.delete(nodeId);
    this._nodeRefs.delete(nodeId);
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
    const dragId = this._dragNode?.id;
    if (this._nodeDragRaf) {
      cancelAnimationFrame(this._nodeDragRaf);
      this._applyNodeDragFrame();
    }
    if (dragId) {
      this.nodeEls.get(dragId)?.classList.remove("dragging");
    }
    this._dragNode = null;
  }

  _syncNodeStatus(node) {
    const el = this.nodeEls.get(node.id);
    if (!el) return;
    if (syncNodeStatusDom(el, node, this._nodeRefs.get(node.id) || null)) {
      this._invalidateNodeLayout(node.id);
      this._scheduleEdgeRefresh(node.id);
    }
  }

  _syncNodeView(node) {
    const el = this.nodeEls.get(node.id);
    if (!el) return;
    if (syncNodeViewDom(el, node, this._nodeRefs.get(node.id) || null)) {
      this._invalidateNodeLayout(node.id);
      this._scheduleEdgeRefresh(node.id);
    }
  }

  _syncNodeInputs(node) {
    const el = this.nodeEls.get(node.id);
    const schema = this.store.getSchema(node.type);
    if (!el || !schema) return;
    syncNodeInputsDom(el, node, schema, this._nodeRefs.get(node.id) || null);
  }

  _setPortWiredState(nodeId, portName, isWired) {
    const row = this._nodeRefs.get(nodeId)?.inputRows.get(portName)
      || this.nodeEls.get(nodeId)?.querySelector(`.mf-port-row.in[data-port-name="${CSS.escape(portName)}"]`);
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

  _mountEdge(edge, { skipPath = false, targetParent = null } = {}) {
    const edgeEntry = createEdgeSvgGroup(edge, {
      onPointerDownSelect: (e) => {
        if (e.button !== 0 && e.button !== 2) return;
        e.stopPropagation();
        if (e.button === 0 || (this._wireDeleteState && this._wireDeleteState.edgeId !== edge.id)) {
          this._closeWireDeleteButton();
        }
        this.store.select({ kind: "edge", id: edge.id });
      },
      onClickSelect: (e) => {
        e.stopPropagation();
        this.store.select({ kind: "edge", id: edge.id });
      },
      onContextMenu: (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.store.select({ kind: "edge", id: edge.id });
        this._openWireDeleteButton(edge.id, e.clientX, e.clientY);
      },
    });

    const container = targetParent || (this._inBatch && this._batchEdgeFrag) || this.wireEdgesEl;
    container.appendChild(edgeEntry.group);
    this.edgeEls.set(edge.id, edgeEntry);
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

    for (const nid of nodesToMeasure) {
      this._ensureNodeLayout(nid);
    }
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
    const touchedNodes = new Set();
    for (const edge of this.store.edges.values()) {
      touchedNodes.add(edge.source);
      touchedNodes.add(edge.target);
    }
    for (const nodeId of touchedNodes) {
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
    return findNearestWireTarget(this._wireTargetCache, this.viewport, clientX, clientY);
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

    const pos = computeWireDeletePosition(state, this.viewport);
    if (!pos.visible) {
      this._wireDeleteBtn.style.visibility = "hidden";
      return;
    }
    this._wireDeleteBtn.style.visibility = "visible";
    this._wireDeleteBtn.style.transform = pos.transform;
  }
}
