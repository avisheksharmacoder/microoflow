import { copyTextSafe, createEl } from "./renderers/base.js";
import { appendTokenizedJsonText } from "./renderers/syntax.js";

const STATUS_LABELS = {
  done: "DONE",
  error: "ERROR",
  skipped: "SKIPPED",
};

const EMPTY_MESSAGES = {
  all: "Run a workflow to see per-node logs, stdout/stderr, and output previews.",
  error: "No error entries in this run.",
  done: "No completed entries in this run.",
  skipped: "No skipped entries in this run.",
};

function formatClockTime(tsSeconds = null) {
  const date = tsSeconds ? new Date(tsSeconds * 1000) : new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function appendSection(parent, kind, label, contentNode) {
  const sec = createEl("div", `log-section ${kind}`);
  sec.appendChild(createEl("div", "log-section-label", label));
  sec.appendChild(contentNode);
  parent.appendChild(sec);
}

function formatEntryCopyText(entry) {
  const title = entry.title || `${entry.typeName || "Node"}${entry.nodeId ? ` (${entry.nodeId})` : ""}`;
  const status = STATUS_LABELS[entry.status] || String(entry.status || "INFO").toUpperCase();
  const meta = entry.meta || (entry.status === "skipped" ? "skipped" : `${entry.durationMs ?? 0}ms`);
  const lines = [`[${status}] ${title} · ${meta} (${entry.timeLabel || ""})`];

  if (entry.error) lines.push(`error:\n${entry.error}`);
  if (entry.stdout?.trim()) lines.push(`stdout:\n${entry.stdout.trim()}`);
  if (entry.stderr?.trim()) lines.push(`stderr:\n${entry.stderr.trim()}`);
  if (entry.reason) lines.push(`reason: ${entry.reason}`);

  const outEntries = Object.entries(entry.outputs || {});
  if (outEntries.length > 0) {
    lines.push("outputs:");
    for (const [port, info] of outEntries) {
      lines.push(`  ${port} (${info.type}): ${info.preview}`);
    }
  } else if (entry.viewKind) {
    lines.push(`[rendered ${entry.viewKind} view]`);
  }

  if (entry.detail && !entry.error && !entry.stdout && !entry.stderr && outEntries.length === 0) {
    lines.push(entry.detail);
  }
  return lines.join("\n");
}

function formatInspectCopyText(data) {
  const title = `${data.type_name || "Node"} (${data.node_id || ""})`;
  const lines = [`[${String(data.status || "").toUpperCase()}] ${title} · ${data.duration_ms ?? 0}ms`];
  if (data.error) lines.push(`\n--- ERROR ---\n${data.error}`);
  if (data.stdout?.trim()) lines.push(`\n--- STDOUT ---\n${data.stdout.trimEnd()}`);
  if (data.stderr?.trim()) lines.push(`\n--- STDERR ---\n${data.stderr.trimEnd()}`);
  const outputs = Object.entries(data.outputs || {});
  if (outputs.length > 0) {
    lines.push("\n--- OUTPUTS ---");
    for (const [port, info] of outputs) {
      const val = info.value ?? info.preview ?? "";
      lines.push(`${port} (${info.type}):\n${val}`);
    }
  }
  return lines.join("\n");
}

/**
 * Execution Logs Drawer + 80% Full-Screen Dev View + Full Node Inspection Modal.
 */
export class LogsPanel {
  constructor({
    drawerEl,
    backdropEl = null,
    btnToggleEl,
    runMetaEl,
    entriesEl,
    filterBarEl = null,
    emptyEl = null,
    btnClearEl,
    btnMaximizeEl = null,
    btnCloseEl,
    inspectDialogEl = null,
    store = null,
    viewport = null,
    canvasSDK = null,
    onNotify = null,
    fetchFn = null,
  }) {
    this.drawerEl = drawerEl;
    this.backdropEl = backdropEl;
    this.btnToggleEl = btnToggleEl;
    this.runMetaEl = runMetaEl;
    this.entriesEl = entriesEl;
    this.filterBarEl = filterBarEl;
    this.emptyEl = emptyEl;
    this.btnClearEl = btnClearEl;
    this.btnMaximizeEl = btnMaximizeEl;
    this.btnCloseEl = btnCloseEl;
    this.inspectDialogEl = inspectDialogEl;
    this.store = store;
    this.viewport = viewport;
    this.canvasSDK = canvasSDK;
    this.onNotify = onNotify || (() => {});
    this._fetch = fetchFn || ((...args) => globalThis.fetch(...args));

    this._entries = [];
    this._entryById = new Map();
    this._nextId = 1;
    this._counts = { all: 0, error: 0, done: 0, skipped: 0 };
    this._filter = "all";
    this._maximized = false;
    this._scrollRaf = null;
    this._inspectSeq = 0;
    this._currentInspectText = "";

    this._iconExpand = btnMaximizeEl?.querySelector(".icon-log-expand") || null;
    this._iconRestore = btnMaximizeEl?.querySelector(".icon-log-restore") || null;

    this._inspectTitleEl = inspectDialogEl?.querySelector("#li-title") || null;
    this._inspectStatusEl = inspectDialogEl?.querySelector("#li-status") || null;
    this._inspectMetaEl = inspectDialogEl?.querySelector("#li-meta") || null;
    this._inspectBodyEl = inspectDialogEl?.querySelector("#li-body") || null;
    this._inspectCopyBtn = inspectDialogEl?.querySelector("#li-btn-copy") || null;
    this._inspectCloseBtn = inspectDialogEl?.querySelector("#li-btn-close") || null;
    this._inspectDoneBtn = inspectDialogEl?.querySelector("#li-btn-done") || null;

    this._bindEvents();
    this._syncEmptyAndCounts();
  }

  isOpen() {
    return !this.drawerEl.classList.contains("hidden");
  }

  toggle(forceOpen = null) {
    const open = forceOpen !== null ? Boolean(forceOpen) : !this.isOpen();
    this.drawerEl.classList.toggle("hidden", !open);
    this.btnToggleEl?.classList.toggle("active", open);
    this.btnToggleEl?.setAttribute("aria-expanded", String(open));
    if (!open && this._maximized) {
      this.setMaximized(false);
    } else if (open && this.backdropEl) {
      this.backdropEl.classList.toggle("hidden", !this._maximized);
    }
    return open;
  }

  setMaximized(forceMaximized = null) {
    const next = forceMaximized !== null ? Boolean(forceMaximized) : !this._maximized;
    this._maximized = next;
    this.drawerEl.classList.toggle("maximized", next);
    if (this.backdropEl) {
      this.backdropEl.classList.toggle("hidden", !(next && this.isOpen()));
    }
    if (this.btnMaximizeEl) {
      this.btnMaximizeEl.classList.toggle("active", next);
      this.btnMaximizeEl.setAttribute("aria-pressed", String(next));
      const label = next ? "Restore Compact Logs" : "Maximize Logs (80% Screen)";
      this.btnMaximizeEl.title = label;
      this.btnMaximizeEl.setAttribute("aria-label", label);
    }
    this._iconExpand?.classList.toggle("hidden", next);
    this._iconRestore?.classList.toggle("hidden", !next);
    return next;
  }

  setRunMeta(text) {
    if (this.runMetaEl) {
      this.runMetaEl.textContent = text;
    }
  }

  setRunStarted(runId, totalNodes) {
    this.btnToggleEl?.classList.remove("has-errors");
    this.setRunMeta(`Run ${runId} · ${totalNodes} nodes`);
  }

  setRunFinished({ run_id, status, passed, failed }) {
    this.btnToggleEl?.classList.toggle("has-errors", Boolean(failed > 0));
    this.setRunMeta(`Run ${run_id} · ${status} (${passed} ok, ${failed} failed)`);
  }

  setFilter(filterKind) {
    const next = ["all", "error", "done", "skipped"].includes(filterKind) ? filterKind : "all";
    this._filter = next;

    if (this.filterBarEl) {
      for (const btn of this.filterBarEl.querySelectorAll("[data-log-filter]")) {
        btn.classList.toggle("active", btn.dataset.logFilter === next);
      }
    }

    for (const item of this._entries) {
      const visible = next === "all" || item.entry.status === next;
      item.rowEl.classList.toggle("hidden", !visible);
    }
    this._syncEmptyAndCounts();
  }

  clear({ metaText = "Cleared" } = {}) {
    if (this._scrollRaf) {
      cancelAnimationFrame(this._scrollRaf);
      this._scrollRaf = null;
    }
    this._entries = [];
    this._entryById.clear();
    this._counts = { all: 0, error: 0, done: 0, skipped: 0 };
    this.entriesEl.textContent = "";
    this.btnToggleEl?.classList.remove("has-errors");
    if (metaText !== null) {
      this.setRunMeta(metaText);
    }
    this._syncEmptyAndCounts();
  }

  appendEntry(rawEntry) {
    const status = rawEntry.status || "done";
    const entry = {
      ...rawEntry,
      status,
      timeLabel: rawEntry.timeLabel || formatClockTime(rawEntry.ts),
    };
    const entryId = String(this._nextId++);
    const rowEl = this._buildRowElement(entry, entryId);
    const visible = this._filter === "all" || status === this._filter;
    if (!visible) rowEl.classList.add("hidden");

    const nearBottom =
      (this.entriesEl.scrollHeight - this.entriesEl.scrollTop - this.entriesEl.clientHeight) <= 32;

    this._entries.push({ id: entryId, entry, rowEl });
    this._entryById.set(entryId, { id: entryId, entry, rowEl });
    this._counts.all++;
    if (Object.prototype.hasOwnProperty.call(this._counts, status)) {
      this._counts[status]++;
    }
    if (status === "error") {
      this.btnToggleEl?.classList.add("has-errors");
    }

    this.entriesEl.appendChild(rowEl);
    this._syncEmptyAndCounts();

    if (visible && nearBottom && !this._scrollRaf) {
      this._scrollRaf = requestAnimationFrame(() => {
        this._scrollRaf = null;
        this.entriesEl.scrollTop = this.entriesEl.scrollHeight;
      });
    }
  }

  _buildRowElement(entry, entryId) {
    const status = entry.status;
    const row = createEl("div", `log-row ${status}`);
    row.dataset.entryId = entryId;
    row.dataset.status = status;
    if (entry.nodeId) row.dataset.nodeId = entry.nodeId;
    if (entry.runId) row.dataset.runId = entry.runId;

    const head = createEl("div", "log-row-head");
    const headLeft = createEl("div", "log-row-head-left");
    headLeft.appendChild(createEl("span", `log-status-pill ${status}`, STATUS_LABELS[status] || status.toUpperCase()));
    const titleText = entry.title || `${entry.typeName || "Node"}${entry.nodeId ? ` (${entry.nodeId})` : ""}`;
    headLeft.appendChild(createEl("span", "log-row-title", titleText));

    const headRight = createEl("div", "log-row-head-right");
    headRight.appendChild(createEl("span", "log-row-time", entry.timeLabel));
    const durText = entry.meta || (status === "skipped" ? "skipped" : `${entry.durationMs ?? 0}ms`);
    headRight.appendChild(createEl("span", "log-row-duration", durText));

    const actions = createEl("div", "log-row-actions");
    if (entry.nodeId) {
      const locateBtn = createEl("button", "text-btn log-action-btn", "Locate");
      locateBtn.type = "button";
      locateBtn.dataset.action = "locate";
      locateBtn.title = "Center canvas on this node";
      actions.appendChild(locateBtn);
    }
    const copyBtn = createEl("button", "text-btn log-action-btn", "Copy");
    copyBtn.type = "button";
    copyBtn.dataset.action = "copy";
    copyBtn.title = "Copy log entry";
    actions.appendChild(copyBtn);

    const canInspect = Boolean(entry.runId && entry.nodeId && (status === "done" || status === "error"));
    if (canInspect) {
      const inspectBtn = createEl("button", "text-btn log-action-btn inspect", "Inspect");
      inspectBtn.type = "button";
      inspectBtn.dataset.action = "inspect";
      inspectBtn.title = "Inspect full outputs, stdout, and stderr";
      actions.appendChild(inspectBtn);
    }

    headRight.appendChild(actions);
    head.append(headLeft, headRight);
    row.appendChild(head);

    const sections = createEl("div", "log-row-sections");
    if (entry.error) {
      appendSection(sections, "error", "ERROR", createEl("pre", "log-section-pre", entry.error));
    }
    if (entry.stdout?.trim()) {
      appendSection(sections, "stdout", "STDOUT", createEl("pre", "log-section-pre", entry.stdout.trimEnd()));
    }
    if (entry.stderr?.trim()) {
      appendSection(sections, "stderr", "STDERR", createEl("pre", "log-section-pre", entry.stderr.trimEnd()));
    }

    const outEntries = Object.entries(entry.outputs || {});
    if (outEntries.length > 0 || entry.viewKind) {
      const outWrap = createEl("div", "log-output-list");
      for (const [port, info] of outEntries) {
        const item = createEl("div", "log-output-item");
        const meta = createEl("div", "log-output-head");
        meta.appendChild(createEl("span", "log-output-key", port));
        meta.appendChild(createEl("span", "log-output-type", info.type || "any"));
        if (info.truncated && canInspect) {
          const badge = createEl("button", "log-trunc-badge", "truncated · Inspect");
          badge.type = "button";
          badge.dataset.action = "inspect";
          meta.appendChild(badge);
        }
        item.appendChild(meta);
        item.appendChild(createEl("div", "log-output-preview", info.preview ?? ""));
        outWrap.appendChild(item);
      }
      if (entry.viewKind && outEntries.length === 0) {
        outWrap.appendChild(createEl("div", "log-output-view-note", `[rendered ${entry.viewKind} view]`));
      }
      appendSection(sections, "outputs", "OUTPUTS", outWrap);
    }

    if (status === "skipped" && entry.reason) {
      appendSection(sections, "skipped", "REASON", createEl("div", "log-section-text", entry.reason));
    }

    if (sections.children.length === 0 && entry.detail) {
      appendSection(sections, status, "DETAIL", createEl("pre", "log-section-pre", entry.detail));
    }

    if (sections.children.length > 0) {
      row.appendChild(sections);
    }
    return row;
  }

  _syncEmptyAndCounts() {
    if (this.filterBarEl) {
      for (const countEl of this.filterBarEl.querySelectorAll("[data-count-for]")) {
        const key = countEl.dataset.countFor;
        countEl.textContent = String(this._counts[key] ?? 0);
      }
    }

    if (!this.emptyEl) return;
    const visibleCount = this._filter === "all"
      ? this._counts.all
      : (this._counts[this._filter] ?? 0);

    if (visibleCount > 0) {
      this.emptyEl.classList.add("hidden");
      return;
    }

    this.emptyEl.textContent = this._counts.all === 0
      ? EMPTY_MESSAGES.all
      : (EMPTY_MESSAGES[this._filter] || EMPTY_MESSAGES.all);
    this.emptyEl.classList.remove("hidden");
  }

  _locateNode(nodeId) {
    const bounds = this.canvasSDK?.getNodeBounds(nodeId);
    if (!bounds) {
      this.onNotify(`Node ${nodeId} is no longer on the canvas.`, "error");
      return;
    }
    if (this._maximized) {
      this.setMaximized(false);
    }
    this.store?.select({ kind: "node", id: nodeId });
    this.viewport?.centerOn(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  }

  async inspectNode(runId, nodeId, fallbackEntry = null) {
    if (!this.inspectDialogEl || !this._inspectBodyEl) return;
    const seq = ++this._inspectSeq;

    const fallback = fallbackEntry || {};
    const title = `${fallback.typeName || "Node"} (${nodeId})`;
    const status = fallback.status || "done";

    if (this._inspectTitleEl) this._inspectTitleEl.textContent = title;
    if (this._inspectStatusEl) {
      this._inspectStatusEl.textContent = STATUS_LABELS[status] || status.toUpperCase();
      this._inspectStatusEl.className = `log-status-pill ${status}`;
    }
    if (this._inspectMetaEl) {
      this._inspectMetaEl.textContent = fallback.durationMs !== undefined ? `${fallback.durationMs}ms` : "";
    }
    this._inspectBodyEl.textContent = "";
    this._inspectBodyEl.appendChild(createEl("div", "li-loading", "Loading full node inspection..."));
    this._currentInspectText = "";

    if (!this.inspectDialogEl.open) {
      this.inspectDialogEl.showModal();
    }

    try {
      const res = await this._fetch(
        `/api/inspect/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}`,
        { cache: "no-store" }
      );
      if (seq !== this._inspectSeq) return;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (seq !== this._inspectSeq) return;
      this._renderInspectPayload(data);
    } catch {
      if (seq !== this._inspectSeq) return;
      this._renderInspectFallback(fallback);
    }
  }

  _renderInspectPayload(data) {
    if (!this._inspectBodyEl) return;
    this._inspectBodyEl.textContent = "";
    const status = data.status || "done";
    if (this._inspectTitleEl) {
      this._inspectTitleEl.textContent = `${data.type_name || "Node"} (${data.node_id || ""})`;
    }
    if (this._inspectStatusEl) {
      this._inspectStatusEl.textContent = STATUS_LABELS[status] || status.toUpperCase();
      this._inspectStatusEl.className = `log-status-pill ${status}`;
    }
    if (this._inspectMetaEl) {
      this._inspectMetaEl.textContent = data.duration_ms !== undefined ? `${data.duration_ms}ms` : "";
    }

    this._currentInspectText = formatInspectCopyText(data);

    if (data.error) {
      appendSection(this._inspectBodyEl, "error", "ERROR", createEl("pre", "li-pre", data.error));
    }
    if (data.stdout?.trim()) {
      appendSection(this._inspectBodyEl, "stdout", "STDOUT", createEl("pre", "li-pre", data.stdout.trimEnd()));
    }
    if (data.stderr?.trim()) {
      appendSection(this._inspectBodyEl, "stderr", "STDERR", createEl("pre", "li-pre", data.stderr.trimEnd()));
    }

    const outputs = Object.entries(data.outputs || {});
    if (outputs.length > 0) {
      const list = createEl("div", "li-outputs-list");
      for (const [port, info] of outputs) {
        const card = createEl("div", "li-output-card");
        const head = createEl("div", "li-output-head");
        head.appendChild(createEl("span", "log-output-key", port));
        const typeLabel = info.length !== undefined ? `${info.type} (${info.length})` : info.type;
        head.appendChild(createEl("span", "log-output-type", typeLabel));
        if (info.truncated) {
          head.appendChild(createEl("span", "li-trunc-pill", "server cap 100 KB"));
        }
        card.appendChild(head);

        const pre = createEl("pre", "li-pre");
        const text = info.value ?? info.preview ?? "";
        if ((info.type === "dict" || info.type === "list") && text) {
          appendTokenizedJsonText(pre, text);
        } else {
          pre.textContent = text;
        }
        card.appendChild(pre);
        list.appendChild(card);
      }
      appendSection(this._inspectBodyEl, "outputs", "FULL OUTPUTS", list);
    }

    if (this._inspectBodyEl.children.length === 0) {
      this._inspectBodyEl.appendChild(createEl("div", "mf-view-empty", "No stdout, stderr, or outputs recorded for this node."));
    }
  }

  _renderInspectFallback(entry) {
    if (!this._inspectBodyEl) return;
    this._inspectBodyEl.textContent = "";
    this._currentInspectText = formatEntryCopyText(entry);
    this._inspectBodyEl.appendChild(
      createEl(
        "div",
        "mf-view-trunc-note",
        "Full server payload unavailable (run superseded or expired); showing cached log entry."
      )
    );
    if (entry.error) {
      appendSection(this._inspectBodyEl, "error", "ERROR", createEl("pre", "li-pre", entry.error));
    }
    if (entry.stdout?.trim()) {
      appendSection(this._inspectBodyEl, "stdout", "STDOUT", createEl("pre", "li-pre", entry.stdout.trimEnd()));
    }
    if (entry.stderr?.trim()) {
      appendSection(this._inspectBodyEl, "stderr", "STDERR", createEl("pre", "li-pre", entry.stderr.trimEnd()));
    }
    const outEntries = Object.entries(entry.outputs || {});
    if (outEntries.length > 0) {
      const list = createEl("div", "li-outputs-list");
      for (const [port, info] of outEntries) {
        const card = createEl("div", "li-output-card");
        const head = createEl("div", "li-output-head");
        head.appendChild(createEl("span", "log-output-key", port));
        head.appendChild(createEl("span", "log-output-type", info.type || "any"));
        card.appendChild(head);
        card.appendChild(createEl("pre", "li-pre", info.preview ?? ""));
        list.appendChild(card);
      }
      appendSection(this._inspectBodyEl, "outputs", "CACHED PREVIEWS", list);
    }
  }

  closeInspect() {
    this._inspectSeq++;
    this._currentInspectText = "";
    if (this._inspectBodyEl) this._inspectBodyEl.textContent = "";
    if (this.inspectDialogEl?.open) {
      this.inspectDialogEl.close();
    }
  }

  _bindEvents() {
    this.btnToggleEl?.addEventListener("click", () => this.toggle());
    this.btnCloseEl?.addEventListener("click", () => this.toggle(false));
    this.btnClearEl?.addEventListener("click", () => this.clear());
    this.btnMaximizeEl?.addEventListener("click", () => this.setMaximized());
    this.backdropEl?.addEventListener("click", () => this.setMaximized(false));

    this.filterBarEl?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-log-filter]");
      if (!btn) return;
      this.setFilter(btn.dataset.logFilter);
    });

    this.entriesEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const row = btn.closest(".log-row");
      const item = row ? this._entryById.get(row.dataset.entryId) : null;
      if (!item) return;
      const { entry } = item;
      const action = btn.dataset.action;

      if (action === "locate" && entry.nodeId) {
        this._locateNode(entry.nodeId);
        return;
      }
      if (action === "copy") {
        copyTextSafe(formatEntryCopyText(entry), {
          onSuccess: () => this.onNotify("Copied log entry to clipboard"),
          onError: () => this.onNotify("Clipboard copy failed", "error"),
        });
        return;
      }
      if (action === "inspect" && entry.runId && entry.nodeId) {
        this.inspectNode(entry.runId, entry.nodeId, entry);
      }
    });

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this._maximized && this.isOpen() && !this.inspectDialogEl?.open) {
        this.setMaximized(false);
      }
    });

    if (this.inspectDialogEl) {
      this._inspectCloseBtn?.addEventListener("click", () => this.closeInspect());
      this._inspectDoneBtn?.addEventListener("click", () => this.closeInspect());
      this._inspectCopyBtn?.addEventListener("click", () => {
        if (!this._currentInspectText) return;
        copyTextSafe(this._currentInspectText, {
          onSuccess: () => this.onNotify("Copied inspection output to clipboard"),
          onError: () => this.onNotify("Clipboard copy failed", "error"),
        });
      });
      this.inspectDialogEl.addEventListener("click", (e) => {
        if (e.target === this.inspectDialogEl) this.closeInspect();
      });
      this.inspectDialogEl.addEventListener("cancel", () => {
        this._inspectSeq++;
        this._currentInspectText = "";
        if (this._inspectBodyEl) this._inspectBodyEl.textContent = "";
      });
    }
  }
}

