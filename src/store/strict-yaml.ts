import {
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Node,
  type Pair,
} from "yaml";

// The one strict shape for YAML Memoir trusts (note frontmatter and permissions.yaml):
// a mapping root, string keys, and no aliases, anchors, explicit tags, merge keys or
// duplicate keys.

export type StrictYamlCode =
  | "NON_MAPPING_ROOT"
  | "ALIAS_NOT_ALLOWED"
  | "ANCHOR_NOT_ALLOWED"
  | "EXPLICIT_TAG_NOT_ALLOWED"
  | "INVALID_MAPPING_KEY"
  | "MERGE_KEY_NOT_ALLOWED"
  | "DUPLICATE_KEY"
  | "UNSUPPORTED_YAML_NODE";

export interface StrictYamlViolation {
  readonly code: StrictYamlCode;
  /** Character offset in the parsed text, when the offending node has one. */
  readonly offset?: number;
}

export function getNodeOffset(node: unknown): number | undefined {
  if (isNode(node) && Array.isArray(node.range)) {
    return node.range[0];
  }
  return undefined;
}

/** A mapping's pairs by their string keys. */
export function indexPairs(map: YAMLMap): Map<string, Pair> {
  const pairs = new Map<string, Pair>();
  for (const pair of map.items) {
    if (
      isPair(pair) &&
      isScalar(pair.key) &&
      typeof pair.key.value === "string"
    ) {
      pairs.set(pair.key.value, pair);
    }
  }
  return pairs;
}

function isAllowedKeyScalarType(type: Scalar.Type | undefined): boolean {
  return (
    type === Scalar.PLAIN ||
    type === Scalar.QUOTE_DOUBLE ||
    type === Scalar.QUOTE_SINGLE
  );
}

function checkMappingKey(
  key: unknown,
  fallbackOffset: number | undefined,
  seenKeys: Set<string>,
): StrictYamlViolation | null {
  const offset = getNodeOffset(key) ?? fallbackOffset;
  if (isAlias(key)) {
    return { code: "ALIAS_NOT_ALLOWED", offset };
  }
  if (isNode(key)) {
    if (key.anchor !== undefined) {
      return { code: "ANCHOR_NOT_ALLOWED", offset };
    }
    if (key.tag !== undefined) {
      return { code: "EXPLICIT_TAG_NOT_ALLOWED", offset };
    }
  }
  if (
    !isScalar(key) ||
    typeof key.value !== "string" ||
    !isAllowedKeyScalarType(key.type)
  ) {
    return { code: "INVALID_MAPPING_KEY", offset };
  }
  if (key.value === "<<") {
    return { code: "MERGE_KEY_NOT_ALLOWED", offset };
  }
  if (seenKeys.has(key.value)) {
    return { code: "DUPLICATE_KEY", offset };
  }
  seenKeys.add(key.value);
  return null;
}

function checkNode(node: unknown): StrictYamlViolation | null {
  if (node === null || node === undefined) {
    return null;
  }
  const offset = getNodeOffset(node);
  if (isAlias(node)) {
    return { code: "ALIAS_NOT_ALLOWED", offset };
  }
  if (isPair(node)) {
    return (
      checkMappingKey(node.key, getNodeOffset(node.value), new Set()) ??
      checkNode(node.value)
    );
  }
  if (!isNode(node)) {
    return { code: "UNSUPPORTED_YAML_NODE" };
  }
  if (node.anchor !== undefined) {
    return { code: "ANCHOR_NOT_ALLOWED", offset };
  }
  if (node.tag !== undefined) {
    return { code: "EXPLICIT_TAG_NOT_ALLOWED", offset };
  }
  if (isScalar(node)) {
    return null;
  }
  if (isSeq(node)) {
    if (node.constructor !== YAMLSeq) {
      return { code: "EXPLICIT_TAG_NOT_ALLOWED", offset };
    }
    for (const item of node.items) {
      const itemViolation = checkNode(item);
      if (itemViolation !== null) {
        return itemViolation;
      }
    }
    return null;
  }
  if (isMap(node)) {
    if (node.constructor !== YAMLMap) {
      return { code: "EXPLICIT_TAG_NOT_ALLOWED", offset };
    }
    const seenKeys = new Set<string>();
    for (const pair of node.items) {
      if (!isPair(pair)) {
        return {
          code: "INVALID_MAPPING_KEY",
          offset: getNodeOffset(pair) ?? offset,
        };
      }
      const violation =
        checkMappingKey(
          pair.key,
          getNodeOffset(pair.value) ?? offset,
          seenKeys,
        ) ?? checkNode(pair.value);
      if (violation !== null) {
        return violation;
      }
    }
    return null;
  }
  return { code: "UNSUPPORTED_YAML_NODE", offset };
}

/** The first way a parsed document's contents break the strict shape, or null. */
export function checkStrictYaml(
  root: Node | null | undefined,
): StrictYamlViolation | null {
  if (root === null || root === undefined) {
    return { code: "NON_MAPPING_ROOT" };
  }
  // An alias, anchor or tag on the root is reported before its type, and its type
  // before anything inside it.
  if (
    !isAlias(root) &&
    root.anchor === undefined &&
    root.tag === undefined &&
    (!isMap(root) || root.constructor !== YAMLMap)
  ) {
    return { code: "NON_MAPPING_ROOT", offset: getNodeOffset(root) };
  }
  return checkNode(root);
}
