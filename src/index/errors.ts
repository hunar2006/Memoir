export const INDEX_ERROR_CODES = {
  INDEX_FAILED: "INDEX_FAILED",
  INVALID_QUERY: "INVALID_QUERY",
  INVALID_CURSOR: "INVALID_CURSOR",
  INVALID_FILTER: "INVALID_FILTER",
  INVALID_RECORD: "INVALID_RECORD",
  DUPLICATE_ID: "DUPLICATE_ID",
  INDEX_CLOSED: "INDEX_CLOSED",
} as const;

export type IndexErrorCode =
  (typeof INDEX_ERROR_CODES)[keyof typeof INDEX_ERROR_CODES];

const DEFAULT_INDEX_ERROR_MESSAGES: Readonly<Record<IndexErrorCode, string>> = {
  INDEX_FAILED: "Memory index operation failed",
  INVALID_QUERY: "Search query must be a string",
  INVALID_CURSOR: "Invalid pagination cursor",
  INVALID_FILTER: "Invalid index filter or limit",
  INVALID_RECORD: "Invalid memory record for indexing",
  DUPLICATE_ID: "Memory id already exists in another project",
  INDEX_CLOSED: "Memory index is closed",
};

export class IndexError extends Error {
  readonly code: IndexErrorCode;
  readonly reason?: "SAFETY_UNCALIBRATED";

  constructor(
    code: IndexErrorCode,
    message?: string,
    reason?: "SAFETY_UNCALIBRATED",
  ) {
    super(message ?? DEFAULT_INDEX_ERROR_MESSAGES[code]);
    this.name = "IndexError";
    this.code = code;
    this.reason = reason;
  }
}

export function isIndexError(value: unknown): value is IndexError {
  return value instanceof IndexError;
}
