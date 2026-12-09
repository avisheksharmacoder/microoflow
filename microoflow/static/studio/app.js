import { CanvasSDK } from "../sdk/canvas.js";
import { applySavedState, DraftPersistence, sanitizeSavedState } from "../sdk/draft_store.js";
import { LogsPanel } from "../sdk/logs_panel.js";
import { MiniMap } from "../sdk/minimap.js";
import { NodeMenu, NodeSettingsDialog } from "../sdk/node_menu.js";
import { OutputViewerDialog } from "../sdk/output_viewer.js";
import { GraphStore } from "../sdk/store.js";
import { ViewportController } from "../sdk/viewport.js";
import { WorkflowsPanel } from "../sdk/workflows_panel.js";
import { PaletteController } from "./palette.js";
import { StudioSyncClient } from "./sse_client.js";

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
  btnZoomFit: document.getElementById("btn-zoom-fit"),
  btnLock: document.getElementById("btn-lock"),
  iconLocked: document.getElementById("icon-locked"),
  iconUnlocked: document.getElementById("icon-unlocked"),

  btnLogs: document.getElementById("btn-logs"),
  statPassed: document.getElementById("stat-passed"),
  statFailed: document.getElementById("stat-failed"),
  logDrawerBackdrop: document.getElementById("log-drawer-backdrop"),
  logDrawer: document.getElementById("log-drawer"),
  logRunMeta: document.getElementById("log-run-meta"),
  logFilterBar: document.getElementById("log-filter-bar"),
  logEmpty: document.getElementById("log-empty"),
  logEntries: document.getElementById("log-entries"),
  btnLogsClear: document.getElementById("btn-logs-clear"),
  btnLogsMaximize: document.getElementById("btn-logs-maximize"),
  btnLogsClose: document.getElementById("btn-logs-close"),

  settingsDialog: document.getElementById("settings-dialog"),
  nodeSettingsDialog: document.getElementById("node-settings-dialog"),
  outputViewerDialog: document.getElementById("output-viewer-dialog"),
  logInspectDialog: document.getElementById("log-inspect-dialog"),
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

const nodeSettingsDialog = new NodeSettingsDialog({
  dialogEl: el.nodeSettingsDialog,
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

const nodeMenu = new NodeMenu({
  stageEl: el.stage,
  store,
  viewport,
  canvasSDK,
  onRunNode: (nodeId) => runWorkflow(nodeId),
  onOpenSettings: (nodeId) => nodeSettingsDialog.open(nodeId),
  onNotify: showToast,
});

const logsPanel = new LogsPanel({
  drawerEl: el.logDrawer,
  backdropEl: el.logDrawerBackdrop,
  btnToggleEl: el.btnLogs,
  runMetaEl: el.logRunMeta,
  entriesEl: el.logEntries,
  filterBarEl: el.logFilterBar,
  emptyEl: el.logEmpty,
  btnClearEl: el.btnLogsClear,
  btnMaximizeEl: el.btnLogsMaximize,
  btnCloseEl: el.btnLogsClose,
  inspectDialogEl: el.logInspectDialog,
  store,
  viewport,
  canvasSDK,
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

const draftPersistence = new DraftPersistence({
  store,
  viewport,
  workflowsPanel,
});

const palette = new PaletteController({
  listEl: el.paletteList,
  searchEl: el.nodeSearch,
  stageEl: el.stage,
  store,
  viewport,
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

applySettings({ theme: "dark", font: "sans", ...loadSettings() });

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

/* ---------------- LeftPane Collapse / Expand & Empty Hint ---------------- */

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

function fitToContent() {
  const bounds = [];
  for (const id of store.nodes.keys()) {
    const b = canvasSDK.getNodeBounds(id);
    if (b) bounds.push(b);
  }
  viewport.fitBounds(bounds, { padding: 56 });
}

el.btnZoomIn.addEventListener("click", () => viewport.zoomByStep(1));
el.btnZoomOut.addEventListener("click", () => viewport.zoomByStep(-1));
el.btnZoomReset.addEventListener("click", () => viewport.reset());
el.btnZoomFit.addEventListener("click", fitToContent);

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

/* ---------------- Save / Load Workflow JSON ---------------- */

el.btnSaveProject.addEventListener("click", () => workflowsPanel.triggerSave());

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
    e.preventDefault();
    const anyBlockingModalOpen =
      el.settingsDialog.open ||
      el.nodeSettingsDialog.open ||
      el.outputViewerDialog.open ||
      el.logInspectDialog.open ||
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

/* ---------------- Run / Stop & Hot-State Helpers ---------------- */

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
  logsPanel.clear({
    metaText: targetNodeId ? `Starting ${targetNodeId}...` : "Starting...",
  });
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
    const availableNames = Array.isArray(workflowsPanel.workflows)
      ? new Set(workflowsPanel.workflows.map((w) => w.name))
      : null;
    const sanitized = sanitizeSavedState(saved, store, availableNames);
    if (sanitized) {
      applySavedState(sanitized, { store, viewport, workflowsPanel });
      draftPersistence.flush();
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

const syncClient = new StudioSyncClient({
  store,
  logsPanel,
  workflowsPanel,
  palette,
  minimap,
  canvasSDK,
  logRunMetaEl: el.logRunMeta,
  studioTitleEl: el.studioTitle,
  onSetRunning: setRunningUI,
  onSaveHotState: saveHotState,
  onNotify: showToast,
});

/* ---------------- Boot Studio ---------------- */

async function boot() {
  try {
    const res = await fetch("/api/nodes", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    syncClient.setInitialBootId(data.boot_id);
    if (data.title) {
      el.studioTitle.textContent = data.title;
      document.title = data.title;
    }
    store.setSchemas(data.nodes || []);
    palette.render();
    await workflowsPanel.refresh();
    if (restoreHotState()) {
      showToast("UI reloaded");
    } else if (draftPersistence.restore()) {
      requestAnimationFrame(() => {
        canvasSDK.refreshAllEdges();
        minimap.scheduleDraw();
      });
    }
    syncClient.connect();
    minimap.scheduleDraw();
  } catch (err) {
    showToast(`Failed to connect to Microoflow runtime: ${err.message}`, "error");
  }
}

boot();
