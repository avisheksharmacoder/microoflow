/**
 * Event-driven real-time Mini-Map renderer (0% idle CPU).
 */
export class MiniMap {
  constructor({ canvasEl, stageEl, store, viewport, canvasSDK }) {
    this.canvasEl = canvasEl;
    this.ctx = canvasEl.getContext("2d");
    this.stageEl = stageEl;
    this.store = store;
    this.viewport = viewport;
    this.canvasSDK = canvasSDK;

    this._transform = { minX: 0, minY: 0, scale: 1, padX: 0, padY: 0 };
    this._dragging = false;
    this._raf = null;
    this._colors = null;
    this._colorsDirty = true;
    this._canvasRect = null;
    this._batchDepth = 0;
    this._themeObserver = null;

    this._bindEvents();
    this.scheduleDraw();
  }

  invalidateTheme() {
    this._colorsDirty = true;
  }

  _getThemeColors() {
    if (!this._colors || this._colorsDirty) {
      const styles = getComputedStyle(document.documentElement);
      this._colors = {
        bg: styles.getPropertyValue("--bg-input").trim() || "#11141d",
        nodeFill: styles.getPropertyValue("--border-strong").trim() || "#4b5563",
        accent: styles.getPropertyValue("--accent").trim() || "#5b8cff",
        ok: styles.getPropertyValue("--ok").trim() || "#2dd48f",
        err: styles.getPropertyValue("--err").trim() || "#ff5c72",
      };
      this._colorsDirty = false;
    }
    return this._colors;
  }

  scheduleDraw() {
    if (this._batchDepth > 0 || this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.draw();
    });
  }

  draw() {
    const ctx = this.ctx;
    const w = this.canvasEl.width;
    const h = this.canvasEl.height;
    const { bg, nodeFill, accent, ok, err } = this._getThemeColors();

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Current viewport bounds in world coordinates
    const stageRect = this.viewport.getStageRect();
    const vpLeft = -this.viewport.x / this.viewport.scale;
    const vpTop = -this.viewport.y / this.viewport.scale;
    const vpWidth = stageRect.width / this.viewport.scale;
    const vpHeight = stageRect.height / this.viewport.scale;

    // Combine viewport and all nodes into bounding box
    let minX = vpLeft;
    let minY = vpTop;
    let maxX = vpLeft + vpWidth;
    let maxY = vpTop + vpHeight;

    const boxes = [];
    for (const id of this.store.nodes.keys()) {
      const b = this.canvasSDK.getNodeBounds(id);
      if (!b) continue;
      boxes.push(b);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.width);
      maxY = Math.max(maxY, b.y + b.height);
    }

    const margin = 120;
    minX -= margin;
    minY -= margin;
    maxX += margin;
    maxY += margin;

    const worldW = Math.max(1, maxX - minX);
    const worldH = Math.max(1, maxY - minY);
    const scale = Math.min((w - 12) / worldW, (h - 12) / worldH);
    const padX = (w - worldW * scale) / 2;
    const padY = (h - worldH * scale) / 2;

    this._transform = { minX, minY, scale, padX, padY };

    // Draw nodes
    for (const b of boxes) {
      const rx = padX + (b.x - minX) * scale;
      const ry = padY + (b.y - minY) * scale;
      const rw = Math.max(6, b.width * scale);
      const rh = Math.max(4, b.height * scale);

      ctx.fillStyle = b.status === "done"
        ? ok
        : b.status === "error"
          ? err
          : b.status === "running"
            ? accent
            : nodeFill;

      if (rw < 4 || rh < 4) {
        ctx.fillRect(rx, ry, rw, rh);
      } else {
        this._roundRect(ctx, rx, ry, rw, rh, 3);
        ctx.fill();
      }
    }

    // Draw live viewport frame
    const vx = padX + (vpLeft - minX) * scale;
    const vy = padY + (vpTop - minY) * scale;
    const vw = vpWidth * scale;
    const vh = vpHeight * scale;

    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.fillStyle = "rgba(91, 140, 255, 0.10)";
    ctx.fillRect(vx, vy, vw, vh);
    ctx.strokeRect(vx, vy, vw, vh);
  }

  _roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  _panToEvent(e) {
    const rect = this._canvasRect || this.canvasEl.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const { minX, minY, scale, padX, padY } = this._transform;
    const worldX = minX + (mx - padX) / scale;
    const worldY = minY + (my - padY) / scale;
    this.viewport.centerOn(worldX, worldY);
  }

  _bindEvents() {
    const redraw = () => this.scheduleDraw();
    this.store.on("node:add", redraw);
    this.store.on("node:remove", redraw);
    this.store.on("node:move", redraw);
    this.store.on("node:status", redraw);
    this.store.on("node:view", redraw);
    this.store.on("graph:reset", redraw);
    this.store.on("graph:sync", redraw);
    this.store.on("graph:batch:start", () => {
      this._batchDepth++;
    });
    this.store.on("graph:batch:end", () => {
      this._batchDepth = Math.max(0, this._batchDepth - 1);
      if (this._batchDepth === 0) this.scheduleDraw();
    });
    this.viewport.onChange(redraw);
    window.addEventListener("resize", redraw);

    if (typeof MutationObserver !== "undefined") {
      this._themeObserver = new MutationObserver(() => {
        this.invalidateTheme();
        this.scheduleDraw();
      });
      this._themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    this.canvasEl.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this._dragging = true;
      this._canvasRect = this.canvasEl.getBoundingClientRect();
      this.canvasEl.setPointerCapture(e.pointerId);
      this._panToEvent(e);
    });

    this.canvasEl.addEventListener("pointermove", (e) => {
      if (this._dragging) this._panToEvent(e);
    });

    const stop = () => {
      this._dragging = false;
      this._canvasRect = null;
    };
    this.canvasEl.addEventListener("pointerup", stop);
    this.canvasEl.addEventListener("pointercancel", stop);
  }
}

