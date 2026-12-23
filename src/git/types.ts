export const GIT_UNAVAILABLE_WARNING = "GIT_UNAVAILABLE" as const;

export const GIT_UNAVAILABLE_STDERR_LINE =
  "Memoir: git is unavailable; history is off until Git is installed.\n" as const;

export const IMPORTER_IDS = [
  "import-chatgpt",
  "import-claude",
  "import-repo",
  "user",
] as const;

export type ImporterId = (typeof IMPORTER_IDS)[number];

export const RESERVED_WRITERS = [
  "import-chatgpt",
  "import-claude",
  "import-repo",
  "external",
  "user",
] as const;

export const GIT_ERROR_CODES = {
  GIT_FAILED: "GIT_FAILED",
  GIT_UNAVAILABLE: "GIT_UNAVAILABLE",
  INVALID_GIT_INPUT: "INVALID_GIT_INPUT",
  INVALID_GIT_PATH: "INVALID_GIT_PATH",
} as const;

export type GitErrorCode =
  (typeof GIT_ERROR_CODES)[keyof typeof GIT_ERROR_CODES];

export const GIT_FAILURE_REASONS = {
  EXEC_FAILED: "EXEC_FAILED",
  TIMEOUT: "TIMEOUT",
  OUTPUT_TOO_LARGE: "OUTPUT_TOO_LARGE",
  NOTHING_TO_COMMIT: "NOTHING_TO_COMMIT",
  REPO_INIT_FAILED: "REPO_INIT_FAILED",
  REPO_MISMATCH: "REPO_MISMATCH",
  STAGE_FAILED: "STAGE_FAILED",
  COMMIT_FAILED: "COMMIT_FAILED",
  STATUS_FAILED: "STATUS_FAILED",
  INVALID_STORE_PATH: "INVALID_STORE_PATH",
  PATH_OUTSIDE_STORE: "PATH_OUTSIDE_STORE",
  PATH_IN_GIT_DIR: "PATH_IN_GIT_DIR",
  NOT_A_FILE: "NOT_A_FILE",
  SYMLINK_NOT_ALLOWED: "SYMLINK_NOT_ALLOWED",
  EMPTY_PATHS: "EMPTY_PATHS",
  INVALID_METADATA: "INVALID_METADATA",
  INVALID_FLAG: "INVALID_FLAG",
  INVALID_COUNT: "INVALID_COUNT",
  UNAVAILABLE: "UNAVAILABLE",
  UNSAFE_REPO_CONFIG: "UNSAFE_REPO_CONFIG",
  REPO_STATE_IN_PROGRESS: "REPO_STATE_IN_PROGRESS",
  INDEX_UNMERGED: "INDEX_UNMERGED",
  INDEX_LOCKED: "INDEX_LOCKED",
  INDEX_CONFLICTING_STAGED: "INDEX_CONFLICTING_STAGED",
  INDEX_SYNC_FAILED: "INDEX_SYNC_FAILED",
  TARGET_CHANGED: "TARGET_CHANGED",
  CONCURRENT_HEAD_CHANGE: "CONCURRENT_HEAD_CHANGE",
  OUTCOME_INDETERMINATE: "OUTCOME_INDETERMINATE",
  TEMP_DIR_FAILED: "TEMP_DIR_FAILED",
} as const;

export type GitFailureReason =
  (typeof GIT_FAILURE_REASONS)[keyof typeof GIT_FAILURE_REASONS];

export interface GitErrorInfo {
  readonly code: GitErrorCode;
  readonly reason?: GitFailureReason;
  readonly exitCode?: number;
  readonly message: string;
}

export function createGitErrorInfo(info: GitErrorInfo): GitErrorInfo {
  return {
    code: info.code,
    ...(info.reason !== undefined ? { reason: info.reason } : {}),
    ...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
    message: info.message,
  };
}

export class GitError extends Error implements GitErrorInfo {
  readonly code: GitErrorCode;
  readonly reason?: GitFailureReason;
  readonly exitCode?: number;

  constructor(info: GitErrorInfo) {
    const normalized = createGitErrorInfo(info);
    super(normalized.message);
    this.name = "GitError";
    this.code = normalized.code;
    if (normalized.reason !== undefined) {
      this.reason = normalized.reason;
    }
    if (normalized.exitCode !== undefined) {
      this.exitCode = normalized.exitCode;
    }
  }
}

export interface GitAuthorIdentity {
  readonly name: string;
  readonly email: string;
}

export interface GitProcessState {
  readonly _brand: "GitProcessState";
}

export interface StoreGitOptions {
  readonly gitExecutable?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly stderr?: (line: string) => void;
  readonly processState?: GitProcessState;
}

export type GitProbeResult =
  { readonly available: true } | { readonly available: false };

export type GitEnsureRepoResult =
  | { readonly status: "ready"; readonly initialized: boolean }
  | { readonly status: "unavailable" }
  | { readonly status: "failed"; readonly error: GitError };

export type GitCommitResult =
  | {
      readonly status: "committed";
      readonly commit: string;
      readonly indexSyncError?: GitError;
    }
  | {
      readonly status: "unavailable";
      readonly warning?: typeof GIT_UNAVAILABLE_WARNING;
    }
  | { readonly status: "failed"; readonly error: GitError };

export interface GitCatchupCommit {
  readonly writer: string;
  readonly count: number;
  readonly commit: string;
  readonly indexSyncError?: GitError;
}

export type GitCatchupResult =
  | {
      readonly status: "committed";
      readonly commits: readonly GitCatchupCommit[];
    }
  | { readonly status: "unavailable" }
  | {
      readonly status: "failed";
      readonly error: GitError;
      readonly commits: readonly GitCatchupCommit[];
    };

export interface GitReconciliationFacts {
  readonly hasHead: boolean;
  readonly untracked: readonly string[];
  readonly modifiedSinceCommit: readonly string[];
  readonly deletedSinceCommit: readonly string[];
}

export type GitReconciliationResult =
  | { readonly status: "ok"; readonly facts: GitReconciliationFacts }
  | { readonly status: "unavailable" }
  | { readonly status: "failed"; readonly error: GitError };

export type SaveMemoryStatus = "active" | "flagged";

export interface SaveCommitInput {
  /** The user decided this on the page, so the commit is theirs, not the writer's. */
  readonly userDecision?: "fine" | "rule";
  readonly filePath: string;
  readonly writer: string;
  readonly id: string;
  readonly project: string;
  readonly status: SaveMemoryStatus;
  readonly flags?: readonly string[];
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface HoldCommitInput {
  readonly filePath: string;
  readonly writer: string;
  readonly id: string;
  readonly project: string;
  readonly flags?: readonly string[];
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface ImportCounts {
  readonly active: number;
  readonly flagged: number;
  readonly review: number;
  readonly refused: number;
}

export interface ImportCommitInput {
  readonly userKind?: "note" | "rule" | "brief" | "handoff";
  readonly filePaths: readonly string[];
  readonly importerId: ImporterId;
  readonly project: string;
  readonly counts: ImportCounts;
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface AdoptCommitInput {
  readonly filePath: string;
  readonly id: string;
  readonly project: string;
  readonly status: SaveMemoryStatus;
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface CatchupEntry {
  readonly filePath: string;
  readonly writer: string;
}

export interface CatchupCommitInput {
  readonly entries: readonly CatchupEntry[];
  readonly beforeCommit?: (writer: string) => void | Promise<void>;
}

/** `memoir reject` (review/) or `memoir delete` (projects/): the file is already gone. */
export interface RemoveCommitInput {
  readonly kind: "reject" | "delete";
  readonly removedPaths: readonly string[];
  /** Versions the note replaced that are removed with it. */
  readonly older?: readonly string[];
  readonly id: string;
  readonly project: string;
  readonly beforeCommit?: () => void | Promise<void>;
}

export interface ApproveCommitInput {
  readonly filePath: string;
  readonly removedReviewPath?: string;
  readonly id: string;
  readonly project: string;
  readonly beforeCommit?: () => void | Promise<void>;
}
