import { BaseViewRenderer, createEl, renderTruncationBanner } from "./base.js";
import { appendTokenizedJsonLine, appendTokenizedJsonText, appendTokenizedPythonLine, appendTokenizedPythonText } from "./syntax.js";

const TYPE_COLOR_KIND = {
  str: "str",
  int: "int",
  float: "float",
  bool: "bool",
  tuple: "any",
  NoneType: "any",
};

function renderTupleItem(item, index) {
  const row = createEl("div", "mf-tuple-row");
  row.appendChild(createEl("span", "mf-seq-idx", `(${index})`));

  const pyType = item?.python_type || "any";
  const badge = createEl("span", "mf-data-type-pill", pyType);
  badge.dataset.typeKind = TYPE_COLOR_KIND[pyType] || "any";
  row.appendChild(badge);

  const val = createEl("div", "mf-tuple-val");
  if (pyType === "bool") {
    val.appendChild(createEl("span", `mf-cell-bool ${item.data ? "true" : "false"}`, item.data ? "True" : "False"));
  } else if (pyType === "NoneType") {
    val.appendChild(createEl("span", "mf-tok-null", "None"));
  } else if (pyType === "int" || pyType === "float") {
    val.appendChild(createEl("span", "mf-tok-num", item.repr ?? String(item.data)));
  } else if (pyType === "tuple" && Array.isArray(item.items)) {
    appendTokenizedPythonLine(val, item.repr || `tuple(${item.length ?? item.items.length})`);
  } else if (pyType === "str") {
    val.appendChild(createEl("span", "mf-tok-str", item.data ?? ""));
  } else if (item.repr !== undefined) {
    appendTokenizedPythonLine(val, String(item.repr));
  } else if (item.data !== undefined) {
    appendTokenizedJsonLine(val, JSON.stringify(item.data));
  } else {
    val.appendChild(createEl("span", "", pyType));
  }

  row.appendChild(val);
  return row;
}

export class DataViewRenderer extends BaseViewRenderer {
  constructor() {
    super("data");
  }

  getBadge(payload) {
    const pyType = payload?.python_type;
    if (!pyType) return "DATA";
    return pyType === "NoneType" ? "NONE" : pyType.toUpperCase();
  }

  getSummary(payload) {
    if (!payload) return "";
    if (payload.python_type === "str") {
      return `${payload.length ?? (payload.data || "").length} chars`;
    }
    if (payload.python_type === "tuple") {
      return `${payload.length ?? (payload.items || []).length} items`;
    }
    if (payload.python_type === "bool" || payload.python_type === "int" || payload.python_type === "float") {
      return payload.python_type;
    }
    return payload.python_type || "";
  }

  getCopyText(payload) {
    if (!payload) return "";
    if (payload.python_type === "str") return payload.data ?? "";
    if (payload.repr !== undefined) return String(payload.repr);
    return super.getCopyText(payload);
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    if (!payload) {
      container.appendChild(createEl("div", "mf-view-empty", "(no data)"));
      return;
    }

    const pyType = payload.python_type || "object";

    if (pyType === "bool") {
      const box = createEl("div", "mf-data-scalar");
      const pill = createEl(
        "span",
        `mf-data-bool-pill ${payload.data ? "true" : "false"}`,
        payload.data ? "True" : "False"
      );
      box.appendChild(pill);
      container.appendChild(box);
      return;
    }

    if (pyType === "int" || pyType === "float") {
      const box = createEl("div", "mf-data-scalar");
      box.appendChild(createEl("span", "mf-data-number", payload.repr ?? String(payload.data)));
      container.appendChild(box);
      return;
    }

    if (pyType === "NoneType") {
      const box = createEl("div", "mf-data-scalar");
      box.appendChild(createEl("span", "mf-tok-null mf-data-none", "None"));
      container.appendChild(box);
      return;
    }

    if (pyType === "str") {
      const text = payload.data ?? "";
      if (text === "") {
        container.appendChild(createEl("div", "mf-view-empty", '"" (empty str)'));
        return;
      }
      const box = createEl("pre", "mf-data-str", text);
      container.appendChild(box);
      renderTruncationBanner(container, payload);
      return;
    }

    if (pyType === "tuple" && Array.isArray(payload.items)) {
      if (payload.items.length === 0) {
        container.appendChild(createEl("div", "mf-view-empty", "() (empty tuple)"));
        return;
      }
      const wrap = createEl("div", "mf-tuple-list");
      const maxItems = options.mode === "modal" ? Infinity : 60;
      const limit = Math.min(payload.items.length, maxItems);
      for (let i = 0; i < limit; i++) {
        wrap.appendChild(renderTupleItem(payload.items[i], i));
      }
      container.appendChild(wrap);
      if (payload.items.length > limit) {
        container.appendChild(
          createEl(
            "div",
            "mf-view-trunc-note",
            `Showing ${limit} of ${payload.items.length} tuple items — Expand to view all`
          )
        );
      }
      renderTruncationBanner(container, payload);
      return;
    }

    // Fallback for dict/list/set/bytes/custom objects if passed via Any
    const pre = createEl("pre", "mf-data-str");
    if (payload.repr !== undefined) {
      appendTokenizedPythonText(pre, String(payload.repr));
    } else if (payload.data !== undefined) {
      appendTokenizedJsonText(pre, JSON.stringify(payload.data, null, 2));
    } else {
      pre.textContent = String(pyType);
    }
    container.appendChild(pre);
    renderTruncationBanner(container, payload);
  }
}

