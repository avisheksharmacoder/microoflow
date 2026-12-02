import test from "node:test";
import assert from "node:assert/strict";

import { createEvent, createStudioEnvironment } from "./dom_harness.mjs";
import { GraphStore } from "../../microoflow/static/sdk/store.js";
import { WorkflowsPanel } from "../../microoflow/static/sdk/workflows_panel.js";

async function flushAsync(env, rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await env.flushMicrotasks();
  }
}

function setupWorkflowsHarness() {
  const env = createStudioEnvironment();
  const { document } = env;

  const listEl = document.createElement("div");
  listEl.id = "saved-workflows-list";
  const countEl = document.createElement("span");
  countEl.id = "saved-workflows-count";

  const nameDialogEl = document.createElement("dialog");
  nameDialogEl.id = "workflow-name-dialog";
  nameDialogEl.innerHTML = `
    <form id="wf-name-form">
      <h2 id="wf-name-title">Save Workflow</h2>
      <button id="btn-wf-name-close" type="button"></button>
      <input id="wf-name-input" type="text" />
      <div id="wf-name-error" class="hidden"></div>
      <button id="btn-wf-name-cancel" type="button"></button>
      <button id="btn-wf-name-submit" type="submit">Save</button>
    </form>
  `;

  const deleteDialogEl = document.createElement("dialog");
  deleteDialogEl.id = "workflow-delete-dialog";
  deleteDialogEl.innerHTML = `
    <div>
      <h2 id="wf-delete-title">Delete Workflow</h2>
      <span id="wf-delete-step-badge">Step 1 of 2</span>
      <button id="btn-wf-delete-close" type="button"></button>
      <p id="wf-delete-message"></p>
      <button id="btn-wf-delete-cancel" type="button"></button>
      <button id="btn-wf-delete-confirm" type="button">Continue</button>
    </div>
  `;

  const saveChoiceDialogEl = document.createElement("dialog");
  saveChoiceDialogEl.id = "workflow-save-choice-dialog";
  saveChoiceDialogEl.innerHTML = `
    <div>
      <h2>Save Changes</h2>
      <button id="btn-wf-choice-close" type="button"></button>
      <p id="wf-choice-message"></p>
      <button id="btn-wf-choice-cancel" type="button">Cancel</button>
      <button id="btn-wf-choice-new" type="button">Save as New</button>
      <button id="btn-wf-choice-overwrite" type="button">Save to Current</button>
    </div>
  `;

  document.body.append(listEl, countEl, nameDialogEl, deleteDialogEl, saveChoiceDialogEl);

  const store = new GraphStore();
  store.setSchemas([
    {
      type_name: "Source",
      description: "",
      is_async: false,
      inputs: [
        { name: "input_x", label: "x", direction: "input", type_kind: "int", type_label: "int", required: false, has_default: true, default: 1 },
      ],
      outputs: [],
    },
  ]);

  const backend = new Map(); // name -> workflow JSON
  const calls = [];
  const notifications = [];

  async function mockFetch(url, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method, body });

    const jsonResp = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return data;
      },
    });

    if (url === "/api/workflows" && method === "GET") {
      const workflows = Array.from(backend.keys())
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
        .map((name) => ({ name, filename: `${name}.flow.json` }));
      return jsonResp(200, { workflows });
    }

    if (url.startsWith("/api/workflows/") && method === "GET") {
      const name = decodeURIComponent(url.slice("/api/workflows/".length));
      if (!backend.has(name)) return jsonResp(404, { error: "Not found" });
      return jsonResp(200, { name, workflow: backend.get(name) });
    }

    if (url === "/api/workflows/save" && method === "POST") {
      if (!body.overwrite && backend.has(body.name)) {
        return jsonResp(409, { error: `Workflow '${body.name}' already exists.` });
      }
      backend.set(body.name, body.workflow);
      return jsonResp(200, { name: body.name, filename: `${body.name}.flow.json` });
    }

    if (url === "/api/workflows/rename" && method === "POST") {
      if (!backend.has(body.old_name)) return jsonResp(404, { error: "Not found" });
      if (backend.has(body.new_name)) return jsonResp(409, { error: `Workflow '${body.new_name}' already exists.` });
      const wf = backend.get(body.old_name);
      backend.delete(body.old_name);
      backend.set(body.new_name, wf);
      return jsonResp(200, { name: body.new_name, filename: `${body.new_name}.flow.json` });
    }

    if (url === "/api/workflows/delete" && method === "POST") {
      if (!backend.has(body.name)) return jsonResp(404, { error: "Not found" });
      backend.delete(body.name);
      return jsonResp(200, { deleted: true, name: body.name });
    }

    return jsonResp(404, { error: "Unknown" });
  }

  const panel = new WorkflowsPanel({
    listEl,
    countEl,
    nameDialogEl,
    deleteDialogEl,
    saveChoiceDialogEl,
    store,
    onLoadWorkflowData: (wf) => store.loadJSON(wf),
    onNotify: (msg, kind = "info") => notifications.push({ msg, kind }),
    fetchFn: mockFetch,
  });

  return {
    env,
    store,
    panel,
    backend,
    calls,
    notifications,
    listEl,
    countEl,
    nameDialogEl,
    deleteDialogEl,
    saveChoiceDialogEl,
  };
}

test("WorkflowsPanel: empty state, first save prompt, duplicate conflict, and quick overwrite", async () => {
  const h = setupWorkflowsHarness();
  try {
    await h.panel.refresh();
    assert.equal(h.countEl.textContent, "0");
    assert.ok(h.listEl.querySelector(".saved-workflows-empty"));

    // Pre-seed another workflow so we can verify duplicate name check
    h.backend.set("existing", { version: 1, nodes: [], edges: [] });
    await h.panel.refresh();
    assert.equal(h.countEl.textContent, "1");

    // Add node and trigger first save -> opens Save modal
    const n1 = h.store.addNode("Source", 10, 20);
    await h.panel.triggerSave();
    assert.equal(h.nameDialogEl.open, true);

    // Submitting duplicate name shows inline error and keeps modal open
    h.panel._nameInputEl.value = "existing";
    h.panel._nameForm.dispatchEvent(createEvent("submit"));
    await flushAsync(h.env);
    assert.equal(h.nameDialogEl.open, true);
    assert.equal(h.panel._nameErrorEl.classList.contains("hidden"), false);
    assert.match(h.panel._nameErrorEl.textContent, /already exists/);

    // Save with unique name succeeds, closes modal, marks item active
    h.panel._nameInputEl.value = "flow_alpha";
    h.panel._nameForm.dispatchEvent(createEvent("submit"));
    await flushAsync(h.env);
    assert.equal(h.nameDialogEl.open, false);
    assert.equal(h.panel.activeName, "flow_alpha");
    assert.equal(h.backend.get("flow_alpha").nodes.length, 1);

    // Subsequent triggerSave() overwrites active workflow immediately without opening dialog
    h.store.setNodeValue(n1.id, "input_x", 99);
    await h.panel.triggerSave();
    assert.equal(h.nameDialogEl.open, false);
    assert.equal(h.backend.get("flow_alpha").nodes[0].values.input_x, 99);

    // External file load clears activeName and prefills suggestedName for next Save
    h.panel.setExternalLoad("external_demo.flow.json");
    assert.equal(h.panel.activeName, null);
    assert.equal(h.panel.suggestedName, "external_demo");
    await h.panel.triggerSave();
    assert.equal(h.nameDialogEl.open, true);
    assert.equal(h.panel._nameInputEl.value, "external_demo");
  } finally {
    h.env.dispose();
  }
});

test("WorkflowsPanel: load click, lock guard, rename pencil, and 2-step permanent delete", async () => {
  const h = setupWorkflowsHarness();
  try {
    h.backend.set("alpha", {
      version: 1,
      nodes: [{ id: "n1", type: "Source", x: 40, y: 50, values: { input_x: 11 } }],
      edges: [],
    });
    h.backend.set("beta", {
      version: 1,
      nodes: [{ id: "n1", type: "Source", x: 80, y: 90, values: { input_x: 22 } }],
      edges: [],
    });
    await h.panel.refresh();

    const rows = h.listEl.querySelectorAll(".saved-workflow-item");
    assert.equal(rows.length, 2);

    // Clicking an item loads it immediately and marks active
    rows[1].click();
    await flushAsync(h.env);
    assert.equal(h.panel.activeName, "beta");
    assert.equal(h.store.nodes.get("n1").values.input_x, 22);
    assert.equal(h.listEl.querySelectorAll(".saved-workflow-item")[1].classList.contains("active"), true);

    // Loading is blocked when canvas is locked
    h.store.setLocked(true);
    h.listEl.querySelectorAll(".saved-workflow-item")[0].click();
    await flushAsync(h.env);
    assert.equal(h.panel.activeName, "beta");
    assert.ok(h.notifications.some((n) => n.kind === "error" && /unlock/i.test(n.msg)));
    h.store.setLocked(false);

    // Pencil icon renames active workflow and updates activeName
    const betaRenameBtn = h.listEl.querySelector('.saved-workflow-item[data-workflow-name="beta"] .saved-wf-btn.rename');
    betaRenameBtn.click();
    assert.equal(h.nameDialogEl.open, true);
    assert.equal(h.panel._nameInputEl.value, "beta");
    h.panel._nameInputEl.value = "beta_v2";
    h.panel._nameForm.dispatchEvent(createEvent("submit"));
    await flushAsync(h.env);
    assert.equal(h.nameDialogEl.open, false);
    assert.equal(h.backend.has("beta"), false);
    assert.equal(h.backend.has("beta_v2"), true);
    assert.equal(h.panel.activeName, "beta_v2");

    // Delete icon requires 2 confirmation steps before permanently deleting
    const delBtn = h.listEl.querySelector('.saved-workflow-item[data-workflow-name="beta_v2"] .saved-wf-btn.delete');
    delBtn.click();
    assert.equal(h.deleteDialogEl.open, true);
    assert.equal(h.panel._delStepEl.textContent, "Step 1 of 2");

    // Cancel at Step 1 leaves workflow untouched
    h.panel._btnDelCancel.click();
    assert.equal(h.deleteDialogEl.open, false);
    assert.equal(h.backend.has("beta_v2"), true);

    // Proceed Step 1 -> Step 2, then cancel at Step 2 still leaves workflow untouched
    h.listEl.querySelector('.saved-workflow-item[data-workflow-name="beta_v2"] .saved-wf-btn.delete').click();
    h.panel._btnDelConfirm.click();
    assert.equal(h.deleteDialogEl.open, true);
    assert.equal(h.panel._delStepEl.textContent, "Step 2 of 2");
    assert.match(h.panel._delMsgEl.textContent, /permanently/i);
    h.panel._btnDelCancel.click();
    assert.equal(h.backend.has("beta_v2"), true);

    // Confirm both Step 1 and Step 2 deletes permanently
    h.listEl.querySelector('.saved-workflow-item[data-workflow-name="beta_v2"] .saved-wf-btn.delete').click();
    h.panel._btnDelConfirm.click(); // Step 1 -> Step 2
    assert.equal(h.backend.has("beta_v2"), true);
    h.panel._btnDelConfirm.click(); // Step 2 -> delete
    await flushAsync(h.env);
    assert.equal(h.deleteDialogEl.open, false);
    assert.equal(h.backend.has("beta_v2"), false);
    assert.equal(h.panel.activeName, null);
    assert.equal(h.countEl.textContent, "1");

    // Edge case 1: Loading another workflow while a run is active is blocked
    const nAlpha = h.listEl.querySelector('.saved-workflow-item[data-workflow-name="alpha"]');
    nAlpha.click();
    await flushAsync(h.env);
    assert.equal(h.panel.activeName, "alpha");

    const findRow = (name) =>
      h.listEl.querySelectorAll(".saved-workflow-item").find((el) => el.dataset.workflowName === name);

    h.backend.set("my flow v1.2", {
      version: 1,
      nodes: [{ id: "n1", type: "Source", x: 10, y: 10, values: { input_x: 77 } }],
      edges: [],
    });
    await h.panel.refresh();
    h.store.running = true;
    findRow("my flow v1.2").click();
    await flushAsync(h.env);
    assert.equal(h.panel.activeName, "alpha");
    assert.ok(h.notifications.some((n) => n.kind === "error" && /stop/i.test(n.msg)));
    h.store.running = false;

    // Edge case 2: Spaces/dots in workflow name load and rename cleanly (and duplicate rename shows 409)
    findRow("my flow v1.2").click();
    await flushAsync(h.env);
    assert.equal(h.panel.activeName, "my flow v1.2");
    assert.equal(h.store.nodes.get("n1").values.input_x, 77);

    findRow("my flow v1.2").querySelector(".saved-wf-btn.rename").click();
    h.panel._nameInputEl.value = "alpha";
    h.panel._nameForm.dispatchEvent(createEvent("submit"));
    await flushAsync(h.env);
    assert.equal(h.nameDialogEl.open, true);
    assert.match(h.panel._nameErrorEl.textContent, /already exists/);
    h.panel.closeNameDialog();

    // Edge case 3: Workflow referencing an unregistered node fails gracefully without overwriting activeName
    h.backend.set("missing_node", {
      version: 1,
      nodes: [{ id: "n9", type: "RemovedNodeType", x: 0, y: 0, values: {} }],
      edges: [],
    });
    await h.panel.refresh();
    h.listEl.querySelector('.saved-workflow-item[data-workflow-name="missing_node"]').click();
    await flushAsync(h.env);
    assert.equal(h.panel.activeName, "my flow v1.2");
    assert.ok(h.notifications.some((n) => n.kind === "error" && /not registered/i.test(n.msg)));

    // Edge case 4: Stale entry removed externally on disk returns 404 and auto-refreshes left pane
    h.backend.delete("missing_node");
    h.listEl.querySelector('.saved-workflow-item[data-workflow-name="missing_node"]').click();
    await flushAsync(h.env);
    assert.equal(h.listEl.querySelector('.saved-workflow-item[data-workflow-name="missing_node"]'), null);
  } finally {
    h.env.dispose();
  }
});

test("WorkflowsPanel: prompts to save as new or overwrite when active workflow is cleared and rebuilt", async () => {
  const h = setupWorkflowsHarness();
  try {
    h.backend.set("alpha", {
      version: 1,
      nodes: [
        { id: "n1", type: "Source", x: 20, y: 20, values: { input_x: 10 } },
        { id: "n2", type: "Source", x: 200, y: 20, values: { input_x: 20 } },
      ],
      edges: [],
    });
    h.backend.set("empty_base", {
      version: 1,
      nodes: [],
      edges: [],
    });
    await h.panel.refresh();

    // 1. Loading an already-empty workflow does NOT trigger choice dialog after adding a node
    h.listEl.querySelector('.saved-workflow-item[data-workflow-name="empty_base"]').click();
    await flushAsync(h.env);
    h.store.addNode("Source", 50, 50);
    await h.panel.triggerSave();
    await flushAsync(h.env);
    assert.equal(h.saveChoiceDialogEl.open, false);
    assert.equal(h.backend.get("empty_base").nodes.length, 1);

    // 2. Partial delete (2 -> 1 nodes) keeps canvas non-empty and still quick-saves directly
    h.listEl.querySelector('.saved-workflow-item[data-workflow-name="alpha"]').click();
    await flushAsync(h.env);
    h.store.removeNode("n2");
    h.store.addNode("Source", 300, 20);
    await h.panel.triggerSave();
    await flushAsync(h.env);
    assert.equal(h.saveChoiceDialogEl.open, false);
    assert.equal(h.backend.get("alpha").nodes.length, 2);

    // 3. Deleting ALL nodes until canvas is empty, then adding a new node, triggers choice dialog on Save
    for (const id of Array.from(h.store.nodes.keys())) {
      h.store.removeNode(id);
    }
    assert.equal(h.store.nodes.size, 0);
    const rebuiltNode = h.store.addNode("Source", 120, 120);
    h.store.setNodeValue(rebuiltNode.id, "input_x", 555);

    await h.panel.triggerSave();
    assert.equal(h.saveChoiceDialogEl.open, true);
    assert.match(h.panel._choiceMsgEl.textContent, /alpha/);

    // Cancel preserves prompt requirement on next Save
    h.panel._btnChoiceCancel.click();
    assert.equal(h.saveChoiceDialogEl.open, false);
    await h.panel.triggerSave();
    assert.equal(h.saveChoiceDialogEl.open, true);

    // Choosing "Save as New" opens blank name dialog, blocks duplicate "alpha", saves new workflow & preserves "alpha"
    h.panel._btnChoiceNew.click();
    assert.equal(h.saveChoiceDialogEl.open, false);
    assert.equal(h.nameDialogEl.open, true);
    assert.equal(h.panel._nameInputEl.value, "");

    h.panel._nameInputEl.value = "alpha";
    h.panel._nameForm.dispatchEvent(createEvent("submit"));
    await flushAsync(h.env);
    assert.equal(h.nameDialogEl.open, true);
    assert.match(h.panel._nameErrorEl.textContent, /already exists/);

    h.panel._nameInputEl.value = "alpha_rebuilt";
    h.panel._nameForm.dispatchEvent(createEvent("submit"));
    await flushAsync(h.env);
    assert.equal(h.nameDialogEl.open, false);
    assert.equal(h.panel.activeName, "alpha_rebuilt");
    assert.equal(h.backend.get("alpha").nodes.length, 2);
    assert.equal(h.backend.get("alpha_rebuilt").nodes.length, 1);
    assert.equal(h.backend.get("alpha_rebuilt").nodes[0].values.input_x, 555);

    // 4. Clearing "alpha_rebuilt" and choosing "Save to Current" overwrites active workflow & clears choice flag
    h.store.clear();
    const freshNode = h.store.addNode("Source", 80, 80);
    h.store.setNodeValue(freshNode.id, "input_x", 777);
    await h.panel.triggerSave();
    assert.equal(h.saveChoiceDialogEl.open, true);
    h.panel._btnChoiceOverwrite.click();
    await flushAsync(h.env);
    assert.equal(h.saveChoiceDialogEl.open, false);
    assert.equal(h.backend.get("alpha_rebuilt").nodes[0].values.input_x, 777);

    // Next save overwrites directly without re-opening choice dialog
    h.store.setNodeValue(freshNode.id, "input_x", 888);
    await h.panel.triggerSave();
    await flushAsync(h.env);
    assert.equal(h.saveChoiceDialogEl.open, false);
    assert.equal(h.backend.get("alpha_rebuilt").nodes[0].values.input_x, 888);
  } finally {
    h.env.dispose();
  }
});
