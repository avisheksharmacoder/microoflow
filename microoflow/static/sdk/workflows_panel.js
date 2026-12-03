/**
 * Project-local Saved Workflows panel (`saved_workflows/`),
 * Save / Rename name prompt modal, and 2-step permanent delete confirmation.
 */
export class WorkflowsPanel {
  constructor({
    listEl,
    countEl,
    nameDialogEl,
    deleteDialogEl,
    saveChoiceDialogEl = null,
    store,
    onLoadWorkflowData,
    onNotify,
    fetchFn = null,
  }) {
    this.listEl = listEl;
    this.countEl = countEl;
    this.nameDialogEl = nameDialogEl;
    this.deleteDialogEl = deleteDialogEl;
    this.saveChoiceDialogEl = saveChoiceDialogEl;
    this.store = store;
    this.onLoadWorkflowData = onLoadWorkflowData || ((wf) => this.store.loadJSON(wf));
    this.onNotify = onNotify || (() => {});
    this._fetch = fetchFn || ((...args) => globalThis.fetch(...args));

    this.workflows = [];
    this.activeName = null;
    this.suggestedName = "";
    this._needsSaveTargetChoice = false;
    this._isApplyingLoad = false;

    this._nameMode = null; // "save" | "rename"
    this._renameOldName = null;
    this._deleteTarget = null;
    this._deleteStep = 1;
    this._busy = false;

    this._nameForm = nameDialogEl.querySelector("#wf-name-form");
    this._nameTitleEl = nameDialogEl.querySelector("#wf-name-title");
    this._nameInputEl = nameDialogEl.querySelector("#wf-name-input");
    this._nameErrorEl = nameDialogEl.querySelector("#wf-name-error");
    this._btnNameClose = nameDialogEl.querySelector("#btn-wf-name-close");
    this._btnNameCancel = nameDialogEl.querySelector("#btn-wf-name-cancel");
    this._btnNameSubmit = nameDialogEl.querySelector("#btn-wf-name-submit");

    this._delTitleEl = deleteDialogEl.querySelector("#wf-delete-title");
    this._delStepEl = deleteDialogEl.querySelector("#wf-delete-step-badge");
    this._delMsgEl = deleteDialogEl.querySelector("#wf-delete-message");
    this._btnDelClose = deleteDialogEl.querySelector("#btn-wf-delete-close");
    this._btnDelCancel = deleteDialogEl.querySelector("#btn-wf-delete-cancel");
    this._btnDelConfirm = deleteDialogEl.querySelector("#btn-wf-delete-confirm");

    this._choiceMsgEl = saveChoiceDialogEl?.querySelector("#wf-choice-message") || null;
    this._btnChoiceClose = saveChoiceDialogEl?.querySelector("#btn-wf-choice-close") || null;
    this._btnChoiceCancel = saveChoiceDialogEl?.querySelector("#btn-wf-choice-cancel") || null;
    this._btnChoiceNew = saveChoiceDialogEl?.querySelector("#btn-wf-choice-new") || null;
    this._btnChoiceOverwrite = saveChoiceDialogEl?.querySelector("#btn-wf-choice-overwrite") || null;

    this._bindEvents();
    this.render();
  }

  async refresh() {
    try {
      const res = await this._fetch("/api/workflows", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      this.workflows = Array.isArray(data.workflows) ? data.workflows : [];
      if (this.activeName && !this.workflows.some((w) => w.name === this.activeName)) {
        this.activeName = null;
        this._needsSaveTargetChoice = false;
      }
      this.render();
    } catch (err) {
      this.onNotify(`Failed to load saved workflows: ${err.message}`, "error");
    }
  }

  setActiveName(name, { needsSaveTargetChoice = false } = {}) {
    this.activeName = name || null;
    this._needsSaveTargetChoice = Boolean(this.activeName && needsSaveTargetChoice);
    if (this.activeName) this.suggestedName = "";
    this.render();
    this.store.emit("workflow:meta", { activeName: this.activeName });
  }

  setExternalLoad(filename = "") {
    this.activeName = null;
    this._needsSaveTargetChoice = false;
    const raw = String(filename || "").trim();
    const low = raw.toLowerCase();
    if (low.endsWith(".flow.json")) {
      this.suggestedName = raw.slice(0, -".flow.json".length).trim();
    } else if (low.endsWith(".json")) {
      this.suggestedName = raw.slice(0, -".json".length).trim();
    } else {
      this.suggestedName = raw;
    }
    this.render();
    this.store.emit("workflow:meta", { activeName: this.activeName });
  }

  render() {
    if (this.countEl) {
      this.countEl.textContent = String(this.workflows.length);
    }
    this.listEl.innerHTML = "";

    if (this.workflows.length === 0) {
      const empty = document.createElement("div");
      empty.className = "saved-workflows-empty";
      empty.textContent = "No saved workflows yet";
      this.listEl.appendChild(empty);
      return;
    }

    for (const item of this.workflows) {
      const row = document.createElement("div");
      row.className = "saved-workflow-item";
      if (item.name === this.activeName) {
        row.classList.add("active");
      }
      row.dataset.workflowName = item.name;
      row.title = `Load ${item.name}`;

      const nameEl = document.createElement("span");
      nameEl.className = "saved-workflow-name";
      nameEl.textContent = item.name;

      const actions = document.createElement("div");
      actions.className = "saved-workflow-actions";

      const renameBtn = document.createElement("button");
      renameBtn.type = "button";
      renameBtn.className = "icon-btn saved-wf-btn rename";
      renameBtn.dataset.action = "rename";
      renameBtn.title = "Rename Workflow";
      renameBtn.setAttribute("aria-label", `Rename ${item.name}`);
      renameBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 20h9"></path>
          <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"></path>
        </svg>
      `;

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "icon-btn saved-wf-btn delete";
      deleteBtn.dataset.action = "delete";
      deleteBtn.title = "Delete Workflow";
      deleteBtn.setAttribute("aria-label", `Delete ${item.name}`);
      deleteBtn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="3 6 5 6 21 6"></polyline>
          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
          <path d="M10 11v6"></path>
          <path d="M14 11v6"></path>
          <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
        </svg>
      `;

      actions.append(renameBtn, deleteBtn);
      row.append(nameEl, actions);

      row.addEventListener("click", (e) => {
        if (e.target.closest(".saved-wf-btn")) return;
        this.openWorkflow(item.name);
      });
      renameBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openRenameDialog(item.name);
      });
      deleteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openDeleteDialog(item.name);
      });

      this.listEl.appendChild(row);
    }
  }

  async triggerSave() {
    if (this._busy) return;
    if (this.activeName) {
      if (this._needsSaveTargetChoice && this.saveChoiceDialogEl) {
        this.openSaveChoiceDialog();
        return;
      }
      await this._saveToBackend(this.activeName, { overwrite: true });
      return;
    }
    this.openSaveDialog();
  }

  openSaveChoiceDialog() {
    if (!this.saveChoiceDialogEl || !this.activeName) {
      this.openSaveDialog();
      return;
    }
    if (this._choiceMsgEl) {
      this._choiceMsgEl.textContent = `You cleared "${this.activeName}". Save your changes to "${this.activeName}" or as a new workflow?`;
    }
    if (!this.saveChoiceDialogEl.open) {
      this.saveChoiceDialogEl.showModal();
    }
  }

  closeSaveChoiceDialog() {
    if (this.saveChoiceDialogEl?.open) {
      this.saveChoiceDialogEl.close();
    }
  }

  openSaveDialog({ blank = false } = {}) {
    this._nameMode = "save";
    this._renameOldName = null;
    this._nameTitleEl.textContent = "Save Workflow";
    this._btnNameSubmit.textContent = "Save";
    this._nameInputEl.value = blank ? "" : (this.suggestedName || "");
    this._clearNameError();
    if (!this.nameDialogEl.open) {
      this.nameDialogEl.showModal();
    }
    if (typeof this._nameInputEl.focus === "function") this._nameInputEl.focus();
    if (typeof this._nameInputEl.select === "function") this._nameInputEl.select();
  }

  openRenameDialog(name) {
    this._nameMode = "rename";
    this._renameOldName = name;
    this._nameTitleEl.textContent = "Rename Workflow";
    this._btnNameSubmit.textContent = "Rename";
    this._nameInputEl.value = name;
    this._clearNameError();
    if (!this.nameDialogEl.open) {
      this.nameDialogEl.showModal();
    }
    if (typeof this._nameInputEl.focus === "function") this._nameInputEl.focus();
    if (typeof this._nameInputEl.select === "function") this._nameInputEl.select();
  }

  closeNameDialog() {
    this._nameMode = null;
    this._renameOldName = null;
    this._clearNameError();
    if (this.nameDialogEl.open) {
      this.nameDialogEl.close();
    }
  }

  openDeleteDialog(name) {
    this._deleteTarget = name;
    this._deleteStep = 1;
    this._renderDeleteStep();
    if (!this.deleteDialogEl.open) {
      this.deleteDialogEl.showModal();
    }
  }

  closeDeleteDialog() {
    this._deleteTarget = null;
    this._deleteStep = 1;
    if (this.deleteDialogEl.open) {
      this.deleteDialogEl.close();
    }
  }

  _renderDeleteStep() {
    const name = this._deleteTarget || "";
    if (this._deleteStep === 1) {
      this._delTitleEl.textContent = "Delete Workflow";
      this._delStepEl.textContent = "Step 1 of 2";
      this._delMsgEl.textContent = `Are you sure you want to delete "${name}"?`;
      this._btnDelConfirm.textContent = "Continue";
    } else {
      this._delTitleEl.textContent = "Confirm Permanent Delete";
      this._delStepEl.textContent = "Step 2 of 2";
      this._delMsgEl.textContent = `Permanently delete "${name}.flow.json" from saved_workflows? This cannot be undone.`;
      this._btnDelConfirm.textContent = "Delete Permanently";
    }
  }

  async openWorkflow(name) {
    if (this.store.running) {
      this.onNotify("Stop the active run before loading another workflow.", "error");
      return false;
    }
    if (this.store.locked) {
      this.onNotify("Unlock canvas to load a workflow.", "error");
      return false;
    }
    if (this._busy) return false;
    this._busy = true;
    let shouldRefresh = false;
    try {
      const res = await this._fetch(`/api/workflows/${encodeURIComponent(name)}`, {
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 404) shouldRefresh = true;
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      this._isApplyingLoad = true;
      try {
        this.onLoadWorkflowData(data.workflow);
      } finally {
        this._isApplyingLoad = false;
      }
      this.setActiveName(data.name || name);
      this.onNotify(`Loaded ${data.name || name}`);
      return true;
    } catch (err) {
      this.onNotify(`Load failed: ${err.message}`, "error");
      return false;
    } finally {
      this._busy = false;
      if (shouldRefresh) {
        await this.refresh();
      }
    }
  }

  async _saveToBackend(name, { overwrite }) {
    this._busy = true;
    try {
      const res = await this._fetch("/api/workflows/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          workflow: this.store.toJSON(),
          overwrite,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      this.activeName = data.name;
      this.suggestedName = "";
      this._needsSaveTargetChoice = false;
      await this.refresh();
      this.store.emit("workflow:meta", { activeName: this.activeName });
      this.onNotify(`Saved ${data.filename || `${data.name}.flow.json`}`);
      return true;
    } catch (err) {
      if (this.nameDialogEl.open) {
        this._showNameError(err.message);
      } else {
        this.onNotify(`Save failed: ${err.message}`, "error");
      }
      return false;
    } finally {
      this._busy = false;
    }
  }

  async _submitNameForm() {
    if (this._busy) return;
    const nextName = this._nameInputEl.value.trim();
    if (!nextName) {
      this._showNameError("Please enter a workflow name.");
      if (typeof this._nameInputEl.focus === "function") this._nameInputEl.focus();
      return;
    }
    this._clearNameError();

    if (this._nameMode === "save") {
      const ok = await this._saveToBackend(nextName, { overwrite: false });
      if (ok) this.closeNameDialog();
      return;
    }

    if (this._nameMode === "rename") {
      const oldName = this._renameOldName;
      if (!oldName || nextName === oldName) {
        this.closeNameDialog();
        return;
      }
      this._busy = true;
      let shouldRefresh = false;
      try {
        const res = await this._fetch("/api/workflows/rename", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ old_name: oldName, new_name: nextName }),
        });
        const data = await res.json();
        if (!res.ok) {
          if (res.status === 404) shouldRefresh = true;
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        if (this.activeName === oldName) {
          this.activeName = data.name;
          this.store.emit("workflow:meta", { activeName: this.activeName });
        }
        this.closeNameDialog();
        await this.refresh();
        this.onNotify(`Renamed to ${data.name}`);
      } catch (err) {
        this._showNameError(err.message);
      } finally {
        this._busy = false;
        if (shouldRefresh) {
          await this.refresh();
        }
      }
    }
  }

  async _confirmDeleteStep() {
    if (this._busy || !this._deleteTarget) return;
    if (this._deleteStep === 1) {
      this._deleteStep = 2;
      this._renderDeleteStep();
      return;
    }

    const name = this._deleteTarget;
    this._busy = true;
    let shouldRefresh = false;
    try {
      const res = await this._fetch("/api/workflows/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 404) shouldRefresh = true;
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (this.activeName === name) {
        this.activeName = null;
        this._needsSaveTargetChoice = false;
        this.store.emit("workflow:meta", { activeName: this.activeName });
      }
      this.closeDeleteDialog();
      await this.refresh();
      this.onNotify(`Deleted ${name}`);
    } catch (err) {
      this.closeDeleteDialog();
      this.onNotify(`Delete failed: ${err.message}`, "error");
    } finally {
      this._busy = false;
      if (shouldRefresh) {
        await this.refresh();
      }
    }
  }

  _showNameError(msg) {
    this._nameErrorEl.textContent = msg;
    this._nameErrorEl.classList.remove("hidden");
  }

  _clearNameError() {
    this._nameErrorEl.textContent = "";
    this._nameErrorEl.classList.add("hidden");
  }

  _bindEvents() {
    this._btnNameClose.addEventListener("click", () => this.closeNameDialog());
    this._btnNameCancel.addEventListener("click", () => this.closeNameDialog());
    this._nameForm.addEventListener("submit", (e) => {
      e.preventDefault();
      this._submitNameForm();
    });
    this.nameDialogEl.addEventListener("cancel", () => {
      this._nameMode = null;
      this._renameOldName = null;
      this._clearNameError();
    });

    this._btnDelClose.addEventListener("click", () => this.closeDeleteDialog());
    this._btnDelCancel.addEventListener("click", () => this.closeDeleteDialog());
    this._btnDelConfirm.addEventListener("click", () => this._confirmDeleteStep());
    this.deleteDialogEl.addEventListener("cancel", () => {
      this._deleteTarget = null;
      this._deleteStep = 1;
    });

    if (this.saveChoiceDialogEl) {
      this._btnChoiceClose?.addEventListener("click", () => this.closeSaveChoiceDialog());
      this._btnChoiceCancel?.addEventListener("click", () => this.closeSaveChoiceDialog());
      this._btnChoiceNew?.addEventListener("click", () => {
        this.closeSaveChoiceDialog();
        this.openSaveDialog({ blank: true });
      });
      this._btnChoiceOverwrite?.addEventListener("click", async () => {
        const targetName = this.activeName;
        this.closeSaveChoiceDialog();
        if (targetName) {
          await this._saveToBackend(targetName, { overwrite: true });
        }
      });
    }

    this.store.on("node:remove", () => {
      if (!this._isApplyingLoad && this.activeName && this.store.nodes.size === 0) {
        this._needsSaveTargetChoice = true;
      }
    });
    this.store.on("graph:reset", () => {
      if (!this._isApplyingLoad && this.activeName) {
        this._needsSaveTargetChoice = true;
      }
    });
  }
}

