import { BaseViewRenderer, createEl, detectCsvDelimiter, formatInlineValue, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { appendTokenizedCsvLine, appendTokenizedJsonLine } from "./syntax.js";

export function parseCsvRows(text) {
  const input = String(text || "");
  if (!input.trim()) return [];
  const delim = detectCsvDelimiter(input.split(/\r\n|\r|\n/, 5));
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

export function normalizeTableData(payload) {
  if (!payload) return { columns: [], rows: [], rawText: "" };

  // 1. CSV string
  if (payload.python_type === "str") {
    const text = typeof payload.data === "string" ? payload.data : "";
    const parsed = parseCsvRows(text);
    if (parsed.length === 0) return { columns: [], rows: [], rawText: text };
    const columns = parsed[0].map((c, idx) => (c.trim() ? c.trim() : `col_${idx + 1}`));
    const width = columns.length;
    const rows = parsed.slice(1).map((r) => {
      const padded = new Array(width);
      for (let c = 0; c < width; c++) padded[c] = r[c] ?? "";
      return padded;
    });
    return { columns, rows, rawText: text };
  }

  // 2. List inputs (list[dict], list[list], list[scalar])
  if (payload.python_type === "list" && Array.isArray(payload.data)) {
    const items = payload.data;
    const rawText = JSON.stringify(items, null, 2);
    if (items.length === 0) return { columns: [], rows: [], rawText };

    const first = items[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const columns = [];
      const seen = new Set();
      for (const obj of items) {
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          for (const key of Object.keys(obj)) {
            if (!seen.has(key)) {
              seen.add(key);
              columns.push(key);
            }
          }
        }
      }
      const rows = items.map((obj) =>
        columns.map((col) => (obj && typeof obj === "object" ? obj[col] : undefined))
      );
      return { columns, rows, rawText };
    }

    if (Array.isArray(first)) {
      const maxCols = items.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 1), 0);
      const useFirstAsHeader =
        items.length > 1 && first.every((cell) => typeof cell === "string" && cell.trim().length > 0);
      const columns = useFirstAsHeader
        ? first.map((c, idx) => String(c || `col_${idx + 1}`))
        : Array.from({ length: maxCols }, (_, idx) => `col_${idx + 1}`);
      const dataRows = useFirstAsHeader ? items.slice(1) : items;
      const rows = dataRows.map((r) =>
        columns.map((_, idx) => (Array.isArray(r) ? r[idx] : idx === 0 ? r : undefined))
      );
      return { columns, rows, rawText };
    }

    return {
      columns: ["value"],
      rows: items.map((item) => [item]),
      rawText,
    };
  }

  // 3. Dict inputs ({columns, rows}, columnar dict[str, list], or key-value fallback)
  if (payload.python_type === "dict" && payload.data && typeof payload.data === "object") {
    const d = payload.data;
    const rawText = JSON.stringify(d, null, 2);

    if (Array.isArray(d.columns) && Array.isArray(d.rows)) {
      const columns = d.columns.map(String);
      const rows = d.rows.map((r) =>
        Array.isArray(r)
          ? columns.map((_, i) => r[i])
          : columns.map((c) => (r && typeof r === "object" ? r[c] : undefined))
      );
      return { columns, rows, rawText };
    }

    const keys = Object.keys(d);
    if (keys.length > 0 && keys.every((k) => Array.isArray(d[k]))) {
      const maxLen = keys.reduce((m, k) => Math.max(m, d[k].length), 0);
      const rows = [];
      for (let i = 0; i < maxLen; i++) {
        rows.push(keys.map((k) => d[k][i]));
      }
      return { columns: keys, rows, rawText };
    }

    return {
      columns: ["key", "value"],
      rows: keys.map((k) => [k, d[k]]),
      rawText,
    };
  }

  return { columns: [], rows: [], rawText: String(payload.repr ?? "") };
}

function buildCellElement(val) {
  const td = createEl("td");
  if (val === null || val === undefined) {
    td.appendChild(createEl("span", "mf-tok-null", "None"));
    return td;
  }
  if (typeof val === "boolean") {
    td.appendChild(createEl("span", `mf-cell-bool ${val ? "true" : "false"}`, val ? "True" : "False"));
    return td;
  }
  if (typeof val === "number") {
    td.classList.add("mf-cell-num");
    td.textContent = String(val);
    return td;
  }
  const text = formatInlineValue(val);
  if (val !== null && typeof val === "object") {
    appendTokenizedJsonLine(td, text);
  } else {
    td.textContent = text;
  }
  if (text.length > 48) td.title = text;
  return td;
}

export class TableRenderer extends BaseViewRenderer {
  constructor() {
    super("table");
  }

  supportsRawToggle() {
    return true;
  }

  getSummary(payload) {
    const { columns, rows } = normalizeTableData(payload);
    if (columns.length === 0) return "0 rows";
    return `${rows.length} × ${columns.length}`;
  }

  getCopyText(payload) {
    const { columns, rows, rawText } = normalizeTableData(payload);
    if (payload?.python_type === "str") return rawText;
    if (columns.length === 0) return rawText;
    const esc = (v) => {
      const s = v === null || v === undefined ? "" : formatInlineValue(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [columns.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n");
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const { columns, rows, rawText } = normalizeTableData(payload);

    if (options.raw) {
      const lines = (rawText || "").replace(/\r\n|\r/g, "\n").split("\n");
      const isCsv = payload?.python_type === "str";
      const delim = isCsv ? detectCsvDelimiter(lines) : ",";
      renderLineNumberedRaw(container, lines, {
        headerFirstLine: isCsv,
        maxLines: options.mode === "modal" ? Infinity : 120,
        renderLineContent: (codeEl, line, idx) =>
          isCsv
            ? appendTokenizedCsvLine(codeEl, line, delim, idx === 0)
            : appendTokenizedJsonLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    if (columns.length === 0) {
      container.appendChild(createEl("div", "mf-view-empty", "(empty table)"));
      return;
    }

    const isModal = options.mode === "modal";
    let displayRows = rows;
    let sortCol = -1;
    let sortDir = 1;
    let filterText = "";

    const mountTable = (targetWrap) => {
      targetWrap.textContent = "";
      let filtered = displayRows;
      if (filterText) {
        const q = filterText.toLowerCase();
        filtered = displayRows.filter((r) =>
          r.some((cell) => formatInlineValue(cell).toLowerCase().includes(q))
        );
      }
      if (sortCol >= 0) {
        filtered = [...filtered].sort((a, b) => {
          const av = a[sortCol];
          const bv = b[sortCol];
          if (typeof av === "number" && typeof bv === "number") return (av - bv) * sortDir;
          return formatInlineValue(av).localeCompare(formatInlineValue(bv)) * sortDir;
        });
      }

      const maxRows = isModal ? 500 : 80;
      const limit = Math.min(filtered.length, maxRows);

      const table = createEl("table", "mf-table");
      const thead = createEl("thead");
      const htr = createEl("tr");
      for (let c = 0; c < columns.length; c++) {
        const th = createEl("th");
        if (isModal) {
          th.classList.add("sortable");
          const label = columns[c] + (sortCol === c ? (sortDir === 1 ? " ▲" : " ▼") : "");
          th.textContent = label;
          th.addEventListener("click", () => {
            if (sortCol === c) sortDir = -sortDir;
            else {
              sortCol = c;
              sortDir = 1;
            }
            mountTable(targetWrap);
          });
        } else {
          th.textContent = columns[c];
        }
        htr.appendChild(th);
      }
      thead.appendChild(htr);

      const tbody = createEl("tbody");
      for (let r = 0; r < limit; r++) {
        const tr = createEl("tr");
        for (let c = 0; c < columns.length; c++) {
          tr.appendChild(buildCellElement(filtered[r][c]));
        }
        tbody.appendChild(tr);
      }

      table.append(thead, tbody);
      targetWrap.appendChild(table);

      if (filtered.length > limit) {
        targetWrap.appendChild(
          createEl(
            "div",
            "mf-view-trunc-note",
            `Showing ${limit} of ${filtered.length} rows${isModal ? "" : " — Expand for full table"}`
          )
        );
      }
    };

    if (isModal && rows.length > 0) {
      const filterBar = createEl("div", "mf-table-toolbar");
      const search = createEl("input", "mf-table-filter");
      search.type = "search";
      search.placeholder = `Filter ${rows.length} rows...`;
      const tableWrap = createEl("div", "mf-table-wrap");
      search.addEventListener("input", () => {
        filterText = search.value.trim();
        mountTable(tableWrap);
      });
      filterBar.appendChild(search);
      container.append(filterBar, tableWrap);
      mountTable(tableWrap);
    } else {
      const tableWrap = createEl("div", "mf-table-wrap");
      container.appendChild(tableWrap);
      mountTable(tableWrap);
    }

    renderTruncationBanner(container, payload);
  }
}
