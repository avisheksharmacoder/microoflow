/**
 * Live SSE stream, hot-reload stylesheet/page state sync, and node inspection fetcher.
 */
export class StudioSyncClient {
  constructor({
    store,
    logsPanel,
    workflowsPanel,
    palette,
    minimap,
    canvasSDK,
    logRunMetaEl,
    studioTitleEl,
    onSetRunning,
    onSaveHotState,
    onNotify,
  }) {
    this.store = store;
    this.logsPanel = logsPanel;
    this.workflowsPanel = workflowsPanel;
    this.palette = palette;
    this.minimap = minimap;
    this.canvasSDK = canvasSDK;
    this.logRunMetaEl = logRunMetaEl;
    this.studioTitleEl = studioTitleEl;
    this.onSetRunning = onSetRunning;
    this.onSaveHotState = onSaveHotState;
    this.onNotify = onNotify || (() => {});

    this.currentBootId = null;
    this._sseDisconnected = false;
  }

  setInitialBootId(bootId) {
    this.currentBootId = bootId || null;
  }

  reloadStylesheets() {
    const links = document.querySelectorAll('link[rel="stylesheet"]');
    for (const link of links) {
      const baseHref = link.getAttribute("href")?.split("?")[0];
      if (!baseHref) continue;
      link.addEventListener(
        "load",
        () => {
          this.minimap.invalidateTheme();
          this.minimap.scheduleDraw();
          requestAnimationFrame(() => this.canvasSDK.refreshAllEdges());
        },
        { once: true }
      );
      link.setAttribute("href", `${baseHref}?v=${Date.now()}`);
    }
  }

  async handleBackendReload(newBootId) {
    this.currentBootId = newBootId;
    this.onSetRunning(false);

    try {
      const res = await fetch("/api/nodes", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.boot_id) this.currentBootId = data.boot_id;
      if (data.title) {
        this.studioTitleEl.textContent = data.title;
        document.title = data.title;
      }
      const summary = this.store.syncSchemas(data.nodes || []);
      this.palette.render();
      await this.workflowsPanel.refresh();
      this.logsPanel.setRunMeta("Reloaded");

      const notes = [];
      if (summary.removedNodes > 0) notes.push(`removed ${summary.removedNodes} node(s)`);
      if (summary.removedEdges > 0) notes.push(`dropped ${summary.removedEdges} wire(s)`);
      const extra = notes.length > 0 ? ` (${notes.join(", ")})` : "";
      this.onNotify(`Code reloaded · ${(data.nodes || []).length} node(s)${extra}`);
    } catch (err) {
      this.onNotify(`Reload sync failed: ${err.message}`, "error");
    }
  }

  async fetchAndRenderNodeView(runId, nodeId) {
    try {
      const res = await fetch(
        `/api/inspect/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (!data?.view) return;
      const node = this.store.nodes.get(nodeId);
      if (!node || this.store.activeRunId !== runId || node.status !== "done") return;
      this.store.setNodeViewData(nodeId, data.view);
    } catch {
      // Keep card responsive if inspection fetch fails or is superseded
    }
  }

  connect() {
    const sse = new EventSource("/api/events");
    sse.onerror = () => {
      if (!this._sseDisconnected) {
        this._sseDisconnected = true;
        this.logsPanel.setRunMeta("Reconnecting...");
      }
    };

    sse.onmessage = (evt) => {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      this._handleMessage(msg);
    };
  }

  _handleMessage(msg) {
    switch (msg.event) {
      case "server_hello":
        if (this._sseDisconnected) {
          this._sseDisconnected = false;
        }
        if (this.currentBootId && msg.boot_id && msg.boot_id !== this.currentBootId) {
          this.handleBackendReload(msg.boot_id);
        } else {
          if (!this.currentBootId && msg.boot_id) this.currentBootId = msg.boot_id;
          if (this.logRunMetaEl.textContent === "Reconnecting...") {
            this.logsPanel.setRunMeta("Idle");
          }
        }
        break;

      case "static_changed":
        if (msg.kind === "css") {
          this.reloadStylesheets();
          this.onNotify("Styles reloaded");
        } else {
          this.onSaveHotState();
          window.location.reload();
        }
        break;

      case "run_started":
        this.store.setActiveRunId(msg.run_id);
        this.onSetRunning(true);
        this.store.setStats(0, 0);
        this.logsPanel.setRunStarted(msg.run_id, msg.total_nodes);
        break;

      case "node_running":
        this.store.setNodeStatus(msg.node_id, "running");
        break;

      case "node_done": {
        this.store.setNodeStatus(msg.node_id, "done", { durationMs: msg.duration_ms });
        this.store.setStats(msg.passed, msg.failed);

        const viewKind = msg.view_kind || this.store.getSchema(msg.type_name)?.view_kind || null;
        if (viewKind) {
          this.fetchAndRenderNodeView(msg.run_id, msg.node_id);
        }

        this.logsPanel.appendEntry({
          runId: msg.run_id,
          nodeId: msg.node_id,
          typeName: msg.type_name,
          status: "done",
          durationMs: msg.duration_ms,
          ts: msg.ts,
          stdout: msg.stdout || "",
          stderr: msg.stderr || "",
          outputs: msg.outputs || {},
          viewKind,
        });
        break;
      }

      case "node_error":
        this.store.setNodeStatus(msg.node_id, "error", {
          durationMs: msg.duration_ms,
          error: msg.error,
        });
        this.store.setStats(msg.passed, msg.failed);
        this.logsPanel.appendEntry({
          runId: msg.run_id,
          nodeId: msg.node_id,
          typeName: msg.type_name,
          status: "error",
          durationMs: msg.duration_ms,
          ts: msg.ts,
          stdout: msg.stdout || "",
          stderr: msg.stderr || "",
          error: msg.error || "",
        });
        break;

      case "node_skipped":
        this.store.setNodeStatus(msg.node_id, "skipped", { error: msg.reason });
        this.store.setStats(msg.passed, msg.failed);
        this.logsPanel.appendEntry({
          runId: msg.run_id,
          nodeId: msg.node_id,
          typeName: msg.type_name,
          status: "skipped",
          ts: msg.ts,
          reason: msg.reason || "",
        });
        break;

      case "run_finished":
        this.onSetRunning(false);
        this.store.setStats(msg.passed, msg.failed);
        this.logsPanel.setRunFinished(msg);
        break;
    }
  }
}

