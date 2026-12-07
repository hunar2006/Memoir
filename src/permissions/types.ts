export const PERMISSIONS_FILE_NAME = "permissions.yaml";
export const PERMISSIONS_VERSION = 1;
export const MAX_PERMISSIONS_FILE_BYTES = 1024 * 1024;

export const RESERVED_CLIENT_IDS: ReadonlySet<string> = new Set([
  "import-chatgpt",
  "import-claude",
  "import-repo",
  "external",
  "user",
]);

export const PERMISSIONS_FAILURE_CODES = {
  FILE_MISSING: "FILE_MISSING",
  FILE_UNREADABLE: "FILE_UNREADABLE",
  FILE_NOT_REGULAR: "FILE_NOT_REGULAR",
  SYMLINK_NOT_ALLOWED: "SYMLINK_NOT_ALLOWED",
  FILE_TOO_LARGE: "FILE_TOO_LARGE",
  INVALID_UTF8: "INVALID_UTF8",
  YAML_SYNTAX_ERROR: "YAML_SYNTAX_ERROR",
  NON_MAPPING_ROOT: "NON_MAPPING_ROOT",
  ALIAS_NOT_ALLOWED: "ALIAS_NOT_ALLOWED",
  ANCHOR_NOT_ALLOWED: "ANCHOR_NOT_ALLOWED",
  EXPLICIT_TAG_NOT_ALLOWED: "EXPLICIT_TAG_NOT_ALLOWED",
  MERGE_KEY_NOT_ALLOWED: "MERGE_KEY_NOT_ALLOWED",
  DUPLICATE_KEY: "DUPLICATE_KEY",
  INVALID_MAPPING_KEY: "INVALID_MAPPING_KEY",
  UNSUPPORTED_YAML_NODE: "UNSUPPORTED_YAML_NODE",
  MISSING_FIELD: "MISSING_FIELD",
  UNKNOWN_KEY: "UNKNOWN_KEY",
  INVALID_VERSION: "INVALID_VERSION",
  INVALID_DEFAULTS: "INVALID_DEFAULTS",
  INVALID_CLIENTS: "INVALID_CLIENTS",
  INVALID_CLIENT_ID: "INVALID_CLIENT_ID",
  RESERVED_CLIENT_ID: "RESERVED_CLIENT_ID",
  INVALID_ENTRY: "INVALID_ENTRY",
  INVALID_BOOLEAN: "INVALID_BOOLEAN",
  INVALID_PROJECTS: "INVALID_PROJECTS",
  INVALID_PROJECT_SLUG: "INVALID_PROJECT_SLUG",
  INVALID_WILDCARD: "INVALID_WILDCARD",
} as const;

export type PermissionsFailureCode =
  (typeof PERMISSIONS_FAILURE_CODES)[keyof typeof PERMISSIONS_FAILURE_CODES];

export type PermissionsField =
  "version" | "defaults" | "clients" | "read" | "write" | "projects" | "write_projects";

export interface PermissionsErrorInfo {
  readonly code: PermissionsFailureCode;
  readonly field?: PermissionsField;
  readonly line?: number;
  readonly column?: number;
}

export interface ClientPermission {
  readonly read: boolean;
  readonly write: boolean;
  /** Read access wildcard, and the write wildcard when no write override is present. */
  readonly wildcard: boolean;
  /** Read access projects, and the write projects when no write override is present. */
  readonly projects: ReadonlySet<string>;
  readonly writeWildcard?: boolean;
  readonly writeProjects?: ReadonlySet<string>;
}

export interface PermissionsPolicy {
  readonly version: typeof PERMISSIONS_VERSION;
  readonly defaults: ClientPermission;
  readonly clients: ReadonlyMap<string, ClientPermission>;
}

export type ParsePermissionsResult =
  | { readonly ok: true; readonly policy: PermissionsPolicy }
  | { readonly ok: false; readonly error: PermissionsErrorInfo };

export type LoadPermissionsResult =
  | {
      readonly ok: true;
      readonly policy: PermissionsPolicy;
      readonly fromCache: boolean;
    }
  | { readonly ok: false; readonly error: PermissionsErrorInfo };

export type ReadScope =
  | { readonly kind: "none" }
  | { readonly kind: "all" }
  | { readonly kind: "projects"; readonly projects: readonly string[] };

export function formatPermissionsLogLine(error: PermissionsErrorInfo): string {
  const parts = [`[memoir] ${PERMISSIONS_FILE_NAME} error code=${error.code}`];
  if (error.field !== undefined) {
    parts.push(`field=${error.field}`);
  }
  if (error.line !== undefined && error.column !== undefined) {
    parts.push(`line=${error.line} col=${error.column}`);
  }
  return `${parts.join(" ")}\n`;
}
