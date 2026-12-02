from __future__ import annotations

from dataclasses import dataclass
from graphlib import CycleError, TopologicalSorter
from typing import Any

from .registry import NodeRegistry


class GraphError(ValueError):
    """Raised when a workflow graph has invalid nodes, wires, types, or cycles."""


@dataclass(slots=True)
class NodeInstance:
    id: str
    type_name: str
    values: dict[str, Any]


@dataclass(slots=True)
class Edge:
    id: str
    source: str
    source_port: str
    target: str
    target_port: str


@dataclass(slots=True)
class CompiledGraph:
    nodes: dict[str, NodeInstance]
    edges: list[Edge]
    order: list[str]
    incoming: dict[tuple[str, str], Edge]
    fanout: dict[tuple[str, str], int]
    dependents: dict[str, set[str]]


def are_types_compatible(src_kind: str, dst_kind: str) -> bool:
    if src_kind == "any" or dst_kind == "any":
        return True
    if src_kind == dst_kind:
        return True
    # Allow widening int -> float
    if src_kind == "int" and dst_kind == "float":
        return True
    return False


def _require_non_empty_str(raw: Any, message: str) -> str:
    if not isinstance(raw, str):
        raise GraphError(message)
    value = raw.strip()
    if not value:
        raise GraphError(message)
    return value


def compile_graph(payload: dict[str, Any], registry: NodeRegistry) -> CompiledGraph:
    if not isinstance(payload, dict):
        raise GraphError("Graph payload must be a JSON object.")

    raw_nodes = payload.get("nodes", [])
    raw_edges = payload.get("edges", [])

    if not isinstance(raw_nodes, list) or not isinstance(raw_edges, list):
        raise GraphError("Graph payload must include 'nodes' and 'edges' lists.")

    nodes: dict[str, NodeInstance] = {}
    for item in raw_nodes:
        if not isinstance(item, dict):
            raise GraphError("Every node entry must be an object.")
        node_id = _require_non_empty_str(
            item.get("id"), "Every node requires non-empty 'id' and 'type'."
        )
        type_name = _require_non_empty_str(
            item.get("type"), "Every node requires non-empty 'id' and 'type'."
        )
        if node_id in nodes:
            raise GraphError(f"Duplicate node id: '{node_id}'.")
        # Ensure registered
        registry.get(type_name)
        raw_values = item.get("values")
        values = {} if raw_values is None else raw_values
        if not isinstance(values, dict):
            raise GraphError(f"Node '{node_id}' values must be an object.")
        nodes[node_id] = NodeInstance(id=node_id, type_name=type_name, values=values)

    edges: list[Edge] = []
    incoming: dict[tuple[str, str], Edge] = {}
    fanout: dict[tuple[str, str], int] = {}
    deps: dict[str, set[str]] = {nid: set() for nid in nodes}
    dependents: dict[str, set[str]] = {nid: set() for nid in nodes}

    for idx, raw in enumerate(raw_edges):
        if not isinstance(raw, dict):
            raise GraphError("Every edge entry must be an object.")
        raw_edge_id = raw.get("id")
        if raw_edge_id is None or raw_edge_id == "":
            edge_id = f"edge_{idx}"
        else:
            edge_id = _require_non_empty_str(
                raw_edge_id, f"Edge at index {idx} has an invalid 'id'."
            )
        source = _require_non_empty_str(
            raw.get("source"), f"Edge '{edge_id}' requires non-empty 'source'."
        )
        source_port = _require_non_empty_str(
            raw.get("source_port"), f"Edge '{edge_id}' requires non-empty 'source_port'."
        )
        target = _require_non_empty_str(
            raw.get("target"), f"Edge '{edge_id}' requires non-empty 'target'."
        )
        target_port = _require_non_empty_str(
            raw.get("target_port"), f"Edge '{edge_id}' requires non-empty 'target_port'."
        )
        edge = Edge(
            id=edge_id,
            source=source,
            source_port=source_port,
            target=target,
            target_port=target_port,
        )
        if edge.source not in nodes:
            raise GraphError(f"Edge '{edge.id}' references missing source '{edge.source}'.")
        if edge.target not in nodes:
            raise GraphError(f"Edge '{edge.id}' references missing target '{edge.target}'.")
        if edge.source == edge.target:
            raise GraphError(f"Self-loop detected on node '{edge.source}'.")

        src_spec = registry.get(nodes[edge.source].type_name)
        dst_spec = registry.get(nodes[edge.target].type_name)

        if edge.source_port not in src_spec.outputs:
            raise GraphError(
                f"Output port '{edge.source_port}' not found on '{src_spec.type_name}'."
            )
        if edge.target_port not in dst_spec.inputs:
            raise GraphError(
                f"Input port '{edge.target_port}' not found on '{dst_spec.type_name}'."
            )

        dst_key = (edge.target, edge.target_port)
        if dst_key in incoming:
            raise GraphError(
                f"Input '{edge.target}.{edge.target_port}' already has an incoming wire."
            )

        src_port = src_spec.outputs[edge.source_port]
        dst_port = dst_spec.inputs[edge.target_port]
        if not are_types_compatible(src_port.type_kind, dst_port.type_kind):
            raise GraphError(
                f"Type mismatch: '{src_port.type_label}' cannot connect to "
                f"'{dst_port.type_label}'."
            )

        incoming[dst_key] = edge
        src_key = (edge.source, edge.source_port)
        fanout[src_key] = fanout.get(src_key, 0) + 1
        deps[edge.target].add(edge.source)
        dependents[edge.source].add(edge.target)
        edges.append(edge)

    sorter = TopologicalSorter(deps)
    try:
        order = list(sorter.static_order())
    except CycleError as exc:
        raise GraphError("Workflow contains a cycle and cannot be executed.") from exc

    target_node_id = payload.get("target_node_id")
    if target_node_id is not None:
        if not isinstance(target_node_id, str):
            raise GraphError(f"Unknown target node: '{target_node_id}'.")
        target_id = target_node_id.strip()
        if not target_id or target_id not in nodes:
            raise GraphError(f"Unknown target node: '{target_id}'.")
        keep: set[str] = set()
        stack = [target_id]
        while stack:
            cur = stack.pop()
            if cur not in keep:
                keep.add(cur)
                stack.extend(deps[cur])
        order = [nid for nid in order if nid in keep]

    return CompiledGraph(
        nodes=nodes,
        edges=edges,
        order=order,
        incoming=incoming,
        fanout=fanout,
        dependents=dependents,
    )
