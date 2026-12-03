import test from "node:test";
import assert from "node:assert/strict";

import { createEvent, createStudioEnvironment } from "./dom_harness.mjs";
import { GraphStore } from "../../microoflow/static/sdk/store.js";
import { ViewportController } from "../../microoflow/static/sdk/viewport.js";
import { CanvasSDK } from "../../microoflow/static/sdk/canvas.js";
import { LogsPanel } from "../../microoflow/static/sdk/logs_panel.js";

async function flushAsync(env, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await env.flushMicrotasks();
  }
}

function setupLogsHarness({ fetchFn = null } = {}) {
  const env = createStudioEnvironment();
  const { document } = env;

  const btnToggleEl = document.createElement("button");
  btnToggleEl.id = "btn-logs";
  btnToggleEl.setAttribute("aria-expanded", "false");

  const backdropEl = document.createElement("div");
  backdropEl.id = "log-drawer-backdrop";
  backdropEl.className = "log-drawer-backdrop hidden";

  const drawerEl = document.createElement("section");
  drawerEl.id = "log-drawer";
  drawerEl.className = "log-drawer hidden";
  drawerEl.innerHTML = `
    <header class="log-drawer-header">
      <div class="log-drawer-title">
        <span>Execution Logs</span>
        <span id="log-run-meta" class="log-run-meta">Idle</span>
      </div>
      <div id="log-filter-bar" class="log-filter-bar" role="tablist">
        <button type="button" class="log-filter-btn active" data-log-filter="all">All <span class="log-filter-count" data-count-for="all">0</span></button>
        <button type="button" class="log-filter-btn" data-log-filter="error">Errors <span class="log-filter-count" data-count-for="error">0</span></button>
        <button type="button" class="log-filter-btn" data-log-filter="done">Done <span class="log-filter-count" data-count-for="done">0</span></button>
        <button type="button" class="log-filter-btn" data-log-filter="skipped">Skipped <span class="log-filter-count" data-count-for="skipped">0</span></button>
      </div>
      <div class="log-drawer-actions">
        <button id="btn-logs-clear" type="button" class="text-btn">Clear</button>
        <button id="btn-logs-maximize" type="button" class="icon-btn" aria-pressed="false" title="Maximize Logs (80% Screen)">
          <svg class="icon-log-expand" viewBox="0 0 24 24"></svg>
          <svg class="icon-log-restore hidden" viewBox="0 0 24 24"></svg>
        </button>
        <button id="btn-logs-close" type="button" class="icon-btn" aria-label="Close Logs"></button>
      </div>
    </header>
    <div id="log-empty" class="log-empty">Run a workflow to see per-node logs, stdout/stderr, and output previews.</div>
    <div id="log-entries" class="log-entries"></div>
  `;

  const inspectDialogEl = document.createElement("dialog");
  inspectDialogEl.id = "log-inspect-dialog";
  inspectDialogEl.innerHTML = `
    <div class="settings-card log-inspect-card">
      <header class="settings-header ov-header">
        <div class="ov-header-left">
          <h2 id="li-title">Node Inspection</h2>
          <span id="li-status" class="log-status-pill">DONE</span>
          <span id="li-meta" class="mf-view-summary"></span>
        </div>
        <div class="ov-header-actions">
          <button id="li-btn-copy" type="button" class="text-btn">Copy All</button>
          <button id="li-btn-close" type="button" class="icon-btn"></button>
        </div>
      </header>
      <div id="li-body" class="settings-body ov-body li-body"></div>
      <footer class="settings-footer">
        <button id="li-btn-done" type="button" class="pill-btn primary">Close</button>
      </footer>
    </div>
  `;

  env.stageEl.append(btnToggleEl, backdropEl, drawerEl);
  document.body.append(inspectDialogEl);

  const store = new GraphStore();
  store.setSchemas([
    {
      type_name: "Worker",
      description: "Test worker node",
      is_async: false,
      inputs: [
        { name: "input_x", label: "x", direction: "input", type_kind: "str", type_label: "str", required: false, has_default: true, default: "hi" },
      ],
      outputs: [
        { name: "output_y", label: "y", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null },
      ],
    },
  ]);

  const viewport = new ViewportController(env.stageEl, env.worldEl);
  const notifications = [];
  const canvasSDK = new CanvasSDK({
    stageEl: env.stageEl,
    nodeLayerEl: env.nodeLayerEl,
    wireEdgesEl: env.wireEdgesEl,
    wirePreviewEl: env.wirePreviewEl,
    store,
    viewport,
    onNotify: (msg, kind = "info") => notifications.push({ msg, kind }),
  });

  const panel = new LogsPanel({
    drawerEl,
    backdropEl,
    btnToggleEl,
    runMetaEl: drawerEl.querySelector("#log-run-meta"),
    entriesEl: drawerEl.querySelector("#log-entries"),
    filterBarEl: drawerEl.querySelector("#log-filter-bar"),
    emptyEl: drawerEl.querySelector("#log-empty"),
    btnClearEl: drawerEl.querySelector("#btn-logs-clear"),
    btnMaximizeEl: drawerEl.querySelector("#btn-logs-maximize"),
    btnCloseEl: drawerEl.querySelector("#btn-logs-close"),
    inspectDialogEl,
    store,
    viewport,
    canvasSDK,
    onNotify: (msg, kind = "info") => notifications.push({ msg, kind }),
    fetchFn,
  });

  env.flushAllRaf();

  return {
    env,
    store,
    viewport,
    canvasSDK,
    panel,
    notifications,
    btnToggleEl,
    backdropEl,
    drawerEl,
    inspectDialogEl,
    entriesEl: drawerEl.querySelector("#log-entries"),
    emptyEl: drawerEl.querySelector("#log-empty"),
    runMetaEl: drawerEl.querySelector("#log-run-meta"),
    btnMaximizeEl: drawerEl.querySelector("#btn-logs-maximize"),
    btnClearEl: drawerEl.querySelector("#btn-logs-clear"),
    btnCloseEl: drawerEl.querySelector("#btn-logs-close"),
    filterBarEl: drawerEl.querySelector("#log-filter-bar"),
  };
}

test("LogsPanel: toggle, empty state, 80% maximize/restore lifecycle, and clear", () => {
  const h = setupLogsHarness();
  try {
    assert.equal(h.drawerEl.classList.contains("hidden"), true);
    assert.equal(h.btnToggleEl.getAttribute("aria-expanded"), "false");

    // Open drawer -> shows empty state
    h.btnToggleEl.click();
    assert.equal(h.drawerEl.classList.contains("hidden"), false);
    assert.equal(h.btnToggleEl.getAttribute("aria-expanded"), "true");
    assert.equal(h.emptyEl.classList.contains("hidden"), false);

    // Toggle maximize -> activates 80% mode + backdrop + swaps icon
    h.btnMaximizeEl.click();
    assert.equal(h.drawerEl.classList.contains("maximized"), true);
    assert.equal(h.backdropEl.classList.contains("hidden"), false);
    assert.equal(h.btnMaximizeEl.getAttribute("aria-pressed"), "true");
    assert.equal(h.btnMaximizeEl.querySelector(".icon-log-expand").classList.contains("hidden"), true);
    assert.equal(h.btnMaximizeEl.querySelector(".icon-log-restore").classList.contains("hidden"), false);

    // Escape exits maximize mode back to compact without closing drawer
    h.env.window.dispatchEvent(createEvent("keydown", { key: "Escape" }));
    assert.equal(h.drawerEl.classList.contains("maximized"), false);
    assert.equal(h.backdropEl.classList.contains("hidden"), true);
    assert.equal(h.drawerEl.classList.contains("hidden"), false);
    assert.equal(h.btnMaximizeEl.getAttribute("aria-pressed"), "false");

    // Backdrop click also restores compact mode
    h.btnMaximizeEl.click();
    assert.equal(h.drawerEl.classList.contains("maximized"), true);
    h.backdropEl.click();
    assert.equal(h.drawerEl.classList.contains("maximized"), false);
    assert.equal(h.drawerEl.classList.contains("hidden"), false);

    // Closing while maximized resets maximize cleanly so next open starts compact
    h.btnMaximizeEl.click();
    assert.equal(h.drawerEl.classList.contains("maximized"), true);
    h.btnCloseEl.click();
    assert.equal(h.drawerEl.classList.contains("hidden"), true);
    assert.equal(h.drawerEl.classList.contains("maximized"), false);
    assert.equal(h.backdropEl.classList.contains("hidden"), true);

    h.btnToggleEl.click();
    assert.equal(h.drawerEl.classList.contains("maximized"), false);

    // Append and clear resets entries and counts back to empty state
    h.panel.appendEntry({
      runId: "r1",
      nodeId: "n1",
      typeName: "Worker",
      status: "done",
      durationMs: 4.2,
      stdout: "hello",
      outputs: { output_y: { type: "str", preview: "'ok'", truncated: false } },
    });
    assert.equal(h.emptyEl.classList.contains("hidden"), true);
    assert.equal(h.entriesEl.children.length, 1);

    h.btnClearEl.click();
    assert.equal(h.entriesEl.children.length, 0);
    assert.equal(h.emptyEl.classList.contains("hidden"), false);
    assert.equal(h.runMetaEl.textContent, "Cleared");
    assert.equal(h.filterBarEl.querySelector('[data-count-for="all"]').textContent, "0");
  } finally {
    h.env.dispose();
  }
});

test("LogsPanel: structured stdout/stderr/error/outputs rendering, filters, locate, and copy", async () => {
  const copiedPayloads = [];
  let shouldRejectCopy = false;
  const prevClipboardDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText(text) {
        if (shouldRejectCopy) return Promise.reject(new Error("permission denied"));
        copiedPayloads.push(text);
        return Promise.resolve();
      },
    },
  });

  const h = setupLogsHarness();
  try {
    const n1 = h.store.addNode("Worker", 100, 120);
    const n2 = h.store.addNode("Worker", 420, 260);
    const n3 = h.store.addNode("Worker", 740, 260);
    h.env.flushAllRaf();

    h.panel.toggle(true);
    h.panel.setRunStarted("run42", 3);

    h.panel.appendEntry({
      runId: "run42",
      nodeId: n1.id,
      typeName: "Worker",
      status: "done",
      durationMs: 11.5,
      stdout: "step-1 stdout",
      stderr: "step-1 warning on stderr",
      outputs: {
        output_y: { type: "str", preview: "A".repeat(400) + "...", truncated: true },
      },
    });
    h.panel.appendEntry({
      runId: "run42",
      nodeId: n2.id,
      typeName: "Worker",
      status: "error",
      durationMs: 3.1,
      stdout: "before crash",
      stderr: "traceback on stderr",
      error: "RuntimeError: boom",
    });
    h.panel.appendEntry({
      runId: "run42",
      nodeId: n3.id,
      typeName: "Worker",
      status: "skipped",
      durationMs: 0,
      reason: "Skipped because an upstream node failed.",
    });
    h.panel.setRunFinished({ run_id: "run42", status: "failed", passed: 1, failed: 1 });

    // Verify stderr is rendered for BOTH done and error entries
    const doneRow = h.entriesEl.querySelector(".log-row.done");
    const errRow = h.entriesEl.querySelector(".log-row.error");
    const skipRow = h.entriesEl.querySelector(".log-row.skipped");
    assert.ok(doneRow && errRow && skipRow);
    assert.match(doneRow.textContent, /step-1 stdout/);
    assert.match(doneRow.textContent, /step-1 warning on stderr/);
    assert.match(doneRow.textContent, /output_y/);
    assert.ok(doneRow.querySelector(".log-trunc-badge"));
    assert.match(errRow.textContent, /RuntimeError: boom/);
    assert.match(errRow.textContent, /traceback on stderr/);
    assert.match(skipRow.textContent, /Skipped because an upstream node failed/);

    // Verify filter pill counts and filtering
    assert.equal(h.filterBarEl.querySelector('[data-count-for="all"]').textContent, "3");
    assert.equal(h.filterBarEl.querySelector('[data-count-for="error"]').textContent, "1");
    assert.equal(h.filterBarEl.querySelector('[data-count-for="done"]').textContent, "1");
    assert.equal(h.filterBarEl.querySelector('[data-count-for="skipped"]').textContent, "1");
    assert.equal(h.btnToggleEl.classList.contains("has-errors"), true);

    h.filterBarEl.querySelector('[data-log-filter="error"]').click();
    assert.equal(doneRow.classList.contains("hidden"), true);
    assert.equal(errRow.classList.contains("hidden"), false);
    assert.equal(skipRow.classList.contains("hidden"), true);
    assert.equal(h.emptyEl.classList.contains("hidden"), true);

    // Filter matching zero items shows tailored empty state
    h.panel.clear();
    assert.equal(h.emptyEl.classList.contains("hidden"), false);
    h.panel.appendEntry({
      runId: "run43",
      nodeId: n1.id,
      typeName: "Worker",
      status: "done",
      durationMs: 2,
      stdout: "ok",
    });
    // Still filtered to "error", so 1 entry exists but 0 visible
    assert.equal(h.emptyEl.classList.contains("hidden"), false);
    assert.match(h.emptyEl.textContent, /no error/i);

    // Back to All shows the done row again
    h.filterBarEl.querySelector('[data-log-filter="all"]').click();
    assert.equal(h.emptyEl.classList.contains("hidden"), true);

    // Locate centers viewport on node and selects it
    const locateBtn = h.entriesEl.querySelector('.log-row [data-action="locate"]');
    h.viewport.setTransform(-2000, -2000, 1);
    locateBtn.click();
    assert.deepEqual(h.store.selected, { kind: "node", id: n1.id });
    assert.ok(Math.abs(h.viewport.x) < 1000);
    assert.ok(Math.abs(h.viewport.y) < 1000);

    // Locate notifies cleanly if node was removed
    h.store.removeNode(n1.id);
    locateBtn.click();
    assert.ok(h.notifications.some((n) => n.kind === "error" && /no longer on the canvas/i.test(n.msg)));

    // Copy button copies structured text and reports clipboard failures cleanly
    const copyBtn = h.entriesEl.querySelector('.log-row [data-action="copy"]');
    copyBtn.click();
    await flushAsync(h.env);
    assert.equal(copiedPayloads.length, 1);
    assert.match(copiedPayloads[0], /Worker \(n1\)/);
    assert.match(copiedPayloads[0], /ok/);

    shouldRejectCopy = true;
    copyBtn.click();
    await flushAsync(h.env);
    assert.deepEqual(h.notifications[h.notifications.length - 1], {
      msg: "Clipboard copy failed",
      kind: "error",
    });
  } finally {
    if (prevClipboardDesc) {
      Object.defineProperty(globalThis.navigator, "clipboard", prevClipboardDesc);
    } else {
      delete globalThis.navigator.clipboard;
    }
    h.env.dispose();
  }
});

test("LogsPanel: inspect modal fetches full /api/inspect payload and handles 404 fallback", async () => {
  const inspectRequests = [];
  let mode = "ok";

  async function mockFetch(url) {
    inspectRequests.push(url);
    if (mode === "404") {
      return {
        ok: false,
        status: 404,
        async json() {
          return { error: "Run record not found." };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          run_id: "run99",
          node_id: "n1",
          type_name: "Worker",
          status: "done",
          duration_ms: 14.2,
          stdout: "FULL STDOUT " + "S".repeat(1200),
          stderr: "FULL STDERR " + "E".repeat(1200),
          error: null,
          outputs: {
            output_y: {
              type: "str",
              length: 900,
              value: "FULL_VALUE_" + "X".repeat(880),
              truncated: false,
            },
          },
        };
      },
    };
  }

  const h = setupLogsHarness({ fetchFn: mockFetch });
  try {
    const n1 = h.store.addNode("Worker", 50, 50);
    h.env.flushAllRaf();
    h.panel.toggle(true);
    h.panel.appendEntry({
      runId: "run99",
      nodeId: n1.id,
      typeName: "Worker",
      status: "done",
      durationMs: 14.2,
      stdout: "short stdout",
      stderr: "short stderr",
      outputs: { output_y: { type: "str", preview: "truncated...", truncated: true } },
    });

    // Clicking truncated badge or Inspect button opens modal with full /api/inspect payload
    h.entriesEl.querySelector(".log-trunc-badge").click();
    assert.equal(h.inspectDialogEl.open, true);
    await flushAsync(h.env);

    assert.deepEqual(inspectRequests, ["/api/inspect/run99/n1"]);
    const bodyText = h.inspectDialogEl.querySelector("#li-body").textContent;
    assert.match(bodyText, /FULL STDOUT S{20,}/);
    assert.match(bodyText, /FULL STDERR E{20,}/);
    assert.match(bodyText, /FULL_VALUE_X{20,}/);

    // Close modal
    h.inspectDialogEl.querySelector("#li-btn-done").click();
    assert.equal(h.inspectDialogEl.open, false);

    // 404 fallback displays cached log entry cleanly with a note
    mode = "404";
    h.entriesEl.querySelector('[data-action="inspect"]').click();
    await flushAsync(h.env);
    assert.equal(h.inspectDialogEl.open, true);
    const fallbackText = h.inspectDialogEl.querySelector("#li-body").textContent;
    assert.match(fallbackText, /cached log entry/i);
    assert.match(fallbackText, /short stdout/);
    assert.match(fallbackText, /short stderr/);
  } finally {
    h.env.dispose();
  }
});

test("LogsPanel: smart auto-scroll follows bottom only when already near bottom", () => {
  const h = setupLogsHarness();
  try {
    h.panel.toggle(true);
    h.entriesEl.clientHeight = 200;
    h.entriesEl.scrollHeight = 600;
    h.entriesEl.scrollTop = 390; // Within 32px of bottom (600 - 390 - 200 = 10)

    h.panel.appendEntry({
      runId: "r1",
      nodeId: "n1",
      typeName: "Worker",
      status: "done",
      durationMs: 1,
      stdout: "one",
    });
    h.entriesEl.scrollHeight = 720;
    h.env.flushAllRaf();
    assert.equal(h.entriesEl.scrollTop, 720);

    // User scrolls up to inspect older logs -> new entries must NOT yank scrollTop down
    h.entriesEl.scrollTop = 120;
    h.panel.appendEntry({
      runId: "r1",
      nodeId: "n2",
      typeName: "Worker",
      status: "done",
      durationMs: 1,
      stdout: "two",
    });
    h.entriesEl.scrollHeight = 840;
    h.env.flushAllRaf();
    assert.equal(h.entriesEl.scrollTop, 120);
  } finally {
    h.env.dispose();
  }
});
