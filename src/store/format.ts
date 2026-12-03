import {
  Document,
  LineCounter,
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
  type YAMLError,
} from "yaml";
import { validateId } from "./id.js";
import {
  MemoryFormatError,
  type MemoryFile,
  type MemoryStatus,
  type ParseMemoryResult,
} from "./types.js";
import {
  validateCreated,
  validateFlags,
  validateSlug,
  validateStatus,
  validateTags,
  validateWriter,
} from "./validate.js";

const CLOSING_DELIMITER = /(?:^|\n)---(?:\n|$)/;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function splitFrontmatter(
  raw: string,
):
  { ok: true; yamlText: string; body: string } | { ok: false; reason: string } {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const normalized = normalizeLineEndings(withoutBom);

  if (!normalized.startsWith("---\n")) {
    return {
      ok: false,
      reason: "Missing opening YAML frontmatter delimiter '---'",
    };
  }

  const rest = normalized.slice(4);
  const match = CLOSING_DELIMITER.exec(rest);
  if (!match) {
    return {
      ok: false,
      reason: "Missing closing YAML frontmatter delimiter '---'",
    };
  }

  const yamlText = rest.slice(0, match.index);
  const rawBody = rest.slice(match.index + match[0].length);
  const body = rawBody.endsWith("\n") ? rawBody.slice(0, -1) : rawBody;

  return { ok: true, yamlText, body };
}

function formatDiagnosticMessage(
  prefix: string,
  code: string,
  startOffset: number | undefined,
  lineCounter: LineCounter,
): string {
  if (typeof startOffset === "number" && startOffset >= 0) {
    const { line, col } = lineCounter.linePos(startOffset);
    return `${prefix} (${code} at line ${line}, column ${col})`;
  }
  return `${prefix} (${code})`;
}

function formatYamlDiagnostic(
  diagnostic: YAMLError,
  lineCounter: LineCounter,
): string {
  const code = diagnostic.code || "YAML_ERROR";
  return formatDiagnosticMessage(
    "Invalid YAML frontmatter",
    code,
    diagnostic.pos?.[0],
    lineCounter,
  );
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
): string | null {
  if (isAlias(key)) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "ALIAS_NOT_ALLOWED",
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (isNode(key)) {
    if (key.anchor !== undefined) {
      return formatDiagnosticMessage(
        "Invalid YAML frontmatter",
        "ANCHOR_NOT_ALLOWED",
        getNodeOffset(key) ?? fallbackOffset,
        lineCounter,
      );
    }
    if (key.tag !== undefined) {
      return formatDiagnosticMessage(
        "Invalid YAML frontmatter",
        "EXPLICIT_TAG_NOT_ALLOWED",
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
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "INVALID_MAPPING_KEY",
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (key.value === "<<") {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "MERGE_KEY_NOT_ALLOWED",
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (seenKeys.has(key.value)) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "DUPLICATE_KEY",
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
): string | null {
  if (node === null || node === undefined) {
    return null;
  }
  if (isAlias(node)) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "ALIAS_NOT_ALLOWED",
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
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "UNSUPPORTED_YAML_NODE",
      undefined,
      lineCounter,
    );
  }
  if (node.anchor !== undefined) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "ANCHOR_NOT_ALLOWED",
      getNodeOffset(node),
      lineCounter,
    );
  }
  if (node.tag !== undefined) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "EXPLICIT_TAG_NOT_ALLOWED",
      getNodeOffset(node),
      lineCounter,
    );
  }
  if (isScalar(node)) {
    return null;
  }
  if (isSeq(node)) {
    if (node.constructor !== YAMLSeq) {
      return formatDiagnosticMessage(
        "Invalid YAML frontmatter",
        "EXPLICIT_TAG_NOT_ALLOWED",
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
      return formatDiagnosticMessage(
        "Invalid YAML frontmatter",
        "EXPLICIT_TAG_NOT_ALLOWED",
        getNodeOffset(node),
        lineCounter,
      );
    }
    const seenKeys = new Set<string>();
    for (const pair of node.items) {
      if (!isPair(pair)) {
        return formatDiagnosticMessage(
          "Invalid YAML frontmatter",
          "INVALID_MAPPING_KEY",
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
  return formatDiagnosticMessage(
    "Invalid YAML frontmatter",
    "UNSUPPORTED_YAML_NODE",
    getNodeOffset(node),
    lineCounter,
  );
}

function validateFrontmatterDocument(
  doc: Document.Parsed,
  lineCounter: LineCounter,
): string | null {
  const root = doc.contents;
  if (root === null || root === undefined) {
    return formatDiagnosticMessage(
      "Frontmatter must be a YAML mapping",
      "NON_MAPPING_ROOT",
      undefined,
      lineCounter,
    );
  }
  if (isAlias(root)) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "ALIAS_NOT_ALLOWED",
      getNodeOffset(root),
      lineCounter,
    );
  }
  if (root.anchor !== undefined) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "ANCHOR_NOT_ALLOWED",
      getNodeOffset(root),
      lineCounter,
    );
  }
  if (root.tag !== undefined) {
    return formatDiagnosticMessage(
      "Invalid YAML frontmatter",
      "EXPLICIT_TAG_NOT_ALLOWED",
      getNodeOffset(root),
      lineCounter,
    );
  }
  if (!isMap(root) || root.constructor !== YAMLMap) {
    return formatDiagnosticMessage(
      "Frontmatter must be a YAML mapping",
      "NON_MAPPING_ROOT",
      getNodeOffset(root),
      lineCounter,
    );
  }
  return validateYamlNode(root, lineCounter);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseMemory(raw: string): ParseMemoryResult {
  const split = splitFrontmatter(raw);
  if (!split.ok) {
    return split;
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(split.yamlText, {
    uniqueKeys: true,
    merge: false,
    logLevel: "error",
    lineCounter,
    prettyErrors: false,
  });

  const firstDiagnostic = doc.errors[0] ?? doc.warnings[0];
  if (firstDiagnostic) {
    return {
      ok: false,
      reason: formatYamlDiagnostic(firstDiagnostic, lineCounter),
    };
  }

  const structureError = validateFrontmatterDocument(doc, lineCounter);
  if (structureError !== null) {
    return { ok: false, reason: structureError };
  }

  let parsed: unknown;
  try {
    parsed = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return {
      ok: false,
      reason: formatDiagnosticMessage(
        "Invalid YAML frontmatter",
        "YAML_CONVERSION_FAILED",
        undefined,
        lineCounter,
      ),
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      reason: formatDiagnosticMessage(
        "Frontmatter must be a YAML mapping",
        "NON_MAPPING_ROOT",
        undefined,
        lineCounter,
      ),
    };
  }

  const requiredFields = [
    "id",
    "project",
    "tags",
    "writer",
    "created",
    "status",
  ] as const;
  for (const field of requiredFields) {
    if (!Object.prototype.hasOwnProperty.call(parsed, field)) {
      return { ok: false, reason: `Missing required field: ${field}` };
    }
  }

  const idError = validateId(parsed.id);
  if (idError !== null) {
    return { ok: false, reason: idError };
  }

  const slugError = validateSlug(parsed.project);
  if (slugError !== null) {
    return { ok: false, reason: slugError };
  }

  const tagsError = validateTags(parsed.tags);
  if (tagsError !== null) {
    return { ok: false, reason: tagsError };
  }

  const writerError = validateWriter(parsed.writer);
  if (writerError !== null) {
    return { ok: false, reason: writerError };
  }

  const createdError = validateCreated(parsed.created);
  if (createdError !== null) {
    return { ok: false, reason: createdError };
  }

  const statusError = validateStatus(parsed.status);
  if (statusError !== null) {
    return { ok: false, reason: statusError };
  }

  const status = parsed.status as MemoryStatus;
  const hasFlags = Object.prototype.hasOwnProperty.call(parsed, "flags");
  if (hasFlags) {
    if (status === "active") {
      return {
        ok: false,
        reason: "flags is only allowed when status is flagged or review",
      };
    }
    const flagsError = validateFlags(parsed.flags, status);
    if (flagsError !== null) {
      return { ok: false, reason: flagsError };
    }
  }

  const memory: MemoryFile = {
    id: parsed.id as string,
    project: parsed.project as string,
    tags: [...(parsed.tags as string[])],
    writer: parsed.writer as string,
    created: parsed.created as string,
    status,
    body: split.body,
  };

  if (hasFlags) {
    memory.flags = [...(parsed.flags as string[])];
  }

  return { ok: true, memory };
}

function createFlowSeq(doc: Document, items: readonly string[]): YAMLSeq {
  const seq = doc.createNode([...items]) as YAMLSeq;
  seq.flow = true;
  return seq;
}

export function serializeMemory(memory: MemoryFile): string {
  const checks = [
    validateId(memory.id),
    validateSlug(memory.project),
    validateTags(memory.tags),
    validateWriter(memory.writer),
    validateCreated(memory.created),
    validateStatus(memory.status),
  ];

  for (const error of checks) {
    if (error !== null) {
      throw new MemoryFormatError(error);
    }
  }

  if (typeof memory.body !== "string") {
    throw new MemoryFormatError("body must be a string");
  }

  if (memory.status === "active") {
    if (memory.flags !== undefined && memory.flags.length > 0) {
      throw new MemoryFormatError(
        "flags is only allowed when status is flagged or review",
      );
    }
  } else {
    const flagsError = validateFlags(memory.flags, memory.status);
    if (flagsError !== null) {
      throw new MemoryFormatError(flagsError);
    }
  }

  const doc = new Document({});
  doc.set("id", memory.id);
  doc.set("project", memory.project);
  doc.set("tags", createFlowSeq(doc, memory.tags));
  doc.set("writer", memory.writer);
  doc.set("created", memory.created);
  doc.set("status", memory.status);

  if (memory.status !== "active" && memory.flags !== undefined) {
    doc.set("flags", createFlowSeq(doc, memory.flags));
  }

  const frontmatter = normalizeLineEndings(
    doc.toString({ lineWidth: 0, flowCollectionPadding: false }),
  );
  const normalizedBody = normalizeLineEndings(memory.body);
  const bodyBlock = normalizedBody.length > 0 ? `${normalizedBody}\n` : "";

  return `---\n${frontmatter}---\n${bodyBlock}`;
}
