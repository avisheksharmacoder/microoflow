import { createEl, createSvgIcon } from "./dom.js";

/**
 * Floating right-click mini-dialog (Run / Settings / Delete) above a node
 * and per-instance Node Settings modal dialog.
 */
export class NodeMenu {
  constructor({ stageEl, store, viewport, canvasSDK, onRunNode, onOpenSettings, onNotify }) {
    this.stageEl = stageEl;
    this.store = store;
    this.viewport = viewport;
    this.canvasSDK = canvasSDK;
    this.onRunNode = onRunNode;
    this.onOpenSettings = onOpenSettings;
    this.onNotify = onNotify || (() => { });

    this._activeNodeId = null;
    this._raf = null;

    this.el = this._buildShell();
    this.stageEl.appendChild(this.el);

    this._btnRun = this.el.querySelector('[data-action="run"]');
    this._btnSettings = this.el.querySelector('[data-action="settings"]');
    this._btnDelete = this.el.querySelector('[data-action="delete"]');

    this._bindEvents();
  }

  open(nodeId) {
    const node = this.store.nodes.get(nodeId);
    if (!node) {
      this.close();
      return;
    }

    this._activeNodeId = nodeId;
    this._syncButtonStates();
    this.el.classList.remove("hidden");
    this.reposition();
  }

  close() {
    this._activeNodeId = null;
    this.el.classList.add("hidden");
  }

  toggle(nodeId) {
    if (this._activeNodeId === nodeId && !this.el.classList.contains("hidden")) {
      this.close();
      return;
    }
    this.store.select({ kind: "node", id: nodeId });
    this.open(nodeId);
  }

  reposition() {
    if (!this._activeNodeId || this.el.classList.contains("hidden")) return;
    const b = this.canvasSDK.getNodeBounds(this._activeNodeId);
    if (!b) {
      this.close();
      return;
    }

    const stageRect = this.viewport.getStageRect();
    const stageW = stageRect.width;
    const stageH = stageRect.height;
    const scale = this.viewport.scale;

    const nodeLeft = b.x * scale + this.viewport.x;
    const nodeTop = b.y * scale + this.viewport.y;
    const nodeWidth = b.width * scale;
    const nodeRight = nodeLeft + nodeWidth;
    const nodeBottom = nodeTop + b.height * scale;

    if (nodeRight < 0 || nodeLeft > stageW || nodeBottom < 0 || nodeTop > stageH) {
      this.el.style.visibility = "hidden";
      return;
    }
    this.el.style.visibility = "visible";

    const gap = 10;
    const pad = 10;
    const menuW = this.el.offsetWidth || 120;
    const menuH = this.el.offsetHeight || 40;

    let left = nodeLeft + (nodeWidth - menuW) / 2;
    left = Math.max(pad, Math.min(stageW - menuW - pad, left));

    let top = nodeTop - menuH - gap;
    if (top < pad) {
      top = nodeBottom + gap;
    }
    top = Math.max(pad, Math.min(stageH - menuH - pad, top));

    this.el.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }

  _scheduleReposition() {
    if (this._raf || !this._activeNodeId) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.reposition();
    });
  }

  _syncButtonStates() {
    this._btnRun.disabled = this.store.running;
    this._btnDelete.disabled = this.store.locked;
    this._btnDelete.title = this.store.locked ? "Unlock canvas to delete node" : "Delete Node";
  }

  _buildShell() {
    const el = createEl("aside", "floating-pill mf-node-menu hidden");
    el.setAttribute("role", "toolbar");
    el.setAttribute("aria-label", "Node Actions");

    const runBtn = createEl("button", "icon-btn mf-node-menu-btn run");
    runBtn.type = "button";
    runBtn.dataset.action = "run";
    runBtn.title = "Run Node";
    runBtn.setAttribute("aria-label", "Run Node");
    runBtn.appendChild(
      createSvgIcon(
        "0 0 24 24",
        [{ tag: "polygon", attrs: { points: "7 4 20 12 7 20 7 4" } }],
        { fill: "currentColor", stroke: null, "stroke-width": null, "stroke-linecap": null, "stroke-linejoin": null }
      )
    );

    const settingsBtn = createEl("button", "icon-btn mf-node-menu-btn settings");
    settingsBtn.type = "button";
    settingsBtn.dataset.action = "settings";
    settingsBtn.title = "Node Settings";
    settingsBtn.setAttribute("aria-label", "Node Settings");
    settingsBtn.appendChild(
      createSvgIcon("0 0 24 24", [
        { tag: "circle", attrs: { cx: 12, cy: 12, r: 3 } },
        {
          tag: "path",
          attrs: {
            d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51.2.08.42.12.64.12H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
          },
        },
      ])
    );

    const divider = createEl("span", "pill-divider");

    const deleteBtn = createEl("button", "icon-btn mf-node-menu-btn delete");
    deleteBtn.type = "button";
    deleteBtn.dataset.action = "delete";
    deleteBtn.title = "Delete Node";
    deleteBtn.setAttribute("aria-label", "Delete Node");
    deleteBtn.appendChild(
      createSvgIcon("0 0 24 24", [
        { tag: "polyline", attrs: { points: "3 6 5 6 21 6" } },
        { tag: "path", attrs: { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" } },
        { tag: "path", attrs: { d: "M10 11v6" } },
        { tag: "path", attrs: { d: "M14 11v6" } },
        { tag: "path", attrs: { d: "M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" } },
      ])
    );

    el.append(runBtn, settingsBtn, divider, deleteBtn);

    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("wheel", (e) => e.stopPropagation());
    el.addEventListener("contextmenu", (e) => e.preventDefault());

    runBtn.addEventListener("click", () => {
      const nodeId = this._activeNodeId;
      this.close();
      if (nodeId) this.onRunNode(nodeId);
    });

    settingsBtn.addEventListener("click", () => {
      const nodeId = this._activeNodeId;
      this.close();
      if (nodeId) this.onOpenSettings(nodeId);
    });

    deleteBtn.addEventListener("click", () => {
      const nodeId = this._activeNodeId;
      if (!nodeId) return;
      if (this.store.locked) {
        this.onNotify("Unlock canvas to delete nodes.", "error");
        return;
      }
      this.close();
      this.store.removeNode(nodeId);
    });

    return el;
  }

  _bindEvents() {
    this.store.on("node:contextmenu", ({ nodeId }) => this.open(nodeId));
    this.store.on("node:menu:toggle", ({ nodeId }) => this.toggle(nodeId));
    this.store.on("node:settings:open", () => this.close());

    this.store.on("selection:change", (sel) => {
      if (!sel || sel.kind !== "node" || sel.id !== this._activeNodeId) {
        this.close();
      }
    });

    this.store.on("node:move", (node) => {
      if (node.id === this._activeNodeId) this._scheduleReposition();
    });

    this.store.on("node:remove", (node) => {
      if (node.id === this._activeNodeId) this.close();
    });

    this.store.on("lock:change", () => {
      if (this._activeNodeId) this._syncButtonStates();
    });

    this.store.on("graph:reset", () => this.close());
    this.store.on("graph:sync", () => this.close());
    this.viewport.onChange(() => this._scheduleReposition());
    window.addEventListener("resize", () => this._scheduleReposition());

    window.addEventListener("pointerdown", (e) => {
      if (this._activeNodeId && !this.el.contains(e.target)) {
        this.close();
      }
    });

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this._activeNodeId) {
        this.close();
      }
    });
  }
}

export class NodeSettingsDialog {
  constructor({ dialogEl, store, onNotify }) {
    this.dialogEl = dialogEl;
    this.store = store;
    this.onNotify = onNotify || (() => { });

    this._nodeId = null;
    this._controls = [];

    this._formEl = dialogEl.querySelector("#node-settings-form");
    this._titleEl = dialogEl.querySelector("#node-settings-title");
    this._descEl = dialogEl.querySelector("#node-settings-desc");
    this._noteEl = dialogEl.querySelector("#node-settings-note");
    this._fieldsEl = dialogEl.querySelector("#node-settings-fields");
    this._errorEl = dialogEl.querySelector("#node-settings-error");
    this._btnReset = dialogEl.querySelector("#btn-ns-reset");
    this._btnCancel = dialogEl.querySelector("#btn-ns-cancel");
    this._btnClose = dialogEl.querySelector("#btn-ns-close");
    this._btnApply = dialogEl.querySelector("#btn-ns-apply");

    this._bindEvents();
  }

  open(nodeId) {
    const node = this.store.nodes.get(nodeId);
    const schema = node ? this.store.getSchema(node.type) : null;
    if (!node || !schema) return;

    this._nodeId = nodeId;
    this._controls = [];
    this._clearError();
    this.store.emit("node:settings:open", { nodeId });

    this._titleEl.textContent = `${schema.type_name} (${node.id})`;
    if (schema.description) {
      this._descEl.textContent = schema.description;
      this._descEl.classList.remove("hidden");
    } else {
      this._descEl.textContent = "";
      this._descEl.classList.add("hidden");
    }

    const locked = this.store.locked;
    this._noteEl.textContent = locked
      ? "Canvas is locked — unlock canvas editing to modify settings."
      : "Temporary changes apply only to this node; newly added nodes keep Python base defaults.";
    this._btnReset.disabled = locked || schema.inputs.length === 0;
    this._btnApply.disabled = locked || schema.inputs.length === 0;

    this._fieldsEl.textContent = "";
    if (schema.inputs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ns-empty";
      empty.textContent = "This node defines no configurable input fields.";
      this._fieldsEl.appendChild(empty);
    } else {
      for (const port of schema.inputs) {
        this._fieldsEl.appendChild(this._buildFieldRow(node, port, locked));
      }
    }

    if (!this.dialogEl.open) {
      this.dialogEl.showModal();
    }

    if (!locked) {
      const firstEditable = this._controls.find(
        ({ port, control }) => !control.disabled && !this.store.getIncomingEdge(node.id, port.name)
      );
      if (firstEditable && typeof firstEditable.control.focus === "function") {
        firstEditable.control.focus();
      }
    }
  }

  close() {
    this._nodeId = null;
    this._controls = [];
    this._clearError();
    if (this.dialogEl.open) {
      this.dialogEl.close();
    }
  }

  _buildFieldRow(node, port, locked) {
    const row = document.createElement("div");
    row.className = "ns-field-row";
    row.dataset.portName = port.name;

    const labelLine = document.createElement("div");
    labelLine.className = "ns-field-head";

    const labelLeft = document.createElement("div");
    labelLeft.className = "ns-field-title-wrap";
    const nameEl = document.createElement("label");
    nameEl.className = "ns-field-name";
    nameEl.textContent = port.label;
    const typeEl = document.createElement("span");
    typeEl.className = "ns-field-type";
    typeEl.textContent = port.type_label;
    labelLeft.append(nameEl, typeEl);
    labelLine.appendChild(labelLeft);

    const incoming = this.store.getIncomingEdge(node.id, port.name);
    if (incoming) {
      const wired = document.createElement("span");
      wired.className = "ns-field-badge wired";
      wired.textContent = `wired (${incoming.source})`;
      wired.title = "Incoming wire overrides inline value during execution";
      labelLine.appendChild(wired);
    } else if (port.required) {
      const req = document.createElement("span");
      req.className = "ns-field-badge req";
      req.textContent = "required";
      labelLine.appendChild(req);
    }

    const inputId = `ns-input-${port.name}`;
    nameEl.htmlFor = inputId;

    const currentVal = node.values[port.name];
    let control;

    if (port.type_kind === "bool") {
      const toggleWrap = document.createElement("label");
      toggleWrap.className = "ns-checkbox-wrap";
      const cb = document.createElement("input");
      cb.id = inputId;
      cb.type = "checkbox";
      cb.className = "mf-port-checkbox";
      cb.disabled = locked;
      this._setControlValue(cb, port, currentVal);
      const txt = document.createElement("span");
      txt.className = "ns-checkbox-label";
      txt.textContent = cb.checked ? "Enabled (true)" : "Disabled (false)";
      cb.addEventListener("change", () => {
        txt.textContent = cb.checked ? "Enabled (true)" : "Disabled (false)";
      });
      toggleWrap.append(cb, txt);
      control = cb;
      row.append(labelLine, toggleWrap);
    } else if (
      port.type_kind === "list" ||
      port.type_kind === "dict" ||
      (typeof currentVal === "string" && (currentVal.includes("\n") || currentVal.length > 52))
    ) {
      const ta = document.createElement("textarea");
      ta.id = inputId;
      ta.className = "ns-textarea";
      ta.rows = port.type_kind === "list" || port.type_kind === "dict" ? 4 : 3;
      ta.disabled = locked;
      ta.placeholder = port.type_kind === "list" ? "[...]" : port.type_kind === "dict" ? "{...}" : "";
      this._setControlValue(ta, port, currentVal);
      control = ta;
      row.append(labelLine, ta);
    } else {
      const input = document.createElement("input");
      input.id = inputId;
      input.className = "ns-input";
      input.type = port.type_kind === "int" || port.type_kind === "float" ? "number" : "text";
      if (port.type_kind === "float") input.step = "any";
      input.disabled = locked;
      input.placeholder = port.required ? "required" : String(port.default ?? "");
      this._setControlValue(input, port, currentVal);
      control = input;
      row.append(labelLine, input);
    }

    this._controls.push({ port, control });
    return row;
  }

  _setControlValue(control, port, val) {
    if (port.type_kind === "bool") {
      control.checked = typeof val === "string"
        ? ["true", "1", "yes"].includes(val.trim().toLowerCase())
        : Boolean(val);
      control.dispatchEvent(new Event("change"));
      return;
    }

    if (port.type_kind === "list" || port.type_kind === "dict") {
      if (val !== null && val !== undefined && val !== "") {
        try {
          const parsed = typeof val === "string" ? JSON.parse(val) : val;
          control.value = JSON.stringify(parsed, null, 2);
          return;
        } catch {
          control.value = String(val);
          return;
        }
      }
      control.value = "";
      return;
    }

    control.value = val !== null && val !== undefined ? String(val) : "";
  }

  _resetFormToDefaults() {
    const node = this._nodeId ? this.store.nodes.get(this._nodeId) : null;
    if (!node) return;
    this._clearError();
    const defaults = this.store.getDefaultValues(node.type);
    for (const { port, control } of this._controls) {
      this._setControlValue(control, port, defaults[port.name]);
    }
  }

  _applyChanges() {
    if (this.store.locked || !this._nodeId) return;
    const node = this.store.nodes.get(this._nodeId);
    if (!node) {
      this.close();
      return;
    }

    this._clearError();
    const nextValues = {};
    for (const { port, control } of this._controls) {
      if (port.type_kind === "bool") {
        nextValues[port.name] = Boolean(control.checked);
        continue;
      }

      const raw = control.value;
      if ((port.type_kind === "list" || port.type_kind === "dict") && raw.trim() !== "") {
        try {
          const parsed = JSON.parse(raw);
          nextValues[port.name] = JSON.stringify(parsed);
        } catch (err) {
          this._showError(`Invalid JSON for '${port.label}': ${err.message}`);
          control.focus();
          return;
        }
      } else if (
        raw === "" &&
        port.has_default &&
        port.default === null &&
        node.values[port.name] === null
      ) {
        nextValues[port.name] = null;
      } else {
        nextValues[port.name] = raw;
      }
    }

    this.store.updateNodeValues(node.id, nextValues);
    const label = `${node.type} (${node.id})`;
    this.close();
    this.onNotify(`Updated ${label} settings`);
  }

  _showError(msg) {
    this._errorEl.textContent = msg;
    this._errorEl.classList.remove("hidden");
  }

  _clearError() {
    this._errorEl.textContent = "";
    this._errorEl.classList.add("hidden");
  }

  _bindEvents() {
    this._btnReset.addEventListener("click", () => this._resetFormToDefaults());
    this._btnCancel.addEventListener("click", () => this.close());
    this._btnClose.addEventListener("click", () => this.close());
    this._formEl.addEventListener("submit", (e) => {
      e.preventDefault();
      this._applyChanges();
    });
    this.dialogEl.addEventListener("cancel", () => {
      this._nodeId = null;
      this._controls = [];
      this._clearError();
    });
  }
}

