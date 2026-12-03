import {
  Document,
  LineCounter,
  YAMLSeq,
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

function formatYamlDiagnostic(
  diagnostic: YAMLError,
  lineCounter: LineCounter,
): string {
  const code = diagnostic.code || "YAML_ERROR";
  const startOffset = diagnostic.pos?.[0];
  if (typeof startOffset === "number" && startOffset >= 0) {
    const { line, col } = lineCounter.linePos(startOffset);
    return `Invalid YAML frontmatter (${code} at line ${line}, column ${col})`;
  }
  return `Invalid YAML frontmatter (${code})`;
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

  let parsed: unknown;
  try {
    parsed = doc.toJS();
  } catch {
    return { ok: false, reason: "Invalid YAML frontmatter" };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      reason: "Frontmatter must be a YAML mapping",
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
