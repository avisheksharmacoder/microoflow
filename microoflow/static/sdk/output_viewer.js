import { copyTextSafe } from "./renderers/base.js";
import { getRenderer } from "./renderers/index.js";

/**
 * Full-size modal dialog viewer for expanding any View node's output.
 */
export class OutputViewerDialog {
  constructor({ dialogEl, store, onNotify }) {
    this.dialogEl = dialogEl;
    this.store = store;
    this.onNotify = onNotify || (() => {});

    this._nodeId = null;
    this._rawMode = false;
    this._currentViewData = null;

    this._titleEl = dialogEl.querySelector("#ov-title");
    this._badgeEl = dialogEl.querySelector("#ov-badge");
    this._summaryEl = dialogEl.querySelector("#ov-summary");
    this._modeToggleEl = dialogEl.querySelector("#ov-mode-toggle");
    this._btnCopy = dialogEl.querySelector("#ov-btn-copy");
    this._btnClose = dialogEl.querySelector("#ov-btn-close");
    this._btnDone = dialogEl.querySelector("#ov-btn-done");
    this._bodyEl = dialogEl.querySelector("#ov-body");

    this._bindEvents();
  }

  openNode(nodeId) {
    const node = this.store.nodes.get(nodeId);
    if (!node || !node.viewData) return;
    this._nodeId = nodeId;
    this._rawMode = Boolean(node.viewRaw);
    this._currentViewData = node.viewData;
    this._titleEl.textContent = `${node.type} (${node.id})`;
    this._render();
    if (!this.dialogEl.open) {
      this.dialogEl.showModal();
    }
  }

  close() {
    this._nodeId = null;
    this._currentViewData = null;
    this._bodyEl.textContent = "";
    if (this.dialogEl.open) {
      this.dialogEl.close();
    }
  }

  _render() {
    const viewData = this._currentViewData;
    if (!viewData || !viewData.payload) return;
    const renderer = getRenderer(viewData.kind);
    const payload = viewData.payload;

    this._badgeEl.textContent = renderer.getBadge(payload);
    this._badgeEl.dataset.viewKind = viewData.kind;
    this._summaryEl.textContent = renderer.getSummary(payload);

    const canToggleRaw = renderer.supportsRawToggle();
    this._modeToggleEl.classList.toggle("hidden", !canToggleRaw);
    if (canToggleRaw) {
      const labels = typeof renderer.getModeLabels === "function"
        ? renderer.getModeLabels()
        : { rendered: "Rendered", raw: "Raw" };
      for (const btn of this._modeToggleEl.querySelectorAll("[data-ov-mode]")) {
        const isRawBtn = btn.dataset.ovMode === "raw";
        btn.classList.toggle("active", isRawBtn === this._rawMode);
        btn.textContent = isRawBtn ? labels.raw : labels.rendered;
      }
    }

    this._bodyEl.scrollTop = 0;
    this._bodyEl.scrollLeft = 0;
    renderer.render(this._bodyEl, payload, { mode: "modal", raw: this._rawMode });
  }

  _bindEvents() {
    this._btnClose.addEventListener("click", () => this.close());
    this._btnDone.addEventListener("click", () => this.close());

    this._btnCopy.addEventListener("click", () => {
      if (!this._currentViewData?.payload) return;
      const renderer = getRenderer(this._currentViewData.kind);
      const text = renderer.getCopyText(this._currentViewData.payload);
      copyTextSafe(text, {
        onSuccess: () => this.onNotify("Copied output to clipboard"),
        onError: () => this.onNotify("Clipboard copy failed", "error"),
      });
    });

    this._modeToggleEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ov-mode]");
      if (!btn) return;
      this._rawMode = btn.dataset.ovMode === "raw";
      this._render();
    });

    this.dialogEl.addEventListener("click", (e) => {
      if (e.target === this.dialogEl) this.close();
    });

    this.dialogEl.addEventListener("cancel", () => {
      this._nodeId = null;
      this._currentViewData = null;
      this._bodyEl.textContent = "";
    });
  }
}

