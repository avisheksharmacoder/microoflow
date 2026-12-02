import test from "node:test";
import assert from "node:assert/strict";

import { areTypesCompatible, GraphStore } from "../../microoflow/static/sdk/store.js";
import { buildBezierPath, distanceSq, getPortWorldCenter } from "../../microoflow/static/sdk/geometry.js";

const SAMPLE_SCHEMAS = [
  {
    type_name: "IntSource",
    description: "Outputs integer",
    is_async: false,
    inputs: [
      { name: "input_val", label: "val", direction: "input", type_kind: "int", type_label: "int", required: false, has_default: true, default: 5 },
      { name: "input_tags", label: "tags", direction: "input", type_kind: "list", type_label: "list[str]", required: false, has_default: true, default: ["a", "b"] },
      { name: "input_flag", label: "flag", direction: "input", type_kind: "bool", type_label: "bool", required: false, has_default: true, default: true },
    ],
    outputs: [
      { name: "output_num", label: "num", direction: "output", type_kind: "int", type_label: "int", required: true, has_default: false, default: null },
    ],
  },
  {
    type_name: "FloatMath",
    description: "Scales float",
    is_async: false,
    inputs: [
      { name: "input_x", label: "x", direction: "input", type_kind: "float", type_label: "float", required: true, has_default: false, default: null },
      { name: "input_y", label: "y", direction: "input", type_kind: "float", type_label: "float", required: false, has_default: true, default: 1.5 },
    ],
    outputs: [
      { name: "output_res", label: "res", direction: "output", type_kind: "float", type_label: "float", required: true, has_default: false, default: null },
    ],
  },
  {
    type_name: "FormatAny",
    description: "Formats anything",
    is_async: false,
    inputs: [
      { name: "input_any", label: "any", direction: "input", type_kind: "any", type_label: "Any", required: true, has_default: false, default: null },
      { name: "input_prefix", label: "prefix", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "Out" },
    ],
    outputs: [
      { name: "output_text", label: "text", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
      { name: "output_raw", label: "raw", direction: "output", type_kind: "any", type_label: "Any", required: true, has_default: false, default: null },
    ],
  },
];

function bruteGetIncomingEdge(store, targetId, targetPort) {
  for (const edge of store.edges.values()) {
    if (edge.target === targetId && edge.target_port === targetPort) return edge;
  }
  return null;
}

function bruteGetEdgesForNode(store, nodeId) {
  const list = [];
  for (const edge of store.edges.values()) {
    if (edge.source === nodeId || edge.target === nodeId) list.push(edge);
  }
  return list;
}

function bruteWouldCreateCycle(store, sourceId, targetId) {
  if (sourceId === targetId) return true;
  const visited = new Set([targetId]);
  const queue = [targetId];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const edge of store.edges.values()) {
      if (edge.source !== cur) continue;
      if (edge.target === sourceId) return true;
      if (!visited.has(edge.target)) {
        visited.add(edge.target);
        queue.push(edge.target);
      }
    }
  }
  return false;
}

function assertIndexOracleParity(store, label = "") {
  const nodeIds = Array.from(store.nodes.keys());
  for (const nid of nodeIds) {
    const actualEdges = store.getEdgesForNode(nid).map((e) => e.id).sort();
    const expectedEdges = bruteGetEdgesForNode(store, nid).map((e) => e.id).sort();
    assert.deepEqual(actualEdges, expectedEdges, `${label}: getEdgesForNode mismatch for ${nid}`);

    const schema = store.getSchema(store.nodes.get(nid).type);
    for (const inp of schema.inputs) {
      const actualIn = store.getIncomingEdge(nid, inp.name)?.id ?? null;
      const expectedIn = bruteGetIncomingEdge(store, nid, inp.name)?.id ?? null;
      assert.equal(actualIn, expectedIn, `${label}: getIncomingEdge mismatch for ${nid}.${inp.name}`);
    }

    for (const otherId of nodeIds) {
      assert.equal(
        store.wouldCreateCycle(nid, otherId),
        bruteWouldCreateCycle(store, nid, otherId),
        `${label}: wouldCreateCycle(${nid}, ${otherId}) mismatch`
      );
    }
  }
}

test("areTypesCompatible enforces exact, wildcard any, and int->float widening only", () => {
  assert.equal(areTypesCompatible("str", "str"), true);
  assert.equal(areTypesCompatible("int", "float"), true);
  assert.equal(areTypesCompatible("any", "int"), true);
  assert.equal(areTypesCompatible("dict", "any"), true);

  assert.equal(areTypesCompatible("float", "int"), false);
  assert.equal(areTypesCompatible("bool", "int"), false);
  assert.equal(areTypesCompatible("str", "int"), false);
  assert.equal(areTypesCompatible("list", "dict"), false);
});

test("GraphStore defaults, edge replacement, DAG diamonds, and cycle/type rejections", () => {
  const store = new GraphStore();
  store.setSchemas(SAMPLE_SCHEMAS);

  const n1 = store.addNode("IntSource", 10, 20);
  const n2 = store.addNode("FloatMath", 200, 20);
  const n3 = store.addNode("FloatMath", 200, 180);
  const n4 = store.addNode("FormatAny", 420, 100);
  assert.equal(n1.values.input_val, 5);
  assert.equal(n1.values.input_tags, '["a","b"]');
  assert.equal(n1.values.input_flag, true);
  assert.equal(n2.values.input_x, "");

  // Reject self-loop & incompatible type
  assert.equal(store.addEdge(n1.id, "output_num", n1.id, "input_val").ok, false);
  assert.equal(store.addEdge(n1.id, "output_num", n4.id, "input_prefix").ok, false);

  // Widening int -> float allowed + diamond fan-out allowed
  const e1 = store.addEdge(n1.id, "output_num", n2.id, "input_x");
  const e2 = store.addEdge(n1.id, "output_num", n3.id, "input_x");
  assert.equal(e1.ok, true);
  assert.equal(e2.ok, true);

  // Diamond join (n2 -> n4.input_any, then replacing with n3 -> n4.input_any)
  const e3 = store.addEdge(n2.id, "output_res", n4.id, "input_any");
  assert.equal(e3.ok, true);
  assert.equal(store.getIncomingEdge(n4.id, "input_any").id, e3.edge.id);

  // Replacing existing wire on same input port keeps strictly 1 incoming wire
  const e4 = store.addEdge(n3.id, "output_res", n4.id, "input_any");
  assert.equal(e4.ok, true);
  assert.equal(store.edges.has(e3.edge.id), false);
  assert.equal(store.getIncomingEdge(n4.id, "input_any").id, e4.edge.id);

  // Multi-hop cycle (n4 -> n1) blocked
  const cyc = store.addEdge(n4.id, "output_raw", n1.id, "input_val");
  assert.equal(cyc.ok, false);
  assert.match(cyc.reason, /cycle/i);

  assertIndexOracleParity(store, "after diamond and replacement");

  // Removing n3 drops e2 and e4 cleanly
  store.select({ kind: "edge", id: e4.edge.id });
  store.removeNode(n3.id);
  assert.equal(store.edges.has(e2.edge.id), false);
  assert.equal(store.edges.has(e4.edge.id), false);
  assert.equal(store.selected, null);
  assertIndexOracleParity(store, "after removeNode");
});

test("GraphStore syncSchemas prunes missing nodes, incompatible edges, and keeps index parity", () => {
  const store = new GraphStore();
  store.setSchemas(SAMPLE_SCHEMAS);

  const n1 = store.addNode("IntSource", 0, 0);
  const n2 = store.addNode("FloatMath", 200, 0);
  const n3 = store.addNode("FormatAny", 400, 0);
  const e1 = store.addEdge(n1.id, "output_num", n2.id, "input_x").edge;
  const e2 = store.addEdge(n2.id, "output_res", n3.id, "input_any").edge;
  const e3 = store.addEdge(n3.id, "output_text", n3.id, "input_prefix"); // self-loop fails
  assert.equal(e3.ok, false);

  store.select({ kind: "edge", id: e1.id });

  // Reload schemas:
  // - IntSource.output_num changes from int -> str (incompatible with FloatMath.input_x float!)
  // - FormatAny is removed completely
  const updatedSchemas = [
    {
      ...SAMPLE_SCHEMAS[0],
      inputs: [
        ...SAMPLE_SCHEMAS[0].inputs,
        { name: "input_extra", label: "extra", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "hi" },
      ],
      outputs: [
        { name: "output_num", label: "num", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
      ],
    },
    SAMPLE_SCHEMAS[1],
  ];

  const summary = store.syncSchemas(updatedSchemas);
  assert.equal(summary.removedNodes, 1);
  assert.equal(summary.removedEdges, 2); // e2 removed with FormatAny, e1 removed by type incompatibility
  assert.equal(store.edges.size, 0);
  assert.equal(store.nodes.size, 2);
  assert.equal(n1.values.input_extra, "hi");
  assert.equal(store.selected, null);

  assertIndexOracleParity(store, "after syncSchemas");

  // Adding a fresh compatible connection after syncSchemas works cleanly
  const n4 = store.addNode("IntSource", 600, 0);
  assert.equal(store.addEdge(n2.id, "output_res", n4.id, "input_x").ok, false);
  assert.equal(store.addEdge(n1.id, "output_num", n4.id, "input_extra").ok, true);
  assertIndexOracleParity(store, "after post-sync addEdge");
});

test("GraphStore toJSON/loadJSON round-trip preserves sequence counters and oracle parity", () => {
  const store = new GraphStore();
  store.setSchemas(SAMPLE_SCHEMAS);

  const payload = {
    version: 1,
    nodes: [
      { id: "n4", type: "IntSource", x: 10, y: 20, values: { input_val: 11 } },
      { id: "n9", type: "FloatMath", x: 300, y: 20, values: { input_y: 3.5 } },
      { id: "n12", type: "FormatAny", x: 600, y: 20, values: { input_prefix: "Sum" } },
    ],
    edges: [
      { id: "e7", source: "n4", source_port: "output_num", target: "n9", target_port: "input_x" },
      { id: "e15", source: "n9", source_port: "output_res", target: "n12", target_port: "input_any" },
    ],
  };

  let batchStarts = 0;
  let batchEnds = 0;
  store.on("graph:batch:start", () => batchStarts++);
  store.on("graph:batch:end", () => batchEnds++);

  store.loadJSON(payload);
  assert.equal(batchStarts, 1);
  assert.equal(batchEnds, 1);
  assertIndexOracleParity(store, "after loadJSON");

  // Next auto-generated IDs must not collide with n12 / e15
  const nextNode = store.addNode("IntSource", 0, 200);
  assert.equal(nextNode.id, "n13");
  const nextEdge = store.addEdge(nextNode.id, "output_num", "n12", "input_any");
  assert.equal(nextEdge.ok, true);
  assert.equal(nextEdge.edge.id, "e16");
  assert.equal(store.edges.has("e15"), false);
  assertIndexOracleParity(store, "after post-load mutations");

  const exported = store.toJSON();
  assert.equal(exported.version, 1);
  assert.equal(exported.nodes.length, 4);
  assert.equal(exported.edges.length, 2);

  // Invalid JSON throws cleanly
  assert.throws(() => store.loadJSON({ nodes: [{ id: "x", type: "MissingNode" }], edges: [] }));
  assert.equal(batchStarts, batchEnds);

  store.clear();
  assert.equal(store.nodes.size, 0);
  assert.equal(store.edges.size, 0);
  assert.equal(store._outgoingByNode.size, 0);
  assert.equal(store._incomingByNode.size, 0);
  assert.equal(store._incomingByPort.size, 0);
  assertIndexOracleParity(store, "after clear");
});

test("GraphStore randomized mutation fuzzing matches brute-force edge/cycle oracle", () => {
  const store = new GraphStore();
  store.setSchemas([
    {
      type_name: "Omni",
      description: "",
      is_async: false,
      inputs: [
        { name: "input_a", label: "a", direction: "input", type_kind: "any", type_label: "Any", required: false, has_default: true, default: null },
        { name: "input_b", label: "b", direction: "input", type_kind: "any", type_label: "Any", required: false, has_default: true, default: null },
      ],
      outputs: [
        { name: "output_x", label: "x", direction: "output", type_kind: "any", type_label: "Any", required: true, has_default: false, default: null },
      ],
    },
  ]);

  let seed = 1337;
  const rand = (n) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % n;
  };

  for (let i = 0; i < 10; i++) store.addNode("Omni", i * 50, 0);

  for (let step = 0; step < 250; step++) {
    const ids = Array.from(store.nodes.keys());
    const op = rand(10);
    if (op < 5 && ids.length >= 2) {
      const src = ids[rand(ids.length)];
      const dst = ids[rand(ids.length)];
      const port = rand(2) === 0 ? "input_a" : "input_b";
      store.addEdge(src, "output_x", dst, port);
    } else if (op < 8 && store.edges.size > 0) {
      const edges = Array.from(store.edges.keys());
      store.removeEdge(edges[rand(edges.length)]);
    } else if (op === 8 && ids.length > 3) {
      store.removeNode(ids[rand(ids.length)]);
    } else {
      store.addNode("Omni", step * 10, 50);
    }
    assertIndexOracleParity(store, `fuzz step ${step}`);
  }
});

test("geometry.js buildBezierPath, distanceSq, and getPortWorldCenter", () => {
  const fwd = buildBezierPath(100, 50, 300, 150);
  assert.match(fwd, /^M 100\.0 50\.0 C 200\.0 50\.0, 200\.0 150\.0, 300\.0 150\.0$/);

  // Backward wire (downstream dragged left of upstream) still pulls outward cleanly
  const back = buildBezierPath(300, 50, 100, 250);
  assert.match(back, /^M 300\.0 50\.0 C [\d.-]+ 50\.0, [\d.-]+ 250\.0, 100\.0 250\.0$/);

  assert.equal(distanceSq(1, 2, 4, 6), 25);

  const mockSocket = {
    getBoundingClientRect: () => ({ left: 294, top: 144, width: 12, height: 12 }),
  };
  const mockStage = {
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }),
  };
  const mockViewport = {
    screenToWorld: (sx, sy) => ({ x: (sx - 20) / 2, y: (sy - 10) / 2 }),
  };
  assert.deepEqual(getPortWorldCenter(mockSocket, mockStage, mockViewport), { x: 90, y: 45 });
});

test("GraphStore preserves null defaults when has_default=true and emits graph:change on setNodeValue", () => {
  const store = new GraphStore();
  store.setSchemas([
    {
      type_name: "OptNode",
      description: "",
      is_async: false,
      inputs: [
        { name: "input_opt", label: "opt", direction: "input", type_kind: "str", type_label: "str | None", required: false, has_default: true, default: null },
        { name: "input_req", label: "req", direction: "input", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
      ],
      outputs: [],
    },
  ]);

  const events = [];
  store.on("graph:change", (detail) => events.push(detail));

  const node = store.addNode("OptNode", 10, 10);
  assert.equal(node.values.input_opt, null);
  assert.equal(node.values.input_req, "");

  store.setNodeValue(node.id, "input_opt", "custom");
  assert.equal(node.values.input_opt, "custom");
  assert.equal(events.some((e) => e.reason === "node:value" && e.portName === "input_opt"), true);

  // syncSchemas preserves null default for newly added optional None-default ports
  store.syncSchemas([
    {
      type_name: "OptNode",
      description: "",
      is_async: false,
      inputs: [
        { name: "input_opt", label: "opt", direction: "input", type_kind: "str", type_label: "str | None", required: false, has_default: true, default: null },
        { name: "input_new_opt", label: "new_opt", direction: "input", type_kind: "str", type_label: "str | None", required: false, has_default: true, default: null },
      ],
      outputs: [],
    },
  ]);
  assert.equal(node.values.input_new_opt, null);
});

