import { areTypesCompatible } from "./store.js";

export const DRAFT_STORAGE_KEY = "microoflow_draft_v1";

/**
 * Validates and reconciles persisted Studio state against live node schemas
 * and currently available saved workflow names.
 */
export function sanitizeSavedState(saved, store, availableWorkflowNames = null) {
  if (!saved?.graph || !Array.isArray(saved.graph.nodes)) return null;

  const validNodes = [];
  const validIds = new Set();
  const nodeTypeById = new Map();

  for (const raw of saved.graph.nodes) {
    if (!raw || typeof raw !== "object" || !raw.id || !store.schemas.has(raw.type)) {
      continue;
    }
    const id = String(raw.id);
    if (validIds.has(id)) continue;
    validIds.add(id);
    nodeTypeById.set(id, raw.type);
    validNodes.push(raw);
  }

  const seenInputPorts = new Set();
  const validEdges = [];
  for (const edge of saved.graph.edges || []) {
    if (!edge || typeof edge !== "object") continue;
    if (!validIds.has(edge.source) || !validIds.has(edge.target) || edge.source === edge.target) {
      continue;
    }
    const srcSpec = store.getSchema(nodeTypeById.get(edge.source));
    const dstSpec = store.getSchema(nodeTypeById.get(edge.target));
    const outPort = srcSpec?.outputs?.find((p) => p.name === edge.source_port);
    const inPort = dstSpec?.inputs?.find((p) => p.name === edge.target_port);
    if (!outPort || !inPort || !areTypesCompatible(outPort.type_kind, inPort.type_kind)) {
      continue;
    }
    const dstKey = `${edge.target}\u0000${edge.target_port}`;
    if (seenInputPorts.has(dstKey)) continue;
    seenInputPorts.add(dstKey);
    validEdges.push(edge);
  }

  let activeWorkflowName = saved.activeWorkflowName || null;
  let needsSaveTargetChoice = Boolean(activeWorkflowName && saved.needsSaveTargetChoice);
  if (
    activeWorkflowName &&
    availableWorkflowNames instanceof Set &&
    !availableWorkflowNames.has(activeWorkflowName)
  ) {
    activeWorkflowName = null;
    needsSaveTargetChoice = false;
  }

  const vp = saved.viewport && typeof saved.viewport === "object"
    ? {
        x: Number.isFinite(Number(saved.viewport.x)) ? Number(saved.viewport.x) : 0,
        y: Number.isFinite(Number(saved.viewport.y)) ? Number(saved.viewport.y) : 0,
        scale: Number.isFinite(Number(saved.viewport.scale)) ? Number(saved.viewport.scale) : 1,
      }
    : null;

  return {
    version: 1,
    graph: { version: 1, nodes: validNodes, edges: validEdges },
    viewport: vp,
    locked: Boolean(saved.locked),
    activeWorkflowName,
    needsSaveTargetChoice,
  };
}

/**
 * Applies validated snapshot state onto the store, viewport, and workflows panel.
 */
export function applySavedState(sanitized, { store, viewport, workflowsPanel = null }) {
  if (!sanitized) return false;
  store.loadJSON(sanitized.graph);
  if (sanitized.viewport) {
    viewport.setTransform(
      sanitized.viewport.x,
      sanitized.viewport.y,
      sanitized.viewport.scale
    );
  }
  store.setLocked(Boolean(sanitized.locked));
  if (workflowsPanel && typeof workflowsPanel.setActiveName === "function") {
    workflowsPanel.setActiveName(sanitized.activeWorkflowName || null, {
      needsSaveTargetChoice: Boolean(sanitized.needsSaveTargetChoice),
    });
  }
  return true;
}

function resolveDefaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

/**
 * Debounced localStorage draft persistence with synchronous unload flush so
 * manual page refreshes (F5 / tab reload) never discard an unsaved canvas.
 */
export class DraftPersistence {
  constructor({
    store,
    viewport,
    workflowsPanel = null,
    storage = undefined,
    key = DRAFT_STORAGE_KEY,
    debounceMs = 300,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    targetWindow = undefined,
  }) {
    this.store = store;
    this.viewport = viewport;
    this.workflowsPanel = workflowsPanel;
    this._storage = storage === undefined ? resolveDefaultStorage() : storage;
    this.key = key;
    this.debounceMs = debounceMs;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._window = targetWindow === undefined ? (globalThis.window || null) : targetWindow;

    this._timer = null;
    this._dirty = false;
    this._suppressDepth = 0;
    this._unsubs = [];

    this._bindEvents();
  }

  _hasMeaningfulState() {
    if (this.store.nodes.size > 0) return true;
    if (this.workflowsPanel?.activeName) return true;
    return false;
  }

  scheduleSave() {
    if (this._suppressDepth > 0 || !this._storage) return;
    this._dirty = true;
    if (this._timer !== null) {
      this._clearTimer(this._timer);
    }
    this._timer = this._setTimer(() => {
      this._timer = null;
      this.flush();
    }, this.debounceMs);
  }

  flush() {
    if (this._timer !== null) {
      this._clearTimer(this._timer);
      this._timer = null;
    }
    if (!this._storage) return;
    this._dirty = false;

    try {
      if (!this._hasMeaningfulState()) {
        this._storage.removeItem(this.key);
        return;
      }
      const payload = {
        version: 1,
        savedAt: Date.now(),
        graph: this.store.toJSON(),
        viewport: {
          x: this.viewport.x,
          y: this.viewport.y,
          scale: this.viewport.scale,
        },
        locked: Boolean(this.store.locked),
        activeWorkflowName: this.workflowsPanel?.activeName || null,
        needsSaveTargetChoice: Boolean(this.workflowsPanel?._needsSaveTargetChoice),
      };
      this._storage.setItem(this.key, JSON.stringify(payload));
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }

  restore() {
    if (!this._storage) return false;
    let raw = null;
    try {
      raw = this._storage.getItem(this.key);
    } catch {
      return false;
    }
    if (!raw) return false;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }

    const availableNames = Array.isArray(this.workflowsPanel?.workflows)
      ? new Set(this.workflowsPanel.workflows.map((w) => w.name))
      : null;

    const sanitized = sanitizeSavedState(parsed, this.store, availableNames);
    if (!sanitized) return false;

    const hasContent =
      sanitized.graph.nodes.length > 0 || Boolean(sanitized.activeWorkflowName);
    if (!hasContent) return false;

    this._suppressDepth++;
    try {
      return applySavedState(sanitized, {
        store: this.store,
        viewport: this.viewport,
        workflowsPanel: this.workflowsPanel,
      });
    } finally {
      this._suppressDepth = Math.max(0, this._suppressDepth - 1);
      this._dirty = false;
      if (this._timer !== null) {
        this._clearTimer(this._timer);
        this._timer = null;
      }
    }
  }

  _bindEvents() {
    const onMutate = () => this.scheduleSave();
    for (const evt of [
      "graph:change",
      "node:move",
      "graph:reset",
      "graph:sync",
      "graph:batch:end",
      "lock:change",
      "workflow:meta",
    ]) {
      this._unsubs.push(this.store.on(evt, onMutate));
    }
    this._unsubs.push(this.viewport.onChange(onMutate));

    if (this._window && typeof this._window.addEventListener === "function") {
      const onUnload = () => {
        if (this._dirty || this._timer !== null) {
          this.flush();
        }
      };
      this._window.addEventListener("pagehide", onUnload);
      this._window.addEventListener("beforeunload", onUnload);
      this._unsubs.push(() => {
        this._window.removeEventListener("pagehide", onUnload);
        this._window.removeEventListener("beforeunload", onUnload);
      });
    }
  }

  dispose() {
    if (this._timer !== null) {
      this._clearTimer(this._timer);
      this._timer = null;
    }
    for (const unsub of this._unsubs) unsub();
    this._unsubs = [];
  }
}

