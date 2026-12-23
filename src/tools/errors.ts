import { isIndexError } from "../index/index.js";
import { StoreFileError } from "../store/index.js";

const messages = {
  INVALID_INPUT: "Invalid tool arguments.",
  CLIENT_UNIDENTIFIED: "Set MEMOIR_CLIENT to a valid, non-reserved client id.",
  PERMISSION_DENIED:
    "Permission denied. Check permissions.yaml or run memoir init.",
  NOT_FOUND: "Project not found.",
  CONTENT_TOO_LARGE: "Memory content exceeds 8,000 Unicode code points.",
  SECRET_DETECTED: "Memory contains a potential secret.",
  STORE_UNAVAILABLE:
    "The memory store must exist and be writable. Check MEMOIR_HOME.",
  LOCK_TIMEOUT: "Timed out waiting for the store write lock.",
  GIT_FAILED: "Git commit failed.",
  INDEX_FAILED: "The memory index is unavailable. Try memoir reindex.",
  INTERNAL: "An internal error occurred.",
};

type ToolErrorCode = keyof typeof messages;

// D-128: the first line of a failed save_memory reply. Never quotes the refused content.
export const saveFailureReceipts: Record<ToolErrorCode, string> = {
  INVALID_INPUT: "Not saved: the arguments were not valid",
  CLIENT_UNIDENTIFIED: "Not saved: this app is not identified",
  PERMISSION_DENIED: "Not saved: this app may not write there",
  NOT_FOUND: "Not saved: project not found",
  CONTENT_TOO_LARGE: "Not saved: the note is too long",
  SECRET_DETECTED: "Not saved: this looks like a secret",
  STORE_UNAVAILABLE: "Not saved: the memory store is unavailable",
  LOCK_TIMEOUT: "Not saved: another app was saving, try again in a minute",
  GIT_FAILED: "Not saved: the git commit failed",
  INDEX_FAILED: "Not saved: the index is unavailable",
  INTERNAL: "Save may not have completed: an internal error occurred",
};

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly secretLabels?: readonly string[];

  readonly detail?: string;

  /** `detail` replaces the fixed message when the fix depends on the case. */
  constructor(
    code: ToolErrorCode,
    secretLabels?: readonly string[],
    detail?: string,
  ) {
    super(detail ?? failureMessage(code, secretLabels));
    this.code = code;
    this.secretLabels = secretLabels;
    this.detail = detail;
  }
}

export class UnknownCommitOutcome extends ToolError {
  constructor() {
    super("GIT_FAILED");
  }
}

function failureMessage(code: ToolErrorCode, secretLabels?: readonly string[]) {
  return code === "SECRET_DETECTED" && secretLabels?.length
    ? `${messages[code]} ${secretLabels.join(", ")}`
    : messages[code];
}

export function toolFailure(
  code: ToolErrorCode,
  secretLabels?: readonly string[],
  detail?: string,
  receipt?: string,
) {
  const message = detail ?? failureMessage(code, secretLabels);
  if (code !== "SECRET_DETECTED") process.stderr.write(`[memoir] ${code}\n`);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: receipt ? `${receipt}\n${message}` : message,
      },
    ],
    structuredContent: { error: { code, message } },
  };
}

export function toolSuccess(
  text: string,
  structuredContent: Record<string, unknown>,
) {
  return { content: [{ type: "text" as const, text }], structuredContent };
}

// D-125: an empty success given only because the app may read nothing. The answer is
// unchanged, but dispatch does not count it as contact.
const noAccess = new WeakSet<object>();
export function noAccessSuccess<T extends object>(result: T): T {
  noAccess.add(result);
  return result;
}
export const isNoAccess = (result: object): boolean => noAccess.has(result);

export function errorCode(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
}

export function storeUnavailable(error: unknown): boolean {
  const code =
    error instanceof StoreFileError ? error.osCode : errorCode(error);
  return (
    code !== undefined &&
    ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EROFS"].includes(code)
  );
}

const CLI_HINTS: Readonly<Record<string, string>> = {
  STORE_UNAVAILABLE:
    "no Memoir store here yet, or it can't be opened. Run memoir setup first.",
  LOCK_TIMEOUT:
    "another app is saving, or one closed during a save. Wait a minute and try again.",
};

/** What a command prints for an error: its code, then the next step when there is one. */
export function cliFailure(error: unknown): string {
  const code = errorCode(error) ?? "INTERNAL";
  return CLI_HINTS[code] ? `${code}: ${CLI_HINTS[code]}` : code;
}

export function failureCode(error: unknown): ToolErrorCode {
  if (error instanceof ToolError) return error.code;
  if (isIndexError(error)) {
    switch (error.code) {
      case "INVALID_QUERY":
      case "INVALID_CURSOR":
      case "INVALID_FILTER":
        return "INVALID_INPUT";
      case "INDEX_FAILED":
        return "INDEX_FAILED";
    }
  }
  return "INTERNAL";
}
