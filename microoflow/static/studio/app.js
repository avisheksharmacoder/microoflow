import { CanvasSDK } from "../sdk/canvas.js";
import { MiniMap } from "../sdk/minimap.js";
import { NodeMenu, NodeSettingsDialog } from "../sdk/node_menu.js";
import { OutputViewerDialog } from "../sdk/output_viewer.js";
import { VIEW_META } from "../sdk/renderers/base.js";
import { GraphStore } from "../sdk/store.js";
import { ViewportController } from "../sdk/viewport.js";
import { WorkflowsPanel } from "../sdk/workflows_panel.js";

const SETTINGS_KEY = "microoflow_settings_v1";
const HOT_STATE_KEY = "microoflow_hot_state_v1";

const el = {
  studioTitle: document.getElementById("studio-title"),
  leftPane: document.getElementById("left-pane"),
  collapsedControls: document.getElementById("collapsed-controls"),
  btnPaneCollapse: document.getElementById("btn-pane-collapse"),
  btnPaneExpand: document.getElementById("btn-pane-expand"),
  btnSettings: document.getElementById("btn-settings"),
  btnSettingsCollapsed: document.getElementById("btn-settings-collapsed"),
  nodeSearch: document.getElementById("node-search"),
  paletteList: document.getElementById("palette-list"),
  savedWorkflowsList: document.getElementById("saved-workflows-list"),
  savedWorkflowsCount: document.getElementById("saved-workflows-count"),

  stage: document.getElementById("canvas-stage"),
  world: document.getElementById("canvas-world"),
  wireEdges: document.getElementById("wire-edges"),
  wirePreview: document.getElementById("wire-preview"),
  nodeLayer: document.getElementById("node-layer"),
  emptyHint: document.getElementById("empty-hint"),
  minimapCanvas: document.getElementById("minimap-canvas"),

  btnRun: document.getElementById("btn-run"),
  btnStop: document.getElementById("btn-stop"),
  btnSaveProject: document.getElementById("btn-save-project"),
  btnSave: document.getElementById("btn-save"),
  btnLoad: document.getElementById("btn-load"),
  fileLoadInput: document.getElementById("file-load-input"),

  btnZoomIn: document.getElementById("btn-zoom-in"),
  btnZoomOut: document.getElementById("btn-zoom-out"),
  btnZoomReset: document.getElementById("btn-zoom-reset"),
  btnLock: document.getElementById("btn-lock"),
  iconLocked: document.getElementById("icon-locked"),
  iconUnlocked: document.getElementById("icon-unlocked"),

  btnLogs: document.getElementById("btn-logs"),
  statPassed: document.getElementById("stat-passed"),
  statFailed: document.getElementById("stat-failed"),
  logDrawer: document.getElementById("log-drawer"),
  logRunMeta: document.getElementById("log-run-meta"),
  logEntries: document.getElementById("log-entries"),
  btnLogsClear: document.getElementById("btn-logs-clear"),
  btnLogsClose: document.getElementById("btn-logs-close"),

  settingsDialog: document.getElementById("settings-dialog"),
  nodeSettingsDialog: document.getElementById("node-settings-dialog"),
  outputViewerDialog: document.getElementById("output-viewer-dialog"),
  workflowNameDialog: document.getElementById("workflow-name-dialog"),
  workflowDeleteDialog: document.getElementById("workflow-delete-dialog"),
  workflowSaveChoiceDialog: document.getElementById("workflow-save-choice-dialog"),
  themeToggle: document.getElementById("theme-toggle"),
  fontSelect: document.getElementById("font-select"),
  toast: document.getElementById("toast"),
};

const store = new GraphStore();
const viewport = new ViewportController(el.stage, el.world);
let toastTimer = null;
let spawnOffset = 0;
let currentBootId = null;
let sseDisconnected = false;

function showToast(message, kind = "info") {
  el.toast.textContent = message;
  el.toast.classList.remove("hidden", "error");
  if (kind === "error") el.toast.classList.add("error");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 3000);
}

const outputViewerDialog = new OutputViewerDialog({
  dialogEl: el.outputViewerDialog,
  store,
  onNotify: showToast,
});

const canvasSDK = new CanvasSDK({
  stageEl: el.stage,
  nodeLayerEl: el.nodeLayer,
  wireEdgesEl: el.wireEdges,
  wirePreviewEl: el.wirePreview,
  store,
  viewport,
  onNotify: showToast,
  onOpenOutputViewer: (nodeId) => outputViewerDialog.openNode(nodeId),
  onOpenNodeSettings: (nodeId) => nodeSettingsDialog.open(nodeId),
});

const minimap = new MiniMap({
  canvasEl: el.minimapCanvas,
  stageEl: el.stage,
  store,
  viewport,
  canvasSDK,
});

const nodeSettingsDialog = new NodeSettingsDialog({
  dialogEl: el.nodeSettingsDialog,
  store,
  onNotify: showToast,
});

const nodeMenu = new NodeMenu({
  stageEl: el.stage,
  store,
  viewport,
  canvasSDK,
  onRunNode: (nodeId) => runWorkflow(nodeId),
  onOpenSettings: (nodeId) => nodeSettingsDialog.open(nodeId),
  onNotify: showToast,
});

function loadGraphAndRefresh(payload) {
  store.loadJSON(payload);
  requestAnimationFrame(() => {
    canvasSDK.refreshAllEdges();
    minimap.scheduleDraw();
  });
}

const workflowsPanel = new WorkflowsPanel({
  listEl: el.savedWorkflowsList,
  countEl: el.savedWorkflowsCount,
  nameDialogEl: el.workflowNameDialog,
  deleteDialogEl: el.workflowDeleteDialog,
  saveChoiceDialogEl: el.workflowSaveChoiceDialog,
  store,
  onLoadWorkflowData: loadGraphAndRefresh,
  onNotify: showToast,
});

/* ---------------- Settings (Theme & Font) ---------------- */

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    return {};
  }
}

function applySettings({ theme = "dark", font = "sans" }) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.font = font;
  el.fontSelect.value = font;

  for (const btn of el.themeToggle.querySelectorAll("[data-theme-choice]")) {
    btn.classList.toggle("active", btn.dataset.themeChoice === theme);
  }

  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ theme, font }));
  minimap.invalidateTheme();
  minimap.scheduleDraw();
  requestAnimationFrame(() => canvasSDK.refreshAllEdges());
}

const initialSettings = { theme: "dark", font: "sans", ...loadSettings() };
applySettings(initialSettings);

function openSettings() {
  el.settingsDialog.showModal();
}

el.btnSettings.addEventListener("click", openSettings);
el.btnSettingsCollapsed.addEventListener("click", openSettings);

el.themeToggle.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-theme-choice]");
  if (!btn) return;
  applySettings({
    theme: btn.dataset.themeChoice,
    font: document.documentElement.dataset.font || "sans",
  });
});

el.fontSelect.addEventListener("change", () => {
  applySettings({
    theme: document.documentElement.dataset.theme || "dark",
    font: el.fontSelect.value,
  });
});

/* ---------------- LeftPane Collapse / Expand & Palette ---------------- */

function setPaneCollapsed(collapsed) {
  el.leftPane.classList.toggle("collapsed", collapsed);
  el.collapsedControls.classList.toggle("hidden", !collapsed);
  viewport.invalidateStageRect();
  setTimeout(() => {
    viewport.invalidateStageRect();
    minimap.scheduleDraw();
  }, 180);
}

el.btnPaneCollapse.addEventListener("click", () => setPaneCollapsed(true));
el.btnPaneExpand.addEventListener("click", () => setPaneCollapsed(false));

function renderPalette(filterText = "") {
  const query = filterText.trim().toLowerCase();
  el.paletteList.innerHTML = "";

  for (const spec of store.schemas.values()) {
    const viewLabel = spec.view_kind ? VIEW_META[spec.view_kind]?.badge || spec.view_kind : "";
    if (
      query &&
      !spec.type_name.toLowerCase().includes(query) &&
      !spec.description.toLowerCase().includes(query) &&
      !viewLabel.toLowerCase().includes(query)
    ) {
      continue;
    }

    const card = document.createElement("div");
    card.className = "palette-item";
    card.draggable = true;
    card.innerHTML = `
      <div class="palette-item-head">
        <span class="palette-item-name"></span>
        <span class="palette-item-meta">
          <span class="palette-item-counts"></span>
        </span>
      </div>
      <div class="palette-item-desc"></div>
    `;
    card.querySelector(".palette-item-name").textContent = spec.type_name;
    const metaEl = card.querySelector(".palette-item-meta");
    if (spec.view_kind) {
      const viewBadge = document.createElement("span");
      viewBadge.className = "palette-view-badge";
      viewBadge.textContent = viewLabel;
      viewBadge.dataset.viewKind = spec.view_kind;
      metaEl.prepend(viewBadge);
    }
    card.querySelector(".palette-item-counts").textContent = `${spec.inputs.length} in · ${spec.outputs.length} out`;
    const descEl = card.querySelector(".palette-item-desc");
    if (spec.description) {
      descEl.textContent = spec.description;
    } else {
      descEl.classList.add("hidden");
    }

    card.addEventListener("dragstart", (e) => {
      if (store.locked) {
        e.preventDefault();
        showToast("Unlock canvas to add nodes.", "error");
        return;
      }
      e.dataTransfer.setData("text/microoflow-node", spec.type_name);
      e.dataTransfer.effectAllowed = "copy";
    });

    card.addEventListener("dblclick", () => {
      if (store.locked) {
        showToast("Unlock canvas to add nodes.", "error");
        return;
      }
      const rect = el.stage.getBoundingClientRect();
      const center = viewport.screenToWorld(rect.width / 2, rect.height / 2);
      const shift = (spawnOffset++ % 6) * 28;
      store.addNode(spec.type_name, center.x - 128 + shift, center.y - 70 + shift);
    });

    el.paletteList.appendChild(card);
  }
}

el.nodeSearch.addEventListener("input", () => renderPalette(el.nodeSearch.value));

// Canvas drop target for palette nodes
el.stage.addEventListener("dragover", (e) => {
  if (e.dataTransfer.types.includes("text/microoflow-node")) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }
});

el.stage.addEventListener("drop", (e) => {
  const typeName = e.dataTransfer.getData("text/microoflow-node");
  if (!typeName) return;
  e.preventDefault();
  if (store.locked) {
    showToast("Unlock canvas to add nodes.", "error");
    return;
  }
  const worldPt = viewport.clientToWorld(e.clientX, e.clientY);
  store.addNode(typeName, worldPt.x - 128, worldPt.y - 24);
});

function syncEmptyHint() {
  el.emptyHint.classList.toggle("hidden", store.nodes.size > 0);
}
store.on("node:add", syncEmptyHint);
store.on("node:remove", syncEmptyHint);
store.on("graph:reset", syncEmptyHint);
store.on("graph:sync", syncEmptyHint);

/* ---------------- Zoom, Lock & Log HUD Controls ---------------- */

viewport.onChange((vp) => {
  el.btnZoomReset.textContent = `${Math.round(vp.scale * 100)}%`;
});

el.btnZoomIn.addEventListener("click", () => viewport.zoomByStep(1));
el.btnZoomOut.addEventListener("click", () => viewport.zoomByStep(-1));
el.btnZoomReset.addEventListener("click", () => viewport.reset());

el.btnLock.addEventListener("click", () => {
  store.setLocked(!store.locked);
});

store.on("lock:change", (locked) => {
  el.btnLock.classList.toggle("active", locked);
  el.btnLock.setAttribute("aria-pressed", String(locked));
  el.btnLock.title = locked ? "Unlock Canvas Editing" : "Lock Canvas Editing";
  el.iconLocked.classList.toggle("hidden", !locked);
  el.iconUnlocked.classList.toggle("hidden", locked);
});

store.on("stats:change", ({ passed, failed }) => {
  el.statPassed.textContent = String(passed);
  el.statFailed.textContent = String(failed);
});

function toggleLogs(forceOpen = null) {
  const isOpen = forceOpen !== null ? forceOpen : el.logDrawer.classList.contains("hidden");
  el.logDrawer.classList.toggle("hidden", !isOpen);
  el.btnLogs.classList.toggle("active", isOpen);
  el.btnLogs.setAttribute("aria-expanded", String(isOpen));
}

el.btnLogs.addEventListener("click", () => toggleLogs());
el.btnLogsClose.addEventListener("click", () => toggleLogs(false));
el.btnLogsClear.addEventListener("click", () => {
  el.logEntries.innerHTML = "";
  el.logRunMeta.textContent = "Cleared";
});

function appendLogEntry({ status, title, meta, detail }) {
  const row = document.createElement("div");
  row.className = `log-row ${status}`;

  const head = document.createElement("div");
  head.className = "log-row-head";
  const left = document.createElement("span");
  left.textContent = title;
  const right = document.createElement("span");
  right.textContent = meta;
  head.append(left, right);
  row.appendChild(head);

  if (detail) {
    const body = document.createElement("div");
    body.className = "log-row-detail";
    body.textContent = detail;
    row.appendChild(body);
  }

  el.logEntries.appendChild(row);
  el.logEntries.scrollTop = el.logEntries.scrollHeight;
}

/* ---------------- Save / Load Workflow JSON ---------------- */

el.btnSaveProject.addEventListener("click", () => workflowsPanel.triggerSave());

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    const anyBlockingModalOpen =
      el.settingsDialog.open ||
      el.nodeSettingsDialog.open ||
      el.outputViewerDialog.open ||
      el.workflowNameDialog.open ||
      el.workflowDeleteDialog.open ||
      el.workflowSaveChoiceDialog.open;
    if (!anyBlockingModalOpen) {
      workflowsPanel.triggerSave();
    }
  }
});

el.btnSave.addEventListener("click", () => {
  const json = JSON.stringify(store.toJSON(), null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const baseName = workflowsPanel.activeName || workflowsPanel.suggestedName || "workflow";
  a.download = `${baseName}.flow.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Exported ${baseName}.flow.json`);
});

el.btnLoad.addEventListener("click", () => el.fileLoadInput.click());

el.fileLoadInput.addEventListener("change", async () => {
  const file = el.fileLoadInput.files?.[0];
  el.fileLoadInput.value = "";
  if (!file) return;
  if (store.running) {
    showToast("Stop the active run before loading another workflow.", "error");
    return;
  }
  try {
    const text = await file.text();
    loadGraphAndRefresh(JSON.parse(text));
    workflowsPanel.setExternalLoad(file.name);
    showToast(`Loaded ${file.name}`);
  } catch (err) {
    showToast(`Load failed: ${err.message}`, "error");
  }
});

/* ---------------- Run / Stop & Live SSE Stream ---------------- */

function setRunningUI(isRunning) {
  store.running = isRunning;
  el.btnRun.classList.toggle("hidden", isRunning);
  el.btnStop.classList.toggle("hidden", !isRunning);
}

async function runWorkflow(targetNodeId = null) {
  if (store.nodes.size === 0) {
    showToast("Add at least one node before running.", "error");
    return;
  }
  if (store.running) {
    showToast("A workflow run is already in progress.", "error");
    return;
  }

  store.resetRunStatuses();
  nodeMenu.close();
  el.logEntries.innerHTML = "";
  el.logRunMeta.textContent = targetNodeId ? `Starting ${targetNodeId}...` : "Starting...";
  setRunningUI(true);

  const payload = store.toJSON();
  if (targetNodeId) payload.target_node_id = targetNodeId;

  try {
    const res = await fetch("/api/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      setRunningUI(false);
      el.logRunMeta.textContent = "Validation Error";
      showToast(data.error || "Failed to start workflow.", "error");
    }
  } catch (err) {
    setRunningUI(false);
    showToast(`Server error: ${err.message}`, "error");
  }
}

el.btnRun.addEventListener("click", () => runWorkflow());

el.btnStop.addEventListener("click", async () => {
  try {
    await fetch("/api/stop", { method: "POST" });
    showToast("Stopping after current node...");
  } catch (err) {
    showToast(`Failed to stop: ${err.message}`, "error");
  }
});

function saveHotState() {
  try {
    sessionStorage.setItem(
      HOT_STATE_KEY,
      JSON.stringify({
        graph: store.toJSON(),
        viewport: { x: viewport.x, y: viewport.y, scale: viewport.scale },
        locked: store.locked,
        activeWorkflowName: workflowsPanel.activeName,
        needsSaveTargetChoice: workflowsPanel._needsSaveTargetChoice,
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function restoreHotState() {
  let raw;
  try {
    raw = sessionStorage.getItem(HOT_STATE_KEY);
    if (!raw) return false;
    sessionStorage.removeItem(HOT_STATE_KEY);
    const saved = JSON.parse(raw);
    if (saved?.graph && Array.isArray(saved.graph.nodes)) {
      const validNodes = saved.graph.nodes.filter((n) => store.schemas.has(n?.type));
      const validIds = new Set(validNodes.map((n) => n.id));
      const validEdges = (saved.graph.edges || []).filter(
        (e) => validIds.has(e?.source) && validIds.has(e?.target)
      );
      store.loadJSON({ version: 1, nodes: validNodes, edges: validEdges });
      if (saved.viewport) {
        viewport.setTransform(
          Number(saved.viewport.x) || 0,
          Number(saved.viewport.y) || 0,
          Number(saved.viewport.scale) || 1
        );
      }
      if (saved.locked) {
        store.setLocked(true);
      }
      if (saved.activeWorkflowName) {
        workflowsPanel.setActiveName(saved.activeWorkflowName, {
          needsSaveTargetChoice: Boolean(saved.needsSaveTargetChoice),
        });
      }
      requestAnimationFrame(() => {
        canvasSDK.refreshAllEdges();
        minimap.scheduleDraw();
      });
      return true;
    }
  } catch {
    // Ignore malformed hot state
  }
  return false;
}

function reloadStylesheets() {
  const links = document.querySelectorAll('link[rel="stylesheet"]');
  for (const link of links) {
    const baseHref = link.getAttribute("href")?.split("?")[0];
    if (!baseHref) continue;
    link.addEventListener(
      "load",
      () => {
        minimap.invalidateTheme();
        minimap.scheduleDraw();
        requestAnimationFrame(() => canvasSDK.refreshAllEdges());
      },
      { once: true }
    );
    link.setAttribute("href", `${baseHref}?v=${Date.now()}`);
  }
}

async function handleBackendReload(newBootId) {
  currentBootId = newBootId;
  setRunningUI(false);

  try {
    const res = await fetch("/api/nodes", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.boot_id) currentBootId = data.boot_id;
    if (data.title) {
      el.studioTitle.textContent = data.title;
      document.title = data.title;
    }
    const summary = store.syncSchemas(data.nodes || []);
    renderPalette(el.nodeSearch.value);
    await workflowsPanel.refresh();
    el.logRunMeta.textContent = "Reloaded";

    const notes = [];
    if (summary.removedNodes > 0) notes.push(`removed ${summary.removedNodes} node(s)`);
    if (summary.removedEdges > 0) notes.push(`dropped ${summary.removedEdges} wire(s)`);
    const extra = notes.length > 0 ? ` (${notes.join(", ")})` : "";
    showToast(`Code reloaded · ${(data.nodes || []).length} node(s)${extra}`);
  } catch (err) {
    showToast(`Reload sync failed: ${err.message}`, "error");
  }
}

async function fetchAndRenderNodeView(runId, nodeId) {
  try {
    const res = await fetch(
      `/api/inspect/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}`,
      { cache: "no-store" }
    );
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.view) return;
    const node = store.nodes.get(nodeId);
    if (!node || store.activeRunId !== runId || node.status !== "done") return;
    store.setNodeViewData(nodeId, data.view);
  } catch {
    // Keep card responsive if inspection fetch fails or is superseded
  }
}

function connectSSE() {
  const sse = new EventSource("/api/events");
  sse.onerror = () => {
    if (!sseDisconnected) {
      sseDisconnected = true;
      el.logRunMeta.textContent = "Reconnecting...";
    }
  };

  sse.onmessage = (evt) => {
    let msg;
    try {
      msg = JSON.parse(evt.data);
    } catch {
      return;
    }

    switch (msg.event) {
      case "server_hello":
        if (sseDisconnected) {
          sseDisconnected = false;
        }
        if (currentBootId && msg.boot_id && msg.boot_id !== currentBootId) {
          handleBackendReload(msg.boot_id);
        } else {
          if (!currentBootId && msg.boot_id) currentBootId = msg.boot_id;
          if (el.logRunMeta.textContent === "Reconnecting...") {
            el.logRunMeta.textContent = "Idle";
          }
        }
        break;

      case "static_changed":
        if (msg.kind === "css") {
          reloadStylesheets();
          showToast("Styles reloaded");
        } else {
          saveHotState();
          window.location.reload();
        }
        break;

      case "run_started":
        store.setActiveRunId(msg.run_id);
        setRunningUI(true);
        store.setStats(0, 0);
        el.logRunMeta.textContent = `Run ${msg.run_id} · ${msg.total_nodes} nodes`;
        break;

      case "node_running":
        store.setNodeStatus(msg.node_id, "running");
        break;

      case "node_done": {
        store.setNodeStatus(msg.node_id, "done", { durationMs: msg.duration_ms });
        store.setStats(msg.passed, msg.failed);

        const viewKind = msg.view_kind || store.getSchema(msg.type_name)?.view_kind || null;
        if (viewKind) {
          fetchAndRenderNodeView(msg.run_id, msg.node_id);
        }

        const parts = [];
        if (msg.stdout?.trim()) parts.push(`stdout:\n${msg.stdout.trim()}`);
        const outputEntries = Object.entries(msg.outputs || {});
        for (const [port, info] of outputEntries) {
          parts.push(`${port} (${info.type}): ${info.preview}`);
        }
        if (viewKind && outputEntries.length === 0) {
          parts.push(`[rendered ${viewKind} view]`);
        }
        appendLogEntry({
          status: "done",
          title: `${msg.type_name} (${msg.node_id})`,
          meta: `${msg.duration_ms}ms`,
          detail: parts.join("\n"),
        });
        break;
      }

      case "node_error":
        store.setNodeStatus(msg.node_id, "error", {
          durationMs: msg.duration_ms,
          error: msg.error,
        });
        store.setStats(msg.passed, msg.failed);
        appendLogEntry({
          status: "error",
          title: `${msg.type_name} (${msg.node_id})`,
          meta: `${msg.duration_ms}ms`,
          detail: [msg.stdout?.trim(), msg.error].filter(Boolean).join("\n"),
        });
        break;

      case "node_skipped":
        store.setNodeStatus(msg.node_id, "skipped", { error: msg.reason });
        store.setStats(msg.passed, msg.failed);
        appendLogEntry({
          status: "skipped",
          title: `${msg.type_name} (${msg.node_id})`,
          meta: "skipped",
          detail: msg.reason,
        });
        break;

      case "run_finished":
        setRunningUI(false);
        store.setStats(msg.passed, msg.failed);
        el.logRunMeta.textContent = `Run ${msg.run_id} · ${msg.status} (${msg.passed} ok, ${msg.failed} failed)`;
        break;
    }
  };
}

/* ---------------- Boot Studio ---------------- */

async function boot() {
  try {
    const res = await fetch("/api/nodes", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    currentBootId = data.boot_id || null;
    if (data.title) {
      el.studioTitle.textContent = data.title;
      document.title = data.title;
    }
    store.setSchemas(data.nodes || []);
    renderPalette();
    await workflowsPanel.refresh();
    if (restoreHotState()) {
      showToast("UI reloaded");
    }
    connectSSE();
    minimap.scheduleDraw();
  } catch (err) {
    showToast(`Failed to connect to Microoflow runtime: ${err.message}`, "error");
  }
}

boot();

