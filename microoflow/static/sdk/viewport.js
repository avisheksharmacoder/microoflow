function _hasScrollOverflow(el) {
  return Boolean(
    el &&
      ((el.scrollHeight || 0) > (el.clientHeight || 0) ||
        (el.scrollWidth || 0) > (el.clientWidth || 0))
  );
}

/**
 * Pan & cursor-anchored zoom controller with CSS dot-grid sync.
 */
export class ViewportController {
  constructor(stageEl, worldEl, { minScale = 0.25, maxScale = 2.0 } = {}) {
    this.stageEl = stageEl;
    this.worldEl = worldEl;
    this.minScale = minScale;
    this.maxScale = maxScale;

    this.x = 0;
    this.y = 0;
    this.scale = 1;

    this._listeners = new Set();
    this._panning = false;
    this._panStart = { x: 0, y: 0, vx: 0, vy: 0, clientX: 0, clientY: 0 };
    this._raf = null;
    this._stageRect = null;
    this._stageRectDirty = true;
    this._resizeObserver = null;
    this._lastAppliedScale = null;

    this._bindEvents();
    this.apply();
  }

  invalidateStageRect() {
    this._stageRectDirty = true;
  }

  getStageRect() {
    if (!this._stageRect || this._stageRectDirty) {
      this._stageRect = this.stageEl.getBoundingClientRect();
      this._stageRectDirty = false;
    }
    return this._stageRect;
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of this._listeners) fn(this);
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.x) / this.scale,
      y: (sy - this.y) / this.scale,
    };
  }

  clientToWorld(clientX, clientY) {
    const rect = this.getStageRect();
    return this.screenToWorld(clientX - rect.left, clientY - rect.top);
  }

  _cancelPendingPan() {
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
  }

  _applyPanFrame() {
    this._raf = null;
    const dx = this._panStart.clientX - this._panStart.x;
    const dy = this._panStart.clientY - this._panStart.y;
    this.x = this._panStart.vx + dx;
    this.y = this._panStart.vy + dy;
    this.apply();
  }

  setTransform(x, y, scale) {
    this._cancelPendingPan();
    this.x = x;
    this.y = y;
    this.scale = Math.max(this.minScale, Math.min(this.maxScale, scale));
    this.apply();
  }

  zoomAt(factor, screenX, screenY) {
    const nextScale = Math.max(this.minScale, Math.min(this.maxScale, this.scale * factor));
    if (nextScale === this.scale) return;

    this._cancelPendingPan();
    const worldPt = this.screenToWorld(screenX, screenY);
    this.scale = nextScale;
    this.x = screenX - worldPt.x * this.scale;
    this.y = screenY - worldPt.y * this.scale;
    this.apply();
  }

  zoomByStep(delta) {
    const rect = this.getStageRect();
    this.zoomAt(delta > 0 ? 1.15 : 1 / 1.15, rect.width / 2, rect.height / 2);
  }

  reset() {
    this.setTransform(0, 0, 1);
  }

  fitBounds(boundsList, { padding = 56 } = {}) {
    if (!Array.isArray(boundsList) || boundsList.length === 0) {
      this.reset();
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let count = 0;

    for (const b of boundsList) {
      if (!b) continue;
      const x = Number(b.x);
      const y = Number(b.y);
      const w = Number(b.width);
      const h = Number(b.height);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
        continue;
      }
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + Math.max(1, w));
      maxY = Math.max(maxY, y + Math.max(1, h));
      count++;
    }

    if (count === 0) {
      this.reset();
      return;
    }

    const rect = this.getStageRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      this.reset();
      return;
    }

    const availW = Math.max(1, rect.width - padding * 2);
    const availH = Math.max(1, rect.height - padding * 2);
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);

    const scale = Math.max(
      this.minScale,
      Math.min(1.0, availW / contentW, availH / contentH)
    );
    const centerX = minX + contentW / 2;
    const centerY = minY + contentH / 2;
    const nextX = rect.width / 2 - centerX * scale;
    const nextY = rect.height / 2 - centerY * scale;
    this.setTransform(nextX, nextY, scale);
  }

  centerOn(worldX, worldY) {
    this._cancelPendingPan();
    const rect = this.getStageRect();
    this.x = rect.width / 2 - worldX * this.scale;
    this.y = rect.height / 2 - worldY * this.scale;
    this.apply();
  }

  apply() {
    this.worldEl.style.transform = `translate3d(${this.x.toFixed(2)}px, ${this.y.toFixed(2)}px, 0) scale(${this.scale.toFixed(4)})`;
    if (this._lastAppliedScale !== this.scale) {
      const grid = 24 * this.scale;
      this.stageEl.style.backgroundSize = `${grid}px ${grid}px`;
      this._lastAppliedScale = this.scale;
    }
    this.stageEl.style.backgroundPosition = `${this.x}px ${this.y}px`;
    this._emit();
  }

  _bindEvents() {
    this.stageEl.addEventListener("pointerdown", (e) => {
      // Pan only when dragging empty canvas background with primary or middle button
      if (e.button !== 0 && e.button !== 1) return;
      if (e.target !== this.stageEl && e.target !== this.worldEl) return;
      if (e.button === 1) e.preventDefault();

      this._panning = true;
      this.invalidateStageRect();
      this.getStageRect();
      this._panStart = {
        x: e.clientX,
        y: e.clientY,
        vx: this.x,
        vy: this.y,
        clientX: e.clientX,
        clientY: e.clientY,
      };
      this.stageEl.classList.add("panning");
      this.stageEl.setPointerCapture(e.pointerId);
    });

    this.stageEl.addEventListener("pointermove", (e) => {
      if (!this._panning) return;
      this._panStart.clientX = e.clientX;
      this._panStart.clientY = e.clientY;
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => this._applyPanFrame());
    });

    const endPan = () => {
      if (!this._panning) return;
      this._panning = false;
      this.stageEl.classList.remove("panning");
      if (this._raf) {
        cancelAnimationFrame(this._raf);
        this._applyPanFrame();
      }
    };

    this.stageEl.addEventListener("pointerup", endPan);
    this.stageEl.addEventListener("pointercancel", endPan);

    this.stageEl.addEventListener(
      "wheel",
      (e) => {
        if (e.target.closest(".log-drawer") || e.target.closest(".left-pane")) return;
        const tableBox = e.target.closest(".mf-table-wrap");
        const scrollBox = e.target.closest(".mf-node-output-scroll");
        if (_hasScrollOverflow(tableBox) || _hasScrollOverflow(scrollBox)) {
          return;
        }
        e.preventDefault();
        const rect = this.getStageRect();
        const factor = e.deltaY < 0 ? 1.09 : 1 / 1.09;
        this.zoomAt(factor, e.clientX - rect.left, e.clientY - rect.top);
      },
      { passive: false }
    );

    if (typeof ResizeObserver !== "undefined") {
      this._resizeObserver = new ResizeObserver(() => this.invalidateStageRect());
      this._resizeObserver.observe(this.stageEl);
    }
    window.addEventListener("resize", () => this.invalidateStageRect());
  }
}

