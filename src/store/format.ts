import {
  Document,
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
  type YAMLError,
} from "yaml";
import { validateId } from "./id.js";
import {
  MEMORY_REJECTION_CODES,
  MemoryFormatError,
  createMemoryRejection,
  type MemoryField,
  type MemoryFile,
  type MemoryRejection,
  type MemoryRejectionCode,
  type MemoryStatus,
  type ParseMemoryResult,
} from "./types.js";
import {
  isValidTag,
  validateCreated,
  validateFlags,
  validateSlug,
  validateStatus,
  validateTags,
  validateWriter,
} from "./validate.js";

const OPENING_DELIMITER = /^\uFEFF?---(?:\r\n|\r|\n)/;
const CLOSING_DELIMITER = /(?:^|\r\n|\r|\n)---(?:\r\n|\r|\n|$)/;
const FILE_TERMINATOR = /(?:\r\n|\r|\n)$/;
const UPPER_SNAKE_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function splitFrontmatter(
  raw: string,
):
  | { ok: true; yamlText: string; bodyOffset: number }
  | { ok: false; error: MemoryRejection } {
  const opening = OPENING_DELIMITER.exec(raw);
  if (!opening) {
    return {
      ok: false,
      error: createMemoryRejection({
        code: MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_START,
        message: "Missing opening YAML frontmatter delimiter '---'",
      }),
    };
  }

  const rest = raw.slice(opening[0].length);
  const match = CLOSING_DELIMITER.exec(rest);
  if (!match) {
    return {
      ok: false,
      error: createMemoryRejection({
        code: MEMORY_REJECTION_CODES.MISSING_FRONTMATTER_END,
        message: "Missing closing YAML frontmatter delimiter '---'",
      }),
    };
  }

  return {
    ok: true,
    yamlText: normalizeLineEndings(rest.slice(0, match.index)),
    bodyOffset: opening[0].length + match.index + match[0].length,
  };
}

function normalizeDiagnosticCode(code: unknown): MemoryRejectionCode {
  if (typeof code === "string" && UPPER_SNAKE_CODE_PATTERN.test(code)) {
    return code as MemoryRejectionCode;
  }
  return MEMORY_REJECTION_CODES.YAML_ERROR;
}

function withPosition(
  rejection: MemoryRejection,
  startOffset: number | undefined,
  lineCounter: LineCounter,
): MemoryRejection {
  if (typeof startOffset === "number" && startOffset >= 0) {
    const { line, col } = lineCounter.linePos(startOffset);
    if (line >= 1 && col >= 1) {
      return createMemoryRejection({
        ...rejection,
        line,
        column: col,
      });
    }
  }
  return createMemoryRejection(rejection);
}

function createYamlDiagnosticRejection(
  diagnostic: YAMLError,
  lineCounter: LineCounter,
): MemoryRejection {
  return withPosition(
    {
      code: normalizeDiagnosticCode(diagnostic.code),
      message: "Invalid YAML frontmatter",
    },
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
): MemoryRejection | null {
  if (isAlias(key)) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.ALIAS_NOT_ALLOWED,
        message: "Aliases are not allowed in YAML frontmatter",
      },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (isNode(key)) {
    if (key.anchor !== undefined) {
      return withPosition(
        {
          code: MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
          message: "Anchors are not allowed in YAML frontmatter",
        },
        getNodeOffset(key) ?? fallbackOffset,
        lineCounter,
      );
    }
    if (key.tag !== undefined) {
      return withPosition(
        {
          code: MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
          message: "Explicit tags are not allowed in YAML frontmatter",
        },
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
      {
        code: MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
        message:
          "Mapping keys in YAML frontmatter must be plain or quoted strings",
      },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (key.value === "<<") {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.MERGE_KEY_NOT_ALLOWED,
        message: "Merge keys are not allowed in YAML frontmatter",
      },
      getNodeOffset(key) ?? fallbackOffset,
      lineCounter,
    );
  }
  if (seenKeys.has(key.value)) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.DUPLICATE_KEY,
        message: "Duplicate keys are not allowed in YAML frontmatter",
      },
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
): MemoryRejection | null {
  if (node === null || node === undefined) {
    return null;
  }
  if (isAlias(node)) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.ALIAS_NOT_ALLOWED,
        message: "Aliases are not allowed in YAML frontmatter",
      },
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
    return createMemoryRejection({
      code: MEMORY_REJECTION_CODES.UNSUPPORTED_YAML_NODE,
      message: "Unsupported YAML node in frontmatter",
    });
  }
  if (node.anchor !== undefined) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
        message: "Anchors are not allowed in YAML frontmatter",
      },
      getNodeOffset(node),
      lineCounter,
    );
  }
  if (node.tag !== undefined) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
        message: "Explicit tags are not allowed in YAML frontmatter",
      },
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
        {
          code: MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
          message: "Explicit tags are not allowed in YAML frontmatter",
        },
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
        {
          code: MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
          message: "Explicit tags are not allowed in YAML frontmatter",
        },
        getNodeOffset(node),
        lineCounter,
      );
    }
    const seenKeys = new Set<string>();
    for (const pair of node.items) {
      if (!isPair(pair)) {
        return withPosition(
          {
            code: MEMORY_REJECTION_CODES.INVALID_MAPPING_KEY,
            message:
              "Mapping keys in YAML frontmatter must be plain or quoted strings",
          },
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
    {
      code: MEMORY_REJECTION_CODES.UNSUPPORTED_YAML_NODE,
      message: "Unsupported YAML node in frontmatter",
    },
    getNodeOffset(node),
    lineCounter,
  );
}

function validateFrontmatterDocument(
  doc: Document.Parsed,
  lineCounter: LineCounter,
): MemoryRejection | null {
  const root = doc.contents;
  if (root === null || root === undefined) {
    return createMemoryRejection({
      code: MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
      message: "Frontmatter must be a YAML mapping",
    });
  }
  if (isAlias(root)) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.ALIAS_NOT_ALLOWED,
        message: "Aliases are not allowed in YAML frontmatter",
      },
      getNodeOffset(root),
      lineCounter,
    );
  }
  if (root.anchor !== undefined) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.ANCHOR_NOT_ALLOWED,
        message: "Anchors are not allowed in YAML frontmatter",
      },
      getNodeOffset(root),
      lineCounter,
    );
  }
  if (root.tag !== undefined) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.EXPLICIT_TAG_NOT_ALLOWED,
        message: "Explicit tags are not allowed in YAML frontmatter",
      },
      getNodeOffset(root),
      lineCounter,
    );
  }
  if (!isMap(root) || root.constructor !== YAMLMap) {
    return withPosition(
      {
        code: MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
        message: "Frontmatter must be a YAML mapping",
      },
      getNodeOffset(root),
      lineCounter,
    );
  }
  return validateYamlNode(root, lineCounter);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function indexTopLevelPairs(doc: Document.Parsed): Map<string, Pair> {
  const pairs = new Map<string, Pair>();
  if (isMap(doc.contents)) {
    for (const pair of doc.contents.items) {
      if (
        isPair(pair) &&
        isScalar(pair.key) &&
        typeof pair.key.value === "string"
      ) {
        pairs.set(pair.key.value, pair);
      }
    }
  }
  return pairs;
}

function getFieldValueOffset(
  fieldPairs: ReadonlyMap<string, Pair>,
  field: MemoryField,
): number | undefined {
  const pair = fieldPairs.get(field);
  if (!pair) {
    return undefined;
  }
  return getNodeOffset(pair.value) ?? getNodeOffset(pair.key);
}

function getFieldKeyOffset(
  fieldPairs: ReadonlyMap<string, Pair>,
  field: MemoryField,
): number | undefined {
  const pair = fieldPairs.get(field);
  if (!pair) {
    return undefined;
  }
  return getNodeOffset(pair.key) ?? getNodeOffset(pair.value);
}

function getSequenceItemOffset(
  fieldPairs: ReadonlyMap<string, Pair>,
  field: MemoryField,
  index: number,
): number | undefined {
  const pair = fieldPairs.get(field);
  if (!pair) {
    return undefined;
  }
  if (isSeq(pair.value) && index >= 0 && index < pair.value.items.length) {
    const itemOffset = getNodeOffset(pair.value.items[index]);
    if (itemOffset !== undefined) {
      return itemOffset;
    }
  }
  return getNodeOffset(pair.value) ?? getNodeOffset(pair.key);
}

export function parseMemory(
  raw: string,
  options?: { preserveBodyLineEndings: boolean },
): ParseMemoryResult {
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
      error: createYamlDiagnosticRejection(firstDiagnostic, lineCounter),
    };
  }

  const structureError = validateFrontmatterDocument(doc, lineCounter);
  if (structureError !== null) {
    return { ok: false, error: structureError };
  }

  let parsed: unknown;
  try {
    parsed = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return {
      ok: false,
      error: createMemoryRejection({
        code: MEMORY_REJECTION_CODES.YAML_CONVERSION_FAILED,
        message: "Failed to convert YAML frontmatter",
      }),
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      error: createMemoryRejection({
        code: MEMORY_REJECTION_CODES.NON_MAPPING_ROOT,
        message: "Frontmatter must be a YAML mapping",
      }),
    };
  }

  const fieldPairs = indexTopLevelPairs(doc);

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
      return {
        ok: false,
        error: createMemoryRejection({
          code: MEMORY_REJECTION_CODES.MISSING_FIELD,
          field,
          message: `Missing required field: ${field}`,
        }),
      };
    }
  }

  const idError = validateId(parsed.id);
  if (idError !== null) {
    return {
      ok: false,
      error: withPosition(
        idError,
        getFieldValueOffset(fieldPairs, "id"),
        lineCounter,
      ),
    };
  }

  const slugError = validateSlug(parsed.project);
  if (slugError !== null) {
    return {
      ok: false,
      error: withPosition(
        slugError,
        getFieldValueOffset(fieldPairs, "project"),
        lineCounter,
      ),
    };
  }

  const tagsError = validateTags(parsed.tags);
  if (tagsError !== null) {
    let offset = getFieldValueOffset(fieldPairs, "tags");
    if (
      tagsError.code === MEMORY_REJECTION_CODES.INVALID_TAGS &&
      Array.isArray(parsed.tags)
    ) {
      const badIndex = parsed.tags.findIndex(
        (tag: unknown) => typeof tag !== "string" || !isValidTag(tag),
      );
      if (badIndex >= 0) {
        offset = getSequenceItemOffset(fieldPairs, "tags", badIndex);
      }
    }
    return {
      ok: false,
      error: withPosition(tagsError, offset, lineCounter),
    };
  }

  const writerError = validateWriter(parsed.writer);
  if (writerError !== null) {
    return {
      ok: false,
      error: withPosition(
        writerError,
        getFieldValueOffset(fieldPairs, "writer"),
        lineCounter,
      ),
    };
  }

  const createdError = validateCreated(parsed.created);
  if (createdError !== null) {
    return {
      ok: false,
      error: withPosition(
        createdError,
        getFieldValueOffset(fieldPairs, "created"),
        lineCounter,
      ),
    };
  }

  const statusError = validateStatus(parsed.status);
  if (statusError !== null) {
    return {
      ok: false,
      error: withPosition(
        statusError,
        getFieldValueOffset(fieldPairs, "status"),
        lineCounter,
      ),
    };
  }

  const status = parsed.status as MemoryStatus;
  const hasFlags = Object.prototype.hasOwnProperty.call(parsed, "flags");
  if (hasFlags) {
    if (status === "active") {
      return {
        ok: false,
        error: withPosition(
          {
            code: MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
            field: "flags",
            message: "flags is only allowed when status is flagged or review",
          },
          getFieldKeyOffset(fieldPairs, "flags"),
          lineCounter,
        ),
      };
    }
    const flagsError = validateFlags(parsed.flags, status);
    if (flagsError !== null) {
      let offset = getFieldValueOffset(fieldPairs, "flags");
      if (
        flagsError.code === MEMORY_REJECTION_CODES.INVALID_FLAGS &&
        Array.isArray(parsed.flags)
      ) {
        const badIndex = parsed.flags.findIndex(
          (flag: unknown) => typeof flag !== "string" || flag.length === 0,
        );
        if (badIndex >= 0) {
          offset = getSequenceItemOffset(fieldPairs, "flags", badIndex);
        }
      }
      return {
        ok: false,
        error: withPosition(flagsError, offset, lineCounter),
      };
    }
  }

  const body = raw.slice(split.bodyOffset).replace(FILE_TERMINATOR, "");
  const memory: MemoryFile = {
    id: parsed.id as string,
    project: parsed.project as string,
    tags: [...(parsed.tags as string[])],
    writer: parsed.writer as string,
    created: parsed.created as string,
    status,
    body: options?.preserveBodyLineEndings ? body : normalizeLineEndings(body),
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

/** Rewrite validated frontmatter and splice back the original body bytes. */
export function adoptMemoryFrontmatter(
  bytes: Buffer,
  text: string,
  status: "active" | "flagged",
  flags: readonly string[],
): Buffer {
  const split = splitFrontmatter(text);
  if (!split.ok) throw new MemoryFormatError(split.error);
  const doc = parseDocument(split.yamlText, {
    logLevel: "error",
    prettyErrors: false,
  });
  doc.set("writer", "external");
  doc.set("status", status);
  if (status === "flagged") doc.set("flags", createFlowSeq(doc, flags));
  else doc.delete("flags");
  const frontmatter = doc.toString({
    lineWidth: 0,
    flowCollectionPadding: false,
  });
  const offset = Buffer.byteLength(text.slice(0, split.bodyOffset));
  return Buffer.concat([
    Buffer.from(`---\n${frontmatter}---\n`),
    bytes.subarray(offset),
  ]);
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
    throw new MemoryFormatError(
      createMemoryRejection({
        code: MEMORY_REJECTION_CODES.INVALID_BODY,
        field: "body",
        message: "body must be a string",
      }),
    );
  }

  if (memory.status === "active") {
    if (memory.flags !== undefined) {
      if (!Array.isArray(memory.flags)) {
        throw new MemoryFormatError(
          createMemoryRejection({
            code: MEMORY_REJECTION_CODES.INVALID_FLAGS,
            field: "flags",
            message: "flags must be an array of strings",
          }),
        );
      }
      if (memory.flags.length > 0) {
        throw new MemoryFormatError(
          createMemoryRejection({
            code: MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED,
            field: "flags",
            message: "flags is only allowed when status is flagged or review",
          }),
        );
      }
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
