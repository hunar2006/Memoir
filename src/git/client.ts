import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  formatAdoptCommitMessage,
  INIT_COMMIT_MESSAGE,
  formatApproveCommitMessage,
  formatAuthorIdentity,
  formatCatchupCommitMessage,
  formatDeleteCommitMessage,
  formatHoldCommitMessage,
  formatImportCommitMessage,
  formatRejectCommitMessage,
  formatSaveCommitMessage,
} from "./messages.js";
import {
  DEFAULT_GIT_EXECUTABLE,
  DEFAULT_GIT_MAX_BUFFER_BYTES,
  DEFAULT_GIT_TIMEOUT_MS,
  runHermeticGit,
  validateGitExecutable,
  validatePositiveLimit,
  withTempWorkspace,
  type HermeticGitRunResult,
  type TempGitWorkspace,
} from "./runner.js";
import {
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GIT_UNAVAILABLE_STDERR_LINE,
  GIT_UNAVAILABLE_WARNING,
  GitError,
  type AdoptCommitInput,
  type ApproveCommitInput,
  type CatchupCommitInput,
  type GitAuthorIdentity,
  type GitCatchupCommit,
  type GitCatchupResult,
  type GitCommitResult,
  type GitEnsureRepoResult,
  type GitFailureReason,
  type GitProbeResult,
  type GitProcessState,
  type GitReconciliationResult,
  type HoldCommitInput,
  type ImportCommitInput,
  type RemoveCommitInput,
  type SaveCommitInput,
  type StoreGitOptions,
} from "./types.js";
import {
  assertStoreDirectoryExists,
  assertValidImportCounts,
  assertValidImporterId,
  assertValidMemoryId,
  assertValidProject,
  assertValidSaveStatus,
  assertValidWriter,
  extractOsCode,
  hasControlCharacters,
  inspectStoreFilePath,
  isPathInsideRoot,
  resolveStoreFilePath,
  type ResolvedStorePath,
} from "./validate.js";

const COMMIT_OID_PATTERN = /^[0-9a-f]{40,64}$/;
const STAGE_HEADER_PATTERN = /^([0-7]{6}) ([0-9a-f]{40,64}) ([0-3])$/;
const LS_TREE_HEADER_PATTERN =
  /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})$/;
const SHORTSTAT_FILES_PATTERN = /^\s*(\d+)\s+files?\s+changed\b/;

const EMPTY_TREE_OID_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_OID_SHA256 =
  "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

const REGULAR_FILE_MODE = "100644";
const MAX_ARGV_PATH_CHARS = 8_000;
const CASE_INSENSITIVE_FS =
  process.platform === "win32" || process.platform === "darwin";

const IN_PROGRESS_GIT_MARKERS: readonly string[] = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
];

const INTERNAL_STORE_ROOT_EXCLUSIONS: ReadonlySet<string> = new Set([
  ".git",
  ".index",
  ".write.lock",
  ".lock",
  ".journal",
  ".daemon",
  ".semantic",
]);

const GIT_METADATA_SUBDIRS: readonly string[] = [
  "objects",
  path.join("objects", "info"),
  path.join("objects", "pack"),
  "refs",
  path.join("refs", "heads"),
  "reftable",
  "info",
  "hooks",
];

const GIT_METADATA_FILES: readonly string[] = [
  "config",
  "HEAD",
  "index",
  "packed-refs",
  "config.worktree",
];

const BENIGN_TRIVIAL_CORE_KEYS: ReadonlySet<string> = new Set([
  "repositoryformatversion",
  "filemode",
  "bare",
  "logallrefupdates",
  "symlinks",
  "ignorecase",
  "precomposeunicode",
  "hidedotfiles",
  "autocrlf",
  "safecrlf",
  "eol",
  "longpaths",
]);

type GitObjectFormat = "sha1" | "sha256";

type HeadState =
  | {
      readonly kind: "symbolic";
      readonly refName: string;
      readonly headOid: string | null;
    }
  | {
      readonly kind: "detached";
      readonly headOid: string;
    };

type InternalProbeOutcome =
  | { readonly state: "available" }
  | { readonly state: "unavailable" }
  | { readonly state: "failed"; readonly error: GitError };

interface InternalProcessGitState extends GitProcessState {
  availabilityPromise: Promise<InternalProbeOutcome> | null;
  unavailableWarningEmitted: boolean;
}

interface TreeOrIndexEntry {
  readonly mode: string;
  readonly oid: string;
}

interface FullTreeEntry extends TreeOrIndexEntry {
  readonly type: "blob" | "tree" | "commit";
}

interface TargetFileSnapshot {
  readonly resolved: ResolvedStorePath;
  readonly mode: string;
  readonly expectedBlobOid: string;
}

type EnsureRepoInternalResult =
  | {
      readonly status: "ready";
      readonly initialized: boolean;
      readonly objectFormat: GitObjectFormat;
      readonly ignoreCase: boolean;
      readonly dynamicConfigOverrides: readonly string[];
    }
  | { readonly status: "unavailable" }
  | { readonly status: "failed"; readonly error: GitError };

export function createGitProcessState(): GitProcessState {
  const state: InternalProcessGitState = {
    _brand: "GitProcessState",
    availabilityPromise: null,
    unavailableWarningEmitted: false,
  };
  return state;
}

const defaultProcessGitState =
  createGitProcessState() as InternalProcessGitState;

export function resetProcessGitState(): void {
  defaultProcessGitState.availabilityPromise = null;
  defaultProcessGitState.unavailableWarningEmitted = false;
}

function normalizePathEqual(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (CASE_INSENSITIVE_FS) {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}

function sortLex(values: string[]): string[] {
  return values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function computeGitBlobOid(
  content: Buffer,
  objectFormat: GitObjectFormat,
): string {
  const hash = crypto.createHash(objectFormat);
  hash.update(`blob ${content.byteLength}\0`);
  hash.update(content);
  return hash.digest("hex");
}

function zeroOidForFormat(objectFormat: GitObjectFormat): string {
  return "0".repeat(objectFormat === "sha256" ? 64 : 40);
}

function emptyTreeOidForFormat(objectFormat: GitObjectFormat): string {
  return objectFormat === "sha256"
    ? EMPTY_TREE_OID_SHA256
    : EMPTY_TREE_OID_SHA1;
}

function entriesEqual(
  a: TreeOrIndexEntry | undefined,
  b: TreeOrIndexEntry | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return a.mode === b.mode && a.oid === b.oid;
}

function headStatesEqual(a: HeadState, b: HeadState): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "symbolic" && b.kind === "symbolic") {
    return a.refName === b.refName && a.headOid === b.headOid;
  }
  return a.headOid === b.headOid;
}

function gitFailed(reason: GitFailureReason, message: string): GitError {
  return new GitError({ code: GIT_ERROR_CODES.GIT_FAILED, reason, message });
}

function commitFailed(
  reason: GitFailureReason,
  message: string,
): GitCommitResult {
  return { status: "failed", error: gitFailed(reason, message) };
}

function makeIndexSyncError(): GitError {
  return gitFailed(
    GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
    "Git commit succeeded, but the real git index could not be synchronized",
  );
}

function parseStagedEntries(stdout: string):
  | {
      readonly ok: true;
      readonly entries: Map<string, TreeOrIndexEntry>;
      readonly hasUnmerged: boolean;
    }
  | { readonly ok: false } {
  const entries = new Map<string, TreeOrIndexEntry>();
  let hasUnmerged = false;
  if (stdout.length === 0) {
    return { ok: true, entries, hasUnmerged };
  }
  for (const record of stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0 || tabIdx === record.length - 1) {
      return { ok: false };
    }
    const header = record.slice(0, tabIdx);
    const filePath = record.slice(tabIdx + 1);
    const match = STAGE_HEADER_PATTERN.exec(header);
    if (!match) {
      return { ok: false };
    }
    const mode = match[1]!;
    const oid = match[2]!;
    const stage = match[3]!;
    if (stage === "0") {
      entries.set(filePath, { mode, oid });
    } else {
      hasUnmerged = true;
    }
  }
  return { ok: true, entries, hasUnmerged };
}

function parseLsTreeEntries(stdout: string):
  | {
      readonly ok: true;
      readonly entries: Map<string, FullTreeEntry>;
    }
  | { readonly ok: false } {
  const entries = new Map<string, FullTreeEntry>();
  if (stdout.length === 0) {
    return { ok: true, entries };
  }
  for (const record of stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0 || tabIdx === record.length - 1) {
      return { ok: false };
    }
    const header = record.slice(0, tabIdx);
    const filePath = record.slice(tabIdx + 1);
    const match = LS_TREE_HEADER_PATTERN.exec(header);
    if (!match) {
      return { ok: false };
    }
    const mode = match[1]!;
    const type = match[2] as "blob" | "tree" | "commit";
    const oid = match[3]!;
    entries.set(filePath, { mode, type, oid });
  }
  return { ok: true, entries };
}

function collectStrictAncestors(paths: readonly string[]): string[] {
  const ancestors = new Set<string>();
  for (const repoPath of paths) {
    const parts = repoPath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      ancestors.add(parts.slice(0, i).join("/"));
    }
  }
  return sortLex([...ancestors]);
}

function parseShortstatChangedFiles(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const match = SHORTSTAT_FILES_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

const RETRYABLE_FS_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EBUSY",
  "EACCES",
]);
const FS_RETRY_DELAYS_MS: readonly number[] = [
  20, 40, 60, 80, 120, 160, 200, 250,
];

async function renameWithRetry(
  fromPath: string,
  toPath: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(fromPath, toPath);
      return;
    } catch (error) {
      const code = extractOsCode(error);
      const delay = FS_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        code === undefined ||
        !RETRYABLE_FS_CODES.has(code)
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function copyFileWithRetry(
  fromPath: string,
  toPath: string,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.copyFile(fromPath, toPath);
      return;
    } catch (error) {
      const code = extractOsCode(error);
      const delay = FS_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        code === undefined ||
        !RETRYABLE_FS_CODES.has(code)
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function removeFileWithRetry(targetPath: string): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rm(targetPath, { force: true });
      return true;
    } catch (error) {
      const code = extractOsCode(error);
      if (code === "ENOENT") {
        return true;
      }
      const delay = FS_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        code === undefined ||
        !RETRYABLE_FS_CODES.has(code)
      ) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function chunkPathsForCommand(
  paths: readonly string[],
  maxArgChars: number,
  maxItems: number,
  estimatedLineOverheadBytes: number,
  maxStdoutBytes: number,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentArgChars = 0;
  let currentStdoutBytes = 0;

  for (const filePath of paths) {
    const argCost = filePath.length + 4;
    const outCost =
      Buffer.byteLength(filePath, "utf8") + estimatedLineOverheadBytes;

    if (
      current.length > 0 &&
      (current.length >= maxItems ||
        currentArgChars + argCost > maxArgChars ||
        currentStdoutBytes + outCost > maxStdoutBytes)
    ) {
      chunks.push(current);
      current = [];
      currentArgChars = 0;
      currentStdoutBytes = 0;
    }

    current.push(filePath);
    currentArgChars += argCost;
    currentStdoutBytes += outCost;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

async function pathExistsOnDisk(
  targetPath: string,
): Promise<{ readonly exists: boolean; readonly error: boolean }> {
  try {
    await fs.lstat(targetPath);
    return { exists: true, error: false };
  } catch (error) {
    if (extractOsCode(error) === "ENOENT") {
      return { exists: false, error: false };
    }
    return { exists: false, error: true };
  }
}

function isSafeConfigSubsection(subsection: string): boolean {
  return (
    subsection.length > 0 &&
    !subsection.includes("=") &&
    !hasControlCharacters(subsection)
  );
}

async function inspectInitConfig(
  gitDirPath: string,
): Promise<
  | { readonly trivial: true; readonly ignoreCase: boolean }
  | { readonly trivial: false }
> {
  const worktreeCfg = await pathExistsOnDisk(
    path.join(gitDirPath, "config.worktree"),
  );
  if (worktreeCfg.error || worktreeCfg.exists) {
    return { trivial: false };
  }

  let rawConfig: string;
  try {
    rawConfig = await fs.readFile(path.join(gitDirPath, "config"), "utf8");
  } catch {
    return { trivial: false };
  }

  let inCoreSection = false;
  let ignoreCase = false;
  for (const rawLine of rawConfig.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith(";")
    ) {
      continue;
    }
    if (trimmed.startsWith("[")) {
      if (/^\[core\]$/i.test(trimmed)) {
        inCoreSection = true;
        continue;
      }
      return { trivial: false };
    }
    if (!inCoreSection) {
      return { trivial: false };
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      return { trivial: false };
    }
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = trimmed
      .slice(eqIdx + 1)
      .trim()
      .toLowerCase();
    if (!BENIGN_TRIVIAL_CORE_KEYS.has(key)) {
      return { trivial: false };
    }
    if (key === "bare" && val !== "false") {
      return { trivial: false };
    }
    if (key === "repositoryformatversion" && val !== "0") {
      return { trivial: false };
    }
    if (key === "ignorecase") {
      ignoreCase = isTruthyGitConfigValue(val);
    }
  }

  return { trivial: true, ignoreCase };
}

function isTruthyGitConfigValue(value: string): boolean {
  const norm = value.trim().toLowerCase();
  return (
    norm !== "" &&
    norm !== "false" &&
    norm !== "no" &&
    norm !== "off" &&
    norm !== "0"
  );
}

function parseAndAuditLocalConfig(stdout: string):
  | {
      readonly ok: true;
      readonly overrides: readonly string[];
      readonly ignoreCase: boolean;
    }
  | { readonly ok: false; readonly error: GitError } {
  const overrides = new Set<string>();
  let ignoreCase = false;

  for (const entry of stdout.split("\0")) {
    if (entry.length === 0) {
      continue;
    }
    const newlineIdx = entry.indexOf("\n");
    const hasExplicitValue = newlineIdx !== -1;
    const key = hasExplicitValue ? entry.slice(0, newlineIdx) : entry;
    const value = hasExplicitValue ? entry.slice(newlineIdx + 1) : "";
    const trimmedVal = value.trim();
    const lowerVal = trimmedVal.toLowerCase();
    const isBoolTrue = !hasExplicitValue || isTruthyGitConfigValue(value);

    if (key === "core.ignorecase") {
      ignoreCase = isBoolTrue;
    }

    if (key === "core.bare" && isBoolTrue) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Bare git repository cannot be used as a memory store",
        }),
      };
    }

    if (key === "core.worktree" && trimmedVal.length > 0) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store repository must not redirect core.worktree",
        }),
      };
    }

    if (
      key === "core.repositoryformatversion" &&
      trimmedVal !== "0" &&
      trimmedVal !== "1"
    ) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message: "Unsupported git repository format version",
        }),
      };
    }

    if (
      (key === "core.splitindex" ||
        key === "core.sparsecheckout" ||
        key === "core.sparsecheckoutcone" ||
        key === "index.sparse") &&
      isBoolTrue
    ) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message: "Unsupported git repository index or checkout mode",
        }),
      };
    }

    if (key.startsWith("extensions.")) {
      const extName = key.slice("extensions.".length);
      if (
        extName === "objectformat" &&
        (lowerVal === "sha1" || lowerVal === "sha256")
      ) {
        continue;
      }
      if (extName === "refstorage" && lowerVal === "files") {
        continue;
      }
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message: "Store git repository enables an unsupported extension",
        }),
      };
    }

    const firstDot = key.indexOf(".");
    const lastDot = key.lastIndexOf(".");
    if (firstDot <= 0 || lastDot <= firstDot) {
      continue;
    }

    const section = key.slice(0, firstDot);
    const subsection = key.slice(firstDot + 1, lastDot);
    const variable = key.slice(lastDot + 1);

    if (
      section === "remote" &&
      ((variable === "promisor" && isBoolTrue) ||
        (variable === "partialclonefilter" && trimmedVal.length > 0))
    ) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          message:
            "Promisor and partial-clone remotes are not allowed in the memory store",
        }),
      };
    }

    if (section === "protocol" && variable === "allow") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported protocol configuration",
          }),
        };
      }
      overrides.add(`protocol.${subsection}.allow=never`);
    } else if (
      section === "filter" &&
      (variable === "clean" ||
        variable === "smudge" ||
        variable === "process" ||
        variable === "required")
    ) {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported filter configuration",
          }),
        };
      }
      overrides.add(`filter.${subsection}.clean=`);
      overrides.add(`filter.${subsection}.smudge=`);
      overrides.add(`filter.${subsection}.process=`);
      overrides.add(`filter.${subsection}.required=false`);
    } else if (
      section === "diff" &&
      (variable === "command" ||
        variable === "textconv" ||
        variable === "cachetextconv")
    ) {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported diff driver configuration",
          }),
        };
      }
      overrides.add(`diff.${subsection}.command=`);
      overrides.add(`diff.${subsection}.textconv=`);
      overrides.add(`diff.${subsection}.cachetextconv=false`);
    } else if (section === "merge" && variable === "driver") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported merge driver configuration",
          }),
        };
      }
      overrides.add(`merge.${subsection}.driver=`);
    } else if (section === "credential" && variable === "helper") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported credential helper configuration",
          }),
        };
      }
      overrides.add(`credential.${subsection}.helper=`);
    } else if (section === "gpg" && variable === "program") {
      if (!isSafeConfigSubsection(subsection)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            message:
              "Store git config contains an unsupported signing program configuration",
          }),
        };
      }
      overrides.add(`gpg.${subsection}.program=`);
    }
  }

  return { ok: true, overrides: [...overrides], ignoreCase };
}

function toGitFailure(
  result: Exclude<HermeticGitRunResult, { ok: true }>,
  reason: GitFailureReason,
  message: string,
): GitError {
  if (result.missing) {
    return new GitError({
      code: GIT_ERROR_CODES.GIT_FAILED,
      reason,
      message,
    });
  }
  return result.error;
}

async function walkLiveStoreFiles(resolvedStore: string): Promise<string[]> {
  const results: string[] = [];

  async function walk(absDir: string, relPrefix: string): Promise<void> {
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        relPrefix.length === 0 &&
        INTERNAL_STORE_ROOT_EXCLUSIONS.has(entry.name.toLowerCase())
      ) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const nextRel =
        relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const nextAbs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        await walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        results.push(nextRel);
      }
    }
  }

  await walk(resolvedStore, "");
  return sortLex(results);
}

export class StoreGit {
  private readonly gitExecutable: string;
  private readonly env?: Readonly<Record<string, string | undefined>>;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly stderr: (line: string) => void;
  private readonly processState: InternalProcessGitState;

  constructor(options: StoreGitOptions = {}) {
    this.gitExecutable = validateGitExecutable(
      options.gitExecutable ?? DEFAULT_GIT_EXECUTABLE,
    );
    this.env = options.env;
    this.timeoutMs = validatePositiveLimit(
      options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      "Git timeout must be a positive integer",
    );
    this.maxBufferBytes = validatePositiveLimit(
      options.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES,
      "Git maxBuffer must be a positive integer",
    );
    this.stderr =
      options.stderr ??
      ((line: string) => {
        process.stderr.write(line);
      });
    this.processState =
      (options.processState as InternalProcessGitState | undefined) ??
      defaultProcessGitState;
  }

  async probe(): Promise<GitProbeResult> {
    const outcome = await this.probeOrFail();
    if (outcome.state === "available") {
      return { available: true };
    }
    if (outcome.state === "unavailable") {
      return { available: false };
    }
    throw outcome.error;
  }

  private async runProbe(): Promise<InternalProbeOutcome> {
    const result = await runHermeticGit({
      gitExecutable: this.gitExecutable,
      args: ["--version"],
      env: this.env,
      includeRepoOverrides: false,
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
      failureReason: GIT_FAILURE_REASONS.EXEC_FAILED,
      failureMessage: "Failed to run git version probe",
    });

    if (result.ok) {
      return { state: "available" };
    }
    if (result.missing) {
      return { state: "unavailable" };
    }
    return { state: "failed", error: result.error };
  }

  private probeOrFail(): Promise<InternalProbeOutcome> {
    if (this.processState.availabilityPromise !== null) {
      return this.processState.availabilityPromise;
    }

    const pending = this.runProbe();
    this.processState.availabilityPromise = pending;
    return pending;
  }

  private handleSaveUnavailable(): GitCommitResult {
    if (!this.processState.unavailableWarningEmitted) {
      this.processState.unavailableWarningEmitted = true;
      this.stderr(GIT_UNAVAILABLE_STDERR_LINE);
      return {
        status: "unavailable",
        warning: GIT_UNAVAILABLE_WARNING,
      };
    }
    return { status: "unavailable" };
  }

  private async withWorkspaceOrFail<T>(
    onWorkspaceError: (error: GitError) => T,
    action: (workspace: TempGitWorkspace) => Promise<T>,
  ): Promise<T> {
    try {
      return await withTempWorkspace(action);
    } catch (error) {
      if (error instanceof GitError) {
        return onWorkspaceError(error);
      }
      return onWorkspaceError(
        new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.TEMP_DIR_FAILED,
          message: "Failed to prepare temporary workspace for git operation",
        }),
      );
    }
  }

  private runRepoGit(
    cwd: string,
    workspace: TempGitWorkspace,
    args: readonly string[],
    options: {
      readonly identity?: GitAuthorIdentity;
      readonly indexFile?: string;
      readonly stdin?: string;
      readonly extraConfigOverrides?: readonly string[];
      readonly useLiteralPathspecs?: boolean;
      readonly failureReason: GitFailureReason;
      readonly failureMessage: string;
    },
  ): Promise<HermeticGitRunResult> {
    return runHermeticGit({
      gitExecutable: this.gitExecutable,
      cwd,
      workspace,
      args,
      stdin: options.stdin,
      env: this.env,
      identity: options.identity,
      indexFile: options.indexFile,
      extraConfigOverrides: options.extraConfigOverrides,
      includeRepoOverrides: true,
      useLiteralPathspecs: options.useLiteralPathspecs,
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
      failureReason: options.failureReason,
      failureMessage: options.failureMessage,
    });
  }

  private async verifyGitDirMetadata(
    resolvedStore: string,
    gitDirPath: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly realStore: string;
        readonly realGitDir: string;
      }
    | { readonly ok: false; readonly error: GitError }
  > {
    let gitDirStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      gitDirStat = await fs.lstat(gitDirPath);
    } catch {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store .git directory is missing or inaccessible",
        }),
      };
    }

    if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store .git entry must be a real directory",
        }),
      };
    }

    let realStore: string;
    let realGitDir: string;
    try {
      realStore = await fs.realpath(resolvedStore);
      realGitDir = await fs.realpath(gitDirPath);
    } catch {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Failed to resolve store .git directory path",
        }),
      };
    }

    if (!normalizePathEqual(path.join(realStore, ".git"), realGitDir)) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store .git directory must belong directly to the store",
        }),
      };
    }

    for (const redirectFile of [
      "commondir",
      "gitdir",
      path.join("objects", "info", "alternates"),
      path.join("objects", "info", "http-alternates"),
    ]) {
      const check = await pathExistsOnDisk(path.join(gitDirPath, redirectFile));
      if (check.error || check.exists) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message:
              "Store .git directory must not redirect to another repository or object store",
          }),
        };
      }
    }

    for (const subDir of GIT_METADATA_SUBDIRS) {
      const candidate = path.join(gitDirPath, subDir);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(candidate);
      } catch (error) {
        if (extractOsCode(error) === "ENOENT") {
          continue;
        }
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Failed to inspect store git metadata directory",
          }),
        };
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Store git metadata directory must not be redirected",
          }),
        };
      }
      try {
        const realCandidate = await fs.realpath(candidate);
        if (!isPathInsideRoot(realGitDir, realCandidate)) {
          return {
            ok: false,
            error: new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
              message: "Store git metadata directory resolves outside .git",
            }),
          };
        }
      } catch {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Failed to resolve store git metadata directory",
          }),
        };
      }
    }

    for (const metaFile of GIT_METADATA_FILES) {
      const candidate = path.join(gitDirPath, metaFile);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(candidate);
      } catch (error) {
        if (extractOsCode(error) === "ENOENT") {
          continue;
        }
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Failed to inspect store git metadata file",
          }),
        };
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Store git metadata file must not be redirected",
          }),
        };
      }
    }

    const packDir = path.join(gitDirPath, "objects", "pack");
    try {
      const packEntries = await fs.readdir(packDir, { withFileTypes: true });
      for (const entry of packEntries) {
        if (
          entry.isSymbolicLink() ||
          entry.name.toLowerCase().endsWith(".promisor")
        ) {
          return {
            ok: false,
            error: new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
              message:
                "Promisor pack files and symlinked packs are not allowed in the memory store",
            }),
          };
        }
      }
    } catch (error) {
      if (extractOsCode(error) !== "ENOENT") {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Failed to inspect store git pack directory",
          }),
        };
      }
    }

    return { ok: true, realStore, realGitDir };
  }

  private async verifyRepoIsolation(
    resolvedStore: string,
    workspace: TempGitWorkspace,
  ): Promise<
    | {
        readonly ok: true;
        readonly objectFormat: GitObjectFormat;
        readonly ignoreCase: boolean;
        readonly dynamicConfigOverrides: readonly string[];
      }
    | { readonly ok: false; readonly error: GitError }
  > {
    const gitDirPath = path.join(resolvedStore, ".git");
    const metaCheck = await this.verifyGitDirMetadata(
      resolvedStore,
      gitDirPath,
    );
    if (!metaCheck.ok) {
      return metaCheck;
    }

    let dynamicConfigOverrides: readonly string[] = [];
    let ignoreCase = false;
    const initConfig = await inspectInitConfig(gitDirPath);
    if (initConfig.trivial) {
      ignoreCase = initConfig.ignoreCase;
    } else {
      const configListResult = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["config", "--list", "-z"],
        {
          failureReason: GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          failureMessage: "Failed to inspect local git configuration",
        },
      );
      if (!configListResult.ok) {
        return {
          ok: false,
          error: toGitFailure(
            configListResult,
            GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
            "Failed to inspect local git configuration",
          ),
        };
      }

      const audited = parseAndAuditLocalConfig(configListResult.stdout);
      if (!audited.ok) {
        return { ok: false, error: audited.error };
      }
      dynamicConfigOverrides = audited.overrides;
      ignoreCase = audited.ignoreCase;
    }

    const revParseResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      [
        "rev-parse",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
        "--is-bare-repository",
        "--is-inside-work-tree",
        "--show-object-format",
      ],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.REPO_MISMATCH,
        failureMessage: "Failed to verify git repository root",
      },
    );

    if (!revParseResult.ok) {
      return {
        ok: false,
        error: toGitFailure(
          revParseResult,
          GIT_FAILURE_REASONS.REPO_MISMATCH,
          "Failed to verify git repository root",
        ),
      };
    }

    const lines = revParseResult.stdout
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((line) => line.length > 0);
    if (lines.length !== 6) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Git repository root could not be resolved",
        }),
      };
    }

    const [
      topLevel,
      absGitDir,
      commonDir,
      isBare,
      isInsideWorkTree,
      rawObjectFormat,
    ] = lines as [string, string, string, string, string, string];

    if (isBare !== "false" || isInsideWorkTree !== "true") {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store directory must be a non-bare git working tree",
        }),
      };
    }

    const objectFormat: GitObjectFormat =
      rawObjectFormat === "sha256" ? "sha256" : "sha1";

    try {
      const expectedGitDir = metaCheck.realGitDir;
      const realTopLevel = await fs.realpath(topLevel);
      const realGitDir = await fs.realpath(absGitDir);
      const realCommonDir = await fs.realpath(
        path.resolve(resolvedStore, commonDir),
      );

      if (
        !normalizePathEqual(metaCheck.realStore, realTopLevel) ||
        !normalizePathEqual(expectedGitDir, realGitDir) ||
        !normalizePathEqual(expectedGitDir, realCommonDir)
      ) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Store directory is not an isolated git repository root",
          }),
        };
      }
    } catch {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Failed to confirm git repository root path",
        }),
      };
    }

    return {
      ok: true,
      objectFormat,
      ignoreCase: ignoreCase || CASE_INSENSITIVE_FS,
      dynamicConfigOverrides,
    };
  }

  private async ensureRepoWithWorkspace(
    resolvedStore: string,
    workspace: TempGitWorkspace,
  ): Promise<EnsureRepoInternalResult> {
    const gitMarkerPath = path.join(resolvedStore, ".git");
    let hasLocalGitMarker = true;

    try {
      const stat = await fs.lstat(gitMarkerPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Store .git entry must be a real directory",
          }),
        };
      }
    } catch (error) {
      if (extractOsCode(error) === "ENOENT") {
        hasLocalGitMarker = false;
      } else {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_INIT_FAILED,
            message: "Failed to inspect store git directory",
          }),
        };
      }
    }

    if (!hasLocalGitMarker) {
      const bareProbe = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["rev-parse", "--is-bare-repository"],
        {
          failureReason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          failureMessage: "Failed to check repository state before init",
        },
      );
      if (bareProbe.ok && bareProbe.stdout.trim() === "true") {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message: "Bare git repository cannot be used as a memory store",
          }),
        };
      }

      const initResult = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["-c", "init.defaultBranch=main", "init", "--template="],
        {
          failureReason: GIT_FAILURE_REASONS.REPO_INIT_FAILED,
          failureMessage: "Failed to initialize git repository in store",
        },
      );
      if (!initResult.ok) {
        return {
          status: "failed",
          error: toGitFailure(
            initResult,
            GIT_FAILURE_REASONS.REPO_INIT_FAILED,
            "Failed to initialize git repository in store",
          ),
        };
      }
    }

    const verified = await this.verifyRepoIsolation(resolvedStore, workspace);
    if (!verified.ok) {
      return { status: "failed", error: verified.error };
    }

    return {
      status: "ready",
      initialized: !hasLocalGitMarker,
      objectFormat: verified.objectFormat,
      ignoreCase: verified.ignoreCase,
      dynamicConfigOverrides: verified.dynamicConfigOverrides,
    };
  }

  async ensureRepo(storePath: string): Promise<GitEnsureRepoResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      async (workspace) => {
        const result = await this.ensureRepoWithWorkspace(
          resolvedStore,
          workspace,
        );
        if (result.status !== "ready") {
          return result;
        }
        return { status: "ready", initialized: result.initialized };
      },
    );
  }

  private async checkRepoInProgressMarkers(
    gitDir: string,
  ): Promise<GitError | null> {
    for (const marker of IN_PROGRESS_GIT_MARKERS) {
      const check = await pathExistsOnDisk(path.join(gitDir, marker));
      if (check.error || check.exists) {
        return new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_STATE_IN_PROGRESS,
          message:
            "Store repository has an in-progress git operation and cannot be committed to",
        });
      }
    }

    return null;
  }

  private async checkUnmergedEntries(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    indexFile?: string,
  ): Promise<GitError | null> {
    const unmergedResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["ls-files", "--unmerged", "-z"],
      {
        indexFile,
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to inspect unmerged git index entries",
      },
    );

    if (!unmergedResult.ok) {
      if (
        !unmergedResult.missing &&
        unmergedResult.error.reason === GIT_FAILURE_REASONS.OUTPUT_TOO_LARGE
      ) {
        return new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.INDEX_UNMERGED,
          message: "Git index contains unmerged conflict entries",
        });
      }
      return toGitFailure(
        unmergedResult,
        GIT_FAILURE_REASONS.STATUS_FAILED,
        "Failed to inspect unmerged git index entries",
      );
    }

    if (unmergedResult.stdout.length > 0) {
      return new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.INDEX_UNMERGED,
        message: "Git index contains unmerged conflict entries",
      });
    }

    return null;
  }

  private async readRefOid(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    refName: string,
  ): Promise<
    | { readonly ok: true; readonly oid: string | null }
    | { readonly ok: false; readonly error: GitError }
  > {
    const refCheck = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["rev-parse", "--verify", "--quiet", refName],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to check repository reference state",
      },
    );

    if (refCheck.ok) {
      const oid = refCheck.stdout.trim();
      if (!COMMIT_OID_PATTERN.test(oid)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STATUS_FAILED,
            message: "Git returned an invalid reference identifier",
          }),
        };
      }
      return { ok: true, oid };
    }

    if (!refCheck.missing && refCheck.error.exitCode === 1) {
      return { ok: true, oid: null };
    }

    return {
      ok: false,
      error: toGitFailure(
        refCheck,
        GIT_FAILURE_REASONS.STATUS_FAILED,
        "Failed to check repository reference state",
      ),
    };
  }

  private async readHeadState(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly head: HeadState }
    | { readonly ok: false; readonly error: GitError }
  > {
    const symResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["symbolic-ref", "--quiet", "HEAD"],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to check repository HEAD state",
      },
    );

    if (symResult.ok) {
      const refName = symResult.stdout.trim();
      if (
        refName.length === 0 ||
        !refName.startsWith("refs/") ||
        hasControlCharacters(refName)
      ) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STATUS_FAILED,
            message: "Git returned an invalid symbolic HEAD reference",
          }),
        };
      }
      const refOidRes = await this.readRefOid(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
        refName,
      );
      if (!refOidRes.ok) {
        return refOidRes;
      }
      return {
        ok: true,
        head: {
          kind: "symbolic",
          refName,
          headOid: refOidRes.oid,
        },
      };
    }

    if (!symResult.missing && symResult.error.exitCode === 1) {
      const detachedOidRes = await this.readRefOid(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
        "HEAD",
      );
      if (!detachedOidRes.ok) {
        return detachedOidRes;
      }
      if (detachedOidRes.oid === null) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STATUS_FAILED,
            message: "Detached HEAD does not point to a valid commit",
          }),
        };
      }
      return {
        ok: true,
        head: {
          kind: "detached",
          headOid: detachedOidRes.oid,
        },
      };
    }

    return {
      ok: false,
      error: toGitFailure(
        symResult,
        GIT_FAILURE_REASONS.STATUS_FAILED,
        "Failed to check repository HEAD state",
      ),
    };
  }

  private async checkIsAncestor(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    ancestorOid: string,
    descendantOid: string,
  ): Promise<"yes" | "no" | "error"> {
    const res = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["merge-base", "--is-ancestor", ancestorOid, descendantOid],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to verify commit ancestry",
      },
    );
    if (res.ok) {
      return "yes";
    }
    if (!res.missing && res.error.exitCode === 1) {
      return "no";
    }
    return "error";
  }

  private async readCommitTreeOid(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    commitOid: string,
  ): Promise<
    | { readonly ok: true; readonly treeOid: string }
    | { readonly ok: false; readonly error: GitError }
  > {
    const treeRes = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["rev-parse", "--verify", `${commitOid}^{tree}`],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to read HEAD tree identifier",
      },
    );
    if (!treeRes.ok) {
      return {
        ok: false,
        error: toGitFailure(
          treeRes,
          GIT_FAILURE_REASONS.STATUS_FAILED,
          "Failed to read HEAD tree identifier",
        ),
      };
    }
    const treeOid = treeRes.stdout.trim();
    if (!COMMIT_OID_PATTERN.test(treeOid)) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.STATUS_FAILED,
          message: "Git returned an invalid tree identifier",
        }),
      };
    }
    return { ok: true, treeOid };
  }

  private async queryStagedChunk(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    specs: readonly string[],
    options: {
      readonly indexFile?: string;
      readonly useLiteralPathspecs: boolean;
      readonly failureMessage: string;
    },
  ): Promise<
    | { readonly ok: true; readonly entries: Map<string, TreeOrIndexEntry> }
    | { readonly ok: false; readonly error: GitError }
  > {
    const result = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["ls-files", "--stage", "-z", "--", ...specs],
      {
        indexFile: options.indexFile,
        extraConfigOverrides: dynamicConfigOverrides,
        useLiteralPathspecs: options.useLiteralPathspecs,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: options.failureMessage,
      },
    );
    if (!result.ok) {
      return {
        ok: false,
        error: toGitFailure(
          result,
          GIT_FAILURE_REASONS.STATUS_FAILED,
          options.failureMessage,
        ),
      };
    }
    const parsed = parseStagedEntries(result.stdout);
    if (!parsed.ok) {
      return {
        ok: false,
        error: gitFailed(
          GIT_FAILURE_REASONS.STATUS_FAILED,
          "Failed to parse git index entries",
        ),
      };
    }
    if (parsed.hasUnmerged) {
      return {
        ok: false,
        error: gitFailed(
          GIT_FAILURE_REASONS.INDEX_UNMERGED,
          "Git index contains unmerged conflict entries",
        ),
      };
    }
    return { ok: true, entries: parsed.entries };
  }

  private async inspectIndexForTargetConflicts(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    inspectPaths: readonly string[],
    ignoreCase: boolean,
    indexFile?: string,
  ): Promise<
    | { readonly ok: true; readonly entries: Map<string, TreeOrIndexEntry> }
    | { readonly ok: false; readonly error: GitError }
  > {
    const exactEntries = new Map<string, TreeOrIndexEntry>();
    if (inspectPaths.length === 0) {
      return { ok: true, entries: exactEntries };
    }

    const targetSet = new Set(inspectPaths);
    const maxStdoutBytes = Math.max(
      128,
      Math.floor(this.maxBufferBytes * 0.65),
    );

    // 1. Query target paths, descendants below them, and (when core.ignorecase is true) case-insensitive aliases.
    const targetSpecs = ignoreCase
      ? inspectPaths.map((p) => `:(icase,literal)${p}`)
      : inspectPaths;
    const targetChunks = chunkPathsForCommand(
      targetSpecs,
      MAX_ARGV_PATH_CHARS,
      200,
      90,
      maxStdoutBytes,
    );

    for (const chunk of targetChunks) {
      const queried = await this.queryStagedChunk(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
        chunk,
        {
          indexFile,
          useLiteralPathspecs: !ignoreCase,
          failureMessage: "Failed to inspect git index state",
        },
      );
      if (!queried.ok) {
        return queried;
      }
      for (const [entryPath, entry] of queried.entries) {
        if (targetSet.has(entryPath)) {
          exactEntries.set(entryPath, entry);
        } else {
          return {
            ok: false,
            error: gitFailed(
              GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
              "Git index has a conflicting staged descendant or case-alias entry",
            ),
          };
        }
      }
    }

    // 2. Query strict ancestor paths per slash depth (excluding children via :(exclude,literal)<anc>/)
    // so directory ancestors with many tracked files return 0 bytes while file ancestors are caught.
    const ancestorsByDepth = new Map<number, string[]>();
    for (const anc of collectStrictAncestors(inspectPaths)) {
      const depth = anc.split("/").length;
      const list = ancestorsByDepth.get(depth);
      if (list === undefined) {
        ancestorsByDepth.set(depth, [anc]);
      } else {
        list.push(anc);
      }
    }

    const incPrefix = ignoreCase ? ":(icase,literal)" : ":(literal)";
    const excPrefix = ignoreCase
      ? ":(icase,exclude,literal)"
      : ":(exclude,literal)";

    for (const depthAncestors of ancestorsByDepth.values()) {
      const ancChunks = chunkPathsForCommand(
        depthAncestors,
        Math.floor(MAX_ARGV_PATH_CHARS / 2),
        80,
        96,
        maxStdoutBytes,
      );
      for (const chunk of ancChunks) {
        const specs: string[] = [];
        for (const anc of chunk) {
          specs.push(`${incPrefix}${anc}`, `${excPrefix}${anc}/`);
        }
        const queried = await this.queryStagedChunk(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          specs,
          {
            indexFile,
            useLiteralPathspecs: false,
            failureMessage: "Failed to inspect git index ancestor state",
          },
        );
        if (!queried.ok) {
          return queried;
        }
        if (queried.entries.size > 0) {
          return {
            ok: false,
            error: gitFailed(
              GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
              "Git index has a conflicting staged ancestor entry",
            ),
          };
        }
      }
    }

    return { ok: true, entries: exactEntries };
  }

  private async inspectTreeEntries(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    treeRef: string,
    paths: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly entries: Map<string, FullTreeEntry> }
    | { readonly ok: false; readonly error: GitError }
  > {
    const entries = new Map<string, FullTreeEntry>();
    if (paths.length === 0) {
      return { ok: true, entries };
    }
    const maxStdoutBytes = Math.max(
      128,
      Math.floor(this.maxBufferBytes * 0.65),
    );
    const chunks = chunkPathsForCommand(
      paths,
      MAX_ARGV_PATH_CHARS,
      200,
      96,
      maxStdoutBytes,
    );

    for (const chunk of chunks) {
      const result = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["ls-tree", "-z", treeRef, "--", ...chunk],
        {
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
          failureMessage: "Failed to inspect git tree entries",
        },
      );
      if (!result.ok) {
        return {
          ok: false,
          error: toGitFailure(
            result,
            GIT_FAILURE_REASONS.STATUS_FAILED,
            "Failed to inspect git tree entries",
          ),
        };
      }
      const parsed = parseLsTreeEntries(result.stdout);
      if (!parsed.ok) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STATUS_FAILED,
            message: "Failed to parse git tree entries",
          }),
        };
      }
      for (const [k, v] of parsed.entries) {
        entries.set(k, v);
      }
    }

    return { ok: true, entries };
  }

  private validateTargetStagedEntries(
    snapshots: readonly TargetFileSnapshot[],
    headTreeEntries: ReadonlyMap<string, FullTreeEntry>,
    realIndexEntries: ReadonlyMap<string, TreeOrIndexEntry>,
    optionalRemovedPath?: ResolvedStorePath,
  ):
    | { readonly ok: true; readonly shouldRemoveOptionalPath: boolean }
    | { readonly ok: false; readonly error: GitError } {
    for (const snap of snapshots) {
      const rel = snap.resolved.repoRelativePath;
      const headEntry = headTreeEntries.get(rel);
      const idxEntry = realIndexEntries.get(rel);
      const desired: TreeOrIndexEntry = {
        mode: snap.mode,
        oid: snap.expectedBlobOid,
      };

      if (
        !entriesEqual(idxEntry, headEntry) &&
        !entriesEqual(idxEntry, desired)
      ) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
            message: "Target path is already staged with different content",
          }),
        };
      }
    }

    let shouldRemoveOptionalPath = false;
    if (optionalRemovedPath !== undefined) {
      const remRel = optionalRemovedPath.repoRelativePath;
      const remHead = headTreeEntries.get(remRel);
      const remIdx = realIndexEntries.get(remRel);

      if (remHead !== undefined) {
        if (remIdx !== undefined && !entriesEqual(remIdx, remHead)) {
          return {
            ok: false,
            error: new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
              message:
                "Removed review path is already staged with modified content",
            }),
          };
        }
        shouldRemoveOptionalPath = true;
      } else if (remIdx !== undefined) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
            message:
              "Removed review path is staged as uncommitted content in index",
          }),
        };
      }
    }

    return { ok: true, shouldRemoveOptionalPath };
  }

  private async applyTargetUpdatesToIndex(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    indexFile: string,
    snapshots: readonly TargetFileSnapshot[],
    optionalRemovedPath: ResolvedStorePath | undefined,
    shouldRemoveOptionalPath: boolean,
  ): Promise<GitError | null> {
    const cacheinfoSpecs = snapshots.map(
      (snap) =>
        `${snap.mode},${snap.expectedBlobOid},${snap.resolved.repoRelativePath}`,
    );
    const chunks = chunkPathsForCommand(
      cacheinfoSpecs,
      MAX_ARGV_PATH_CHARS - 1_500,
      100,
      0,
      Number.MAX_SAFE_INTEGER,
    );

    for (const chunk of chunks) {
      const args: string[] = ["update-index", "--add"];
      for (const spec of chunk) {
        args.push("--cacheinfo", spec);
      }
      const res = await this.runRepoGit(resolvedStore, workspace, args, {
        indexFile,
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
        failureMessage: "Failed to stage memory files in git index",
      });
      if (!res.ok) {
        return toGitFailure(
          res,
          GIT_FAILURE_REASONS.STAGE_FAILED,
          "Failed to stage memory files in git index",
        );
      }
    }

    if (shouldRemoveOptionalPath && optionalRemovedPath !== undefined) {
      const removeRes = await this.runRepoGit(
        resolvedStore,
        workspace,
        [
          "update-index",
          "--force-remove",
          "--",
          optionalRemovedPath.repoRelativePath,
        ],
        {
          indexFile,
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
          failureMessage: "Failed to remove review path from git index",
        },
      );
      if (!removeRes.ok) {
        return toGitFailure(
          removeRes,
          GIT_FAILURE_REASONS.STAGE_FAILED,
          "Failed to remove review path from git index",
        );
      }
    }

    return null;
  }

  private async applyTargetUpdatesViaIndexInfo(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    indexFile: string | undefined,
    snapshots: readonly TargetFileSnapshot[],
    optionalRemovedPath: ResolvedStorePath | undefined,
    shouldRemoveOptionalPath: boolean,
    zeroOid: string,
  ): Promise<GitError | null> {
    const records: string[] = snapshots.map(
      (snap) =>
        `${snap.mode} ${snap.expectedBlobOid}\t${snap.resolved.repoRelativePath}\0`,
    );
    if (shouldRemoveOptionalPath && optionalRemovedPath !== undefined) {
      records.push(`0 ${zeroOid}\t${optionalRemovedPath.repoRelativePath}\0`);
    }
    if (records.length === 0) {
      return null;
    }

    const res = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["update-index", "-z", "--index-info"],
      {
        indexFile,
        stdin: records.join(""),
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
        failureMessage: "Failed to synchronize real git index after commit",
      },
    );
    if (!res.ok) {
      return toGitFailure(
        res,
        GIT_FAILURE_REASONS.INDEX_SYNC_FAILED,
        "Failed to synchronize real git index after commit",
      );
    }

    return null;
  }

  private async hashTargetBlobs(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    snapshots: readonly TargetFileSnapshot[],
  ): Promise<GitError | null> {
    const maxStdoutBytes = Math.max(
      128,
      Math.floor(this.maxBufferBytes * 0.65),
    );
    const maxItems = Math.max(1, Math.floor(maxStdoutBytes / 70));
    const byPath = new Map<string, TargetFileSnapshot>();
    const allPaths: string[] = [];
    for (const snap of snapshots) {
      byPath.set(snap.resolved.repoRelativePath, snap);
      allPaths.push(snap.resolved.repoRelativePath);
    }

    const chunks = chunkPathsForCommand(
      allPaths,
      MAX_ARGV_PATH_CHARS,
      maxItems,
      70,
      maxStdoutBytes,
    );

    for (const chunk of chunks) {
      const hashResult = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["hash-object", "-w", "--no-filters", "--", ...chunk],
        {
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
          failureMessage: "Failed to hash memory files into git object store",
        },
      );
      if (!hashResult.ok) {
        return toGitFailure(
          hashResult,
          GIT_FAILURE_REASONS.STAGE_FAILED,
          "Failed to hash memory files into git object store",
        );
      }

      const oids = hashResult.stdout
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((line) => line.length > 0);
      if (oids.length !== chunk.length) {
        return new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.STAGE_FAILED,
          message: "Git returned an unexpected number of blob identifiers",
        });
      }

      for (let i = 0; i < chunk.length; i += 1) {
        const expected = byPath.get(chunk[i]!)!.expectedBlobOid;
        if (oids[i] !== expected) {
          return new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.TARGET_CHANGED,
            message: "Target memory file changed while staging for git commit",
          });
        }
      }
    }

    return null;
  }

  private async readTargetSnapshots(
    resolvedStore: string,
    targets: readonly ResolvedStorePath[],
    objectFormat: GitObjectFormat,
    expectedSnapshots?: readonly TargetFileSnapshot[],
  ): Promise<
    | { readonly ok: true; readonly snapshots: readonly TargetFileSnapshot[] }
    | { readonly ok: false; readonly error: GitError }
  > {
    const snapshots: TargetFileSnapshot[] = [];
    const reason =
      expectedSnapshots === undefined
        ? GIT_FAILURE_REASONS.STAGE_FAILED
        : GIT_FAILURE_REASONS.COMMIT_FAILED;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i]!;
      let inspected: Awaited<ReturnType<typeof inspectStoreFilePath>>;
      try {
        inspected = await inspectStoreFilePath(
          resolvedStore,
          target.absolutePath,
        );
      } catch {
        return {
          ok: false,
          error: gitFailed(
            reason,
            "Target memory file could not be verified before git commit",
          ),
        };
      }
      if (!inspected.exists) {
        return {
          ok: false,
          error: gitFailed(
            reason,
            expectedSnapshots === undefined
              ? "Target memory file does not exist"
              : "Staged memory file disappeared before git commit",
          ),
        };
      }
      let rawBytes: Buffer;
      try {
        rawBytes = await fs.readFile(target.absolutePath);
      } catch {
        return {
          ok: false,
          error: gitFailed(
            reason,
            "Failed to read target memory file for git staging",
          ),
        };
      }
      const blobOid = computeGitBlobOid(rawBytes, objectFormat);
      if (
        expectedSnapshots !== undefined &&
        blobOid !== expectedSnapshots[i]!.expectedBlobOid
      ) {
        return {
          ok: false,
          error: gitFailed(
            GIT_FAILURE_REASONS.TARGET_CHANGED,
            "Target memory file changed before git commit",
          ),
        };
      }
      snapshots.push({
        resolved: target,
        mode: REGULAR_FILE_MODE,
        expectedBlobOid: blobOid,
      });
    }
    return { ok: true, snapshots };
  }

  private async commitWithWorkspace(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    options: {
      readonly expectedPresentPaths: readonly ResolvedStorePath[];
      readonly optionalRemovedPath?: ResolvedStorePath;
      readonly identity: GitAuthorIdentity;
      readonly message: string;
      readonly beforeCommit?: () => void | Promise<void>;
    },
  ): Promise<GitCommitResult> {
    const ensureResult = await this.ensureRepoWithWorkspace(
      resolvedStore,
      workspace,
    );
    if (ensureResult.status === "unavailable") {
      return { status: "unavailable" };
    }
    if (ensureResult.status === "failed") {
      return { status: "failed", error: ensureResult.error };
    }

    const { objectFormat, ignoreCase, dynamicConfigOverrides } = ensureResult;
    const zeroOid = zeroOidForFormat(objectFormat);
    const gitDir = path.join(resolvedStore, ".git");
    const indexPath = path.join(gitDir, "index");
    const indexLockPath = path.join(gitDir, "index.lock");

    // 1. Acquire .git/index.lock exclusively FIRST and hold it for the whole transaction.
    let lockHandle: Awaited<ReturnType<typeof fs.open>>;
    try {
      lockHandle = await fs.open(indexLockPath, "wx");
    } catch (error) {
      return commitFailed(
        GIT_FAILURE_REASONS.INDEX_LOCKED,
        extractOsCode(error) === "EEXIST"
          ? "Git index is locked by another operation"
          : "Failed to acquire git index lock",
      );
    }

    let lockHeld = true;
    try {
      try {
        await lockHandle.close();
      } catch {
        return commitFailed(
          GIT_FAILURE_REASONS.INDEX_LOCKED,
          "Failed to prepare git index lock file",
        );
      }

      const markerError = await this.checkRepoInProgressMarkers(gitDir);
      if (markerError !== null) {
        return { status: "failed", error: markerError };
      }

      // 2. Under the lock: read HEAD state and real index; refuse conflicting staged entries
      // at, above (ancestor), below (descendant), or case-insensitive aliases before writing anything.
      const inspectPaths = [
        ...options.expectedPresentPaths.map((p) => p.repoRelativePath),
        ...(options.optionalRemovedPath !== undefined
          ? [options.optionalRemovedPath.repoRelativePath]
          : []),
      ];
      if (ignoreCase) {
        const seenLower = new Set<string>();
        for (const p of inspectPaths) {
          const lower = p.toLowerCase();
          if (seenLower.has(lower)) {
            return commitFailed(
              GIT_FAILURE_REASONS.STAGE_FAILED,
              "Target paths collide case-insensitively under core.ignorecase",
            );
          }
          seenLower.add(lower);
        }
      }

      const indexExistsCheck = await pathExistsOnDisk(indexPath);
      if (indexExistsCheck.error) {
        return commitFailed(
          GIT_FAILURE_REASONS.STATUS_FAILED,
          "Failed to inspect git index file",
        );
      }
      const hadRealIndex = indexExistsCheck.exists;

      const [unmergedError, headInfo, realIndexInfo] = await Promise.all([
        hadRealIndex
          ? this.checkUnmergedEntries(
              resolvedStore,
              workspace,
              dynamicConfigOverrides,
            )
          : Promise.resolve(null),
        this.readHeadState(resolvedStore, workspace, dynamicConfigOverrides),
        hadRealIndex
          ? this.inspectIndexForTargetConflicts(
              resolvedStore,
              workspace,
              dynamicConfigOverrides,
              inspectPaths,
              ignoreCase,
            )
          : Promise.resolve({
              ok: true as const,
              entries: new Map<string, TreeOrIndexEntry>(),
            }),
      ]);

      if (unmergedError !== null) {
        return { status: "failed", error: unmergedError };
      }
      if (!headInfo.ok) {
        return { status: "failed", error: headInfo.error };
      }
      if (!realIndexInfo.ok) {
        return { status: "failed", error: realIndexInfo.error };
      }

      const startHead = headInfo.head;
      const oldHead = startHead.headOid;
      let oldTreeOid: string | null = null;
      let headTreeEntries = new Map<string, FullTreeEntry>();
      if (oldHead !== null) {
        const [treeOidInfo, headTreeInfo] = await Promise.all([
          this.readCommitTreeOid(
            resolvedStore,
            workspace,
            dynamicConfigOverrides,
            oldHead,
          ),
          this.inspectTreeEntries(
            resolvedStore,
            workspace,
            dynamicConfigOverrides,
            oldHead,
            inspectPaths,
          ),
        ]);
        if (!treeOidInfo.ok) {
          return { status: "failed", error: treeOidInfo.error };
        }
        if (!headTreeInfo.ok) {
          return { status: "failed", error: headTreeInfo.error };
        }
        oldTreeOid = treeOidInfo.treeOid;
        headTreeEntries = headTreeInfo.entries;

        for (const entry of headTreeEntries.values()) {
          if (entry.type !== "blob") {
            return commitFailed(
              GIT_FAILURE_REASONS.STAGE_FAILED,
              "Target file path conflicts with a tracked directory or gitlink",
            );
          }
        }
      }

      const snapRes = await this.readTargetSnapshots(
        resolvedStore,
        options.expectedPresentPaths,
        objectFormat,
      );
      if (!snapRes.ok) {
        return { status: "failed", error: snapRes.error };
      }
      const { snapshots } = snapRes;

      const stagedCheck = this.validateTargetStagedEntries(
        snapshots,
        headTreeEntries,
        realIndexInfo.entries,
        options.optionalRemovedPath,
      );
      if (!stagedCheck.ok) {
        return { status: "failed", error: stagedCheck.error };
      }
      const { shouldRemoveOptionalPath } = stagedCheck;

      let expectedChangedCount = shouldRemoveOptionalPath ? 1 : 0;
      for (const snap of snapshots) {
        const headEntry = headTreeEntries.get(snap.resolved.repoRelativePath);
        if (
          !entriesEqual(headEntry, {
            mode: snap.mode,
            oid: snap.expectedBlobOid,
          })
        ) {
          expectedChangedCount += 1;
        }
      }
      if (expectedChangedCount === 0) {
        return commitFailed(
          GIT_FAILURE_REASONS.NOTHING_TO_COMMIT,
          "Nothing to commit for the requested paths",
        );
      }

      // 3. Hash target blobs and build the new index directly in .git/index.lock.
      const hashError = await this.hashTargetBlobs(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
        snapshots,
      );
      if (hashError !== null) {
        return { status: "failed", error: hashError };
      }

      if (hadRealIndex) {
        try {
          await copyFileWithRetry(indexPath, indexLockPath);
        } catch {
          return commitFailed(
            GIT_FAILURE_REASONS.STAGE_FAILED,
            "Failed to copy git index into index lock file",
          );
        }
      } else {
        const emptyInit = await this.runRepoGit(
          resolvedStore,
          workspace,
          ["read-tree", "--empty"],
          {
            indexFile: indexLockPath,
            extraConfigOverrides: dynamicConfigOverrides,
            failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
            failureMessage: "Failed to initialize empty git index lock file",
          },
        );
        if (!emptyInit.ok) {
          return {
            status: "failed",
            error: toGitFailure(
              emptyInit,
              GIT_FAILURE_REASONS.STAGE_FAILED,
              "Failed to initialize empty git index lock file",
            ),
          };
        }
      }

      const baseTreeForDiff = oldTreeOid ?? emptyTreeOidForFormat(objectFormat);
      let hasRealIndexStagedDiff = false;
      if (hadRealIndex || oldHead !== null) {
        const diffIdxRes = await this.runRepoGit(
          resolvedStore,
          workspace,
          ["diff-index", "--cached", "--quiet", baseTreeForDiff],
          {
            indexFile: indexLockPath,
            extraConfigOverrides: dynamicConfigOverrides,
            failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
            failureMessage: "Failed to compare git index against HEAD",
          },
        );
        if (diffIdxRes.ok) {
          hasRealIndexStagedDiff = false;
        } else if (!diffIdxRes.missing && diffIdxRes.error.exitCode === 1) {
          hasRealIndexStagedDiff = true;
        } else {
          return {
            status: "failed",
            error: toGitFailure(
              diffIdxRes,
              GIT_FAILURE_REASONS.STATUS_FAILED,
              "Failed to compare git index against HEAD",
            ),
          };
        }
      }

      const lockUpdateErr = await this.applyTargetUpdatesToIndex(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
        indexLockPath,
        snapshots,
        options.optionalRemovedPath,
        shouldRemoveOptionalPath,
      );
      if (lockUpdateErr !== null) {
        return { status: "failed", error: lockUpdateErr };
      }

      // Write the commit tree directly from .git/index.lock when no unrelated staged changes exist;
      // otherwise build the commit tree from HEAD + targets so unrelated staged work stays out of the commit.
      let treeIndexFile = indexLockPath;
      if (hasRealIndexStagedDiff) {
        await fs.rm(workspace.tempIndexFile, { force: true }).catch(() => {});
        const seedRes = await this.runRepoGit(
          resolvedStore,
          workspace,
          oldHead !== null ? ["read-tree", oldHead] : ["read-tree", "--empty"],
          {
            indexFile: workspace.tempIndexFile,
            extraConfigOverrides: dynamicConfigOverrides,
            failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
            failureMessage: "Failed to initialize commit tree index from HEAD",
          },
        );
        if (!seedRes.ok) {
          return {
            status: "failed",
            error: toGitFailure(
              seedRes,
              GIT_FAILURE_REASONS.STAGE_FAILED,
              "Failed to initialize commit tree index from HEAD",
            ),
          };
        }
        if (oldHead !== null) {
          const headConflictCheck = await this.inspectIndexForTargetConflicts(
            resolvedStore,
            workspace,
            dynamicConfigOverrides,
            inspectPaths,
            ignoreCase,
            workspace.tempIndexFile,
          );
          if (!headConflictCheck.ok) {
            return { status: "failed", error: headConflictCheck.error };
          }
        }
        const tempUpdateErr = await this.applyTargetUpdatesToIndex(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          workspace.tempIndexFile,
          snapshots,
          options.optionalRemovedPath,
          shouldRemoveOptionalPath,
        );
        if (tempUpdateErr !== null) {
          return { status: "failed", error: tempUpdateErr };
        }
        treeIndexFile = workspace.tempIndexFile;
      }

      const writeTreeResult = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["write-tree"],
        {
          indexFile: treeIndexFile,
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
          failureMessage: "Failed to write git tree object",
        },
      );
      if (!writeTreeResult.ok) {
        return {
          status: "failed",
          error: toGitFailure(
            writeTreeResult,
            GIT_FAILURE_REASONS.COMMIT_FAILED,
            "Failed to write git tree object",
          ),
        };
      }

      const newTreeOid = writeTreeResult.stdout.trim();
      if (!COMMIT_OID_PATTERN.test(newTreeOid)) {
        return commitFailed(
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Git returned an invalid tree identifier",
        );
      }
      if (oldTreeOid !== null && newTreeOid === oldTreeOid) {
        return commitFailed(
          GIT_FAILURE_REASONS.NOTHING_TO_COMMIT,
          "Nothing to commit for the requested paths",
        );
      }

      // Verify exact resulting tree delta is only the target paths with mode 100644 and exact blob OIDs.
      const [newTreeEntriesInfo, shortstatResult] = await Promise.all([
        this.inspectTreeEntries(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          newTreeOid,
          inspectPaths,
        ),
        this.runRepoGit(
          resolvedStore,
          workspace,
          [
            "diff-tree",
            "-r",
            "--no-renames",
            "--no-textconv",
            "--no-ext-diff",
            "--shortstat",
            baseTreeForDiff,
            newTreeOid,
          ],
          {
            extraConfigOverrides: dynamicConfigOverrides,
            failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
            failureMessage: "Failed to verify resulting git tree delta",
          },
        ),
      ]);

      if (!newTreeEntriesInfo.ok) {
        return { status: "failed", error: newTreeEntriesInfo.error };
      }
      if (!shortstatResult.ok) {
        return {
          status: "failed",
          error: toGitFailure(
            shortstatResult,
            GIT_FAILURE_REASONS.COMMIT_FAILED,
            "Failed to verify resulting git tree delta",
          ),
        };
      }

      for (const snap of snapshots) {
        const entry = newTreeEntriesInfo.entries.get(
          snap.resolved.repoRelativePath,
        );
        if (
          entry === undefined ||
          entry.type !== "blob" ||
          entry.mode !== snap.mode ||
          entry.oid !== snap.expectedBlobOid
        ) {
          return commitFailed(
            GIT_FAILURE_REASONS.COMMIT_FAILED,
            "Resulting git tree omitted or altered a requested memory path",
          );
        }
      }

      if (
        shouldRemoveOptionalPath &&
        options.optionalRemovedPath !== undefined &&
        newTreeEntriesInfo.entries.has(
          options.optionalRemovedPath.repoRelativePath,
        )
      ) {
        return commitFailed(
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Resulting git tree did not remove the requested review path",
        );
      }

      if (
        parseShortstatChangedFiles(shortstatResult.stdout) !==
        expectedChangedCount
      ) {
        return commitFailed(
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Resulting git tree changed paths outside the requested commit scope",
        );
      }

      if (options.beforeCommit !== undefined) {
        try {
          await options.beforeCommit();
        } catch {
          return commitFailed(
            GIT_FAILURE_REASONS.COMMIT_FAILED,
            "Git commit aborted before execution",
          );
        }
        const recheck = await this.readTargetSnapshots(
          resolvedStore,
          options.expectedPresentPaths,
          objectFormat,
          snapshots,
        );
        if (!recheck.ok) {
          return { status: "failed", error: recheck.error };
        }
      }

      const commitTreeArgs =
        oldHead !== null
          ? ["commit-tree", newTreeOid, "-p", oldHead]
          : ["commit-tree", newTreeOid];
      const commitTreeResult = await this.runRepoGit(
        resolvedStore,
        workspace,
        commitTreeArgs,
        {
          identity: options.identity,
          stdin: `${options.message}\n`,
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
          failureMessage: "Failed to create git commit object",
        },
      );
      if (!commitTreeResult.ok) {
        return {
          status: "failed",
          error: toGitFailure(
            commitTreeResult,
            GIT_FAILURE_REASONS.COMMIT_FAILED,
            "Failed to create git commit object",
          ),
        };
      }

      const newCommitOid = commitTreeResult.stdout.trim();
      if (!COMMIT_OID_PATTERN.test(newCommitOid)) {
        return commitFailed(
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Git returned an invalid commit identifier",
        );
      }

      // 4. Re-verify HEAD state is unchanged, update the exact symbolic ref or detached HEAD,
      // then atomically publish the prepared index by renaming .git/index.lock to .git/index.
      const postHeadInfo = await this.readHeadState(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
      );
      if (!postHeadInfo.ok) {
        return { status: "failed", error: postHeadInfo.error };
      }
      if (!headStatesEqual(postHeadInfo.head, startHead)) {
        return commitFailed(
          GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
          "Repository HEAD changed before commit could be applied",
        );
      }

      const updateTargetRef =
        startHead.kind === "symbolic" ? startHead.refName : "HEAD";
      const expectedOldOid = oldHead ?? zeroOid;
      const updateRefResult = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["update-ref", "--no-deref", "--stdin", "-z"],
        {
          stdin: `update ${updateTargetRef}\0${newCommitOid}\0${expectedOldOid}\0`,
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
          failureMessage: "Failed to update repository reference for commit",
        },
      );

      const expectedHeadAfter: HeadState =
        startHead.kind === "symbolic"
          ? {
              kind: "symbolic",
              refName: startHead.refName,
              headOid: newCommitOid,
            }
          : {
              kind: "detached",
              headOid: newCommitOid,
            };

      const publishIndexAndReturnCommitted =
        async (): Promise<GitCommitResult> => {
          try {
            await renameWithRetry(indexLockPath, indexPath);
            lockHeld = false;
            return { status: "committed", commit: newCommitOid };
          } catch {
            // Release .git/index.lock reliably and verify HEAD + pre-transaction target
            // index entries before falling back to a single `git update-index -z --index-info`
            // invocation on the real index.
            const removed = await removeFileWithRetry(indexLockPath);
            if (!removed) {
              return {
                status: "committed",
                commit: newCommitOid,
                indexSyncError: makeIndexSyncError(),
              };
            }
            lockHeld = false;

            const [preFallbackHead, preFallbackIdxExists] = await Promise.all([
              this.readHeadState(
                resolvedStore,
                workspace,
                dynamicConfigOverrides,
              ),
              pathExistsOnDisk(indexPath),
            ]);
            if (
              !preFallbackHead.ok ||
              !headStatesEqual(preFallbackHead.head, expectedHeadAfter) ||
              preFallbackIdxExists.error ||
              (hadRealIndex && !preFallbackIdxExists.exists)
            ) {
              return {
                status: "committed",
                commit: newCommitOid,
                indexSyncError: makeIndexSyncError(),
              };
            }

            const preFallbackIndex = preFallbackIdxExists.exists
              ? await this.inspectIndexForTargetConflicts(
                  resolvedStore,
                  workspace,
                  dynamicConfigOverrides,
                  inspectPaths,
                  ignoreCase,
                )
              : {
                  ok: true as const,
                  entries: new Map<string, TreeOrIndexEntry>(),
                };
            if (!preFallbackIndex.ok) {
              return {
                status: "committed",
                commit: newCommitOid,
                indexSyncError: makeIndexSyncError(),
              };
            }
            for (const relPath of inspectPaths) {
              if (
                !entriesEqual(
                  preFallbackIndex.entries.get(relPath),
                  realIndexInfo.entries.get(relPath),
                )
              ) {
                return {
                  status: "committed",
                  commit: newCommitOid,
                  indexSyncError: makeIndexSyncError(),
                };
              }
            }

            // SPEC 11.1 accepts the small window between the pre-check above and
            // `git update-index -z --index-info` taking its own `.git/index.lock`: the
            // store is a dedicated repo serialized by Memoir's write lock, and the
            // post-check below bounds it. Every fallback add and removal runs under
            // that one git lock.
            const fallbackErr = await this.applyTargetUpdatesViaIndexInfo(
              resolvedStore,
              workspace,
              dynamicConfigOverrides,
              undefined,
              snapshots,
              options.optionalRemovedPath,
              shouldRemoveOptionalPath,
              zeroOid,
            );
            if (fallbackErr !== null) {
              return {
                status: "committed",
                commit: newCommitOid,
                indexSyncError: makeIndexSyncError(),
              };
            }

            const [postFallbackHead, postFallbackIndex] = await Promise.all([
              this.readHeadState(
                resolvedStore,
                workspace,
                dynamicConfigOverrides,
              ),
              this.inspectIndexForTargetConflicts(
                resolvedStore,
                workspace,
                dynamicConfigOverrides,
                inspectPaths,
                ignoreCase,
              ),
            ]);
            if (
              !postFallbackHead.ok ||
              !headStatesEqual(postFallbackHead.head, expectedHeadAfter) ||
              !postFallbackIndex.ok
            ) {
              return {
                status: "committed",
                commit: newCommitOid,
                indexSyncError: makeIndexSyncError(),
              };
            }
            for (const snap of snapshots) {
              const actual = postFallbackIndex.entries.get(
                snap.resolved.repoRelativePath,
              );
              if (
                !entriesEqual(actual, {
                  mode: snap.mode,
                  oid: snap.expectedBlobOid,
                })
              ) {
                return {
                  status: "committed",
                  commit: newCommitOid,
                  indexSyncError: makeIndexSyncError(),
                };
              }
            }
            if (
              shouldRemoveOptionalPath &&
              options.optionalRemovedPath !== undefined &&
              postFallbackIndex.entries.has(
                options.optionalRemovedPath.repoRelativePath,
              )
            ) {
              return {
                status: "committed",
                commit: newCommitOid,
                indexSyncError: makeIndexSyncError(),
              };
            }

            return { status: "committed", commit: newCommitOid };
          }
        };

      if (updateRefResult.ok) {
        return await publishIndexAndReturnCommitted();
      }

      // Shared outcome verification for both symbolic and detached targets after update-ref failure.
      const isAmbiguousUpdateError =
        updateRefResult.missing ||
        updateRefResult.error.reason === GIT_FAILURE_REASONS.TIMEOUT ||
        updateRefResult.error.reason === GIT_FAILURE_REASONS.OUTPUT_TOO_LARGE ||
        updateRefResult.error.exitCode === undefined;

      let observedTargetOid: string | null = null;
      let headAfter: HeadState | null = null;

      if (startHead.kind === "symbolic") {
        const refAfter = await this.readRefOid(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          startHead.refName,
        );
        if (!refAfter.ok) {
          return commitFailed(
            GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
            "Git commit outcome could not be verified from original branch reference",
          );
        }
        observedTargetOid = refAfter.oid;
      } else {
        const headAfterRes = await this.readHeadState(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
        );
        if (!headAfterRes.ok) {
          return commitFailed(
            GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
            "Git commit outcome could not be verified from HEAD state",
          );
        }
        headAfter = headAfterRes.head;
        if (headAfter.kind === "detached") {
          observedTargetOid = headAfter.headOid;
        }
      }

      if (observedTargetOid === newCommitOid) {
        return await publishIndexAndReturnCommitted();
      }

      if (observedTargetOid !== null) {
        const ancestry = await this.checkIsAncestor(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          newCommitOid,
          observedTargetOid,
        );
        if (ancestry === "yes") {
          return {
            status: "committed",
            commit: newCommitOid,
            indexSyncError: makeIndexSyncError(),
          };
        }
        if (ancestry === "error") {
          return commitFailed(
            GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
            "Git commit outcome could not be verified from reference history",
          );
        }
      }

      if (isAmbiguousUpdateError) {
        return commitFailed(
          GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
          "Git commit outcome could not be proved unapplied after ambiguous ref update error",
        );
      }

      if (headAfter === null) {
        const headAfterRes = await this.readHeadState(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
        );
        if (!headAfterRes.ok) {
          return commitFailed(
            GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
            "Git commit outcome could not be verified from HEAD state",
          );
        }
        headAfter = headAfterRes.head;
      }

      if (
        !headStatesEqual(headAfter, startHead) ||
        observedTargetOid !== oldHead
      ) {
        return commitFailed(
          GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
          "Repository HEAD changed before commit could be applied",
        );
      }

      return {
        status: "failed",
        error: toGitFailure(
          updateRefResult,
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Failed to update repository reference for commit",
        ),
      };
    } finally {
      if (lockHeld) {
        await removeFileWithRetry(indexLockPath);
      }
    }
  }

  async commitSave(
    storePath: string,
    input: SaveCommitInput,
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const message = formatSaveCommitMessage({
      writer: input.writer,
      id: input.id,
      project: input.project,
      status: input.status,
      flags: input.flags,
    });
    const identity = formatAuthorIdentity(input.writer);
    const inspected = await inspectStoreFilePath(resolvedStore, input.filePath);

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return this.handleSaveUnavailable();
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: [inspected],
          identity,
          message,
          beforeCommit: input.beforeCommit,
        }),
    );
  }

  async commitHold(
    storePath: string,
    input: HoldCommitInput,
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const message = formatHoldCommitMessage({
      writer: input.writer,
      id: input.id,
      project: input.project,
      flags: input.flags,
    });
    const identity = formatAuthorIdentity(input.writer);
    const inspected = await inspectStoreFilePath(resolvedStore, input.filePath);

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return this.handleSaveUnavailable();
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: [inspected],
          identity,
          message,
          beforeCommit: input.beforeCommit,
        }),
    );
  }

  async commitImport(
    storePath: string,
    input: ImportCommitInput,
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const importerId = assertValidImporterId(input.importerId);
    const project = assertValidProject(input.project);
    const counts = assertValidImportCounts(input.counts);

    if (!Array.isArray(input.filePaths) || input.filePaths.length === 0) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
        reason: GIT_FAILURE_REASONS.EMPTY_PATHS,
        message: "Import commit requires at least one file path",
      });
    }

    const seen = new Set<string>();
    const inspectedPaths: ResolvedStorePath[] = [];
    for (const rawPath of input.filePaths) {
      const inspected = await inspectStoreFilePath(resolvedStore, rawPath);
      const dedupeKey = CASE_INSENSITIVE_FS
        ? inspected.repoRelativePath.toLowerCase()
        : inspected.repoRelativePath;
      if (seen.has(dedupeKey)) {
        throw new GitError({
          code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
          reason: GIT_FAILURE_REASONS.INVALID_METADATA,
          message: "Import commit paths must not contain duplicates",
        });
      }
      seen.add(dedupeKey);
      inspectedPaths.push(inspected);
    }

    const expectedWrittenCount = counts.active + counts.flagged + counts.review;
    if (expectedWrittenCount !== inspectedPaths.length) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
        reason: GIT_FAILURE_REASONS.INVALID_COUNT,
        message: "Import written counts must match the number of file paths",
      });
    }

    const message = formatImportCommitMessage({ importerId, project, counts });
    const identity = formatAuthorIdentity(importerId, { allowReserved: true });

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: inspectedPaths,
          identity,
          message,
          beforeCommit: input.beforeCommit,
        }),
    );
  }

  async commitAdopt(
    storePath: string,
    input: AdoptCommitInput,
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const id = assertValidMemoryId(input.id);
    const project = assertValidProject(input.project);
    const status = assertValidSaveStatus(input.status);
    const message = formatAdoptCommitMessage({ id, project, status });
    const identity = formatAuthorIdentity("external", { allowReserved: true });
    const inspected = await inspectStoreFilePath(resolvedStore, input.filePath);

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: [inspected],
          identity,
          message,
          beforeCommit: input.beforeCommit,
        }),
    );
  }

  /** Commits the files `memoir init` writes, authored by `user`. */
  async commitInit(
    storePath: string,
    filePaths: readonly string[],
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const identity = formatAuthorIdentity("user", { allowReserved: true });
    const inspected = await Promise.all(
      filePaths.map((filePath) =>
        inspectStoreFilePath(resolvedStore, filePath),
      ),
    );

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: inspected,
          identity,
          message: INIT_COMMIT_MESSAGE,
        }),
    );
  }

  async commitCatchup(
    storePath: string,
    input: CatchupCommitInput,
  ): Promise<GitCatchupResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    if (!Array.isArray(input.entries)) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
        reason: GIT_FAILURE_REASONS.INVALID_METADATA,
        message: "Catchup entries must be an array",
      });
    }

    const seenPaths = new Set<string>();
    const grouped = new Map<string, ResolvedStorePath[]>();

    for (const entry of input.entries) {
      if (typeof entry !== "object" || entry === null) {
        throw new GitError({
          code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
          reason: GIT_FAILURE_REASONS.INVALID_METADATA,
          message: "Catchup entry must be an object",
        });
      }
      const writer = assertValidWriter(entry.writer, { allowReserved: true });
      const inspected = await inspectStoreFilePath(
        resolvedStore,
        entry.filePath,
      );
      const dedupeKey = CASE_INSENSITIVE_FS
        ? inspected.repoRelativePath.toLowerCase()
        : inspected.repoRelativePath;
      if (seenPaths.has(dedupeKey)) {
        throw new GitError({
          code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
          reason: GIT_FAILURE_REASONS.INVALID_METADATA,
          message: "Catchup entries must not contain duplicate file paths",
        });
      }
      seenPaths.add(dedupeKey);

      const list = grouped.get(writer);
      if (list === undefined) {
        grouped.set(writer, [inspected]);
      } else {
        list.push(inspected);
      }
    }

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error, commits: [] };
    }

    if (grouped.size === 0) {
      return { status: "committed", commits: [] };
    }

    const sortedWriters = sortLex([...grouped.keys()]);

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error, commits: [] }),
      async (workspace) => {
        const commits: GitCatchupCommit[] = [];

        for (const writer of sortedWriters) {
          const writerPaths = grouped
            .get(writer)!
            .sort((a, b) =>
              a.repoRelativePath < b.repoRelativePath
                ? -1
                : a.repoRelativePath > b.repoRelativePath
                  ? 1
                  : 0,
            );
          const message = formatCatchupCommitMessage({
            writer,
            count: writerPaths.length,
          });
          const identity = formatAuthorIdentity(writer, {
            allowReserved: true,
          });

          const commitResult = await this.commitWithWorkspace(
            resolvedStore,
            workspace,
            {
              expectedPresentPaths: writerPaths,
              identity,
              message,
              beforeCommit:
                input.beforeCommit !== undefined
                  ? () => input.beforeCommit!(writer)
                  : undefined,
            },
          );

          if (commitResult.status === "unavailable") {
            return { status: "unavailable" };
          }
          if (commitResult.status === "failed") {
            return {
              status: "failed",
              error: commitResult.error,
              commits,
            };
          }

          commits.push({
            writer,
            count: writerPaths.length,
            commit: commitResult.commit,
            ...(commitResult.indexSyncError !== undefined
              ? { indexSyncError: commitResult.indexSyncError }
              : {}),
          });
        }

        return {
          status: "committed",
          commits,
        };
      },
    );
  }

  async commitApprove(
    storePath: string,
    input: ApproveCommitInput,
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const id = assertValidMemoryId(input.id);
    const project = assertValidProject(input.project);
    const message = formatApproveCommitMessage({ id, project });
    const identity = formatAuthorIdentity("user", { allowReserved: true });
    const inspectedTarget = await inspectStoreFilePath(
      resolvedStore,
      input.filePath,
    );

    let optionalRemovedPath: ResolvedStorePath | undefined;
    if (input.removedReviewPath !== undefined) {
      const resolvedRemoved = resolveStoreFilePath(
        resolvedStore,
        input.removedReviewPath,
      );
      const sameApprovalPath = CASE_INSENSITIVE_FS
        ? resolvedRemoved.repoRelativePath.toLowerCase() ===
          inspectedTarget.repoRelativePath.toLowerCase()
        : resolvedRemoved.repoRelativePath === inspectedTarget.repoRelativePath;
      if (sameApprovalPath) {
        throw new GitError({
          code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
          reason: GIT_FAILURE_REASONS.INVALID_METADATA,
          message: "Approval target and removed review paths must differ",
        });
      }
      const inspectedRemoved = await inspectStoreFilePath(
        resolvedStore,
        input.removedReviewPath,
      );
      if (!inspectedRemoved.exists) {
        optionalRemovedPath = resolvedRemoved;
      }
    }

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: [inspectedTarget],
          optionalRemovedPath,
          identity,
          message,
          beforeCommit: input.beforeCommit,
        }),
    );
  }

  /** Commits the removal of one tracked memory file, authored by `user`. */
  async commitRemove(
    storePath: string,
    input: RemoveCommitInput,
  ): Promise<GitCommitResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const message =
      input.kind === "reject"
        ? formatRejectCommitMessage(input.id)
        : formatDeleteCommitMessage({ id: input.id, project: input.project });
    const identity = formatAuthorIdentity("user", { allowReserved: true });
    const removed = await inspectStoreFilePath(
      resolvedStore,
      input.removedPath,
    );
    if (removed.exists) {
      throw new GitError({
        code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
        reason: GIT_FAILURE_REASONS.INVALID_METADATA,
        message: "Removed path must already be deleted",
      });
    }

    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail(
      (error) => ({ status: "failed", error }),
      (workspace) =>
        this.commitWithWorkspace(resolvedStore, workspace, {
          expectedPresentPaths: [],
          optionalRemovedPath: removed,
          identity,
          message,
          beforeCommit: input.beforeCommit,
        }),
    );
  }

  /**
   * Lists committed HEAD blob entries (`mode` + `oid`) via a single `git ls-tree`
   * without reading live working-tree files, enabling single-pass worker rebuilds.
   */
  async getHeadBlobs(storePath: string): Promise<
    | { readonly status: "unavailable" }
    | { readonly status: "failed"; readonly error: GitError }
    | {
        readonly status: "ok";
        readonly objectFormat: GitObjectFormat;
        readonly headBlobs: Map<
          string,
          { readonly mode: string; readonly oid: string }
        >;
      }
  > {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    type HeadBlobsResult =
      | { readonly status: "unavailable" }
      | { readonly status: "failed"; readonly error: GitError }
      | {
          readonly status: "ok";
          readonly objectFormat: GitObjectFormat;
          readonly headBlobs: Map<
            string,
            { readonly mode: string; readonly oid: string }
          >;
        };
    return this.withWorkspaceOrFail<HeadBlobsResult>(
      (error) => ({ status: "failed", error }),
      async (workspace) => {
        const ensureResult = await this.ensureRepoWithWorkspace(
          resolvedStore,
          workspace,
        );
        if (ensureResult.status === "unavailable") {
          return { status: "unavailable" as const };
        }
        if (ensureResult.status === "failed") {
          return { status: "failed" as const, error: ensureResult.error };
        }

        const { objectFormat, dynamicConfigOverrides } = ensureResult;
        const headInfo = await this.readRefOid(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          "HEAD",
        );
        if (!headInfo.ok) {
          return { status: "failed" as const, error: headInfo.error };
        }

        const headBlobs = new Map<
          string,
          { readonly mode: string; readonly oid: string }
        >();
        if (headInfo.oid !== null) {
          const treeResult = await this.runRepoGit(
            resolvedStore,
            workspace,
            ["ls-tree", "-r", "-z", "HEAD"],
            {
              extraConfigOverrides: dynamicConfigOverrides,
              failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
              failureMessage: "Failed to list committed store files",
            },
          );
          if (!treeResult.ok) {
            return {
              status: "failed" as const,
              error: toGitFailure(
                treeResult,
                GIT_FAILURE_REASONS.STATUS_FAILED,
                "Failed to list committed store files",
              ),
            };
          }
          const parsedTree = parseLsTreeEntries(treeResult.stdout);
          if (!parsedTree.ok) {
            return {
              status: "failed" as const,
              error: new GitError({
                code: GIT_ERROR_CODES.GIT_FAILED,
                reason: GIT_FAILURE_REASONS.STATUS_FAILED,
                message: "Failed to parse committed store files",
              }),
            };
          }
          for (const [k, v] of parsedTree.entries) {
            if (v.type === "blob") {
              headBlobs.set(k, { mode: v.mode, oid: v.oid });
            }
          }
        }
        return { status: "ok" as const, objectFormat, headBlobs };
      },
    );
  }

  async getReconciliationFacts(
    storePath: string,
  ): Promise<GitReconciliationResult> {
    const resolvedStore = await assertStoreDirectoryExists(storePath);
    const probeState = await this.probeOrFail();
    if (probeState.state === "unavailable") {
      return { status: "unavailable" };
    }
    if (probeState.state === "failed") {
      return { status: "failed", error: probeState.error };
    }

    return this.withWorkspaceOrFail<GitReconciliationResult>(
      (error) => ({ status: "failed", error }),
      async (workspace) => {
        const ensureResult = await this.ensureRepoWithWorkspace(
          resolvedStore,
          workspace,
        );
        if (ensureResult.status === "unavailable") {
          return { status: "unavailable" };
        }
        if (ensureResult.status === "failed") {
          return { status: "failed", error: ensureResult.error };
        }

        const { objectFormat, dynamicConfigOverrides } = ensureResult;
        const headInfo = await this.readRefOid(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          "HEAD",
        );
        if (!headInfo.ok) {
          return { status: "failed", error: headInfo.error };
        }

        const headOid = headInfo.oid;
        let headBlobs = new Map<string, TreeOrIndexEntry>();

        if (headOid !== null) {
          const treeResult = await this.runRepoGit(
            resolvedStore,
            workspace,
            ["ls-tree", "-r", "-z", "HEAD"],
            {
              extraConfigOverrides: dynamicConfigOverrides,
              failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
              failureMessage: "Failed to list committed store files",
            },
          );
          if (!treeResult.ok) {
            return {
              status: "failed",
              error: toGitFailure(
                treeResult,
                GIT_FAILURE_REASONS.STATUS_FAILED,
                "Failed to list committed store files",
              ),
            };
          }
          const parsedTree = parseLsTreeEntries(treeResult.stdout);
          if (!parsedTree.ok) {
            return {
              status: "failed",
              error: new GitError({
                code: GIT_ERROR_CODES.GIT_FAILED,
                reason: GIT_FAILURE_REASONS.STATUS_FAILED,
                message: "Failed to parse committed store files",
              }),
            };
          }
          headBlobs = new Map<string, TreeOrIndexEntry>();
          for (const [k, v] of parsedTree.entries) {
            if (v.type === "blob") {
              headBlobs.set(k, { mode: v.mode, oid: v.oid });
            }
          }
        }

        let liveFiles: string[];
        try {
          liveFiles = await walkLiveStoreFiles(resolvedStore);
        } catch {
          return {
            status: "failed",
            error: new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.STATUS_FAILED,
              message: "Failed to scan store files for reconciliation",
            }),
          };
        }

        const liveSet = new Set<string>(liveFiles);
        const untracked: string[] = [];
        const modifiedSinceCommit: string[] = [];
        const deletedSinceCommit: string[] = [];

        const trackedToCheck: {
          readonly repoRel: string;
          readonly headEntry: TreeOrIndexEntry;
        }[] = [];
        for (const repoRel of liveFiles) {
          const headEntry = headBlobs.get(repoRel);
          if (headEntry === undefined) {
            untracked.push(repoRel);
          } else {
            trackedToCheck.push({ repoRel, headEntry });
          }
        }

        const READ_CONCURRENCY = 32;
        let nextCheckIndex = 0;
        let readFailed = false;
        const workerCount = Math.min(READ_CONCURRENCY, trackedToCheck.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            for (;;) {
              if (readFailed) return;
              const idx = nextCheckIndex;
              nextCheckIndex += 1;
              if (idx >= trackedToCheck.length) return;
              const { repoRel, headEntry } = trackedToCheck[idx]!;
              const absPath = path.resolve(
                resolvedStore,
                ...repoRel.split("/"),
              );
              try {
                const rawBytes = await fs.readFile(absPath);
                const liveOid = computeGitBlobOid(rawBytes, objectFormat);
                if (
                  headEntry.mode !== REGULAR_FILE_MODE ||
                  liveOid !== headEntry.oid
                ) {
                  modifiedSinceCommit.push(repoRel);
                }
              } catch (error) {
                if (extractOsCode(error) === "ENOENT") {
                  deletedSinceCommit.push(repoRel);
                } else {
                  readFailed = true;
                  return;
                }
              }
            }
          }),
        );
        if (readFailed) {
          return {
            status: "failed",
            error: new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.STATUS_FAILED,
              message: "Failed to read store file during reconciliation",
            }),
          };
        }

        for (const headRel of headBlobs.keys()) {
          if (!liveSet.has(headRel)) {
            deletedSinceCommit.push(headRel);
          }
        }

        return {
          status: "ok",
          facts: {
            hasHead: headOid !== null,
            untracked: sortLex(untracked),
            modifiedSinceCommit: sortLex(modifiedSinceCommit),
            deletedSinceCommit: sortLex(deletedSinceCommit),
          },
        };
      },
    );
  }
}

export function createStoreGit(options?: StoreGitOptions): StoreGit {
  return new StoreGit(options);
}
