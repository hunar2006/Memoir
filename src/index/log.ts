import type { MemoryField, MemoryRejectionCode } from "../store/index.js";
import type { IndexLogger } from "./types.js";

export const INDEX_SKIP_REASON_CODES = {
  CONTENT_TOO_LARGE: "CONTENT_TOO_LARGE",
  SECRET_DETECTED: "SECRET_DETECTED",
  REVIEW_REQUIRED: "REVIEW_REQUIRED",
  FILE_CHANGED: "FILE_CHANGED",
  ADOPTION_FAILED: "ADOPTION_FAILED",
  ADOPTION_UNSUPPORTED: "ADOPTION_UNSUPPORTED",
  ID_PATH_MISMATCH: "ID_PATH_MISMATCH",
  PROJECT_PATH_MISMATCH: "PROJECT_PATH_MISMATCH",
  DUPLICATE_ID: "DUPLICATE_ID",
  INVALID_UTF8: "INVALID_UTF8",
  SYMLINK_SKIPPED: "SYMLINK_SKIPPED",
  NOT_A_FILE: "NOT_A_FILE",
  NOT_A_DIRECTORY: "NOT_A_DIRECTORY",
  FILE_READ_FAILED: "FILE_READ_FAILED",
} as const;

export type IndexSkipReasonCode =
  | MemoryRejectionCode
  | (typeof INDEX_SKIP_REASON_CODES)[keyof typeof INDEX_SKIP_REASON_CODES];

export interface SkipLogDetails {
  readonly code: IndexSkipReasonCode;
  readonly field?: MemoryField;
  readonly line?: number;
  readonly column?: number;
  readonly labels?: readonly string[];
}

const MAX_LOG_PATH_LENGTH = 256;
const NON_PRINTABLE_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

export function defaultIndexLogger(line: string): void {
  process.stderr.write(`${line}\n`);
}

export function sanitizeLogPath(relativePath: string): string {
  const pieces: string[] = [];
  let length = 0;
  for (const ch of relativePath) {
    const normalized = ch === "\\" ? "/" : ch;
    const codePoint = normalized.codePointAt(0)!;
    const piece =
      codePoint < 0x20 ||
      codePoint === 0x7f ||
      NON_PRINTABLE_OR_FORMAT.test(normalized)
        ? `\\u{${codePoint.toString(16).toUpperCase().padStart(4, "0")}}`
        : normalized;
    if (length + piece.length > MAX_LOG_PATH_LENGTH) {
      while (pieces.length > 0 && length > MAX_LOG_PATH_LENGTH - 3) {
        const dropped = pieces.pop()!;
        length -= dropped.length;
      }
      return `${pieces.join("")}...`;
    }
    pieces.push(piece);
    length += piece.length;
  }
  return pieces.join("");
}

export function formatSkipLogLine(
  relativePath: string,
  details: SkipLogDetails,
): string {
  const safePath = sanitizeLogPath(relativePath);
  const parts = [
    "[memoir:index]",
    "skipped",
    `path=${safePath}`,
    `reason=${details.code}`,
  ];
  if (details.field !== undefined) {
    parts.push(`field=${details.field}`);
  }
  if (details.line !== undefined) {
    parts.push(`line=${details.line}`);
  }
  if (details.column !== undefined) {
    parts.push(`column=${details.column}`);
  }
  if (details.labels?.length) {
    parts.push(`labels=${details.labels.join(",")}`);
  }
  return parts.join(" ");
}

export function emitSkipLog(
  logger: IndexLogger,
  relativePath: string,
  details: SkipLogDetails,
): void {
  logger(formatSkipLogLine(relativePath, details));
}
