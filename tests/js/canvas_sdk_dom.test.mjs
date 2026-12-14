import test from "node:test";
import assert from "node:assert/strict";

import { createEvent, createStudioEnvironment, parseSvgBezierEndpoints } from "./dom_harness.mjs";
import { GraphStore } from "../../microoflow/static/sdk/store.js";
import { ViewportController } from "../../microoflow/static/sdk/viewport.js";
import { CanvasSDK } from "../../microoflow/static/sdk/canvas.js";
import { syncNodeInputsDom, syncNodeStatusDom, syncNodeViewDom } from "../../microoflow/static/sdk/canvas_node_view.js";
import { MiniMap } from "../../microoflow/static/sdk/minimap.js";
import { NodeMenu, NodeSettingsDialog } from "../../microoflow/static/sdk/node_menu.js";

const TEST_SCHEMAS = [
  {
    type_name: "Source",
    description: "Produces text and int",
    is_async: false,
    inputs: [
      { name: "input_text", label: "text", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "hi" },
      { name: "input_flag", label: "flag", direction: "input", type_kind: "bool", type_label: "bool", required: false, has_default: true, default: true },
    ],
    outputs: [
      { name: "output_text", label: "text", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
      { name: "output_num", label: "num", direction: "output", type_kind: "int", type_label: "int", required: true, has_default: false, default: null },
    ],
  },
  {
    type_name: "DualIn",
    description: "Two string inputs for layout-shift tests",
    is_async: false,
    inputs: [
      { name: "input_a", label: "a", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "A" },
      { name: "input_b", label: "b", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "B" },
      { name: "input_n", label: "n", direction: "input", type_kind: "int", type_label: "int", required: false, has_default: true, default: 1 },
    ],
    outputs: [
      { name: "output_out", label: "out", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
    ],
  },
];

function setupStudio(opts = {}) {
  const env = createStudioEnvironment(opts);
  const store = new GraphStore();
  store.setSchemas(TEST_SCHEMAS);

  const notifications = [];
  const runCalls = [];
  const viewport = new ViewportController(env.stageEl, env.worldEl);
  let nodeSettingsDialog;
  const canvasSDK = new CanvasSDK({
    stageEl: env.stageEl,
    nodeLayerEl: env.nodeLayerEl,
    wireEdgesEl: env.wireEdgesEl,
    wirePreviewEl: env.wirePreviewEl,
    store,
    viewport,
    onNotify: (msg, kind = "info") => notifications.push({ msg, kind }),
    onOpenNodeSettings: (nodeId) => nodeSettingsDialog?.open(nodeId),
  });
  const minimap = new MiniMap({
    canvasEl: env.minimapCanvas,
    stageEl: env.stageEl,
    store,
    viewport,
    canvasSDK,
  });
  nodeSettingsDialog = new NodeSettingsDialog({
    dialogEl: env.nodeSettingsDialog,
    store,
    onNotify: (msg, kind = "info") => notifications.push({ msg, kind }),
  });
  const nodeMenu = new NodeMenu({
    stageEl: env.stageEl,
    store,
    viewport,
    canvasSDK,
    onRunNode: (nodeId) => runCalls.push(nodeId),
    onOpenSettings: (nodeId) => nodeSettingsDialog.open(nodeId),
    onNotify: (msg, kind = "info") => notifications.push({ msg, kind }),
  });

  env.flushAllRaf();
  return {
    env,
    store,
    viewport,
    canvasSDK,
    minimap,
    nodeMenu,
    nodeSettingsDialog,
    notifications,
    runCalls,
  };
}

function getLiveSocketScreenCenter(env, canvasSDK, nodeId, portName, direction) {
  const nodeEl = canvasSDK.nodeEls.get(nodeId);
  const sock = nodeEl.querySelector(`.mf-socket[data-direction="${direction}"][data-port-name="${portName}"]`);
  const r = sock.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, el: sock };
}

function assertEdgeEndpointParity(tCtx, { env, store, viewport, canvasSDK }, edgeId, tolerancePx = 0.5) {
  const edge = store.edges.get(edgeId);
  assert.ok(edge, `Edge ${edgeId} missing from store`);
  const entry = canvasSDK.edgeEls.get(edgeId);
  assert.ok(entry, `Edge ${edgeId} missing from canvasSDK.edgeEls`);

  const pts = parseSvgBezierEndpoints(entry.visible.getAttribute("d"));
  assert.ok(pts, `Edge ${edgeId} missing valid SVG Bezier path: ${entry.visible.getAttribute("d")}`);

  const stageRect = env.getStageRectValues();
  const actualScreen1 = {
    x: stageRect.left + viewport.x + pts.x1 * viewport.scale,
    y: stageRect.top + viewport.y + pts.y1 * viewport.scale,
  };
  const actualScreen2 = {
    x: stageRect.left + viewport.x + pts.x2 * viewport.scale,
    y: stageRect.top + viewport.y + pts.y2 * viewport.scale,
  };

  const live1 = getLiveSocketScreenCenter(env, canvasSDK, edge.source, edge.source_port, "output");
  const live2 = getLiveSocketScreenCenter(env, canvasSDK, edge.target, edge.target_port, "input");

  assert.ok(
    Math.abs(actualScreen1.x - live1.x) <= tolerancePx && Math.abs(actualScreen1.y - live1.y) <= tolerancePx,
    `Source socket mismatch for ${edgeId}: path=(${actualScreen1.x.toFixed(2)},${actualScreen1.y.toFixed(2)}) live=(${live1.x.toFixed(2)},${live1.y.toFixed(2)})`
  );
  assert.ok(
    Math.abs(actualScreen2.x - live2.x) <= tolerancePx && Math.abs(actualScreen2.y - live2.y) <= tolerancePx,
    `Target socket mismatch for ${edgeId}: path=(${actualScreen2.x.toFixed(2)},${actualScreen2.y.toFixed(2)}) live=(${live2.x.toFixed(2)},${live2.y.toFixed(2)})`
  );
}

test("ViewportController: cursor-anchored zoom, pan, and left-pane collapse rect shift", () => {
  const ctx = setupStudio();
  try {
    const { env, viewport } = ctx;
    // Pointer at client (664, 400) -> stage-relative (400, 400) when left=264
    const beforeWorld = viewport.clientToWorld(664, 400);
    assert.deepEqual(beforeWorld, { x: 400, y: 400 });

    env.stageEl.dispatchEvent(createEvent("wheel", { clientX: 664, clientY: 400, deltaY: -120, target: env.stageEl }));
    const afterWorld = viewport.clientToWorld(664, 400);
    assert.ok(Math.abs(afterWorld.x - beforeWorld.x) < 1e-6);
    assert.ok(Math.abs(afterWorld.y - beforeWorld.y) < 1e-6);

    // Wheel inside .left-pane or .log-drawer is ignored
    const prevScale = viewport.scale;
    const pane = env.document.createElement("div");
    pane.className = "left-pane";
    env.stageEl.appendChild(pane);
    pane.dispatchEvent(createEvent("wheel", { clientX: 100, clientY: 100, deltaY: -120, target: pane }));
    assert.equal(viewport.scale, prevScale);

    // Wheel inside overflowing .mf-table-wrap (even horizontal-only) does NOT zoom canvas; non-overflowing table DOES zoom
    const prevX = viewport.x;
    const prevY = viewport.y;
    const mockScroll = env.document.createElement("div");
    mockScroll.className = "mf-node-output-scroll";
    const mockWrap = env.document.createElement("div");
    mockWrap.className = "mf-table-wrap";
    const mockCell = env.document.createElement("td");
    mockWrap.appendChild(mockCell);
    mockScroll.appendChild(mockWrap);
    env.stageEl.appendChild(mockScroll);
    let wrapScrollW = 480;
    const wrapClientW = 240;
    Object.defineProperty(mockWrap, "scrollWidth", { get: () => wrapScrollW });
    Object.defineProperty(mockWrap, "clientWidth", { get: () => wrapClientW });
    mockCell.dispatchEvent(createEvent("wheel", { clientX: 400, clientY: 260, deltaY: -120, target: mockCell }));
    assert.equal(viewport.scale, prevScale);
    wrapScrollW = 240;
    mockCell.dispatchEvent(createEvent("wheel", { clientX: 400, clientY: 260, deltaY: -120, target: mockCell }));
    assert.notEqual(viewport.scale, prevScale);
    mockScroll.remove();
    viewport.setTransform(prevX, prevY, prevScale);

    // Background drag pan
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 500, clientY: 300, target: env.stageEl }));
    env.stageEl.dispatchEvent(createEvent("pointermove", { clientX: 580, clientY: 340, target: env.stageEl }));
    env.flushAllRaf();
    env.stageEl.dispatchEvent(createEvent("pointerup", { button: 0, target: env.stageEl }));
    assert.ok(Math.abs(viewport.x - (580 - 500 + (400 - 400 * viewport.scale))) < 0.01);

    // Collapse left-pane: stage left shifts from 264 -> 0, width from 1016 -> 1280
    viewport.reset();
    env.setStageRect({ left: 0, width: 1280 });
    assert.deepEqual(viewport.clientToWorld(400, 250), { x: 400, y: 250 });

    // Phase 2 cache-hit contract: repeated clientToWorld / zoom / centerOn / wheel use cached stageRect
    env.metrics.reset();
    for (let i = 0; i < 20; i++) {
      viewport.clientToWorld(400 + i, 250 + i);
      env.stageEl.dispatchEvent(createEvent("wheel", { clientX: 500, clientY: 300, deltaY: -60, target: env.stageEl }));
    }
    viewport.zoomByStep(1);
    viewport.centerOn(200, 150);
    assert.equal(env.metrics.getBoundingClientRectCalls, 0);

    // ResizeObserver invalidates stageRect cleanly when stage changes again
    env.setStageRect({ left: 264, width: 1016 });
    viewport.reset();
    assert.deepEqual(viewport.clientToWorld(664, 400), { x: 400, y: 400 });
    assert.equal(env.metrics.getBoundingClientRectCalls, 1);

    // Re-collapse back to verify zoomByStep / centerOn math at width=1280
    env.setStageRect({ left: 0, width: 1280 });
    viewport.zoomByStep(1);
    assert.ok(viewport.scale > 1);
    viewport.centerOn(200, 150);
    const centered = viewport.clientToWorld(640, 400);
    assert.ok(Math.abs(centered.x - 200) < 1e-9);
    assert.ok(Math.abs(centered.y - 150) < 1e-9);

    // Middle-button background pan
    const preMidX = viewport.x;
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 1, clientX: 300, clientY: 300, target: env.stageEl }));
    env.stageEl.dispatchEvent(createEvent("pointermove", { clientX: 350, clientY: 325, target: env.stageEl }));
    env.flushAllRaf();
    env.stageEl.dispatchEvent(createEvent("pointerup", { button: 1, target: env.stageEl }));
    assert.ok(Math.abs(viewport.x - (preMidX + 50)) < 1e-6);
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK: node drag updates connected wires accurately across zoom levels and fast flicks", () => {
  const ctx = setupStudio();
  try {
    const { env, store, viewport, canvasSDK } = ctx;
    const n1 = store.addNode("Source", 80, 100);
    const n2 = store.addNode("DualIn", 420, 120);
    const n3 = store.addNode("DualIn", 780, 140);
    const e1 = store.addEdge(n1.id, "output_text", n2.id, "input_a").edge;
    const e2 = store.addEdge(n2.id, "output_out", n3.id, "input_b").edge;
    env.flushAllRaf();

    for (const [scale, vx, vy] of [[1.0, 0, 0], [0.65, 120, -40], [1.45, -80, 90]]) {
      viewport.setTransform(vx, vy, scale);
      env.flushAllRaf();

      const header = canvasSDK.nodeEls.get(n2.id).querySelector(".mf-node-header");
      const startClientX = 264 + vx + (n2.x + 40) * scale;
      const startClientY = vy + (n2.y + 15) * scale;

      header.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: startClientX, clientY: startClientY, target: header }));

      for (let i = 1; i <= 5; i++) {
        env.window.dispatchEvent(
          createEvent("pointermove", { clientX: startClientX + i * 24, clientY: startClientY + i * 16 })
        );
        env.flushAllRaf();
      }
      // Fast final move immediately followed by pointerup WITHOUT intermediate rAF flush
      env.window.dispatchEvent(
        createEvent("pointermove", { clientX: startClientX + 160, clientY: startClientY + 100 })
      );
      env.window.dispatchEvent(createEvent("pointerup", { button: 0 }));
      env.flushAllRaf();

      const expectedX = Math.round(420 + 160 / scale);
      const expectedY = Math.round(120 + 100 / scale);
      assert.ok(Math.abs(n2.x - expectedX) <= 1, `Expected n2.x ~ ${expectedX}, got ${n2.x}`);
      assert.ok(Math.abs(n2.y - expectedY) <= 1, `Expected n2.y ~ ${expectedY}, got ${n2.y}`);

      assertEdgeEndpointParity(test, ctx, e1.id, 0.5);
      assertEdgeEndpointParity(test, ctx, e2.id, 0.5);

      // Reset n2 position for next scale pass
      store.moveNode(n2.id, 420, 120);
      canvasSDK.nodeEls.get(n2.id).style.transform = "translate3d(420px, 120px, 0)";
      canvasSDK.refreshAllEdges();
      env.flushAllRaf();
    }
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK: wire drag snap, type/cycle rejection, detach/rewire height shift & mid-drag zoom", () => {
  const ctx = setupStudio();
  try {
    const { env, store, viewport, canvasSDK, notifications } = ctx;
    const n1 = store.addNode("Source", 80, 100);
    const n2 = store.addNode("DualIn", 420, 100);
    const n3 = store.addNode("DualIn", 420, 340);
    const n4 = store.addNode("DualIn", 760, 220);
    env.flushAllRaf();

    // 1. Compatible wire drag with 14px offset (inside 22px magnetic snap radius)
    const out1 = getLiveSocketScreenCenter(env, canvasSDK, n1.id, "output_text", "output");
    const inA2 = getLiveSocketScreenCenter(env, canvasSDK, n2.id, "input_a", "input");

    out1.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: out1.x, clientY: out1.y, target: out1.el }));
    env.window.dispatchEvent(createEvent("pointermove", { clientX: inA2.x + 12, clientY: inA2.y + 8 }));
    env.flushAllRaf();
    assert.equal(inA2.el.classList.contains("snap-target"), true);
    env.window.dispatchEvent(createEvent("pointerup", { button: 0, clientX: inA2.x + 12, clientY: inA2.y + 8 }));
    env.flushAllRaf();

    assert.equal(store.edges.size, 1);
    const wiredEdge = store.getIncomingEdge(n2.id, "input_a");
    assert.ok(wiredEdge);
    assert.equal(
      canvasSDK.nodeEls.get(n2.id).querySelector('.mf-port-row.in[data-port-name="input_a"]').classList.contains("wired"),
      true
    );
    assertEdgeEndpointParity(test, ctx, wiredEdge.id, 0.5);

    // Wire n3 -> n2.input_b (below input_a, so input_b shifts when input_a toggles .wired!)
    const eLower = store.addEdge(n3.id, "output_out", n2.id, "input_b").edge;
    env.flushAllRaf();
    assertEdgeEndpointParity(test, ctx, eLower.id, 0.5);

    // 2. Incompatible drop (Source.output_num int -> n2.input_b str? wait: n2.input_b is str, incompatible with int!)
    const outNum = getLiveSocketScreenCenter(env, canvasSDK, n1.id, "output_num", "output");
    const inB2 = getLiveSocketScreenCenter(env, canvasSDK, n2.id, "input_b", "input");
    outNum.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: outNum.x, clientY: outNum.y, target: outNum.el }));
    env.window.dispatchEvent(createEvent("pointermove", { clientX: inB2.x, clientY: inB2.y }));
    env.flushAllRaf();
    assert.equal(inB2.el.classList.contains("snap-target"), false);
    env.window.dispatchEvent(createEvent("pointerup", { button: 0, clientX: inB2.x, clientY: inB2.y }));
    assert.equal(inB2.el.classList.contains("port-reject"), true);
    assert.equal(notifications[notifications.length - 1].kind, "error");

    // 3. Detach wired n2.input_a -> wheel-zoom mid-drag -> drop on n4.input_a
    const inA2Current = getLiveSocketScreenCenter(env, canvasSDK, n2.id, "input_a", "input");
    inA2Current.el.dispatchEvent(
      createEvent("pointerdown", { button: 0, clientX: inA2Current.x, clientY: inA2Current.y, target: inA2Current.el })
    );
    env.flushAllRaf();

    // n2.input_a unwired -> input_b shifted down -> lower edge must match new position!
    assertEdgeEndpointParity(test, ctx, eLower.id, 0.5);

    // Wheel zoom mid-wire-drag!
    env.stageEl.dispatchEvent(createEvent("wheel", { clientX: 600, clientY: 300, deltaY: -120, target: env.stageEl }));
    const inA4Zoomed = getLiveSocketScreenCenter(env, canvasSDK, n4.id, "input_a", "input");
    env.window.dispatchEvent(createEvent("pointermove", { clientX: inA4Zoomed.x + 8, clientY: inA4Zoomed.y - 6 }));
    env.flushAllRaf();
    assert.equal(inA4Zoomed.el.classList.contains("snap-target"), true);
    env.window.dispatchEvent(createEvent("pointerup", { button: 0, clientX: inA4Zoomed.x + 8, clientY: inA4Zoomed.y - 6 }));
    env.flushAllRaf();

    const rewiredEdge = store.getIncomingEdge(n4.id, "input_a");
    assert.ok(rewiredEdge);
    assert.equal(rewiredEdge.source, n1.id);
    assertEdgeEndpointParity(test, ctx, rewiredEdge.id, 0.5);

    // 3b. Dropping a new wire onto an already-wired input port replaces the old edge cleanly
    const out3 = getLiveSocketScreenCenter(env, canvasSDK, n3.id, "output_out", "output");
    const inA4Again = getLiveSocketScreenCenter(env, canvasSDK, n4.id, "input_a", "input");
    out3.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: out3.x, clientY: out3.y, target: out3.el }));
    env.window.dispatchEvent(createEvent("pointermove", { clientX: inA4Again.x, clientY: inA4Again.y }));
    env.flushAllRaf();
    env.window.dispatchEvent(createEvent("pointerup", { button: 0, clientX: inA4Again.x, clientY: inA4Again.y }));
    env.flushAllRaf();
    assert.equal(store.edges.has(rewiredEdge.id), false);
    const replacementEdge = store.getIncomingEdge(n4.id, "input_a");
    assert.equal(replacementEdge.source, n3.id);
    assertEdgeEndpointParity(test, ctx, replacementEdge.id, 0.5);

    // 4. Cycle rejection (n4.output_out -> n3.input_a when n3 -> n4 exists)
    const out4 = getLiveSocketScreenCenter(env, canvasSDK, n4.id, "output_out", "output");
    const inA3 = getLiveSocketScreenCenter(env, canvasSDK, n3.id, "input_a", "input");
    out4.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: out4.x, clientY: out4.y, target: out4.el }));
    env.window.dispatchEvent(createEvent("pointermove", { clientX: inA3.x, clientY: inA3.y }));
    env.flushAllRaf();
    assert.equal(inA3.el.classList.contains("snap-target"), false);
    env.window.dispatchEvent(createEvent("pointerup", { button: 0, clientX: inA3.x, clientY: inA3.y }));
    assert.match(notifications[notifications.length - 1].msg, /cycle/i);
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK: error strip resize, font switch, lock & Delete/Backspace keyboard handling", () => {
  const ctx = setupStudio();
  try {
    const { env, store, canvasSDK } = ctx;
    const n1 = store.addNode("Source", 100, 100);
    const n2 = store.addNode("DualIn", 460, 100);
    const e1 = store.addEdge(n1.id, "output_text", n2.id, "input_a").edge;
    env.flushAllRaf();

    const baseHeight = canvasSDK.getNodeBounds(n1.id).height;
    store.setNodeStatus(n1.id, "error", { durationMs: 12, error: "Boom error" });
    env.flushAllRaf();
    assert.ok(canvasSDK.getNodeBounds(n1.id).height > baseHeight);
    assertEdgeEndpointParity(test, ctx, e1.id, 0.5);

    store.resetRunStatuses();
    env.flushAllRaf();
    assert.equal(canvasSDK.getNodeBounds(n1.id).height, baseHeight);

    // Font switch + refreshAllEdges updates edge coordinates cleanly
    env.document.documentElement.dataset.font = "mono";
    canvasSDK.refreshAllEdges();
    env.flushAllRaf();
    assertEdgeEndpointParity(test, ctx, e1.id, 0.5);

    // Delete ignored when focused inside INPUT
    const inputEl = canvasSDK.nodeEls.get(n2.id).querySelector(".mf-port-input");
    inputEl.focus();
    store.select({ kind: "node", id: n2.id });
    env.window.dispatchEvent(createEvent("keydown", { key: "Backspace" }));
    assert.equal(store.nodes.has(n2.id), true);

    // Delete ignored when locked + locked blocks node drag and wire drag
    env.document.activeElement = null;
    store.setLocked(true);
    env.window.dispatchEvent(createEvent("keydown", { key: "Delete" }));
    assert.equal(store.nodes.has(n2.id), true);

    const n2Header = canvasSDK.nodeEls.get(n2.id).querySelector(".mf-node-header");
    n2Header.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 760, clientY: 120, target: n2Header }));
    env.window.dispatchEvent(createEvent("pointermove", { clientX: 880, clientY: 220 }));
    env.flushAllRaf();
    env.window.dispatchEvent(createEvent("pointerup", { button: 0 }));
    assert.equal(n2.x, 460);

    const lockedSock = getLiveSocketScreenCenter(env, canvasSDK, n1.id, "output_text", "output");
    lockedSock.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: lockedSock.x, clientY: lockedSock.y, target: lockedSock.el }));
    assert.equal(canvasSDK._wireDrag, null);

    // Click edge hit path selects edge; clicking empty stage deselects
    store.setLocked(false);
    canvasSDK.edgeEls.get(e1.id).hit.dispatchEvent(createEvent("pointerdown", { button: 0 }));
    assert.deepEqual(store.selected, { kind: "edge", id: e1.id });
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 0, target: env.stageEl }));
    assert.equal(store.selected, null);

    // syncSchemas rebuilds DOM and preserves surviving wires accurately
    store.syncSchemas(TEST_SCHEMAS);
    env.flushAllRaf();
    assertEdgeEndpointParity(test, ctx, e1.id, 0.5);

    // Unlock and delete selected edge, then node
    store.select({ kind: "edge", id: e1.id });
    env.window.dispatchEvent(createEvent("keydown", { key: "Delete" }));
    assert.equal(store.edges.has(e1.id), false);

    store.select({ kind: "node", id: n2.id });
    env.window.dispatchEvent(createEvent("keydown", { key: "Delete" }));
    assert.equal(store.nodes.has(n2.id), false);
  } finally {
    ctx.env.dispose();
  }
});

test("MiniMap & NodeMenu: theme invalidation, scrubbing, right-click menu & settings sync", async () => {
  const ctx = setupStudio();
  try {
    const { env, store, viewport, canvasSDK, minimap, nodeMenu, nodeSettingsDialog, runCalls } = ctx;
    const n1 = store.addNode("Source", 120, 200);
    store.setNodeStatus(n1.id, "done", { durationMs: 5 });
    env.flushAllRaf();

    // Verify light theme color switch reflected in MiniMap draws
    env.document.documentElement.dataset.theme = "light";
    await env.flushMicrotasks();
    minimap.scheduleDraw();
    env.flushAllRaf();
    const ops = env.minimapCanvas.getContext("2d").ops;
    const clearBg = ops.findLast((o) => o.op === "fillRect");
    assert.ok(ops.some((o) => o.op === "fillRect" && o.fillStyle === "#f7f9fc"), "MiniMap did not pick up light theme --bg-input");
    assert.ok(clearBg);

    // Scrubbing minimap pans viewport with zero DOM reads during pointermove
    const mmRect = env.minimapCanvas.getBoundingClientRect();
    env.minimapCanvas.dispatchEvent(
      createEvent("pointerdown", { button: 0, clientX: mmRect.left + 20, clientY: mmRect.top + 20, target: env.minimapCanvas })
    );
    env.flushAllRaf();
    const vx1 = viewport.x;
    env.metrics.reset();
    for (let s = 1; s <= 15; s++) {
      env.minimapCanvas.dispatchEvent(
        createEvent("pointermove", { clientX: mmRect.left + 20 + s * 6, clientY: mmRect.top + 20 + s * 4, target: env.minimapCanvas })
      );
      env.flushAllRaf();
    }
    assert.equal(env.metrics.getBoundingClientRectCalls, 0);
    assert.equal(env.metrics.getComputedStyleCalls, 0);
    env.minimapCanvas.dispatchEvent(createEvent("pointerup", { button: 0 }));
    assert.notEqual(viewport.x, vx1);

    // Right-click menu -> settings -> apply override -> syncs inline input
    viewport.reset();
    const header = canvasSDK.nodeEls.get(n1.id).querySelector(".mf-node-header");
    header.dispatchEvent(createEvent("contextmenu", { button: 2, target: header }));
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);

    nodeMenu._btnSettings.click();
    assert.equal(nodeSettingsDialog.dialogEl.open, true);
    env.document.getElementById("ns-input-input_text").value = "updated text";
    env.document.getElementById("ns-input-input_flag").checked = false;
    nodeSettingsDialog._formEl.dispatchEvent(createEvent("submit"));
    assert.equal(nodeSettingsDialog.dialogEl.open, false);
    assert.equal(n1.values.input_text, "updated text");
    assert.equal(canvasSDK.nodeEls.get(n1.id).querySelector('.mf-port-row[data-port-name="input_text"] input').value, "updated text");
    assert.equal(canvasSDK.nodeEls.get(n1.id).querySelector('.mf-port-row[data-port-name="input_flag"] input').checked, false);

    // Right-click -> run
    header.dispatchEvent(createEvent("contextmenu", { button: 2, target: header }));
    nodeMenu._btnRun.click();
    assert.deepEqual(runCalls, [n1.id]);

    // Double-click node header closes open NodeMenu, selects node, opens NodeSettingsDialog, & focuses first input
    header.dispatchEvent(createEvent("contextmenu", { button: 2, target: header }));
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);
    const dblHeaderEvt = createEvent("dblclick", { button: 0, target: header });
    header.dispatchEvent(dblHeaderEvt);
    assert.equal(dblHeaderEvt.defaultPrevented, true);
    assert.equal(nodeMenu.el.classList.contains("hidden"), true);
    assert.equal(nodeSettingsDialog.dialogEl.open, true);
    assert.equal(env.document.activeElement?.id, "ns-input-input_text");
    nodeSettingsDialog.close();

    // Double-click port label in body opens NodeSettingsDialog
    const portNameEl = canvasSDK.nodeEls.get(n1.id).querySelector('.mf-port-row[data-port-name="input_text"] .mf-port-name');
    portNameEl.dispatchEvent(createEvent("dblclick", { button: 0, target: portNameEl }));
    assert.equal(nodeSettingsDialog.dialogEl.open, true);
    nodeSettingsDialog.close();

    // Double-click interactive exclusions (input, checkbox, socket, output panel) must NOT open settings
    const inlineInput = canvasSDK.nodeEls.get(n1.id).querySelector('.mf-port-row[data-port-name="input_text"] input');
    const inputEvt = createEvent("dblclick", { button: 0, target: inlineInput });
    inlineInput.dispatchEvent(inputEvt);
    assert.equal(nodeSettingsDialog.dialogEl.open, false);
    assert.equal(inputEvt.defaultPrevented, false);

    const inlineCheck = canvasSDK.nodeEls.get(n1.id).querySelector('.mf-port-row[data-port-name="input_flag"] input');
    inlineCheck.dispatchEvent(createEvent("dblclick", { button: 0, target: inlineCheck }));
    assert.equal(nodeSettingsDialog.dialogEl.open, false);

    const outSock = canvasSDK.nodeEls.get(n1.id).querySelector('.mf-socket[data-direction="output"]');
    outSock.dispatchEvent(createEvent("dblclick", { button: 0, target: outSock }));
    assert.equal(nodeSettingsDialog.dialogEl.open, false);

    store.setNodeViewData(n1.id, {
      kind: "data",
      port: "input_text",
      payload: { python_type: "str", length: 2, data: "hi", truncated: false },
    });
    env.flushAllRaf();
    const outScroll = canvasSDK.nodeEls.get(n1.id).querySelector(".mf-node-output-scroll");
    outScroll.dispatchEvent(createEvent("dblclick", { button: 0, target: outScroll }));
    assert.equal(nodeSettingsDialog.dialogEl.open, false);

    // Double-click ignored while wire drag is active
    canvasSDK._wireDrag = { sourceId: n1.id };
    header.dispatchEvent(createEvent("dblclick", { button: 0, target: header }));
    assert.equal(nodeSettingsDialog.dialogEl.open, false);
    canvasSDK._wireDrag = null;

    // Double-click when canvas is locked still opens NodeSettingsDialog in read-only mode
    store.setLocked(true);
    header.dispatchEvent(createEvent("dblclick", { button: 0, target: header }));
    assert.equal(nodeSettingsDialog.dialogEl.open, true);
    assert.equal(nodeSettingsDialog._btnApply.disabled, true);
    assert.equal(nodeSettingsDialog._btnReset.disabled, true);
    assert.match(nodeSettingsDialog._noteEl.textContent, /locked/i);
    nodeSettingsDialog.close();
    store.setLocked(false);

    // Double-click node with zero inputs opens clean empty-fields dialog
    store.setSchemas([
      ...TEST_SCHEMAS,
      { type_name: "ZeroIn", description: "No inputs", is_async: false, inputs: [], outputs: [] },
    ]);
    const nZero = store.addNode("ZeroIn", 420, 200);
    env.flushAllRaf();
    const zeroHeader = canvasSDK.nodeEls.get(nZero.id).querySelector(".mf-node-header");
    zeroHeader.dispatchEvent(createEvent("dblclick", { button: 0, target: zeroHeader }));
    assert.equal(nodeSettingsDialog.dialogEl.open, true);
    assert.ok(nodeSettingsDialog._fieldsEl.querySelector(".ns-empty"));
    assert.equal(nodeSettingsDialog._btnApply.disabled, true);
    nodeSettingsDialog.close();
  } finally {
    ctx.env.dispose();
  }
});

test("Bulk load (250 nodes, 400 edges) accuracy & steady-state DOM read/query perf budgets", () => {
  const ctx = setupStudio();
  try {
    const { env, store, viewport, canvasSDK } = ctx;

    const nodes = [];
    const edges = [];
    for (let i = 0; i < 250; i++) {
      const col = i % 10;
      const row = Math.floor(i / 10);
      nodes.push({
        id: `n${i + 1}`,
        type: "DualIn",
        x: col * 320,
        y: row * 220,
        values: {},
      });
    }
    let eSeq = 1;
    for (let i = 0; i < 249 && edges.length < 400; i++) {
      edges.push({
        id: `e${eSeq++}`,
        source: `n${i + 1}`,
        source_port: "output_out",
        target: `n${i + 2}`,
        target_port: "input_a",
      });
      if (i + 10 < 250 && edges.length < 400) {
        edges.push({
          id: `e${eSeq++}`,
          source: `n${i + 1}`,
          source_port: "output_out",
          target: `n${i + 11}`,
          target_port: "input_b",
        });
      }
    }

    store.loadJSON({ version: 1, nodes, edges });
    env.flushAllRaf();

    assert.equal(canvasSDK.nodeEls.size, 250);
    assert.equal(canvasSDK.edgeEls.size, edges.length);

    // Spot-check geometry accuracy across loaded graph
    for (const eid of ["e1", "e100", `e${edges.length}`]) {
      assertEdgeEndpointParity(test, ctx, eid, 0.5);
    }

    // 1. Steady-state node drag telemetry (30 frames)
    const dragNodeEl = canvasSDK.nodeEls.get("n15");
    const header = dragNodeEl.querySelector(".mf-node-header");
    header.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 1900, clientY: 250, target: header }));
    env.metrics.reset();
    for (let f = 1; f <= 30; f++) {
      env.window.dispatchEvent(createEvent("pointermove", { clientX: 1900 + f * 5, clientY: 250 + f * 3 }));
      env.flushAllRaf();
    }
    const dragMetrics = { ...env.metrics };
    env.window.dispatchEvent(createEvent("pointerup", { button: 0 }));
    env.flushAllRaf();
    assertEdgeEndpointParity(test, ctx, store.getEdgesForNode("n15")[0].id, 0.5);

    // 2. Steady-state wire drag telemetry (30 frames)
    const srcSock = getLiveSocketScreenCenter(env, canvasSDK, "n249", "output_out", "output");
    srcSock.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: srcSock.x, clientY: srcSock.y, target: srcSock.el }));
    env.flushAllRaf();
    env.metrics.reset();
    for (let f = 1; f <= 30; f++) {
      env.window.dispatchEvent(createEvent("pointermove", { clientX: srcSock.x + f * 4, clientY: srcSock.y + f * 2 }));
      env.flushAllRaf();
    }
    const wireMetrics = { ...env.metrics };
    env.window.dispatchEvent(createEvent("pointerup", { button: 0, clientX: srcSock.x + 120, clientY: srcSock.y + 60 }));
    env.flushAllRaf();

    // 3. Steady-state viewport pan telemetry (30 frames)
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 400, clientY: 400, target: env.stageEl }));
    env.metrics.reset();
    for (let f = 1; f <= 30; f++) {
      env.stageEl.dispatchEvent(createEvent("pointermove", { clientX: 400 + f * 8, clientY: 400 + f * 4, target: env.stageEl }));
      env.flushAllRaf();
    }
    const panMetrics = { ...env.metrics };
    env.stageEl.dispatchEvent(createEvent("pointerup", { button: 0, target: env.stageEl }));

    // Phase 3 + Phase 4 strict budgets: zero DOM layout/style/query reads across steady-state frames
    assert.equal(wireMetrics.querySelectorAllCalls, 0, `Wire drag called querySelectorAll ${wireMetrics.querySelectorAllCalls} times`);
    assert.equal(wireMetrics.getBoundingClientRectCalls, 0, `Wire drag read getBoundingClientRect ${wireMetrics.getBoundingClientRectCalls} times`);

    assert.equal(dragMetrics.getBoundingClientRectCalls, 0, `Node drag read getBoundingClientRect ${dragMetrics.getBoundingClientRectCalls} times`);
    assert.equal(dragMetrics.offsetSizeCalls, 0, `Node drag read offsetSize ${dragMetrics.offsetSizeCalls} times`);
    assert.equal(dragMetrics.getComputedStyleCalls, 0, `Node drag read getComputedStyle ${dragMetrics.getComputedStyleCalls} times`);

    assert.equal(panMetrics.getBoundingClientRectCalls, 0, `Pan read getBoundingClientRect ${panMetrics.getBoundingClientRectCalls} times`);
    assert.equal(panMetrics.offsetSizeCalls, 0, `Pan read offsetSize ${panMetrics.offsetSizeCalls} times`);
    assert.equal(panMetrics.getComputedStyleCalls, 0, `Pan read getComputedStyle ${panMetrics.getComputedStyleCalls} times`);
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK wire interactions: one-click select and right-click round delete button at exact cursor position", () => {
  const ctx = setupStudio();
  try {
    const { env, store, viewport, canvasSDK, nodeMenu, notifications } = ctx;
    const n1 = store.addNode("Source", 100, 120);
    const n2 = store.addNode("DualIn", 500, 140);
    const { edge: e1 } = store.addEdge(n1.id, "output_text", n2.id, "input_a");
    const { edge: e2 } = store.addEdge(n1.id, "output_text", n2.id, "input_b");
    env.flushAllRaf();

    const deleteBtn = env.stageEl.querySelector(".mf-wire-delete-btn");
    assert.ok(deleteBtn, "Round wire delete button should be mounted inside stageEl");
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // 1. One-click selects the wire and does NOT open the right-click delete button
    const e1Entry = canvasSDK.edgeEls.get(e1.id);
    e1Entry.hit.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 520, clientY: 180, target: e1Entry.hit }));
    e1Entry.hit.dispatchEvent(createEvent("click", { button: 0, clientX: 520, clientY: 180, target: e1Entry.hit }));
    assert.deepEqual(store.selected, { kind: "edge", id: e1.id });
    assert.equal(e1Entry.group.classList.contains("selected"), true);
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // Clicking empty stage deselects
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 0, target: env.stageEl }));
    assert.equal(store.selected, null);
    assert.equal(e1Entry.group.classList.contains("selected"), false);

    // 2. Plain click event on another wire selects it
    const e2Entry = canvasSDK.edgeEls.get(e2.id);
    e2Entry.hit.dispatchEvent(createEvent("click", { button: 0, clientX: 540, clientY: 220, target: e2Entry.hit }));
    assert.deepEqual(store.selected, { kind: "edge", id: e2.id });
    assert.equal(e2Entry.group.classList.contains("selected"), true);

    // 3. Right-click on exact wire position opens round delete icon centered at that exact point
    const clickX = 584;
    const clickY = 216;
    const ctxEvt = createEvent("contextmenu", { button: 2, clientX: clickX, clientY: clickY, target: e1Entry.hit });
    e1Entry.hit.dispatchEvent(ctxEvt);
    assert.equal(ctxEvt.defaultPrevented, true);
    assert.deepEqual(store.selected, { kind: "edge", id: e1.id });
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    assert.equal(deleteBtn.disabled, false);

    const rect1 = deleteBtn.getBoundingClientRect();
    assert.equal(rect1.width, 30);
    assert.equal(rect1.height, 30);
    assert.ok(Math.abs(rect1.left + rect1.width / 2 - clickX) <= 1);
    assert.ok(Math.abs(rect1.top + rect1.height / 2 - clickY) <= 1);

    // Pan & zoom keeps round delete button anchored to the exact world point and scaled uniformly
    const worldAnchor = viewport.clientToWorld(clickX, clickY);
    viewport.setTransform(48, -32, 1.5);
    const stageRect = env.getStageRectValues();
    const expectedScreenX = stageRect.left + worldAnchor.x * viewport.scale + viewport.x;
    const expectedScreenY = stageRect.top + worldAnchor.y * viewport.scale + viewport.y;
    const rectZoomed = deleteBtn.getBoundingClientRect();
    assert.ok(Math.abs(rectZoomed.width - 45) <= 0.1);
    assert.ok(Math.abs(rectZoomed.height - 45) <= 0.1);
    assert.ok(Math.abs(rectZoomed.left + rectZoomed.width / 2 - expectedScreenX) <= 1);
    assert.ok(Math.abs(rectZoomed.top + rectZoomed.height / 2 - expectedScreenY) <= 1);

    viewport.setTransform(0, 0, 0.5);
    const rectZoomedOut = deleteBtn.getBoundingClientRect();
    assert.ok(Math.abs(rectZoomedOut.width - 15) <= 0.1);
    assert.ok(Math.abs(rectZoomedOut.height - 15) <= 0.1);

    // 4. Clicking the round delete button deletes e1 and restores unwired input state
    deleteBtn.click();
    env.flushAllRaf();
    assert.equal(store.edges.has(e1.id), false);
    assert.equal(deleteBtn.classList.contains("hidden"), true);
    assert.equal(store.selected, null);
    assert.equal(
      canvasSDK.nodeEls.get(n2.id).querySelector('.mf-port-row.in[data-port-name="input_a"]').classList.contains("wired"),
      false
    );
    assert.equal(store.edges.has(e2.id), true);

    // 5. Dismissal flows: left-click wire, Escape, outside click, node move, node context menu
    viewport.reset();
    e2Entry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);

    // Left-click on the wire closes delete button while keeping wire selected
    e2Entry.hit.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), true);
    assert.deepEqual(store.selected, { kind: "edge", id: e2.id });

    // Escape closes it (even when locked)
    e2Entry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    env.window.dispatchEvent(createEvent("keydown", { key: "Escape" }));
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // Outside pointerdown closes it
    e2Entry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    env.window.dispatchEvent(createEvent("pointerdown", { button: 0, target: env.document.body }));
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // Moving a connected node closes it
    e2Entry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    store.moveNode(n1.id, 130, 140);
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // Right-clicking a node opens NodeMenu and closes the wire delete button
    e2Entry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    const n1Header = canvasSDK.nodeEls.get(n1.id).querySelector(".mf-node-header");
    n1Header.dispatchEvent(createEvent("contextmenu", { button: 2, target: n1Header }));
    assert.equal(deleteBtn.classList.contains("hidden"), true);
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);
    nodeMenu.close();

    // 6. Locked canvas disables the round delete button and prevents deletion until unlocked
    store.setLocked(true);
    e2Entry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 600, clientY: 250, target: e2Entry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    assert.equal(deleteBtn.disabled, true);
    deleteBtn.click();
    // Also verify direct click event dispatch while locked cannot remove the wire
    deleteBtn.dispatchEvent(createEvent("click", { button: 0, target: deleteBtn }));
    assert.equal(store.edges.has(e2.id), true);
    assert.ok(notifications.some((n) => n.kind === "error" && /unlock/i.test(n.msg)));

    store.setLocked(false);
    assert.equal(deleteBtn.disabled, false);
    deleteBtn.click();
    assert.equal(store.edges.has(e2.id), false);
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // 7. Edge cases: inline input click closes delete button, switching wires, clamping, offscreen hide, wire replacement
    const { edge: eA } = store.addEdge(n1.id, "output_text", n2.id, "input_a");
    const { edge: eB } = store.addEdge(n1.id, "output_text", n2.id, "input_b");
    env.flushAllRaf();
    const eAEntry = canvasSDK.edgeEls.get(eA.id);
    const eBEntry = canvasSDK.edgeEls.get(eB.id);

    // Clicking an inline input or checkbox on a node dismisses the wire delete button
    eAEntry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 540, clientY: 190, target: eAEntry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    const inlineInput = canvasSDK.nodeEls.get(n1.id).querySelector(".mf-port-input");
    inlineInput.dispatchEvent(createEvent("pointerdown", { button: 0, target: inlineInput }));
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    eAEntry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 540, clientY: 190, target: eAEntry.hit }));
    assert.equal(deleteBtn.classList.contains("hidden"), false);
    const inlineCheckbox = canvasSDK.nodeEls.get(n1.id).querySelector(".mf-port-checkbox");
    inlineCheckbox.dispatchEvent(createEvent("pointerdown", { button: 0, target: inlineCheckbox }));
    assert.equal(deleteBtn.classList.contains("hidden"), true);

    // Right-clicking wire eA then immediately right-clicking wire eB switches target & position
    eAEntry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 500, clientY: 180, target: eAEntry.hit }));
    eBEntry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: 640, clientY: 270, target: eBEntry.hit }));
    assert.deepEqual(store.selected, { kind: "edge", id: eB.id });
    const rectSwitch = deleteBtn.getBoundingClientRect();
    assert.ok(Math.abs(rectSwitch.left + rectSwitch.width / 2 - 640) <= 1);
    assert.ok(Math.abs(rectSwitch.top + rectSwitch.height / 2 - 270) <= 1);

    // Panning wire click point offscreen hides button (visibility: hidden), panning back restores visible
    viewport.setTransform(-2000, 0, 1);
    assert.equal(deleteBtn.style.visibility, "hidden");
    viewport.reset();
    assert.equal(deleteBtn.style.visibility, "visible");

    // Stage-edge clamping keeps round button within [4, stageWidth - 34]
    const sr = env.getStageRectValues();
    eBEntry.hit.dispatchEvent(createEvent("contextmenu", { button: 2, clientX: sr.left + 2, clientY: sr.top + 2, target: eBEntry.hit }));
    const clampedRect = deleteBtn.getBoundingClientRect();
    assert.equal(clampedRect.left, sr.left + 4);
    assert.equal(clampedRect.top, sr.top + 4);

    // Replacing an existing edge (via addEdge from another compatible source on same target port) closes the delete button
    const n3 = store.addNode("Source", 100, 340);
    env.flushAllRaf();
    const resReplace = store.addEdge(n3.id, "output_text", n2.id, "input_b");
    assert.equal(resReplace.ok, true);
    assert.equal(deleteBtn.classList.contains("hidden"), true);
  } finally {
    ctx.env.dispose();
  }
});

test("ViewportController.fitBounds: frames off-screen and wide multi-node graphs with cached stageRect", () => {
  const ctx = setupStudio();
  try {
    const { env, store, viewport, canvasSDK } = ctx;

    // 1. Empty graph resets to (0, 0, 1)
    viewport.setTransform(180, -90, 1.4);
    viewport.fitBounds([]);
    assert.equal(viewport.x, 0);
    assert.equal(viewport.y, 0);
    assert.equal(viewport.scale, 1);

    // 2. Single off-screen node centers cleanly at 100% scale (no over-zoom above 1.0)
    const n1 = store.addNode("Source", 2200, 1400);
    env.flushAllRaf();
    const b1 = canvasSDK.getNodeBounds(n1.id);
    env.metrics.reset();
    viewport.fitBounds([b1], { padding: 56 });
    assert.equal(env.metrics.getBoundingClientRectCalls, 0);
    assert.equal(viewport.scale, 1);

    const stageRect = env.getStageRectValues();
    const nodeScreenCx = viewport.x + (b1.x + b1.width / 2) * viewport.scale;
    const nodeScreenCy = viewport.y + (b1.y + b1.height / 2) * viewport.scale;
    assert.ok(Math.abs(nodeScreenCx - stageRect.width / 2) < 1);
    assert.ok(Math.abs(nodeScreenCy - stageRect.height / 2) < 1);

    // 3. Wide multi-node graph zooms out within [minScale, 1.0] so all nodes sit inside stage bounds
    const n2 = store.addNode("DualIn", -600, -300);
    env.flushAllRaf();
    const allBounds = [canvasSDK.getNodeBounds(n1.id), canvasSDK.getNodeBounds(n2.id)];
    viewport.fitBounds(allBounds, { padding: 48 });
    assert.ok(viewport.scale >= viewport.minScale && viewport.scale < 1);

    for (const b of allBounds) {
      const left = viewport.x + b.x * viewport.scale;
      const top = viewport.y + b.y * viewport.scale;
      const right = left + b.width * viewport.scale;
      const bottom = top + b.height * viewport.scale;
      assert.ok(left >= 0 && top >= 0 && right <= stageRect.width && bottom <= stageRect.height);
    }

    // 4. Extreme spread clamps at minScale
    viewport.fitBounds([
      { x: 0, y: 0, width: 256, height: 140 },
      { x: 10000, y: 8000, width: 256, height: 140 },
    ]);
    assert.equal(viewport.scale, viewport.minScale);
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK & NodeMenu: header menu trigger button opens, toggles, switches nodes, and respects lock/drag", () => {
  const ctx = setupStudio();
  try {
    const { env, store, canvasSDK, nodeMenu, nodeSettingsDialog, runCalls } = ctx;
    const n1 = store.addNode("Source", 120, 140);
    const n2 = store.addNode("DualIn", 480, 140);
    env.flushAllRaf();

    const n1Trigger = canvasSDK.nodeEls.get(n1.id).querySelector(".mf-node-menu-trigger");
    const n2Trigger = canvasSDK.nodeEls.get(n2.id).querySelector(".mf-node-menu-trigger");
    assert.ok(n1Trigger && n2Trigger, "Node header menu trigger buttons must exist");

    // Pointerdown + dblclick on trigger must NOT start node drag or open NodeSettingsDialog
    n1Trigger.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 600, clientY: 160, target: n1Trigger }));
    env.window.dispatchEvent(createEvent("pointermove", { clientX: 740, clientY: 260 }));
    env.flushAllRaf();
    env.window.dispatchEvent(createEvent("pointerup", { button: 0 }));
    assert.equal(n1.x, 120);
    assert.equal(n1.y, 140);

    n1Trigger.dispatchEvent(createEvent("dblclick", { button: 0, target: n1Trigger }));
    assert.equal(nodeSettingsDialog.dialogEl.open, false);

    // Click trigger opens NodeMenu for n1; second click toggles it closed
    n1Trigger.click();
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);
    assert.deepEqual(store.selected, { kind: "node", id: n1.id });

    n1Trigger.click();
    assert.equal(nodeMenu.el.classList.contains("hidden"), true);

    // Open on n1, then click n2 trigger -> switches menu cleanly to n2 and runs n2
    n1Trigger.click();
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);
    n2Trigger.click();
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);
    assert.deepEqual(store.selected, { kind: "node", id: n2.id });
    nodeMenu._btnRun.click();
    assert.deepEqual(runCalls, [n2.id]);
    assert.equal(nodeMenu.el.classList.contains("hidden"), true);

    // Works while canvas is locked (menu opens with delete disabled)
    store.setLocked(true);
    n1Trigger.click();
    assert.equal(nodeMenu.el.classList.contains("hidden"), false);
    assert.equal(nodeMenu._btnDelete.disabled, true);
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK bulk load uses DocumentFragment, skips measuring unwired nodes, and recovers on invalid JSON", () => {
  const ctx = setupStudio();
  try {
    const { env, store, canvasSDK } = ctx;
    const nodes = [];
    const edges = [];
    for (let i = 1; i <= 15; i++) {
      nodes.push({ id: `n${i}`, type: "DualIn", x: i * 80, y: 100, values: {} });
    }
    for (let i = 1; i <= 9; i++) {
      edges.push({
        id: `e${i}`,
        source: `n${i}`,
        source_port: "output_out",
        target: `n${i + 1}`,
        target_port: "input_a",
      });
    }

    env.metrics.reset();
    store.loadJSON({ version: 1, nodes, edges });
    assert.equal(env.metrics.nodeLayerAppends, 1);
    assert.equal(env.metrics.wireEdgesAppends, 1);
    assert.equal(env.metrics.fragmentFlushCalls, 2);
    // Only wired nodes (n1..n10) are measured during edge flush; n11..n15 stay lazy until MiniMap/getNodeBounds
    // DualIn triggers 7 mock measureNodeMetrics calls per node during _measureNodeLayout -> 70 (vs 105 for all 15)
    assert.equal(env.metrics.measureNodeMetricsCalls, 70);
    assert.equal(canvasSDK._nodeLayouts.get("n1").dirty, false);
    assert.equal(canvasSDK._nodeLayouts.get("n15").dirty, true);

    env.flushAllRaf();
    assert.equal(canvasSDK._nodeLayouts.get("n15").dirty, false);

    // Invalid loadJSON mid-batch resets _inBatch & fragment state cleanly via finally
    assert.throws(() =>
      store.loadJSON({
        version: 1,
        nodes: [
          { id: "n1", type: "DualIn", x: 0, y: 0, values: {} },
          { id: "n2", type: "UnregisteredType", x: 100, y: 0, values: {} },
        ],
        edges: [],
      })
    );
    assert.equal(canvasSDK._inBatch, false);
    assert.equal(canvasSDK._batchNodeFrag, null);
    assert.equal(canvasSDK._batchEdgeFrag, null);

    // Subsequent addNode mounts normally into nodeLayerEl
    const added = store.addNode("Source", 20, 40);
    assert.ok(canvasSDK.nodeEls.has(added.id));
    assert.equal(canvasSDK.nodeEls.get(added.id).parentNode, env.nodeLayerEl);

    // syncSchemas (_syncGraphDOM) also flushes via DocumentFragment (nodeLayer + wireEdges)
    env.metrics.reset();
    store.syncSchemas(TEST_SCHEMAS);
    assert.equal(env.metrics.nodeLayerAppends, 1);
    assert.equal(env.metrics.wireEdgesAppends, 1);
    assert.equal(env.metrics.fragmentFlushCalls, 2);
  } finally {
    ctx.env.dispose();
  }
});

test("CanvasSDK cached node refs eliminate querySelector in reactive updates and manage .dragging + pointercancel", () => {
  const ctx = setupStudio();
  try {
    const { env, store, canvasSDK } = ctx;
    const n1 = store.addNode("Source", 60, 120);
    const n2 = store.addNode("DualIn", 380, 120);
    env.flushAllRaf();

    env.metrics.reset();
    const res = store.addEdge(n1.id, "output_text", n2.id, "input_a");
    assert.equal(res.ok, true);
    store.setNodeStatus(n1.id, "running");
    store.setNodeStatus(n1.id, "error", { durationMs: 2.1, error: "bad input" });
    store.setNodeStatus(n1.id, "done", { durationMs: 4.2 });
    store.setNodeViewData(n1.id, {
      kind: "data",
      port: "input_text",
      payload: { python_type: "str", length: 5, data: "hello", truncated: false },
    });
    store.setNodeViewRaw(n1.id, true);
    store.updateNodeValues(n1.id, { input_text: "changed", input_flag: false });
    store.removeEdge(res.edge.id);
    env.flushAllRaf();

    assert.equal(
      env.metrics.querySelectorCalls,
      0,
      `Expected 0 querySelector calls using cached node refs, got ${env.metrics.querySelectorCalls}`
    );

    // Direct helper calls with refs=null still work via fallback
    const n1El = canvasSDK.nodeEls.get(n1.id);
    n1.error = "fallback error";
    assert.equal(syncNodeStatusDom(n1El, n1), true);
    assert.equal(n1El.querySelector(".mf-node-error-strip").textContent, "fallback error");
    n1.values.input_text = "direct-sync";
    syncNodeInputsDom(n1El, n1, store.getSchema(n1.type));
    assert.equal(n1El.querySelector('.mf-port-row[data-port-name="input_text"] input').value, "direct-sync");
    n1.viewRaw = false;
    assert.equal(syncNodeViewDom(n1El, n1), true);

    // .dragging class added on pointerdown and removed on pointerup & pointercancel
    const header = n1El.querySelector(".mf-node-header");
    header.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 350, clientY: 135, target: header }));
    assert.equal(n1El.classList.contains("dragging"), true);
    env.window.dispatchEvent(createEvent("pointermove", { clientX: 390, clientY: 155 }));
    env.window.dispatchEvent(createEvent("pointercancel", { button: 0 }));
    assert.equal(n1El.classList.contains("dragging"), false);
    assert.equal(n1.x, 100);
    assert.equal(n1.y, 140);

    // Wire drag cleans up cleanly on pointercancel
    const outSock = getLiveSocketScreenCenter(env, canvasSDK, n1.id, "output_text", "output");
    outSock.el.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: outSock.x, clientY: outSock.y, target: outSock.el }));
    assert.ok(canvasSDK._wireDrag);
    env.window.dispatchEvent(createEvent("pointercancel", { clientX: outSock.x + 50, clientY: outSock.y }));
    assert.equal(canvasSDK._wireDrag, null);
    assert.equal(env.wirePreviewEl.classList.contains("hidden"), true);
  } finally {
    ctx.env.dispose();
  }
});

test("ViewportController coalesces pan frames, flushes flick-pans, skips backgroundSize on pan, and updates wheel synchronously", () => {
  const ctx = setupStudio();
  try {
    const { env, viewport } = ctx;
    env.metrics.reset();

    // 10 rapid pan moves before rAF flush schedule only 1 rAF with 0 cancelAnimationFrame churn and 0 backgroundSize writes
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 400, clientY: 300, target: env.stageEl }));
    for (let i = 1; i <= 10; i++) {
      env.stageEl.dispatchEvent(createEvent("pointermove", { clientX: 400 + i * 7, clientY: 300 + i * 4, target: env.stageEl }));
    }
    assert.equal(env.metrics.rafScheduleCalls, 1);
    assert.equal(env.metrics.rafCancelCalls, 0);
    env.flushAllRaf();
    assert.equal(viewport.x, 70);
    assert.equal(viewport.y, 40);
    assert.equal(env.metrics.backgroundSizeWrites, 0);

    // Fast flick-pan: pointermove immediately followed by pointerup WITHOUT flushAllRaf flushes synchronously
    env.stageEl.dispatchEvent(createEvent("pointermove", { clientX: 520, clientY: 360, target: env.stageEl }));
    env.stageEl.dispatchEvent(createEvent("pointerup", { button: 0, target: env.stageEl }));
    assert.equal(viewport.x, 120);
    assert.equal(viewport.y, 60);
    assert.equal(viewport._raf, null);
    env.flushAllRaf();

    // Programmatic centerOn cancels any pending pan rAF so stale frame cannot overwrite
    env.stageEl.dispatchEvent(createEvent("pointerdown", { button: 0, clientX: 400, clientY: 300, target: env.stageEl }));
    env.stageEl.dispatchEvent(createEvent("pointermove", { clientX: 900, clientY: 700, target: env.stageEl }));
    const cancelsBefore = env.metrics.rafCancelCalls;
    viewport.centerOn(100, 100);
    assert.ok(env.metrics.rafCancelCalls > cancelsBefore);
    env.flushAllRaf();
    const centered = viewport.clientToWorld(264 + 1016 / 2, 400);
    assert.ok(Math.abs(centered.x - 100) < 1e-6);
    assert.ok(Math.abs(centered.y - 100) < 1e-6);
    env.stageEl.dispatchEvent(createEvent("pointerup", { button: 0, target: env.stageEl }));

    // Wheel zoom updates transform & backgroundSize synchronously
    const bgBefore = env.metrics.backgroundSizeWrites;
    env.stageEl.dispatchEvent(createEvent("wheel", { clientX: 500, clientY: 350, deltaY: -120, target: env.stageEl }));
    assert.ok(viewport.scale > 1);
    assert.equal(env.metrics.backgroundSizeWrites, bgBefore + 1);
  } finally {
    ctx.env.dispose();
  }
});
