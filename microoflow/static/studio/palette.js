import { createEl } from "../sdk/dom.js";
import { VIEW_META } from "../sdk/renderers/base.js";

/**
 * Manages the searchable left node palette, drag-to-canvas drop, and double-click spawn.
 */
export class PaletteController {
  constructor({ listEl, searchEl, stageEl, store, viewport, onNotify }) {
    this.listEl = listEl;
    this.searchEl = searchEl;
    this.stageEl = stageEl;
    this.store = store;
    this.viewport = viewport;
    this.onNotify = onNotify || (() => {});
    this._spawnOffset = 0;

    this._bindEvents();
  }

  render(filterText = this.searchEl?.value || "") {
    const query = filterText.trim().toLowerCase();
    this.listEl.textContent = "";

    for (const spec of this.store.schemas.values()) {
      const viewLabel = spec.view_kind ? VIEW_META[spec.view_kind]?.badge || spec.view_kind : "";
      if (
        query &&
        !spec.type_name.toLowerCase().includes(query) &&
        !spec.description.toLowerCase().includes(query) &&
        !viewLabel.toLowerCase().includes(query)
      ) {
        continue;
      }

      const card = createEl("div", "palette-item");
      card.draggable = true;

      const head = createEl("div", "palette-item-head");
      const nameEl = createEl("span", "palette-item-name", spec.type_name);
      const metaEl = createEl("span", "palette-item-meta");
      if (spec.view_kind) {
        const viewBadge = createEl("span", "palette-view-badge", viewLabel);
        viewBadge.dataset.viewKind = spec.view_kind;
        metaEl.appendChild(viewBadge);
      }
      metaEl.appendChild(
        createEl("span", "palette-item-counts", `${spec.inputs.length} in · ${spec.outputs.length} out`)
      );
      head.append(nameEl, metaEl);

      const descEl = createEl("div", "palette-item-desc");
      if (spec.description) {
        descEl.textContent = spec.description;
      } else {
        descEl.classList.add("hidden");
      }

      card.append(head, descEl);

      card.addEventListener("dragstart", (e) => {
        if (this.store.locked) {
          e.preventDefault();
          this.onNotify("Unlock canvas to add nodes.", "error");
          return;
        }
        e.dataTransfer.setData("text/microoflow-node", spec.type_name);
        e.dataTransfer.effectAllowed = "copy";
      });

      card.addEventListener("dblclick", () => {
        if (this.store.locked) {
          this.onNotify("Unlock canvas to add nodes.", "error");
          return;
        }
        const rect = this.stageEl.getBoundingClientRect();
        const center = this.viewport.screenToWorld(rect.width / 2, rect.height / 2);
        const shift = (this._spawnOffset++ % 6) * 28;
        this.store.addNode(spec.type_name, center.x - 128 + shift, center.y - 70 + shift);
      });

      this.listEl.appendChild(card);
    }
  }

  _bindEvents() {
    this.searchEl?.addEventListener("input", () => this.render(this.searchEl.value));

    this.stageEl.addEventListener("dragover", (e) => {
      if (e.dataTransfer.types.includes("text/microoflow-node")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }
    });

    this.stageEl.addEventListener("drop", (e) => {
      const typeName = e.dataTransfer.getData("text/microoflow-node");
      if (!typeName) return;
      e.preventDefault();
      if (this.store.locked) {
        this.onNotify("Unlock canvas to add nodes.", "error");
        return;
      }
      const worldPt = this.viewport.clientToWorld(e.clientX, e.clientY);
      this.store.addNode(typeName, worldPt.x - 128, worldPt.y - 24);
    });
  }
}

