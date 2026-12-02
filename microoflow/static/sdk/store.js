/**
 * Reactive in-memory graph store for Microoflow Canvas SDK.
 */
export function areTypesCompatible(srcKind, dstKind) {
  if (srcKind === "any" || dstKind === "any") return true;
  if (srcKind === dstKind) return true;
  if (srcKind === "int" && dstKind === "float") return true;
  return false;
}

function _getOrCreateBucket(map, key, Factory) {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = new Factory();
    map.set(key, bucket);
  }
  return bucket;
}

function _deleteFromSetBucket(map, key, value) {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) map.delete(key);
}

export class GraphStore {
  constructor() {
    this.schemas = new Map(); // type_name -> NodeSchema
    this.nodes = new Map();   // node_id -> NodeState
    this.edges = new Map();   // edge_id -> EdgeState
    this.selected = null;     // { kind: "node" | "edge", id: string } | null
    this.locked = false;
    this.running = false;
    this.activeRunId = null;
    this.stats = { passed: 0, failed: 0 };
    this._listeners = new Map();
    this._nodeSeq = 1;
    this._edgeSeq = 1;
    this._outgoingByNode = new Map(); // sourceId -> Set<Edge>
    this._incomingByNode = new Map(); // targetId -> Set<Edge>
    this._incomingByPort = new Map(); // targetId -> Map<targetPort, Edge>
  }

  _indexEdge(edge) {
    _getOrCreateBucket(this._outgoingByNode, edge.source, Set).add(edge);
    _getOrCreateBucket(this._incomingByNode, edge.target, Set).add(edge);
    _getOrCreateBucket(this._incomingByPort, edge.target, Map).set(edge.target_port, edge);
  }

  _unindexEdge(edge) {
    _deleteFromSetBucket(this._outgoingByNode, edge.source, edge);
    _deleteFromSetBucket(this._incomingByNode, edge.target, edge);

    const portMap = this._incomingByPort.get(edge.target);
    if (portMap) {
      if (portMap.get(edge.target_port) === edge) {
        portMap.delete(edge.target_port);
      }
      if (portMap.size === 0) this._incomingByPort.delete(edge.target);
    }
  }

  _clearEdgeIndexes() {
    this._outgoingByNode.clear();
    this._incomingByNode.clear();
    this._incomingByPort.clear();
  }

  _deleteEdgeRecord(edge) {
    this.edges.delete(edge.id);
    this._unindexEdge(edge);
    if (this.selected?.kind === "edge" && this.selected.id === edge.id) {
      this.selected = null;
    }
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this._listeners.get(event)?.delete(fn);
  }

  emit(event, detail) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const fn of set) fn(detail);
  }

  setSchemas(schemaList) {
    this.schemas.clear();
    for (const spec of schemaList) {
      this.schemas.set(spec.type_name, spec);
    }
    this.emit("schemas:loaded", schemaList);
  }

  syncSchemas(schemaList) {
    this.schemas.clear();
    for (const spec of schemaList) {
      this.schemas.set(spec.type_name, spec);
    }
    this.emit("schemas:loaded", schemaList);

    let removedNodes = 0;
    let removedEdges = 0;

    for (const node of Array.from(this.nodes.values())) {
      const schema = this.schemas.get(node.type);
      if (!schema) {
        for (const edge of this.getEdgesForNode(node.id)) {
          this._deleteEdgeRecord(edge);
          removedEdges++;
        }
        this.nodes.delete(node.id);
        if (this.selected?.kind === "node" && this.selected.id === node.id) {
          this.selected = null;
        }
        removedNodes++;
        continue;
      }

      const nextValues = {};
      for (const inp of schema.inputs) {
        if (Object.prototype.hasOwnProperty.call(node.values, inp.name)) {
          const existingVal = node.values[inp.name];
          if (inp.type_kind === "bool") {
            nextValues[inp.name] = typeof existingVal === "string"
              ? ["true", "1", "yes"].includes(existingVal.trim().toLowerCase())
              : Boolean(existingVal);
          } else {
            nextValues[inp.name] = existingVal !== null && typeof existingVal === "object"
              ? JSON.stringify(existingVal)
              : existingVal;
          }
        } else if (inp.has_default && inp.default !== undefined) {
          if (inp.default === null) {
            nextValues[inp.name] = null;
          } else {
            nextValues[inp.name] = typeof inp.default === "object"
              ? JSON.stringify(inp.default)
              : inp.default;
          }
        } else if (inp.type_kind === "bool") {
          nextValues[inp.name] = false;
        } else {
          nextValues[inp.name] = "";
        }
      }

      node.values = nextValues;
      node.status = "idle";
      node.durationMs = null;
      node.error = null;
      node.viewData = null;
      node.viewRaw = false;
    }

    for (const edge of Array.from(this.edges.values())) {
      const srcNode = this.nodes.get(edge.source);
      const dstNode = this.nodes.get(edge.target);
      const srcSpec = srcNode ? this.schemas.get(srcNode.type) : null;
      const dstSpec = dstNode ? this.schemas.get(dstNode.type) : null;
      const outPort = srcSpec?.outputs.find((p) => p.name === edge.source_port);
      const inPort = dstSpec?.inputs.find((p) => p.name === edge.target_port);

      if (!outPort || !inPort || !areTypesCompatible(outPort.type_kind, inPort.type_kind)) {
        this._deleteEdgeRecord(edge);
        removedEdges++;
      } else {
        edge.type_kind = outPort.type_kind;
      }
    }

    this.setStats(0, 0);
    this.emit("selection:change", this.selected);
    this.emit("graph:sync", { removedNodes, removedEdges });
    return { removedNodes, removedEdges };
  }

  getSchema(typeName) {
    return this.schemas.get(typeName) || null;
  }

  getDefaultValues(typeName) {
    const schema = this.schemas.get(typeName);
    if (!schema) return {};
    const defaults = {};
    for (const inp of schema.inputs) {
      if (inp.has_default && inp.default !== undefined) {
        if (inp.default === null) {
          defaults[inp.name] = null;
        } else {
          defaults[inp.name] = typeof inp.default === "object"
            ? JSON.stringify(inp.default)
            : inp.default;
        }
      } else if (inp.type_kind === "bool") {
        defaults[inp.name] = false;
      } else {
        defaults[inp.name] = "";
      }
    }
    return defaults;
  }

  addNode(typeName, x, y, preset = null) {
    const schema = this.schemas.get(typeName);
    if (!schema) return null;

    let id = preset?.id;
    if (!id) {
      while (this.nodes.has(`n${this._nodeSeq}`)) this._nodeSeq++;
      id = `n${this._nodeSeq++}`;
    }

    const values = this.getDefaultValues(typeName);
    for (const inp of schema.inputs) {
      if (preset?.values && Object.prototype.hasOwnProperty.call(preset.values, inp.name)) {
        const presetVal = preset.values[inp.name];
        values[inp.name] = presetVal !== null && typeof presetVal === "object"
          ? JSON.stringify(presetVal)
          : presetVal;
      }
    }

    const node = {
      id,
      type: typeName,
      x: Math.round(x),
      y: Math.round(y),
      values,
      status: "idle",
      durationMs: null,
      error: null,
      viewData: null,
      viewRaw: false,
    };

    this.nodes.set(id, node);
    this.emit("node:add", node);
    this.emit("graph:change", { reason: "node:add", node });
    return node;
  }

  moveNode(nodeId, x, y) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.x = Math.round(x);
    node.y = Math.round(y);
    this.emit("node:move", node);
  }

  setNodeValue(nodeId, portName, value) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.values[portName] = value;
    this.emit("graph:change", { reason: "node:value", node, portName });
  }

  updateNodeValues(nodeId, nextValues) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.values = { ...node.values, ...nextValues };
    this.emit("node:values", node);
    this.emit("graph:change", { reason: "node:values", node });
  }

  setActiveRunId(runId) {
    this.activeRunId = runId || null;
  }

  setNodeStatus(nodeId, status, { durationMs = null, error = null } = {}) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.status = status;
    node.durationMs = durationMs;
    node.error = error;
    this.emit("node:status", node);
  }

  setNodeViewData(nodeId, viewData) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.viewData = viewData || null;
    this.emit("node:view", node);
  }

  setNodeViewRaw(nodeId, raw) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    node.viewRaw = Boolean(raw);
    this.emit("node:view", node);
  }

  resetRunStatuses() {
    for (const node of this.nodes.values()) {
      node.status = "idle";
      node.durationMs = null;
      node.error = null;
      node.viewData = null;
      this.emit("node:status", node);
    }
    this.setStats(0, 0);
  }

  setStats(passed, failed) {
    this.stats = { passed, failed };
    this.emit("stats:change", this.stats);
  }

  removeNode(nodeId) {
    if (!this.nodes.has(nodeId)) return;
    for (const edge of this.getEdgesForNode(nodeId)) {
      this.removeEdge(edge.id);
    }
    const removed = this.nodes.get(nodeId);
    this.nodes.delete(nodeId);
    if (this.selected?.kind === "node" && this.selected.id === nodeId) {
      this.select(null);
    }
    this.emit("node:remove", removed);
    this.emit("graph:change", { reason: "node:remove", node: removed });
  }

  getIncomingEdge(targetId, targetPort) {
    return this._incomingByPort.get(targetId)?.get(targetPort) || null;
  }

  getEdgesForNode(nodeId) {
    const list = [];
    const outSet = this._outgoingByNode.get(nodeId);
    if (outSet) {
      for (const edge of outSet) list.push(edge);
    }
    const inSet = this._incomingByNode.get(nodeId);
    if (inSet) {
      for (const edge of inSet) list.push(edge);
    }
    return list;
  }

  wouldCreateCycle(sourceId, targetId) {
    if (sourceId === targetId) return true;
    const visited = new Set([targetId]);
    const queue = [targetId];
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      const outgoing = this._outgoingByNode.get(current);
      if (!outgoing) continue;
      for (const edge of outgoing) {
        if (edge.target === sourceId) return true;
        if (!visited.has(edge.target)) {
          visited.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
    return false;
  }

  canConnect(sourceId, sourcePort, targetId, targetPort) {
    const srcNode = this.nodes.get(sourceId);
    const dstNode = this.nodes.get(targetId);
    if (!srcNode || !dstNode) return { ok: false, reason: "Missing node." };
    if (sourceId === targetId) return { ok: false, reason: "Cannot connect a node to itself." };

    const srcSpec = this.schemas.get(srcNode.type);
    const dstSpec = this.schemas.get(dstNode.type);
    const outPort = srcSpec?.outputs.find((p) => p.name === sourcePort);
    const inPort = dstSpec?.inputs.find((p) => p.name === targetPort);
    if (!outPort || !inPort) return { ok: false, reason: "Invalid port." };

    if (!areTypesCompatible(outPort.type_kind, inPort.type_kind)) {
      return {
        ok: false,
        reason: `Type mismatch: ${outPort.type_label} cannot connect to ${inPort.type_label}.`,
      };
    }

    if (this.wouldCreateCycle(sourceId, targetId)) {
      return { ok: false, reason: "Connection blocked: creates a cycle." };
    }

    return { ok: true, typeKind: outPort.type_kind };
  }

  addEdge(source, source_port, target, target_port, presetId = null) {
    const check = this.canConnect(source, source_port, target, target_port);
    if (!check.ok) return { ok: false, reason: check.reason };

    // Strictly 1 wire per input port: replace existing if present
    const existing = this.getIncomingEdge(target, target_port);
    if (existing) this.removeEdge(existing.id);

    let id = presetId;
    if (!id) {
      while (this.edges.has(`e${this._edgeSeq}`)) this._edgeSeq++;
      id = `e${this._edgeSeq++}`;
    }

    const edge = {
      id,
      source,
      source_port,
      target,
      target_port,
      type_kind: check.typeKind,
    };

    this.edges.set(edge.id, edge);
    this._indexEdge(edge);
    this.emit("edge:add", edge);
    this.emit("graph:change", { reason: "edge:add", edge });
    return { ok: true, edge };
  }

  removeEdge(edgeId) {
    const edge = this.edges.get(edgeId);
    if (!edge) return;
    this.edges.delete(edgeId);
    this._unindexEdge(edge);
    if (this.selected?.kind === "edge" && this.selected.id === edgeId) {
      this.select(null);
    }
    this.emit("edge:remove", edge);
    this.emit("graph:change", { reason: "edge:remove", edge });
  }

  select(selection) {
    this.selected = selection;
    this.emit("selection:change", selection);
  }

  setLocked(locked) {
    this.locked = Boolean(locked);
    this.emit("lock:change", this.locked);
  }

  clear() {
    this.edges.clear();
    this._clearEdgeIndexes();
    this.nodes.clear();
    this.selected = null;
    this.activeRunId = null;
    this._nodeSeq = 1;
    this._edgeSeq = 1;
    this.setStats(0, 0);
    this.emit("graph:reset", null);
  }

  toJSON() {
    return {
      version: 1,
      nodes: Array.from(this.nodes.values()).map((n) => ({
        id: n.id,
        type: n.type,
        x: n.x,
        y: n.y,
        values: { ...n.values },
      })),
      edges: Array.from(this.edges.values()).map((e) => ({
        id: e.id,
        source: e.source,
        source_port: e.source_port,
        target: e.target,
        target_port: e.target_port,
      })),
    };
  }

  loadJSON(payload) {
    if (!payload || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
      throw new Error("Invalid workflow JSON structure.");
    }
    for (const raw of payload.nodes) {
      if (!raw || typeof raw !== "object" || !this.schemas.has(raw.type)) {
        throw new Error(`Node '${raw?.type}' is not registered in this app.`);
      }
    }

    this.emit("graph:batch:start", null);
    try {
      this.clear();

      let maxNodeNum = 0;
      for (const raw of payload.nodes) {
        const match = /^n(\d+)$/.exec(String(raw.id || ""));
        if (match) maxNodeNum = Math.max(maxNodeNum, Number(match[1]));
        this.addNode(raw.type, raw.x ?? 120, raw.y ?? 120, raw);
      }
      this._nodeSeq = maxNodeNum + 1;

      let maxEdgeNum = 0;
      for (const raw of payload.edges) {
        const match = /^e(\d+)$/.exec(String(raw.id || ""));
        if (match) maxEdgeNum = Math.max(maxEdgeNum, Number(match[1]));
        this.addEdge(raw.source, raw.source_port, raw.target, raw.target_port, raw.id);
      }
      this._edgeSeq = maxEdgeNum + 1;
    } finally {
      this.emit("graph:batch:end", null);
    }
  }
}

