import {
  TOOL_DEFINITIONS,
  isToolName,
  type ToolName,
} from "./definitions.js";
import { ToolError } from "./errors.js";
import { MEMORY_NOTICE } from "./render-memory.js";

export { TOOL_DEFINITIONS, isToolName, type ToolName };

export interface SaveMemoryInput {
  content: string;
  project: string;
  tags?: string[];
  supersedes?: string[];
}

export interface SearchMemoryInput {
  query: string;
  project?: string;
  tags?: string[];
  limit: number;
  include_superseded?: boolean;
}

export interface GetProjectInput {
  project: string;
  limit: number;
  cursor?: string;
  include_superseded?: boolean;
}

export interface ListMemoriesInput {
  project?: string;
  tags?: string[];
  writer?: string;
  status?: "active" | "flagged";
  limit: number;
  cursor?: string;
  include_superseded?: boolean;
}

export interface ToolInputs {
  save_memory: SaveMemoryInput;
  search_memory: SearchMemoryInput;
  get_project: GetProjectInput;
  list_memories: ListMemoriesInput;
}

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const WRITER_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

const SAVE_INPUT_KEYS = new Set(["content", "project", "tags", "supersedes"]);
const SEARCH_INPUT_KEYS = new Set([
  "query",
  "project",
  "tags",
  "limit",
  "include_superseded",
]);
const GET_PROJECT_INPUT_KEYS = new Set([
  "project",
  "limit",
  "cursor",
  "include_superseded",
]);
const LIST_INPUT_KEYS = new Set([
  "project",
  "tags",
  "writer",
  "status",
  "limit",
  "cursor",
  "include_superseded",
]);

const MEMORY_RECORD_KEYS = new Set([
  "id",
  "project",
  "tags",
  "writer",
  "created",
  "status",
  "flags",
  "content",
  "supersedes",
  "superseded_by",
  "git_branch",
  "git_commit",
]);
const LIST_ITEM_KEYS = new Set([
  "id",
  "project",
  "tags",
  "writer",
  "created",
  "status",
  "flags",
  "preview",
  "supersedes",
  "superseded_by",
  "git_branch",
  "git_commit",
]);
const SAVE_OUTPUT_KEYS = new Set([
  "id",
  "project",
  "status",
  "flags",
  "searchable",
  "commit",
  "warnings",
  "similar",
]);
const SAVE_WARNING_ENUM = new Set([
  "INDEX_STALE",
  "GIT_UNAVAILABLE",
  "DUPLICATE",
  "SIMILAR",
]);
const SEARCH_OUTPUT_KEYS = new Set(["notice", "results", "truncated"]);
const GET_PROJECT_OUTPUT_KEYS = new Set([
  "notice",
  "project",
  "counts",
  "writers",
  "tags",
  "memories",
  "instructions",
  "handoff",
  "brief",
  "next_cursor",
]);
const LIST_OUTPUT_KEYS = new Set(["notice", "projects", "items", "next_cursor"]);
const COUNTS_KEYS = new Set(["active", "flagged"]);
const INSTRUCTION_KEYS = new Set([
  "id",
  "project",
  "content",
  "writer",
  "created",
  "status",
  "confirmed_by",
  "confirmed_at",
]);
const HANDOFF_KEYS = new Set([
  "id",
  "content",
  "writer",
  "created",
  "status",
  "git_branch",
  "other_branch",
]);
const BRIEF_KEYS = new Set(["id", "content", "writer", "created", "status"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isStringArray(
  value: unknown,
  opts?: {
    minItems?: number;
    maxItems?: number;
    pattern?: RegExp;
    unique?: boolean;
    enumSet?: ReadonlySet<string>;
  },
): value is string[] {
  if (!Array.isArray(value)) return false;
  if (opts?.minItems !== undefined && value.length < opts.minItems) {
    return false;
  }
  if (opts?.maxItems !== undefined && value.length > opts.maxItems) {
    return false;
  }
  const seen = opts?.unique ? new Set<string>() : null;
  for (const item of value) {
    if (typeof item !== "string") return false;
    if (opts?.pattern && !opts.pattern.test(item)) return false;
    if (opts?.enumSet && !opts.enumSet.has(item)) return false;
    if (seen) {
      if (seen.has(item)) return false;
      seen.add(item);
    }
  }
  return true;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

function isStatusActiveOrFlagged(value: unknown): value is "active" | "flagged" {
  return value === "active" || value === "flagged";
}

function isValidMemoryRecordOutput(
  value: unknown,
  textKey: "content" | "preview",
  allowedKeys: ReadonlySet<string>,
): boolean {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, allowedKeys)) {
    return false;
  }
  if (
    typeof value.id !== "string" ||
    typeof value.project !== "string" ||
    !isStringArray(value.tags) ||
    typeof value.writer !== "string" ||
    typeof value.created !== "string" ||
    !isStatusActiveOrFlagged(value.status) ||
    !isStringArray(value.flags) ||
    typeof value[textKey] !== "string"
  ) {
    return false;
  }
  if (value.supersedes !== undefined && !isStringArray(value.supersedes)) {
    return false;
  }
  if (
    value.superseded_by !== undefined &&
    typeof value.superseded_by !== "string"
  ) {
    return false;
  }
  if (value.git_branch !== undefined && typeof value.git_branch !== "string") {
    return false;
  }
  if (value.git_commit !== undefined && typeof value.git_commit !== "string") {
    return false;
  }
  return true;
}

function isValidSaveOutput(value: unknown): boolean {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, SAVE_OUTPUT_KEYS)) {
    return false;
  }
  if (
    typeof value.id !== "string" ||
    typeof value.project !== "string" ||
    (value.status !== "active" &&
      value.status !== "flagged" &&
      value.status !== "review") ||
    !isStringArray(value.flags) ||
    typeof value.searchable !== "boolean"
  ) {
    return false;
  }
  if (value.commit !== undefined && typeof value.commit !== "string") {
    return false;
  }
  if (
    value.warnings !== undefined &&
    !isStringArray(value.warnings, { minItems: 1, enumSet: SAVE_WARNING_ENUM })
  ) {
    return false;
  }
  if (
    value.similar !== undefined &&
    !isStringArray(value.similar, { minItems: 1, maxItems: 5 })
  ) {
    return false;
  }
  return true;
}

function isValidSearchOutput(value: unknown): boolean {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, SEARCH_OUTPUT_KEYS)) {
    return false;
  }
  if (
    value.notice !== MEMORY_NOTICE ||
    !Array.isArray(value.results) ||
    typeof value.truncated !== "boolean"
  ) {
    return false;
  }
  return value.results.every((row) =>
    isValidMemoryRecordOutput(row, "content", MEMORY_RECORD_KEYS),
  );
}

function isValidGetProjectOutput(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    !hasOnlyAllowedKeys(value, GET_PROJECT_OUTPUT_KEYS)
  ) {
    return false;
  }
  if (
    value.notice !== MEMORY_NOTICE ||
    typeof value.project !== "string" ||
    !isPlainRecord(value.counts) ||
    !hasOnlyAllowedKeys(value.counts, COUNTS_KEYS) ||
    !isIntInRange(value.counts.active, 0, Number.MAX_SAFE_INTEGER) ||
    !isIntInRange(value.counts.flagged, 0, Number.MAX_SAFE_INTEGER) ||
    !isStringArray(value.writers) ||
    !isStringArray(value.tags) ||
    !Array.isArray(value.memories) ||
    !value.memories.every((row) =>
      isValidMemoryRecordOutput(row, "content", MEMORY_RECORD_KEYS),
    ) ||
    (value.next_cursor !== null && typeof value.next_cursor !== "string")
  ) {
    return false;
  }
  if (value.instructions !== undefined) {
    if (!Array.isArray(value.instructions)) return false;
    for (const item of value.instructions) {
      if (
        !isPlainRecord(item) ||
        !hasOnlyAllowedKeys(item, INSTRUCTION_KEYS) ||
        typeof item.id !== "string" ||
        typeof item.project !== "string" ||
        typeof item.content !== "string" ||
        typeof item.writer !== "string" ||
        typeof item.created !== "string" ||
        !isStatusActiveOrFlagged(item.status) ||
        (item.confirmed_by !== undefined &&
          typeof item.confirmed_by !== "string") ||
        (item.confirmed_at !== undefined &&
          typeof item.confirmed_at !== "string")
      ) {
        return false;
      }
    }
  }
  if (value.handoff !== undefined) {
    const h = value.handoff;
    if (
      !isPlainRecord(h) ||
      !hasOnlyAllowedKeys(h, HANDOFF_KEYS) ||
      typeof h.id !== "string" ||
      typeof h.content !== "string" ||
      typeof h.writer !== "string" ||
      typeof h.created !== "string" ||
      !isStatusActiveOrFlagged(h.status) ||
      (h.git_branch !== undefined && typeof h.git_branch !== "string") ||
      typeof h.other_branch !== "boolean"
    ) {
      return false;
    }
  }
  if (value.brief !== undefined) {
    const b = value.brief;
    if (
      !isPlainRecord(b) ||
      !hasOnlyAllowedKeys(b, BRIEF_KEYS) ||
      typeof b.id !== "string" ||
      typeof b.content !== "string" ||
      typeof b.writer !== "string" ||
      typeof b.created !== "string" ||
      !isStatusActiveOrFlagged(b.status)
    ) {
      return false;
    }
  }
  return true;
}

function isValidListOutput(value: unknown): boolean {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, LIST_OUTPUT_KEYS)) {
    return false;
  }
  if (
    value.notice !== MEMORY_NOTICE ||
    !isStringArray(value.projects) ||
    !Array.isArray(value.items) ||
    !value.items.every((row) =>
      isValidMemoryRecordOutput(row, "preview", LIST_ITEM_KEYS),
    ) ||
    (value.next_cursor !== null && typeof value.next_cursor !== "string")
  ) {
    return false;
  }
  return true;
}

/**
 * Exact zero-dependency validators matching SPEC.md section 7 JSON Schemas
 * (avoids ~150 ms Ajv import & compile cost on cold MCP startup, D-105).
 */
export function validateToolSuccess(name: ToolName, output: unknown): void {
  const valid =
    name === "save_memory"
      ? isValidSaveOutput(output)
      : name === "search_memory"
        ? isValidSearchOutput(output)
        : name === "get_project"
          ? isValidGetProjectOutput(output)
          : isValidListOutput(output);
  if (!valid) throw new ToolError("INTERNAL");
}

export function validateToolInput<K extends ToolName>(
  name: K,
  raw: unknown,
): ToolInputs[K] {
  const source: Record<string, unknown> =
    raw === undefined ? {} : isPlainRecord(raw) ? raw : (() => {
      throw new ToolError("INVALID_INPUT");
    })();

  if (name === "save_memory") {
    if (!hasOnlyAllowedKeys(source, SAVE_INPUT_KEYS)) {
      throw new ToolError("INVALID_INPUT");
    }
    if (typeof source.content !== "string" || source.content.length < 1) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.project !== undefined &&
      (typeof source.project !== "string" || !SLUG_RE.test(source.project))
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.tags !== undefined &&
      !isStringArray(source.tags, {
        maxItems: 10,
        pattern: TAG_RE,
        unique: true,
      })
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.supersedes !== undefined &&
      !isStringArray(source.supersedes, {
        minItems: 1,
        maxItems: 5,
        pattern: ULID_RE,
        unique: true,
      })
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    return { ...source } as unknown as ToolInputs[K];
  }

  if (name === "search_memory") {
    if (!hasOnlyAllowedKeys(source, SEARCH_INPUT_KEYS)) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      typeof source.query !== "string" ||
      source.query.length < 1 ||
      countCodePoints(source.query) > 500
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.project !== undefined &&
      (typeof source.project !== "string" || !SLUG_RE.test(source.project))
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.tags !== undefined &&
      !isStringArray(source.tags, { maxItems: 10, pattern: TAG_RE })
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    const limit = source.limit === undefined ? 10 : source.limit;
    if (!isIntInRange(limit, 1, 50)) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.include_superseded !== undefined &&
      typeof source.include_superseded !== "boolean"
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    return { ...source, limit } as unknown as ToolInputs[K];
  }

  if (name === "get_project") {
    if (!hasOnlyAllowedKeys(source, GET_PROJECT_INPUT_KEYS)) {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.project !== undefined &&
      (typeof source.project !== "string" || !SLUG_RE.test(source.project))
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    const limit = source.limit === undefined ? 50 : source.limit;
    if (!isIntInRange(limit, 1, 200)) {
      throw new ToolError("INVALID_INPUT");
    }
    if (source.cursor !== undefined && typeof source.cursor !== "string") {
      throw new ToolError("INVALID_INPUT");
    }
    if (
      source.include_superseded !== undefined &&
      typeof source.include_superseded !== "boolean"
    ) {
      throw new ToolError("INVALID_INPUT");
    }
    return { ...source, limit } as unknown as ToolInputs[K];
  }

  // list_memories
  if (!hasOnlyAllowedKeys(source, LIST_INPUT_KEYS)) {
    throw new ToolError("INVALID_INPUT");
  }
  if (
    source.project !== undefined &&
    (typeof source.project !== "string" || !SLUG_RE.test(source.project))
  ) {
    throw new ToolError("INVALID_INPUT");
  }
  if (
    source.tags !== undefined &&
    !isStringArray(source.tags, { maxItems: 10, pattern: TAG_RE })
  ) {
    throw new ToolError("INVALID_INPUT");
  }
  if (
    source.writer !== undefined &&
    (typeof source.writer !== "string" || !WRITER_RE.test(source.writer))
  ) {
    throw new ToolError("INVALID_INPUT");
  }
  if (
    source.status !== undefined &&
    !isStatusActiveOrFlagged(source.status)
  ) {
    throw new ToolError("INVALID_INPUT");
  }
  const limit = source.limit === undefined ? 50 : source.limit;
  if (!isIntInRange(limit, 1, 200)) {
    throw new ToolError("INVALID_INPUT");
  }
  if (source.cursor !== undefined && typeof source.cursor !== "string") {
    throw new ToolError("INVALID_INPUT");
  }
  if (
    source.include_superseded !== undefined &&
    typeof source.include_superseded !== "boolean"
  ) {
    throw new ToolError("INVALID_INPUT");
  }
  return { ...source, limit } as unknown as ToolInputs[K];
}
