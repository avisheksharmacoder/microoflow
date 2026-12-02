import { BaseViewRenderer, createEl, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { appendTokenizedJsonLine, appendTokenizedPythonLine } from "./syntax.js";

function resolveJsonSource(payload) {
  if (!payload) return { formatted: "", error: null, kindLabel: "empty" };
  if (payload.python_type === "str") {
    const raw = typeof payload.data === "string" ? payload.data : "";
    if (!raw.trim()) return { formatted: "", error: null, kindLabel: "str" };
    try {
      const parsed = JSON.parse(raw);
      return { formatted: JSON.stringify(parsed, null, 2), error: null, kindLabel: "JSON str" };
    } catch (err) {
      return { formatted: raw, error: `Invalid JSON: ${err.message}`, kindLabel: "raw str" };
    }
  }
  if (payload.python_type === "dict" || payload.python_type === "list") {
    const data = payload.data;
    const count = payload.length ?? (Array.isArray(data) ? data.length : Object.keys(data || {}).length);
    return {
      formatted: JSON.stringify(data, null, 2),
      error: null,
      kindLabel: `${payload.python_type} (${count})`,
    };
  }
  const fallback = payload.data !== undefined ? JSON.stringify(payload.data, null, 2) : String(payload.repr ?? "");
  return { formatted: fallback, error: null, kindLabel: payload.python_type || "json" };
}

export class JsonRenderer extends BaseViewRenderer {
  constructor() {
    super("json");
  }

  getSummary(payload) {
    const { formatted, kindLabel } = resolveJsonSource(payload);
    if (!formatted) return "empty";
    const lines = formatted.split("\n").length;
    return `${kindLabel} · ${lines} ln`;
  }

  getCopyText(payload) {
    return resolveJsonSource(payload).formatted;
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const { formatted, error } = resolveJsonSource(payload);

    if (!formatted) {
      container.appendChild(createEl("div", "mf-view-empty", "(empty JSON)"));
      return;
    }

    if (error) {
      container.appendChild(createEl("div", "mf-view-warn-banner", error));
      renderLineNumberedRaw(container, formatted.replace(/\r\n|\r/g, "\n").split("\n"), {
        maxLines: options.mode === "modal" ? Infinity : 120,
        renderLineContent: (codeEl, line) => appendTokenizedPythonLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    renderLineNumberedRaw(container, formatted.split("\n"), {
      maxLines: options.mode === "modal" ? Infinity : 150,
      renderLineContent: (codeEl, line) => appendTokenizedJsonLine(codeEl, line),
    });
    renderTruncationBanner(container, payload);
  }
}

