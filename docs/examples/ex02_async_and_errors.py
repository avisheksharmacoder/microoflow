"""Example 02: Async Nodes, Fan-Out Isolation, Logging & Error Skipping.

Demonstrates:
1. Mixing sync and `async def execute(self)` nodes seamlessly.
2. Fan-out from one output port to two downstream branches with mutable isolation
   (in-place list/dict edits in Branch A never corrupt Branch B).
3. Capturing per-node `print()` (stdout) and `sys.stderr` output for Studio logs.
4. Error isolation: when a node raises, its downstream dependents become `skipped`
   while independent parallel branches still complete.

Run in Studio:
    python docs/examples/ex02_async_and_errors.py

Run headlessly:
    python docs/examples/ex02_async_and_errors.py --headless
"""

from __future__ import annotations

import asyncio
import sys
from typing import Any

from pydantic import BaseModel

from microoflow import App, DictView, JsonView


class BatchEmitter(BaseModel):
    """Emits a mutable dict payload fanned out to two independent branches."""

    input_batch_name: str = "nightly-sync"
    input_fail_branch_b: bool = False

    output_payload: dict[str, Any]
    output_fail_branch_b: bool

    def execute(self) -> None:
        print(f"[BatchEmitter] Preparing batch '{self.input_batch_name}'")
        self.output_payload = {
            "batch": self.input_batch_name,
            "items": ["orders", "customers"],
            "flags": {"retry": False},
        }
        self.output_fail_branch_b = self.input_fail_branch_b


class AsyncBranchAEnricher(BaseModel):
    """Mutates its own copy of the payload asynchronously without affecting Branch B."""

    input_payload: dict[str, Any]
    input_delay_ms: int = 25

    output_enriched: dict[str, Any]

    async def execute(self) -> None:
        await asyncio.sleep(max(0, self.input_delay_ms) / 1000.0)
        # Mutate in place intentionally to verify Microoflow fan-out isolation
        self.input_payload["items"].append("branch_a_only")
        self.input_payload["flags"]["enriched_by"] = "AsyncBranchAEnricher"
        print(f"[BranchA] Enriched items -> {self.input_payload['items']}")
        self.output_enriched = self.input_payload


class BranchBValidator(BaseModel):
    """Validates Branch B and optionally simulates an upstream failure."""

    input_payload: dict[str, Any]
    input_should_fail: bool = False

    output_verified: dict[str, Any]

    def execute(self) -> None:
        # Notice Branch A's in-place append is NOT present here!
        print(f"[BranchB] Received items intact: {self.input_payload['items']}")
        if self.input_should_fail:
            print("[BranchB] Critical validation threshold breached!", file=sys.stderr)
            raise RuntimeError("Simulated Branch B validation error.")
        self.input_payload["items"].append("branch_b_only")
        self.output_verified = self.input_payload


class BranchBFinalizer(BaseModel):
    """Skipped automatically if BranchBValidator raises an error."""

    input_verified: dict[str, Any]
    output_report: dict[str, Any]

    def execute(self) -> None:
        self.output_report = {
            "status": "committed",
            "item_count": len(self.input_verified["items"]),
            "items": self.input_verified["items"],
        }


class BranchAView(DictView, BaseModel):
    """Displays Branch A's enriched payload."""

    input_data: dict[str, Any]


class BranchBView(JsonView, BaseModel):
    """Displays Branch B's final report (skipped when Branch B fails)."""

    input_data: dict[str, Any]


app = App(title="Async, Fan-Out & Error Isolation").register(
    BatchEmitter,
    AsyncBranchAEnricher,
    BranchBValidator,
    BranchBFinalizer,
    BranchAView,
    BranchBView,
)


def build_workflow(*, fail_branch_b: bool) -> dict[str, Any]:
    return {
        "version": 1,
        "nodes": [
            {
                "id": "emit",
                "type": "BatchEmitter",
                "values": {
                    "input_batch_name": "orders-2026",
                    "input_fail_branch_b": fail_branch_b,
                },
            },
            {"id": "branch_a", "type": "AsyncBranchAEnricher", "values": {"input_delay_ms": 15}},
            {"id": "branch_b", "type": "BranchBValidator", "values": {}},
            {"id": "b_final", "type": "BranchBFinalizer", "values": {}},
            {"id": "view_a", "type": "BranchAView", "values": {}},
            {"id": "view_b", "type": "BranchBView", "values": {}},
        ],
        "edges": [
            {"source": "emit", "source_port": "output_payload", "target": "branch_a", "target_port": "input_payload"},
            {"source": "emit", "source_port": "output_payload", "target": "branch_b", "target_port": "input_payload"},
            {"source": "emit", "source_port": "output_fail_branch_b", "target": "branch_b", "target_port": "input_should_fail"},
            {"source": "branch_a", "source_port": "output_enriched", "target": "view_a", "target_port": "input_data"},
            {"source": "branch_b", "source_port": "output_verified", "target": "b_final", "target_port": "input_verified"},
            {"source": "b_final", "source_port": "output_report", "target": "view_b", "target_port": "input_data"},
        ],
    }


def run_headless() -> int:
    # 1. Clean run proving fan-out isolation between Branch A and Branch B
    ok_ctx = app.runner.run_sync(build_workflow(fail_branch_b=False))
    branch_a_items = ok_ctx.outputs[("branch_a", "output_enriched")]["items"]
    branch_b_items = ok_ctx.outputs[("branch_b", "output_verified")]["items"]
    print(f"[Pass 1] {ok_ctx.status}: A={branch_a_items}, B={branch_b_items}")
    assert "branch_a_only" not in branch_b_items
    assert "branch_b_only" not in branch_a_items

    # 2. Failure isolation run: Branch B errors, b_final/view_b skip, Branch A completes
    err_ctx = app.runner.run_sync(build_workflow(fail_branch_b=True))
    print(
        f"[Pass 2] {err_ctx.status}: passed={err_ctx.passed}, failed={err_ctx.failed}, "
        f"view_a={err_ctx.records['view_a'].status}, "
        f"branch_b={err_ctx.records['branch_b'].status}, "
        f"b_final={err_ctx.records['b_final'].status}, "
        f"view_b={err_ctx.records['view_b'].status}"
    )
    assert err_ctx.records["view_a"].status == "done"
    assert err_ctx.records["branch_b"].status == "error"
    assert err_ctx.records["b_final"].status == "skipped"
    assert err_ctx.records["view_b"].status == "skipped"
    assert "threshold breached" in err_ctx.records["branch_b"].stderr
    return 0


if __name__ == "__main__":
    if "--headless" in sys.argv:
        raise SystemExit(run_headless())
    app.start()

