from __future__ import annotations

import asyncio
import json
import math
import queue
import threading
import urllib.request
from pathlib import Path
from typing import Annotated, Any

import pytest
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
    NodeContractError,
    TableView,
)
from microoflow.registry import NodeRegistry
from microoflow.server import MicrooflowHTTPServer


# ---------------------------------------------------------------------------
# 1. Python View Mixin Registration & Contract Tests
# ---------------------------------------------------------------------------


class TestViewRegistrationContract:
    def test_both_base_class_mro_orders_and_arbitrary_input_names_allowed(self) -> None:
        class MdFirst(MarkdownView, BaseModel):
            """Markdown view with custom input field name."""

            input_html: str

        class MdSecond(BaseModel, MarkdownView):
            input_body: str = "# default"

        class HtmlFirst(HTMLView, BaseModel):
            input_html: str

        class HtmlSecond(BaseModel, HTMLView):
            input_markup: str = "<p>ok</p>"

        reg = NodeRegistry()
        s1 = reg.register(MdFirst)
        s2 = reg.register(MdSecond)
        s3 = reg.register(HtmlFirst)
        s4 = reg.register(HtmlSecond)

        assert s1.view_kind == "markdown"
        assert s1.view_input_port == "input_html"
        assert s1.description == "Markdown view with custom input field name."
        assert s1.outputs == {}
        assert s2.view_kind == "markdown"
        assert s2.view_input_port == "input_body"
        assert s2.description == ""
        assert s2.inputs["input_body"].default == "# default"
        assert s3.view_kind == "html"
        assert s3.view_input_port == "input_html"
        assert s3.description == ""
        assert s3.outputs == {}
        assert s4.view_kind == "html"
        assert s4.view_input_port == "input_markup"
        assert s4.description == ""
        assert s4.inputs["input_markup"].default == "<p>ok</p>"

    def test_all_seven_view_classes_register_with_expected_kinds(self) -> None:
        class MdNode(MarkdownView, BaseModel):
            input_data: str

        class HtmlNode(HTMLView, BaseModel):
            input_html: str

        class CsvNode(CsvView, BaseModel):
            input_csv: str

        class JsonStrNode(JsonView, BaseModel):
            input_data: str

        class JsonDictNode(JsonView, BaseModel):
            input_data: dict[str, Any]

        class JsonListDictNode(JsonView, BaseModel):
            input_data: list[dict[str, Any]]

        class JsonUnionNode(JsonView, BaseModel):
            input_data: str | dict[str, Any] | list[str]

        class DictNode(DictView, BaseModel):
            input_obj: dict[str, int]

        class ListNode(ListView, BaseModel):
            input_items: list[str]

        class TableNode(TableView, BaseModel):
            input_rows: list[dict[str, Any]] | str

        class DataNode(DataView, BaseModel):
            input_val: str | int | float | bool | tuple

        class TupleNode(DataView, BaseModel):
            input_pair: tuple[int, str]

        reg = NodeRegistry()
        for cls in (
            MdNode,
            HtmlNode,
            CsvNode,
            JsonStrNode,
            JsonDictNode,
            JsonListDictNode,
            JsonUnionNode,
            DictNode,
            ListNode,
            TableNode,
            DataNode,
            TupleNode,
        ):
            reg.register(cls)

        assert reg.get("MdNode").view_kind == "markdown"
        assert reg.get("HtmlNode").view_kind == "html"
        assert reg.get("CsvNode").view_kind == "csv"
        assert reg.get("JsonUnionNode").view_kind == "json"
        assert reg.get("DictNode").view_kind == "dict"
        assert reg.get("ListNode").view_kind == "list"
        assert reg.get("TableNode").view_kind == "table"
        assert reg.get("DataNode").view_kind == "data"
        # tuple remains type_kind == "any" as requested
        assert reg.get("TupleNode").inputs["input_pair"].type_kind == "any"

    def test_rejects_conflicting_multiple_views(self) -> None:
        class ConflictNode(MarkdownView, TableView, BaseModel):
            input_data: str

        with pytest.raises(NodeContractError, match="cannot inherit multiple output views"):
            NodeRegistry().register(ConflictNode)

    def test_rejects_view_without_input_field(self) -> None:
        class EmptyView(MarkdownView, BaseModel):
            pass

        with pytest.raises(NodeContractError, match="must declare at least one 'input\\*' field"):
            NodeRegistry().register(EmptyView)

    def test_rejects_incompatible_input_types_for_views(self) -> None:
        class BadMdInt(MarkdownView, BaseModel):
            input_data: int

        class BadMdTuple(MarkdownView, BaseModel):
            input_data: tuple[str, int]

        class BadHtmlInt(HTMLView, BaseModel):
            input_html: int

        class BadHtmlDict(HTMLView, BaseModel):
            input_html: dict[str, Any]

        class BadCsvList(CsvView, BaseModel):
            input_data: list[str]

        class BadJsonBool(JsonView, BaseModel):
            input_data: bool

        class BadDictStr(DictView, BaseModel):
            input_data: str

        class BadListDict(ListView, BaseModel):
            input_data: dict[str, Any]

        class BadTableInt(TableView, BaseModel):
            input_data: int

        class BadDataList(DataView, BaseModel):
            input_data: list[int]

        class BadDataDict(DataView, BaseModel):
            input_data: dict[str, Any]

        reg = NodeRegistry()
        for bad_cls in (
            BadMdInt,
            BadMdTuple,
            BadHtmlInt,
            BadHtmlDict,
            BadCsvList,
            BadJsonBool,
            BadDictStr,
            BadListDict,
            BadTableInt,
            BadDataList,
            BadDataDict,
        ):
            with pytest.raises(NodeContractError, match="incompatible"):
                reg.register(bad_cls)

    def test_rejects_non_input_output_field_on_view_node(self) -> None:
        class BadFieldView(MarkdownView, BaseModel):
            input_data: str
            label: str = "x"

        with pytest.raises(NodeContractError, match="must start with 'input' or 'output'"):
            NodeRegistry().register(BadFieldView)

    def test_annotated_optional_union_none_only_and_multi_input_port_selection(self) -> None:
        class AnnotatedOptMd(MarkdownView, BaseModel):
            input_md: Annotated[str | None, Field(description="Optional markdown")] = None

        class MultiInputPreferData(JsonView, BaseModel):
            input_label: str = "meta"
            input_data: dict[str, Any]

        class NoneOnlyView(MarkdownView, BaseModel):
            input_data: None = None

        class MixedInvalidUnionView(MarkdownView, BaseModel):
            input_data: str | int

        class TooManyInputsView(MarkdownView, BaseModel):
            input_1: str = "a"
            input_2: str = "b"
            input_3: str = "c"
            input_4: str = "d"
            input_5: str = "e"
            input_6: str = "f"

        class TooManyOutputsView(MarkdownView, BaseModel):
            input_data: str = "a"
            output_1: str
            output_2: str
            output_3: str
            output_4: str
            output_5: str
            output_6: str

        reg = NodeRegistry()
        spec_ann = reg.register(AnnotatedOptMd)
        assert spec_ann.view_kind == "markdown"
        assert spec_ann.inputs["input_md"].type_kind == "str"

        spec_multi = reg.register(MultiInputPreferData)
        assert spec_multi.view_input_port == "input_data"

        with pytest.raises(NodeContractError, match="incompatible"):
            reg.register(NoneOnlyView)
        with pytest.raises(NodeContractError, match="incompatible"):
            reg.register(MixedInvalidUnionView)
        with pytest.raises(NodeContractError, match="maximum allowed is 5"):
            reg.register(TooManyInputsView)
        with pytest.raises(NodeContractError, match="maximum allowed is 5"):
            reg.register(TooManyOutputsView)


# ---------------------------------------------------------------------------
# 2. Execution Semantics: Sink, Pass-Through, Custom Execute, & Serialization
# ---------------------------------------------------------------------------


class TestViewExecutionAndSerialization:
    def test_terminal_sink_and_passthrough_and_custom_execute(self) -> None:
        class ProduceMd(BaseModel):
            output_md: str

            def execute(self) -> None:
                self.output_md = "# Hello\n**Microoflow**"

        class PassMdView(MarkdownView, BaseModel):
            input_data: str
            output_data: str

        class CustomMdView(MarkdownView, BaseModel):
            input_data: str
            output_len: int

            def execute(self) -> None:
                self.output_len = len(self.input_data)

        class TerminalMdView(MarkdownView, BaseModel):
            input_data: str

        app = App().register(ProduceMd, PassMdView, CustomMdView, TerminalMdView)
        sub = app.bus.subscribe()
        try:
            ctx = app.runner.run_sync(
                {
                    "nodes": [
                        {"id": "src", "type": "ProduceMd", "values": {}},
                        {"id": "pass_v", "type": "PassMdView", "values": {}},
                        {"id": "cust_v", "type": "CustomMdView", "values": {}},
                        {"id": "sink_v", "type": "TerminalMdView", "values": {}},
                    ],
                    "edges": [
                        {"id": "e1", "source": "src", "source_port": "output_md", "target": "pass_v", "target_port": "input_data"},
                        {"id": "e2", "source": "pass_v", "source_port": "output_data", "target": "cust_v", "target_port": "input_data"},
                        {"id": "e3", "source": "pass_v", "source_port": "output_data", "target": "sink_v", "target_port": "input_data"},
                    ],
                }
            )
        finally:
            app.bus.unsubscribe(sub)

        assert ctx.status == "completed"
        assert ctx.passed == 4
        assert ctx.outputs[("pass_v", "output_data")] == "# Hello\n**Microoflow**"
        assert ctx.outputs[("cust_v", "output_len")] == len("# Hello\n**Microoflow**")

        # Inspect returns view payload for all 3 View nodes (including terminal sink with 0 outputs)
        for nid in ("pass_v", "cust_v", "sink_v"):
            inspected = app.runner.inspect_node(ctx.run_id, nid)
            assert inspected is not None
            assert inspected["view"]["kind"] == "markdown"
            assert inspected["view"]["payload"]["data"] == "# Hello\n**Microoflow**"

        # Verify SSE node_done carried compact view_kind flag
        events: list[dict[str, Any]] = []
        while True:
            try:
                raw = sub.get_nowait()
                events.append(json.loads(raw[len("data: ") :].strip()))
            except queue.Empty:
                break
        view_done = [e for e in events if e["event"] == "node_done" and e["node_id"] == "sink_v"]
        assert len(view_done) == 1
        assert view_done[0]["view_kind"] == "markdown"

    def test_passthrough_enforces_strict_output_validation(self) -> None:
        class MismatchedPassthrough(MarkdownView, BaseModel):
            input_data: str = "hello"
            output_num: int

        app = App().register(MismatchedPassthrough)
        ctx = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "MismatchedPassthrough", "values": {}}], "edges": []}
        )
        assert ctx.status == "failed"
        assert "ValidationError" in (ctx.records["n1"].error or "")

    def test_data_view_preserves_tuple_bool_non_finite_float_and_dict_entries(self) -> None:
        class EmitObjects(BaseModel):
            output_tuple: tuple[str, int, bool, float]
            output_nan: float
            output_big: int
            output_dict: dict[str, Any]

            def execute(self) -> None:
                self.output_tuple = ("item", 7, False, 3.5)
                self.output_nan = float("nan")
                self.output_big = 10**25
                self.output_dict = {"b": 2, "a": [1, 2]}

        class TupleDataView(DataView, BaseModel):
            input_val: Any

        class NanDataView(DataView, BaseModel):
            input_val: float

        class BigIntDataView(DataView, BaseModel):
            input_val: int

        class ShowDictView(DictView, BaseModel):
            input_data: dict[str, Any]

        app = App().register(
            EmitObjects, TupleDataView, NanDataView, BigIntDataView, ShowDictView
        )
        ctx = app.runner.run_sync(
            {
                "nodes": [
                    {"id": "src", "type": "EmitObjects", "values": {}},
                    {"id": "v_tup", "type": "TupleDataView", "values": {}},
                    {"id": "v_nan", "type": "NanDataView", "values": {}},
                    {"id": "v_big", "type": "BigIntDataView", "values": {}},
                    {"id": "v_dict", "type": "ShowDictView", "values": {}},
                ],
                "edges": [
                    {"id": "e1", "source": "src", "source_port": "output_tuple", "target": "v_tup", "target_port": "input_val"},
                    {"id": "e2", "source": "src", "source_port": "output_nan", "target": "v_nan", "target_port": "input_val"},
                    {"id": "e3", "source": "src", "source_port": "output_big", "target": "v_big", "target_port": "input_val"},
                    {"id": "e4", "source": "src", "source_port": "output_dict", "target": "v_dict", "target_port": "input_data"},
                ],
            }
        )
        assert ctx.status == "completed"

        tup_view = app.runner.inspect_node(ctx.run_id, "v_tup")["view"]["payload"]
        assert tup_view["python_type"] == "tuple"
        assert [item["python_type"] for item in tup_view["items"]] == ["str", "int", "bool", "float"]

        nan_view = app.runner.inspect_node(ctx.run_id, "v_nan")["view"]["payload"]
        assert nan_view["python_type"] == "float"
        assert nan_view["data"] is None
        assert nan_view["non_finite"] is True
        assert math.isnan(ctx.outputs[("src", "output_nan")])

        big_view = app.runner.inspect_node(ctx.run_id, "v_big")["view"]["payload"]
        assert big_view["python_type"] == "int"
        assert big_view["safe_int"] is False
        assert big_view["data"] == str(10**25)

        # Entire /api/inspect response must be strict RFC-8259 JSON (allow_nan=False)
        json.dumps(app.runner.inspect_node(ctx.run_id, "v_nan"), allow_nan=False)

        dict_view = app.runner.inspect_node(ctx.run_id, "v_dict")["view"]["payload"]
        assert dict_view["python_type"] == "dict"
        assert [e["key"] for e in dict_view["entries"]] == ["b", "a"]

    def test_async_view_override_and_multiple_outputs_unassigned_rule(self) -> None:
        class AsyncMdView(MarkdownView, BaseModel):
            input_data: str = "async md"
            output_chars: int

            async def execute(self) -> None:
                await asyncio.sleep(0.005)
                self.output_chars = len(self.input_data)

        class MultiOutputWithoutExecute(MarkdownView, BaseModel):
            input_data: str = "x"
            output_a: str
            output_b: str

        app = App().register(AsyncMdView, MultiOutputWithoutExecute)
        assert app.registry.get("AsyncMdView").is_async is True

        ctx_ok = app.runner.run_sync(
            {"nodes": [{"id": "n1", "type": "AsyncMdView", "values": {}}], "edges": []}
        )
        assert ctx_ok.status == "completed"
        assert ctx_ok.outputs[("n1", "output_chars")] == 8
        assert app.runner.inspect_node(ctx_ok.run_id, "n1")["view"]["payload"]["data"] == "async md"

        ctx_err = app.runner.run_sync(
            {"nodes": [{"id": "n2", "type": "MultiOutputWithoutExecute", "values": {}}], "edges": []}
        )
        assert ctx_err.status == "failed"
        assert "was not assigned" in (ctx_err.records["n2"].error or "")

    def test_http_inspect_endpoint_returns_view_payload_for_json_table_and_data_views(
        self, tmp_path: Path
    ) -> None:
        class JsonStrView(JsonView, BaseModel):
            input_data: str = '{"hello": "world"}'

        class JsonListOfJsonStrView(JsonView, BaseModel):
            input_data: list[str] = ['{"a": 1}', '{"b": 2}']

        class ColumnarTableView(TableView, BaseModel):
            input_data: dict[str, list[Any]] = {"col_a": [1, 2], "col_b": ["x", "y"]}

        class BoolDataView(DataView, BaseModel):
            input_data: bool = True

        app = App(title="HTTP Inspect View").register(
            JsonStrView, JsonListOfJsonStrView, ColumnarTableView, BoolDataView
        )
        ctx = app.runner.run_sync(
            {
                "nodes": [
                    {"id": "j1", "type": "JsonStrView", "values": {}},
                    {"id": "j2", "type": "JsonListOfJsonStrView", "values": {}},
                    {"id": "t1", "type": "ColumnarTableView", "values": {}},
                    {"id": "d1", "type": "BoolDataView", "values": {}},
                ],
                "edges": [],
            }
        )
        assert ctx.status == "completed"

        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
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
            with urllib.request.urlopen(f"{base_url}/api/inspect/{ctx.run_id}/j1", timeout=3) as resp:
                j1 = json.loads(resp.read().decode("utf-8"))
                assert j1["view"] == {
                    "kind": "json",
                    "port": "input_data",
                    "payload": {
                        "python_type": "str",
                        "length": 18,
                        "data": '{"hello": "world"}',
                        "truncated": False,
                    },
                }

            with urllib.request.urlopen(f"{base_url}/api/inspect/{ctx.run_id}/j2", timeout=3) as resp:
                j2 = json.loads(resp.read().decode("utf-8"))
                assert j2["view"]["kind"] == "json"
                assert j2["view"]["payload"]["data"] == ['{"a": 1}', '{"b": 2}']

            with urllib.request.urlopen(f"{base_url}/api/inspect/{ctx.run_id}/t1", timeout=3) as resp:
                t1 = json.loads(resp.read().decode("utf-8"))
                assert t1["view"]["kind"] == "table"
                assert t1["view"]["payload"]["data"] == {"col_a": [1, 2], "col_b": ["x", "y"]}

            with urllib.request.urlopen(f"{base_url}/api/inspect/{ctx.run_id}/d1", timeout=3) as resp:
                d1 = json.loads(resp.read().decode("utf-8"))
                assert d1["view"]["kind"] == "data"
                assert d1["view"]["payload"]["python_type"] == "bool"
                assert d1["view"]["payload"]["data"] is True
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_html_view_sink_passthrough_async_sse_and_http_inspect(
        self, tmp_path: Path
    ) -> None:
        class HtmlPassNode(HTMLView, BaseModel):
            input_html: str = "<h1>Pass</h1>"
            output_html: str

        class HtmlSinkNode(HTMLView, BaseModel):
            input_html: str

        class AsyncHtmlNode(HTMLView, BaseModel):
            input_data: str = "<p>Async</p>"
            output_len: int

            async def execute(self) -> None:
                await asyncio.sleep(0.005)
                self.output_len = len(self.input_data)

        app = App(title="HTMLView Backend").register(HtmlPassNode, HtmlSinkNode, AsyncHtmlNode)
        sub = app.bus.subscribe()
        try:
            ctx = app.runner.run_sync(
                {
                    "nodes": [
                        {"id": "p1", "type": "HtmlPassNode", "values": {}},
                        {"id": "s1", "type": "HtmlSinkNode", "values": {}},
                        {"id": "a1", "type": "AsyncHtmlNode", "values": {}},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "source": "p1",
                            "source_port": "output_html",
                            "target": "s1",
                            "target_port": "input_html",
                        }
                    ],
                }
            )
        finally:
            app.bus.unsubscribe(sub)

        assert ctx.status == "completed"
        assert ctx.passed == 3
        assert ctx.outputs[("p1", "output_html")] == "<h1>Pass</h1>"
        assert ctx.outputs[("a1", "output_len")] == len("<p>Async</p>")

        events: list[dict[str, Any]] = []
        while True:
            try:
                raw = sub.get_nowait()
                events.append(json.loads(raw[len("data: ") :].strip()))
            except queue.Empty:
                break
        done_by_id = {e["node_id"]: e for e in events if e["event"] == "node_done"}
        assert done_by_id["p1"]["view_kind"] == "html"
        assert done_by_id["s1"]["view_kind"] == "html"
        assert done_by_id["a1"]["view_kind"] == "html"

        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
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
            with urllib.request.urlopen(f"{base_url}/api/inspect/{ctx.run_id}/s1", timeout=3) as resp:
                s1 = json.loads(resp.read().decode("utf-8"))
                assert s1["view"] == {
                    "kind": "html",
                    "port": "input_html",
                    "payload": {
                        "python_type": "str",
                        "length": 13,
                        "data": "<h1>Pass</h1>",
                        "truncated": False,
                    },
                }
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


# ---------------------------------------------------------------------------
# 3. Headless Chrome Browser E2E: All 4 View Component Types + Expand Modal
# ---------------------------------------------------------------------------


class TestViewStudioE2E:
    def test_all_four_view_component_types_render_and_expand_in_chrome(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        class TextSource(BaseModel):
            output_md: str
            output_csv: str

            def execute(self) -> None:
                self.output_md = (
                    "# Weekly Report\n\n"
                    "Status is **healthy** with `snake_case_ok`.\n\n"
                    "- Item A\n- Item B\n\n"
                    "```python\nprint('hi')\n```\n\n"
                    "| Col | Val |\n| :--- | ---: |\n| Users | 42 |"
                )
                self.output_csv = "name,role,active\nAlice,Admin,true\nBob,User,false"

        class StructuredSource(BaseModel):
            output_json_list: list[dict[str, Any]]
            output_dict: dict[str, Any]
            output_list: list[str]
            output_tuple: tuple[str, int, bool]

            def execute(self) -> None:
                self.output_json_list = [
                    {"id": 1, "name": "NodeA", "ok": True},
                    {"id": 2, "name": "NodeB", "ok": False},
                ]
                self.output_dict = {"env": "prod", "workers": 4}
                self.output_list = ["alpha", "beta", "gamma"]
                self.output_tuple = ("ready", 99, True)

        class ReportMarkdown(MarkdownView, BaseModel):
            input_data: str

        class RawCsvNode(CsvView, BaseModel):
            input_data: str

        class RawJsonNode(JsonView, BaseModel):
            input_data: list[dict[str, Any]]

        class RawDictNode(DictView, BaseModel):
            input_data: dict[str, Any]

        class RawListNode(ListView, BaseModel):
            input_data: list[str]

        class RecordsTableNode(TableView, BaseModel):
            input_data: str

        class TupleObjectNode(DataView, BaseModel):
            input_data: Any

        app = App(title="Views E2E").register(
            TextSource,
            StructuredSource,
            ReportMarkdown,
            RawCsvNode,
            RawJsonNode,
            RawDictNode,
            RawListNode,
            RecordsTableNode,
            TupleObjectNode,
        )
        static_dir = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1440, "height": 900})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
                page.on(
                    "console",
                    lambda msg: errors.append(f"console.error: {msg.text}")
                    if msg.type == "error"
                    else None,
                )

                page.goto(base_url, wait_until="networkidle")

                # Palette displays view badges and filters by view kind
                assert page.locator(".palette-view-badge").count() == 7
                page.locator("#node-search").fill("markdown")
                assert page.locator(".palette-item").count() == 1
                page.locator("#node-search").fill("")

                # Load complete graph connecting TextSource & StructuredSource -> all 7 View nodes
                flow_payload = {
                    "version": 1,
                    "nodes": [
                        {"id": "n1", "type": "TextSource", "x": 40, "y": 140, "values": {}},
                        {"id": "n2", "type": "StructuredSource", "x": 40, "y": 400, "values": {}},
                        {"id": "n_md", "type": "ReportMarkdown", "x": 420, "y": 20, "values": {}},
                        {"id": "n_csv", "type": "RawCsvNode", "x": 420, "y": 240, "values": {}},
                        {"id": "n_json", "type": "RawJsonNode", "x": 420, "y": 460, "values": {}},
                        {"id": "n_dict", "type": "RawDictNode", "x": 760, "y": 20, "values": {}},
                        {"id": "n_list", "type": "RawListNode", "x": 760, "y": 240, "values": {}},
                        {"id": "n_tbl", "type": "RecordsTableNode", "x": 760, "y": 460, "values": {}},
                        {"id": "n_data", "type": "TupleObjectNode", "x": 1080, "y": 240, "values": {}},
                    ],
                    "edges": [
                        {"id": "e1", "source": "n1", "source_port": "output_md", "target": "n_md", "target_port": "input_data"},
                        {"id": "e2", "source": "n1", "source_port": "output_csv", "target": "n_csv", "target_port": "input_data"},
                        {"id": "e3", "source": "n2", "source_port": "output_json_list", "target": "n_json", "target_port": "input_data"},
                        {"id": "e4", "source": "n2", "source_port": "output_dict", "target": "n_dict", "target_port": "input_data"},
                        {"id": "e5", "source": "n2", "source_port": "output_list", "target": "n_list", "target_port": "input_data"},
                        {"id": "e6", "source": "n1", "source_port": "output_csv", "target": "n_tbl", "target_port": "input_data"},
                        {"id": "e7", "source": "n2", "source_port": "output_tuple", "target": "n_data", "target_port": "input_data"},
                    ],
                }
                page.locator("#file-load-input").set_input_files(
                    {
                        "name": "views.flow.json",
                        "mimeType": "application/json",
                        "buffer": json.dumps(flow_payload).encode("utf-8"),
                    }
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 9",
                    timeout=5000,
                )

                # Run workflow and wait for all 7 view panels to populate
                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '9'",
                    timeout=5000,
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node-output:not(.hidden)').length === 7",
                    timeout=5000,
                )

                # Verify each of the 4 component families rendered natively on its card with syntax highlighting
                assert page.locator('.mf-node[data-node-id="n_md"] .mf-md-h1').text_content() == "Weekly Report"
                assert page.locator('.mf-node[data-node-id="n_md"] .mf-md-pre').count() == 1
                assert page.locator('.mf-node[data-node-id="n_md"] .mf-md-pre .mf-tok-str').count() >= 1
                assert page.locator('.mf-node[data-node-id="n_csv"] .mf-raw-line.header .mf-tok-key').count() >= 3
                assert page.locator('.mf-node[data-node-id="n_csv"] .mf-tok-bool').count() == 2
                assert page.locator('.mf-node[data-node-id="n_json"] .mf-tok-key').count() >= 3
                assert page.locator('.mf-node[data-node-id="n_dict"] .mf-kv-row').count() == 2
                assert page.locator('.mf-node[data-node-id="n_dict"] .mf-tok-key').count() == 2
                assert page.locator('.mf-node[data-node-id="n_dict"] .mf-tok-num').count() == 1
                assert page.locator('.mf-node[data-node-id="n_list"] .mf-seq-row').count() == 3
                assert page.locator('.mf-node[data-node-id="n_tbl"] .mf-table tbody tr').count() == 2
                assert page.locator('.mf-node[data-node-id="n_data"] .mf-tuple-row').count() == 3

                # Toggle DictView inline </> to syntax-highlighted JSON and back to Tree
                dict_toggle = page.locator('.mf-node[data-node-id="n_dict"] .mf-view-btn.toggle-raw')
                dict_toggle.click()
                assert page.locator('.mf-node[data-node-id="n_dict"] .mf-raw-lines .mf-tok-key').count() == 2
                dict_toggle.click()
                assert page.locator('.mf-node[data-node-id="n_dict"] .mf-kv-row').count() == 2

                # Normal card width (256px) preserved
                md_box = page.locator('.mf-node[data-node-id="n_md"]').bounding_box()
                assert md_box is not None
                assert abs(md_box["width"] - 256) <= 2

                # Left-clicking a View node header must NOT open any .mf-inspector popover
                page.locator('.mf-node[data-node-id="n_md"] .mf-node-header').click()
                assert page.locator(".mf-inspector").count() == 0

                # Expand TableView into full dialog and test filter + close
                page.locator('.mf-node[data-node-id="n_tbl"] .mf-view-btn.expand').click()
                dialog = page.locator("#output-viewer-dialog")
                dialog.wait_for(state="visible", timeout=3000)
                assert "RecordsTableNode (n_tbl)" in page.locator("#ov-title").text_content()
                page.locator("#ov-body .mf-table-filter").fill("Alice")
                assert page.locator("#ov-body .mf-table tbody tr").count() == 1
                page.locator("#ov-btn-done").click()
                assert dialog.evaluate("el => !el.open")

                # Expand MarkdownView and toggle Rendered -> Raw (with syntax highlighting)
                page.locator('.mf-node[data-node-id="n_md"] .mf-view-btn.expand').click()
                dialog.wait_for(state="visible", timeout=3000)
                page.locator('#ov-mode-toggle [data-ov-mode="raw"]').click()
                assert page.locator("#ov-body .mf-raw-lines").count() == 1
                assert page.locator("#ov-body .mf-tok-doctype").count() >= 1
                page.locator("#ov-btn-close").click()

                # Switch to Light theme cleanly
                page.locator("#btn-settings").click()
                page.locator('[data-theme-choice="light"]').click()
                page.locator('#settings-dialog .settings-footer button[type="submit"]').click()

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_html_view_preview_sanitization_inline_highlight_and_modal_in_chrome(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        class HtmlProducer(BaseModel):
            """Produces rich HTML with styles, entities, comments, and unsafe vectors."""

            output_html: str

            def execute(self) -> None:
                extra_rows = "\n".join(f'    <li data-idx="{i}">Row {i}</li>' for i in range(130))
                self.output_html = (
                    "<!DOCTYPE html>\n"
                    '<html lang="en">\n'
                    "  <head>\n"
                    "    <title>Scraper &amp; Preview</title>\n"
                    "    <style>h1 { color: #2f6bff; margin: 0px; }</style>\n"
                    "  </head>\n"
                    "  <body>\n"
                    "    <!-- Sample scraped block -->\n"
                    '    <h1 class="headline">Hello HTMLView</h1>\n'
                    '    <p onclick="window.__xssClick = 1">Entity: &amp; &lt;tag&gt;</p>\n'
                    '    <img src="x" onerror="window.__xssErr = 1" />\n'
                    "    <script>window.__xssScript = 1;</script>\n"
                    "    <ul>\n"
                    f"{extra_rows}\n"
                    "    </ul>\n"
                    "  </body>\n"
                    "</html>"
                )

        class HtmlPreviewNode(HTMLView, BaseModel):
            """Renders incoming HTML preview and highlighted HTML source."""

            input_html: str
            output_html: str

        app = App(title="HTMLView E2E").register(HtmlProducer, HtmlPreviewNode)
        static_dir = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 840})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
                page.on(
                    "console",
                    lambda msg: errors.append(f"console.error: {msg.text}")
                    if msg.type == "error"
                    else None,
                )

                page.goto(base_url, wait_until="networkidle")

                # Palette displays HTML view badge and filters by "html"
                assert page.locator('.palette-view-badge[data-view-kind="html"]').text_content() == "HTML"
                page.locator("#node-search").fill("html")
                assert page.locator(".palette-item").count() == 2
                page.locator("#node-search").fill("")

                flow_payload = {
                    "version": 1,
                    "nodes": [
                        {"id": "n_src", "type": "HtmlProducer", "x": 80, "y": 140, "values": {}},
                        {"id": "n_html", "type": "HtmlPreviewNode", "x": 440, "y": 140, "values": {}},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "source": "n_src",
                            "source_port": "output_html",
                            "target": "n_html",
                            "target_port": "input_html",
                        }
                    ],
                }
                page.locator("#file-load-input").set_input_files(
                    {
                        "name": "htmlview.flow.json",
                        "mimeType": "application/json",
                        "buffer": json.dumps(flow_payload).encode("utf-8"),
                    }
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node').length === 2",
                    timeout=5000,
                )

                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '2'",
                    timeout=5000,
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node-output:not(.hidden)').length === 1",
                    timeout=5000,
                )

                # Rendered HTML preview is sandboxed and safe scripts did not run
                html_node = page.locator('.mf-node[data-node-id="n_html"]')
                frame = html_node.locator("iframe.mf-html-frame")
                assert frame.count() == 1
                assert frame.get_attribute("sandbox") == ""
                srcdoc = frame.get_attribute("srcdoc") or ""
                assert "Hello HTMLView" in srcdoc
                assert "<script" not in srcdoc.lower()
                assert "onerror" not in srcdoc.lower()
                assert "onclick" not in srcdoc.lower()
                assert page.evaluate(
                    "() => Boolean(window.__xssClick || window.__xssErr || window.__xssScript)"
                ) is False

                # Normal card width (256px) preserved
                node_box = html_node.bounding_box()
                assert node_box is not None
                assert abs(node_box["width"] - 256) <= 2

                # Toggle inline source button </> -> renders syntax-highlighted HTML on the card
                toggle_btn = html_node.locator(".mf-view-btn.toggle-raw")
                assert toggle_btn.is_visible()
                toggle_btn.click()
                assert html_node.locator(".mf-raw-lines").count() == 1
                assert html_node.locator(".mf-tok-doctype").count() >= 1
                assert html_node.locator(".mf-tok-tag").count() >= 5
                assert html_node.locator(".mf-tok-attr").count() >= 4
                assert html_node.locator(".mf-tok-str").count() >= 3
                assert html_node.locator(".mf-tok-comment").count() >= 1
                assert html_node.locator(".mf-tok-entity").count() >= 1
                assert html_node.locator(".mf-raw-line").count() == 120
                assert "Showing 120 of" in (html_node.locator(".mf-view-trunc-note").text_content() or "")

                # Expand to modal: inherits source mode, shows full syntax-highlighted lines, toggles back to Preview
                html_node.locator(".mf-view-btn.expand").click()
                dialog = page.locator("#output-viewer-dialog")
                dialog.wait_for(state="visible", timeout=3000)
                assert page.locator('#ov-mode-toggle [data-ov-mode="rendered"]').text_content() == "Preview"
                assert page.locator('#ov-mode-toggle [data-ov-mode="raw"]').text_content() == "HTML"
                assert page.locator("#ov-body .mf-raw-line").count() > 130
                assert page.locator("#ov-body .mf-tok-tag").count() >= 100

                page.locator('#ov-mode-toggle [data-ov-mode="rendered"]').click()
                assert page.locator("#ov-body iframe.mf-html-frame").count() == 1
                page.locator("#ov-btn-close").click()
                assert dialog.evaluate("el => !el.open")

                # Toggle inline back to Preview
                toggle_btn.click()
                assert html_node.locator("iframe.mf-html-frame").count() == 1

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_table_view_scroll_and_sticky_header_in_chrome(self) -> None:
        playwright = pytest.importorskip("playwright.sync_api")

        class LargeTableSource(BaseModel):
            output_rows: list[dict[str, Any]]

            def execute(self) -> None:
                self.output_rows = [
                    {
                        "id": i,
                        "service": f"service-worker-{i:03d}",
                        "region": f"us-east-zone-{i % 4}",
                        "endpoint": f"https://internal.cluster.local/v1/pipelines/job_{i:03d}/metrics",
                        "owner": f"platform-team-{i % 3}",
                        "cluster": f"prod-k8s-cluster-{i % 5}",
                        "tier": f"critical-service-tier-{i % 3}",
                        "trace_id": f"trace-00000000-0000-4000-8000-{i:012d}",
                        "p95_ms": round(12.5 + i * 0.7, 1),
                        "rps": 100 + i * 3,
                        "healthy": i % 2 == 0,
                        "notes": f"automated throughput sample row #{i:03d} with extra horizontal width",
                    }
                    for i in range(120)
                ]

        class WideTableNode(TableView, BaseModel):
            input_data: list[dict[str, Any]]

        app = App(title="Table Scroll E2E").register(LargeTableSource, WideTableNode)
        static_dir = Path(__file__).resolve().parent.parent / "microoflow" / "static"
        server = MicrooflowHTTPServer(
            ("127.0.0.1", 0),
            title=app.title,
            registry=app.registry,
            runner=app.runner,
            bus=app.bus,
            static_dir=static_dir,
        )
        host, port = server.server_address
        base_url = f"http://{host}:{port}"
        thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        thread.start()

        try:
            with playwright.sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="chrome", headless=True)
                except Exception as exc:
                    pytest.skip(f"Chrome browser unavailable for E2E test: {exc}")

                page = browser.new_page(viewport={"width": 1280, "height": 800})
                errors: list[str] = []
                page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
                page.on(
                    "console",
                    lambda msg: errors.append(f"console.error: {msg.text}")
                    if msg.type == "error"
                    else None,
                )

                page.goto(base_url, wait_until="networkidle")
                flow_payload = {
                    "version": 1,
                    "nodes": [
                        {"id": "n_src", "type": "LargeTableSource", "x": 40, "y": 120, "values": {}},
                        {"id": "n_tbl", "type": "WideTableNode", "x": 420, "y": 120, "values": {}},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "source": "n_src",
                            "source_port": "output_rows",
                            "target": "n_tbl",
                            "target_port": "input_data",
                        }
                    ],
                }
                page.evaluate(
                    """(flow) => {
                        const input = document.getElementById("file-load-input");
                        const file = new File([JSON.stringify(flow)], "table.flow.json", { type: "application/json" });
                        const dt = new DataTransfer();
                        dt.items.add(file);
                        input.files = dt.files;
                        input.dispatchEvent(new Event("change", { bubbles: true }));
                    }""",
                    flow_payload,
                )
                page.wait_for_function("() => document.querySelectorAll('.mf-node').length === 2")

                page.locator("#btn-run").click()
                page.wait_for_function(
                    "() => document.getElementById('stat-passed').textContent === '2'",
                    timeout=5000,
                )
                page.wait_for_function(
                    "() => document.querySelectorAll('.mf-node-output:not(.hidden) .mf-table tbody tr').length === 80",
                    timeout=5000,
                )

                # Inline card table scrolls inside .mf-table-wrap with sticky header and does not zoom canvas
                inline_metrics = page.evaluate(
                    """() => {
                        const scrollEl = document.querySelector('.mf-node[data-node-id="n_tbl"] .mf-node-output-scroll');
                        const wrap = scrollEl.querySelector('.mf-table-wrap');
                        wrap.scrollTop = 260;
                        const thRect = wrap.querySelector('thead th').getBoundingClientRect();
                        const wrapRect = wrap.getBoundingClientRect();
                        return {
                            outerOverflowsY: scrollEl.scrollHeight > scrollEl.clientHeight + 1,
                            wrapScrollH: wrap.scrollHeight,
                            wrapClientH: wrap.clientHeight,
                            wrapScrollW: wrap.scrollWidth,
                            wrapClientW: wrap.clientWidth,
                            wrapScrollTop: wrap.scrollTop,
                            thTopDelta: Math.abs(thRect.top - wrapRect.top),
                        };
                    }"""
                )
                assert inline_metrics["outerOverflowsY"] is False
                assert inline_metrics["wrapScrollH"] > inline_metrics["wrapClientH"]
                assert inline_metrics["wrapScrollW"] > inline_metrics["wrapClientW"]
                assert inline_metrics["wrapScrollTop"] > 0
                assert inline_metrics["thTopDelta"] <= 2

                # Wheel over inline .mf-table-wrap must NOT zoom canvas
                wrap_box_inline = page.locator('.mf-node[data-node-id="n_tbl"] .mf-table-wrap').bounding_box()
                assert wrap_box_inline is not None
                page.mouse.move(wrap_box_inline["x"] + 40, wrap_box_inline["y"] + 40)
                page.mouse.wheel(0, -180)
                assert page.locator("#btn-zoom-reset").text_content() == "100%"

                # Expand TableView into modal dialog
                page.locator('.mf-node[data-node-id="n_tbl"] .mf-view-btn.expand').click()
                dialog = page.locator("#output-viewer-dialog")
                dialog.wait_for(state="visible", timeout=3000)

                modal_before = page.evaluate(
                    """() => {
                        const ovBody = document.getElementById('ov-body');
                        const wrap = ovBody.querySelector('.mf-table-wrap');
                        const filter = ovBody.querySelector('.mf-table-filter');
                        return {
                            ovBodyOverflowsY: ovBody.scrollHeight > ovBody.clientHeight + 1,
                            wrapScrollH: wrap.scrollHeight,
                            wrapClientH: wrap.clientHeight,
                            wrapScrollW: wrap.scrollWidth,
                            wrapClientW: wrap.clientWidth,
                            filterY: filter.getBoundingClientRect().y,
                            wrapY: wrap.getBoundingClientRect().y,
                        };
                    }"""
                )
                assert modal_before["ovBodyOverflowsY"] is False
                assert modal_before["wrapScrollH"] > modal_before["wrapClientH"] + 100
                assert modal_before["wrapScrollW"] > modal_before["wrapClientW"] + 50

                # Scroll modal table vertically + horizontally and check filter bar & sticky header stay pinned
                modal_after = page.evaluate(
                    """() => {
                        const ovBody = document.getElementById('ov-body');
                        const wrap = ovBody.querySelector('.mf-table-wrap');
                        const filter = ovBody.querySelector('.mf-table-filter');
                        wrap.scrollTop = 500;
                        wrap.scrollLeft = 220;
                        const thRect = wrap.querySelector('thead th').getBoundingClientRect();
                        const wrapRect = wrap.getBoundingClientRect();
                        return {
                            wrapScrollTop: wrap.scrollTop,
                            wrapScrollLeft: wrap.scrollLeft,
                            ovBodyScrollTop: ovBody.scrollTop,
                            filterY: filter.getBoundingClientRect().y,
                            thTopDelta: Math.abs(thRect.top - wrapRect.top),
                        };
                    }"""
                )
                assert modal_after["wrapScrollTop"] >= 400
                assert modal_after["wrapScrollLeft"] >= 150
                assert modal_after["ovBodyScrollTop"] == 0
                assert abs(modal_after["filterY"] - modal_before["filterY"]) <= 1
                assert modal_after["thTopDelta"] <= 2

                # Switching Rendered -> Raw -> Rendered resets scroll and keeps Raw mode scrollable on #ov-body
                page.locator('#ov-mode-toggle [data-ov-mode="raw"]').click()
                raw_metrics = page.evaluate(
                    """() => {
                        const ovBody = document.getElementById('ov-body');
                        return {
                            hasRawLines: Boolean(ovBody.querySelector('.mf-raw-lines')),
                            scrollTop: ovBody.scrollTop,
                            scrollH: ovBody.scrollHeight,
                            clientH: ovBody.clientHeight,
                        };
                    }"""
                )
                assert raw_metrics["hasRawLines"] is True
                assert raw_metrics["scrollTop"] == 0
                assert raw_metrics["scrollH"] > raw_metrics["clientH"]

                page.locator('#ov-mode-toggle [data-ov-mode="rendered"]').click()
                assert page.evaluate("() => document.getElementById('ov-body').scrollTop") == 0
                assert page.locator("#ov-body .mf-table-wrap").count() == 1

                page.locator("#ov-btn-close").click()
                assert dialog.evaluate("el => !el.open")

                browser.close()
                assert errors == []
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)
