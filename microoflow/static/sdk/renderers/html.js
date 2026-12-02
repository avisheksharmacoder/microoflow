import { appendText, BaseViewRenderer, createEl, renderLineNumberedRaw, renderTruncationBanner } from "./base.js";
import { emitCssTokens, emitJsTokens } from "./syntax.js";

const RAW_TEXT_TAGS = new Set(["script", "style"]);
const RCDATA_TAGS = new Set(["title", "textarea"]);
const DROP_BLOCK_TAGS = new Set(["script", "object", "applet"]);
const DROP_VOID_TAGS = new Set(["embed", "base"]);
const URL_ATTRS = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "poster",
  "data",
  "xlink:href",
  "background",
  "cite",
]);

const PREVIEW_BASE_STYLE =
  '<style>:where(html,body){color:#161b26;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:13px;line-height:1.5;}:where(body){margin:12px;}:where(img,svg,video){max-width:100%;height:auto;}</style>';

function findClosingRawTag(src, fromIdx, tagLower) {
  const needle = `</${tagLower}`;
  let idx = fromIdx;
  while (idx < src.length) {
    const pos = src.toLowerCase().indexOf(needle, idx);
    if (pos === -1) return -1;
    const after = pos + needle.length;
    const nextCh = after < src.length ? src[after] : "";
    if (nextCh === "" || nextCh === ">" || nextCh === "/" || /\s/.test(nextCh)) {
      return pos;
    }
    idx = after;
  }
  return -1;
}

function parseTagAttributes(src, startIdx) {
  const attrs = [];
  let i = startIdx;
  let selfClosing = false;

  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ">") {
      i++;
      break;
    }
    if (ch === "/" && src[i + 1] === ">") {
      selfClosing = true;
      i += 2;
      break;
    }
    if (ch === "/") {
      i++;
      continue;
    }

    const nameStart = i;
    while (i < src.length && !/[\s=/>"'<]/.test(src[i])) {
      i++;
    }
    if (i === nameStart) {
      i++;
      continue;
    }
    const rawName = src.slice(nameStart, i);
    const nameLower = rawName.toLowerCase();

    while (i < src.length && /\s/.test(src[i])) i++;

    let hasValue = false;
    let quote = "";
    let value = "";
    if (src[i] === "=") {
      hasValue = true;
      i++;
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src[i] === '"' || src[i] === "'") {
        quote = src[i];
        i++;
        const valStart = i;
        while (i < src.length && src[i] !== quote) i++;
        value = src.slice(valStart, i);
        if (src[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < src.length && !/[\s>]/.test(src[i])) i++;
        value = src.slice(valStart, i);
      }
    }

    attrs.push({ name: nameLower, rawName, hasValue, quote, value });
  }

  return { attrs, selfClosing, endIndex: i };
}

function decodeHtmlEntitiesForUrlCheck(str) {
  return String(str || "")
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);?/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

function isDangerousUrl(rawVal) {
  const decoded = decodeHtmlEntitiesForUrlCheck(rawVal);
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  return (
    compact.startsWith("javascript:") ||
    compact.startsWith("vbscript:") ||
    compact.startsWith("data:text/html")
  );
}

function escapeAttrValue(val) {
  return String(val).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function formatSafeTag(tagName, attrs, selfClosing) {
  let out = `<${tagName}`;
  for (const attr of attrs) {
    if (!attr.hasValue) {
      out += ` ${attr.rawName}`;
    } else if (attr.quote === "'") {
      out += ` ${attr.rawName}='${attr.value}'`;
    } else if (attr.quote === '"') {
      out += ` ${attr.rawName}="${attr.value}"`;
    } else {
      out += ` ${attr.rawName}="${escapeAttrValue(attr.value)}"`;
    }
  }
  out += selfClosing ? " />" : ">";
  return out;
}

function findTagEndRespectingQuotes(src, fromIdx) {
  let i = fromIdx;
  let quote = "";
  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
    i++;
  }
  return src.length;
}

/**
 * Pure-JS HTML sanitizer for safe sandboxed iframe preview rendering.
 */
export function sanitizeHtmlForPreview(html) {
  const src = String(html || "");
  if (!src) return "";

  let out = "";
  let i = 0;

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      out += src.slice(i);
      break;
    }
    if (lt > i) {
      out += src.slice(i, lt);
      i = lt;
    }

    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const next = end === -1 ? src.length : end + 3;
      out += src.slice(i, next);
      i = next;
      continue;
    }

    if (/^<!\[CDATA\[/i.test(src.slice(i, i + 9))) {
      const end = src.indexOf("]]>", i + 9);
      const next = end === -1 ? src.length : end + 3;
      out += src.slice(i, next);
      i = next;
      continue;
    }

    if (/^<!doctype\b/i.test(src.slice(i, i + 10)) || src.startsWith("<?", i)) {
      const next = findTagEndRespectingQuotes(src, i + 2);
      out += src.slice(i, next);
      i = next;
      continue;
    }

    if (src.startsWith("</", i)) {
      const endMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>/.exec(src.slice(i, i + 128));
      if (endMatch) {
        const tagLower = endMatch[1].toLowerCase();
        if (!DROP_BLOCK_TAGS.has(tagLower) && !DROP_VOID_TAGS.has(tagLower)) {
          out += endMatch[0];
        }
        i += endMatch[0].length;
        continue;
      }
      out += "<";
      i++;
      continue;
    }

    const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(src.slice(i, i + 128));
    if (!openMatch) {
      out += "<";
      i++;
      continue;
    }

    const tagName = openMatch[1];
    const tagLower = tagName.toLowerCase();
    const parsed = parseTagAttributes(src, i + openMatch[0].length);

    if (DROP_BLOCK_TAGS.has(tagLower)) {
      if (parsed.selfClosing) {
        i = parsed.endIndex;
      } else {
        const closePos = findClosingRawTag(src, parsed.endIndex, tagLower);
        i = closePos === -1 ? src.length : findTagEndRespectingQuotes(src, closePos + 2);
      }
      continue;
    }

    if (DROP_VOID_TAGS.has(tagLower)) {
      i = parsed.endIndex;
      continue;
    }

    if (tagLower === "meta") {
      const httpEquiv = parsed.attrs.find((a) => a.name === "http-equiv");
      if (httpEquiv && /refresh|set-cookie/i.test(httpEquiv.value)) {
        i = parsed.endIndex;
        continue;
      }
    }

    const safeAttrs = parsed.attrs.filter((attr) => {
      if (/^on[a-z]/i.test(attr.name)) return false;
      if (tagLower === "iframe" && attr.name === "srcdoc") return false;
      if (URL_ATTRS.has(attr.name) && attr.hasValue && isDangerousUrl(attr.value)) return false;
      return true;
    });

    out += formatSafeTag(tagName, safeAttrs, parsed.selfClosing);
    i = parsed.endIndex;

    if (!parsed.selfClosing && (tagLower === "style" || RCDATA_TAGS.has(tagLower))) {
      const closePos = findClosingRawTag(src, i, tagLower);
      if (closePos === -1) {
        out += src.slice(i);
        i = src.length;
      } else {
        const closeEnd = findTagEndRespectingQuotes(src, closePos + 2);
        out += src.slice(i, closeEnd);
        i = closeEnd;
      }
    }
  }

  return out;
}

export function buildHtmlPreviewDocument(sanitizedHtml) {
  const html = String(sanitizedHtml || "");
  const headMatch = /<head\b[^>]*>/i.exec(html);
  if (headMatch) {
    const pos = headMatch.index + headMatch[0].length;
    return html.slice(0, pos) + PREVIEW_BASE_STYLE + html.slice(pos);
  }
  const htmlTagMatch = /<html\b[^>]*>/i.exec(html);
  if (htmlTagMatch) {
    const pos = htmlTagMatch.index + htmlTagMatch[0].length;
    return html.slice(0, pos) + PREVIEW_BASE_STYLE + html.slice(pos);
  }
  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const pos = doctypeMatch.index + doctypeMatch[0].length;
    return html.slice(0, pos) + PREVIEW_BASE_STYLE + html.slice(pos);
  }
  return PREVIEW_BASE_STYLE + html;
}

function emitRcdataText(text, emit) {
  let i = 0;
  while (i < text.length) {
    const amp = text.indexOf("&", i);
    if (amp === -1) {
      emit("text", text.slice(i));
      return;
    }
    if (amp > i) {
      if (!emit("text", text.slice(i, amp))) return;
      i = amp;
    }
    const ent = /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/.exec(text.slice(i, i + 40));
    if (ent) {
      if (!emit("entity", ent[0])) return;
      i += ent[0].length;
    } else {
      if (!emit("text", "&")) return;
      i++;
    }
  }
}

/**
 * Pure-JS stateful HTML lexer producing line-indexed syntax tokens.
 */
export function tokenizeHtmlLines(htmlText, maxLines = Infinity) {
  const src = String(htmlText || "").replace(/\r\n|\r/g, "\n");
  const lines = [[]];
  let stopped = false;

  const pushToken = (line, type, text) => {
    if (!text) return;
    const prev = line[line.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
    } else {
      line.push({ type, text });
    }
  };

  const emit = (type, chunk) => {
    if (stopped || !chunk) return !stopped;
    const parts = chunk.split("\n");
    pushToken(lines[lines.length - 1], type, parts[0]);
    for (let p = 1; p < parts.length; p++) {
      if (lines.length >= maxLines) {
        stopped = true;
        return false;
      }
      lines.push([]);
      pushToken(lines[lines.length - 1], type, parts[p]);
    }
    return true;
  };

  let i = 0;
  while (i < src.length && !stopped) {
    const ch = src[i];

    if (ch === "<") {
      if (src.startsWith("<!--", i)) {
        const end = src.indexOf("-->", i + 4);
        const next = end === -1 ? src.length : end + 3;
        emit("comment", src.slice(i, next));
        i = next;
        continue;
      }

      if (/^<!\[CDATA\[/i.test(src.slice(i, i + 9))) {
        const end = src.indexOf("]]>", i + 9);
        const next = end === -1 ? src.length : end + 3;
        emit("comment", src.slice(i, next));
        i = next;
        continue;
      }

      const doctypeMatch = /^<!(doctype)\b/i.exec(src.slice(i, i + 12));
      if (doctypeMatch) {
        emit("punct", "<!");
        emit("doctype", doctypeMatch[1]);
        i += 2 + doctypeMatch[1].length;
        const closeEnd = findTagEndRespectingQuotes(src, i);
        const innerEnd = src[closeEnd - 1] === ">" ? closeEnd - 1 : closeEnd;
        const rest = src.slice(i, innerEnd);
        let r = 0;
        while (r < rest.length && !stopped) {
          if (/\s/.test(rest[r])) {
            const wsStart = r;
            while (r < rest.length && /\s/.test(rest[r])) r++;
            emit("text", rest.slice(wsStart, r));
          } else if (rest[r] === '"' || rest[r] === "'") {
            const q = rest[r];
            const sStart = r;
            r++;
            while (r < rest.length && rest[r] !== q) r++;
            if (rest[r] === q) r++;
            emit("str", rest.slice(sStart, r));
          } else {
            const wStart = r;
            while (r < rest.length && !/[\s"']/.test(rest[r])) r++;
            emit("attr", rest.slice(wStart, r));
          }
        }
        if (src[closeEnd - 1] === ">") emit("punct", ">");
        i = closeEnd;
        continue;
      }

      if (src.startsWith("<?", i)) {
        const end = src.indexOf("?>", i + 2);
        const next = end === -1 ? src.length : end + 2;
        emit("comment", src.slice(i, next));
        i = next;
        continue;
      }

      if (src.startsWith("</", i)) {
        const closeTagMatch = /^<\/([a-zA-Z][a-zA-Z0-9:-]*)/.exec(src.slice(i, i + 128));
        if (closeTagMatch) {
          emit("punct", "</");
          emit("tag", closeTagMatch[1]);
          i += closeTagMatch[0].length;
          while (i < src.length && !stopped && src[i] !== ">") {
            if (/\s/.test(src[i])) {
              const wsStart = i;
              while (i < src.length && /\s/.test(src[i])) i++;
              emit("text", src.slice(wsStart, i));
            } else {
              emit("text", src[i]);
              i++;
            }
          }
          if (src[i] === ">") {
            emit("punct", ">");
            i++;
          }
          continue;
        }
        emit("text", "<");
        i++;
        continue;
      }

      const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(src.slice(i, i + 128));
      if (openMatch) {
        const tagName = openMatch[1];
        const tagLower = tagName.toLowerCase();
        emit("punct", "<");
        emit("tag", tagName);
        i += openMatch[0].length;

        let selfClosing = false;
        while (i < src.length && !stopped) {
          const cur = src[i];
          if (/\s/.test(cur)) {
            const wsStart = i;
            while (i < src.length && /\s/.test(src[i])) i++;
            emit("text", src.slice(wsStart, i));
            continue;
          }
          if (cur === ">") {
            emit("punct", ">");
            i++;
            break;
          }
          if (cur === "/" && src[i + 1] === ">") {
            selfClosing = true;
            emit("punct", "/>");
            i += 2;
            break;
          }
          if (cur === "/") {
            emit("punct", "/");
            i++;
            continue;
          }

          const attrStart = i;
          while (i < src.length && !/[\s=/>"'<]/.test(src[i])) i++;
          if (i > attrStart) {
            emit("attr", src.slice(attrStart, i));
            while (i < src.length && /\s/.test(src[i])) {
              const wsStart = i;
              while (i < src.length && /\s/.test(src[i])) i++;
              emit("text", src.slice(wsStart, i));
            }
            if (src[i] === "=") {
              emit("punct", "=");
              i++;
              while (i < src.length && /\s/.test(src[i])) {
                const wsStart = i;
                while (i < src.length && /\s/.test(src[i])) i++;
                emit("text", src.slice(wsStart, i));
              }
              if (src[i] === '"' || src[i] === "'") {
                const q = src[i];
                const valStart = i;
                i++;
                while (i < src.length && src[i] !== q) i++;
                if (src[i] === q) i++;
                emit("str", src.slice(valStart, i));
              } else {
                const valStart = i;
                while (i < src.length && !/[\s>]/.test(src[i])) i++;
                if (i > valStart) emit("str", src.slice(valStart, i));
              }
            }
            continue;
          }

          emit("text", cur);
          i++;
        }

        if (!selfClosing && !stopped && (RAW_TEXT_TAGS.has(tagLower) || RCDATA_TAGS.has(tagLower))) {
          const closePos = findClosingRawTag(src, i, tagLower);
          const bodyEnd = closePos === -1 ? src.length : closePos;
          const bodyText = src.slice(i, bodyEnd);
          if (tagLower === "style") {
            emitCssTokens(bodyText, emit);
          } else if (tagLower === "script") {
            emitJsTokens(bodyText, emit);
          } else {
            emitRcdataText(bodyText, emit);
          }
          i = bodyEnd;
        }
        continue;
      }

      emit("text", "<");
      i++;
      continue;
    }

    if (ch === "&") {
      const ent = /^&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/.exec(src.slice(i, i + 40));
      if (ent) {
        emit("entity", ent[0]);
        i += ent[0].length;
        continue;
      }
      emit("text", "&");
      i++;
      continue;
    }

    let nextSpecial = i + 1;
    while (nextSpecial < src.length && src[nextSpecial] !== "<" && src[nextSpecial] !== "&") {
      nextSpecial++;
    }
    emit("text", src.slice(i, nextSpecial));
    i = nextSpecial;
  }

  return lines;
}

function countHtmlTagsFast(text) {
  const src = String(text || "");
  let count = 0;
  let i = 0;

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<!", i) || src.startsWith("<?", i) || src.startsWith("</", i)) {
      i = findTagEndRespectingQuotes(src, i + 2);
      continue;
    }
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(src.slice(i, i + 128));
    if (!openMatch) {
      i++;
      continue;
    }

    count++;
    const tagLower = openMatch[1].toLowerCase();
    const parsed = parseTagAttributes(src, i + openMatch[0].length);
    i = parsed.endIndex;

    if (!parsed.selfClosing && (RAW_TEXT_TAGS.has(tagLower) || RCDATA_TAGS.has(tagLower))) {
      const closePos = findClosingRawTag(src, i, tagLower);
      i = closePos === -1 ? src.length : closePos;
    }
  }
  return count;
}

function resolveHtmlString(payload) {
  if (!payload || payload.python_type === "NoneType") return "";
  if (typeof payload.data === "string") return payload.data;
  if (payload.data !== undefined && payload.data !== null) {
    if (typeof payload.data === "object") {
      try {
        return JSON.stringify(payload.data, null, 2);
      } catch {
        return String(payload.data);
      }
    }
    return String(payload.data);
  }
  return String(payload.repr ?? "");
}

function renderHtmlTokenLine(codeEl, tokens) {
  if (!tokens || tokens.length === 0) {
    codeEl.textContent = " ";
    return;
  }
  for (const tok of tokens) {
    if (tok.type === "text") {
      appendText(codeEl, tok.text);
    } else {
      codeEl.appendChild(createEl("span", `mf-tok-${tok.type}`, tok.text));
    }
  }
}

export class HtmlRenderer extends BaseViewRenderer {
  constructor() {
    super("html");
  }

  supportsRawToggle() {
    return true;
  }

  getModeLabels() {
    return { rendered: "Preview", raw: "HTML" };
  }

  getSummary(payload) {
    const text = resolveHtmlString(payload);
    if (!text.trim()) return "0 chars";
    const chars = payload?.length ?? text.length;
    const tags = countHtmlTagsFast(text);
    if (tags > 0) {
      return `${chars} chars · ${tags} tag${tags === 1 ? "" : "s"}`;
    }
    const lines = text.replace(/\r\n|\r/g, "\n").split("\n").length;
    return `${chars} chars · ${lines} ln`;
  }

  getCopyText(payload) {
    return resolveHtmlString(payload);
  }

  render(container, payload, options = {}) {
    container.textContent = "";
    const text = resolveHtmlString(payload);

    if (!text.trim()) {
      container.appendChild(createEl("div", "mf-view-empty", "(empty HTML)"));
      return;
    }

    if (options.raw) {
      const normalized = text.replace(/\r\n|\r/g, "\n");
      const rawLines = normalized.split("\n");
      const maxLines = options.mode === "modal" ? Infinity : 120;
      const tokenLines = tokenizeHtmlLines(normalized, maxLines);
      renderLineNumberedRaw(container, rawLines, {
        maxLines,
        renderLineContent: (codeEl, _line, idx) => renderHtmlTokenLine(codeEl, tokenLines[idx]),
      });
      renderTruncationBanner(container, payload);
      return;
    }

    const sanitized = sanitizeHtmlForPreview(text);
    const frame = createEl("iframe", "mf-html-frame");
    frame.setAttribute("sandbox", "");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("title", "HTML Preview");
    frame.setAttribute("srcdoc", buildHtmlPreviewDocument(sanitized));
    container.appendChild(frame);
    renderTruncationBanner(container, payload);
  }
}

