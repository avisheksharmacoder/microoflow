/**
 * Canonical type definitions and compatibility rules matching microoflow/graph.py.
 */
export const PORT_TYPES = [
  { kind: "str", label: "str", desc: "UTF-8 strings & text payloads" },
  { kind: "int", label: "int", desc: "Integers (widens safely to float)" },
  { kind: "float", label: "float", desc: "Floating-point numbers" },
  { kind: "bool", label: "bool", desc: "Strict boolean flags (isolated from int)" },
  { kind: "list", label: "list[T]", desc: "Ordered arrays & JSON sequences" },
  { kind: "dict", label: "dict[K, V]", desc: "Key-value objects & JSON maps" },
  { kind: "any", label: "Any", desc: "Wildcard socket validated by TypeAdapter" },
];

export function areTypesCompatible(srcKind, dstKind) {
  if (srcKind === "any" || dstKind === "any") return true;
  if (srcKind === dstKind) return true;
  if (srcKind === "int" && dstKind === "float") return true;
  return false;
}

export function getCompatibilityReason(srcKind, dstKind) {
  if (srcKind === dstKind) return "Exact match";
  if (srcKind === "any" || dstKind === "any") return "Wildcard any bridge";
  if (srcKind === "int" && dstKind === "float") return "Safe int -> float widening";
  if (srcKind === "bool" && dstKind === "int") return "Blocked (bool cannot coerce to int)";
  if (srcKind === "float" && dstKind === "int") return "Blocked (narrowing float -> int disallowed)";
  return `Blocked (${srcKind} incompatible with ${dstKind})`;
}

