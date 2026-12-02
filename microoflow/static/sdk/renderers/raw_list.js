import { BaseViewRenderer, createEl, formatInlineValue, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { appendTokenizedJsonLine, appendTokenizedPythonLine, createHighlightedValueNode } from "./syntax.js";

export class ListRenderer extends BaseViewRenderer {
  constructor() {
    super("list");
  }

  getSummary(payload) {
    if (Array.isArray(payload?.data)) {
      const count = payload.length ?? payload.data.length;
      return `${count} item${count === 1 ? "" : "s"}`;
    }
    return payload?.python_type || "";
  }

  supportsRawToggle() {
    return true;
  }

  getModeLabels() {
    return { rendered: "List", raw: "JSON" };
  }

  getCopyText(payload) {
    if (Array.isArray(payload?.data)) {
      return JSON.stringify(payload.data, null, 2);
    }
    return super.getCopyText(payload);
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const items = Array.isArray(payload?.data) ? payload.data : null;

    if (!items) {
      const text = formatInlineValue(payload?.data ?? payload?.repr ?? "");
      renderLineNumberedRaw(container, text.replace(/\r\n|\r/g, "\n").split("\n"), {
        maxLines: options.mode === "modal" ? Infinity : 120,
        renderLineContent: (codeEl, line) => appendTokenizedPythonLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    if (items.length === 0) {
      container.appendChild(createEl("div", "mf-view-empty", "[] (empty list)"));
      return;
    }

    if (options.raw) {
      const jsonText = JSON.stringify(items, null, 2);
      renderLineNumberedRaw(container, jsonText.split("\n"), {
        maxLines: options.mode === "modal" ? Infinity : 150,
        renderLineContent: (codeEl, line) => appendTokenizedJsonLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    const wrap = createEl("div", "mf-seq-list");
    const maxItems = options.mode === "modal" ? Infinity : 100;
    const limit = Math.min(items.length, maxItems);

    for (let i = 0; i < limit; i++) {
      const item = items[i];
      const row = createEl("div", "mf-seq-row");
      row.appendChild(createEl("span", "mf-seq-idx", `[${i}]`));

      const valWrap = createEl("div", "mf-seq-val");
      valWrap.appendChild(createHighlightedValueNode(item));
      row.appendChild(valWrap);
      wrap.appendChild(row);
    }

    container.appendChild(wrap);
    if (items.length > limit) {
      container.appendChild(
        createEl("div", "mf-view-trunc-note", `Showing ${limit} of ${items.length} items — Expand to view all`)
      );
    }
    renderTruncationBanner(container, payload);
  }
}
