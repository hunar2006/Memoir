import {
  LineCounter,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
} from "yaml";
import {
  WRITER_PATTERN,
  isValidSlug,
  normalizeLineEndings,
} from "../store/index.js";
import {
  PERMISSIONS_FAILURE_CODES,
  PERMISSIONS_VERSION,
  RESERVED_CLIENT_IDS,
  type ClientPermission,
  type ParsePermissionsResult,
  type PermissionsErrorInfo,
  type PermissionsFailureCode,
  type PermissionsField,
} from "./types.js";

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "version",
  "defaults",
  "clients",
]);

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "projects",
  "write_projects",
]);

function withPosition(
  error: PermissionsErrorInfo,
  offset: number | undefined,
  lineCounter: LineCounter,
): PermissionsErrorInfo {
  if (typeof offset === "number" && offset >= 0) {
    const { line, col } = lineCounter.linePos(offset);
    if (line >= 1 && col >= 1) {
      return { ...error, line, column: col };
    }
  }
  return error;
}

function getNodeOffset(node: unknown): number | undefined {
  if (isNode(node) && Array.isArray(node.range)) {
    return node.range[0];
  }
  return undefined;
}

function isAllowedKeyScalarType(type: Scalar.Type | undefined): boolean {
  return (
    type === Scalar.PLAIN ||
    type === Scalar.QUOTE_DOUBLE ||
    type === Scalar.QUOTE_SINGLE
  );
}

function validateMappingKey(
  key: unknown,
  fallbackOffset: number | undefined,
  seenKeys: Set<string>,
  lineCounter: LineCounter,
): PermissionsErrorInfo | null {
  if (isAlias(key)) {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.ALIAS_NOT_ALLOWED },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (isNode(key)) {
    if (key.anchor !== undefined) {
      return withPosition(
        { code: PERMISSIONS_FAILURE_CODES.ANCHOR_NOT_ALLOWED },
        getNodeOffset(key) ?? fallbackOffset,
        lineCounter,
      );
    }
    if (key.tag !== undefined) {
      return withPosition(
        { code: PERMISSIONS_FAILURE_CODES.EXPLICIT_TAG_NOT_ALLOWED },
        getNodeOffset(key) ?? fallbackOffset,
        lineCounter,
      );
    }
  }
  if (
    !isScalar(key) ||
    typeof key.value !== "string" ||
    !isAllowedKeyScalarType(key.type)
  ) {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.INVALID_MAPPING_KEY },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (key.value === "<<") {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.MERGE_KEY_NOT_ALLOWED },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (seenKeys.has(key.value)) {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.DUPLICATE_KEY },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  seenKeys.add(key.value);
  return null;
}

function validateYamlNode(
  node: unknown,
  lineCounter: LineCounter,
): PermissionsErrorInfo | null {
  if (node === null || node === undefined) {
    return null;
  }
  if (isAlias(node)) {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.ALIAS_NOT_ALLOWED },
      getNodeOffset(node),
      lineCounter,
    );
  }
  if (isPair(node)) {
    const pairSeen = new Set<string>();
    const keyError = validateMappingKey(
      node.key,
      getNodeOffset(node.value),
      pairSeen,
      lineCounter,
    );
    if (keyError !== null) {
      return keyError;
    }
    return validateYamlNode(node.value, lineCounter);
  }
  if (!isNode(node)) {
    return { code: PERMISSIONS_FAILURE_CODES.UNSUPPORTED_YAML_NODE };
  }
  if (node.anchor !== undefined) {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.ANCHOR_NOT_ALLOWED },
      getNodeOffset(node),
      lineCounter,
    );
  }
  if (node.tag !== undefined) {
    return withPosition(
      { code: PERMISSIONS_FAILURE_CODES.EXPLICIT_TAG_NOT_ALLOWED },
      getNodeOffset(node),
      lineCounter,
    );
  }
  if (isScalar(node)) {
    return null;
  }
  if (isSeq(node)) {
    if (node.constructor !== YAMLSeq) {
      return withPosition(
        { code: PERMISSIONS_FAILURE_CODES.EXPLICIT_TAG_NOT_ALLOWED },
        getNodeOffset(node),
        lineCounter,
      );
    }
    for (const item of node.items) {
      const itemError = validateYamlNode(item, lineCounter);
      if (itemError !== null) {
        return itemError;
      }
    }
    return null;
  }
  if (isMap(node)) {
    if (node.constructor !== YAMLMap) {
      return withPosition(
        { code: PERMISSIONS_FAILURE_CODES.EXPLICIT_TAG_NOT_ALLOWED },
        getNodeOffset(node),
        lineCounter,
      );
    }
    const seenKeys = new Set<string>();
    for (const pair of node.items) {
      if (!isPair(pair)) {
        return withPosition(
          { code: PERMISSIONS_FAILURE_CODES.INVALID_MAPPING_KEY },
          getNodeOffset(pair) ?? getNodeOffset(node),
          lineCounter,
        );
      }
      const keyError = validateMappingKey(
        pair.key,
        getNodeOffset(pair.value) ?? getNodeOffset(node),
        seenKeys,
        lineCounter,
      );
      if (keyError !== null) {
        return keyError;
      }
      const valueError = validateYamlNode(pair.value, lineCounter);
      if (valueError !== null) {
        return valueError;
      }
    }
    return null;
  }
  return withPosition(
    { code: PERMISSIONS_FAILURE_CODES.UNSUPPORTED_YAML_NODE },
    getNodeOffset(node),
    lineCounter,
  );
}

function indexMapPairs(map: YAMLMap): Map<string, Pair> {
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

function pairOffset(pair: Pair): number | undefined {
  return getNodeOffset(pair.value) ?? getNodeOffset(pair.key);
}

function validateBooleanField(
  pairs: ReadonlyMap<string, Pair>,
  field: "read" | "write",
  mapOffset: number | undefined,
  lineCounter: LineCounter,
):
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly error: PermissionsErrorInfo } {
  const pair = pairs.get(field);
  if (!pair) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.MISSING_FIELD, field },
        mapOffset,
        lineCounter,
      ),
    };
  }
  if (!isScalar(pair.value) || typeof pair.value.value !== "boolean") {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.INVALID_BOOLEAN, field },
        pairOffset(pair),
        lineCounter,
      ),
    };
  }
  return { ok: true, value: pair.value.value };
}

function validateProjectsField(
  pairs: ReadonlyMap<string, Pair>,
  mapOffset: number | undefined,
  lineCounter: LineCounter,
  field: "projects" | "write_projects" = "projects",
  required = true,
):
  | {
      readonly ok: true;
      readonly wildcard: boolean;
      readonly projects: ReadonlySet<string>;
    }
  | { readonly ok: false; readonly error: PermissionsErrorInfo } {
  const pair = pairs.get(field);
  if (!pair) {
    if (!required) {
      return { ok: true, wildcard: false, projects: new Set<string>() };
    }
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.MISSING_FIELD, field },
        mapOffset,
        lineCounter,
      ),
    };
  }
  if (!isSeq(pair.value)) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.INVALID_PROJECTS, field },
        pairOffset(pair),
        lineCounter,
      ),
    };
  }

  const items = pair.value.items;
  const slugs: string[] = [];
  let wildcardOffset: number | undefined;

  for (const item of items) {
    if (!isScalar(item) || typeof item.value !== "string") {
      return {
        ok: false,
        error: withPosition(
          {
            code: PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
            field,
          },
          getNodeOffset(item) ?? pairOffset(pair),
          lineCounter,
        ),
      };
    }
    if (item.value === "*") {
      if (wildcardOffset === undefined) {
        wildcardOffset = getNodeOffset(item) ?? pairOffset(pair);
      }
      slugs.push(item.value);
      continue;
    }
    if (!isValidSlug(item.value)) {
      return {
        ok: false,
        error: withPosition(
          {
            code: PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
            field,
          },
          getNodeOffset(item) ?? pairOffset(pair),
          lineCounter,
        ),
      };
    }
    slugs.push(item.value);
  }

  if (wildcardOffset !== undefined) {
    if (slugs.length !== 1) {
      return {
        ok: false,
        error: withPosition(
          {
            code: PERMISSIONS_FAILURE_CODES.INVALID_WILDCARD,
            field,
          },
          wildcardOffset,
          lineCounter,
        ),
      };
    }
    return { ok: true, wildcard: true, projects: new Set<string>() };
  }

  return { ok: true, wildcard: false, projects: new Set(slugs) };
}

function validatePermissionEntry(
  node: unknown,
  parentField: Extract<PermissionsField, "defaults" | "clients">,
  invalidCode: Extract<
    PermissionsFailureCode,
    "INVALID_DEFAULTS" | "INVALID_ENTRY"
  >,
  fallbackOffset: number | undefined,
  lineCounter: LineCounter,
):
  | { readonly ok: true; readonly entry: ClientPermission }
  | { readonly ok: false; readonly error: PermissionsErrorInfo } {
  if (!isMap(node)) {
    return {
      ok: false,
      error: withPosition(
        { code: invalidCode, field: parentField },
        getNodeOffset(node) ?? fallbackOffset,
        lineCounter,
      ),
    };
  }

  const pairs = indexMapPairs(node);
  for (const [key, pair] of pairs) {
    if (!ENTRY_KEYS.has(key)) {
      return {
        ok: false,
        error: withPosition(
          { code: PERMISSIONS_FAILURE_CODES.UNKNOWN_KEY, field: parentField },
          getNodeOffset(pair.key) ?? getNodeOffset(node),
          lineCounter,
        ),
      };
    }
  }

  const mapOffset = getNodeOffset(node) ?? fallbackOffset;
  const read = validateBooleanField(pairs, "read", mapOffset, lineCounter);
  if (!read.ok) return read;

  const write = validateBooleanField(pairs, "write", mapOffset, lineCounter);
  if (!write.ok) return write;

  const projects = validateProjectsField(pairs, mapOffset, lineCounter);
  if (!projects.ok) return projects;
  const writeProjects = pairs.has("write_projects")
    ? validateProjectsField(
        pairs,
        mapOffset,
        lineCounter,
        "write_projects",
        false,
      )
    : null;
  if (writeProjects !== null && !writeProjects.ok) return writeProjects;

  return {
    ok: true,
    entry: Object.freeze({
      read: read.value,
      write: write.value,
      wildcard: projects.wildcard,
      projects: projects.projects,
      ...(writeProjects
        ? {
            writeWildcard: writeProjects.wildcard,
            writeProjects: writeProjects.projects,
          }
        : {}),
    }),
  };
}

export function parsePermissions(raw: string): ParsePermissionsResult {
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.YAML_SYNTAX_ERROR },
    };
  }

  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = normalizeLineEndings(withoutBom);
  const lineCounter = new LineCounter();
  const doc = parseDocument(normalized, {
    uniqueKeys: true,
    merge: false,
    logLevel: "error",
    lineCounter,
    prettyErrors: false,
  });

  const firstDiagnostic = doc.errors[0] ?? doc.warnings[0];
  if (firstDiagnostic) {
    const code =
      firstDiagnostic.code === "DUPLICATE_KEY"
        ? PERMISSIONS_FAILURE_CODES.DUPLICATE_KEY
        : PERMISSIONS_FAILURE_CODES.YAML_SYNTAX_ERROR;
    return {
      ok: false,
      error: withPosition({ code }, firstDiagnostic.pos?.[0], lineCounter),
    };
  }

  const root = doc.contents;
  if (root === null || root === undefined) {
    return {
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.NON_MAPPING_ROOT },
    };
  }
  if (isAlias(root)) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.ALIAS_NOT_ALLOWED },
        getNodeOffset(root),
        lineCounter,
      ),
    };
  }
  if (root.anchor !== undefined) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.ANCHOR_NOT_ALLOWED },
        getNodeOffset(root),
        lineCounter,
      ),
    };
  }
  if (root.tag !== undefined) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.EXPLICIT_TAG_NOT_ALLOWED },
        getNodeOffset(root),
        lineCounter,
      ),
    };
  }
  if (!isMap(root) || root.constructor !== YAMLMap) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.NON_MAPPING_ROOT },
        getNodeOffset(root),
        lineCounter,
      ),
    };
  }

  const structureError = validateYamlNode(root, lineCounter);
  if (structureError !== null) {
    return { ok: false, error: structureError };
  }

  const topPairs = indexMapPairs(root);
  for (const [key, pair] of topPairs) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        error: withPosition(
          { code: PERMISSIONS_FAILURE_CODES.UNKNOWN_KEY },
          getNodeOffset(pair.key) ?? getNodeOffset(root),
          lineCounter,
        ),
      };
    }
  }

  const versionPair = topPairs.get("version");
  if (!versionPair) {
    return {
      ok: false,
      error: {
        code: PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
        field: "version",
      },
    };
  }
  if (
    !isScalar(versionPair.value) ||
    typeof versionPair.value.value !== "number" ||
    versionPair.value.value !== PERMISSIONS_VERSION ||
    versionPair.value.type !== Scalar.PLAIN ||
    (versionPair.value.source !== undefined && versionPair.value.source !== "1")
  ) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.INVALID_VERSION, field: "version" },
        pairOffset(versionPair),
        lineCounter,
      ),
    };
  }

  const defaultsPair = topPairs.get("defaults");
  if (!defaultsPair) {
    return {
      ok: false,
      error: {
        code: PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
        field: "defaults",
      },
    };
  }
  const defaultsResult = validatePermissionEntry(
    defaultsPair.value,
    "defaults",
    PERMISSIONS_FAILURE_CODES.INVALID_DEFAULTS,
    pairOffset(defaultsPair),
    lineCounter,
  );
  if (!defaultsResult.ok) {
    return defaultsResult;
  }

  const clientsPair = topPairs.get("clients");
  if (!clientsPair) {
    return {
      ok: false,
      error: {
        code: PERMISSIONS_FAILURE_CODES.MISSING_FIELD,
        field: "clients",
      },
    };
  }
  if (!isMap(clientsPair.value)) {
    return {
      ok: false,
      error: withPosition(
        { code: PERMISSIONS_FAILURE_CODES.INVALID_CLIENTS, field: "clients" },
        pairOffset(clientsPair),
        lineCounter,
      ),
    };
  }

  const clients = new Map<string, ClientPermission>();
  for (const pair of clientsPair.value.items) {
    if (
      !isPair(pair) ||
      !isScalar(pair.key) ||
      typeof pair.key.value !== "string"
    ) {
      return {
        ok: false,
        error: withPosition(
          {
            code: PERMISSIONS_FAILURE_CODES.INVALID_CLIENT_ID,
            field: "clients",
          },
          getNodeOffset(pair) ?? pairOffset(clientsPair),
          lineCounter,
        ),
      };
    }

    const clientId = pair.key.value;
    if (!WRITER_PATTERN.test(clientId)) {
      return {
        ok: false,
        error: withPosition(
          {
            code: PERMISSIONS_FAILURE_CODES.INVALID_CLIENT_ID,
            field: "clients",
          },
          getNodeOffset(pair.key),
          lineCounter,
        ),
      };
    }
    if (RESERVED_CLIENT_IDS.has(clientId)) {
      return {
        ok: false,
        error: withPosition(
          {
            code: PERMISSIONS_FAILURE_CODES.RESERVED_CLIENT_ID,
            field: "clients",
          },
          getNodeOffset(pair.key),
          lineCounter,
        ),
      };
    }

    const entryResult = validatePermissionEntry(
      pair.value,
      "clients",
      PERMISSIONS_FAILURE_CODES.INVALID_ENTRY,
      pairOffset(pair),
      lineCounter,
    );
    if (!entryResult.ok) {
      return entryResult;
    }
    clients.set(clientId, entryResult.entry);
  }

  return {
    ok: true,
    policy: Object.freeze({
      version: PERMISSIONS_VERSION,
      defaults: defaultsResult.entry,
      clients,
    }),
  };
}
