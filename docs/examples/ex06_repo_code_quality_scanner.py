"""Example 06 (Real-World Complex): Python Codebase AST & Architecture Audit Studio.

Why this beats traditional workflow tools by a large margin:
- Uses Python's native `ast` module directly inside workflow nodes to inspect real
  `.py` files in your local workspace (LOC, max AST nesting depth, docstring
  coverage, async/sync functions, and module import fan-in).
- Streams live interactive Studio views (searchable hotspot TableView with
  pass-through to a Quality Gate check, CSV export, import dependency DictView,
  Markdown audit report, HTML scorecard, and tuple DataView) without writing a
  single line of frontend UI code.
- Lets you tweak thresholds in `RiskAndGateScorer` and click `⋯ -> Run Node` in
  Studio to re-score cached upstream AST results, OR run it in CI (`--headless`).

Run in Studio:
    python docs/examples/ex06_repo_code_quality_scanner.py

Run headlessly:
    python docs/examples/ex06_repo_code_quality_scanner.py --headless
"""

from __future__ import annotations

import ast
import asyncio
import csv
import html
import io
import os
import sys
from collections import Counter
from pathlib import Path
from typing import Annotated, Any

from pydantic import BaseModel, Field

from microoflow import (
    App,
    CsvView,
    DataView,
    DictView,
    HTMLView,
    MarkdownView,
    TableView,
)

IGNORED_DIRS = frozenset(
    {".git", ".venv", "venv", "env", "__pycache__", ".pytest_cache", "build", "dist", "node_modules"}
)


def _resolve_target_dir(raw_dir: str) -> Path:
    candidate = Path(raw_dir.strip() or ".")
    if candidate.is_dir():
        return candidate.resolve()
    repo_fallback = Path(__file__).resolve().parents[2] / candidate
    if repo_fallback.is_dir():
        return repo_fallback.resolve()
    raise FileNotFoundError(f"Target Python directory not found: '{raw_dir}'")


def _max_ast_depth(node: ast.AST, depth: int = 0) -> int:
    block_nodes = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, ast.Match)
    next_depth = depth + 1 if isinstance(node, block_nodes) else depth
    children = list(ast.iter_child_nodes(node))
    if not children:
        return next_depth
    return max(_max_ast_depth(child, next_depth) for child in children)


def _analyze_python_file(path: Path, root: Path) -> dict[str, Any]:
    source = path.read_text(encoding="utf-8", errors="replace")
    tree = ast.parse(source, filename=str(path))
    rel = path.relative_to(root).as_posix()

    classes = 0
    functions = 0
    async_functions = 0
    documented_symbols = 0
    imports: list[str] = []

    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef):
            classes += 1
            if ast.get_docstring(node):
                documented_symbols += 1
        elif isinstance(node, ast.FunctionDef):
            functions += 1
            if ast.get_docstring(node):
                documented_symbols += 1
        elif isinstance(node, ast.AsyncFunctionDef):
            async_functions += 1
            if ast.get_docstring(node):
                documented_symbols += 1
        elif isinstance(node, ast.Import):
            for alias in node.names:
                imports.append(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            imports.append(node.module.split(".")[0])

    total_symbols = classes + functions + async_functions
    doc_pct = round((documented_symbols / total_symbols) * 100.0, 1) if total_symbols else 100.0
    loc = sum(1 for line in source.splitlines() if line.strip())
    max_depth = _max_ast_depth(tree)

    return {
        "file": rel,
        "loc": loc,
        "classes": classes,
        "functions": functions + async_functions,
        "async_fns": async_functions,
        "max_nesting": max_depth,
        "docstring_pct": doc_pct,
        "imports": sorted(set(imports)),
    }


class WorkspaceTarget(BaseModel):
    """Discovers Python source files inside a directory while skipping virtualenvs/caches."""

    input_target_dir: str = "microoflow"
    input_max_files: Annotated[int, Field(ge=1, le=500)] = 80

    output_root: str
    output_files: list[str]

    def execute(self) -> None:
        root = _resolve_target_dir(self.input_target_dir)
        found: list[str] = []
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS and not d.endswith(".egg-info"))
            for fname in sorted(filenames):
                if fname.endswith(".py"):
                    found.append(str(Path(dirpath) / fname))
                    if len(found) >= self.input_max_files:
                        break
            if len(found) >= self.input_max_files:
                break

        if not found:
            raise ValueError(f"No Python files found under '{root}'.")
        print(f"[WorkspaceTarget] Found {len(found)} Python files under {root}")
        self.output_root = str(root)
        self.output_files = found


class PythonAstScanner(BaseModel):
    """Parses each discovered Python file using stdlib `ast` to extract structural metrics."""

    input_root: str
    input_files: list[str]

    output_file_metrics: list[dict[str, Any]]
    output_import_map: dict[str, list[str]]

    async def execute(self) -> None:
        await asyncio.sleep(0)
        root = Path(self.input_root)
        metrics: list[dict[str, Any]] = []
        import_map: dict[str, list[str]] = {}

        for raw_file in self.input_files:
            path = Path(raw_file)
            try:
                info = _analyze_python_file(path, root)
            except SyntaxError as exc:
                print(f"[PythonAstScanner] SyntaxError in {path.name}: {exc}", file=sys.stderr)
                continue
            import_map[info["file"]] = info.pop("imports")
            metrics.append(info)

        self.output_file_metrics = metrics
        self.output_import_map = import_map


class RiskAndGateScorer(BaseModel):
    """Scores complexity hotspots, computes module fan-in, and renders CSV export."""

    input_file_metrics: list[dict[str, Any]]
    input_import_map: dict[str, list[str]]
    input_max_nesting_warn: Annotated[int, Field(ge=1, le=20)] = 5
    input_large_file_loc: Annotated[int, Field(ge=50, le=5000)] = 350

    output_hotspots: list[dict[str, Any]]
    output_summary: dict[str, Any]
    output_csv: str

    def execute(self) -> None:
        fan_in: Counter[str] = Counter()
        for imported_mods in self.input_import_map.values():
            for mod in imported_mods:
                fan_in[mod] += 1

        scored_rows: list[dict[str, Any]] = []
        flagged = 0
        total_loc = 0

        for item in self.input_file_metrics:
            total_loc += int(item["loc"])
            risk = 0
            flags: list[str] = []
            if item["max_nesting"] > self.input_max_nesting_warn:
                risk += (item["max_nesting"] - self.input_max_nesting_warn) * 15
                flags.append(f"depth={item['max_nesting']}")
            if item["loc"] > self.input_large_file_loc:
                risk += 20
                flags.append(f"loc={item['loc']}")
            if item["docstring_pct"] < 50.0 and (item["classes"] + item["functions"]) > 0:
                risk += 10
                flags.append(f"docs={item['docstring_pct']}%")

            if flags:
                flagged += 1

            scored_rows.append(
                {
                    "file": item["file"],
                    "loc": item["loc"],
                    "classes": item["classes"],
                    "functions": item["functions"],
                    "max_nesting": item["max_nesting"],
                    "docstring_pct": item["docstring_pct"],
                    "risk_score": risk,
                    "flags": ", ".join(flags) if flags else "clean",
                }
            )

        scored_rows.sort(key=lambda r: (-r["risk_score"], -r["loc"], r["file"]))
        avg_risk = round(sum(r["risk_score"] for r in scored_rows) / max(len(scored_rows), 1), 1)
        health_score = max(0, round(100 - avg_risk, 1))
        grade = "A" if health_score >= 90 else "B" if health_score >= 75 else "C" if health_score >= 60 else "D"

        csv_buf = io.StringIO()
        writer = csv.DictWriter(
            csv_buf,
            fieldnames=["file", "loc", "classes", "functions", "max_nesting", "docstring_pct", "risk_score", "flags"],
        )
        writer.writeheader()
        writer.writerows(scored_rows)

        self.output_hotspots = scored_rows
        self.output_csv = csv_buf.getvalue().strip()
        self.output_summary = {
            "files_scanned": len(scored_rows),
            "total_loc": total_loc,
            "flagged_files": flagged,
            "health_score": health_score,
            "grade": grade,
            "top_imported_modules": [{"module": m, "count": c} for m, c in fan_in.most_common(6)],
        }


class AuditReportComposer(BaseModel):
    """Generates a Markdown engineering audit and static HTML architecture scorecard."""

    input_hotspots: list[dict[str, Any]]
    input_summary: dict[str, Any]

    output_markdown: str
    output_html: str

    def execute(self) -> None:
        s = self.input_summary
        top_hotspots = self.input_hotspots[:5]

        md = [
            f"# Python Architecture Audit — Grade `{s['grade']}` ({s['health_score']}/100)",
            "",
            f"- **Files Scanned:** {s['files_scanned']}",
            f"- **Total Non-Empty LOC:** {s['total_loc']:,}",
            f"- **Flagged Hotspots:** {s['flagged_files']}",
            "",
            "## Top Complexity Hotspots",
            "",
            "| File | LOC | Max Nesting | Docs % | Risk | Flags |",
            "| :--- | ---: | ---: | ---: | ---: | :--- |",
            *(
                f"| `{r['file']}` | {r['loc']} | {r['max_nesting']} | {r['docstring_pct']}% | {r['risk_score']} | {r['flags']} |"
                for r in top_hotspots
            ),
            "",
            "## Most Imported Modules",
            "",
            *(f"- `{m['module']}` ({m['count']} files)" for m in s["top_imported_modules"]),
        ]
        self.output_markdown = "\n".join(md)

        cards = "".join(
            f"<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;'>"
            f"<div style='font-size:11px;color:#64748b;'>{label}</div>"
            f"<div style='font-size:18px;font-weight:700;color:#0f172a;'>{html.escape(str(val))}</div>"
            f"</div>"
            for label, val in (
                ("Grade", s["grade"]),
                ("Health Score", f"{s['health_score']}/100"),
                ("Files", s["files_scanned"]),
                ("Total LOC", f"{s['total_loc']:,}"),
            )
        )
        self.output_html = (
            "<div style='font-family:system-ui,sans-serif;padding:12px;'>"
            "<h3 style='margin:0 0 10px;'>Codebase Architecture Scorecard</h3>"
            f"<div style='display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:10px;'>{cards}</div>"
            f"<div style='font-size:12px;color:#334155;'>Top Hotspot: <code>{html.escape(top_hotspots[0]['file'] if top_hotspots else 'none')}</code></div>"
            "</div>"
        )


# --- Pass-through TableView + Downstream Quality Gate + Native Views ---------


class HotspotsTableView(TableView, BaseModel):
    """Displays sortable AST metrics AND passes rows downstream to QualityGateCheck."""

    input_rows: list[dict[str, Any]]
    output_rows: list[dict[str, Any]]


class QualityGateCheck(BaseModel):
    """Evaluates pass/fail release gate from pass-through TableView rows and summary."""

    input_rows: list[dict[str, Any]]
    input_summary: dict[str, Any]
    input_min_score: Annotated[float, Field(ge=0, le=100)] = 60.0

    output_gate_tuple: Any

    def execute(self) -> None:
        score = float(self.input_summary["health_score"])
        passed = score >= self.input_min_score
        top_file = self.input_rows[0]["file"] if self.input_rows else "none"
        self.output_gate_tuple = (
            "GATE_PASS" if passed else "GATE_FAIL",
            self.input_summary["grade"],
            score,
            f"top_hotspot={top_file}",
        )


class AuditMarkdownView(MarkdownView, BaseModel):
    """Rendered Markdown engineering audit report."""

    input_markdown: str


class ScorecardHtmlView(HTMLView, BaseModel):
    """Sanitized HTML architecture scorecard."""

    input_html: str


class MetricsCsvView(CsvView, BaseModel):
    """Line-numbered CSV report ready for export."""

    input_csv: str


class ImportMapDictView(DictView, BaseModel):
    """Interactive dict tree mapping each Python file to its imported modules."""

    input_imports: dict[str, list[str]]


class GateTupleView(DataView, BaseModel):
    """Renders the quality-gate tuple summary via DataView."""

    input_gate: Any


app = App(title="Python Codebase AST Audit Studio").register(
    WorkspaceTarget,
    PythonAstScanner,
    RiskAndGateScorer,
    AuditReportComposer,
    HotspotsTableView,
    QualityGateCheck,
    AuditMarkdownView,
    ScorecardHtmlView,
    MetricsCsvView,
    ImportMapDictView,
    GateTupleView,
)


SAMPLE_WORKFLOW: dict[str, Any] = {
    "version": 1,
    "nodes": [
        {"id": "target", "type": "WorkspaceTarget", "values": {"input_target_dir": "microoflow", "input_max_files": 50}},
        {"id": "scan", "type": "PythonAstScanner", "values": {}},
        {"id": "score", "type": "RiskAndGateScorer", "values": {}},
        {"id": "compose", "type": "AuditReportComposer", "values": {}},
        {"id": "v_tbl", "type": "HotspotsTableView", "values": {}},
        {"id": "gate", "type": "QualityGateCheck", "values": {"input_min_score": 50.0}},
        {"id": "v_md", "type": "AuditMarkdownView", "values": {}},
        {"id": "v_html", "type": "ScorecardHtmlView", "values": {}},
        {"id": "v_csv", "type": "MetricsCsvView", "values": {}},
        {"id": "v_dict", "type": "ImportMapDictView", "values": {}},
        {"id": "v_gate", "type": "GateTupleView", "values": {}},
    ],
    "edges": [
        {"source": "target", "source_port": "output_root", "target": "scan", "target_port": "input_root"},
        {"source": "target", "source_port": "output_files", "target": "scan", "target_port": "input_files"},
        {"source": "scan", "source_port": "output_file_metrics", "target": "score", "target_port": "input_file_metrics"},
        {"source": "scan", "source_port": "output_import_map", "target": "score", "target_port": "input_import_map"},
        {"source": "score", "source_port": "output_hotspots", "target": "compose", "target_port": "input_hotspots"},
        {"source": "score", "source_port": "output_summary", "target": "compose", "target_port": "input_summary"},
        {"source": "score", "source_port": "output_hotspots", "target": "v_tbl", "target_port": "input_rows"},
        {"source": "v_tbl", "source_port": "output_rows", "target": "gate", "target_port": "input_rows"},
        {"source": "score", "source_port": "output_summary", "target": "gate", "target_port": "input_summary"},
        {"source": "compose", "source_port": "output_markdown", "target": "v_md", "target_port": "input_markdown"},
        {"source": "compose", "source_port": "output_html", "target": "v_html", "target_port": "input_html"},
        {"source": "score", "source_port": "output_csv", "target": "v_csv", "target_port": "input_csv"},
        {"source": "scan", "source_port": "output_import_map", "target": "v_dict", "target_port": "input_imports"},
        {"source": "gate", "source_port": "output_gate_tuple", "target": "v_gate", "target_port": "input_gate"},
    ],
}


def run_headless() -> int:
    ctx = app.runner.run_sync(SAMPLE_WORKFLOW)
    print(f"Run {ctx.run_id}: {ctx.status} ({ctx.passed} passed, {ctx.failed} failed)")
    print("Summary:", ctx.outputs.get(("score", "output_summary")))
    print("Quality Gate:", ctx.outputs.get(("gate", "output_gate_tuple")))
    return 0 if ctx.failed == 0 else 1


if __name__ == "__main__":
    if "--headless" in sys.argv:
        raise SystemExit(run_headless())
    app.start()

