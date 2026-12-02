from __future__ import annotations

import inspect
import json
import math
import types
from dataclasses import dataclass
from typing import Annotated, Any, Callable, Union, get_args, get_origin

from pydantic import BaseModel, TypeAdapter
from pydantic_core import PydanticUndefined

from .views import _VIEW_CLASS_SET, _OutputView, find_view_classes

MAX_PORTS_PER_SIDE = 5


class NodeContractError(ValueError):
    """Raised when a Pydantic node violates the Microoflow contract."""


@dataclass(slots=True)
class PortSpec:
    name: str
    label: str
    direction: str  # "input" | "output"
    type_kind: str  # "str" | "int" | "float" | "bool" | "list" | "dict" | "any"
    type_label: str
    required: bool
    has_default: bool
    default: Any
    adapter: TypeAdapter[Any]
    default_factory: Callable[..., Any] | None = None
    default_factory_takes_data: bool = False

    def to_schema(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "label": self.label,
            "direction": self.direction,
            "type_kind": self.type_kind,
            "type_label": self.type_label,
            "required": self.required,
            "has_default": self.has_default,
            "default": _json_safe_default(self.default) if self.has_default else None,
        }


@dataclass(slots=True)
class NodeSpec:
    type_name: str
    cls: type[BaseModel]
    description: str
    inputs: dict[str, PortSpec]
    outputs: dict[str, PortSpec]
    is_async: bool
    view_kind: str | None = None
    view_input_port: str | None = None

    def to_schema(self) -> dict[str, Any]:
        return {
            "type_name": self.type_name,
            "description": self.description,
            "is_async": self.is_async,
            "view_kind": self.view_kind,
            "view_input_port": self.view_input_port,
            "inputs": [p.to_schema() for p in self.inputs.values()],
            "outputs": [p.to_schema() for p in self.outputs.values()],
        }


def _strip_port_label(field_name: str, prefix: str) -> str:
    if field_name.startswith(f"{prefix}_") and len(field_name) > len(prefix) + 1:
        return field_name[len(prefix) + 1 :]
    return field_name


def _classify_type(annotation: Any) -> tuple[str, str]:
    if annotation is None or annotation is Any:
        return "any", "Any"

    origin = get_origin(annotation)
    if origin is not None:
        if origin is Annotated:
            ann_args = get_args(annotation)
            if ann_args:
                return _classify_type(ann_args[0])
            return "any", _format_type_label(annotation)
        if origin is list:
            return "list", _format_type_label(annotation)
        if origin is dict:
            return "dict", _format_type_label(annotation)
        # Union / Optional (e.g., str | None) -> inspect non-None branch
        if origin in (Union, types.UnionType):
            args = [a for a in get_args(annotation) if a is not type(None)]
            if len(args) == 1:
                kind, _ = _classify_type(args[0])
                return kind, _format_type_label(annotation)
        return "any", _format_type_label(annotation)

    if isinstance(annotation, type):
        # Check bool before int because bool subclasses int in Python
        if issubclass(annotation, bool):
            return "bool", "bool"
        if issubclass(annotation, int):
            return "int", "int"
        if issubclass(annotation, float):
            return "float", "float"
        if issubclass(annotation, str):
            return "str", "str"
        if issubclass(annotation, list):
            return "list", "list"
        if issubclass(annotation, dict):
            return "dict", "dict"
        return "any", annotation.__name__

    return "any", _format_type_label(annotation)


def _format_type_label(annotation: Any) -> str:
    text = str(annotation)
    return text.replace("typing.", "").replace("<class '", "").replace("'>", "")


def _unwrap_annotated(annotation: Any) -> Any:
    while get_origin(annotation) is Annotated:
        ann_args = get_args(annotation)
        if not ann_args:
            return Any
        annotation = ann_args[0]
    return annotation


def _validate_single_view_annotation(
    cls_name: str,
    port_name: str,
    port_label: str,
    annotation: Any,
    view_cls: type[_OutputView],
) -> None:
    unwrapped = _unwrap_annotated(annotation)
    if unwrapped is Any:
        return

    origin = get_origin(unwrapped)
    if origin in (Union, types.UnionType):
        members = [a for a in get_args(unwrapped) if a is not type(None)]
        if not members:
            raise NodeContractError(
                f"View node '{cls_name}' ({view_cls.__name__}) input '{port_name}' "
                f"cannot accept None-only type '{port_label}'."
            )
        for member in members:
            _validate_single_view_annotation(cls_name, port_name, port_label, member, view_cls)
        return

    kind, _ = _classify_type(unwrapped)
    allowed = view_cls._microoflow_allowed_kinds
    if kind not in allowed:
        allowed_list = ", ".join(sorted(allowed))
        raise NodeContractError(
            f"View node '{cls_name}' ({view_cls.__name__}) input '{port_name}' "
            f"type '{port_label}' ({kind}) is incompatible; allowed kinds: {allowed_list}."
        )
    if kind == "any" and not view_cls._microoflow_allow_any_object:
        allowed_list = ", ".join(sorted(allowed))
        raise NodeContractError(
            f"View node '{cls_name}' ({view_cls.__name__}) input '{port_name}' "
            f"type '{port_label}' is incompatible; allowed kinds: {allowed_list}."
        )


def _is_framework_doc_base(base: type[Any]) -> bool:
    if base is object or base is _OutputView or base in _VIEW_CLASS_SET:
        return True
    module = getattr(base, "__module__", "")
    return module == "pydantic" or module.startswith("pydantic.") or module == "typing"


def _extract_node_description(cls: type[BaseModel]) -> str:
    """Return the cleaned node docstring, ignoring Pydantic and View mixin docs."""
    for base in cls.__mro__:
        if _is_framework_doc_base(base):
            continue
        raw_doc = base.__dict__.get("__doc__")
        if isinstance(raw_doc, str):
            return inspect.cleandoc(raw_doc)
    return ""


def _json_safe_default(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, bool)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else repr(value)
    if isinstance(value, (list, dict)):
        try:
            json.dumps(value, allow_nan=False)
            return value
        except (TypeError, ValueError):
            return repr(value)
    return repr(value)


class NodeRegistry:
    """Stores introspected Pydantic node definitions and cached TypeAdapters."""

    def __init__(self) -> None:
        self._specs: dict[str, NodeSpec] = {}

    def register(self, cls: type[BaseModel]) -> NodeSpec:
        if not isinstance(cls, type) or not issubclass(cls, BaseModel):
            raise NodeContractError(
                f"'{cls}' must inherit from pydantic.BaseModel."
            )

        view_classes = find_view_classes(cls)
        if len(view_classes) > 1:
            names = ", ".join(v.__name__ for v in view_classes)
            raise NodeContractError(
                f"Node '{cls.__name__}' cannot inherit multiple output views: {names}."
            )
        view_cls = view_classes[0] if view_classes else None

        execute_fn = getattr(cls, "execute", None)
        if execute_fn is None or not callable(execute_fn):
            raise NodeContractError(
                f"Node '{cls.__name__}' must define an execute(self) method."
            )

        inputs: dict[str, PortSpec] = {}
        outputs: dict[str, PortSpec] = {}

        for name, field_info in cls.model_fields.items():
            if name.startswith("input"):
                direction = "input"
                target_map = inputs
            elif name.startswith("output"):
                direction = "output"
                target_map = outputs
            else:
                raise NodeContractError(
                    f"Node '{cls.__name__}' field '{name}' must start with "
                    f"'input' or 'output'."
                )

            annotation = field_info.annotation if field_info.annotation is not None else Any
            type_kind, type_label = _classify_type(annotation)

            has_default = field_info.default is not PydanticUndefined
            default_factory = field_info.default_factory
            has_factory = default_factory is not None
            takes_data = bool(
                getattr(field_info, "default_factory_takes_validated_data", False)
            )
            if has_default:
                default_val = field_info.default
            elif has_factory and not takes_data and default_factory is not None:
                try:
                    default_val = default_factory()
                except Exception:
                    default_val = None
            else:
                default_val = None

            target_map[name] = PortSpec(
                name=name,
                label=_strip_port_label(name, direction),
                direction=direction,
                type_kind=type_kind,
                type_label=type_label,
                required=not (has_default or has_factory),
                has_default=has_default or has_factory,
                default=default_val,
                adapter=TypeAdapter(annotation),
                default_factory=default_factory,
                default_factory_takes_data=takes_data,
            )

        if len(inputs) > MAX_PORTS_PER_SIDE:
            raise NodeContractError(
                f"Node '{cls.__name__}' defines {len(inputs)} inputs "
                f"(maximum allowed is {MAX_PORTS_PER_SIDE})."
            )
        if len(outputs) > MAX_PORTS_PER_SIDE:
            raise NodeContractError(
                f"Node '{cls.__name__}' defines {len(outputs)} outputs "
                f"(maximum allowed is {MAX_PORTS_PER_SIDE})."
            )

        view_kind: str | None = None
        view_input_port: str | None = None
        if view_cls is not None:
            if not inputs:
                raise NodeContractError(
                    f"View node '{cls.__name__}' ({view_cls.__name__}) must declare "
                    f"at least one 'input*' field."
                )
            view_input_port = "input_data" if "input_data" in inputs else next(iter(inputs))
            primary_port = inputs[view_input_port]
            primary_field = cls.model_fields[view_input_port]
            primary_ann = (
                primary_field.annotation if primary_field.annotation is not None else Any
            )
            _validate_single_view_annotation(
                cls.__name__,
                primary_port.name,
                primary_port.type_label,
                primary_ann,
                view_cls,
            )
            view_kind = view_cls._microoflow_view_kind

        spec = NodeSpec(
            type_name=cls.__name__,
            cls=cls,
            description=_extract_node_description(cls),
            inputs=inputs,
            outputs=outputs,
            is_async=inspect.iscoroutinefunction(execute_fn),
            view_kind=view_kind,
            view_input_port=view_input_port,
        )
        self._specs[spec.type_name] = spec
        return spec

    def get(self, type_name: str) -> NodeSpec:
        try:
            return self._specs[type_name]
        except KeyError as exc:
            raise NodeContractError(f"Unknown node type: '{type_name}'.") from exc

    def all_specs(self) -> list[NodeSpec]:
        return list(self._specs.values())

    def export_schema(self) -> dict[str, Any]:
        return {"nodes": [spec.to_schema() for spec in self._specs.values()]}
