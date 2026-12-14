from __future__ import annotations

import asyncio
import json
import queue
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Generic, TypeVar

import pytest
from pydantic import BaseModel, create_model

from microoflow import App, GraphError, NodeContractError
from microoflow.events import make_preview
from microoflow.graph import compile_graph
from microoflow.registry import NodeRegistry
from microoflow.runner import _safe_deepcopy, _serialize_inspect_value
from microoflow.server import MicrooflowHTTPServer


# ---------------------------------------------------------------------------
# Sample Pydantic Nodes for Testing
# ---------------------------------------------------------------------------


class AddNode(BaseModel):
    input_a: int = 1
    input_b: int = 2
    output_sum: int

    def execute(self) -> None:
        self.output_sum = self.input_a + self.input_b


class ScaleFloatNode(BaseModel):
    input_val: float
    input_factor: float = 2.0
    output_result: float

    def execute(self) -> None:
        self.output_result = self.input_val * self.input_factor


class FormatNode(BaseModel):
    input_val: Any
    input_prefix: str = "Result"
    output_text: str

    def execute(self) -> None:
        print(f"formatting {self.input_val}")
        self.output_text = f"{self.input_prefix}: {self.input_val}"


class AnyProducer(BaseModel):
    input_raw: str = "42"
    output_val: Any

    def execute(self) -> None:
        self.output_val = self.input_raw


class EmitListNode(BaseModel):
    input_items: list[int] = [1, 2, 3]
    output_items: list[int]

    def execute(self) -> None:
        self.output_items = self.input_items


class MutateListNode(BaseModel):
    input_items: list[int]
    input_append: int = 99
    output_items: list[int]

    def execute(self) -> None:
        # Deliberately mutates the incoming list in place
        self.input_items.append(self.input_append)
        self.output_items = self.input_items


class EmitNestedDictNode(BaseModel):
    output_payload: dict[str, Any]

    def execute(self) -> None:
        self.output_payload = {"meta": {"tags": ["base"]}, "count": 1}


class MutateNestedDictNode(BaseModel):
    input_payload: dict[str, Any]
    input_tag: str = "mutated"
    output_payload: dict[str, Any]

    def execute(self) -> None:
        self.input_payload["meta"]["tags"].append(self.input_tag)
        self.input_payload["count"] += 10
        self.output_payload = self.input_payload


class BoolAndListUiNode(BaseModel):
    input_flag: bool = False
    input_nums: list[int] = []
    output_summary: str

    def execute(self) -> None:
        self.output_summary = f"{self.input_flag}:{sum(self.input_nums)}"


class FailNode(BaseModel):
    input_msg: str = "boom"
    output_out: str

    def execute(self) -> None:
        print("about to fail")
        print("stderr trace", file=sys.stderr)
        raise RuntimeError(self.input_msg)


class AsyncEchoNode(BaseModel):
    input_text: str = "hello"
    output_text: str

    async def execute(self) -> None:
        await asyncio.sleep(0.005)
        self.output_text = self.input_text.upper()


# ---------------------------------------------------------------------------
# 1. Registry Contract & 5-Port Limits
# ---------------------------------------------------------------------------


class TestRegistryContract:
    def test_exact_five_inputs_and_five_outputs_allowed(self) -> None:
        class MaxPortNode(BaseModel):
            input_1: int = 1
            input_2: int = 2
            input_3: int = 3
            input_4: int = 4
            input_5: int = 5
            output_1: int
            output_2: int
            output_3: int
            output_4: int
            output_5: int

            def execute(self) -> None:
                self.output_1 = self.input_1
                self.output_2 = self.input_2
                self.output_3 = self.input_3
                self.output_4 = self.input_4
                self.output_5 = self.input_5

        reg = NodeRegistry()
        spec = reg.register(MaxPortNode)
        assert len(spec.inputs) == 5
        assert len(spec.outputs) == 5

    def test_six_inputs_rejected(self) -> None:
        class SixInputsNode(BaseModel):
            input1: int = 1
            input2: int = 2
            input3: int = 3
            input4: int = 4
            input5: int = 5
            input6: int = 6
            output1: int

            def execute(self) -> None:
                self.output1 = 0

        with pytest.raises(NodeContractError, match="maximum allowed is 5"):
            NodeRegistry().register(SixInputsNode)

    def test_six_outputs_rejected(self) -> None:
        class SixOutputsNode(BaseModel):
            input1: int = 1
            output1: int
            output2: int
            output3: int
            output4: int
            output5: int
            output6: int

            def execute(self) -> None:
                pass

        with pytest.raises(NodeContractError, match="maximum allowed is 5"):
            NodeRegistry().register(SixOutputsNode)

    def test_unprefixed_or_typo_field_rejected(self) -> None:
        class TypoFieldNode(BaseModel):
            inpt_url: str = "https://example.com"
            output_html: str

            def execute(self) -> None:
                self.output_html = ""

        with pytest.raises(NodeContractError, match="must start with 'input' or 'output'"):
            NodeRegistry().register(TypoFieldNode)

    def test_missing_execute_rejected(self) -> None:
        class NoExecuteNode(BaseModel):
            input1: str = "hi"
            output1: str

        with pytest.raises(NodeContractError, match="must define an execute"):
            NodeRegistry().register(NoExecuteNode)

    def test_non_pydantic_class_rejected(self) -> None:
        class PlainClass:
            def execute(self) -> None:
                pass

        with pytest.raises(NodeContractError, match="must inherit from pydantic.BaseModel"):
            NodeRegistry().register(PlainClass)  # type: ignore[arg-type]

    def test_label_stripping_and_bool_vs_int_classification(self) -> None:
        class LabelCheckNode(BaseModel):
            input_url: str = "x"
            input1: bool = True
            output_count: int

            def execute(self) -> None:
                self.output_count = 1

        spec = NodeRegistry().register(LabelCheckNode)
        assert spec.inputs["input_url"].label == "url"
        assert spec.inputs["input1"].label == "input1"
        assert spec.inputs["input1"].type_kind == "bool"
        assert spec.outputs["output_count"].label == "count"
        assert spec.outputs["output_count"].type_kind == "int"

    def test_node_docstring_is_optional_and_does_not_inherit_basemodel_docs(self) -> None:
        class UndocumentedNode(BaseModel):
            input_x: int = 1
            output_y: int

            def execute(self) -> None:
                self.output_y = self.input_x

        class DocumentedNode(BaseModel):
            """
            Multi-line summary.

            Details here.
            """

            output_y: int

            def execute(self) -> None:
                self.output_y = 1

        class UserBaseNode(BaseModel):
            """Shared user base description."""

        class InheritingUserNode(UserBaseNode):
            output_y: int

            def execute(self) -> None:
                self.output_y = 2

        class ClearedDocNode(UserBaseNode):
            """   """

            output_y: int

            def execute(self) -> None:
                self.output_y = 3

        reg = NodeRegistry()
        assert reg.register(UndocumentedNode).description == ""
        assert reg.register(DocumentedNode).description == "Multi-line summary.\n\nDetails here."
        assert reg.register(InheritingUserNode).description == "Shared user base description."
        assert reg.register(ClearedDocNode).description == ""

        T = TypeVar("T")

        class PlainMixin:
            pass

        class MixinNoDocNode(PlainMixin, BaseModel):
            output_y: int

            def execute(self) -> None:
                self.output_y = 4

        class GenericBoxNode(BaseModel, Generic[T]):
            input_v: T
            output_v: T

            def execute(self) -> None:
                self.output_v = self.input_v

        DynNode = create_model("DynNode", input_x=(int, 1), output_y=(int, ...))
        DynNode.execute = lambda self: setattr(self, "output_y", self.input_x)  # type: ignore[attr-defined]

        assert reg.register(MixinNoDocNode).description == ""
        assert reg.register(GenericBoxNode).description == ""
        assert reg.register(GenericBoxNode[int]).description == ""
        assert reg.register(DynNode).description == ""


# ---------------------------------------------------------------------------
# 2. Graph Compilation & Cycle Rejection
# ---------------------------------------------------------------------------


class TestGraphCompilation:
    @pytest.fixture()
    def registry(self) -> NodeRegistry:
        reg = NodeRegistry()
        for cls in (AddNode, ScaleFloatNode, FormatNode, AnyProducer):
            reg.register(cls)
        return reg

    def test_rejects_self_loop(self, registry: NodeRegistry) -> None:
        payload = {
            "nodes": [{"id": "n1", "type": "AddNode", "values": {}}],
            "edges": [
                {
                    "id": "e1",
                    "source": "n1",
                    "source_port": "output_sum",
                    "target": "n1",
                    "target_port": "input_a",
                }
            ],
        }
        with pytest.raises(GraphError, match="Self-loop"):
            compile_graph(payload, registry)

    def test_rejects_two_node_cycle(self, registry: NodeRegistry) -> None:
        payload = {
            "nodes": [
                {"id": "n1", "type": "AddNode", "values": {}},
                {"id": "n2", "type": "AddNode", "values": {}},
            ],
            "edges": [
                {
                    "id": "e1",
                    "source": "n1",
                    "source_port": "output_sum",
                    "target": "n2",
                    "target_port": "input_a",
                },
                {
                    "id": "e2",
                    "source": "n2",
                    "source_port": "output_sum",
                    "target": "n1",
                    "target_port": "input_a",
                },
            ],
        }
        with pytest.raises(GraphError, match="cycle"):
            compile_graph(payload, registry)

    def test_rejects_three_node_cycle(self, registry: NodeRegistry) -> None:
        payload = {
            "nodes": [
                {"id": "n1", "type": "AddNode", "values": {}},
                {"id": "n2", "type": "AddNode", "values": {}},
                {"id": "n3", "type": "AddNode", "values": {}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_sum", "target": "n2", "target_port": "input_a"},
                {"id": "e2", "source": "n2", "source_port": "output_sum", "target": "n3", "target_port": "input_a"},
                {"id": "e3", "source": "n3", "source_port": "output_sum", "target": "n1", "target_port": "input_a"},
            ],
        }
        with pytest.raises(GraphError, match="cycle"):
            compile_graph(payload, registry)

    def test_rejects_duplicate_incoming_wire_on_same_input(self, registry: NodeRegistry) -> None:
        payload = {
            "nodes": [
                {"id": "n1", "type": "AddNode", "values": {}},
                {"id": "n2", "type": "AddNode", "values": {}},
                {"id": "n3", "type": "AddNode", "values": {}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_sum", "target": "n3", "target_port": "input_a"},
                {"id": "e2", "source": "n2", "source_port": "output_sum", "target": "n3", "target_port": "input_a"},
            ],
        }
        with pytest.raises(GraphError, match="already has an incoming wire"):
            compile_graph(payload, registry)

    def test_rejects_incompatible_port_types(self, registry: NodeRegistry) -> None:
        payload = {
            "nodes": [
                {"id": "n1", "type": "FormatNode", "values": {"input_val": "x"}},
                {"id": "n2", "type": "AddNode", "values": {}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_text", "target": "n2", "target_port": "input_a"},
            ],
        }
        with pytest.raises(GraphError, match="Type mismatch"):
            compile_graph(payload, registry)

    def test_allows_int_to_float_widening(self, registry: NodeRegistry) -> None:
        payload = {
            "nodes": [
                {"id": "n1", "type": "AddNode", "values": {"input_a": 2, "input_b": 3}},
                {"id": "n2", "type": "ScaleFloatNode", "values": {"input_factor": 1.5}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_sum", "target": "n2", "target_port": "input_val"},
            ],
        }
        compiled = compile_graph(payload, registry)
        assert compiled.order == ["n1", "n2"]


# ---------------------------------------------------------------------------
# 3. Strict Output Validation & Runtime Execution Semantics
# ---------------------------------------------------------------------------


class TestStrictValidationAndExecution:
    def test_strict_output_rejects_string_for_int(self) -> None:
        class BadStrOutput(BaseModel):
            output_num: int

            def execute(self) -> None:
                self.output_num = "123"  # type: ignore[assignment]

        app = App().register(BadStrOutput)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "BadStrOutput", "values": {}}], "edges": []}
        )
        assert ctx.status == "failed"
        assert ctx.failed == 1
        assert ctx.passed == 0
        assert "ValidationError" in (ctx.records["n1"].error or "")

    def test_strict_output_rejects_bool_for_int(self) -> None:
        class BadBoolOutput(BaseModel):
            output_num: int

            def execute(self) -> None:
                self.output_num = True  # bool subclasses int; strict=True must reject

        app = App().register(BadBoolOutput)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "BadBoolOutput", "values": {}}], "edges": []}
        )
        assert ctx.status == "failed"
        assert "ValidationError" in (ctx.records["n1"].error or "")

    def test_unassigned_output_fails_explicitly(self) -> None:
        class ForgotOutput(BaseModel):
            input_x: int = 1
            output_y: int

            def execute(self) -> None:
                _ = self.input_x + 1  # Forgot to set self.output_y

        app = App().register(ForgotOutput)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "ForgotOutput", "values": {}}], "edges": []}
        )
        assert ctx.status == "failed"
        assert "was not assigned" in (ctx.records["n1"].error or "")

    def test_strict_wired_input_rejects_uncoerced_any_mismatch(self) -> None:
        """Any -> int passes graph compilation, but strict runtime validation rejects '42'."""
        app = App().register(AnyProducer, AddNode)
        ctx = app.runner.run_sync(
            {
                "nodes": [
                    {"id": "n1", "type": "AnyProducer", "values": {"input_raw": "42"}},
                    {"id": "n2", "type": "AddNode", "values": {"input_b": 1}},
                ],
                "edges": [
                    {"id": "e1", "source": "n1", "source_port": "output_val", "target": "n2", "target_port": "input_a"},
                ],
            }
        )
        assert ctx.status == "failed"
        assert ctx.records["n1"].status == "done"
        assert ctx.records["n2"].status == "error"
        assert "ValidationError" in (ctx.records["n2"].error or "")

    def test_lax_ui_coercion_for_unwired_inputs(self) -> None:
        app = App().register(BoolAndListUiNode)
        ctx = app.runner.run_sync(
            {
                "nodes": [
                    {
                        "id": "n1",
                        "type": "BoolAndListUiNode",
                        "values": {"input_flag": "true", "input_nums": "[10, 20, 5]"},
                    }
                ],
                "edges": [],
            }
        )
        assert ctx.status == "completed"
        assert ctx.outputs[("n1", "output_summary")] == "True:35"

    def test_fresh_instance_per_run_prevents_state_leakage(self) -> None:
        app = App().register(MutateListNode)
        payload = {
            "nodes": [
                {"id": "n1", "type": "MutateListNode", "values": {"input_items": "[1, 2]", "input_append": "7"}}
            ],
            "edges": [],
        }
        ctx1 = app.runner.run_sync(payload)
        ctx2 = app.runner.run_sync(payload)
        assert ctx1.outputs[("n1", "output_items")] == [1, 2, 7]
        assert ctx2.outputs[("n1", "output_items")] == [1, 2, 7]

    def test_downstream_skipped_on_error_while_independent_branch_runs(self) -> None:
        app = App().register(FailNode, FormatNode, AddNode)
        payload = {
            "nodes": [
                {"id": "fail_1", "type": "FailNode", "values": {"input_msg": "network down"}},
                {"id": "down_1", "type": "FormatNode", "values": {}},
                {"id": "indep_1", "type": "AddNode", "values": {"input_a": 4, "input_b": 6}},
            ],
            "edges": [
                {
                    "id": "e1",
                    "source": "fail_1",
                    "source_port": "output_out",
                    "target": "down_1",
                    "target_port": "input_val",
                }
            ],
        }
        ctx = app.runner.run_sync(payload)
        assert ctx.status == "failed"
        assert ctx.records["fail_1"].status == "error"
        assert "about to fail" in ctx.records["fail_1"].stdout
        assert "stderr trace" in ctx.records["fail_1"].stderr
        assert ctx.records["down_1"].status == "skipped"
        assert ctx.records["indep_1"].status == "done"
        assert ctx.outputs[("indep_1", "output_sum")] == 10
        assert ctx.passed == 1
        assert ctx.failed == 1

    def test_async_execute_supported(self) -> None:
        app = App().register(AsyncEchoNode)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "AsyncEchoNode", "values": {"input_text": "microoflow"}}], "edges": []}
        )
        assert ctx.status == "completed"
        assert ctx.outputs[("n1", "output_text")] == "MICROOFLOW"


# ---------------------------------------------------------------------------
# 4. Mutable Fan-Out Deepcopy Isolation
# ---------------------------------------------------------------------------


class TestMutableFanOutIsolation:
    def test_list_fanout_mutation_isolated_between_branches(self) -> None:
        app = App().register(EmitListNode, MutateListNode)
        payload = {
            "nodes": [
                {"id": "src", "type": "EmitListNode", "values": {"input_items": "[1, 2, 3]"}},
                {"id": "branch_a", "type": "MutateListNode", "values": {"input_append": "100"}},
                {"id": "branch_b", "type": "MutateListNode", "values": {"input_append": "200"}},
            ],
            "edges": [
                {"id": "e1", "source": "src", "source_port": "output_items", "target": "branch_a", "target_port": "input_items"},
                {"id": "e2", "source": "src", "source_port": "output_items", "target": "branch_b", "target_port": "input_items"},
            ],
        }
        ctx = app.runner.run_sync(payload)
        assert ctx.status == "completed"
        assert ctx.outputs[("src", "output_items")] == [1, 2, 3]
        assert ctx.outputs[("branch_a", "output_items")] == [1, 2, 3, 100]
        assert ctx.outputs[("branch_b", "output_items")] == [1, 2, 3, 200]

    def test_nested_dict_fanout_mutation_isolated(self) -> None:
        app = App().register(EmitNestedDictNode, MutateNestedDictNode)
        payload = {
            "nodes": [
                {"id": "src", "type": "EmitNestedDictNode", "values": {}},
                {"id": "b1", "type": "MutateNestedDictNode", "values": {"input_tag": "alpha"}},
                {"id": "b2", "type": "MutateNestedDictNode", "values": {"input_tag": "beta"}},
            ],
            "edges": [
                {"id": "e1", "source": "src", "source_port": "output_payload", "target": "b1", "target_port": "input_payload"},
                {"id": "e2", "source": "src", "source_port": "output_payload", "target": "b2", "target_port": "input_payload"},
            ],
        }
        ctx = app.runner.run_sync(payload)
        assert ctx.status == "completed"
        assert ctx.outputs[("src", "output_payload")] == {"meta": {"tags": ["base"]}, "count": 1}
        assert ctx.outputs[("b1", "output_payload")] == {"meta": {"tags": ["base", "alpha"]}, "count": 11}
        assert ctx.outputs[("b2", "output_payload")] == {"meta": {"tags": ["base", "beta"]}, "count": 11}


# ---------------------------------------------------------------------------
# 5. Headless JSON Execution & SSE Event Lifecycle
# ---------------------------------------------------------------------------


class TestHeadlessAndEvents:
    def test_headless_run_file_executes_pipeline_and_emits_sse(self, tmp_path: Path) -> None:
        flow_file = tmp_path / "pipeline.flow.json"
        flow_data = {
            "version": 1,
            "nodes": [
                {"id": "n1", "type": "AddNode", "x": 100, "y": 100, "values": {"input_a": "7", "input_b": "3"}},
                {"id": "n2", "type": "ScaleFloatNode", "x": 400, "y": 100, "values": {"input_factor": "2.5"}},
                {"id": "n3", "type": "FormatNode", "x": 700, "y": 100, "values": {"input_prefix": "Total"}},
            ],
            "edges": [
                {"id": "e1", "source": "n1", "source_port": "output_sum", "target": "n2", "target_port": "input_val"},
                {"id": "e2", "source": "n2", "source_port": "output_result", "target": "n3", "target_port": "input_val"},
            ],
        }
        flow_file.write_text(json.dumps(flow_data), encoding="utf-8")

        app = App().register(AddNode, ScaleFloatNode, FormatNode)
        sub = app.bus.subscribe()

        try:
            ctx = app.run_file(flow_file)
        finally:
            app.bus.unsubscribe(sub)

        assert ctx.status == "completed"
        assert ctx.passed == 3
        assert ctx.failed == 0
        assert ctx.outputs[("n1", "output_sum")] == 10
        assert ctx.outputs[("n2", "output_result")] == 25.0
        assert ctx.outputs[("n3", "output_text")] == "Total: 25.0"
        assert "formatting 25.0" in ctx.records["n3"].stdout

        # Drain SSE stream and verify lifecycle order
        events: list[dict[str, Any]] = []
        while True:
            try:
                raw = sub.get_nowait()
                assert raw.startswith("data: ")
                events.append(json.loads(raw[len("data: ") :].strip()))
            except queue.Empty:
                break

        event_names = [e["event"] for e in events]
        assert event_names == [
            "run_started",
            "node_running",
            "node_done",
            "node_running",
            "node_done",
            "node_running",
            "node_done",
            "run_finished",
        ]
        assert events[-1]["status"] == "completed"
        assert events[-1]["passed"] == 3
        assert events[-1]["failed"] == 0


# ---------------------------------------------------------------------------
# 6. Node Output Inspector (/api/inspect) Serialization, Truncation & 404s
# ---------------------------------------------------------------------------


class TestNodeInspection:
    def test_inspect_full_value_json_formatting_exceeds_sse_preview(self) -> None:
        class RichOutputNode(BaseModel):
            output_text: str
            output_data: dict[str, Any]

            def execute(self) -> None:
                self.output_text = "A" * 1_200
                self.output_data = {
                    "items": [{"id": 1, "label": "café"}, {"id": 2, "label": "node"}],
                    "nested": {"ok": True},
                }

        app = App().register(RichOutputNode)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "RichOutputNode", "values": {}}], "edges": []}
        )

        # SSE preview stays capped at 400 chars while /api/inspect returns full formatted data
        assert ctx.records["n1"].outputs_preview["output_text"]["truncated"] is True

        inspected = app.runner.inspect_node(ctx.run_id, "n1")
        assert inspected is not None
        assert inspected["status"] == "done"

        text_info = inspected["outputs"]["output_text"]
        assert text_info["type"] == "str"
        assert text_info["length"] == 1_200
        assert text_info["truncated"] is False
        assert text_info["value"] == "A" * 1_200

        data_info = inspected["outputs"]["output_data"]
        assert data_info["type"] == "dict"
        assert data_info["length"] == 2
        assert data_info["truncated"] is False
        assert "\n  " in data_info["value"]  # Pretty-printed with indent=2
        assert "café" in data_info["value"]  # ensure_ascii=False preserved
        assert json.loads(data_info["value"]) == ctx.outputs[("n1", "output_data")]

    def test_inspect_100kb_truncation_guard_and_bytes_summary(self) -> None:
        class HugeOutputNode(BaseModel):
            output_big_str: str
            output_big_list: list[str]
            output_blob: bytes

            def execute(self) -> None:
                self.output_big_str = "X" * 120_000
                self.output_big_list = ["y" * 25 for _ in range(5_000)]
                self.output_blob = b"\x00\x01\x02\x03" * 64

        app = App().register(HugeOutputNode)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "HugeOutputNode", "values": {}}], "edges": []}
        )
        inspected = app.runner.inspect_node(ctx.run_id, "n1")
        assert inspected is not None

        str_info = inspected["outputs"]["output_big_str"]
        assert str_info["length"] == 120_000
        assert str_info["truncated"] is True
        assert len(str_info["value"]) == 100_000

        list_info = inspected["outputs"]["output_big_list"]
        assert list_info["type"] == "list"
        assert list_info["length"] == 5_000
        assert list_info["truncated"] is True
        assert len(list_info["value"]) == 100_000

        blob_info = inspected["outputs"]["output_blob"]
        assert blob_info == {
            "type": "bytes",
            "length": 256,
            "value": "<bytes 256 bytes>",
            "truncated": True,
        }

    def test_inspect_error_node_returns_error_and_captured_streams(self) -> None:
        app = App().register(FailNode)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "f1", "type": "FailNode", "values": {"input_msg": "disk full"}}], "edges": []}
        )

        inspected = app.runner.inspect_node(ctx.run_id, "f1")
        assert inspected is not None
        assert inspected["run_id"] == ctx.run_id
        assert inspected["node_id"] == "f1"
        assert inspected["status"] == "error"
        assert inspected["outputs"] == {}
        assert "disk full" in (inspected["error"] or "")
        assert "about to fail" in inspected["stdout"]
        assert "stderr trace" in inspected["stderr"]

    def test_inspect_stale_run_id_returns_none_and_http_404(self, tmp_path: Path) -> None:
        app = App().register(EmitNestedDictNode)
        payload = {"nodes": [{"id": "n1", "type": "EmitNestedDictNode", "values": {}}], "edges": []}

        ctx1 = app.runner.run_sync(payload)
        ctx2 = app.runner.run_sync(payload)
        assert ctx1.run_id != ctx2.run_id

        # Runner-level checks
        assert app.runner.inspect_node(ctx1.run_id, "n1") is None
        assert app.runner.inspect_node(ctx2.run_id, "unknown_node") is None
        assert app.runner.inspect_node(ctx2.run_id, "n1") is not None

        # HTTP endpoint checks on an ephemeral localhost port
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title="Test Studio",
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=tmp_path,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            # Active run_id returns 200 with formatted output
            with urllib.request.urlopen(f"{base_url}/api/inspect/{ctx2.run_id}/n1", timeout=3) as resp:
                assert resp.status == 200
                body = json.loads(resp.read().decode("utf-8"))
                assert body["run_id"] == ctx2.run_id
                assert json.loads(body["outputs"]["output_payload"]["value"])["count"] == 1

            # Stale run_id returns 404
            with pytest.raises(urllib.error.HTTPError) as stale_exc:
                urllib.request.urlopen(f"{base_url}/api/inspect/{ctx1.run_id}/n1", timeout=3)
            assert stale_exc.value.code == 404
            assert json.loads(stale_exc.value.read().decode("utf-8")) == {
                "error": "Run record not found."
            }

            # Unknown node_id on active run_id also returns 404
            with pytest.raises(urllib.error.HTTPError) as missing_exc:
                urllib.request.urlopen(f"{base_url}/api/inspect/{ctx2.run_id}/does_not_exist", timeout=3)
            assert missing_exc.value.code == 404
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


class TestBoundedSerializationAndDeepcopyFastPath:
    def test_make_preview_bounds_huge_circular_and_unrepresentable_values(self) -> None:
        small = make_preview({"a": [1, 2], "b": (3,)})
        assert small == {
            "type": "dict",
            "length": 2,
            "preview": "{'a': [1, 2], 'b': (3,)}",
            "truncated": False,
        }

        huge_list = list(range(200_000))
        t0 = time.perf_counter()
        list_prev = make_preview(huge_list)
        assert (time.perf_counter() - t0) < 0.25
        assert list_prev["type"] == "list"
        assert list_prev["length"] == 200_000
        assert list_prev["truncated"] is True
        assert list_prev["preview"].endswith("...")
        assert len(list_prev["preview"]) <= 403

        huge_dict = {f"k{i}": i for i in range(100_000)}
        t1 = time.perf_counter()
        dict_prev = make_preview(huge_dict)
        assert (time.perf_counter() - t1) < 0.25
        assert dict_prev["type"] == "dict"
        assert dict_prev["length"] == 100_000
        assert dict_prev["truncated"] is True

        cyc: list[Any] = [1]
        cyc.append(cyc)
        cyc_prev = make_preview(cyc)
        assert cyc_prev["preview"] == "[1, [...]]"
        assert cyc_prev["truncated"] is False

        class BadRepr:
            def __repr__(self) -> str:
                raise ValueError("repr exploded")

        bad_prev = make_preview(BadRepr())
        assert "unrepresentable BadRepr" in bad_prev["preview"]

    def test_serialize_inspect_value_bounds_huge_containers_quickly(self) -> None:
        huge_list = [f"item_{i}" for i in range(150_000)]
        t0 = time.perf_counter()
        res_list = _serialize_inspect_value(huge_list, max_chars=100_000)
        assert (time.perf_counter() - t0) < 0.5
        assert res_list["type"] == "list"
        assert res_list["length"] == 150_000
        assert res_list["truncated"] is True
        assert len(res_list["value"]) == 100_000

        huge_dict = {f"key_{i}": i for i in range(100_000)}
        t1 = time.perf_counter()
        res_dict = _serialize_inspect_value(huge_dict, max_chars=100_000)
        assert (time.perf_counter() - t1) < 0.5
        assert res_dict["type"] == "dict"
        assert res_dict["length"] == 100_000
        assert res_dict["truncated"] is True
        assert len(res_dict["value"]) == 100_000

        huge_tuple = tuple(range(150_000))
        t2 = time.perf_counter()
        res_tup = _serialize_inspect_value(huge_tuple, max_chars=10_000)
        assert (time.perf_counter() - t2) < 0.25
        assert res_tup["type"] == "tuple"
        assert res_tup["length"] == 150_000
        assert res_tup["truncated"] is True
        assert len(res_tup["value"]) == 10_000

    def test_safe_deepcopy_skips_pure_immutable_tuples_but_copies_nested_mutables(self) -> None:
        pure_tuple = (1, "abc", (True, 2.5, None, frozenset({3, 4})))
        assert _safe_deepcopy(pure_tuple) is pure_tuple

        mixed_tuple = ([1, 2], {"nested": "v"})
        copied = _safe_deepcopy(mixed_tuple)
        assert copied is not mixed_tuple
        assert copied[0] is not mixed_tuple[0]
        assert copied[1] is not mixed_tuple[1]
        copied[0].append(3)
        assert mixed_tuple[0] == [1, 2]

