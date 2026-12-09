# Microoflow Single-File Examples

Every file in this folder is a self-contained, single-file Python app using only `microoflow`, `pydantic`, and Python's standard library. Each example can be opened visually in **Microoflow Studio** or executed **headlessly** from the command line.

## Examples Index

| Example | Focus | Run in Studio | Run Headlessly |
| :--- | :--- | :--- | :--- |
| [ex01_views_showcase.py](ex01_views_showcase.py) | All 8 `*View` mixins, `TableView` pass-through, `Annotated` / `Optional` / `Field(default_factory=...)`, custom object in `DataView` | `microoflow serve docs.examples.ex01_views_showcase:app` | `python docs/examples/ex01_views_showcase.py --headless` |
| [ex02_async_and_errors.py](ex02_async_and_errors.py) | `async def execute(self)`, mutable fan-out isolation, `stdout`/`stderr` log capture, upstream error isolation & downstream `skipped` | `microoflow serve docs.examples.ex02_async_and_errors:app` | `python docs/examples/ex02_async_and_errors.py --headless` |
| [ex03_csv_sqlite_report.py](ex03_csv_sqlite_report.py) | Multi-step CSV ingestion, in-memory `sqlite3` SQL aggregation, and multi-view reporting (`TableView`, `MarkdownView`, `HTMLView`, `JsonView`) | `microoflow serve docs.examples.ex03_csv_sqlite_report:app` | `python docs/examples/ex03_csv_sqlite_report.py --headless` |
| [ex04_headless_runner.py](ex04_headless_runner.py) | Embedded Python runner (`app.runner.run_sync`, `target_node_id` subgraph runs, `RunContext`, `WorkflowStore`, `app.run_file`, `GraphError`) | `python docs/examples/ex04_headless_runner.py --studio` | `python docs/examples/ex04_headless_runner.py` |
| [ex05_log_triage_incident_hub.py](ex05_log_triage_incident_hub.py) | **Real-world complex #1:** Async log parsing, p95 & error-rate SLI analysis, root-cause clustering, runbook matching, and a 5-panel Incident Command Studio | `microoflow serve docs.examples.ex05_log_triage_incident_hub:app` | `python docs/examples/ex05_log_triage_incident_hub.py --headless` |
| [ex06_repo_code_quality_scanner.py](ex06_repo_code_quality_scanner.py) | **Real-world complex #2:** Live Python `ast` codebase scanner (LOC, nesting depth, docstring coverage, import fan-in), pass-through `TableView` quality gate, CSV/Markdown/HTML outputs | `microoflow serve docs.examples.ex06_repo_code_quality_scanner:app` | `python docs/examples/ex06_repo_code_quality_scanner.py --headless` |

## Running Tips

- **Running from repository root:** `microoflow serve docs.examples.ex05_log_triage_incident_hub:app` anchors saved workflows in the repository root's `saved_workflows/` directory.
- **Direct script launch:** Running `python docs/examples/ex01_views_showcase.py` directly opens Studio with Python + static hot reloading enabled.
- **Exporting / inspecting the built-in flows in Studio:** Each example defines a `SAMPLE_WORKFLOW` dict (or `build_workflow(...)` in `ex02`) showing the exact node IDs and edges if you want to wire the graph in Studio or save it as a `.flow.json` file.

