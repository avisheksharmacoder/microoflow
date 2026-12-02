import { appendText, BaseViewRenderer, copyTextSafe, createEl, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { tokenizeHtmlLines } from "./html.js";
import { appendTokenizedMarkdownLine, highlightCodeBlock } from "./syntax.js";

const SAFE_LINK_RE = /^(?:https?:\/\/|mailto:|#|\/)/i;

function isSafeUrl(url) {
  const trimmed = String(url || "").trim();
  if (!trimmed) return false;
  // Disallow protocol-relative URLs like //evil.com
  if (trimmed.startsWith("//")) return false;
  return SAFE_LINK_RE.test(trimmed);
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignRow(line) {
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

function isHorizontalRule(line) {
  const s = line.trim();
  if (s.length < 3) return false;
  const ch = s[0];
  if (ch !== "-" && ch !== "*" && ch !== "_") return false;
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ch) count++;
    else if (s[i] !== " " && s[i] !== "\t") return false;
  }
  return count >= 3;
}

function matchFenceStart(line) {
  const m = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = m[2].trim();
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], len: marker.length, lang: info.split(/\s+/)[0] || "" };
}

function isFenceEnd(line, fence) {
  const s = line.trim();
  if (s.length < fence.len) return false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== fence.char) return false;
  }
  return true;
}

function matchListLine(line) {
  const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, "  ").length;
  const marker = m[2];
  const ordered = /^\d/.test(marker);
  const startNum = ordered ? parseInt(marker, 10) : 1;
  let body = m[3];
  let task = null;
  const tm = /^\[([ xX])\]\s+(.*)$/.exec(body);
  if (tm) {
    task = tm[1].toLowerCase() === "x";
    body = tm[2];
  }
  return { indent, ordered, startNum, body, task };
}

function isBlockStart(lines, idx) {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (matchFenceStart(line)) return true;
  if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) return true;
  if (/^\s{0,3}>\s?/.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (matchListLine(line)) return true;
  if (
    idx + 1 < lines.length &&
    line.includes("|") &&
    parseTableAlignRow(lines[idx + 1]) !== null
  ) {
    return true;
  }
  return false;
}

function findInlineCodeEnd(str, startIdx, tickLen) {
  let i = startIdx;
  while (i < str.length) {
    if (str[i] === "`") {
      let run = 0;
      while (i + run < str.length && str[i + run] === "`") run++;
      if (run === tickLen) return i;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function isAlphaNum(ch) {
  return ch ? /[a-zA-Z0-9]/.test(ch) : false;
}

function findClosingDelimiter(str, fromIdx, delim, underscoreBoundary = false) {
  let i = fromIdx;
  while (i <= str.length - delim.length) {
    if (str[i] === "\\" && i + 1 < str.length) {
      i += 2;
      continue;
    }
    if (str[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < str.length && str[i + tickLen] === "`") tickLen++;
      const endTick = findInlineCodeEnd(str, i + tickLen, tickLen);
      if (endTick !== -1) {
        i = endTick + tickLen;
        continue;
      }
    }
    if (str.startsWith(delim, i)) {
      if (underscoreBoundary) {
        const prev = i > 0 ? str[i - 1] : "";
        const next = i + delim.length < str.length ? str[i + delim.length] : "";
        if (next === "" || !isAlphaNum(next)) {
          if (prev && !/\s/.test(prev)) return i;
        }
      } else {
        const prev = i > 0 ? str[i - 1] : "";
        if (prev && !/\s/.test(prev)) return i;
      }
    }
    i++;
  }
  return -1;
}

function renderInlineMarkdown(parent, text, depth = 0) {
  if (!text) return;
  if (depth > 8) {
    appendText(parent, text);
    return;
  }

  let i = 0;
  let buf = "";
  const flushBuf = () => {
    if (buf) {
      appendText(parent, buf);
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // Hard line break marker injected during paragraph join
    if (ch === "\n") {
      flushBuf();
      parent.appendChild(createEl("br"));
      i++;
      continue;
    }

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < text.length && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen++;
      const endIdx = findInlineCodeEnd(text, i + tickLen, tickLen);
      if (endIdx !== -1) {
        flushBuf();
        let codeStr = text.slice(i + tickLen, endIdx);
        if (codeStr.length >= 2 && codeStr.startsWith(" ") && codeStr.endsWith(" ") && codeStr.trim().length > 0) {
          codeStr = codeStr.slice(1, -1);
        }
        parent.appendChild(createEl("code", "mf-md-inline-code", codeStr));
        i = endIdx + tickLen;
        continue;
      }
      buf += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // Autolink <https://...>
    if (ch === "<") {
      const closeIdx = text.indexOf(">", i + 1);
      if (closeIdx !== -1) {
        const inner = text.slice(i + 1, closeIdx);
        if (/^https?:\/\/\S+$/i.test(inner) && isSafeUrl(inner)) {
          flushBuf();
          const a = createEl("a", "mf-md-link", inner);
          a.setAttribute("href", inner);
          a.setAttribute("target", "_blank");
          a.setAttribute("rel", "noopener noreferrer");
          parent.appendChild(a);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // Image ![alt](url) or Link [label](url)
    if ((ch === "!" && text[i + 1] === "[") || ch === "[") {
      const isImage = ch === "!";
      const labelStart = isImage ? i + 2 : i + 1;
      const closeBracket = text.indexOf("]", labelStart);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(labelStart, closeBracket);
          const rawTarget = text.slice(closeBracket + 2, closeParen).trim();
          const href = rawTarget.split(/\s+/)[0].replace(/^<|>$/g, "");
          flushBuf();
          if (isImage) {
            const badgeText = label ? `[image: ${label}]` : "[image]";
            if (isSafeUrl(href)) {
              const a = createEl("a", "mf-md-link mf-md-img-link", badgeText);
              a.setAttribute("href", href);
              a.setAttribute("target", "_blank");
              a.setAttribute("rel", "noopener noreferrer");
              parent.appendChild(a);
            } else {
              parent.appendChild(createEl("span", "mf-md-img-badge", badgeText));
            }
          } else if (isSafeUrl(href)) {
            const a = createEl("a", "mf-md-link");
            a.setAttribute("href", href);
            a.setAttribute("target", "_blank");
            a.setAttribute("rel", "noopener noreferrer");
            renderInlineMarkdown(a, label, depth + 1);
            parent.appendChild(a);
          } else {
            appendText(parent, text.slice(i, closeParen + 1));
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Strikethrough ~~text~~
    if (text.startsWith("~~", i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, "~~");
      if (end !== -1) {
        flushBuf();
        const del = createEl("del");
        renderInlineMarkdown(del, text.slice(i + 2, end), depth + 1);
        parent.appendChild(del);
        i = end + 2;
        continue;
      }
    }

    // Bold + Italic *** or ___
    if (
      (text.startsWith("***", i) || text.startsWith("___", i)) &&
      text[i + 3] &&
      !/\s/.test(text[i + 3])
    ) {
      const delim = text.slice(i, i + 3);
      const isUnd = delim[0] === "_";
      const prev = i > 0 ? text[i - 1] : "";
      if (!isUnd || !isAlphaNum(prev)) {
        const end = findClosingDelimiter(text, i + 3, delim, isUnd);
        if (end !== -1) {
          flushBuf();
          const strong = createEl("strong");
          const em = createEl("em");
          renderInlineMarkdown(em, text.slice(i + 3, end), depth + 1);
          strong.appendChild(em);
          parent.appendChild(strong);
          i = end + 3;
          continue;
        }
      }
    }

    // Bold ** or __
    if (
      (text.startsWith("**", i) || text.startsWith("__", i)) &&
      text[i + 2] &&
      !/\s/.test(text[i + 2])
    ) {
      const delim = text.slice(i, i + 2);
      const isUnd = delim[0] === "_";
      const prev = i > 0 ? text[i - 1] : "";
      if (!isUnd || !isAlphaNum(prev)) {
        const end = findClosingDelimiter(text, i + 2, delim, isUnd);
        if (end !== -1) {
          flushBuf();
          const strong = createEl("strong");
          renderInlineMarkdown(strong, text.slice(i + 2, end), depth + 1);
          parent.appendChild(strong);
          i = end + 2;
          continue;
        }
      }
    }

    // Italic * or _
    if ((ch === "*" || ch === "_") && text[i + 1] && !/\s/.test(text[i + 1])) {
      const isUnd = ch === "_";
      const prev = i > 0 ? text[i - 1] : "";
      if (!isUnd || !isAlphaNum(prev)) {
        const end = findClosingDelimiter(text, i + 1, ch, isUnd);
        if (end !== -1) {
          flushBuf();
          const em = createEl("em");
          renderInlineMarkdown(em, text.slice(i + 1, end), depth + 1);
          parent.appendChild(em);
          i = end + 1;
          continue;
        }
      }
    }

    buf += ch;
    i++;
  }

  flushBuf();
}

function renderListBlock(parent, lines, startIdx, baseIndent) {
  const first = matchListLine(lines[startIdx]);
  if (!first) return startIdx;

  const listEl = createEl(first.ordered ? "ol" : "ul", "mf-md-list");
  if (first.ordered && first.startNum !== 1) {
    listEl.setAttribute("start", String(first.startNum));
  }

  let idx = startIdx;
  while (idx < lines.length) {
    const item = matchListLine(lines[idx]);
    if (!item || item.indent < baseIndent) break;

    if (item.indent > baseIndent) {
      const prevLi = listEl.children[listEl.children.length - 1];
      if (prevLi) {
        idx = renderListBlock(prevLi, lines, idx, item.indent);
        continue;
      }
    }

    if (item.ordered !== first.ordered && item.indent === baseIndent) {
      break;
    }

    const li = createEl("li", item.task !== null ? "mf-md-task-item" : "");
    if (item.task !== null) {
      const cb = createEl("input", "mf-md-task-box");
      cb.type = "checkbox";
      cb.checked = item.task;
      cb.disabled = true;
      li.appendChild(cb);
    }

    const textSpan = createEl("span");
    renderInlineMarkdown(textSpan, item.body);
    li.appendChild(textSpan);
    listEl.appendChild(li);
    idx++;

    // Handle indented nested sublists immediately following
    while (idx < lines.length) {
      const nextItem = matchListLine(lines[idx]);
      if (nextItem && nextItem.indent > baseIndent) {
        idx = renderListBlock(li, lines, idx, nextItem.indent);
      } else {
        break;
      }
    }
  }

  parent.appendChild(listEl);
  return idx;
}

function renderBlocks(container, lines, depth = 0) {
  if (depth > 6) return;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Fenced code block
    const fence = matchFenceStart(line);
    if (fence) {
      i++;
      const codeLines = [];
      while (i < lines.length && !isFenceEnd(lines[i], fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;

      const wrap = createEl("div", "mf-md-codewrap");
      const bar = createEl("div", "mf-md-codebar");
      bar.appendChild(createEl("span", "mf-md-codelang", fence.lang || "text"));
      const copyBtn = createEl("button", "mf-md-codecopy", "Copy");
      copyBtn.type = "button";
      const codeText = codeLines.join("\n");
      copyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        copyTextSafe(codeText, {
          onSuccess: () => {
            copyBtn.textContent = "Copied";
            setTimeout(() => {
              copyBtn.textContent = "Copy";
            }, 1200);
          },
          onError: () => {
            copyBtn.textContent = "Failed";
            setTimeout(() => {
              copyBtn.textContent = "Copy";
            }, 1200);
          },
        });
      });
      bar.appendChild(copyBtn);

      const pre = createEl("pre", "mf-md-pre");
      const codeEl = createEl("code");
      highlightCodeBlock(codeEl, codeText, fence.lang, tokenizeHtmlLines);
      pre.appendChild(codeEl);
      wrap.append(bar, pre);
      container.appendChild(wrap);
      continue;
    }

    // 2. ATX Heading
    const headingMatch = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = (headingMatch[2] || "").replace(/\s+#+\s*$/, "");
      const h = createEl(`h${level}`, `mf-md-h mf-md-h${level}`);
      renderInlineMarkdown(h, content);
      container.appendChild(h);
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (isHorizontalRule(line)) {
      container.appendChild(createEl("hr", "mf-md-hr"));
      i++;
      continue;
    }

    // 4. Blockquote
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i++;
      }
      const bq = createEl("blockquote", "mf-md-quote");
      renderBlocks(bq, quoteLines, depth + 1);
      container.appendChild(bq);
      continue;
    }

    // 5. GFM Pipe Table
    if (i + 1 < lines.length && line.includes("|")) {
      const aligns = parseTableAlignRow(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|") && !matchFenceStart(lines[i])) {
          bodyRows.push(splitTableRow(lines[i]));
          i++;
        }

        const wrap = createEl("div", "mf-md-table-wrap");
        const table = createEl("table", "mf-md-table");
        const thead = createEl("thead");
        const htr = createEl("tr");
        for (let c = 0; c < aligns.length; c++) {
          const th = createEl("th");
          if (aligns[c] !== "left") th.style.textAlign = aligns[c];
          renderInlineMarkdown(th, headers[c] ?? "");
          htr.appendChild(th);
        }
        thead.appendChild(htr);

        const tbody = createEl("tbody");
        for (const r of bodyRows) {
          const tr = createEl("tr");
          for (let c = 0; c < aligns.length; c++) {
            const td = createEl("td");
            if (aligns[c] !== "left") td.style.textAlign = aligns[c];
            renderInlineMarkdown(td, r[c] ?? "");
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.append(thead, tbody);
        wrap.appendChild(table);
        container.appendChild(wrap);
        continue;
      }
    }

    // 6. List
    const listMatch = matchListLine(line);
    if (listMatch) {
      i = renderListBlock(container, lines, i, listMatch.indent);
      continue;
    }

    // 7. Paragraph
    const paraParts = [];
    while (i < lines.length && lines[i].trim()) {
      if (paraParts.length > 0 && isBlockStart(lines, i)) break;
      const cur = lines[i];
      if (cur.endsWith("  ") || cur.endsWith("\\")) {
        paraParts.push(cur.replace(/(?: {2}|\\)$/, "") + "\n");
      } else {
        paraParts.push(cur.trim());
      }
      i++;
    }
    const p = createEl("p", "mf-md-p");
    const joined = paraParts.reduce((acc, part, idx) => {
      if (idx === 0) return part;
      return acc.endsWith("\n") ? acc + part : acc + " " + part;
    }, "");
    renderInlineMarkdown(p, joined);
    container.appendChild(p);
  }
}

export class MarkdownRenderer extends BaseViewRenderer {
  constructor() {
    super("markdown");
  }

  supportsRawToggle() {
    return true;
  }

  getSummary(payload) {
    const text = typeof payload?.data === "string" ? payload.data : "";
    const chars = payload?.length ?? text.length;
    const lines = text ? text.split(/\r\n|\r|\n/).length : 0;
    return `${chars} chars · ${lines} ln`;
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const text = typeof payload?.data === "string" ? payload.data : String(payload?.repr ?? "");

    if (!text.trim()) {
      container.appendChild(createEl("div", "mf-view-empty", "(empty markdown)"));
      return;
    }

    if (options.raw) {
      const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
      renderLineNumberedRaw(container, lines, {
        maxLines: options.mode === "modal" ? Infinity : 120,
        renderLineContent: (codeEl, line) => appendTokenizedMarkdownLine(codeEl, line),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    const root = createEl("div", "mf-md-root");
    const normalized = text.replace(/\r\n|\r/g, "\n").split("\n");
    renderBlocks(root, normalized);
    container.appendChild(root);
    renderTruncationBanner(container, payload);
  }
}

