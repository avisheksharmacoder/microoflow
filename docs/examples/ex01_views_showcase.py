"""Example 01: Native Output View Mixins (*View) & Pydantic Port Types.

Run in Studio:
    python docs/examples/ex01_views_showcase.py
    # or:
    microoflow serve docs.examples.ex01_views_showcase:app

Run headlessly (executes the built-in SAMPLE_WORKFLOW without opening Studio):
    python docs/examples/ex01_views_showcase.py --headless
"""

from __future__ import annotations

import html
import sys
from dataclasses import dataclass
from typing import Annotated, Any, Optional

from pydantic import BaseModel, Field

from microoflow import (
    App,
    CsvView,
    DataView,
    DictView,
    HTMLView,
    JsonView,
    ListView,
    MarkdownView,
    TableView,
)


@dataclass(frozen=True)
class RunSummaryMeta:
    """Custom Python object rendered by DataView via repr()."""

    environment: str
    total_records: int
    healthy: bool


class ShowcaseConfig(BaseModel):
    """Provides typed inputs showing defaults, Field factories, Annotated, and Optional."""

    input_title: str = "Q4 Service Snapshot"
    input_limit: Annotated[int, Field(ge=1, le=20)] = 4
    input_tags: list[str] = Field(default_factory=lambda: ["api", "core", "payments"])
    input_note: Optional[str] = None
    input1: float = 99.5  # No underscore after 'input' -> UI label stays 'input1'

    output_title: str
    output_limit: int
    output_tags: list[str]
    output_note: str
    output_slo: float

    def execute(self) -> None:
        self.output_title = self.input_title.strip() or "Untitled Snapshot"
        self.output_limit = self.input_limit
        self.output_tags = list(self.input_tags)
        self.output_note = self.input_note or "No operator notes provided."
        self.output_slo = self.input1


class PayloadGenerator(BaseModel):
    """Generates payloads shaped for all 8 native Microoflow *View components."""

    input_title: str
    input_limit: int
    input_tags: list[str]
    input_note: str
    input_slo: float

    output_markdown: str
    output_html: str
    output_csv: str
    output_rows: list[dict[str, Any]]
    output_summary: dict[str, Any]

    def execute(self) -> None:
        all_rows = [
            {"service": "auth-api", "region": "us-east", "rps": 420, "ok": True},
            {"service": "billing-worker", "region": "eu-west", "rps": 185, "ok": True},
            {"service": "search-index", "region": "us-west", "rps": 910, "ok": False},
            {"service": "webhook-relay", "region": "ap-south", "rps": 305, "ok": True},
            {"service": "analytics-etl", "region": "us-east", "rps": 140, "ok": True},
        ]
        rows = all_rows[: self.input_limit]
        healthy_count = sum(1 for row in rows if row["ok"])

        self.output_rows = rows
        self.output_summary = {
            "title": self.input_title,
            "tags": self.input_tags,
            "slo_target": self.input_slo,
            "healthy_services": healthy_count,
            "total_services": len(rows),
            "note": self.input_note,
        }
        self.output_csv = "\n".join(
            [
                "service,region,rps,ok",
                *(f"{r['service']},{r['region']},{r['rps']},{r['ok']}" for r in rows),
            ]
        )
        self.output_markdown = "\n".join(
            [
                f"# {self.input_title}",
                "",
                f"- **SLO Target:** `{self.input_slo}%`",
                f"- **Tags:** {', '.join(f'`{t}`' for t in self.input_tags)}",
                f"- **Healthy Services:** {healthy_count} / {len(rows)}",
                "",
                f"> {self.input_note}",
            ]
        )
        self.output_html = f"""
        <div style="font-family: system-ui, sans-serif; padding: 12px;">
          <h2 style="margin: 0 0 8px;">{html.escape(self.input_title)}</h2>
          <p style="margin: 0 0 10px; color: #475569;">
            SLO Target: <strong>{self.input_slo}%</strong> &middot;
            Healthy: <strong>{healthy_count}/{len(rows)}</strong>
          </p>
          <div style="display: flex; gap: 6px; flex-wrap: wrap;">
            {"".join(f'<span style="background:#e0f2fe;color:#0369a1;padding:2px 8px;border-radius:999px;font-size:12px;">{html.escape(tag)}</span>' for tag in self.input_tags)}
          </div>
        </div>
        """.strip()


class SnapshotFormatter(BaseModel):
    """Produces a JSON string and tuple metadata for JsonView and DataView."""

    input_summary: dict[str, Any]
    output_json_text: str
    output_meta_tuple: Any

    def execute(self) -> None:
        import json

        self.output_json_text = json.dumps(self.input_summary, indent=2)
        meta = RunSummaryMeta(
            environment="production",
            total_records=int(self.input_summary["total_services"]),
            healthy=self.input_summary["healthy_services"] == self.input_summary["total_services"],
        )
        self.output_meta_tuple = (
            self.input_summary["title"],
            self.input_summary["slo_target"],
            meta.healthy,
            meta,
        )


# --- All 8 Native Output View Mixins -----------------------------------------


class ReportMarkdownView(MarkdownView, BaseModel):
    """Renders Markdown reports natively on the canvas and in the expand modal."""

    input_markdown: str


class ReportHtmlView(HTMLView, BaseModel):
    """Renders sandboxed HTML previews plus highlighted source."""

    input_html: str


class RawCsvView(CsvView, BaseModel):
    """Renders line-numbered CSV text with delimiter and dimension stats."""

    input_csv: str


class FormattedJsonView(JsonView, BaseModel):
    """Renders syntax-highlighted JSON from a JSON string, dict, or list."""

    input_json: str


class SummaryDictView(DictView, BaseModel):
    """Renders key/value trees with Python type badges + JSON toggle."""

    input_dict: dict[str, Any]


class TagListView(ListView, BaseModel):
    """Renders indexed Python lists + JSON toggle."""

    input_items: list[str]


class InteractiveTableView(TableView, BaseModel):
    """Pass-through TableView: displays an interactive table AND forwards rows downstream."""

    input_rows: list[dict[str, Any]]
    output_rows: list[dict[str, Any]]


class MetaDataView(DataView, BaseModel):
    """Renders scalars, None, tuples, and arbitrary Python objects."""

    input_value: Any


class RowCountNode(BaseModel):
    """Consumes rows passed through InteractiveTableView to prove pass-through wiring."""

    input_rows: list[dict[str, Any]]
    output_total_rps: int

    def execute(self) -> None:
        self.output_total_rps = sum(int(row["rps"]) for row in self.input_rows)


class TotalRpsView(DataView, BaseModel):
    """Displays the final integer RPS sum."""

    input_rps: int


app = App(title="Microoflow 8-View Showcase").register(
    ShowcaseConfig,
    PayloadGenerator,
    SnapshotFormatter,
    ReportMarkdownView,
    ReportHtmlView,
    RawCsvView,
    FormattedJsonView,
    SummaryDictView,
    TagListView,
    InteractiveTableView,
    MetaDataView,
    RowCountNode,
    TotalRpsView,
)


SAMPLE_WORKFLOW: dict[str, Any] = {
    "version": 1,
    "nodes": [
        {"id": "cfg", "type": "ShowcaseConfig", "values": {"input_limit": 4}},
        {"id": "gen", "type": "PayloadGenerator", "values": {}},
        {"id": "fmt", "type": "SnapshotFormatter", "values": {}},
        {"id": "v_md", "type": "ReportMarkdownView", "values": {}},
        {"id": "v_html", "type": "ReportHtmlView", "values": {}},
        {"id": "v_csv", "type": "RawCsvView", "values": {}},
        {"id": "v_json", "type": "FormattedJsonView", "values": {}},
        {"id": "v_dict", "type": "SummaryDictView", "values": {}},
        {"id": "v_list", "type": "TagListView", "values": {}},
        {"id": "v_tbl", "type": "InteractiveTableView", "values": {}},
        {"id": "v_meta", "type": "MetaDataView", "values": {}},
        {"id": "cnt", "type": "RowCountNode", "values": {}},
        {"id": "v_rps", "type": "TotalRpsView", "values": {}},
    ],
    "edges": [
        {"source": "cfg", "source_port": "output_title", "target": "gen", "target_port": "input_title"},
        {"source": "cfg", "source_port": "output_limit", "target": "gen", "target_port": "input_limit"},
        {"source": "cfg", "source_port": "output_tags", "target": "gen", "target_port": "input_tags"},
        {"source": "cfg", "source_port": "output_note", "target": "gen", "target_port": "input_note"},
        {"source": "cfg", "source_port": "output_slo", "target": "gen", "target_port": "input_slo"},
        {"source": "gen", "source_port": "output_summary", "target": "fmt", "target_port": "input_summary"},
        {"source": "gen", "source_port": "output_markdown", "target": "v_md", "target_port": "input_markdown"},
        {"source": "gen", "source_port": "output_html", "target": "v_html", "target_port": "input_html"},
        {"source": "gen", "source_port": "output_csv", "target": "v_csv", "target_port": "input_csv"},
        {"source": "fmt", "source_port": "output_json_text", "target": "v_json", "target_port": "input_json"},
        {"source": "gen", "source_port": "output_summary", "target": "v_dict", "target_port": "input_dict"},
        {"source": "cfg", "source_port": "output_tags", "target": "v_list", "target_port": "input_items"},
        {"source": "gen", "source_port": "output_rows", "target": "v_tbl", "target_port": "input_rows"},
        {"source": "fmt", "source_port": "output_meta_tuple", "target": "v_meta", "target_port": "input_value"},
        {"source": "v_tbl", "source_port": "output_rows", "target": "cnt", "target_port": "input_rows"},
        {"source": "cnt", "source_port": "output_total_rps", "target": "v_rps", "target_port": "input_rps"},
    ],
}


def run_headless() -> int:
    ctx = app.runner.run_sync(SAMPLE_WORKFLOW)
    print(f"Run {ctx.run_id}: {ctx.status} ({ctx.passed} passed, {ctx.failed} failed)")
    print("Total RPS via TableView pass-through:", ctx.outputs.get(("cnt", "output_total_rps")))
    print("View nodes captured:", sorted(ctx.view_data))
    return 0 if ctx.failed == 0 else 1


if __name__ == "__main__":
    if "--headless" in sys.argv:
        raise SystemExit(run_headless())
    app.start()
