from __future__ import annotations

import asyncio
import json
import queue
import sys
import threading
import time
import warnings
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, Field

from microoflow import App, GraphError
from microoflow.graph import compile_graph
from microoflow.registry import NodeRegistry


class _SampleBox:
    def __init__(self, label: str = "init") -> None:
        self.items: list[str] = [label]


class _SimpleNode(BaseModel):
    input_a: int = 1
    output_val: int

    def execute(self) -> None:
        self.output_val = self.input_a + 1


class TestGraphValidationStrict:
    @pytest.fixture()
    def registry(self) -> NodeRegistry:
        reg = NodeRegistry()
        reg.register(_SimpleNode)
        return reg

    @pytest.mark.parametrize("bad_payload", [[], "not-a-dict", 123, None, True])
    def test_compile_graph_rejects_non_dict_payloads_with_graph_error(
        self, registry: NodeRegistry, bad_payload: Any
    ) -> None:
        with pytest.raises(GraphError, match="JSON object"):
            compile_graph(bad_payload, registry)  # type: ignore[arg-type]

    @pytest.mark.parametrize(
        "bad_node",
        [
            "not-a-dict",
            {"id": None, "type": "_SimpleNode", "values": {}},
            {"id": "   ", "type": "_SimpleNode", "values": {}},
            {"id": 123, "type": "_SimpleNode", "values": {}},
            {"id": "n1", "type": None, "values": {}},
            {"id": "n1", "type": "", "values": {}},
            {"id": "n1", "type": "_SimpleNode", "values": []},
        ],
    )
    def test_compile_graph_rejects_malformed_nodes_and_null_ids(
        self, registry: NodeRegistry, bad_node: Any
    ) -> None:
        with pytest.raises(GraphError):
            compile_graph({"nodes": [bad_node], "edges": []}, registry)

    @pytest.mark.parametrize(
        "bad_edge",
        [
            "not-a-dict",
            {"id": 123, "source": "n1", "source_port": "output_val", "target": "n2", "target_port": "input_a"},
            {"id": "e1", "source": None, "source_port": "output_val", "target": "n2", "target_port": "input_a"},
            {"id": "e1", "source": "n1", "source_port": None, "target": "n2", "target_port": "input_a"},
            {"id": "e1", "source": "n1", "source_port": "output_val", "target": None, "target_port": "input_a"},
            {"id": "e1", "source": "n1", "source_port": "output_val", "target": "n2", "target_port": None},
        ],
    )
    def test_compile_graph_rejects_malformed_edges_and_null_ports(
        self, registry: NodeRegistry, bad_edge: Any
    ) -> None:
        payload = {
            "nodes": [
                {"id": "n1", "type": "_SimpleNode", "values": {}},
                {"id": "n2", "type": "_SimpleNode", "values": {}},
            ],
            "edges": [bad_edge],
        }
        with pytest.raises(GraphError):
            compile_graph(payload, registry)

    @pytest.mark.parametrize("bad_target", ["", "   ", 123, "missing"])
    def test_compile_graph_rejects_invalid_target_node_id(
        self, registry: NodeRegistry, bad_target: Any
    ) -> None:
        payload = {
            "nodes": [{"id": "n1", "type": "_SimpleNode", "values": {}}],
            "edges": [],
            "target_node_id": bad_target,
        }
        with pytest.raises(GraphError, match="Unknown target node"):
            compile_graph(payload, registry)


class TestDefaultFactoriesAndOptionalCoercion:
    def test_default_factory_runs_fresh_per_execution_and_isolates_custom_objects(self) -> None:
        counter = {"n": 0}

        def next_token() -> str:
            counter["n"] += 1
            return f"tok-{counter['n']}"

        class FactoryNode(BaseModel):
            input_tok: str = Field(default_factory=next_token)
            input_box: Any = Field(default_factory=lambda: _SampleBox("base"))
            output_summary: str

            def execute(self) -> None:
                self.input_box.items.append(self.input_tok)
                self.output_summary = ",".join(self.input_box.items)

        app = App().register(FactoryNode)
        payload = {"nodes": [{"id": "n1", "type": "FactoryNode", "values": {}}], "edges": []}

        c1 = app.runner.run_sync(payload)
        c2 = app.runner.run_sync(payload)
        assert c1.status == "completed"
        assert c2.status == "completed"
        assert c1.outputs[("n1", "output_summary")] == "base,tok-2"
        assert c2.outputs[("n1", "output_summary")] == "base,tok-3"

    def test_one_arg_validated_data_default_factory_supported(self) -> None:
        class DependentFactoryNode(BaseModel):
            input_base: int = 3
            input_scaled: int = Field(default_factory=lambda data: data["input_base"] * 10)
            output_sum: int

            def execute(self) -> None:
                self.output_sum = self.input_base + self.input_scaled

        app = App().register(DependentFactoryNode)
        c_headless = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "DependentFactoryNode", "values": {"input_base": 4}}], "edges": []}
        )
        assert c_headless.status == "completed"
        assert c_headless.outputs[("n1", "output_sum")] == 44

        # Studio UI sends null when schema default is None for takes_validated_data factory
        c_ui = app.runner.run_sync(
            {
                "nodes": [
                    {
                        "id": "n1",
                        "type": "DependentFactoryNode",
                        "values": {"input_base": "5", "input_scaled": None},
                    }
                ],
                "edges": [],
            }
        )
        assert c_ui.status == "completed"
        assert c_ui.outputs[("n1", "output_sum")] == 55

    def test_optional_str_none_default_preserved_while_explicit_empty_str_allowed(self) -> None:
        class OptStrNode(BaseModel):
            input_opt: str | None = None
            output_repr: str

            def execute(self) -> None:
                self.output_repr = "NONE" if self.input_opt is None else f"STR:{self.input_opt}"

        app = App().register(OptStrNode)
        c_omitted = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "OptStrNode", "values": {}}], "edges": []}
        )
        c_null = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "OptStrNode", "values": {"input_opt": None}}], "edges": []}
        )
        c_empty = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "OptStrNode", "values": {"input_opt": ""}}], "edges": []}
        )
        assert c_omitted.outputs[("n1", "output_repr")] == "NONE"
        assert c_null.outputs[("n1", "output_repr")] == "NONE"
        assert c_empty.outputs[("n1", "output_repr")] == "STR:"


class TestInspectSerializationAndFanoutOneIsolation:
    def test_inspect_handles_non_primitive_dict_keys_nan_and_circular_lists(self) -> None:
        class WeirdOutputNode(BaseModel):
            output_tuple_keys: dict[Any, Any]
            output_nested_list: list[Any]
            output_circular: list[Any]

            def execute(self) -> None:
                self.output_tuple_keys = {
                    (1, 2): "pair",
                    frozenset({"k"}): 42,
                    float("nan"): "nan-key",
                }
                self.output_nested_list = [{"inner": {(3, 4): [1, 2]}}, float("inf")]
                cyc: list[Any] = [1]
                cyc.append(cyc)
                self.output_circular = cyc

        app = App().register(WeirdOutputNode)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "WeirdOutputNode", "values": {}}], "edges": []}
        )
        assert ctx.status == "completed"

        inspected = app.runner.inspect_node(ctx.run_id, "n1")
        assert inspected is not None
        # Entire inspect response must encode cleanly as strict RFC-8259 JSON
        encoded = json.dumps(inspected, allow_nan=False)
        assert "(1, 2)" in encoded
        assert "<circular list>" in encoded

    def test_single_wire_fanout_one_isolates_nested_mutable_and_basemodel_outputs(self) -> None:
        class SubCfg(BaseModel):
            tags: list[str] = ["init"]

        class EmitContainers(BaseModel):
            output_dict: dict[str, Any]
            output_any_set: Any
            output_model: SubCfg

            def execute(self) -> None:
                self.output_dict = {"nested": [1, 2]}
                self.output_any_set = {"a"}
                self.output_model = SubCfg(tags=["base"])

        class MutateContainers(BaseModel):
            input_dict: dict[str, Any]
            input_any_set: Any
            input_model: SubCfg
            output_done: bool

            def execute(self) -> None:
                self.input_dict["nested"].append(99)
                self.input_any_set.add("mutated")
                self.input_model.tags.append("mutated")
                self.output_done = True

        app = App().register(EmitContainers, MutateContainers)
        ctx = app.runner.run_sync(
            {
                "nodes": [
                    {"id": "src", "type": "EmitContainers", "values": {}},
                    {"id": "dst", "type": "MutateContainers", "values": {}},
                ],
                "edges": [
                    {"id": "e1", "source": "src", "source_port": "output_dict", "target": "dst", "target_port": "input_dict"},
                    {"id": "e2", "source": "src", "source_port": "output_any_set", "target": "dst", "target_port": "input_any_set"},
                    {"id": "e3", "source": "src", "source_port": "output_model", "target": "dst", "target_port": "input_model"},
                ],
            }
        )
        assert ctx.status == "completed"
        assert ctx.outputs[("src", "output_dict")] == {"nested": [1, 2]}
        assert ctx.outputs[("src", "output_any_set")] == {"a"}
        assert ctx.outputs[("src", "output_model")].tags == ["base"]


class TestAsyncInRunningLoopAndStreamIsolation:
    def test_run_sync_and_run_file_inside_running_event_loop_no_warnings(
        self, tmp_path: Path
    ) -> None:
        class AsyncBridgeNode(BaseModel):
            input_msg: str = "hello"
            input_fail: bool = False
            output_val: str

            async def execute(self) -> None:
                print(f"async-out:{self.input_msg}")
                await asyncio.sleep(0.01)
                await asyncio.to_thread(print, "async-thread-out")
                print("async-err", file=sys.stderr)
                if self.input_fail:
                    raise RuntimeError("async boom")
                self.output_val = self.input_msg.upper()

        app = App().register(AsyncBridgeNode)
        flow_file = tmp_path / "async.flow.json"
        flow_file.write_text(
            json.dumps(
                {
                    "version": 1,
                    "nodes": [{"id": "n1", "type": "AsyncBridgeNode", "values": {"input_msg": "bridge"}}],
                    "edges": [],
                }
            ),
            encoding="utf-8",
        )

        async def _outer() -> tuple[Any, Any]:
            ctx_ok = app.run_file(flow_file)
            ctx_err = app.runner.run_sync(
                {
                    "nodes": [{"id": "n1", "type": "AsyncBridgeNode", "values": {"input_fail": True}}],
                    "edges": [],
                }
            )
            return ctx_ok, ctx_err

        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            ctx_ok, ctx_err = asyncio.run(_outer())

        runtime_warnings = [
            w for w in caught if issubclass(w.category, RuntimeWarning) and "coroutine" in str(w.message)
        ]
        assert runtime_warnings == []
        assert ctx_ok.status == "completed"
        assert ctx_ok.outputs[("n1", "output_val")] == "BRIDGE"
        assert "async-out:bridge" in ctx_ok.records["n1"].stdout
        assert "async-thread-out" in ctx_ok.records["n1"].stdout
        assert "async-err" in ctx_ok.records["n1"].stderr

        assert ctx_err.status == "failed"
        assert "async boom" in (ctx_err.records["n1"].error or "")

    def test_stdout_stderr_capture_ignores_concurrent_background_threads(self) -> None:
        entered = threading.Event()
        release = threading.Event()

        class BlockingPrintNode(BaseModel):
            output_ok: bool

            def execute(self) -> None:
                print("node-stdout-line")
                print("node-stderr-line", file=sys.stderr)
                entered.set()
                assert release.wait(timeout=3.0)
                self.output_ok = True

        app = App().register(BlockingPrintNode)
        orig_stdout = sys.stdout
        orig_stderr = sys.stderr
        bg_stop = threading.Event()

        def _bg_noise() -> None:
            while not bg_stop.is_set():
                print("noise-from-bg-thread", file=sys.stdout)
                print("noise-err-bg-thread", file=sys.stderr)
                time.sleep(0.005)

        run_id = app.runner.start_run(
            {"nodes": [{"id": "n1", "type": "BlockingPrintNode", "values": {}}], "edges": []}
        )
        assert entered.wait(timeout=3.0)
        noise_thread = threading.Thread(target=_bg_noise, daemon=True)
        noise_thread.start()
        time.sleep(0.04)
        release.set()

        deadline = time.monotonic() + 3.0
        while app.runner.is_running() and time.monotonic() < deadline:
            time.sleep(0.01)
        bg_stop.set()
        noise_thread.join(timeout=2.0)

        inspected = app.runner.inspect_node(run_id, "n1")
        assert inspected is not None
        assert "node-stdout-line" in inspected["stdout"]
        assert "node-stderr-line" in inspected["stderr"]
        assert "noise-from-bg-thread" not in inspected["stdout"]
        assert "noise-err-bg-thread" not in inspected["stderr"]
        assert sys.stdout is orig_stdout
        assert sys.stderr is orig_stderr


class TestCooperativeCancellation:
    def test_stop_cancels_start_run_mid_graph(self) -> None:
        step1_entered = threading.Event()
        step1_release = threading.Event()
        executed: list[str] = []

        class SlowStep(BaseModel):
            input_label: str = "s1"
            output_val: str

            def execute(self) -> None:
                executed.append(self.input_label)
                step1_entered.set()
                assert step1_release.wait(timeout=4.0)
                self.output_val = self.input_label

        class NextStep(BaseModel):
            input_val: str
            output_val: str

            def execute(self) -> None:
                executed.append("next")
                self.output_val = self.input_val

        app = App().register(SlowStep, NextStep)
        assert app.runner.stop() is False

        sub = app.bus.subscribe()
        try:
            run_id = app.runner.start_run(
                {
                    "nodes": [
                        {"id": "n1", "type": "SlowStep", "values": {"input_label": "first"}},
                        {"id": "n2", "type": "NextStep", "values": {}},
                        {"id": "n3", "type": "NextStep", "values": {}},
                    ],
                    "edges": [
                        {"id": "e1", "source": "n1", "source_port": "output_val", "target": "n2", "target_port": "input_val"},
                        {"id": "e2", "source": "n2", "source_port": "output_val", "target": "n3", "target_port": "input_val"},
                    ],
                }
            )
            assert step1_entered.wait(timeout=3.0)
            assert app.runner.is_running() is True
            assert app.runner.stop() is True
            step1_release.set()

            finished = None
            deadline = time.monotonic() + 4.0
            while time.monotonic() < deadline:
                raw = sub.get(timeout=1.0)
                evt = json.loads(raw[len("data: ") :].strip())
                if evt["event"] == "run_finished":
                    finished = evt
                    break

            assert finished is not None
            assert finished["run_id"] == run_id
            assert finished["status"] == "cancelled"
            assert finished["passed"] == 1
            assert finished["failed"] == 0
            assert executed == ["first"]
            assert app.runner.is_running() is False
            assert app.runner.inspect_node(run_id, "n1") is not None
            assert app.runner.inspect_node(run_id, "n2") is None
        finally:
            app.bus.unsubscribe(sub)

    def test_stop_cancels_run_sync_and_blocks_concurrent_runs_immediately(self) -> None:
        entered = threading.Event()
        release = threading.Event()

        class SyncWaitNode(BaseModel):
            output_ok: bool

            def execute(self) -> None:
                entered.set()
                assert release.wait(timeout=4.0)
                self.output_ok = True

        class SecondNode(BaseModel):
            input_ok: bool
            output_ok: bool

            def execute(self) -> None:
                self.output_ok = self.input_ok

        app = App().register(SyncWaitNode, SecondNode)
        payload = {
            "nodes": [
                {"id": "n1", "type": "SyncWaitNode", "values": {}},
                {"id": "n2", "type": "SecondNode", "values": {}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_ok", "target": "n2", "target_port": "input_ok"},
            ],
        }
        result_box: list[Any] = []

        def _run() -> None:
            result_box.append(app.runner.run_sync(payload))

        t = threading.Thread(target=_run, daemon=True)
        t.start()
        try:
            assert entered.wait(timeout=3.0)
            assert app.runner.is_running() is True

            # Concurrent start_run and run_sync must fail immediately rather than blocking
            t0 = time.monotonic()
            with pytest.raises(GraphError, match="already in progress"):
                app.runner.start_run(payload)
            with pytest.raises(GraphError, match="already in progress"):
                app.runner.run_sync(payload)
            assert (time.monotonic() - t0) < 0.5

            assert app.runner.stop() is True
            release.set()
            t.join(timeout=3.0)
            assert len(result_box) == 1
            assert result_box[0].status == "cancelled"
            assert result_box[0].passed == 1
            assert "n2" not in result_box[0].records
        finally:
            release.set()
            t.join(timeout=2.0)


class TestConcurrentDagAndSharedAsyncLoop:
    def test_independent_sync_and_async_branches_execute_concurrently_with_isolated_streams(
        self,
    ) -> None:
        sync_barrier = threading.Barrier(2, timeout=3.0)
        loop_ids: list[int] = []
        loop_lock = threading.Lock()

        class SyncBranch(BaseModel):
            input_tag: str
            output_res: str

            def execute(self) -> None:
                print(f"sync-out-{self.input_tag}")
                print(f"sync-err-{self.input_tag}", file=sys.stderr)
                sync_barrier.wait()
                self.output_res = self.input_tag.upper()

        class AsyncBranch(BaseModel):
            input_tag: str
            output_res: str

            async def execute(self) -> None:
                with loop_lock:
                    loop_ids.append(id(asyncio.get_running_loop()))
                print(f"async-out-{self.input_tag}")
                await asyncio.sleep(0.02)
                print(f"async-err-{self.input_tag}", file=sys.stderr)
                self.output_res = self.input_tag.lower()

        app = App(max_workers=4).register(SyncBranch, AsyncBranch)
        ctx = app.runner.run_sync(
            {
                "nodes": [
                    {"id": "s1", "type": "SyncBranch", "values": {"input_tag": "left"}},
                    {"id": "s2", "type": "SyncBranch", "values": {"input_tag": "right"}},
                    {"id": "a1", "type": "AsyncBranch", "values": {"input_tag": "ONE"}},
                    {"id": "a2", "type": "AsyncBranch", "values": {"input_tag": "TWO"}},
                ],
                "edges": [],
            }
        )
        assert ctx.status == "completed"
        assert ctx.passed == 4
        assert ctx.outputs[("s1", "output_res")] == "LEFT"
        assert ctx.outputs[("s2", "output_res")] == "RIGHT"
        assert ctx.outputs[("a1", "output_res")] == "one"
        assert ctx.outputs[("a2", "output_res")] == "two"

        # Single shared per-run event loop reused across all async nodes
        assert len(set(loop_ids)) == 1

        # Zero stdout/stderr cross-contamination across parallel nodes
        assert ctx.records["s1"].stdout.strip() == "sync-out-left"
        assert ctx.records["s2"].stdout.strip() == "sync-out-right"
        assert ctx.records["a1"].stdout.strip() == "async-out-ONE"
        assert ctx.records["a2"].stdout.strip() == "async-out-TWO"
        assert ctx.records["s1"].stderr.strip() == "sync-err-left"
        assert ctx.records["a2"].stderr.strip() == "async-err-TWO"

    def test_diamond_partial_failure_emits_single_skip_and_multi_wire_same_pair_runs_once(
        self,
    ) -> None:
        counts = {"merge": 0}

        class RootNode(BaseModel):
            output_a: int
            output_b: int

            def execute(self) -> None:
                self.output_a = 10
                self.output_b = 20

        class MultiPairConsumer(BaseModel):
            input_x: int
            input_y: int
            output_sum: int

            def execute(self) -> None:
                counts["merge"] += 1
                self.output_sum = self.input_x + self.input_y

        class FailBranch(BaseModel):
            input_v: int
            output_v: int

            def execute(self) -> None:
                raise RuntimeError("branch boom")

        class OkBranch(BaseModel):
            input_v: int
            output_v: int

            def execute(self) -> None:
                time.sleep(0.03)
                self.output_v = self.input_v + 1

        app = App(max_workers=4).register(RootNode, MultiPairConsumer, FailBranch, OkBranch)

        # Multi-wire same pair (root -> multi) runs once
        multi_ctx = app.runner.run_sync(
            {
                "nodes": [
                    {"id": "r", "type": "RootNode", "values": {}},
                    {"id": "m", "type": "MultiPairConsumer", "values": {}},
                ],
                "edges": [
                    {"id": "e1", "source": "r", "source_port": "output_a", "target": "m", "target_port": "input_x"},
                    {"id": "e2", "source": "r", "source_port": "output_b", "target": "m", "target_port": "input_y"},
                ],
            }
        )
        assert multi_ctx.status == "completed"
        assert counts["merge"] == 1
        assert multi_ctx.outputs[("m", "output_sum")] == 30

        # Diamond partial failure: b_fail fails while b_ok succeeds; join d must emit node_skipped ONCE
        sub = app.bus.subscribe()
        try:
            diamond_ctx = app.runner.run_sync(
                {
                    "nodes": [
                        {"id": "root", "type": "RootNode", "values": {}},
                        {"id": "b_fail", "type": "FailBranch", "values": {}},
                        {"id": "b_ok", "type": "OkBranch", "values": {}},
                        {"id": "join", "type": "MultiPairConsumer", "values": {}},
                        {"id": "outside", "type": "RootNode", "values": {}},
                    ],
                    "edges": [
                        {"id": "e1", "source": "root", "source_port": "output_a", "target": "b_fail", "target_port": "input_v"},
                        {"id": "e2", "source": "root", "source_port": "output_b", "target": "b_ok", "target_port": "input_v"},
                        {"id": "e3", "source": "b_fail", "source_port": "output_v", "target": "join", "target_port": "input_x"},
                        {"id": "e4", "source": "b_ok", "source_port": "output_v", "target": "join", "target_port": "input_y"},
                    ],
                    "target_node_id": "join",
                }
            )
        finally:
            app.bus.unsubscribe(sub)

        assert diamond_ctx.status == "failed"
        assert diamond_ctx.passed == 2  # root + b_ok
        assert diamond_ctx.failed == 1  # b_fail
        assert diamond_ctx.records["join"].status == "skipped"
        assert "outside" not in diamond_ctx.records

        events: list[dict[str, Any]] = []
        while not sub.empty():
            events.append(json.loads(sub.get_nowait()[len("data: ") :].strip()))
        skipped_events = [e for e in events if e["event"] == "node_skipped"]
        assert [e["node_id"] for e in skipped_events] == ["join"]

    def test_parallel_cancellation_and_invalid_max_workers(self) -> None:
        with pytest.raises(ValueError, match="positive integer"):
            App(max_workers=0)
        with pytest.raises(ValueError, match="positive integer"):
            App(max_workers=True)  # type: ignore[arg-type]

        both_entered = threading.Barrier(2, timeout=3.0)
        release = threading.Event()

        class WaitBranch(BaseModel):
            output_v: int

            def execute(self) -> None:
                both_entered.wait()
                assert release.wait(timeout=4.0)
                self.output_v = 1

        class DownMerge(BaseModel):
            input_a: int
            input_b: int
            output_v: int

            def execute(self) -> None:
                self.output_v = self.input_a + self.input_b

        app = App(max_workers=2).register(WaitBranch, DownMerge)
        with pytest.raises(GraphError, match="positive integer"):
            app.runner.run_sync({"nodes": [], "edges": [], "max_workers": 0})

        sub = app.bus.subscribe()
        try:
            payload = {
                "nodes": [
                    {"id": "w1", "type": "WaitBranch", "values": {}},
                    {"id": "w2", "type": "WaitBranch", "values": {}},
                    {"id": "down", "type": "DownMerge", "values": {}},
                ],
                "edges": [
                    {"id": "e1", "source": "w1", "source_port": "output_v", "target": "down", "target_port": "input_a"},
                    {"id": "e2", "source": "w2", "source_port": "output_v", "target": "down", "target_port": "input_b"},
                ],
            }
            run_id = app.runner.start_run(payload)
            # Ensure both in-flight workers entered before stopping
            deadline = time.monotonic() + 3.0
            while both_entered.n_waiting > 0 and time.monotonic() < deadline:
                time.sleep(0.01)
            time.sleep(0.05)
            assert app.runner.stop() is True
            release.set()

            finished = None
            while time.monotonic() < time.monotonic() + 4.0:
                raw = sub.get(timeout=2.0)
                evt = json.loads(raw[len("data: ") :].strip())
                if evt["event"] == "run_finished":
                    finished = evt
                    break
            assert finished is not None
            assert finished["run_id"] == run_id
            assert finished["status"] == "cancelled"
            assert finished["passed"] == 2
            assert app.runner.inspect_node(run_id, "down") is None
            assert app.runner.is_running() is False

            # Immediate re-run after run_finished succeeds
            release.set()
            ctx2 = app.runner.run_sync({"nodes": [], "edges": []}, max_workers=1)
            assert ctx2.status == "completed"
        finally:
            release.set()
            app.bus.unsubscribe(sub)

    def test_parallel_async_fanout_spawns_single_event_loop_thread_and_shuts_down_fast(
        self,
    ) -> None:
        loop_ids: list[int] = []
        loop_lock = threading.Lock()

        class Seed(BaseModel):
            output_x: int

            def execute(self) -> None:
                self.output_x = 1

        class AsyncLeaf(BaseModel):
            input_x: int
            output_y: int

            async def execute(self) -> None:
                with loop_lock:
                    loop_ids.append(id(asyncio.get_running_loop()))
                await asyncio.sleep(0.02)
                self.output_y = self.input_x + 1

        app = App(max_workers=8).register(Seed, AsyncLeaf)
        payload = {
            "nodes": [{"id": "s", "type": "Seed", "values": {}}]
            + [{"id": f"a{i}", "type": "AsyncLeaf", "values": {}} for i in range(10)],
            "edges": [
                {"source": "s", "source_port": "output_x", "target": f"a{i}", "target_port": "input_x"}
                for i in range(10)
            ],
        }

        for _ in range(3):
            t0 = time.perf_counter()
            ctx = app.runner.run_sync(payload)
            elapsed = time.perf_counter() - t0
            assert ctx.status == "completed"
            assert ctx.passed == 11
            # Regression check: must never trigger 5s _RunAsyncLoop.close() timeout
            assert elapsed < 1.5
            leaked = [
                t.name for t in threading.enumerate() if t.name.startswith("microoflow-async-")
            ]
            assert leaked == []

        # Every trial should use one loop per run (3 total across 30 node runs)
        assert len(set(loop_ids)) <= 3

