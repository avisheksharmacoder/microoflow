"""Example 04: Programmatic & Headless Execution (RunContext, WorkflowStore, GraphError).

Demonstrates how to embed Microoflow inside Python scripts, tests, or CI jobs:
1. Run an in-memory workflow synchronously via `app.runner.run_sync(payload)`.
2. Run only an upstream subgraph via `"target_node_id"`.
3. Inspect `RunContext` (`status`, `passed`, `failed`, `outputs`, `records`, `view_data`).
4. Save and execute `.flow.json` files via `WorkflowStore` and `app.run_file(path)`.
5. Catch `GraphError` on compile-time type mismatches or cycles.

Run headless demo:
    python docs/examples/ex04_headless_runner.py

Also open the same nodes visually in Studio:
    python docs/examples/ex04_headless_runner.py --studio
    # or:
    microoflow serve docs.examples.ex04_headless_runner:app
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from microoflow import App, DataView, GraphError, JsonView, WorkflowStore


class MetricInput(BaseModel):
    """Supplies an integer count and multiplier."""

    input_count: int = 12
    input_multiplier: float = 1.5

    output_count: int
    output_multiplier: float

    def execute(self) -> None:
        self.output_count = self.input_count
        self.output_multiplier = self.input_multiplier


class ScoreCalculator(BaseModel):
    """Demonstrates int -> float widening on input_base and emits a structured summary."""

    input_base: float
    input_multiplier: float

    output_score: float
    output_summary: dict[str, Any]

    def execute(self) -> None:
        score = round(self.input_base * self.input_multiplier, 2)
        print(f"[ScoreCalculator] {self.input_base} * {self.input_multiplier} = {score}")
        self.output_score = score
        self.output_summary = {
            "base": self.input_base,
            "multiplier": self.input_multiplier,
            "score": score,
            "tier": "high" if score >= 15 else "standard",
        }


class ScoreFormatter(BaseModel):
    """Formats the score into a status headline."""

    input_score: float
    output_label: str

    def execute(self) -> None:
        self.output_label = f"Computed Score: {self.input_score}"


class SummaryJsonView(JsonView, BaseModel):
    """JSON view node whose captured payload is accessible in ctx.view_data."""

    input_summary: dict[str, Any]


class LabelDataView(DataView, BaseModel):
    """Scalar view node for the formatted label."""

    input_label: str


app = App(title="Headless Runner & WorkflowStore Demo").register(
    MetricInput,
    ScoreCalculator,
    ScoreFormatter,
    SummaryJsonView,
    LabelDataView,
)


SAMPLE_WORKFLOW: dict[str, Any] = {
    "version": 1,
    "nodes": [
        {"id": "src", "type": "MetricInput", "values": {"input_count": 14, "input_multiplier": 2.0}},
        {"id": "calc", "type": "ScoreCalculator", "values": {}},
        {"id": "fmt", "type": "ScoreFormatter", "values": {}},
        {"id": "v_json", "type": "SummaryJsonView", "values": {}},
        {"id": "v_lbl", "type": "LabelDataView", "values": {}},
    ],
    "edges": [
        # int output_count -> float input_base (valid int->float widening)
        {"source": "src", "source_port": "output_count", "target": "calc", "target_port": "input_base"},
        {"source": "src", "source_port": "output_multiplier", "target": "calc", "target_port": "input_multiplier"},
        {"source": "calc", "source_port": "output_score", "target": "fmt", "target_port": "input_score"},
        {"source": "calc", "source_port": "output_summary", "target": "v_json", "target_port": "input_summary"},
        {"source": "fmt", "source_port": "output_label", "target": "v_lbl", "target_port": "input_label"},
    ],
}


def run_headless() -> int:
    # 1. Full synchronous execution via app.runner.run_sync(...)
    full_ctx = app.runner.run_sync(SAMPLE_WORKFLOW)
    print(f"[1] Full run {full_ctx.run_id}: {full_ctx.status} ({full_ctx.passed} passed, {full_ctx.failed} failed)")
    for node_id, rec in full_ctx.records.items():
        print(f"    - {node_id} ({rec.type_name}): {rec.status} in {rec.duration_ms}ms")
    print("    View data keys:", sorted(full_ctx.view_data))

    # 2. Target-node subgraph execution (only runs 'src' and 'calc')
    partial_payload = {**SAMPLE_WORKFLOW, "target_node_id": "calc"}
    partial_ctx = app.runner.run_sync(partial_payload)
    print(f"[2] Subgraph run (target=calc): ran {list(partial_ctx.records)} -> score={partial_ctx.outputs[('calc', 'output_score')]}")
    assert set(partial_ctx.records) == {"src", "calc"}

    # 3. Save with WorkflowStore and execute from disk via app.run_file(...)
    with tempfile.TemporaryDirectory() as tmp_dir:
        store = WorkflowStore(Path(tmp_dir))
        saved = store.save_workflow("score-pipeline", SAMPLE_WORKFLOW)
        flow_path = store.workflows_dir / saved["filename"]
        file_ctx = app.run_file(flow_path)
        print(f"[3] app.run_file('{saved['filename']}'): {file_ctx.status} -> {file_ctx.outputs[('fmt', 'output_label')]}")
        assert file_ctx.failed == 0

    # 4. Compile-time type safety check (float -> int narrowing is rejected with GraphError)
    bad_graph = {
        "version": 1,
        "nodes": [
            {"id": "calc", "type": "ScoreCalculator", "values": {"input_base": 5, "input_multiplier": 1.5}},
            {"id": "src", "type": "MetricInput", "values": {}},
        ],
        "edges": [
            {"source": "calc", "source_port": "output_score", "target": "src", "target_port": "input_count"},
        ],
    }
    try:
        app.runner.run_sync(bad_graph)
    except GraphError as exc:
        print(f"[4] Blocked invalid wire as expected: {exc}")

    return 0


if __name__ == "__main__":
    if "--studio" in sys.argv:
        app.start()
    else:
        raise SystemExit(run_headless())

