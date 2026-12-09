const SVG_NS = "http://www.w3.org/2000/svg";

export function createEl(tag, className = "", text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

export function createSvgIcon(viewBox, shapes, attrs = {}) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", attrs.ariaHidden ?? "true");

  const defaults = {
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.9",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  };
  const merged = { ...defaults, ...attrs };
  delete merged.ariaHidden;

  for (const [k, v] of Object.entries(merged)) {
    if (v !== null && v !== undefined) {
      svg.setAttribute(k, String(v));
    }
  }

  for (const shape of shapes) {
    const child = document.createElementNS(SVG_NS, shape.tag);
    for (const [k, v] of Object.entries(shape.attrs || {})) {
      child.setAttribute(k, String(v));
    }
    svg.appendChild(child);
  }
  return svg;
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

