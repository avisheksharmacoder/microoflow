import { createEl, createSvgIcon } from "./dom.js";
import { distanceSq } from "./geometry.js";

export const SVG_NS = "http://www.w3.org/2000/svg";
export const SNAP_RADIUS_PX = 22;
export const WIRE_DELETE_BTN_SIZE = 30;

export function createEdgeSvgGroup(edge, { onPointerDownSelect, onClickSelect, onContextMenu }) {
  const group = document.createElementNS(SVG_NS, "g");
  group.classList.add("wire-group");
  group.dataset.edgeId = edge.id;

  const hit = document.createElementNS(SVG_NS, "path");
  hit.classList.add("wire-hit");

  const visible = document.createElementNS(SVG_NS, "path");
  visible.classList.add("wire-visible");
  visible.style.stroke = `var(--type-${edge.type_kind}, var(--type-any))`;

  hit.addEventListener("pointerdown", onPointerDownSelect);
  hit.addEventListener("click", onClickSelect);
  group.addEventListener("contextmenu", onContextMenu);

  group.append(hit, visible);
  return { group, hit, visible };
}

export function findNearestWireTarget(targets, viewport, clientX, clientY, snapRadiusPx = SNAP_RADIUS_PX) {
  if (!targets || targets.length === 0) return null;

  const stageRect = viewport.getStageRect();
  const sx = clientX - stageRect.left;
  const sy = clientY - stageRect.top;
  const maxSq = snapRadiusPx * snapRadiusPx;

  let best = null;
  let bestDistSq = maxSq;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const cx = t.worldX * viewport.scale + viewport.x;
    const cy = t.worldY * viewport.scale + viewport.y;
    const dSq = distanceSq(sx, sy, cx, cy);
    if (dSq <= bestDistSq) {
      bestDistSq = dSq;
      best = t;
    }
  }
  return best;
}

export function createWireDeleteButtonElement({ onDeleteClick }) {
  const btn = createEl("button", "mf-wire-delete-btn hidden");
  btn.type = "button";
  btn.title = "Delete Connection";
  btn.setAttribute("aria-label", "Delete Connection");

  btn.appendChild(
    createSvgIcon(
      "0 0 24 24",
      [
        { tag: "polyline", attrs: { points: "3 6 5 6 21 6" } },
        { tag: "path", attrs: { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" } },
        { tag: "path", attrs: { d: "M10 11v6" } },
        { tag: "path", attrs: { d: "M14 11v6" } },
        { tag: "path", attrs: { d: "M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" } },
      ],
      { "stroke-width": "2.1" }
    )
  );

  btn.addEventListener("pointerdown", (e) => e.stopPropagation());
  btn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener("click", onDeleteClick);
  return btn;
}

export function computeWireDeletePosition(state, viewport) {
  const stageRect = viewport.getStageRect();
  const stageW = stageRect.width;
  const stageH = stageRect.height;
  const scale = viewport.scale || 1;
  const sx = state.worldX * scale + viewport.x;
  const sy = state.worldY * scale + viewport.y;
  const size = WIRE_DELETE_BTN_SIZE;
  const half = size / 2;
  const scaledHalf = (size * scale) / 2;

  if (
    sx < -scaledHalf ||
    sx > stageW + scaledHalf ||
    sy < -scaledHalf ||
    sy > stageH + scaledHalf
  ) {
    return { visible: false, transform: "" };
  }

  const pad = 4;
  const minCx = Math.min(stageW / 2, pad + scaledHalf);
  const maxCx = Math.max(stageW / 2, stageW - pad - scaledHalf);
  const minCy = Math.min(stageH / 2, pad + scaledHalf);
  const maxCy = Math.max(stageH / 2, stageH - pad - scaledHalf);
  const cx = Math.max(minCx, Math.min(maxCx, sx));
  const cy = Math.max(minCy, Math.min(maxCy, sy));
  const left = cx - half;
  const top = cy - half;
  return {
    visible: true,
    transform: `translate3d(${left.toFixed(2)}px, ${top.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`,
  };
}

