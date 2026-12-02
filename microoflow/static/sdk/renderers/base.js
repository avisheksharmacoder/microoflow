/**
 * Shared DOM helpers, formatting utilities, and base class for Microoflow native output views.
 */
export const VIEW_META = {
  markdown: { badge: "MARKDOWN", title: "Markdown" },
  html: { badge: "HTML", title: "HTML" },
  csv: { badge: "CSV", title: "Raw CSV" },
  json: { badge: "JSON", title: "Raw JSON" },
  dict: { badge: "DICT", title: "Raw Dict" },
  list: { badge: "LIST", title: "Raw List" },
  table: { badge: "TABLE", title: "Table" },
  data: { badge: "DATA", title: "Python Data" },
};

export function createEl(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

export function appendText(parent, text) {
  if (!text) return;
  if (typeof document.createTextNode === "function") {
    parent.appendChild(document.createTextNode(text));
  } else {
    parent.appendChild(createEl("span", "", text));
  }
}

export function formatInlineValue(val) {
  if (val === null || val === undefined) return "None";
  if (typeof val === "boolean") return val ? "True" : "False";
  if (typeof val === "string") return val;
  if (typeof val === "number") return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export function createTypedValueNode(value) {
  if (value !== null && typeof value === "object") {
    return createEl("pre", "mf-kv-pre", JSON.stringify(value, null, 2));
  }
  const cls =
    value === null || value === undefined
      ? "mf-tok-null"
      : typeof value === "boolean"
        ? "mf-tok-bool"
        : typeof value === "number"
          ? "mf-tok-num"
          : "mf-tok-str";
  return createEl("span", cls, formatInlineValue(value));
}

export function detectCsvDelimiter(lines) {
  const candidates = [",", ";", "\t", "|"];
  const sample = lines.slice(0, 5).filter((l) => l.trim().length > 0);
  if (sample.length === 0) return ",";

  let best = ",";
  let bestScore = 0;
  for (const delim of candidates) {
    let counts = 0;
    for (const line of sample) {
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') inQuotes = !inQuotes;
        else if (!inQuotes && line[i] === delim) counts++;
      }
    }
    if (counts > bestScore) {
      bestScore = counts;
      best = delim;
    }
  }
  return best;
}

export function renderLineNumberedRaw(container, lines, { headerFirstLine = false, maxLines = Infinity, renderLineContent = null } = {}) {
  const wrap = createEl("div", "mf-raw-lines");
  const total = lines.length;
  const limit = Math.min(total, maxLines);

  for (let i = 0; i < limit; i++) {
    const row = createEl("div", "mf-raw-line" + (headerFirstLine && i === 0 ? " header" : ""));
    const num = createEl("span", "mf-raw-ln", String(i + 1));
    const code = createEl("span", "mf-raw-code");
    if (renderLineContent) {
      renderLineContent(code, lines[i], i);
    } else {
      code.textContent = lines[i] === "" ? " " : lines[i];
    }
    row.append(num, code);
    wrap.appendChild(row);
  }

  container.appendChild(wrap);
  if (total > limit) {
    container.appendChild(
      createEl("div", "mf-view-trunc-note", `Showing ${limit} of ${total} lines — Expand to view all`)
    );
  }
}

export function renderTruncationBanner(container, payload) {
  if (payload?.truncated) {
    container.appendChild(
      createEl("div", "mf-view-trunc-note", "Payload truncated at server inspection limit.")
    );
  }
}

export function copyTextSafe(text, { onSuccess, onError } = {}) {
  const writeText = typeof navigator !== "undefined" ? navigator?.clipboard?.writeText : null;
  if (typeof writeText === "function") {
    try {
      Promise.resolve(writeText.call(navigator.clipboard, text)).then(
        () => onSuccess?.(),
        (err) => onError?.(err)
      );
    } catch (err) {
      onError?.(err);
    }
    return;
  }
  onSuccess?.();
}

export class BaseViewRenderer {
  constructor(kind) {
    this.kind = kind;
  }

  getBadge(_payload) {
    return VIEW_META[this.kind]?.badge || "VIEW";
  }

  getTitle(_payload) {
    return VIEW_META[this.kind]?.title || "Output";
  }

  getSummary(_payload) {
    return "";
  }

  supportsRawToggle() {
    return false;
  }

  getModeLabels() {
    return { rendered: "Rendered", raw: "Raw" };
  }

  getCopyText(payload) {
    if (!payload) return "";
    if (typeof payload.data === "string") return payload.data;
    if (payload.data !== undefined && payload.data !== null) {
      try {
        return JSON.stringify(payload.data, null, 2);
      } catch {
        return String(payload.data);
      }
    }
    if (payload.repr !== undefined) return String(payload.repr);
    return "";
  }

  render(container, _payload, _options = {}) {
    container.textContent = "";
  }
}
