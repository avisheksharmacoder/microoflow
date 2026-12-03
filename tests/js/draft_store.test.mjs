import test from "node:test";
import assert from "node:assert/strict";

import { createEvent, createStudioEnvironment } from "./dom_harness.mjs";
import { GraphStore } from "../../microoflow/static/sdk/store.js";
import { ViewportController } from "../../microoflow/static/sdk/viewport.js";
import { DRAFT_STORAGE_KEY, DraftPersistence, sanitizeSavedState } from "../../microoflow/static/sdk/draft_store.js";

const SCHEMAS = [
  {
    type_name: "Source",
    description: "",
    is_async: false,
    inputs: [
      { name: "input_msg", label: "msg", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "hi" },
    ],
    outputs: [
      { name: "output_msg", label: "msg", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
    ],
  },
  {
    type_name: "Sink",
    description: "",
    is_async: false,
    inputs: [
      { name: "input_val", label: "val", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "" },
    ],
    outputs: [],
  },
];

function createMemoryStorage({ throwOnRead = false, throwOnWrite = false } = {}) {
  const map = new Map();
  let writes = 0;
  return {
    map,
    get writes() {
      return writes;
    },
    getItem(k) {
      if (throwOnRead) throw new Error("storage read blocked");
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (throwOnWrite) throw new Error("quota exceeded");
      writes++;
      map.set(k, String(v));
    },
    removeItem(k) {
      if (throwOnWrite) throw new Error("storage remove blocked");
      map.delete(k);
    },
  };
}

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      tasks.delete(id);
    },
    pendingCount() {
      return tasks.size;
    },
    flushAll() {
      const list = Array.from(tasks.values());
      tasks.clear();
      for (const t of list) t.fn();
    },
  };
}

test("DraftPersistence: debounces writes, flushes on pagehide/beforeunload, and round-trips state", () => {
  const env = createStudioEnvironment();
  try {
    const store = new GraphStore();
    store.setSchemas(SCHEMAS);
    const viewport = new ViewportController(env.stageEl, env.worldEl);
    const storage = createMemoryStorage();
    const timers = createFakeTimers();
    const wfState = {
      activeName: "pipeline_a",
      _needsSaveTargetChoice: true,
      workflows: [{ name: "pipeline_a" }],
      setActiveName(name, opts = {}) {
        this.activeName = name || null;
        this._needsSaveTargetChoice = Boolean(this.activeName && opts.needsSaveTargetChoice);
      },
    };

    const draft = new DraftPersistence({
      store,
      viewport,
      workflowsPanel: wfState,
      storage,
      debounceMs: 300,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      targetWindow: env.window,
    });

    const n1 = store.addNode("Source", 110, 220);
    const n2 = store.addNode("Sink", 440, 220);
    store.addEdge(n1.id, "output_msg", n2.id, "input_val");
    store.setNodeValue(n1.id, "input_msg", "persisted-value");
    store.moveNode(n1.id, 155, 265);
    viewport.setTransform(-45, 70, 1.25);
    store.setLocked(true);

    // Debounced: zero writes until timer fires
    assert.equal(storage.writes, 0);
    assert.equal(timers.pendingCount(), 1);

    timers.flushAll();
    assert.equal(storage.writes, 1);
    assert.equal(timers.pendingCount(), 0);

    // Make another quick change and immediately simulate browser pagehide before timer fires
    store.setLocked(false);
    store.setNodeValue(n1.id, "input_msg", "flushed-on-unload");
    assert.equal(storage.writes, 1);
    env.window.dispatchEvent(createEvent("pagehide", { bubbles: false }));
    assert.equal(storage.writes, 2);
    assert.equal(timers.pendingCount(), 0);

    // Restore into a brand-new Studio store + viewport
    draft.dispose();
    const store2 = new GraphStore();
    store2.setSchemas(SCHEMAS);
    const viewport2 = new ViewportController(env.stageEl, env.worldEl);
    const wfState2 = {
      activeName: null,
      _needsSaveTargetChoice: false,
      workflows: [{ name: "pipeline_a" }],
      setActiveName(name, opts = {}) {
        this.activeName = name || null;
        this._needsSaveTargetChoice = Boolean(this.activeName && opts.needsSaveTargetChoice);
      },
    };
    const draft2 = new DraftPersistence({
      store: store2,
      viewport: viewport2,
      workflowsPanel: wfState2,
      storage,
      debounceMs: 300,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      targetWindow: env.window,
    });

    assert.equal(draft2.restore(), true);
    assert.equal(store2.nodes.size, 2);
    assert.equal(store2.edges.size, 1);
    assert.equal(store2.nodes.get(n1.id).values.input_msg, "flushed-on-unload");
    assert.equal(store2.nodes.get(n1.id).x, 155);
    assert.equal(store2.nodes.get(n1.id).y, 265);
    assert.equal(viewport2.x, -45);
    assert.equal(viewport2.y, 70);
    assert.equal(viewport2.scale, 1.25);
    assert.equal(store2.locked, false);
    assert.equal(wfState2.activeName, "pipeline_a");
    assert.equal(wfState2._needsSaveTargetChoice, true);
    // Restoring should not immediately queue a redundant write
    assert.equal(timers.pendingCount(), 0);

    // Deleting all nodes clears the draft so reload stays blank
    store2.removeNode(n1.id);
    store2.removeNode(n2.id);
    wfState2.activeName = null;
    timers.flushAll();
    assert.equal(storage.getItem(DRAFT_STORAGE_KEY), null);
    assert.equal(draft2.restore(), false);
    draft2.dispose();
  } finally {
    env.dispose();
  }
});

test("DraftPersistence: prunes missing schemas, incompatible edges, deleted active workflows, and handles storage errors", () => {
  const env = createStudioEnvironment();
  try {
    const store = new GraphStore();
    // Upgrade Sink.input_val from str -> int and drop RemovedNode
    store.setSchemas([
      SCHEMAS[0],
      {
        type_name: "Sink",
        description: "",
        is_async: false,
        inputs: [
          { name: "input_val", label: "val", direction: "input", type_kind: "int", type_label: "int", required: false, has_default: true, default: 0 },
        ],
        outputs: [],
      },
    ]);

    const sanitized = sanitizeSavedState(
      {
        version: 1,
        graph: {
          version: 1,
          nodes: [
            { id: "n1", type: "Source", x: 10, y: 20, values: { input_msg: "ok" } },
            { id: "n2", type: "Sink", x: 200, y: 20, values: {} },
            { id: "n3", type: "RemovedNode", x: 400, y: 20, values: {} },
          ],
          edges: [
            // str -> int is incompatible after schema edit -> must be pruned!
            { id: "e1", source: "n1", source_port: "output_msg", target: "n2", target_port: "input_val" },
            // dangling edge to RemovedNode -> must be pruned!
            { id: "e2", source: "n1", source_port: "output_msg", target: "n3", target_port: "input_x" },
          ],
        },
        viewport: { x: 12, y: 34, scale: 1.5 },
        locked: true,
        activeWorkflowName: "deleted_flow",
        needsSaveTargetChoice: true,
      },
      store,
      new Set(["existing_flow"])
    );

    assert.equal(sanitized.graph.nodes.length, 2);
    assert.equal(sanitized.graph.edges.length, 0);
    assert.equal(sanitized.activeWorkflowName, null);
    assert.equal(sanitized.needsSaveTargetChoice, false);

    // Corrupt JSON and throwing storage never crash
    const corruptStorage = createMemoryStorage();
    corruptStorage.setItem(DRAFT_STORAGE_KEY, "{not-valid-json");
    const viewport = new ViewportController(env.stageEl, env.worldEl);
    const draftCorrupt = new DraftPersistence({
      store,
      viewport,
      storage: corruptStorage,
      targetWindow: env.window,
    });
    assert.equal(draftCorrupt.restore(), false);
    draftCorrupt.dispose();

    const blockedStorage = createMemoryStorage({ throwOnRead: true, throwOnWrite: true });
    const draftBlocked = new DraftPersistence({
      store,
      viewport,
      storage: blockedStorage,
      targetWindow: env.window,
    });
    assert.equal(draftBlocked.restore(), false);
    assert.doesNotThrow(() => draftBlocked.flush());
    draftBlocked.dispose();
  } finally {
    env.dispose();
  }
});

