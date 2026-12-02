# Microoflow

Lightweight pure-Python visual workflow runtime and zero-bundler web Studio built around plain Pydantic `BaseModel` nodes.

- **Python:** `>= 3.10`
- **Core dependency:** `pydantic >= 2.7, < 3.0`
- **Zero frontend build tooling:** Vanilla HTML, CSS, and ES modules bundled directly inside the package

## Installation

```bash
pip install microoflow
```

## Quickstart

Define workflow steps as standard `pydantic.BaseModel` classes with `input*` / `output*` fields and a synchronous or `async` `execute(self)` method:

```python
from pydantic import BaseModel
from microoflow import App, MarkdownView


class Double(BaseModel):
    """Doubles an integer input."""

    input_n: int = 2
    output_val: int

    def execute(self) -> None:
        self.output_val = self.input_n * 2


class SummaryView(MarkdownView, BaseModel):
    """Renders a Markdown report natively in Studio."""

    input_data: str


class FormatReport(BaseModel):
    input_val: int
    output_md: str

    def execute(self) -> None:
        self.output_md = f"### Result\n\nComputed value: **{self.input_val}**"


app = App(title="Demo Studio").register(Double, FormatReport, SummaryView)

if __name__ == "__main__":
    app.start()
```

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

## Features

- **Pydantic Node Contract**: Every `input*` field becomes a left-side input port and every `output*` field becomes a right-side output port (up to 5 per side), supporting `int`, `float`, `str`, `bool`, `list`, `dict`, `Any`, `Optional[T]`, `Annotated[T, ...]`, `Field(default_factory=...)`, and both sync and `async def execute(self)`.
- **Compile-Time & Runtime Type Safety**: Blocks cycles, self-loops, and incompatible wires (`int -> float` widening allowed; `bool -> int` and mismatched types blocked) before execution, and enforces strict `TypeAdapter` validation across connections.
- **Zero-Bundler Visual Studio**: Searchable node palette (drag or double-click to spawn), smooth pan/zoom canvas, magnetic Bezier wiring, mini-map, canvas edit lock, and Dark/Light themes with Sans/Mono/Rounded font presets.
- **Node Menu & Settings Modal**: Right-click any node to run its subgraph (`target_node_id`), open per-instance **Node Settings** (also accessible via double-click on a node card), or delete it.
- **Native Output View Mixins (`*View`)**: Inherit alongside `pydantic.BaseModel` in either base-class order for rich inline cards and expandable modal viewers with pure-JS syntax highlighting:
  - `MarkdownView` (`str`, `any`) — GFM Markdown renderer + highlighted source toggle
  - `HTMLView` (`str`, `any`) — Sanitized `<iframe sandbox="">` preview + highlighted HTML/CSS/JS source toggle
  - `CsvView` (`str`, `any`) — Line-numbered CSV view with delimiter/dimension summary
  - `JsonView` (`str`, `dict`, `list`, `any`) — Formatted & syntax-highlighted JSON view
  - `DictView` (`dict`, `any`) — Structured key/value tree + raw JSON toggle
  - `ListView` (`list`, `any`) — Indexed sequence view + raw JSON toggle
  - `TableView` (`str`, `list`, `dict`, `any`) — Sticky-header table with modal search/sort and CSV/JSON raw toggle
  - `DataView` (`str`, `int`, `float`, `bool`, `any`) — Native display for scalars, `None`, `tuple`, and arbitrary Python objects
- **DAG Runtime & Live SSE Telemetry**: Executes topologically with mutable input isolation across wires, downstream error skipping, cooperative cancellation (`POST /api/stop` / `runner.stop()`), per-node `stdout`/`stderr` capture, and `/api/inspect/{run_id}/{node_id}`.
- **Headless Execution**: Run saved `.flow.json` graphs from Python via `app.run_file("workflow.flow.json")` or `app.runner.run_sync(payload)`.

## License

MIT License — see `LICENSE` for details.
