# Microoflow

Lightweight pure-Python visual workflow runtime and zero-bundler web Studio built around plain Pydantic `BaseModel` nodes.

Define workflow steps as standard Python classes with typed `input*` / `output*` fields and a synchronous or `async` `execute(self)` method. Wire them visually in **Microoflow Studio**, inspect rich rendered outputs live, save portable `.flow.json` graphs, and run pipelines headlessly in scripts or CI.

- **Python:** `>= 3.10`
- **Runtime dependency:** `pydantic >= 2.7, < 3.0` (the only runtime requirement)
- **Zero frontend build tooling:** Self-contained vanilla HTML, CSS, and ES modules bundled directly inside the Python package
- **License:** MIT

## Highlights

1. **Single Runtime Dependency:** Requires only `pydantic` — no Node.js, Webpack, Vite, Docker, native GUI toolkits, or external broker/database setup.
2. **Pure Python Node Contract:** Standard `BaseModel` classes define nodes; `input*` fields become left input ports and `output*` fields become right output ports.
3. **Compile-Time & Runtime Type Safety:** Checks DAG acyclicity and port type compatibility (`int -> float` widening supported; mismatched wires blocked) before executing with strict Pydantic validation.
4. **Zero-Bundler Visual Studio:** Searchable node palette, smooth pan/zoom canvas, magnetic Bezier wiring, mini-map, dark/light themes, Sans/Mono/Rounded typography presets, and debounced `localStorage` draft recovery.
5. **Live Hot Reloading:** Editing Python node modules or static assets updates workflows cleanly without manual server restarts.
6. **Rich Native `*View` Panels:** Built-in Studio renderers for `MarkdownView`, `HTMLView`, `TableView`, `DictView`, `ListView`, `JsonView`, `CsvView`, and `DataView`.
7. **Portable JSON Flows & Headless CLI:** Save workflows as `.flow.json` files and execute them headlessly in automation or CI via `microoflow run` or `app.run_file(...)`.

## Installation

```bash
pip install microoflow
```

## Quickstart

Define workflow steps as `pydantic.BaseModel` classes and register them on `App`:

```python
import urllib.request
from pydantic import BaseModel
from microoflow import App, HTMLView


class UrlInput(BaseModel):
    """Provides a normalized URL."""

    input_url: str = "https://example.com"
    output_url: str

    def execute(self) -> None:
        url = self.input_url.strip()
        if not url.startswith(("http://", "https://")):
            url = f"https://{url}"
        self.output_url = url


class WebScraper(BaseModel):
    """Fetches raw HTML from a URL."""

    input_url: str
    output_html: str

    def execute(self) -> None:
        req = urllib.request.Request(
            self.input_url.strip(),
            headers={"User-Agent": "Microoflow/1.0"},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            self.output_html = resp.read().decode("utf-8", errors="replace")


class HtmlViewer(HTMLView, BaseModel):
    """Displays the scraped HTML natively in Studio."""

    input_html: str


app = App(title="Web Scraper").register(
    UrlInput,
    WebScraper,
    HtmlViewer,
)

if __name__ == "__main__":
    app.start()
```

Launch Studio from the CLI:

```bash
microoflow serve main:app
```

## Studio Interface

#### Light mode
![Microoflow Studio Light Mode](https://raw.githubusercontent.com/avisheksharmacoder/microoflow/main/images/microoflow-studio-light.png)

#### Dark mode
![Microoflow Studio Dark Mode](https://raw.githubusercontent.com/avisheksharmacoder/microoflow/main/images/microoflow-studio-dark.png)

## CLI

```bash
# Start Studio with automatic Python & static hot reloading
microoflow serve main:app

# Custom host/port, browser opt-out, or disable reloader
microoflow serve main:app --host 0.0.0.0 --port 9000 --no-browser --no-reload

# Execute a saved .flow.json workflow headlessly (exits 0 on pass, 1 on failure)
microoflow run main:app workflow.flow.json

# Also runnable as a Python module
python -m microoflow serve main:app
python -m microoflow --version
```

## Core Capabilities

- **Pydantic Node Contract:** Every `input*` field becomes a left-side input port and every `output*` field becomes a right-side output port (up to 5 per side), supporting `int`, `float`, `str`, `bool`, `list`, `dict`, `Any`, `Optional[T]`, `Annotated[T, ...]`, `Field(default_factory=...)`, and both sync and `async def execute(self)`.
- **Type-Checked DAGs:** Blocks cycles, self-loops, and incompatible wires before execution, and validates data across connections via cached Pydantic `TypeAdapter`s.
- **Visual Studio Canvas:** Drag or double-click nodes from the searchable palette, frame graphs with **Fit-to-View**, disconnect wires via right-click/menu, lock edits, and switch Dark/Light themes or font presets.
- **Node Menu & Settings Modal:** Right-click any node — or click its header `...` button on trackpad/touch devices — to run a subgraph (`target_node_id`), open per-instance **Node Settings** (also opened on double-click), or delete the node.
- **Native Output View Mixins (`*View`):** Inherit alongside `pydantic.BaseModel` in either base-class order for inline previews and expandable modal viewers:
  - `MarkdownView` (`str`, `any`) — GFM Markdown renderer with highlighted source toggle
  - `HTMLView` (`str`, `any`) — Sanitized `<iframe sandbox="">` preview with highlighted HTML/CSS/JS source toggle
  - `CsvView` (`str`, `any`) — Line-numbered CSV viewer with delimiter and dimension metadata
  - `JsonView` (`str`, `dict`, `list`, `any`) — Formatted & syntax-highlighted JSON viewer
  - `DictView` (`dict`, `any`) — Structured key/value tree with raw JSON toggle
  - `ListView` (`list`, `any`) — Indexed sequence viewer with raw JSON toggle
  - `TableView` (`str`, `list`, `dict`, `any`) — Sticky-header table with modal search/sort and CSV/JSON raw toggle
  - `DataView` (`str`, `int`, `float`, `bool`, `any`) — Native display for scalars, `None`, `tuple`, and custom Python objects
- **DAG Runtime & Live SSE Telemetry:** Executes topologically with mutable input isolation across wires, downstream skipping on upstream errors, cooperative cancellation (`POST /api/stop` / `runner.stop()`), per-node `stdout`/`stderr` capture, and `/api/inspect/{run_id}/{node_id}`. The **Execution Logs** drawer adds an 80% full-screen maximize view, status filters (`All`/`Errors`/`Done`/`Skipped`), timestamps, click-to-**Locate** node centering, copyable entries, and an **Inspect** modal.
- **Headless Execution:** Run saved `.flow.json` graphs directly from Python via `app.run_file("workflow.flow.json")` or `app.runner.run_sync(payload)`.

## Documentation & Examples

- **API Reference:** [docs/api-reference.md](https://github.com/avisheksharmacoder/microoflow/blob/main/docs/api-reference.md)
- **Single-File Examples:** [docs/examples/](https://github.com/avisheksharmacoder/microoflow/tree/main/docs/examples) — includes 6 runnable apps covering `*View` showcases, async error isolation, SQLite reporting, headless CI execution, log triage, and AST code scanning.

## License

MIT License — see [LICENSE](https://github.com/avisheksharmacoder/microoflow/blob/main/LICENSE) for details.
