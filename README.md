# Microoflow

Lightweight pure-Python visual workflow runtime and zero-bundler web Studio built around plain Pydantic `BaseModel` nodes.

The **o** in Micro-**o**-flow means **Optimized.**

Microoflow is designed to entirely change how you program workflows. Now, you can do it in native Python, No third type, No syntax, No BS. Just Pure, Simple, Pythonic Code only.

Oh yes, you get a Studio too. Damn right 😎.


- **Python:** `>= 3.10`
- **Core dependency:** `pydantic >= 2.7, < 3.0`
- **Zero frontend build tooling:** Vanilla HTML, CSS, and ES modules bundled directly inside the package


# Features 🐍
1. **Zero dependencies:** No dependencies, No cross platform bundling, No OS native views, No C/C++/Rust runtimes, No multi-gigabyte downloads, No Docker files, No foreign tool installations, No Npm, No Crap Boostrapping. 
2. **Dead Simple Design:** Made for users first, Python developers second. There is no third type.
3. **Pythonic:** You use standard python features (Classes, Pydantic, Typing) to define your workflows. Nothing else.  
4. **No Syntax:** All you need to write is 1 class, 1 function for one Node. LOL.
4. **Modern UI:** Smooth Fluid UX, User Friendly Interface for Low Cognitive Design Load. 
5. **Live Feedback:** Change Python code, your Workflows update in real time, without any browser Reload.   
6. **Fast and Lightweight:** Uses Python, Pydanctic, HTML, CSS and Vanilla JavaScript only. No Webpack, No Vite, No Rollup, No Parcel, No Bundler at all. 
7. **Export and Share:** Save your workflows as JSON files and share them with others.  
8. **Theme Support:** Choose between Light and Dark themes. AI themes coming soon.  
9. **Node Customization:** 100% Customizable Nodes to fit your needs at any scale.  
10. **Open Source:** Open source, Free, no Paywalls 🤑.


## Installation

```bash
pip install microoflow
```

## Quickstart

Define workflow steps as standard `pydantic.BaseModel` classes with `input*` / `output*` fields and a synchronous or `async` `execute(self)` method:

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
    HtmlViewer
)

if __name__ == "__main__":
    app.start()
```

Launch the studio via Studio CLI 
```python
microoflow serve main:app
```

## Output

#### Light mode
![Microoflow Studio](https://raw.githubusercontent.com/avisheksharmacoder/microoflow/main/images/microoflow-studio-light.png)


#### Dark mode
![Microoflow Studio](https://raw.githubusercontent.com/avisheksharmacoder/microoflow/main/images/microoflow-studio-dark.png)

## CLI

```bash
# Start Studio with automatic Python & static hot reloading
microoflow serve main:app

# Custom host/port, headless browser opt-out, or disable reloader
microoflow serve main:app --host 0.0.0.0 --port 9000 --no-browser --no-reload

# Execute a saved .flow.json workflow headlessly (exits 0 on pass, 1 on failure)
microoflow run main:app workflow.flow.json

# Also runnable as a Python module
python -m microoflow serve main:app
python -m microoflow --version
```

## Other Features

- **Pydantic Node Contract**: Every `input*` field becomes a left-side input port and every `output*` field becomes a right-side output port (up to 5 per side), supporting `int`, `float`, `str`, `bool`, `list`, `dict`, `Any`, `Optional[T]`, `Annotated[T, ...]`, `Field(default_factory=...)`, and both sync and `async def execute(self)`.
- **Compile-Time & Runtime Type Safety**: Blocks cycles, self-loops, and incompatible wires (`int -> float` widening allowed; `bool -> int` and mismatched types blocked) before execution, and enforces strict `TypeAdapter` validation across connections.
- **Zero-Bundler Visual Studio**: Searchable node palette (drag or double-click to spawn), smooth pan/zoom canvas with **Fit-to-View** framing, magnetic Bezier wiring (with right-click quick disconnect), mini-map, canvas edit lock, debounced `localStorage` draft auto-save across browser refreshes, and Dark/Light themes with Sans/Mono/Rounded font presets.
- **Node Menu & Settings Modal**: Right-click any node — or click its header `⋯` button on trackpad/touch devices — to run its subgraph (`target_node_id`), open per-instance **Node Settings** (also accessible via double-click on a node card), or delete it.
- **Native Output View Mixins (`*View`)**: Inherit alongside `pydantic.BaseModel` in either base-class order for rich inline cards and expandable modal viewers with pure-JS syntax highlighting:
  - `MarkdownView` (`str`, `any`) — GFM Markdown renderer + highlighted source toggle
  - `HTMLView` (`str`, `any`) — Sanitized `<iframe sandbox="">` preview + highlighted HTML/CSS/JS source toggle
  - `CsvView` (`str`, `any`) — Line-numbered CSV view with delimiter/dimension summary
  - `JsonView` (`str`, `dict`, `list`, `any`) — Formatted & syntax-highlighted JSON view
  - `DictView` (`dict`, `any`) — Structured key/value tree + raw JSON toggle
  - `ListView` (`list`, `any`) — Indexed sequence view + raw JSON toggle
  - `TableView` (`str`, `list`, `dict`, `any`) — Sticky-header table with modal search/sort and CSV/JSON raw toggle
  - `DataView` (`str`, `int`, `float`, `bool`, `any`) — Native display for scalars, `None`, `tuple`, and arbitrary Python objects
- **DAG Runtime, Execution Logs & Live SSE Telemetry**: Executes topologically with mutable input isolation across wires, downstream error skipping, cooperative cancellation (`POST /api/stop` / `runner.stop()`), per-node `stdout`/`stderr` capture, and `/api/inspect/{run_id}/{node_id}`. The Studio **Execution Logs** drawer adds an 80% full-screen maximize view, status filters (`All`/`Errors`/`Done`/`Skipped`), timestamps, click-to-**Locate** node centering, selectable/copyable entries, and an **Inspect** modal for viewing full non-`*View` outputs and streams.
- **Headless Execution**: Run saved `.flow.json` graphs from Python via `app.run_file("workflow.flow.json")` or `app.runner.run_sync(payload)`.

## License

MIT License — see `LICENSE` for details.
