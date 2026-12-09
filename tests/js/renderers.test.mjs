import test from "node:test";
import assert from "node:assert/strict";

import { createEvent, createStudioEnvironment, parseSvgBezierEndpoints } from "./dom_harness.mjs";
import { GraphStore } from "../../microoflow/static/sdk/store.js";
import { ViewportController } from "../../microoflow/static/sdk/viewport.js";
import { CanvasSDK } from "../../microoflow/static/sdk/canvas.js";
import { OutputViewerDialog } from "../../microoflow/static/sdk/output_viewer.js";
import {
  CsvRenderer,
  DataViewRenderer,
  DictRenderer,
  HtmlRenderer,
  JsonRenderer,
  ListRenderer,
  MarkdownRenderer,
  TableRenderer,
  getRenderer,
} from "../../microoflow/static/sdk/renderers/index.js";
import {
  buildHtmlPreviewDocument,
  sanitizeHtmlForPreview,
  tokenizeHtmlLines,
} from "../../microoflow/static/sdk/renderers/html.js";

function findAllByTag(root, tagName, out = []) {
  const target = tagName.toUpperCase();
  for (const child of root.children || []) {
    if (child.tagName === target) out.push(child);
    findAllByTag(child, tagName, out);
  }
  return out;
}

function makeDialogShell(env) {
  const dialogEl = env.document.createElement("dialog");
  dialogEl.id = "output-viewer-dialog";
  dialogEl.innerHTML = `
    <div class="settings-card">
      <span id="ov-title"></span>
      <span id="ov-badge"></span>
      <span id="ov-summary"></span>
      <div id="ov-mode-toggle" class="hidden">
        <button type="button" data-ov-mode="rendered" class="seg-btn active"></button>
        <button type="button" data-ov-mode="raw" class="seg-btn"></button>
      </div>
      <button type="button" id="ov-btn-copy"></button>
      <button type="button" id="ov-btn-close"></button>
      <button type="button" id="ov-btn-done"></button>
      <div id="ov-body"></div>
    </div>
  `;
  env.document.body.appendChild(dialogEl);
  return dialogEl;
}

test("MarkdownRenderer: headings h1-h6, lists, quotes, code fences, tables, inline syntax, and XSS safety", () => {
  const env = createStudioEnvironment();
  try {
    const md = new MarkdownRenderer();
    const host = env.document.createElement("div");

    assert.equal(md.supportsRawToggle(), true);
    assert.equal(md.getBadge({}), "MARKDOWN");

    // Empty state
    md.render(host, { python_type: "str", data: "   " }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    const source = [
      "# H1",
      "## H2",
      "### H3",
      "#### H4",
      "##### H5",
      "###### H6",
      "",
      "---",
      "",
      "Line one  ",
      "Line two with \\*escaped\\*, _emUnd_, __boldUnd__, ***bothStar***, ___bothUnd___, `snake_case_var`, ~~strike~~.",
      "",
      "Links: [safe](https://example.com), <https://autolink.test/path>, [protoRel](//evil.com), [xss](javascript:alert(1)), ![diagram](https://example.com/pic.png), ![badimg](data:text/html,hi).",
      "",
      "> Quoted line with **emphasis**",
      "",
      "3. Ordered A",
      "4. Ordered B",
      "  - Nested unordered",
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "```python",
      "def greet():",
      "    return '<script>alert(1)</script>'",
      "```",
      "",
      "~~~json",
      '{"fence": "tilde"}',
      "~~~",
      "",
      "| Name | Center | Score |",
      "| :--- | :---: | ---: |",
      "| A \\| B | mid | 98 |",
      "",
      "<script>window.pwned = true;</script>",
    ].join("\n");

    const payload = { python_type: "str", length: source.length, data: source, truncated: true };
    assert.match(md.getSummary(payload), /\d+ chars · \d+ ln/);
    md.render(host, payload, { mode: "inline" });

    assert.equal(findAllByTag(host, "script").length, 0, "Raw HTML <script> must never become a DOM element");
    for (let lvl = 1; lvl <= 6; lvl++) {
      assert.equal(findAllByTag(host, `h${lvl}`).length, 1, `Missing h${lvl}`);
    }
    assert.equal(findAllByTag(host, "hr").length, 1);
    assert.equal(findAllByTag(host, "br").length, 1);
    assert.equal(findAllByTag(host, "blockquote").length, 1);
    assert.equal(findAllByTag(host, "pre").length, 2);
    assert.equal(findAllByTag(host, "del").length, 1);

    const ols = findAllByTag(host, "ol");
    assert.equal(ols.length, 1);
    assert.equal(ols[0].getAttribute("start"), "3");

    const checkboxes = host.querySelectorAll(".mf-md-task-box");
    assert.equal(checkboxes.length, 2);
    assert.equal(checkboxes[0].checked, true);
    assert.equal(checkboxes[1].checked, false);

    // Pipe table alignment & escaped pipe
    const table = findAllByTag(host, "table")[0];
    const ths = findAllByTag(table, "th");
    assert.equal(ths[1].style.textAlign, "center");
    assert.equal(ths[2].style.textAlign, "right");
    const tds = findAllByTag(table, "td");
    assert.equal(tds[0].textContent, "A | B");

    // Only safe links + safe image become <a>; javascript:, data:, and //evil.com stay inert
    const links = findAllByTag(host, "a");
    assert.deepEqual(
      links.map((a) => a.getAttribute("href")),
      ["https://example.com", "https://autolink.test/path", "https://example.com/pic.png"]
    );
    assert.ok(host.querySelector(".mf-md-img-badge"));

    // snake_case_var stays plain inside <code>, while _emUnd_, ***bothStar***, ___bothUnd___ italicize cleanly
    const emTexts = findAllByTag(host, "em").map((e) => e.textContent);
    assert.deepEqual(emTexts, ["emUnd", "bothStar", "bothUnd"]);
    const strongTexts = findAllByTag(host, "strong").map((e) => e.textContent);
    assert.deepEqual(strongTexts, ["boldUnd", "bothStar", "bothUnd", "emphasis"]);

    // Code block copy button works without throwing
    const codeCopyBtn = host.querySelector(".mf-md-codecopy");
    codeCopyBtn.click();
    assert.equal(codeCopyBtn.textContent, "Copied");

    // Fenced Python code block receives syntax highlighting tokens while preserving code text
    const pyPre = findAllByTag(host, "pre")[0];
    assert.ok(pyPre.querySelector(".mf-tok-keyword"), "Expected keyword token in python code fence");
    assert.ok(pyPre.querySelector(".mf-tok-str"), "Expected string token in python code fence");
    assert.ok(pyPre.textContent.includes("def greet():"));

    // Truncation banner shown when truncated=true
    assert.ok(host.querySelector(".mf-view-trunc-note"));

    // Raw mode renders line-numbered markdown source with syntax highlighting
    md.render(host, payload, { mode: "modal", raw: true });
    assert.ok(host.querySelector(".mf-raw-lines"));
    assert.ok(host.querySelector(".mf-tok-doctype"), "Expected heading highlight in raw markdown");
    assert.ok(host.querySelector(".mf-tok-keyword"), "Expected bold highlight in raw markdown");
  } finally {
    env.dispose();
  }
});

test("CsvRenderer: delimiter detection, quoted columns, empty state, and line truncation", () => {
  const env = createStudioEnvironment();
  try {
    const csv = new CsvRenderer();
    const host = env.document.createElement("div");

    assert.equal(csv.getBadge({}), "CSV");

    // Empty CSV
    csv.render(host, { python_type: "str", data: "   " }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));
    assert.equal(csv.getSummary({ python_type: "str", data: "" }), "0 rows");

    // Quoted comma should NOT split column count, and header + cells are syntax highlighted
    const quotedCsv = { python_type: "str", data: '"full, name",age,active,note\n"Doe, Jane",30,true,null' };
    assert.equal(csv.getSummary(quotedCsv), "2 lines · 4 cols (,)");
    csv.render(host, quotedCsv, { mode: "inline" });
    assert.ok(host.querySelector(".mf-raw-line.header"));
    assert.ok(host.querySelector(".mf-raw-line.header .mf-tok-key"));
    assert.ok(host.querySelector(".mf-tok-str"));
    assert.ok(host.querySelector(".mf-tok-num"));
    assert.ok(host.querySelector(".mf-tok-bool"));
    assert.ok(host.querySelector(".mf-tok-null"));
    assert.ok(host.querySelector(".mf-tok-punct"));

    // Semicolon and tab delimiters
    const semiCsv = { python_type: "str", data: "a;b;c\n1;2;3" };
    assert.equal(csv.getSummary(semiCsv), "2 lines · 3 cols (;)");

    const tabCsv = { python_type: "str", data: "a\tb\n1\t2" };
    assert.equal(csv.getSummary(tabCsv), "2 lines · 2 cols (TAB)");

    // Inline 120-line cap vs modal full lines
    const manyLines = Array.from({ length: 140 }, (_, i) => `c1_${i},c2_${i}`).join("\n");
    const bigPayload = { python_type: "str", data: manyLines };
    csv.render(host, bigPayload, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-raw-line").length, 120);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 120 of 140 lines/);

    csv.render(host, bigPayload, { mode: "modal" });
    assert.equal(host.querySelectorAll(".mf-raw-line").length, 140);
  } finally {
    env.dispose();
  }
});

test("JsonRenderer: str, dict, list of dicts/JSONs, tokens, invalid JSON, empty & truncation", () => {
  const env = createStudioEnvironment();
  try {
    const jsonR = new JsonRenderer();
    const host = env.document.createElement("div");

    assert.equal(jsonR.getBadge({}), "JSON");

    // Empty string
    jsonR.render(host, { python_type: "str", data: "" }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    // JSON string with null/bool/num/str tokens
    const strPayload = { python_type: "str", data: '{"ok":true,"n":42,"empty":null,"s":"hi"}' };
    assert.match(jsonR.getSummary(strPayload), /JSON str/);
    jsonR.render(host, strPayload, { mode: "inline" });
    assert.ok(host.querySelector(".mf-tok-key"));
    assert.ok(host.querySelector(".mf-tok-bool"));
    assert.ok(host.querySelector(".mf-tok-num"));
    assert.ok(host.querySelector(".mf-tok-null"));
    assert.ok(host.querySelector(".mf-tok-str"));

    // Direct Python dict
    const dictPayload = { python_type: "dict", length: 2, data: { a: 1, b: "two" } };
    assert.match(jsonR.getSummary(dictPayload), /dict \(2\)/);
    jsonR.render(host, dictPayload, { mode: "inline" });
    assert.match(jsonR.getCopyText(dictPayload), /"b": "two"/);

    // List of dicts and list of JSON strings
    const listDictPayload = { python_type: "list", length: 2, data: [{ id: 1 }, { id: 2 }] };
    jsonR.render(host, listDictPayload, { mode: "inline" });
    assert.match(jsonR.getCopyText(listDictPayload), /"id": 2/);

    const listJsonStrPayload = { python_type: "list", length: 2, data: ['{"x":1}', '{"x":2}'] };
    jsonR.render(host, listJsonStrPayload, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-raw-line").length, 4);

    // Invalid JSON string displays warning banner and basic Python/JSON token highlighting
    jsonR.render(host, { python_type: "str", data: "{'broken': True, 'count': 7}" }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-warn-banner"));
    assert.ok(host.querySelector(".mf-tok-key"));
    assert.ok(host.querySelector(".mf-tok-bool"));
    assert.ok(host.querySelector(".mf-tok-num"));

    // Inline 150-line cap vs modal full lines
    const bigObj = {};
    for (let i = 0; i < 160; i++) bigObj[`k${i}`] = i;
    const bigPayload = { python_type: "dict", length: 160, data: bigObj };
    jsonR.render(host, bigPayload, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-raw-line").length, 150);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 150 of/);

    jsonR.render(host, bigPayload, { mode: "modal" });
    assert.ok(host.querySelectorAll(".mf-raw-line").length > 160);
  } finally {
    env.dispose();
  }
});

test("DictRenderer & ListRenderer: empty, nested objects, fallback paths, and inline caps", () => {
  const env = createStudioEnvironment();
  try {
    const dictR = new DictRenderer();
    const listR = new ListRenderer();
    const host = env.document.createElement("div");

    // DictRenderer: empty
    dictR.render(host, { python_type: "dict", length: 0, data: {}, entries: [] }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    // DictRenderer: missing entries fallback + nested objects syntax highlighted + null/bool/num + Raw JSON toggle
    assert.equal(dictR.supportsRawToggle(), true);
    assert.deepEqual(dictR.getModeLabels(), { rendered: "Tree", raw: "JSON" });
    const nestedDict = {
      python_type: "dict",
      length: 4,
      data: { nested: { x: 1, ok: true, label: "yes" }, flag: false, empty: null, count: 9 },
    };
    assert.equal(dictR.getSummary(nestedDict), "4 keys");
    dictR.render(host, nestedDict, { mode: "inline" });
    const kvPre = host.querySelector(".mf-kv-pre");
    assert.ok(kvPre);
    assert.ok(kvPre.querySelector(".mf-tok-key"), "Nested dict pre should highlight keys");
    assert.ok(kvPre.querySelector(".mf-tok-num"), "Nested dict pre should highlight numbers");
    assert.ok(kvPre.querySelector(".mf-tok-bool"), "Nested dict pre should highlight booleans");
    assert.ok(kvPre.querySelector(".mf-tok-str"), "Nested dict pre should highlight strings");
    assert.equal(host.querySelector('.mf-kv-type[data-type-kind="dict"]').textContent, "dict");
    assert.ok(host.querySelector(".mf-tok-bool"));
    assert.ok(host.querySelector(".mf-tok-null"));
    assert.ok(host.querySelector(".mf-tok-num"));

    // DictRenderer Raw JSON mode
    dictR.render(host, nestedDict, { mode: "inline", raw: true });
    assert.ok(host.querySelector(".mf-raw-lines"));
    assert.ok(host.querySelector(".mf-tok-key"));

    // DictRenderer: non-dict fallback & 80-key inline cap
    dictR.render(host, { python_type: "str", data: "{'raw': True}" }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-raw-lines"));
    assert.ok(host.querySelector(".mf-tok-bool"));

    const bigDictData = {};
    for (let i = 0; i < 95; i++) bigDictData[`key_${i}`] = i;
    const bigDict = { python_type: "dict", length: 95, data: bigDictData };
    dictR.render(host, bigDict, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-kv-row").length, 80);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 80 of 95 keys/);
    dictR.render(host, bigDict, { mode: "modal" });
    assert.equal(host.querySelectorAll(".mf-kv-row").length, 95);

    // ListRenderer: empty
    listR.render(host, { python_type: "list", length: 0, data: [] }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    // ListRenderer: nested object syntax highlighted, null, bool, Raw JSON toggle, non-list fallback, and 100-item inline cap
    assert.equal(listR.supportsRawToggle(), true);
    assert.deepEqual(listR.getModeLabels(), { rendered: "List", raw: "JSON" });
    const nestedList = { python_type: "list", length: 3, data: [{ a: 1 }, null, true] };
    assert.equal(listR.getSummary(nestedList), "3 items");
    listR.render(host, nestedList, { mode: "inline" });
    const listPre = host.querySelector(".mf-kv-pre");
    assert.ok(listPre);
    assert.ok(listPre.querySelector(".mf-tok-key"));
    assert.ok(listPre.querySelector(".mf-tok-num"));
    assert.ok(host.querySelector(".mf-tok-null"));
    assert.ok(host.querySelector(".mf-tok-bool"));

    listR.render(host, nestedList, { mode: "inline", raw: true });
    assert.ok(host.querySelector(".mf-raw-lines"));
    assert.ok(host.querySelector(".mf-tok-key"));

    listR.render(host, { python_type: "str", data: "not a list" }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-raw-lines"));

    const bigList = { python_type: "list", length: 115, data: Array.from({ length: 115 }, (_, i) => i) };
    listR.render(host, bigList, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-seq-row").length, 100);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 100 of 115 items/);
    listR.render(host, bigList, { mode: "modal" });
    assert.equal(host.querySelectorAll(".mf-seq-row").length, 115);
  } finally {
    env.dispose();
  }
});

test("TableRenderer: all input shapes, CSV quoting/delimiters, modal sort/filter, raw toggle, & row cap", () => {
  const env = createStudioEnvironment();
  try {
    const tbl = new TableRenderer();
    const host = env.document.createElement("div");

    assert.equal(tbl.supportsRawToggle(), true);

    // Empty table
    tbl.render(host, { python_type: "list", length: 0, data: [] }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));
    assert.equal(tbl.getSummary({ python_type: "list", data: [] }), "0 rows");

    // 1. Quoted CRLF CSV with embedded commas & escaped quotes
    const csvPayload = {
      python_type: "str",
      data: 'name,note\r\n"Doe, Jane","Said ""hi"""\r\nBob,ok',
    };
    assert.equal(tbl.getSummary(csvPayload), "2 × 2");
    tbl.render(host, csvPayload, { mode: "inline" });
    let rows = findAllByTag(host, "tr");
    assert.equal(rows.length, 3);
    assert.equal(findAllByTag(rows[1], "td")[0].textContent, "Doe, Jane");
    assert.equal(findAllByTag(rows[1], "td")[1].textContent, 'Said "hi"');

    // Semicolon CSV
    tbl.render(host, { python_type: "str", data: "col1;col2\n10;20" }, { mode: "inline" });
    assert.equal(findAllByTag(host, "th").map((t) => t.textContent).join(","), "col1,col2");

    // 2. list[list] with string header row vs numeric rows without headers
    tbl.render(
      host,
      { python_type: "list", data: [["id", "label"], [1, "first"], [2, "second"]] },
      { mode: "inline" }
    );
    assert.deepEqual(findAllByTag(host, "th").map((t) => t.textContent), ["id", "label"]);
    assert.equal(findAllByTag(host.querySelector("tbody"), "tr").length, 2);

    tbl.render(host, { python_type: "list", data: [[1, 2], [3, 4]] }, { mode: "inline" });
    assert.deepEqual(findAllByTag(host, "th").map((t) => t.textContent), ["col_1", "col_2"]);

    // 3. Scalar list -> single column "value"
    tbl.render(host, { python_type: "list", data: ["x", "y"] }, { mode: "inline" });
    assert.deepEqual(findAllByTag(host, "th").map((t) => t.textContent), ["value"]);

    // 4. Columnar dict[str, list]
    const columnar = { python_type: "dict", data: { city: ["NYC", "LA"], pop: [8, 4] } };
    tbl.render(host, columnar, { mode: "inline" });
    assert.deepEqual(findAllByTag(host, "th").map((t) => t.textContent), ["city", "pop"]);
    assert.equal(findAllByTag(host.querySelector("tbody"), "tr").length, 2);

    // 5. Explicit {columns, rows} dict
    const explicit = {
      python_type: "dict",
      data: { columns: ["k", "ok"], rows: [["a", true], ["b", null]] },
    };
    tbl.render(host, explicit, { mode: "inline" });
    assert.ok(host.querySelector(".mf-cell-bool.true"));
    assert.ok(host.querySelector(".mf-tok-null"));
    assert.equal(tbl.getCopyText(explicit), "k,ok\na,True\nb,");

    // 6. Generic fallback dict -> key / value 2-col table
    tbl.render(host, { python_type: "dict", data: { env: "prod", ver: 2 } }, { mode: "inline" });
    assert.deepEqual(findAllByTag(host, "th").map((t) => t.textContent), ["key", "value"]);

    // 7. Heterogeneous list[dict] + modal filter + numeric/lexical sorting + raw toggle
    const recordsPayload = {
      python_type: "list",
      length: 3,
      data: [
        { item: "Gamma", qty: 20, active: true },
        { item: "Alpha", qty: 3, active: false },
        { item: "Beta, X", qty: 100, note: "extra" },
      ],
    };
    assert.match(tbl.getCopyText(recordsPayload), /"Beta, X"/);
    tbl.render(host, recordsPayload, { mode: "modal" });

    // Click qty column header -> ascending numeric sort (3, 20, 100), click again -> descending (100, 20, 3)
    const headers = findAllByTag(host.querySelector("thead"), "th");
    assert.deepEqual(headers.map((h) => h.textContent), ["item", "qty", "active", "note"]);
    headers[1].click();
    let sortedFirstCol = findAllByTag(host.querySelector("tbody"), "tr").map(
      (tr) => findAllByTag(tr, "td")[0].textContent
    );
    assert.deepEqual(sortedFirstCol, ["Alpha", "Gamma", "Beta, X"]);
    assert.equal(findAllByTag(host.querySelector("thead"), "th")[1].textContent, "qty ▲");

    findAllByTag(host.querySelector("thead"), "th")[1].click();
    sortedFirstCol = findAllByTag(host.querySelector("tbody"), "tr").map(
      (tr) => findAllByTag(tr, "td")[0].textContent
    );
    assert.deepEqual(sortedFirstCol, ["Beta, X", "Gamma", "Alpha"]);
    assert.equal(findAllByTag(host.querySelector("thead"), "th")[1].textContent, "qty ▼");

    // Modal filter
    const filterInput = host.querySelector(".mf-table-filter");
    filterInput.value = "Alpha";
    filterInput.dispatchEvent(createEvent("input"));
    assert.equal(findAllByTag(host.querySelector("tbody"), "tr").length, 1);

    // Raw mode (JSON highlighted) & nested cell highlighting
    tbl.render(host, recordsPayload, { mode: "modal", raw: true });
    assert.ok(host.querySelector(".mf-raw-lines"));
    assert.ok(host.querySelector(".mf-tok-key"));

    tbl.render(host, { python_type: "list", data: [{ meta: { ok: true, n: 5 } }] }, { mode: "inline" });
    assert.ok(host.querySelector("td .mf-tok-key"));
    assert.equal(host.querySelector("td").textContent, '{"ok":true,"n":5}');

    // Raw CSV mode highlighted
    tbl.render(host, csvPayload, { mode: "modal", raw: true });
    assert.ok(host.querySelector(".mf-raw-line.header .mf-tok-key"));

    // Inline 80-row cap
    const bigRows = {
      python_type: "list",
      data: Array.from({ length: 95 }, (_, i) => ({ idx: i })),
    };
    tbl.render(host, bigRows, { mode: "inline" });
    assert.equal(findAllByTag(host.querySelector("tbody"), "tr").length, 80);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 80 of 95 rows/);
  } finally {
    env.dispose();
  }
});

test("DataViewRenderer: int, float, str, bool, None, tuple, fallback objects, & caps", () => {
  const env = createStudioEnvironment();
  try {
    const dv = new DataViewRenderer();
    const host = env.document.createElement("div");

    // Empty/missing payload
    dv.render(host, null, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    // bool
    const boolPayload = { python_type: "bool", data: false, repr: "False" };
    assert.equal(dv.getBadge(boolPayload), "BOOL");
    dv.render(host, boolPayload, { mode: "inline" });
    assert.equal(host.querySelector(".mf-data-bool-pill").textContent, "False");

    // int (regular and big unsafe int)
    const intPayload = { python_type: "int", data: 123456, safe_int: true, repr: "123456" };
    assert.equal(dv.getBadge(intPayload), "INT");
    dv.render(host, intPayload, { mode: "inline" });
    assert.equal(host.querySelector(".mf-data-number").textContent, "123456");

    const bigIntPayload = {
      python_type: "int",
      data: "10000000000000000000000000",
      safe_int: false,
      repr: "10000000000000000000000000",
    };
    dv.render(host, bigIntPayload, { mode: "inline" });
    assert.equal(host.querySelector(".mf-data-number").textContent, "10000000000000000000000000");

    // float (finite and non-finite)
    dv.render(host, { python_type: "float", data: 3.14, repr: "3.14" }, { mode: "inline" });
    assert.equal(host.querySelector(".mf-data-number").textContent, "3.14");

    dv.render(host, { python_type: "float", data: null, non_finite: true, repr: "nan" }, { mode: "inline" });
    assert.equal(host.querySelector(".mf-data-number").textContent, "nan");

    // str (empty vs multi-line without Markdown parsing)
    dv.render(host, { python_type: "str", length: 0, data: "" }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    const mdLikeStr = { python_type: "str", length: 14, data: "# Not Heading\nline2", truncated: false };
    assert.equal(dv.getBadge(mdLikeStr), "STR");
    assert.equal(dv.getSummary(mdLikeStr), "14 chars");
    assert.equal(dv.getCopyText(mdLikeStr), "# Not Heading\nline2");
    dv.render(host, mdLikeStr, { mode: "inline" });
    assert.equal(findAllByTag(host, "h1").length, 0);
    assert.equal(host.querySelector(".mf-data-str").textContent, "# Not Heading\nline2");

    // NoneType
    const nonePayload = { python_type: "NoneType", data: null, repr: "None" };
    assert.equal(dv.getBadge(nonePayload), "NONE");
    dv.render(host, nonePayload, { mode: "inline" });
    assert.equal(host.querySelector(".mf-data-none").textContent, "None");

    // Empty tuple and nested tuple
    dv.render(host, { python_type: "tuple", length: 0, items: [], repr: "()" }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    const tuplePayload = {
      python_type: "tuple",
      length: 5,
      repr: "('ok', 7, False, None, (1, 2))",
      items: [
        { python_type: "str", data: "ok", length: 2 },
        { python_type: "int", data: 7, repr: "7" },
        { python_type: "bool", data: false, repr: "False" },
        { python_type: "NoneType", data: null, repr: "None" },
        { python_type: "tuple", length: 2, repr: "(1, 2)", items: [] },
      ],
    };
    assert.equal(dv.getBadge(tuplePayload), "TUPLE");
    assert.equal(dv.getSummary(tuplePayload), "5 items");
    dv.render(host, tuplePayload, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-tuple-row").length, 5);

    // 60-item inline tuple cap vs modal
    const bigTuple = {
      python_type: "tuple",
      length: 75,
      repr: "(...)",
      items: Array.from({ length: 75 }, (_, i) => ({ python_type: "int", data: i, repr: String(i) })),
    };
    dv.render(host, bigTuple, { mode: "inline" });
    assert.equal(host.querySelectorAll(".mf-tuple-row").length, 60);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 60 of 75 tuple items/);
    dv.render(host, bigTuple, { mode: "modal" });
    assert.equal(host.querySelectorAll(".mf-tuple-row").length, 75);

    // Custom fallback object preserves textContent and gets Python syntax highlighting
    const customPayload = { python_type: "CustomObj", repr: "CustomObj(x=1, ok=True)" };
    assert.equal(dv.getBadge(customPayload), "CUSTOMOBJ");
    dv.render(host, customPayload, { mode: "inline" });
    const fallbackPre = host.querySelector(".mf-data-str");
    assert.equal(fallbackPre.textContent, "CustomObj(x=1, ok=True)");
    assert.ok(fallbackPre.querySelector(".mf-tok-tag"));
    assert.ok(fallbackPre.querySelector(".mf-tok-attr"));
    assert.ok(fallbackPre.querySelector(".mf-tok-num"));
    assert.ok(fallbackPre.querySelector(".mf-tok-bool"));

    assert.equal(getRenderer("unknown_kind"), getRenderer("data"));
  } finally {
    env.dispose();
  }
});

test("CanvasSDK view panel layout parity and OutputViewerDialog copy/cancel/backdrop lifecycle", () => {
  const env = createStudioEnvironment();
  try {
    const dialogEl = makeDialogShell(env);
    const store = new GraphStore();
    store.setSchemas([
      {
        type_name: "Source",
        description: "",
        is_async: false,
        view_kind: null,
        view_input_port: null,
        inputs: [],
        outputs: [{ name: "output_md", label: "md", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null }],
      },
      {
        type_name: "MdNode",
        description: "",
        is_async: false,
        view_kind: "markdown",
        view_input_port: "input_data",
        inputs: [{ name: "input_data", label: "data", direction: "input", type_kind: "str", type_label: "str", required: true, has_default: false, default: null }],
        outputs: [{ name: "output_data", label: "data", direction: "output", type_kind: "str", type_label: "str", required: true, has_default: false, default: null }],
      },
      {
        type_name: "Downstream",
        description: "",
        is_async: false,
        view_kind: null,
        view_input_port: null,
        inputs: [{ name: "input_txt", label: "txt", direction: "input", type_kind: "str", type_label: "str", required: true, has_default: false, default: null }],
        outputs: [],
      },
    ]);

    const notifications = [];
    const viewport = new ViewportController(env.stageEl, env.worldEl);
    const viewer = new OutputViewerDialog({
      dialogEl,
      store,
      onNotify: (m) => notifications.push(m),
    });
    const canvasSDK = new CanvasSDK({
      stageEl: env.stageEl,
      nodeLayerEl: env.nodeLayerEl,
      wireEdgesEl: env.wireEdgesEl,
      wirePreviewEl: env.wirePreviewEl,
      store,
      viewport,
      onNotify: (m) => notifications.push(m),
      onOpenOutputViewer: (id) => viewer.openNode(id),
    });

    const n1 = store.addNode("Source", 60, 100);
    const n2 = store.addNode("MdNode", 380, 100);
    const n3 = store.addNode("Downstream", 720, 100);
    const e1 = store.addEdge(n1.id, "output_md", n2.id, "input_data").edge;
    const e2 = store.addEdge(n2.id, "output_data", n3.id, "input_txt").edge;
    env.flushAllRaf();

    const baseHeight = canvasSDK.getNodeBounds(n2.id).height;
    store.setNodeStatus(n2.id, "done", { durationMs: 4 });
    store.setNodeViewData(n2.id, {
      kind: "markdown",
      port: "input_data",
      payload: { python_type: "str", length: 14, data: "# Hello\nWorld", truncated: false },
    });
    env.flushAllRaf();

    assert.ok(canvasSDK.getNodeBounds(n2.id).height > baseHeight);
    const mdNodeEl = canvasSDK.nodeEls.get(n2.id);
    assert.equal(mdNodeEl.querySelector(".mf-node-output").classList.contains("hidden"), false);
    assert.equal(mdNodeEl.querySelector(".mf-view-badge").textContent, "MARKDOWN");

    // Edges connected to MdNode stay aligned after output panel opens
    const pts2 = parseSvgBezierEndpoints(canvasSDK.edgeEls.get(e2.id).visible.getAttribute("d"));
    const sockOut = mdNodeEl.querySelector('.mf-socket[data-direction="output"]');
    const sr = sockOut.getBoundingClientRect();
    const stageRect = env.getStageRectValues();
    const sx = stageRect.left + viewport.x + pts2.x1 * viewport.scale;
    const sy = stageRect.top + viewport.y + pts2.y1 * viewport.scale;
    assert.ok(Math.abs(sx - (sr.left + sr.width / 2)) < 0.5);
    assert.ok(Math.abs(sy - (sr.top + sr.height / 2)) < 0.5);

    // Inline copy button notifies cleanly
    mdNodeEl.querySelector(".mf-view-btn.copy").click();
    assert.equal(notifications[notifications.length - 1], "Copied output to clipboard");

    // Expand button opens full modal viewer, toggles Rendered/Raw, copies, and closes via backdrop & cancel
    mdNodeEl.querySelector(".mf-view-btn.expand").click();
    assert.equal(dialogEl.open, true);
    assert.equal(findAllByTag(env.document.getElementById("ov-body"), "h1").length, 1);

    dialogEl.querySelector("#ov-btn-copy").click();
    assert.equal(notifications[notifications.length - 1], "Copied output to clipboard");

    const ovBody = env.document.getElementById("ov-body");
    ovBody.scrollTop = 180;
    ovBody.scrollLeft = 45;
    dialogEl.querySelector('[data-ov-mode="raw"]').click();
    assert.ok(ovBody.querySelector(".mf-raw-lines"));
    assert.equal(ovBody.scrollTop, 0);
    assert.equal(ovBody.scrollLeft, 0);

    // Backdrop click closes dialog
    dialogEl.dispatchEvent(createEvent("click", { target: dialogEl }));
    assert.equal(dialogEl.open, false);

    // Re-open and verify cancel event clears internal state
    mdNodeEl.querySelector(".mf-view-btn.expand").click();
    assert.equal(dialogEl.open, true);
    dialogEl.dispatchEvent(createEvent("cancel"));
    assert.equal(viewer._nodeId, null);
    dialogEl.close();

    // Clearing viewData collapses panel and restores base height
    store.setNodeViewData(n2.id, null);
    env.flushAllRaf();
    assert.equal(canvasSDK.getNodeBounds(n2.id).height, baseHeight);
    assert.equal(mdNodeEl.querySelector(".mf-node-output").classList.contains("hidden"), true);

    // Re-populate then resetRunStatuses() clears cleanly too
    store.setNodeViewData(n2.id, {
      kind: "markdown",
      port: "input_data",
      payload: { python_type: "str", length: 5, data: "again", truncated: false },
    });
    env.flushAllRaf();
    assert.ok(canvasSDK.getNodeBounds(n2.id).height > baseHeight);
    store.resetRunStatuses();
    env.flushAllRaf();
    assert.equal(canvasSDK.getNodeBounds(n2.id).height, baseHeight);
    assert.ok(e1);
  } finally {
    env.dispose();
  }
});

test("HtmlRenderer: sanitized iframe preview, inline/modal HTML syntax highlighting, CSS/JS sub-tokens, & caps", () => {
  const env = createStudioEnvironment();
  try {
    const htmlR = new HtmlRenderer();
    const host = env.document.createElement("div");

    assert.ok(getRenderer("html") instanceof HtmlRenderer);
    assert.equal(htmlR.getBadge({}), "HTML");
    assert.equal(htmlR.supportsRawToggle(), true);
    assert.deepEqual(htmlR.getModeLabels(), { rendered: "Preview", raw: "HTML" });

    // Empty / whitespace / NoneType states
    htmlR.render(host, { python_type: "str", data: "   " }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));
    assert.equal(htmlR.getSummary({ python_type: "str", data: "  " }), "0 chars");
    htmlR.render(host, { python_type: "NoneType", data: null }, { mode: "inline" });
    assert.ok(host.querySelector(".mf-view-empty"));

    const sampleHtml = [
      "<!DOCTYPE html>",
      '<html lang="en">',
      "  <head>",
      "    <title>Demo &amp; Title</title>",
      "    <style>",
      "      /* <div> inside css comment */",
      "      @media screen { body { color: #336699; margin: 12px; } }",
      "    </style>",
      "  </head>",
      "  <body>",
      "    <!--",
      "      multi-line comment",
      '      <span class="ignored">fake</span>',
      "    -->",
      '    <h1 class="hero" data-active>Hello &amp; &#39;World&#39;</h1>',
      '    <a href="https://example.com" title="1 > 0" onclick="alert(1)">Safe Link</a>',
      '    <a href="javascript:alert(1)">Bad JS</a>',
      '    <a href="java&#x09;script:alert(2)">Obfuscated JS</a>',
      '    <img src="pic.png" onerror="evil()" />',
      '    <iframe srcdoc="<script>alert(3)</script>"></iframe>',
      '    <meta http-equiv="refresh" content="0;url=https://evil.test">',
      "    <textarea><b>literal</b> &lt;tag&gt;</textarea>",
      '    <script>const ok = 1 < 2 ? "yes" : `no`;</script>',
      "    <p>5 < 10 &amp; ready</p>",
      "  </body>",
      "</html>",
    ].join("\n");

    const payload = { python_type: "str", length: sampleHtml.length, data: sampleHtml, truncated: true };
    assert.match(htmlR.getSummary(payload), /\d+ chars · \d+ tags/);
    assert.equal(htmlR.getCopyText(payload), sampleHtml);

    // 1. Rendered mode creates sandboxed iframe with sanitized srcdoc (zero script DOM in host)
    htmlR.render(host, payload, { mode: "inline", raw: false });
    assert.equal(findAllByTag(host, "script").length, 0);
    const frame = host.querySelector("iframe.mf-html-frame");
    assert.ok(frame, "Expected .mf-html-frame iframe");
    assert.equal(frame.getAttribute("sandbox"), "");
    assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");

    const srcdoc = frame.getAttribute("srcdoc") || "";
    assert.ok(srcdoc.includes("<h1 class=\"hero\" data-active>"));
    assert.ok(srcdoc.includes('href="https://example.com"'));
    assert.ok(srcdoc.includes('title="1 > 0"'));
    assert.ok(srcdoc.includes("<style>"));
    assert.ok(!srcdoc.includes("<script"), "Script tag must be stripped from preview srcdoc");
    assert.ok(!srcdoc.includes("onclick"), "onclick must be stripped even after '>' in title attr");
    assert.ok(!srcdoc.includes("onerror"), "onerror must be stripped");
    assert.ok(!srcdoc.includes("javascript:"), "javascript: URI must be stripped");
    assert.ok(!srcdoc.includes("java&#x09;script:"), "Entity-obfuscated javascript: URI must be stripped");
    assert.ok(!srcdoc.includes("http-equiv=\"refresh\""), "meta refresh must be stripped");
    assert.ok(!srcdoc.includes("srcdoc=\"<script"), "nested iframe srcdoc must be stripped");
    assert.ok(host.querySelector(".mf-view-trunc-note"));

    // Sanitizer also strips unclosed <script>, <object>, <embed>, <base>
    const sanitizedEdge = sanitizeHtmlForPreview(
      '<base href="https://evil.com"><object data="x"></object><embed src="y"><p>ok</p><script>alert(1)'
    );
    assert.equal(sanitizedEdge, "<p>ok</p>");
    assert.ok(buildHtmlPreviewDocument("<p>hi</p>").includes(":where(html,body)"));

    // 2. Raw / HTML source mode produces line-numbered syntax-highlighted HTML
    htmlR.render(host, payload, { mode: "inline", raw: true });
    assert.ok(host.querySelector(".mf-raw-lines"));
    assert.ok(host.querySelector(".mf-tok-doctype"));
    assert.ok(host.querySelector(".mf-tok-tag"));
    assert.ok(host.querySelector(".mf-tok-attr"));
    assert.ok(host.querySelector(".mf-tok-str"));
    assert.ok(host.querySelector(".mf-tok-comment"));
    assert.ok(host.querySelector(".mf-tok-entity"));
    assert.ok(host.querySelector(".mf-tok-keyword"));
    assert.ok(host.querySelector(".mf-tok-num"));
    assert.ok(host.querySelector(".mf-tok-punct"));

    // Verify stateful tokenizer keeps multi-line comment, CSS <style>, JS <script>, and <textarea> accurate
    const tokenLines = tokenizeHtmlLines(sampleHtml);
    // Line 6 (idx 5): CSS comment inside <style> should NOT emit html tag tokens
    assert.ok(tokenLines[5].some((t) => t.type === "comment" && t.text.includes("<div>")));
    assert.ok(!tokenLines[5].some((t) => t.type === "tag"));
    // Line 13 (idx 12): inside multi-line HTML comment, <span class="ignored"> stays comment
    assert.ok(tokenLines[12].every((t) => t.type === "comment" || t.type === "text"));
    // Line 22 (idx 21): <textarea><b>literal</b> keeps <b> as text, &lt; as entity
    assert.ok(tokenLines[21].some((t) => t.type === "text" && t.text.includes("<b>literal</b>")));
    assert.ok(tokenLines[21].some((t) => t.type === "entity" && t.text === "&lt;"));
    // Line 23 (idx 22): <script>const ok = 1 < 2 ... highlights JS keyword & num without breaking on '<'
    assert.ok(tokenLines[22].some((t) => t.type === "keyword" && t.text === "const"));
    assert.ok(tokenLines[22].some((t) => t.type === "num" && t.text === "1"));

    // 3. Inline 120-line cap vs modal full lines
    const manyHtmlLines = Array.from({ length: 140 }, (_, i) => `<p data-i="${i}">Row ${i}</p>`).join("\n");
    const bigHtmlPayload = { python_type: "str", data: manyHtmlLines };
    htmlR.render(host, bigHtmlPayload, { mode: "inline", raw: true });
    assert.equal(host.querySelectorAll(".mf-raw-line").length, 120);
    assert.match(host.querySelector(".mf-view-trunc-note").textContent, /Showing 120 of 140 lines/);

    htmlR.render(host, bigHtmlPayload, { mode: "modal", raw: true });
    assert.equal(host.querySelectorAll(".mf-raw-line").length, 140);
  } finally {
    env.dispose();
  }
});

test("CanvasSDK inline raw toggle and OutputViewerDialog integration for HTMLView", () => {
  const env = createStudioEnvironment();
  try {
    const dialogEl = makeDialogShell(env);
    const store = new GraphStore();
    store.setSchemas([
      {
        type_name: "HtmlViewerNode",
        description: "Renders HTML",
        is_async: false,
        view_kind: "html",
        view_input_port: "input_html",
        inputs: [{ name: "input_html", label: "html", direction: "input", type_kind: "str", type_label: "str", required: true, has_default: false, default: null }],
        outputs: [],
      },
    ]);

    const viewport = new ViewportController(env.stageEl, env.worldEl);
    const viewer = new OutputViewerDialog({ dialogEl, store });
    const canvasSDK = new CanvasSDK({
      stageEl: env.stageEl,
      nodeLayerEl: env.nodeLayerEl,
      wireEdgesEl: env.wireEdgesEl,
      wirePreviewEl: env.wirePreviewEl,
      store,
      viewport,
      onOpenOutputViewer: (id) => viewer.openNode(id),
    });

    const node = store.addNode("HtmlViewerNode", 120, 120);
    store.setNodeStatus(node.id, "done", { durationMs: 3 });
    store.setNodeViewData(node.id, {
      kind: "html",
      port: "input_html",
      payload: {
        python_type: "str",
        length: 34,
        data: '<h1 class="t">Hello</h1><p>Hi</p>',
        truncated: false,
      },
    });
    env.flushAllRaf();

    const nodeEl = canvasSDK.nodeEls.get(node.id);
    const toggleBtn = nodeEl.querySelector(".mf-view-btn.toggle-raw");
    assert.equal(toggleBtn.classList.contains("hidden"), false);
    assert.equal(toggleBtn.classList.contains("active"), false);
    assert.ok(nodeEl.querySelector("iframe.mf-html-frame"), "Defaults to rendered preview iframe");

    // Click inline </> button -> flips to syntax-highlighted HTML on card
    toggleBtn.click();
    assert.equal(node.viewRaw, true);
    assert.equal(toggleBtn.classList.contains("active"), true);
    assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");
    assert.ok(nodeEl.querySelector(".mf-raw-lines"));
    assert.ok(nodeEl.querySelector(".mf-tok-tag"));
    assert.ok(nodeEl.querySelector(".mf-tok-attr"));

    // Expanding opens OutputViewerDialog already synced to HTML source mode with Preview/HTML labels
    nodeEl.querySelector(".mf-view-btn.expand").click();
    assert.equal(dialogEl.open, true);
    assert.equal(dialogEl.querySelector('[data-ov-mode="rendered"]').textContent, "Preview");
    assert.equal(dialogEl.querySelector('[data-ov-mode="raw"]').textContent, "HTML");
    assert.ok(env.document.getElementById("ov-body").querySelector(".mf-tok-tag"));

    // Switch modal back to Preview
    dialogEl.querySelector('[data-ov-mode="rendered"]').click();
    assert.ok(env.document.getElementById("ov-body").querySelector("iframe.mf-html-frame"));
    dialogEl.querySelector("#ov-btn-close").click();

    // Toggle inline back to Preview
    toggleBtn.click();
    assert.equal(node.viewRaw, false);
    assert.ok(nodeEl.querySelector("iframe.mf-html-frame"));
  } finally {
    env.dispose();
  }
});

test("copyTextSafe handles clipboard rejection cleanly across MarkdownRenderer and OutputViewerDialog", async () => {
  const { createStudioEnvironment } = await import("./dom_harness.mjs");

  const env = createStudioEnvironment();
  const prevClipboardDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");

  try {
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () => Promise.reject(new Error("permission denied")),
      },
    });

    const host = env.document.createElement("div");
    const md = new MarkdownRenderer();
    md.render(host, { python_type: "str", data: "```py\nx = 1\n```" });
    const btn = host.querySelector(".mf-md-codecopy");
    btn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(btn.textContent, "Failed");

    const store = new GraphStore();
    store.setSchemas([
      {
        type_name: "Md",
        description: "",
        is_async: false,
        view_kind: "markdown",
        view_input_port: "input_data",
        inputs: [{ name: "input_data", label: "data", direction: "input", type_kind: "str", type_label: "str", required: true, has_default: false, default: null }],
        outputs: [],
      },
    ]);
    const n = store.addNode("Md", 0, 0);
    store.setNodeViewData(n.id, { kind: "markdown", payload: { python_type: "str", data: "# Hi" } });

    const dialogEl = makeDialogShell(env);
    const notices = [];
    const viewer = new OutputViewerDialog({
      dialogEl,
      store,
      onNotify: (msg, kind) => notices.push({ msg, kind }),
    });
    viewer.openNode(n.id);
    dialogEl.querySelector("#ov-btn-copy").click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(notices[notices.length - 1], { msg: "Clipboard copy failed", kind: "error" });
  } finally {
    if (prevClipboardDesc) {
      Object.defineProperty(globalThis.navigator, "clipboard", prevClipboardDesc);
    } else {
      delete globalThis.navigator.clipboard;
    }
    env.dispose();
  }
});
