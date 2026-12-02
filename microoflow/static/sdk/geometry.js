/**
 * Pure geometry helpers for adaptive cubic Bezier wires & world coordinates.
 */
export function buildBezierPath(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = Math.abs(y2 - y1);
  // Keep curves smooth even when dragging a downstream node behind an upstream node
  const pull = dx >= 0
    ? Math.max(56, Math.min(220, dx * 0.5))
    : Math.max(88, Math.min(260, Math.abs(dx) * 0.45 + dy * 0.25));

  const cx1 = x1 + pull;
  const cy1 = y1;
  const cx2 = x2 - pull;
  const cy2 = y2;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

export function getPortWorldCenter(socketEl, stageEl, viewport) {
  const sRect = socketEl.getBoundingClientRect();
  const stageRect = stageEl.getBoundingClientRect();
  const sx = sRect.left + sRect.width / 2 - stageRect.left;
  const sy = sRect.top + sRect.height / 2 - stageRect.top;
  return viewport.screenToWorld(sx, sy);
}

export function distanceSq(x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  return dx * dx + dy * dy;
}

