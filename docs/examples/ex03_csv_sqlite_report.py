"""Example 03: Multi-Step CSV -> In-Memory SQLite ETL & Multi-View Reporting.

Demonstrates:
1. Using standard library modules (`csv`, `sqlite3`, `html`) inside typed nodes.
2. Keeping helper functions/queries outside BaseModel instances (since Microoflow
   constructs a fresh node instance per run).
3. Feeding one aggregated dataset into TableView, MarkdownView, HTMLView, and JsonView.

Run in Studio:
    python docs/examples/ex03_csv_sqlite_report.py

Run headlessly:
    python docs/examples/ex03_csv_sqlite_report.py --headless
"""

from __future__ import annotations

import csv
import html
import io
import sqlite3
import sys
from typing import Annotated, Any

from pydantic import BaseModel, Field

from microoflow import App, HTMLView, JsonView, MarkdownView, TableView

DEFAULT_ORDERS_CSV = """order_id,customer,region,category,amount_usd,status
1001,Acme Corp,North America,Cloud,1250.00,paid
1002,Nordic Labs,Europe,Support,480.50,paid
1003,Kumo Retail,Asia,Cloud,2190.00,paid
1004,Acme Corp,North America,Analytics,890.00,refunded
1005,Solstice Bio,Europe,Cloud,3400.00,paid
1006,Vega Freight,North America,Support,610.00,paid
1007,Kumo Retail,Asia,Analytics,1520.25,paid
1008,Helios Media,Europe,Analytics,730.00,cancelled
"""


def _query_sqlite_summary(rows: list[dict[str, Any]], *, paid_only: bool) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Loads normalized order dicts into an isolated in-memory SQLite DB and aggregates."""
    with sqlite3.connect(":memory:") as conn:
        conn.row_factory = sqlite3.Row
        conn.execute(
            """
            CREATE TABLE orders (
                order_id INTEGER PRIMARY KEY,
                customer TEXT NOT NULL,
                region TEXT NOT NULL,
                category TEXT NOT NULL,
                amount_usd REAL NOT NULL,
                status TEXT NOT NULL
            )
            """
        )
        conn.executemany(
            """
            INSERT INTO orders (order_id, customer, region, category, amount_usd, status)
            VALUES (:order_id, :customer, :region, :category, :amount_usd, :status)
            """,
            rows,
        )

        where_clause = "WHERE status = 'paid'" if paid_only else ""
        grouped = conn.execute(
            f"""
            SELECT
                region,
                category,
                COUNT(*) AS order_count,
                ROUND(SUM(amount_usd), 2) AS total_usd,
                ROUND(AVG(amount_usd), 2) AS avg_usd
            FROM orders
            {where_clause}
            GROUP BY region, category
            ORDER BY total_usd DESC
            """
        ).fetchall()

        totals = conn.execute(
            f"""
            SELECT
                COUNT(*) AS orders,
                COUNT(DISTINCT customer) AS unique_customers,
                ROUND(COALESCE(SUM(amount_usd), 0), 2) AS gross_revenue_usd
            FROM orders
            {where_clause}
            """
        ).fetchone()

        return [dict(r) for r in grouped], dict(totals)


class OrdersCsvSource(BaseModel):
    """Provides raw CSV order records for downstream ingestion."""

    input_csv: str = DEFAULT_ORDERS_CSV
    output_csv: str

    def execute(self) -> None:
        self.output_csv = self.input_csv.strip()


class OrderCsvParser(BaseModel):
    """Parses and validates CSV order rows, skipping malformed entries."""

    input_csv: str
    input_min_amount: Annotated[float, Field(ge=0)] = 0.0

    output_rows: list[dict[str, Any]]
    output_rejected_count: int

    def execute(self) -> None:
        reader = csv.DictReader(io.StringIO(self.input_csv))
        valid: list[dict[str, Any]] = []
        rejected = 0

        for idx, raw in enumerate(reader, start=2):
            try:
                amount = float(raw["amount_usd"])
                if amount < self.input_min_amount:
                    continue
                valid.append(
                    {
                        "order_id": int(raw["order_id"]),
                        "customer": raw["customer"].strip(),
                        "region": raw["region"].strip(),
                        "category": raw["category"].strip(),
                        "amount_usd": amount,
                        "status": raw["status"].strip().lower(),
                    }
                )
            except (KeyError, TypeError, ValueError) as exc:
                rejected += 1
                print(f"[OrderCsvParser] Skipping row {idx}: {exc}", file=sys.stderr)

        print(f"[OrderCsvParser] Parsed {len(valid)} valid rows ({rejected} rejected)")
        self.output_rows = valid
        self.output_rejected_count = rejected


class SqliteRevenueAggregator(BaseModel):
    """Aggregates order revenue by region and category using in-memory SQLite."""

    input_rows: list[dict[str, Any]]
    input_paid_only: bool = True

    output_breakdown: list[dict[str, Any]]
    output_kpis: dict[str, Any]

    def execute(self) -> None:
        breakdown, kpis = _query_sqlite_summary(
            self.input_rows,
            paid_only=self.input_paid_only,
        )
        kpis["paid_only"] = self.input_paid_only
        self.output_breakdown = breakdown
        self.output_kpis = kpis


class ReportPublisher(BaseModel):
    """Builds Markdown and static HTML executive summaries from aggregated SQLite metrics."""

    input_breakdown: list[dict[str, Any]]
    input_kpis: dict[str, Any]

    output_markdown: str
    output_html: str

    def execute(self) -> None:
        kpis = self.input_kpis
        rows = self.input_breakdown
        top = rows[0] if rows else {"region": "N/A", "category": "N/A", "total_usd": 0.0}

        md_lines = [
            "# Revenue & Order Summary",
            "",
            f"- **Filter:** `{'Paid orders only' if kpis.get('paid_only') else 'All statuses'}`",
            f"- **Orders Count:** {kpis.get('orders', 0)}",
            f"- **Unique Customers:** {kpis.get('unique_customers', 0)}",
            f"- **Gross Revenue:** `${kpis.get('gross_revenue_usd', 0):,.2f}`",
            f"- **Top Segment:** {top['region']} / {top['category']} (`${top['total_usd']:,.2f}`)",
        ]
        self.output_markdown = "\n".join(md_lines)

        bars = "".join(
            (
                f"<div style='margin:6px 0;'>"
                f"<div style='display:flex;justify-content:space-between;font-size:12px;'>"
                f"<span>{html.escape(str(r['region']))} &middot; {html.escape(str(r['category']))}</span>"
                f"<strong>${r['total_usd']:,.2f}</strong></div>"
                f"<div style='background:#e2e8f0;border-radius:4px;height:6px;margin-top:3px;'>"
                f"<div style='background:#0284c7;height:6px;border-radius:4px;width:{min(100, int((r['total_usd'] / max(top['total_usd'], 1)) * 100))}%;'></div>"
                f"</div></div>"
            )
            for r in rows[:5]
        )
        self.output_html = (
            "<div style='font-family:system-ui,sans-serif;padding:12px;'>"
            "<h3 style='margin:0 0 8px;'>Revenue Breakdown</h3>"
            f"<div style='font-size:13px;margin-bottom:10px;'>Gross: <strong>${kpis.get('gross_revenue_usd', 0):,.2f}</strong>"
            f" &middot; Orders: <strong>{kpis.get('orders', 0)}</strong></div>"
            f"{bars}</div>"
        )


class BreakdownTableView(TableView, BaseModel):
    """Sortable, searchable breakdown table in Studio."""

    input_rows: list[dict[str, Any]]


class SummaryMarkdownView(MarkdownView, BaseModel):
    """Rendered Markdown revenue brief."""

    input_markdown: str


class SummaryHtmlView(HTMLView, BaseModel):
    """Static sandboxed HTML KPI bar chart."""

    input_html: str


class KpisJsonView(JsonView, BaseModel):
    """Formatted JSON KPI summary."""

    input_kpis: dict[str, Any]


app = App(title="CSV -> SQLite Revenue Studio").register(
    OrdersCsvSource,
    OrderCsvParser,
    SqliteRevenueAggregator,
    ReportPublisher,
    BreakdownTableView,
    SummaryMarkdownView,
    SummaryHtmlView,
    KpisJsonView,
)


SAMPLE_WORKFLOW: dict[str, Any] = {
    "version": 1,
    "nodes": [
        {"id": "src", "type": "OrdersCsvSource", "values": {}},
        {"id": "parse", "type": "OrderCsvParser", "values": {"input_min_amount": 0}},
        {"id": "agg", "type": "SqliteRevenueAggregator", "values": {"input_paid_only": True}},
        {"id": "pub", "type": "ReportPublisher", "values": {}},
        {"id": "v_tbl", "type": "BreakdownTableView", "values": {}},
        {"id": "v_md", "type": "SummaryMarkdownView", "values": {}},
        {"id": "v_html", "type": "SummaryHtmlView", "values": {}},
        {"id": "v_json", "type": "KpisJsonView", "values": {}},
    ],
    "edges": [
        {"source": "src", "source_port": "output_csv", "target": "parse", "target_port": "input_csv"},
        {"source": "parse", "source_port": "output_rows", "target": "agg", "target_port": "input_rows"},
        {"source": "agg", "source_port": "output_breakdown", "target": "pub", "target_port": "input_breakdown"},
        {"source": "agg", "source_port": "output_kpis", "target": "pub", "target_port": "input_kpis"},
        {"source": "agg", "source_port": "output_breakdown", "target": "v_tbl", "target_port": "input_rows"},
        {"source": "pub", "source_port": "output_markdown", "target": "v_md", "target_port": "input_markdown"},
        {"source": "pub", "source_port": "output_html", "target": "v_html", "target_port": "input_html"},
        {"source": "agg", "source_port": "output_kpis", "target": "v_json", "target_port": "input_kpis"},
    ],
}


def run_headless() -> int:
    ctx = app.runner.run_sync(SAMPLE_WORKFLOW)
    print(f"Run {ctx.run_id}: {ctx.status} ({ctx.passed} passed, {ctx.failed} failed)")
    print("KPIs:", ctx.outputs.get(("agg", "output_kpis")))
    return 0 if ctx.failed == 0 else 1


if __name__ == "__main__":
    if "--headless" in sys.argv:
        raise SystemExit(run_headless())
    app.start()

