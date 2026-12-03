import {
  INDEX_ERROR_CODES,
  isIndexError,
  type IndexErrorCode,
} from "../index/index.js";
import {
  STORE_FILE_ERROR_CODES,
  StoreFileError,
} from "../store/index.js";
import {
  LOCK_LOST_CODE,
  LOCK_TIMEOUT_CODE,
  LockLostError,
  LockTimeoutError,
} from "../store/lock.js";

export const TOOL_ERROR_CODES = {
  INVALID_INPUT: "INVALID_INPUT",
  CLIENT_UNIDENTIFIED: "CLIENT_UNIDENTIFIED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  NOT_FOUND: "NOT_FOUND",
  CONTENT_TOO_LARGE: "CONTENT_TOO_LARGE",
  SECRET_DETECTED: "SECRET_DETECTED",
  STORE_UNAVAILABLE: "STORE_UNAVAILABLE",
  LOCK_TIMEOUT: "LOCK_TIMEOUT",
  GIT_FAILED: "GIT_FAILED",
  INDEX_FAILED: "INDEX_FAILED",
  INTERNAL: "INTERNAL",
} as const;

export type ToolErrorCode =
  (typeof TOOL_ERROR_CODES)[keyof typeof TOOL_ERROR_CODES];

export const TOOL_WARNING_CODES = {
  INDEX_STALE: "INDEX_STALE",
  GIT_UNAVAILABLE: "GIT_UNAVAILABLE",
  DUPLICATE: "DUPLICATE",
} as const;

export type ToolWarningCode =
  (typeof TOOL_WARNING_CODES)[keyof typeof TOOL_WARNING_CODES];

export const FIXED_ERROR_MESSAGES: Readonly<Record<ToolErrorCode, string>> = {
  INVALID_INPUT: "Invalid tool arguments.",
  CLIENT_UNIDENTIFIED:
    "Client identity is missing, invalid, or reserved. Set the MEMOIR_CLIENT environment variable to a valid client id.",
  PERMISSION_DENIED: "Permission denied.",
  NOT_FOUND: "Project not found.",
  CONTENT_TOO_LARGE:
    "Memory content exceeds the maximum length of 8,000 characters.",
  SECRET_DETECTED: "Memory save refused because a secret was detected.",
  STORE_UNAVAILABLE:
    "Memory store is unavailable. Ensure MEMOIR_HOME or the default store folder exists and is writable.",
  LOCK_TIMEOUT: "Timed out waiting for the store write lock.",
  GIT_FAILED: "Git commit failed; memory was not saved.",
  INDEX_FAILED: "Memory index is unavailable and could not be rebuilt.",
  INTERNAL: "An internal error occurred.",
};

export const INVALID_DEVICE_PROJECT_MESSAGE =
  "Project slug cannot be a reserved Windows device name.";

export const INVALID_CURSOR_MESSAGE = "Invalid pagination cursor.";
export const INVALID_QUERY_MESSAGE = "Invalid search query.";

export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(code: ToolErrorCode, message?: string) {
    super(message ?? FIXED_ERROR_MESSAGES[code]);
    this.name = "ToolError";
    this.code = code;
  }
}

export interface ToolTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface ToolErrorStructuredContent extends Record<string, unknown> {
  readonly error: {
    readonly code: ToolErrorCode;
    readonly message: string;
  };
}

export interface ToolCallResponse {
  [key: string]: unknown;
  readonly content: ToolTextContent[];
  readonly structuredContent: Record<string, unknown>;
  readonly isError?: true;
}

export function toToolSuccessResult(
  text: string,
  structuredContent: Record<string, unknown>,
): ToolCallResponse {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

export function toToolErrorResult(error: ToolError): ToolCallResponse {
  const structuredContent: ToolErrorStructuredContent = {
    error: {
      code: error.code,
      message: error.message,
    },
  };
  return {
    isError: true,
    content: [{ type: "text", text: error.message }],
    structuredContent,
  };
}

const STORE_UNAVAILABLE_OS_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "EROFS",
]);

export function extractErrorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

export function isStoreUnavailableOsError(error: unknown): boolean {
  const osCode = extractErrorCode(error);
  return osCode !== undefined && STORE_UNAVAILABLE_OS_CODES.has(osCode);
}

export function isLockTimeoutError(error: unknown): boolean {
  return (
    error instanceof LockTimeoutError ||
    extractErrorCode(error) === LOCK_TIMEOUT_CODE
  );
}

export function isLockLostError(error: unknown): boolean {
  return (
    error instanceof LockLostError || extractErrorCode(error) === LOCK_LOST_CODE
  );
}

export function mapIndexErrorCode(code: IndexErrorCode): ToolError {
  switch (code) {
    case INDEX_ERROR_CODES.INVALID_QUERY:
      return new ToolError(
        TOOL_ERROR_CODES.INVALID_INPUT,
        INVALID_QUERY_MESSAGE,
      );
    case INDEX_ERROR_CODES.INVALID_CURSOR:
      return new ToolError(
        TOOL_ERROR_CODES.INVALID_INPUT,
        INVALID_CURSOR_MESSAGE,
      );
    case INDEX_ERROR_CODES.INVALID_FILTER:
      return new ToolError(TOOL_ERROR_CODES.INVALID_INPUT);
    case INDEX_ERROR_CODES.INDEX_FAILED:
      return new ToolError(TOOL_ERROR_CODES.INDEX_FAILED);
    case INDEX_ERROR_CODES.INDEX_CLOSED:
    case INDEX_ERROR_CODES.DUPLICATE_ID:
    case INDEX_ERROR_CODES.INVALID_RECORD:
      return new ToolError(TOOL_ERROR_CODES.INTERNAL);
  }
}

export function mapIndexError(error: unknown): ToolError {
  if (error instanceof ToolError) {
    return error;
  }
  if (isIndexError(error)) {
    return mapIndexErrorCode(error.code);
  }
  return new ToolError(TOOL_ERROR_CODES.INTERNAL);
}

export function mapSavePreWriteError(error: unknown): ToolError {
  if (error instanceof ToolError) {
    return error;
  }
  if (isLockTimeoutError(error)) {
    return new ToolError(TOOL_ERROR_CODES.LOCK_TIMEOUT);
  }
  if (isLockLostError(error)) {
    return new ToolError(TOOL_ERROR_CODES.INTERNAL);
  }
  if (error instanceof StoreFileError) {
    if (error.code === STORE_FILE_ERROR_CODES.STORE_NOT_WRITABLE) {
      return new ToolError(TOOL_ERROR_CODES.STORE_UNAVAILABLE);
    }
    return new ToolError(TOOL_ERROR_CODES.INTERNAL);
  }
  if (isStoreUnavailableOsError(error)) {
    return new ToolError(TOOL_ERROR_CODES.STORE_UNAVAILABLE);
  }
  return new ToolError(TOOL_ERROR_CODES.INTERNAL);
}
