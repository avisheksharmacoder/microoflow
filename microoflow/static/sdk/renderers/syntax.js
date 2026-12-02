import { appendText, createEl } from "./base.js";

const MAX_HIGHLIGHT_LINE_CHARS = 4000;
const MAX_TOKENS_PER_LINE = 400;

export const JS_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "of",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const PYTHON_KEYWORDS = new Set([
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

function appendTokenSpan(parent, type, text) {
  if (!text) return;
  if (!type || type === "text") {
    appendText(parent, text);
  } else {
    parent.appendChild(createEl("span", `mf-tok-${type}`, text));
  }
}

export function scanQuotedLiteral(src, startIdx) {
  const quote = src[startIdx];
  let j = startIdx + 1;
  while (j < src.length) {
    if (src[j] === "\\" && j + 1 < src.length) {
      j += 2;
      continue;
    }
    if (src[j] === quote) {
      j++;
      break;
    }
    j++;
  }
  return j;
}

export function emitCssTokens(css, emit) {
  let i = 0;
  let braceDepth = 0;

  while (i < css.length) {
    const ch = css[i];
    const windowSlice = css.slice(i, i + 128);

    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const next = end === -1 ? css.length : end + 2;
      if (!emit("comment", css.slice(i, next))) return;
      i = next;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const next = scanQuotedLiteral(css, i);
      if (!emit("str", css.slice(i, next))) return;
      i = next;
      continue;
    }

    if (ch === "@") {
      const atMatch = /^@[a-zA-Z-]+/.exec(windowSlice);
      if (atMatch) {
        if (!emit("keyword", atMatch[0])) return;
        i += atMatch[0].length;
        continue;
      }
    }

    if (ch === "{") {
      braceDepth++;
      if (!emit("punct", "{")) return;
      i++;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (!emit("punct", "}")) return;
      i++;
      continue;
    }

    if (ch === ":" || ch === ";" || ch === "(" || ch === ")" || ch === ",") {
      if (!emit("punct", ch)) return;
      i++;
      continue;
    }

    if (ch === "#" && braceDepth > 0) {
      const hexMatch = /^#[0-9a-fA-F]{3,8}\b/.exec(windowSlice);
      if (hexMatch) {
        if (!emit("num", hexMatch[0])) return;
        i += hexMatch[0].length;
        continue;
      }
    }

    if (braceDepth > 0 && /[a-zA-Z_-]/.test(ch)) {
      const propMatch = /^([a-zA-Z_-][a-zA-Z0-9_-]*)(?=\s*:)/.exec(windowSlice);
      if (propMatch) {
        if (!emit("attr", propMatch[1])) return;
        i += propMatch[1].length;
        continue;
      }
    }

    if (braceDepth > 0 && (/[0-9]/.test(ch) || (ch === "-" && /[0-9.]/.test(css[i + 1] || "")))) {
      const numMatch = /^-?(?:\d+\.?\d*|\.\d+)(?:%|px|em|rem|vh|vw|vmin|vmax|ch|ex|pt|pc|deg|rad|ms|s|fr)?/.exec(
        windowSlice
      );
      if (numMatch && numMatch[0]) {
        if (!emit("num", numMatch[0])) return;
        i += numMatch[0].length;
        continue;
      }
    }

    if (!emit("text", ch)) return;
    i++;
  }
}

export function emitJsTokens(js, emit) {
  let i = 0;

  while (i < js.length) {
    const ch = js[i];
    const windowSlice = js.slice(i, i + 128);

    if (ch === "/" && js[i + 1] === "/") {
      const nl = js.indexOf("\n", i + 2);
      const next = nl === -1 ? js.length : nl;
      if (!emit("comment", js.slice(i, next))) return;
      i = next;
      continue;
    }

    if (ch === "/" && js[i + 1] === "*") {
      const end = js.indexOf("*/", i + 2);
      const next = end === -1 ? js.length : end + 2;
      if (!emit("comment", js.slice(i, next))) return;
      i = next;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const next = scanQuotedLiteral(js, i);
      if (!emit("str", js.slice(i, next))) return;
      i = next;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      const numMatch = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(windowSlice);
      if (numMatch) {
        if (!emit("num", numMatch[0])) return;
        i += numMatch[0].length;
        continue;
      }
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      const idMatch = /^[a-zA-Z_$][a-zA-Z0-9_$]*/.exec(windowSlice);
      if (idMatch) {
        const word = idMatch[0];
        if (!emit(JS_KEYWORDS.has(word) ? "keyword" : "text", word)) return;
        i += word.length;
        continue;
      }
    }

    if (/[{}()[\].,:;?+\-*/%=!<>&|^~]/.test(ch)) {
      if (!emit("punct", ch)) return;
      i++;
      continue;
    }

    if (!emit("text", ch)) return;
    i++;
  }
}

export function appendTokenizedJsonLine(codeEl, line) {
  if (line === "") {
    codeEl.textContent = " ";
    return;
  }
  if (line.length > MAX_HIGHLIGHT_LINE_CHARS) {
    appendText(codeEl, line);
    return;
  }

  const tokenRe =
    /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}\[\],:])/g;
  let last = 0;
  let tokens = 0;
  let m;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      appendText(codeEl, line.slice(last, m.index));
    }
    if (m[1]) {
      appendTokenSpan(codeEl, m[2] ? "key" : "str", m[1]);
      if (m[2]) {
        const colonIdx = m[2].indexOf(":");
        if (colonIdx > 0) appendText(codeEl, m[2].slice(0, colonIdx));
        appendTokenSpan(codeEl, "punct", ":");
      }
    } else if (m[3]) {
      appendTokenSpan(codeEl, m[3] === "null" ? "null" : "bool", m[3]);
    } else if (m[4]) {
      appendTokenSpan(codeEl, "num", m[4]);
    } else if (m[5]) {
      appendTokenSpan(codeEl, "punct", m[5]);
    }
    last = tokenRe.lastIndex;
    if (++tokens >= MAX_TOKENS_PER_LINE) break;
  }

  if (last < line.length) {
    appendText(codeEl, line.slice(last));
  }
}

export function appendTokenizedJsonText(container, jsonText) {
  const lines = String(jsonText || "").replace(/\r\n|\r/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) appendText(container, "\n");
    if (lines[i] === "") continue;
    appendTokenizedJsonLine(container, lines[i]);
  }
}

export function appendTokenizedPythonLine(codeEl, line) {
  if (line === "") {
    codeEl.textContent = " ";
    return;
  }
  if (line.length > MAX_HIGHLIGHT_LINE_CHARS) {
    appendText(codeEl, line);
    return;
  }

  const tokenRe =
    /(#.*$)|('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")(\s*:)?|\b(True|False|None)\b|(-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))|\b([a-zA-Z_][a-zA-Z0-9_]*)\b(\s*=(?!=))?|([{}()[\],.:=+\-*/%@<>!&|^~]+)/g;
  let last = 0;
  let tokens = 0;
  let m;

  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > last) {
      appendText(codeEl, line.slice(last, m.index));
    }
    if (m[1]) {
      appendTokenSpan(codeEl, "comment", m[1]);
    } else if (m[2]) {
      appendTokenSpan(codeEl, m[3] ? "key" : "str", m[2]);
      if (m[3]) {
        const colonIdx = m[3].indexOf(":");
        if (colonIdx > 0) appendText(codeEl, m[3].slice(0, colonIdx));
        appendTokenSpan(codeEl, "punct", ":");
      }
    } else if (m[4]) {
      appendTokenSpan(codeEl, m[4] === "None" ? "null" : "bool", m[4]);
    } else if (m[5]) {
      appendTokenSpan(codeEl, "num", m[5]);
    } else if (m[6]) {
      const word = m[6];
      if (m[7]) {
        appendTokenSpan(codeEl, "attr", word);
        const eqIdx = m[7].indexOf("=");
        if (eqIdx > 0) appendText(codeEl, m[7].slice(0, eqIdx));
        appendTokenSpan(codeEl, "punct", "=");
      } else if (PYTHON_KEYWORDS.has(word)) {
        appendTokenSpan(codeEl, "keyword", word);
      } else if (word[0] >= "A" && word[0] <= "Z") {
        appendTokenSpan(codeEl, "tag", word);
      } else {
        appendText(codeEl, word);
      }
    } else if (m[8]) {
      appendTokenSpan(codeEl, "punct", m[8]);
    }
    last = tokenRe.lastIndex;
    if (++tokens >= MAX_TOKENS_PER_LINE) break;
  }

  if (last < line.length) {
    appendText(codeEl, line.slice(last));
  }
}

export function appendTokenizedPythonText(container, text) {
  const lines = String(text || "").replace(/\r\n|\r/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) appendText(container, "\n");
    if (lines[i] === "") continue;
    appendTokenizedPythonLine(container, lines[i]);
  }
}

function classifyCsvUnquotedCell(rawCell, isHeader) {
  if (isHeader) return "key";
  const trimmed = rawCell.trim();
  if (!trimmed) return "";
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return "num";
  const low = trimmed.toLowerCase();
  if (low === "true" || low === "false") return "bool";
  if (low === "null" || low === "none") return "null";
  return "";
}

export function appendTokenizedCsvLine(codeEl, line, delim, isHeader = false) {
  if (line === "") {
    codeEl.textContent = " ";
    return;
  }
  if (line.length > MAX_HIGHLIGHT_LINE_CHARS) {
    appendText(codeEl, line);
    return;
  }

  let i = 0;
  let tokens = 0;
  while (i <= line.length) {
    if (tokens >= MAX_TOKENS_PER_LINE) {
      appendText(codeEl, line.slice(i));
      break;
    }

    if (line[i] === '"') {
      const start = i;
      i++;
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      appendTokenSpan(codeEl, isHeader ? "key" : "str", line.slice(start, i));
      tokens++;
      if (i < line.length && line[i] === delim) {
        appendTokenSpan(codeEl, "punct", line[i]);
        i++;
        continue;
      }
      const nextDelim = line.indexOf(delim, i);
      if (nextDelim === -1) {
        if (i < line.length) appendText(codeEl, line.slice(i));
        break;
      }
      if (nextDelim > i) appendText(codeEl, line.slice(i, nextDelim));
      appendTokenSpan(codeEl, "punct", delim);
      i = nextDelim + 1;
      continue;
    }

    const nextDelim = line.indexOf(delim, i);
    const cellEnd = nextDelim === -1 ? line.length : nextDelim;
    const rawCell = line.slice(i, cellEnd);
    if (rawCell.length > 0) {
      const cls = classifyCsvUnquotedCell(rawCell, isHeader);
      appendTokenSpan(codeEl, cls, rawCell);
      tokens++;
    }
    if (nextDelim === -1) break;
    appendTokenSpan(codeEl, "punct", delim);
    tokens++;
    i = nextDelim + 1;
    if (i === line.length) break;
  }
}

export function appendTokenizedMarkdownLine(codeEl, line) {
  if (line === "") {
    codeEl.textContent = " ";
    return;
  }
  if (line.length > MAX_HIGHLIGHT_LINE_CHARS) {
    appendText(codeEl, line);
    return;
  }

  // Headings
  const hMatch = /^(\s{0,3})(#{1,6})(\s+.*)?$/.exec(line);
  if (hMatch) {
    appendText(codeEl, hMatch[1]);
    appendTokenSpan(codeEl, "punct", hMatch[2]);
    if (hMatch[3]) appendTokenSpan(codeEl, "doctype", hMatch[3]);
    return;
  }

  // Fenced code delimiter
  const fenceMatch = /^(\s{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (fenceMatch) {
    appendText(codeEl, fenceMatch[1]);
    appendTokenSpan(codeEl, "punct", fenceMatch[2]);
    if (fenceMatch[3]) appendTokenSpan(codeEl, "attr", fenceMatch[3]);
    return;
  }

  // Blockquote / list prefix
  let rest = line;
  const prefixMatch = /^(\s*(?:>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+))(.*)$/.exec(line);
  if (prefixMatch) {
    appendTokenSpan(codeEl, "punct", prefixMatch[1]);
    rest = prefixMatch[2];
  }

  const inlineRe = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m;
  while ((m = inlineRe.exec(rest)) !== null) {
    if (m.index > last) appendText(codeEl, rest.slice(last, m.index));
    if (m[1]) appendTokenSpan(codeEl, "str", m[1]);
    else if (m[2]) appendTokenSpan(codeEl, "keyword", m[2]);
    else if (m[3]) appendTokenSpan(codeEl, "key", m[3]);
    last = inlineRe.lastIndex;
  }
  if (last < rest.length) appendText(codeEl, rest.slice(last));
}

export function createHighlightedValueNode(value) {
  if (value !== null && typeof value === "object") {
    const pre = createEl("pre", "mf-kv-pre");
    appendTokenizedJsonText(pre, JSON.stringify(value, null, 2));
    return pre;
  }
  const cls =
    value === null || value === undefined
      ? "mf-tok-null"
      : typeof value === "boolean"
        ? "mf-tok-bool"
        : typeof value === "number"
          ? "mf-tok-num"
          : "mf-tok-str";
  const text =
    value === null || value === undefined
      ? "None"
      : typeof value === "boolean"
        ? value
          ? "True"
          : "False"
        : String(value);
  return createEl("span", cls, text);
}

export function highlightCodeBlock(codeEl, codeText, lang, htmlTokenizer = null) {
  const text = String(codeText || "");
  const normLang = String(lang || "").trim().toLowerCase();

  if (!text || !normLang) {
    codeEl.textContent = text;
    return;
  }

  if ((normLang === "html" || normLang === "htm" || normLang === "xml" || normLang === "svg") && htmlTokenizer) {
    const tokenLines = htmlTokenizer(text);
    for (let i = 0; i < tokenLines.length; i++) {
      if (i > 0) appendText(codeEl, "\n");
      for (const tok of tokenLines[i]) {
        appendTokenSpan(codeEl, tok.type, tok.text);
      }
    }
    return;
  }

  const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
  if (normLang === "json") {
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) appendText(codeEl, "\n");
      if (lines[i] !== "") appendTokenizedJsonLine(codeEl, lines[i]);
    }
    return;
  }

  if (normLang === "python" || normLang === "py") {
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) appendText(codeEl, "\n");
      if (lines[i] !== "") appendTokenizedPythonLine(codeEl, lines[i]);
    }
    return;
  }

  if (normLang === "js" || normLang === "javascript" || normLang === "ts" || normLang === "typescript") {
    emitJsTokens(text, (type, chunk) => {
      appendTokenSpan(codeEl, type, chunk);
      return true;
    });
    return;
  }

  if (normLang === "css") {
    emitCssTokens(text, (type, chunk) => {
      appendTokenSpan(codeEl, type, chunk);
      return true;
    });
    return;
  }

  codeEl.textContent = text;
}
