import { BaseViewRenderer, createEl, detectCsvDelimiter, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { appendTokenizedCsvLine } from "./syntax.js";

function countCsvCols(line, delim) {
  if (!line) return 0;
  let cols = 1;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') inQuotes = !inQuotes;
    else if (!inQuotes && line[i] === delim) cols++;
  }
  return cols;
}

export class CsvRenderer extends BaseViewRenderer {
  constructor() {
    super("csv");
  }

  getSummary(payload) {
    const text = typeof payload?.data === "string" ? payload.data : "";
    if (!text.trim()) return "0 rows";
    const lines = text.replace(/\r\n|\r/g, "\n").split("\n").filter((l) => l.length > 0);
    const delim = detectCsvDelimiter(lines);
    const cols = lines.length > 0 ? countCsvCols(lines[0], delim) : 0;
    const delimName = delim === "\t" ? "TAB" : delim;
    return `${lines.length} lines · ${cols} cols (${delimName})`;
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const text = typeof payload?.data === "string" ? payload.data : String(payload?.repr ?? "");

    if (!text.trim()) {
      container.appendChild(createEl("div", "mf-view-empty", "(empty CSV)"));
      return;
    }

    const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const delim = detectCsvDelimiter(lines);

    renderLineNumberedRaw(container, lines, {
      headerFirstLine: true,
      maxLines: options.mode === "modal" ? Infinity : 120,
      renderLineContent: (codeEl, line, idx) => appendTokenizedCsvLine(codeEl, line, delim, idx === 0),
    });
    renderTruncationBanner(container, payload);
  }
}
