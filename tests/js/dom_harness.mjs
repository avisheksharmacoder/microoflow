/**
 * Deterministic DOM + CSS layout + Canvas2D + Event harness for testing
 * Microoflow's vanilla ESM SDK modules (ViewportController, CanvasSDK, MiniMap, NodeMenu)
 * natively under Node.js (`node --test`).
 */

function toKebab(camel) {
  return camel.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function toCamel(kebab) {
  return kebab.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function parseTransformTranslate3dScale(transformStr) {
  const tr = /translate3d\(\s*([-\d.]+)px\s*,\s*([-\d.]+)px/.exec(transformStr || "");
  const sc = /scale\(\s*([-\d.]+)\s*\)/.exec(transformStr || "");
  return {
    x: tr ? Number(tr[1]) : 0,
    y: tr ? Number(tr[2]) : 0,
    scale: sc ? Number(sc[1]) : 1,
  };
}

class MockClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }

  _syncFromString(str) {
    this._set.clear();
    for (const part of String(str || "").trim().split(/\s+/)) {
      if (part) this._set.add(part);
    }
  }

  _syncAttr() {
    this._el._attrs.set("class", Array.from(this._set).join(" "));
  }

  add(...names) {
    for (const n of names) {
      if (n) this._set.add(n);
    }
    this._syncAttr();
  }

  remove(...names) {
    for (const n of names) {
      this._set.delete(n);
    }
    this._syncAttr();
  }

  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        this._syncAttr();
        return false;
      }
      this._set.add(name);
      this._syncAttr();
      return true;
    }
    if (force) {
      this._set.add(name);
      this._syncAttr();
      return true;
    }
    this._set.delete(name);
    this._syncAttr();
    return false;
  }

  contains(name) {
    return this._set.has(name);
  }
}

function matchesSimpleSelector(el, selector) {
  let s = selector.trim();
  if (!s) return false;

  // Support :not([type="checkbox"])
  const notMatches = [];
  s = s.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    notMatches.push(inner.trim());
    return "";
  });

  for (const neg of notMatches) {
    if (matchesSimpleSelector(el, neg)) return false;
  }

  // Extract attribute selectors [name="val"] or [name]
  const attrPreds = [];
  s = s.replace(/\[([^\]]+)\]/g, (_, body) => {
    const eqIdx = body.indexOf("=");
    if (eqIdx === -1) {
      attrPreds.push({ name: body.trim(), hasVal: false, val: null });
    } else {
      const name = body.slice(0, eqIdx).trim();
      let val = body.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      attrPreds.push({ name, hasVal: true, val });
    }
    return "";
  });

  // Extract #id and .class tokens and optional leading tag
  let rest = s;
  const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  const tokenRe = /([.#])([a-zA-Z0-9_-]+)/g;
  let m;
  while ((m = tokenRe.exec(rest)) !== null) {
    const kind = m[1];
    const name = m[2];
    if (kind === "#") {
      if (el.id !== name) return false;
    } else if (kind === ".") {
      if (!el.classList.contains(name)) return false;
    }
  }

  for (const pred of attrPreds) {
    const actual = el.getAttribute(pred.name);
    if (pred.hasVal) {
      if (actual !== pred.val) return false;
    } else if (actual === null) {
      return false;
    }
  }

  return true;
}

function matchesSelectorList(el, selectorList) {
  return selectorList
    .split(",")
    .map((part) => part.trim())
    .some((single) => {
      const parts = single.split(/\s+/).filter(Boolean);
      if (parts.length === 0) return false;
      if (parts.length === 1) return matchesSimpleSelector(el, parts[0]);
      // Descendant chain right-to-left
      if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchesSimpleSelector(cur, parts[i])) {
          cur = cur.parentNode;
        }
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    });
}

function parseHtmlFragment(html, ownerDocument) {
  const rootNodes = [];
  const stack = [{ children: rootNodes }];
  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let lastIndex = 0;
  let match;

  while ((match = tokenRe.exec(html)) !== null) {
    const textChunk = html.slice(lastIndex, match.index);
    if (textChunk && stack.length > 1) {
      const top = stack[stack.length - 1];
      top._textContent = (top._textContent || "") + textChunk;
    }
    lastIndex = tokenRe.lastIndex;

    const fullTag = match[0];
    const tag = match[1];
    const attrStr = match[2];
    const isClosing = fullTag.startsWith("</");
    const isSelfClosing = fullTag.endsWith("/>") || ["input", "br", "hr"].includes(tag.toLowerCase());

    if (isClosing) {
      if (stack.length > 1) stack.pop();
      continue;
    }

    const child = ownerDocument.createElement(tag);
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      const name = am[1];
      if (name === "/") continue;
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      child.setAttribute(name, val);
    }

    const parent = stack[stack.length - 1];
    if (parent instanceof MockElement) {
      parent.appendChild(child);
    } else {
      parent.children.push(child);
    }

    if (!isSelfClosing) {
      stack.push(child);
    }
  }

  return rootNodes;
}

class MockCanvas2DContext {
  constructor() {
    this.fillStyle = "#000000";
    this.strokeStyle = "#000000";
    this.lineWidth = 1;
    this.ops = [];
  }

  clearRect(x, y, w, h) {
    this.ops.push({ op: "clearRect", x, y, w, h });
  }

  fillRect(x, y, w, h) {
    this.ops.push({ op: "fillRect", x, y, w, h, fillStyle: this.fillStyle });
  }

  strokeRect(x, y, w, h) {
    this.ops.push({ op: "strokeRect", x, y, w, h, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
  }

  beginPath() {
    this.ops.push({ op: "beginPath" });
  }

  moveTo(x, y) {
    this.ops.push({ op: "moveTo", x, y });
  }

  arcTo(x1, y1, x2, y2, r) {
    this.ops.push({ op: "arcTo", x1, y1, x2, y2, r });
  }

  closePath() {
    this.ops.push({ op: "closePath" });
  }

  fill() {
    this.ops.push({ op: "fill", fillStyle: this.fillStyle });
  }

  stroke() {
    this.ops.push({ op: "stroke", strokeStyle: this.strokeStyle });
  }
}

class MockDocumentFragment {
  constructor(ownerDocument) {
    this.nodeType = 11;
    this.tagName = "#DOCUMENT-FRAGMENT";
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
  }

  get childNodes() {
    return this.children;
  }

  hasChildNodes() {
    return this.children.length > 0;
  }

  appendChild(child) {
    if (!child) return child;
    if (child.nodeType === 11) {
      const moving = child.children.splice(0, child.children.length);
      for (const item of moving) {
        this.appendChild(item);
      }
      return child;
    }
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx !== -1) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }
}

export class MockElement {
  constructor(tagName, ownerDocument, ns = null) {
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this._attrs = new Map();
    this._listeners = new Map();
    this.classList = new MockClassList(this);
    this.style = {};
    this._textContent = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.required = false;
    this.type = "";
    this.step = "";
    this.placeholder = "";
    this.title = "";
    this.rows = 0;
    this.width = 196;
    this.height = 128;
    this.open = false;
    this.scrollTop = 0;
    this._scrollHeight = null;
    this._clientHeight = null;
    this._canvas2d = null;

    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => {
          if (typeof prop !== "string") return undefined;
          return this._attrs.get(`data-${toKebab(prop)}`);
        },
        set: (_, prop, val) => {
          if (typeof prop !== "string") return false;
          this.setAttribute(`data-${toKebab(prop)}`, String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          if (typeof prop !== "string") return false;
          this._attrs.delete(`data-${toKebab(prop)}`);
          return true;
        },
      }
    );
  }

  get id() {
    return this._attrs.get("id") || "";
  }

  set id(v) {
    this.setAttribute("id", String(v));
  }

  get className() {
    return this._attrs.get("class") || "";
  }

  set className(v) {
    this.setAttribute("class", String(v));
  }

  get htmlFor() {
    return this._attrs.get("for") || "";
  }

  set htmlFor(v) {
    this.setAttribute("for", String(v));
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }

  set textContent(v) {
    this.children = [];
    this._textContent = v === null || v === undefined ? "" : String(v);
  }

  get innerHTML() {
    return this._textContent;
  }

  set innerHTML(html) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = "";
    if (!html) return;
    const parsed = parseHtmlFragment(String(html), this.ownerDocument);
    for (const node of parsed) {
      this.appendChild(node);
    }
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  setAttribute(name, val) {
    const strVal = String(val);
    const oldVal = this._attrs.get(name) ?? null;
    this._attrs.set(name, strVal);
    if (name === "class") {
      this.classList._syncFromString(strVal);
    } else if (name === "type") {
      this.type = strVal;
    } else if (name === "value") {
      this.value = strVal;
    } else if (name === "title") {
      this.title = strVal;
    } else if (name === "width") {
      this.width = Number(strVal) || this.width;
    } else if (name === "height") {
      this.height = Number(strVal) || this.height;
    }
    this.ownerDocument._notifyMutation(this, name, oldVal);
  }

  getAttribute(name) {
    if (name === "class") {
      const cls = this._attrs.get("class");
      return cls === undefined ? null : cls;
    }
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  get childNodes() {
    return this.children;
  }

  hasChildNodes() {
    return this.children.length > 0;
  }

  appendChild(child) {
    if (!child) return child;
    const env = this.ownerDocument?._env;
    if (child.nodeType === 11) {
      if (env) {
        env.metrics.fragmentFlushCalls++;
        if (this === env.nodeLayerEl) env.metrics.nodeLayerAppends++;
        if (this === env.wireEdgesEl) env.metrics.wireEdgesAppends++;
      }
      const moving = child.children.splice(0, child.children.length);
      for (const item of moving) {
        item.parentNode = this;
        this.children.push(item);
      }
      return child;
    }
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx !== -1) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    if (env) {
      if (this === env.nodeLayerEl) env.metrics.nodeLayerAppends++;
      if (this === env.wireEdgesEl) env.metrics.wireEdgesAppends++;
    }
    return child;
  }

  append(...nodes) {
    for (const n of nodes) this.appendChild(n);
  }

  replaceChildren(...nodes) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this._textContent = "";
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx !== -1) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  querySelector(selector) {
    this.ownerDocument._env.metrics.querySelectorCalls++;
    return this._findFirst(selector);
  }

  querySelectorAll(selector) {
    this.ownerDocument._env.metrics.querySelectorAllCalls++;
    const out = [];
    this._collectMatches(selector, out);
    return out;
  }

  _findFirst(selector) {
    for (const child of this.children) {
      if (matchesSelectorList(child, selector)) return child;
      const nested = child._findFirst(selector);
      if (nested) return nested;
    }
    return null;
  }

  _collectMatches(selector, out) {
    for (const child of this.children) {
      if (matchesSelectorList(child, selector)) out.push(child);
      child._collectMatches(selector, out);
    }
  }

  closest(selector) {
    let cur = this;
    while (cur && cur instanceof MockElement) {
      if (matchesSelectorList(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  dispatchEvent(evt) {
    evt.target = evt.target || this;
    let cur = this;
    while (cur) {
      evt.currentTarget = cur;
      const set = cur._listeners?.get(evt.type);
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
      }
      if (evt._stopped) break;
      if (cur === this.ownerDocument) {
        cur = this.ownerDocument.defaultView;
      } else if (cur === this.ownerDocument.defaultView) {
        cur = null;
      } else {
        cur = cur.parentNode || (evt.bubbles ? this.ownerDocument : null);
      }
    }
    return !evt.defaultPrevented;
  }

  setPointerCapture() {}
  releasePointerCapture() {}

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(createEvent("click", { button: 0, bubbles: true }));
  }

  getContext(kind) {
    if (kind === "2d") {
      if (!this._canvas2d) this._canvas2d = new MockCanvas2DContext();
      return this._canvas2d;
    }
    return null;
  }

  get offsetWidth() {
    this.ownerDocument._env.metrics.offsetSizeCalls++;
    return this.ownerDocument._env.measureLocalBox(this).width;
  }

  get offsetHeight() {
    this.ownerDocument._env.metrics.offsetSizeCalls++;
    return this.ownerDocument._env.measureLocalBox(this).height;
  }

  get clientWidth() {
    return this.ownerDocument._env.measureLocalBox(this).width;
  }

  get clientHeight() {
    if (this._clientHeight !== null) return this._clientHeight;
    return this.ownerDocument._env.measureLocalBox(this).height;
  }

  set clientHeight(v) {
    this._clientHeight = Number(v);
  }

  get scrollHeight() {
    if (this._scrollHeight !== null) return this._scrollHeight;
    return this.clientHeight;
  }

  set scrollHeight(v) {
    this._scrollHeight = Number(v);
  }

  getBoundingClientRect() {
    this.ownerDocument._env.metrics.getBoundingClientRectCalls++;
    return this.ownerDocument._env.computeClientRect(this);
  }
}

export function createEvent(type, props = {}) {
  const evt = {
    type,
    bubbles: props.bubbles !== undefined ? props.bubbles : true,
    cancelable: true,
    defaultPrevented: false,
    _stopped: false,
    target: props.target || null,
    currentTarget: null,
    button: props.button ?? 0,
    clientX: props.clientX ?? 0,
    clientY: props.clientY ?? 0,
    deltaY: props.deltaY ?? 0,
    pointerId: props.pointerId ?? 1,
    key: props.key ?? "",
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this._stopped = true;
    },
    ...props,
  };
  return evt;
}

export function parseSvgBezierEndpoints(d) {
  const m = /^M\s+([-\d.]+)\s+([-\d.]+)\s+C\s+[-\d.]+\s+[-\d.]+,\s+[-\d.]+\s+[-\d.]+,\s+([-\d.]+)\s+([-\d.]+)$/.exec(
    (d || "").trim()
  );
  if (!m) return null;
  return {
    x1: Number(m[1]),
    y1: Number(m[2]),
    x2: Number(m[3]),
    y2: Number(m[4]),
  };
}

export function createStudioEnvironment({ stageRect: initialStageRect } = {}) {
  const metrics = {
    getBoundingClientRectCalls: 0,
    querySelectorCalls: 0,
    querySelectorAllCalls: 0,
    getComputedStyleCalls: 0,
    offsetSizeCalls: 0,
    measureNodeMetricsCalls: 0,
    nodeLayerAppends: 0,
    wireEdgesAppends: 0,
    fragmentFlushCalls: 0,
    rafScheduleCalls: 0,
    rafCancelCalls: 0,
    backgroundSizeWrites: 0,
    reset() {
      this.getBoundingClientRectCalls = 0;
      this.querySelectorCalls = 0;
      this.querySelectorAllCalls = 0;
      this.getComputedStyleCalls = 0;
      this.offsetSizeCalls = 0;
      this.measureNodeMetricsCalls = 0;
      this.nodeLayerAppends = 0;
      this.wireEdgesAppends = 0;
      this.fragmentFlushCalls = 0;
      this.rafScheduleCalls = 0;
      this.rafCancelCalls = 0;
      this.backgroundSizeWrites = 0;
    },
  };

  let stageRect = {
    left: 264,
    top: 0,
    width: 1016,
    height: 800,
    ...(initialStageRect || {}),
  };

  let nextRafId = 1;
  const rafQueue = new Map();
  const resizeObservers = new Set();
  const mutationObservers = new Set();

  const docListeners = new Map();
  const winListeners = new Map();

  const document = {
    activeElement: null,
    defaultView: null,
    _env: null,
    documentElement: null,
    body: null,
    createElement(tag) {
      return new MockElement(tag, document);
    },
    createElementNS(ns, tag) {
      return new MockElement(tag, document, ns);
    },
    createDocumentFragment() {
      return new MockDocumentFragment(document);
    },
    getElementById(id) {
      return document.documentElement.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return document.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return document.documentElement.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = docListeners.get(evt.type);
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
      }
      if (!evt._stopped) window.dispatchEvent(evt);
    },
    _notifyMutation(target, attributeName, oldValue) {
      for (const obs of mutationObservers) {
        if (obs._target !== target) continue;
        if (obs._filter && !obs._filter.includes(attributeName)) continue;
        obs._records.push({ type: "attributes", target, attributeName, oldValue });
        if (!obs._scheduled) {
          obs._scheduled = true;
          Promise.resolve().then(() => {
            obs._scheduled = false;
            const batch = obs._records.splice(0, obs._records.length);
            if (batch.length > 0) obs._cb(batch, obs);
          });
        }
      }
    },
  };

  const window = {
    _listeners: winListeners,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      evt.currentTarget = window;
      const set = winListeners.get(evt.type);
      if (set) {
        for (const fn of Array.from(set)) fn(evt);
      }
    },
  };
  document.defaultView = window;

  const htmlEl = new MockElement("html", document);
  htmlEl.setAttribute("data-theme", "dark");
  htmlEl.setAttribute("data-font", "sans");
  const bodyEl = new MockElement("body", document);
  htmlEl.appendChild(bodyEl);
  document.documentElement = htmlEl;
  document.body = bodyEl;

  // Build Studio DOM stage structure
  const stageEl = document.createElement("main");
  stageEl.id = "canvas-stage";
  stageEl.className = "canvas-stage";
  let stageBgSize = "";
  Object.defineProperty(stageEl.style, "backgroundSize", {
    get() {
      return stageBgSize;
    },
    set(val) {
      metrics.backgroundSizeWrites++;
      stageBgSize = String(val);
    },
    enumerable: true,
    configurable: true,
  });

  const worldEl = document.createElement("div");
  worldEl.id = "canvas-world";
  worldEl.className = "canvas-world";

  const wireLayerEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  wireLayerEl.id = "wire-layer";
  const wireEdgesEl = document.createElementNS("http://www.w3.org/2000/svg", "g");
  wireEdgesEl.id = "wire-edges";
  const wirePreviewEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
  wirePreviewEl.id = "wire-preview";
  wirePreviewEl.classList.add("wire-preview", "hidden");
  wireLayerEl.append(wireEdgesEl, wirePreviewEl);

  const nodeLayerEl = document.createElement("div");
  nodeLayerEl.id = "node-layer";
  worldEl.append(wireLayerEl, nodeLayerEl);

  const minimapCanvas = document.createElement("canvas");
  minimapCanvas.id = "minimap-canvas";
  minimapCanvas.width = 196;
  minimapCanvas.height = 128;

  // Node Settings Dialog shell
  const nodeSettingsDialog = document.createElement("dialog");
  nodeSettingsDialog.id = "node-settings-dialog";
  nodeSettingsDialog.innerHTML = `
    <form id="node-settings-form">
      <span id="node-settings-title"></span>
      <button type="button" id="btn-ns-close"></button>
      <div id="node-settings-desc"></div>
      <div id="node-settings-note"></div>
      <div id="node-settings-fields"></div>
      <div id="node-settings-error" class="hidden"></div>
      <button type="button" id="btn-ns-reset"></button>
      <button type="button" id="btn-ns-cancel"></button>
      <button type="submit" id="btn-ns-apply"></button>
    </form>
  `;

  stageEl.append(worldEl, minimapCanvas);
  bodyEl.append(stageEl, nodeSettingsDialog);

  function measureNodeMetrics(nodeEl) {
    metrics.measureNodeMetricsCalls++;
    const font = htmlEl.getAttribute("data-font") || "sans";
    const headerH = font === "mono" ? 44 : 42;
    const rowUnwiredH = font === "mono" ? 48 : 44;
    const rowWiredH = 22;
    const rowOutH = 26;
    const gap = 10;
    const bodyPadTop = 12;
    const bodyPadBottom = 14;
    const nodeWidth = 256;

    const inCol = nodeEl._findFirst(".mf-ports-in");
    const outCol = nodeEl._findFirst(".mf-ports-out");
    const inRows = inCol ? inCol.children : [];
    const outRows = outCol ? outCol.children : [];

    const socketOffsets = new Map();
    let inY = headerH + bodyPadTop;
    for (let i = 0; i < inRows.length; i++) {
      const row = inRows[i];
      const rh = row.classList.contains("wired") ? rowWiredH : rowUnwiredH;
      const sock = row._findFirst(".mf-socket");
      if (sock) {
        // left: -8px + half of 14px socket = -1px relative to node card border
        socketOffsets.set(sock, {
          dx: -1,
          dy: inY + rh / 2,
          size: 14,
        });
      }
      inY += rh + (i < inRows.length - 1 ? gap : 0);
    }

    let outY = headerH + bodyPadTop;
    for (let i = 0; i < outRows.length; i++) {
      const row = outRows[i];
      const sock = row._findFirst(".mf-socket");
      if (sock) {
        // right: -8px + half of 14px socket = nodeWidth + 1px
        socketOffsets.set(sock, {
          dx: nodeWidth + 1,
          dy: outY + rowOutH / 2,
          size: 14,
        });
      }
      outY += rowOutH + (i < outRows.length - 1 ? gap : 0);
    }

    const bodyBottom = Math.max(inY, outY, headerH + bodyPadTop) + bodyPadBottom;
    const outputEl = nodeEl._findFirst(".mf-node-output");
    const outputH = outputEl && !outputEl.classList.contains("hidden") ? 140 : 0;
    const errStrip = nodeEl._findFirst(".mf-node-error-strip");
    const errH = errStrip && !errStrip.classList.contains("hidden") ? 44 : 0;
    return {
      width: nodeWidth,
      height: bodyBottom + outputH + errH,
      socketOffsets,
    };
  }

  function measureLocalBox(el) {
    if (el === stageEl) {
      return { width: stageRect.width, height: stageRect.height };
    }
    if (el === minimapCanvas) {
      return { width: el.width, height: el.height };
    }
    if (el.classList.contains("mf-node")) {
      const m = measureNodeMetrics(el);
      return { width: m.width, height: m.height };
    }
    if (el.classList.contains("mf-node-menu")) {
      return { width: 120, height: 40 };
    }
    if (el.classList.contains("mf-wire-delete-btn")) {
      return { width: 30, height: 30 };
    }
    return { width: 100, height: 30 };
  }

  function computeClientRect(el) {
    if (el === stageEl) {
      return {
        left: stageRect.left,
        top: stageRect.top,
        width: stageRect.width,
        height: stageRect.height,
        right: stageRect.left + stageRect.width,
        bottom: stageRect.top + stageRect.height,
      };
    }
    if (el === minimapCanvas) {
      const left = stageRect.left + stageRect.width - 14 - 6 - minimapCanvas.width;
      const top = stageRect.top + stageRect.height - 14 - 6 - minimapCanvas.height;
      return {
        left,
        top,
        width: minimapCanvas.width,
        height: minimapCanvas.height,
        right: left + minimapCanvas.width,
        bottom: top + minimapCanvas.height,
      };
    }
    if (el.classList.contains("mf-wire-delete-btn")) {
      const pos = parseTransformTranslate3dScale(el.style.transform);
      const scaled = 30 * pos.scale;
      const offset = (30 - scaled) / 2;
      const left = stageRect.left + pos.x + offset;
      const top = stageRect.top + pos.y + offset;
      return { left, top, width: scaled, height: scaled, right: left + scaled, bottom: top + scaled };
    }
    const vp = parseTransformTranslate3dScale(worldEl.style.transform);
    const nodeEl = el.classList.contains("mf-node") ? el : el.closest(".mf-node");
    if (nodeEl) {
      const nPos = parseTransformTranslate3dScale(nodeEl.style.transform);
      const m = measureNodeMetrics(nodeEl);
      if (el === nodeEl) {
        const left = stageRect.left + vp.x + nPos.x * vp.scale;
        const top = stageRect.top + vp.y + nPos.y * vp.scale;
        const width = m.width * vp.scale;
        const height = m.height * vp.scale;
        return { left, top, width, height, right: left + width, bottom: top + height };
      }
      if (el.classList.contains("mf-socket")) {
        const off = m.socketOffsets.get(el) || { dx: 0, dy: 0, size: 14 };
        const half = (off.size * vp.scale) / 2;
        const cx = stageRect.left + vp.x + (nPos.x + off.dx) * vp.scale;
        const cy = stageRect.top + vp.y + (nPos.y + off.dy) * vp.scale;
        return {
          left: cx - half,
          top: cy - half,
          width: half * 2,
          height: half * 2,
          right: cx + half,
          bottom: cy + half,
        };
      }
    }
    return { left: 0, top: 0, width: 100, height: 30, right: 100, bottom: 30 };
  }

  const env = {
    document,
    window,
    stageEl,
    worldEl,
    wireEdgesEl,
    wirePreviewEl,
    nodeLayerEl,
    minimapCanvas,
    nodeSettingsDialog,
    metrics,
    measureLocalBox,
    computeClientRect,
    getStageRectValues() {
      return { ...stageRect };
    },
    setStageRect(next) {
      stageRect = { ...stageRect, ...next };
      for (const obs of resizeObservers) {
        if (obs._targets.has(stageEl)) {
          obs._cb([{ target: stageEl, contentRect: { ...stageRect } }], obs);
        }
      }
      window.dispatchEvent(createEvent("resize", { bubbles: false }));
    },
    flushRaf() {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(performance.now());
      }
      return entries.length;
    },
    flushAllRaf(maxTurns = 10) {
      let total = 0;
      for (let i = 0; i < maxTurns && rafQueue.size > 0; i++) {
        total += env.flushRaf();
      }
      return total;
    },
    pendingRafCount() {
      return rafQueue.size;
    },
    async flushMicrotasks() {
      await Promise.resolve();
      await Promise.resolve();
    },
  };

  document._env = env;

  class MockResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this._targets = new Set();
      resizeObservers.add(this);
    }
    observe(target) {
      this._targets.add(target);
    }
    unobserve(target) {
      this._targets.delete(target);
    }
    disconnect() {
      this._targets.clear();
      resizeObservers.delete(this);
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._target = null;
      this._filter = null;
      this._records = [];
      this._scheduled = false;
      mutationObservers.add(this);
    }
    observe(target, opts = {}) {
      this._target = target;
      this._filter = opts.attributeFilter || null;
    }
    disconnect() {
      this._target = null;
      mutationObservers.delete(this);
    }
  }

  const prevGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    CSS: globalThis.CSS,
    Event: globalThis.Event,
  };

  globalThis.document = document;
  globalThis.window = window;
  globalThis.requestAnimationFrame = (cb) => {
    metrics.rafScheduleCalls++;
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    metrics.rafCancelCalls++;
    rafQueue.delete(id);
  };
  globalThis.getComputedStyle = (el) => {
    metrics.getComputedStyleCalls++;
    const theme = (el === htmlEl ? htmlEl : document.documentElement).getAttribute("data-theme") || "dark";
    const vars =
      theme === "light"
        ? {
            "--bg-input": "#f7f9fc",
            "--border-strong": "#b7c3d8",
            "--accent": "#2f6bff",
            "--ok": "#12a169",
            "--err": "#e13954",
          }
        : {
            "--bg-input": "#11141d",
            "--border-strong": "#3c455e",
            "--accent": "#5b8cff",
            "--ok": "#2dd48f",
            "--err": "#ff5c72",
          };
    return {
      getPropertyValue(prop) {
        return vars[prop] || "";
      },
    };
  };
  globalThis.ResizeObserver = MockResizeObserver;
  globalThis.MutationObserver = MockMutationObserver;
  globalThis.CSS = {
    escape(str) {
      return String(str).replace(/([^\w-])/g, "\\$1");
    },
  };
  globalThis.Event = class MockDomEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = Boolean(opts.bubbles);
    }
  };

  env.dispose = () => {
    rafQueue.clear();
    resizeObservers.clear();
    mutationObservers.clear();
    for (const [key, val] of Object.entries(prevGlobals)) {
      if (val === undefined) {
        delete globalThis[key];
      } else {
        globalThis[key] = val;
      }
    }
  };

  return env;
}

