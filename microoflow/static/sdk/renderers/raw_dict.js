import { BaseViewRenderer, createEl, formatInlineValue, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { appendTokenizedJsonLine, appendTokenizedPythonLine, createHighlightedValueNode } from "./syntax.js";

const TYPE_COLOR_KIND = {
  str: "str",
  int: "int",
  float: "float",
  bool: "bool",
  list: "list",
  dict: "dict",
};

function inferFallbackValueType(v) {
  if (v === null || v === undefined) return "NoneType";
  if (Array.isArray(v)) return "list";
  if (typeof v === "object") return "dict";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "string") return "str";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  return typeof v;
}

function buildDictEntries(payload) {
  if (Array.isArray(payload?.entries)) return payload.entries;
  if (payload?.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    return Object.entries(payload.data).map(([k, v]) => ({
      key: k,
      key_repr: JSON.stringify(k),
      key_type: "str",
      value_type: inferFallbackValueType(v),
      value: v,
    }));
  }
  return null;
}

export class DictRenderer extends BaseViewRenderer {
  constructor() {
    super("dict");
  }

  getSummary(payload) {
    if (payload?.python_type === "dict") {
      const count = payload.length ?? Object.keys(payload.data || {}).length;
      return `${count} key${count === 1 ? "" : "s"}`;
    }
    return payload?.python_type || "";
  }

  supportsRawToggle() {
    return true;
  }

  getModeLabels() {
    return { rendered: "Tree", raw: "JSON" };
  }

  getCopyText(payload) {
    if (payload?.data !== undefined) {
      return JSON.stringify(payload.data, null, 2);
    }
    return super.getCopyText(payload);
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const entries = buildDictEntries(payload);
    if (!entries) {
      const text = formatInlineValue(payload?.data ?? payload?.repr ?? "");
      renderLineNumberedRaw(container, text.replace(/\r\n|\r/g, "\n").split("\n"), {
        maxLines: options.mode === "modal" ? Infinity : 120,
        renderLineContent: (codeEl, line) => appendTokenizedPythonLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    if (entries.length === 0) {
      container.appendChild(createEl("div", "mf-view-empty", "{} (empty dict)"));
      return;
    }

    if (options.raw) {
      const jsonText = JSON.stringify(payload?.data ?? {}, null, 2);
      renderLineNumberedRaw(container, jsonText.split("\n"), {
        maxLines: options.mode === "modal" ? Infinity : 150,
        renderLineContent: (codeEl, line) => appendTokenizedJsonLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    const wrap = createEl("div", "mf-kv-list");
    const maxItems = options.mode === "modal" ? Infinity : 80;
    const limit = Math.min(entries.length, maxItems);

    for (let i = 0; i < limit; i++) {
      const entry = entries[i];
      const row = createEl("div", "mf-kv-row");
      const keyCol = createEl("div", "mf-kv-key-wrap");
      keyCol.appendChild(createEl("span", "mf-tok-key mf-kv-key", entry.key));
      if (entry.value_type) {
        const typeBadge = createEl("span", "mf-kv-type", entry.value_type);
        typeBadge.dataset.typeKind = TYPE_COLOR_KIND[entry.value_type] || "any";
        keyCol.appendChild(typeBadge);
      }

      const valCol = createEl("div", "mf-kv-val");
      valCol.appendChild(createHighlightedValueNode(entry.value));

      row.append(keyCol, valCol);
      wrap.appendChild(row);
    }

    container.appendChild(wrap);
    if (entries.length > limit) {
      container.appendChild(
        createEl("div", "mf-view-trunc-note", `Showing ${limit} of ${entries.length} keys — Expand to view all`)
      );
    }
    renderTruncationBanner(container, payload);
  }
}
