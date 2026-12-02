from __future__ import annotations

from typing import Any


class _OutputView:
    """Base mixin for Microoflow native output UX components.

    Not a Pydantic BaseModel subclass itself so user nodes can inherit
    alongside ``pydantic.BaseModel`` in either base-class order.
    """

    _microoflow_view_kind = ""
    _microoflow_allowed_kinds: frozenset[str] = frozenset()
    _microoflow_allow_any_object = False

    def execute(self) -> None:
        """Default execution for View nodes: terminal sink or single-output pass-through."""
        fields = type(self).model_fields  # type: ignore[attr-defined]
        input_names = [name for name in fields if name.startswith("input")]
        output_names = [name for name in fields if name.startswith("output")]
        if not input_names or len(output_names) != 1:
            return
        primary_input = "input_data" if "input_data" in input_names else input_names[0]
        value: Any = getattr(self, primary_input)
        setattr(self, output_names[0], value)


class MarkdownView(_OutputView):
    """Renders incoming Markdown text natively in Microoflow Studio."""

    _microoflow_view_kind = "markdown"
    _microoflow_allowed_kinds = frozenset({"str", "any"})


class HTMLView(_OutputView):
    """Renders incoming HTML preview and syntax-highlighted HTML source in Studio."""

    _microoflow_view_kind = "html"
    _microoflow_allowed_kinds = frozenset({"str", "any"})


class CsvView(_OutputView):
    """Renders incoming raw CSV text with formatting and metadata in Studio."""

    _microoflow_view_kind = "csv"
    _microoflow_allowed_kinds = frozenset({"str", "any"})


class JsonView(_OutputView):
    """Renders incoming JSON text, dict, or list of dicts/JSONs in Studio."""

    _microoflow_view_kind = "json"
    _microoflow_allowed_kinds = frozenset({"str", "dict", "list", "any"})


class DictView(_OutputView):
    """Renders incoming Python dict payloads in Studio."""

    _microoflow_view_kind = "dict"
    _microoflow_allowed_kinds = frozenset({"dict", "any"})


class ListView(_OutputView):
    """Renders incoming Python list payloads in Studio."""

    _microoflow_view_kind = "list"
    _microoflow_allowed_kinds = frozenset({"list", "any"})


class TableView(_OutputView):
    """Renders tabular records (list of dicts/lists, columnar dict, or CSV) as a native Table."""

    _microoflow_view_kind = "table"
    _microoflow_allowed_kinds = frozenset({"str", "list", "dict", "any"})


class DataView(_OutputView):
    """Renders standard Python values (str, int, bool, float, tuple, etc.) natively in Studio."""

    _microoflow_view_kind = "data"
    _microoflow_allowed_kinds = frozenset({"str", "int", "float", "bool", "any"})
    _microoflow_allow_any_object = True


VIEW_CLASSES: tuple[type[_OutputView], ...] = (
    MarkdownView,
    HTMLView,
    CsvView,
    JsonView,
    DictView,
    ListView,
    TableView,
    DataView,
)

_VIEW_CLASS_SET = frozenset(VIEW_CLASSES)


def find_view_classes(cls: type[Any]) -> list[type[_OutputView]]:
    """Returns distinct View component classes present in ``cls.__mro__``."""
    return [base for base in cls.__mro__ if base in _VIEW_CLASS_SET]  # type: ignore[misc]
