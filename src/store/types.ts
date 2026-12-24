import type { ErrorCode as YamlErrorCode } from "yaml";

export const MEMORY_STATUSES = ["active", "flagged", "review"] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_FIELDS = [
  "id",
  "project",
  "tags",
  "writer",
  "created",
  "status",
  "flags",
  "body",
] as const;

export type MemoryField = (typeof MEMORY_FIELDS)[number];

export const MEMORY_REJECTION_CODES = {
  MISSING_FRONTMATTER_START: "MISSING_FRONTMATTER_START",
  MISSING_FRONTMATTER_END: "MISSING_FRONTMATTER_END",
  YAML_ERROR: "YAML_ERROR",
  YAML_CONVERSION_FAILED: "YAML_CONVERSION_FAILED",
  NON_MAPPING_ROOT: "NON_MAPPING_ROOT",
  ALIAS_NOT_ALLOWED: "ALIAS_NOT_ALLOWED",
  ANCHOR_NOT_ALLOWED: "ANCHOR_NOT_ALLOWED",
  EXPLICIT_TAG_NOT_ALLOWED: "EXPLICIT_TAG_NOT_ALLOWED",
  INVALID_MAPPING_KEY: "INVALID_MAPPING_KEY",
  MERGE_KEY_NOT_ALLOWED: "MERGE_KEY_NOT_ALLOWED",
  DUPLICATE_KEY: "DUPLICATE_KEY",
  UNSUPPORTED_YAML_NODE: "UNSUPPORTED_YAML_NODE",
  MISSING_FIELD: "MISSING_FIELD",
  INVALID_ID: "INVALID_ID",
  INVALID_PROJECT: "INVALID_PROJECT",
  RESERVED_PROJECT: "RESERVED_PROJECT",
  INVALID_TAGS: "INVALID_TAGS",
  TOO_MANY_TAGS: "TOO_MANY_TAGS",
  INVALID_WRITER: "INVALID_WRITER",
  INVALID_CREATED: "INVALID_CREATED",
  INVALID_STATUS: "INVALID_STATUS",
  INVALID_FLAGS: "INVALID_FLAGS",
  FLAGS_NOT_ALLOWED: "FLAGS_NOT_ALLOWED",
  INVALID_BODY: "INVALID_BODY",
} as const;

export type StoreRejectionCode =
  (typeof MEMORY_REJECTION_CODES)[keyof typeof MEMORY_REJECTION_CODES];

export type MemoryRejectionCode = StoreRejectionCode | YamlErrorCode;

export interface MemoryRejection {
  readonly code: MemoryRejectionCode;
  readonly field?: MemoryField;
  readonly line?: number;
  readonly column?: number;
  readonly message: string;
}

export function createMemoryRejection(
  rejection: MemoryRejection,
): MemoryRejection {
  return {
    code: rejection.code,
    ...(rejection.field !== undefined ? { field: rejection.field } : {}),
    ...(rejection.line !== undefined ? { line: rejection.line } : {}),
    ...(rejection.column !== undefined ? { column: rejection.column } : {}),
    message: rejection.message,
  };
}

export interface MemoryFrontmatter {
  id: string;
  project: string;
  tags: string[];
  writer: string;
  created: string;
  status: MemoryStatus;
  flags?: string[];
  /** D-78: ids of older notes in the same project this note replaces. */
  supersedes?: string[];
  /** D-79: the project folder's git state when the note was saved. */
  git_branch?: string;
  git_commit?: string;
  /** The T3 Code thread the note was saved from (D-132). */
  t3_thread?: string;
  /** D-85: user confirmation for an instruction written by a tool. */
  confirmed_by?: string;
  confirmed_at?: string;
  /** A user dismissed the warning on this version. Never changes scanner tiers. */
  reviewed_sha256?: string;
}

export interface MemoryFile extends MemoryFrontmatter {
  body: string;
}

export type ParseMemoryResult =
  { ok: true; memory: MemoryFile } | { ok: false; error: MemoryRejection };

export const STORE_FILE_ERROR_CODES = {
  FILE_NOT_FOUND: "FILE_NOT_FOUND",
  FILE_READ_FAILED: "FILE_READ_FAILED",
  FILE_WRITE_FAILED: "FILE_WRITE_FAILED",
  STAGING_FILE_EXISTS: "STAGING_FILE_EXISTS",
  STORE_NOT_WRITABLE: "STORE_NOT_WRITABLE",
} as const;

export type StoreFileErrorCode =
  (typeof STORE_FILE_ERROR_CODES)[keyof typeof STORE_FILE_ERROR_CODES];

export interface StoreFileErrorInfo {
  readonly code: StoreFileErrorCode;
  readonly osCode?: string;
  readonly message: string;
}

export function createStoreFileErrorInfo(
  info: StoreFileErrorInfo,
): StoreFileErrorInfo {
  return {
    code: info.code,
    ...(info.osCode !== undefined ? { osCode: info.osCode } : {}),
    message: info.message,
  };
}

export class StoreFileError extends Error implements StoreFileErrorInfo {
  readonly code: StoreFileErrorCode;
  readonly osCode?: string;

  constructor(info: StoreFileErrorInfo) {
    const normalized = createStoreFileErrorInfo(info);
    super(normalized.message);
    this.name = "StoreFileError";
    this.code = normalized.code;
    if (normalized.osCode !== undefined) {
      this.osCode = normalized.osCode;
    }
  }
}

export class MemoryFormatError extends Error implements MemoryRejection {
  readonly code: MemoryRejectionCode;
  readonly field?: MemoryField;
  readonly line?: number;
  readonly column?: number;
  readonly rejection: MemoryRejection;

  constructor(rejection: MemoryRejection) {
    const normalized = createMemoryRejection(rejection);
    super(normalized.message);
    this.name = "MemoryFormatError";
    this.code = normalized.code;
    if (normalized.field !== undefined) {
      this.field = normalized.field;
    }
    if (normalized.line !== undefined) {
      this.line = normalized.line;
    }
    if (normalized.column !== undefined) {
      this.column = normalized.column;
    }
    this.rejection = normalized;
  }
}
