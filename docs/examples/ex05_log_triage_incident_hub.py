"""Example 05 (Real-World Complex): Production Log Triage & Incident Command Hub.

Why this beats traditional workflow tools (n8n, Node-RED, Airflow, glue scripts):
- Author complex regex parsing, percentile math (p95), root-cause correlation,
  runbook matching, and HTML dashboard generation in pure, type-checked Python
  instead of cramped JSON/eval expressions.
- Get an instant 5-panel interactive Incident Command UI in Studio (sortable SLA
  Table, rendered Markdown runbook, sandboxed HTML status board, webhook JSON,
  and typed Dict tree) with zero frontend code.
- Re-run just downstream analysis nodes (`target_node_id`) after tweaking thresholds,
  or run the exact same file headlessly in CI/on-call cron jobs (`--headless`).

Run in Studio:
    python docs/examples/ex05_log_triage_incident_hub.py

Run headlessly:
    python docs/examples/ex05_log_triage_incident_hub.py --headless
"""

from __future__ import annotations

import asyncio
import html
import math
import re
import sys
from collections import defaultdict
from typing import Annotated, Any

from pydantic import BaseModel, Field

from microoflow import App, DictView, HTMLView, JsonView, MarkdownView, TableView

SAMPLE_PROD_LOGS = """2026-12-03T18:01:02Z service=api-gateway level=INFO status=200 latency_ms=28 trace=tr-901 msg="GET /v1/catalog ok"
2026-12-03T18:01:05Z service=auth-service level=INFO status=200 latency_ms=19 trace=tr-902 msg="token verified"
2026-12-03T18:01:09Z service=payments-db level=ERROR status=500 latency_ms=1840 trace=tr-903 msg="deadlock detected on table ledger_entries"
2026-12-03T18:01:12Z service=api-gateway level=ERROR status=504 latency_ms=2510 trace=tr-904 msg="upstream timeout calling payments-db"
2026-12-03T18:01:14Z service=payments-db level=ERROR status=500 latency_ms=2120 trace=tr-905 msg="deadlock detected on table ledger_entries"
2026-12-03T18:01:17Z service=checkout-worker level=WARN status=429 latency_ms=640 trace=tr-906 msg="retry queue depth 412 exceeding soft limit"
2026-12-03T18:01:19Z service=auth-service level=WARN status=401 latency_ms=32 trace=tr-907 msg="burst invalid signature from ip 203.0.113.42"
2026-12-03T18:01:21Z service=api-gateway level=ERROR status=502 latency_ms=1990 trace=tr-908 msg="upstream timeout calling payments-db"
2026-12-03T18:01:23Z service=payments-db level=ERROR status=500 latency_ms=2390 trace=tr-909 msg="connection pool exhausted (active=64/64)"
2026-12-03T18:01:26Z service=checkout-worker level=INFO status=200 latency_ms=88 trace=tr-910 msg="order finalized"
2026-12-03T18:01:29Z service=search-index level=INFO status=200 latency_ms=41 trace=tr-911 msg="query cache hit"
2026-12-03T18:01:31Z service=api-gateway level=INFO status=200 latency_ms=34 trace=tr-912 msg="GET /v1/profile ok"
MALFORMED_LINE_WITHOUT_KV_FIELDS
"""

_LOG_LINE_RE = re.compile(
    r"^(?P<ts>\S+)\s+"
    r"service=(?P<service>\S+)\s+"
    r"level=(?P<level>\S+)\s+"
    r"status=(?P<status>\d+)\s+"
    r"latency_ms=(?P<latency_ms>\d+)\s+"
    r"trace=(?P<trace>\S+)\s+"
    r'msg="(?P<msg>[^"]*)"$'
)

_RUNBOOKS: dict[str, dict[str, Any]] = {
    "DB_LOCK_OR_POOL": {
        "title": "Database Deadlock & Pool Saturation",
        "owner": "Payments Data SRE",
        "severity": "SEV-1",
        "actions": [
            "Inspect `pg_stat_activity` for long-running transactions on `ledger_entries`.",
            "Temporarily increase connection pool ceiling or shed non-critical batch writers.",
            "Verify downstream `api-gateway` circuit breaker is tripping cleanly instead of queueing.",
        ],
    },
    "UPSTREAM_TIMEOUT": {
        "title": "API Gateway Upstream Timeout Cascade",
        "owner": "Edge & Gateway Team",
        "severity": "SEV-2",
        "actions": [
            "Confirm upstream dependency (`payments-db`) recovery before lifting rate limits.",
            "Enable stale-while-revalidate fallback on read-mostly endpoints.",
        ],
    },
    "QUEUE_BACKPRESSURE": {
        "title": "Worker Queue Backpressure",
        "owner": "Checkout Platform",
        "severity": "SEV-3",
        "actions": [
            "Scale `checkout-worker` consumer replicas and monitor retry DLQ growth.",
        ],
    },
    "AUTH_ANOMALY": {
        "title": "Authentication Signature Burst",
        "owner": "Security Ops",
        "severity": "SEV-3",
        "actions": [
            "Check WAF/edge rate limiter rules for source `203.0.113.42`.",
        ],
    },
}


def _percentile(values: list[int], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(0, min(len(ordered) - 1, math.ceil((pct / 100.0) * len(ordered)) - 1))
    return float(ordered[rank])


def _classify_event(msg: str, status: int) -> str:
    low = msg.lower()
    if "deadlock" in low or "pool exhausted" in low:
        return "DB_LOCK_OR_POOL"
    if "upstream timeout" in low or status in (502, 504):
        return "UPSTREAM_TIMEOUT"
    if "queue depth" in low or status == 429:
        return "QUEUE_BACKPRESSURE"
    if "invalid signature" in low or status == 401:
        return "AUTH_ANOMALY"
    return "GENERIC_ERROR"


class LogStreamSource(BaseModel):
    """Provides raw production log lines and SLA thresholds for triage."""

    input_raw_logs: str = SAMPLE_PROD_LOGS
    input_max_error_pct: Annotated[float, Field(gt=0, le=100)] = 15.0
    input_p95_sla_ms: Annotated[int, Field(ge=10, le=60000)] = 500

    output_raw_logs: str
    output_max_error_pct: float
    output_p95_sla_ms: int

    def execute(self) -> None:
        self.output_raw_logs = self.input_raw_logs
        self.output_max_error_pct = self.input_max_error_pct
        self.output_p95_sla_ms = self.input_p95_sla_ms


class AsyncLogParser(BaseModel):
    """Parses raw log lines asynchronously into structured telemetry events."""

    input_raw_logs: str

    output_events: list[dict[str, Any]]
    output_parse_stats: dict[str, Any]

    async def execute(self) -> None:
        # Yield to the event loop as a realistic async ingestion step would
        await asyncio.sleep(0.01)

        events: list[dict[str, Any]] = []
        malformed = 0

        for line_no, raw_line in enumerate(self.input_raw_logs.splitlines(), start=1):
            line = raw_line.strip()
            if not line:
                continue
            match = _LOG_LINE_RE.match(line)
            if not match:
                malformed += 1
                print(f"[AsyncLogParser] Line {line_no} malformed: {line[:80]}", file=sys.stderr)
                continue

            data = match.groupdict()
            events.append(
                {
                    "ts": data["ts"],
                    "service": data["service"],
                    "level": data["level"].upper(),
                    "status": int(data["status"]),
                    "latency_ms": int(data["latency_ms"]),
                    "trace": data["trace"],
                    "msg": data["msg"],
                }
            )

        print(f"[AsyncLogParser] Parsed {len(events)} events ({malformed} malformed)")
        self.output_events = events
        self.output_parse_stats = {
            "parsed_events": len(events),
            "malformed_lines": malformed,
        }


class ServiceSliAnalyzer(BaseModel):
    """Computes per-service request volume, error rates, and p95/max latencies."""

    input_events: list[dict[str, Any]]
    input_max_error_pct: float = 15.0
    input_p95_sla_ms: int = 500

    output_service_table: list[dict[str, Any]]
    output_health_summary: dict[str, Any]

    def execute(self) -> None:
        by_svc: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for ev in self.input_events:
            by_svc[ev["service"]].append(ev)

        rows: list[dict[str, Any]] = []
        breached_services: list[str] = []

        for service, evs in sorted(by_svc.items()):
            latencies = [int(e["latency_ms"]) for e in evs]
            errors = [e for e in evs if e["level"] == "ERROR" or int(e["status"]) >= 500]
            warns = [e for e in evs if e["level"] == "WARN"]
            err_pct = round((len(errors) / len(evs)) * 100.0, 1)
            p95 = round(_percentile(latencies, 95.0), 1)
            max_lat = max(latencies)
            sla_breach = err_pct > self.input_max_error_pct or p95 > self.input_p95_sla_ms
            if sla_breach:
                breached_services.append(service)

            rows.append(
                {
                    "service": service,
                    "requests": len(evs),
                    "errors": len(errors),
                    "warns": len(warns),
                    "error_pct": err_pct,
                    "p95_ms": p95,
                    "max_ms": max_lat,
                    "sla_status": "BREACH" if sla_breach else "OK",
                }
            )

        rows.sort(key=lambda r: (r["sla_status"] != "BREACH", -r["error_pct"], -r["p95_ms"]))
        self.output_service_table = rows
        self.output_health_summary = {
            "total_services": len(rows),
            "breached_services": breached_services,
            "overall_status": "INCIDENT" if breached_services else "HEALTHY",
            "thresholds": {
                "max_error_pct": self.input_max_error_pct,
                "p95_sla_ms": self.input_p95_sla_ms,
            },
        }


class IncidentCorrelator(BaseModel):
    """Clusters failing events into root-cause signatures and emits a webhook payload."""

    input_events: list[dict[str, Any]]
    input_health_summary: dict[str, Any]
    input_parse_stats: dict[str, Any]

    output_incidents: list[dict[str, Any]]
    output_webhook_json: dict[str, Any]

    def execute(self) -> None:
        clusters: dict[tuple[str, str], dict[str, Any]] = {}
        for ev in self.input_events:
            if ev["level"] not in ("ERROR", "WARN") and int(ev["status"]) < 400:
                continue
            code = _classify_event(ev["msg"], int(ev["status"]))
            key = (ev["service"], code)
            bucket = clusters.setdefault(
                key,
                {
                    "service": ev["service"],
                    "signature": code,
                    "occurrences": 0,
                    "max_latency_ms": 0,
                    "sample_traces": [],
                    "sample_message": ev["msg"],
                },
            )
            bucket["occurrences"] += 1
            bucket["max_latency_ms"] = max(bucket["max_latency_ms"], int(ev["latency_ms"]))
            if len(bucket["sample_traces"]) < 3:
                bucket["sample_traces"].append(ev["trace"])

        incidents = sorted(
            clusters.values(),
            key=lambda item: (-item["occurrences"], -item["max_latency_ms"]),
        )
        self.output_incidents = incidents
        self.output_webhook_json = {
            "event_type": "microoflow.incident.triage",
            "status": self.input_health_summary["overall_status"],
            "breached_services": self.input_health_summary["breached_services"],
            "parse_stats": self.input_parse_stats,
            "incident_count": len(incidents),
            "top_incidents": incidents[:5],
        }


class RunbookAndDashboardBuilder(BaseModel):
    """Generates an executive Markdown post-mortem brief and static HTML war-room board."""

    input_service_table: list[dict[str, Any]]
    input_incidents: list[dict[str, Any]]
    input_health_summary: dict[str, Any]

    output_markdown: str
    output_html: str

    def execute(self) -> None:
        status = self.input_health_summary["overall_status"]
        breached = self.input_health_summary["breached_services"]

        md = [
            f"# Incident Triage Brief — `{status}`",
            "",
            f"- **Breached Services:** {', '.join(f'`{s}`' for s in breached) or 'None'}",
            f"- **Distinct Incident Signatures:** {len(self.input_incidents)}",
            "",
            "## Matched Runbooks & Actions",
            "",
        ]
        seen_codes: set[str] = set()
        for inc in self.input_incidents:
            code = inc["signature"]
            if code in seen_codes or code not in _RUNBOOKS:
                continue
            seen_codes.add(code)
            rb = _RUNBOOKS[code]
            md.append(f"### [{rb['severity']}] {rb['title']} (`{inc['service']}`)")
            md.append(f"- **Owner:** {rb['owner']} | **Occurrences:** {inc['occurrences']} | **Max Latency:** `{inc['max_latency_ms']} ms`")
            for step in rb["actions"]:
                md.append(f"  - {step}")
            md.append("")

        self.output_markdown = "\n".join(md)

        badge_bg = "#fee2e2" if status == "INCIDENT" else "#dcfce7"
        badge_fg = "#b91c1c" if status == "INCIDENT" else "#15803d"
        svc_rows_html = "".join(
            (
                "<tr>"
                f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;font-weight:600;'>{html.escape(str(r['service']))}</td>"
                f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>{r['error_pct']}%</td>"
                f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>{r['p95_ms']} ms</td>"
                f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;'>"
                f"<span style='padding:2px 6px;border-radius:4px;font-size:11px;font-weight:700;"
                f"background:{'#fee2e2' if r['sla_status']=='BREACH' else '#dcfce7'};"
                f"color:{'#b91c1c' if r['sla_status']=='BREACH' else '#15803d'};'>{r['sla_status']}</span>"
                "</td></tr>"
            )
            for r in self.input_service_table
        )
        self.output_html = (
            "<div style='font-family:system-ui,sans-serif;padding:12px;'>"
            "<div style='display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;'>"
            "<h3 style='margin:0;'>Service Health Board</h3>"
            f"<span style='background:{badge_bg};color:{badge_fg};padding:3px 10px;border-radius:999px;font-weight:700;font-size:12px;'>{html.escape(status)}</span>"
            "</div>"
            "<table style='width:100%;border-collapse:collapse;font-size:12px;text-align:left;'>"
            "<thead><tr style='background:#f8fafc;'>"
            "<th style='padding:6px 8px;'>Service</th><th style='padding:6px 8px;'>Err %</th>"
            "<th style='padding:6px 8px;'>p95</th><th style='padding:6px 8px;'>SLA</th>"
            f"</tr></thead><tbody>{svc_rows_html}</tbody></table></div>"
        )


# --- Native 5-Panel Incident Dashboard Views ---------------------------------


class ServiceSlaTableView(TableView, BaseModel):
    """Interactive SLA table with modal search & column sorting."""

    input_rows: list[dict[str, Any]]


class IncidentBriefView(MarkdownView, BaseModel):
    """Rendered runbook & post-mortem brief."""

    input_markdown: str


class WarRoomBoardView(HTMLView, BaseModel):
    """Sanitized live HTML status board."""

    input_html: str


class WebhookPayloadView(JsonView, BaseModel):
    """Formatted JSON alert payload ready for PagerDuty / Slack."""

    input_payload: dict[str, Any]


class HealthTreeView(DictView, BaseModel):
    """Typed dictionary snapshot of overall service health."""

    input_health: dict[str, Any]


app = App(title="Incident Triage & Runbook Hub").register(
    LogStreamSource,
    AsyncLogParser,
    ServiceSliAnalyzer,
    IncidentCorrelator,
    RunbookAndDashboardBuilder,
    ServiceSlaTableView,
    IncidentBriefView,
    WarRoomBoardView,
    WebhookPayloadView,
    HealthTreeView,
)


SAMPLE_WORKFLOW: dict[str, Any] = {
    "version": 1,
    "nodes": [
        {"id": "src", "type": "LogStreamSource", "values": {}},
        {"id": "parse", "type": "AsyncLogParser", "values": {}},
        {"id": "sli", "type": "ServiceSliAnalyzer", "values": {}},
        {"id": "corr", "type": "IncidentCorrelator", "values": {}},
        {"id": "build", "type": "RunbookAndDashboardBuilder", "values": {}},
        {"id": "v_tbl", "type": "ServiceSlaTableView", "values": {}},
        {"id": "v_md", "type": "IncidentBriefView", "values": {}},
        {"id": "v_html", "type": "WarRoomBoardView", "values": {}},
        {"id": "v_json", "type": "WebhookPayloadView", "values": {}},
        {"id": "v_dict", "type": "HealthTreeView", "values": {}},
    ],
    "edges": [
        {"source": "src", "source_port": "output_raw_logs", "target": "parse", "target_port": "input_raw_logs"},
        {"source": "parse", "source_port": "output_events", "target": "sli", "target_port": "input_events"},
        {"source": "src", "source_port": "output_max_error_pct", "target": "sli", "target_port": "input_max_error_pct"},
        {"source": "src", "source_port": "output_p95_sla_ms", "target": "sli", "target_port": "input_p95_sla_ms"},
        {"source": "parse", "source_port": "output_events", "target": "corr", "target_port": "input_events"},
        {"source": "sli", "source_port": "output_health_summary", "target": "corr", "target_port": "input_health_summary"},
        {"source": "parse", "source_port": "output_parse_stats", "target": "corr", "target_port": "input_parse_stats"},
        {"source": "sli", "source_port": "output_service_table", "target": "build", "target_port": "input_service_table"},
        {"source": "corr", "source_port": "output_incidents", "target": "build", "target_port": "input_incidents"},
        {"source": "sli", "source_port": "output_health_summary", "target": "build", "target_port": "input_health_summary"},
        {"source": "sli", "source_port": "output_service_table", "target": "v_tbl", "target_port": "input_rows"},
        {"source": "build", "source_port": "output_markdown", "target": "v_md", "target_port": "input_markdown"},
        {"source": "build", "source_port": "output_html", "target": "v_html", "target_port": "input_html"},
        {"source": "corr", "source_port": "output_webhook_json", "target": "v_json", "target_port": "input_payload"},
        {"source": "sli", "source_port": "output_health_summary", "target": "v_dict", "target_port": "input_health"},
    ],
}


def run_headless() -> int:
    ctx = app.runner.run_sync(SAMPLE_WORKFLOW)
    print(f"Run {ctx.run_id}: {ctx.status} ({ctx.passed} passed, {ctx.failed} failed)")
    summary = ctx.outputs.get(("sli", "output_health_summary"), {})
    print("Health Summary:", summary)
    print("Top Incident:", (ctx.outputs.get(("corr", "output_incidents")) or [None])[0])
    return 0 if ctx.failed == 0 else 1


if __name__ == "__main__":
    if "--headless" in sys.argv:
        raise SystemExit(run_headless())
    app.start()

