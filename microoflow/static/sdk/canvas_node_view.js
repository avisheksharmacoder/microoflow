import { copyTextSafe, createEl, createSvgIcon } from "./dom.js";
import { getRenderer } from "./renderers/index.js";

function buildMenuTriggerIcon() {
  return createSvgIcon(
    "0 0 24 24",
    [
      { tag: "circle", attrs: { cx: 5, cy: 12, r: 2 } },
      { tag: "circle", attrs: { cx: 12, cy: 12, r: 2 } },
      { tag: "circle", attrs: { cx: 19, cy: 12, r: 2 } },
    ],
    { fill: "currentColor", stroke: null, "stroke-width": null, "stroke-linecap": null, "stroke-linejoin": null }
  );
}

function buildToggleSourceIcon() {
  return createSvgIcon("0 0 24 24", [
    { tag: "polyline", attrs: { points: "16 18 22 12 16 6" } },
    { tag: "polyline", attrs: { points: "8 6 2 12 8 18" } },
  ]);
}

function buildCopyIcon() {
  return createSvgIcon("0 0 24 24", [
    { tag: "rect", attrs: { x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 } },
    { tag: "path", attrs: { d: "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" } },
  ]);
}

function buildExpandIcon() {
  return createSvgIcon("0 0 24 24", [
    { tag: "polyline", attrs: { points: "15 3 21 3 21 9" } },
    { tag: "polyline", attrs: { points: "9 21 3 21 3 15" } },
    { tag: "line", attrs: { x1: 21, y1: 3, x2: 14, y2: 10 } },
    { tag: "line", attrs: { x1: 3, y1: 21, x2: 10, y2: 14 } },
  ]);
}

function createInlineInput(node, port, { store, onCloseWireDelete }) {
  const val = node.values[port.name];

  if (port.type_kind === "bool") {
    const cb = createEl("input", "mf-port-checkbox");
    cb.type = "checkbox";
    cb.checked = typeof val === "string"
      ? ["true", "1", "yes"].includes(val.trim().toLowerCase())
      : Boolean(val);
    cb.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      onCloseWireDelete();
    });
    cb.addEventListener("change", () => store.setNodeValue(node.id, port.name, cb.checked));
    return cb;
  }

  const input = createEl("input", "mf-port-input");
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
    onCloseWireDelete();
  });
  input.addEventListener("input", () => {
    store.setNodeValue(node.id, port.name, input.value);
  });
  return input;
}

function createInputPortRow(node, port, ctx) {
  const row = createEl("div", "mf-port-row in");
  row.dataset.portName = port.name;
  row.dataset.direction = "input";

  const socket = createEl("span", "mf-socket");
  socket.dataset.nodeId = node.id;
  socket.dataset.portName = port.name;
  socket.dataset.direction = "input";
  socket.dataset.typeKind = port.type_kind;
  socket.title = `${port.label}: ${port.type_label}`;
  ctx.socketMap.inputs.set(port.name, socket);

  socket.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    ctx.onCloseWireDelete();
    if (ctx.store.locked) return;
    const incoming = ctx.store.getIncomingEdge(node.id, port.name);
    if (!incoming) return;
    const { source, source_port } = incoming;
    ctx.store.removeEdge(incoming.id);
    ctx.onBeginWireDrag(source, source_port, e.clientX, e.clientY);
  });

  const content = createEl("div", "mf-port-content");
  const labelRow = createEl("div", "mf-port-label-row");
  labelRow.append(
    createEl("span", "mf-port-name", port.label),
    createEl("span", "mf-port-type", port.type_label)
  );
  const wiredBadge = createEl("span", "mf-port-wired-badge", "connected");
  const inputWrap = createEl("div", "mf-port-input-wrap");
  const controlEl = createInlineInput(node, port, ctx);
  inputWrap.appendChild(controlEl);
  ctx.refs?.inputRows?.set(port.name, row);
  ctx.refs?.inputControls?.set(port.name, controlEl);

  content.append(labelRow, wiredBadge, inputWrap);
  row.append(socket, content);
  return row;
}

function createOutputPortRow(node, port, ctx) {
  const row = createEl("div", "mf-port-row out");
  row.dataset.portName = port.name;
  row.dataset.direction = "output";

  const content = createEl("div", "mf-port-content");
  const labelRow = createEl("div", "mf-port-label-row");
  labelRow.append(
    createEl("span", "mf-port-type", port.type_label),
    createEl("span", "mf-port-name", port.label)
  );
  content.appendChild(labelRow);

  const socket = createEl("span", "mf-socket");
  socket.dataset.nodeId = node.id;
  socket.dataset.portName = port.name;
  socket.dataset.direction = "output";
  socket.dataset.typeKind = port.type_kind;
  socket.title = `${port.label}: ${port.type_label}`;
  ctx.socketMap.outputs.set(port.name, socket);

  socket.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    ctx.onCloseWireDelete();
    if (ctx.store.locked) return;
    ctx.onBeginWireDrag(node.id, port.name, e.clientX, e.clientY);
  });

  row.append(content, socket);
  return row;
}

function createViewActionBtn(className, title, iconNode) {
  const btn = createEl("button", `icon-btn mf-view-btn ${className}`);
  btn.type = "button";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.appendChild(iconNode);
  return btn;
}

function buildOutputPanel(node, { store, refs = null, onCloseWireDelete, onNotify, onOpenOutputViewer }) {
  const outputPanel = createEl("div", "mf-node-output hidden");
  const bar = createEl("div", "mf-node-output-bar");
  const meta = createEl("div", "mf-node-output-meta");
  const badgeEl = createEl("span", "mf-view-badge");
  const summaryEl = createEl("span", "mf-view-summary");
  meta.append(badgeEl, summaryEl);

  const actions = createEl("div", "mf-node-output-actions");
  const toggleBtn = createViewActionBtn("toggle-raw hidden", "Toggle Source View", buildToggleSourceIcon());
  toggleBtn.setAttribute("aria-pressed", "false");
  const copyBtn = createViewActionBtn("copy", "Copy Output", buildCopyIcon());
  const expandBtn = createViewActionBtn("expand", "Expand Output", buildExpandIcon());
  actions.append(toggleBtn, copyBtn, expandBtn);

  bar.append(meta, actions);
  const scroll = createEl("div", "mf-node-output-scroll");
  outputPanel.append(bar, scroll);

  if (refs) {
    refs.outputEl = outputPanel;
    refs.outputToggleBtn = toggleBtn;
    refs.outputBadgeEl = badgeEl;
    refs.outputSummaryEl = summaryEl;
    refs.outputScrollEl = scroll;
  }

  outputPanel.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    onCloseWireDelete();
  });
  outputPanel.addEventListener("contextmenu", (e) => e.stopPropagation());

  toggleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const cur = store.nodes.get(node.id);
    if (!cur?.viewData) return;
    store.setNodeViewRaw(node.id, !cur.viewRaw);
  });

  copyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const cur = store.nodes.get(node.id);
    if (!cur?.viewData?.payload) return;
    const renderer = getRenderer(cur.viewData.kind);
    const text = renderer.getCopyText(cur.viewData.payload);
    copyTextSafe(text, {
      onSuccess: () => onNotify("Copied output to clipboard"),
      onError: () => onNotify("Clipboard copy failed", "error"),
    });
  });

  expandBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    onOpenOutputViewer(node.id);
  });

  return outputPanel;
}

export function buildNodeCardElement(node, schema, ctx) {
  const el = createEl("div", "mf-node");
  if (schema.view_kind) {
    el.classList.add("mf-node-view");
    el.dataset.viewKind = schema.view_kind;
  }
  el.dataset.nodeId = node.id;
  el.dataset.status = node.status;
  el.style.transform = `translate3d(${node.x}px, ${node.y}px, 0)`;

  const header = createEl("div", "mf-node-header");
  const titleWrap = createEl("div", "mf-node-title-wrap");
  titleWrap.append(createEl("span", "mf-status-dot"), createEl("span", "mf-node-title", schema.type_name));

  const headerRight = createEl("div", "mf-node-header-right");
  const meta = createEl("span", "mf-node-meta");
  const menuTrigger = createEl("button", "icon-btn mf-node-menu-trigger");
  menuTrigger.type = "button";
  menuTrigger.title = "Node Actions (Run / Settings / Delete)";
  menuTrigger.setAttribute("aria-label", "Node Actions");
  menuTrigger.appendChild(buildMenuTriggerIcon());
  headerRight.append(meta, menuTrigger);
  header.append(titleWrap, headerRight);

  menuTrigger.addEventListener("pointerdown", (e) => e.stopPropagation());
  menuTrigger.addEventListener("dblclick", (e) => e.stopPropagation());
  menuTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    ctx.onCloseWireDelete();
    ctx.store.emit("node:menu:toggle", { nodeId: node.id, event: e });
  });

  header.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    ctx.store.select({ kind: "node", id: node.id });
    if (ctx.store.locked) return;
    ctx.onStartNodeDrag(node, e);
  });

  el.addEventListener("pointerdown", (e) => {
    if (e.button === 0) {
      ctx.store.select({ kind: "node", id: node.id });
    }
  });

  el.addEventListener("contextmenu", (e) => {
    if (e.target.closest('input:not([type="checkbox"]), textarea, select')) return;
    e.preventDefault();
    e.stopPropagation();
    ctx.store.select({ kind: "node", id: node.id });
    ctx.store.emit("node:contextmenu", { nodeId: node.id, event: e });
  });

  el.addEventListener("dblclick", (e) => {
    if (ctx.isWireDragging()) return;
    const targetEl = e.target?.closest ? e.target : e.target?.parentElement;
    if (targetEl?.closest("input, textarea, select, button, a, label, .mf-socket, .mf-node-output")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    ctx.store.select({ kind: "node", id: node.id });
    ctx.store.emit("node:dblclick", { nodeId: node.id, event: e });
    ctx.onOpenNodeSettings(node.id);
  });

  const body = createEl("div", "mf-node-body");
  const inCol = createEl("div", "mf-ports-col mf-ports-in");
  for (const port of schema.inputs) {
    inCol.appendChild(createInputPortRow(node, port, ctx));
  }
  const outCol = createEl("div", "mf-ports-col mf-ports-out");
  for (const port of schema.outputs) {
    outCol.appendChild(createOutputPortRow(node, port, ctx));
  }
  body.append(inCol, outCol);

  const outputPanel = buildOutputPanel(node, ctx);
  const errStrip = createEl("div", "mf-node-error-strip hidden");

  if (ctx.refs) {
    ctx.refs.metaEl = meta;
    ctx.refs.errorStripEl = errStrip;
  }

  el.append(header, body, outputPanel, errStrip);
  return el;
}

export function syncNodeStatusDom(el, node, refs = null) {
  el.dataset.status = node.status;

  const meta = refs?.metaEl ?? el.querySelector(".mf-node-meta");
  if (meta) {
    meta.textContent = node.durationMs !== null ? `${node.durationMs}ms` : "";
  }

  const errStrip = refs?.errorStripEl ?? el.querySelector(".mf-node-error-strip");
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
  const outputEl = refs?.outputEl ?? el.querySelector(".mf-node-output");
  if (outputEl && node.viewData === null && !outputEl.classList.contains("hidden")) {
    const scrollEl = refs?.outputScrollEl ?? outputEl.querySelector(".mf-node-output-scroll");
    if (scrollEl) scrollEl.textContent = "";
    outputEl.classList.add("hidden");
    layoutChanged = true;
  }
  return layoutChanged;
}

export function syncNodeViewDom(el, node, refs = null) {
  const outputEl = refs?.outputEl ?? el.querySelector(".mf-node-output");
  if (!outputEl) return false;

  const scrollEl = refs?.outputScrollEl ?? outputEl.querySelector(".mf-node-output-scroll");
  if (!node.viewData || !node.viewData.payload) {
    if (!outputEl.classList.contains("hidden")) {
      if (scrollEl) scrollEl.textContent = "";
      outputEl.classList.add("hidden");
      return true;
    }
    return false;
  }

  const renderer = getRenderer(node.viewData.kind);
  const canToggleRaw = renderer.supportsRawToggle();
  const isRaw = canToggleRaw && Boolean(node.viewRaw);
  const toggleBtn = refs?.outputToggleBtn ?? outputEl.querySelector(".mf-view-btn.toggle-raw");
  if (toggleBtn) {
    const labels = typeof renderer.getModeLabels === "function"
      ? renderer.getModeLabels()
      : { rendered: "Rendered", raw: "Raw" };
    toggleBtn.classList.toggle("hidden", !canToggleRaw);
    toggleBtn.classList.toggle("active", isRaw);
    toggleBtn.setAttribute("aria-pressed", String(isRaw));
    toggleBtn.title = isRaw ? `Show ${labels.rendered}` : `Show ${labels.raw}`;
  }
  const badgeEl = refs?.outputBadgeEl ?? outputEl.querySelector(".mf-view-badge");
  const summaryEl = refs?.outputSummaryEl ?? outputEl.querySelector(".mf-view-summary");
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
  return true;
}

export function syncNodeInputsDom(el, node, schema, refs = null) {
  for (const port of schema.inputs) {
    const cachedControl = refs?.inputControls?.get(port.name) || null;
    const val = node.values[port.name];
    if (port.type_kind === "bool") {
      const cb = cachedControl ?? el.querySelector(`.mf-port-row.in[data-port-name="${CSS.escape(port.name)}"] .mf-port-checkbox`);
      if (cb) {
        cb.checked = typeof val === "string"
          ? ["true", "1", "yes"].includes(val.trim().toLowerCase())
          : Boolean(val);
      }
    } else {
      const input = cachedControl ?? el.querySelector(`.mf-port-row.in[data-port-name="${CSS.escape(port.name)}"] .mf-port-input`);
      if (input) {
        input.value = val !== null && val !== undefined ? String(val) : "";
      }
    }
  }
}

