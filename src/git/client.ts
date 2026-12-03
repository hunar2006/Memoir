import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  formatAdoptCommitMessage,
  formatApproveCommitMessage,
  formatAuthorIdentity,
  formatCatchupCommitMessage,
  formatHoldCommitMessage,
  formatImportCommitMessage,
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
  hasControlCharacters,
  inspectStoreFilePath,
  resolveStoreFilePath,
  type ResolvedStorePath,
} from "./validate.js";

const COMMIT_OID_PATTERN = /^[0-9a-f]{40,64}$/;
const STAGE_LINE_PATTERN = /^([0-7]{6}) ([0-9a-f]{40,64}) ([0-3])\t(.+)$/;
const LS_TREE_LINE_PATTERN =
  /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})\t(.+)$/;

const MAX_ARGV_PATH_CHARS = 8_000;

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
]);

type GitObjectFormat = "sha1" | "sha256";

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
  if (process.platform === "win32") {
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

function parseStagedEntries(stdout: string): Map<string, TreeOrIndexEntry> {
  const entries = new Map<string, TreeOrIndexEntry>();
  if (stdout.length === 0) {
    return entries;
  }
  for (const record of stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const match = STAGE_LINE_PATTERN.exec(record);
    if (!match) {
      continue;
    }
    const mode = match[1]!;
    const oid = match[2]!;
    const stage = match[3]!;
    const filePath = match[4]!;
    if (stage === "0") {
      entries.set(filePath, { mode, oid });
    }
  }
  return entries;
}

function parseLsTreeBlobs(stdout: string): Map<string, TreeOrIndexEntry> {
  const entries = new Map<string, TreeOrIndexEntry>();
  if (stdout.length === 0) {
    return entries;
  }
  for (const record of stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const match = LS_TREE_LINE_PATTERN.exec(record);
    if (!match) {
      continue;
    }
    const mode = match[1]!;
    const type = match[2]!;
    const oid = match[3]!;
    const filePath = match[4]!;
    if (type === "blob") {
      entries.set(filePath, { mode, oid });
    }
  }
  return entries;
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

function extractOsCode(error: unknown): string | undefined {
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

async function needsFullLocalConfigAudit(gitDirPath: string): Promise<boolean> {
  const worktreeCfg = await pathExistsOnDisk(
    path.join(gitDirPath, "config.worktree"),
  );
  if (worktreeCfg.error || worktreeCfg.exists) {
    return true;
  }

  let rawConfig: string;
  try {
    rawConfig = await fs.readFile(path.join(gitDirPath, "config"), "utf8");
  } catch {
    return true;
  }

  if (
    /include|filter|diff|merge|credential|gpg|worktree|extension/i.test(
      rawConfig,
    )
  ) {
    return true;
  }

  for (const rawLine of rawConfig.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^bare\b/i.test(trimmed) && !/^bare\s*=\s*false$/i.test(trimmed)) {
      return true;
    }
  }

  return false;
}

function parseAndAuditLocalConfig(
  stdout: string,
):
  | { readonly ok: true; readonly overrides: readonly string[] }
  | { readonly ok: false; readonly error: GitError } {
  const overrides = new Set<string>();

  for (const entry of stdout.split("\0")) {
    if (entry.length === 0) {
      continue;
    }
    const newlineIdx = entry.indexOf("\n");
    const key = newlineIdx === -1 ? entry : entry.slice(0, newlineIdx);
    const value = newlineIdx === -1 ? "" : entry.slice(newlineIdx + 1);

    if (key === "core.bare" && value.trim().toLowerCase() === "true") {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Bare git repository cannot be used as a memory store",
        }),
      };
    }

    if (key === "core.worktree" && value.trim().length > 0) {
      return {
        ok: false,
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store repository must not redirect core.worktree",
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

  return { ok: true, overrides: [...overrides] };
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
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
      failureReason: options.failureReason,
      failureMessage: options.failureMessage,
    });
  }

  private async verifyRepoIsolation(
    resolvedStore: string,
    workspace: TempGitWorkspace,
  ): Promise<
    | {
        readonly ok: true;
        readonly objectFormat: GitObjectFormat;
        readonly dynamicConfigOverrides: readonly string[];
      }
    | { readonly ok: false; readonly error: GitError }
  > {
    const gitDirPath = path.join(resolvedStore, ".git");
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

    for (const redirectFile of ["commondir", "gitdir"]) {
      const check = await pathExistsOnDisk(path.join(gitDirPath, redirectFile));
      if (check.error || check.exists) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
            message:
              "Store .git directory must not redirect to another repository",
          }),
        };
      }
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
      const realStore = await fs.realpath(resolvedStore);
      const expectedGitDir = path.join(realStore, ".git");
      const realTopLevel = await fs.realpath(topLevel);
      const realGitDir = await fs.realpath(absGitDir);
      const realCommonDir = await fs.realpath(
        path.resolve(resolvedStore, commonDir),
      );

      if (
        !normalizePathEqual(realStore, realTopLevel) ||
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

    const auditRequired = await needsFullLocalConfigAudit(gitDirPath);
    if (!auditRequired) {
      return { ok: true, objectFormat, dynamicConfigOverrides: [] };
    }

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

    return {
      ok: true,
      objectFormat,
      dynamicConfigOverrides: audited.overrides,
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

  private async checkRepoMarkersAndLock(
    resolvedStore: string,
  ): Promise<GitError | null> {
    const gitDir = path.join(resolvedStore, ".git");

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

    const lockCheck = await pathExistsOnDisk(path.join(gitDir, "index.lock"));
    if (lockCheck.error || lockCheck.exists) {
      return new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.INDEX_LOCKED,
        message: "Git index is locked by another operation",
      });
    }

    return null;
  }

  private async checkUnmergedEntries(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
  ): Promise<GitError | null> {
    const unmergedResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["ls-files", "--unmerged", "-z"],
      {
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

  private async readHeadOnly(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly headOid: string | null }
    | { readonly ok: false; readonly error: GitError }
  > {
    const headCheck = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to check repository HEAD state",
      },
    );

    if (headCheck.ok) {
      const headOid = headCheck.stdout.trim();
      if (!COMMIT_OID_PATTERN.test(headOid)) {
        return {
          ok: false,
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STATUS_FAILED,
            message: "Git returned an invalid HEAD identifier",
          }),
        };
      }
      return { ok: true, headOid };
    }

    if (!headCheck.missing && headCheck.error.exitCode === 1) {
      return { ok: true, headOid: null };
    }

    return {
      ok: false,
      error: toGitFailure(
        headCheck,
        GIT_FAILURE_REASONS.STATUS_FAILED,
        "Failed to check repository HEAD state",
      ),
    };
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

  private async inspectRealIndexEntries(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    paths: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly entries: Map<string, TreeOrIndexEntry> }
    | { readonly ok: false; readonly error: GitError }
  > {
    const entries = new Map<string, TreeOrIndexEntry>();
    const maxStdoutBytes = Math.max(
      128,
      Math.floor(this.maxBufferBytes * 0.65),
    );
    const chunks = chunkPathsForCommand(
      paths,
      MAX_ARGV_PATH_CHARS,
      200,
      90,
      maxStdoutBytes,
    );

    for (const chunk of chunks) {
      const result = await this.runRepoGit(
        resolvedStore,
        workspace,
        ["ls-files", "--stage", "-z", "--", ...chunk],
        {
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
          failureMessage: "Failed to inspect git index state",
        },
      );
      if (!result.ok) {
        return {
          ok: false,
          error: toGitFailure(
            result,
            GIT_FAILURE_REASONS.STATUS_FAILED,
            "Failed to inspect git index state",
          ),
        };
      }
      for (const [k, v] of parseStagedEntries(result.stdout)) {
        entries.set(k, v);
      }
    }

    return { ok: true, entries };
  }

  private async inspectHeadTreeEntries(
    resolvedStore: string,
    workspace: TempGitWorkspace,
    dynamicConfigOverrides: readonly string[],
    paths: readonly string[],
  ): Promise<
    | { readonly ok: true; readonly entries: Map<string, TreeOrIndexEntry> }
    | { readonly ok: false; readonly error: GitError }
  > {
    const entries = new Map<string, TreeOrIndexEntry>();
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
        ["ls-tree", "-r", "-z", "HEAD", "--", ...chunk],
        {
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
          failureMessage: "Failed to inspect HEAD tree entries",
        },
      );
      if (!result.ok) {
        return {
          ok: false,
          error: toGitFailure(
            result,
            GIT_FAILURE_REASONS.STATUS_FAILED,
            "Failed to inspect HEAD tree entries",
          ),
        };
      }
      for (const [k, v] of parseLsTreeBlobs(result.stdout)) {
        entries.set(k, v);
      }
    }

    return { ok: true, entries };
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

    const { objectFormat, dynamicConfigOverrides } = ensureResult;
    const zeroOid = zeroOidForFormat(objectFormat);

    const markerError = await this.checkRepoMarkersAndLock(resolvedStore);
    if (markerError !== null) {
      return { status: "failed", error: markerError };
    }

    const inspectPaths = [
      ...options.expectedPresentPaths.map((p) => p.repoRelativePath),
      ...(options.optionalRemovedPath !== undefined
        ? [options.optionalRemovedPath.repoRelativePath]
        : []),
    ];

    const indexExistsCheck = await pathExistsOnDisk(
      path.join(resolvedStore, ".git", "index"),
    );
    const hasRealIndex = indexExistsCheck.error || indexExistsCheck.exists;

    const [unmergedError, headInfo, realIndexInfo] = await Promise.all([
      hasRealIndex
        ? this.checkUnmergedEntries(
            resolvedStore,
            workspace,
            dynamicConfigOverrides,
          )
        : Promise.resolve(null),
      this.readHeadOnly(resolvedStore, workspace, dynamicConfigOverrides),
      hasRealIndex
        ? this.inspectRealIndexEntries(
            resolvedStore,
            workspace,
            dynamicConfigOverrides,
            inspectPaths,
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

    const oldHead = headInfo.headOid;
    let oldTreeOid: string | null = null;
    let headTreeEntries = new Map<string, TreeOrIndexEntry>();
    if (oldHead !== null) {
      const [treeOidInfo, headTreeInfo] = await Promise.all([
        this.readCommitTreeOid(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
          oldHead,
        ),
        this.inspectHeadTreeEntries(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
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
    }

    const snapshots: TargetFileSnapshot[] = [];
    for (const target of options.expectedPresentPaths) {
      let inspected: Awaited<ReturnType<typeof inspectStoreFilePath>>;
      try {
        inspected = await inspectStoreFilePath(
          resolvedStore,
          target.absolutePath,
        );
      } catch {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STAGE_FAILED,
            message: "Target memory file could not be verified before staging",
          }),
        };
      }

      if (!inspected.exists) {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STAGE_FAILED,
            message: "Target memory file does not exist",
          }),
        };
      }

      let rawBytes: Buffer;
      let fileMode = "100644";
      try {
        rawBytes = await fs.readFile(target.absolutePath);
        if (process.platform === "win32") {
          fileMode =
            headTreeEntries.get(target.repoRelativePath)?.mode ?? "100644";
        } else {
          const stat = await fs.lstat(target.absolutePath);
          fileMode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
        }
      } catch {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.STAGE_FAILED,
            message: "Failed to read target memory file for git staging",
          }),
        };
      }

      const expectedBlobOid = computeGitBlobOid(rawBytes, objectFormat);
      const headEntry = headTreeEntries.get(target.repoRelativePath);
      const idxEntry = realIndexInfo.entries.get(target.repoRelativePath);

      const stagedDiffersFromHead = idxEntry?.oid !== headEntry?.oid;
      if (
        stagedDiffersFromHead &&
        (idxEntry === undefined || idxEntry.oid !== expectedBlobOid)
      ) {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
            message: "Target path is already staged with different content",
          }),
        };
      }

      snapshots.push({
        resolved: target,
        mode: fileMode,
        expectedBlobOid,
      });
    }

    let shouldRemoveOptionalPath = false;
    if (options.optionalRemovedPath !== undefined) {
      const remRel = options.optionalRemovedPath.repoRelativePath;
      const remHead = headTreeEntries.get(remRel);
      const remIdx = realIndexInfo.entries.get(remRel);

      if (remHead !== undefined) {
        if (remIdx !== undefined && remIdx.oid !== remHead.oid) {
          return {
            status: "failed",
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
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
            message:
              "Removed review path is staged as uncommitted content in index",
          }),
        };
      }
    }

    // Hash target bytes into object DB and seed private temp index from HEAD in parallel.
    await fs.rm(workspace.tempIndexFile, { force: true }).catch(() => {});

    const [hashError, readTreeResult] = await Promise.all([
      this.hashTargetBlobs(
        resolvedStore,
        workspace,
        dynamicConfigOverrides,
        snapshots,
      ),
      oldHead !== null
        ? this.runRepoGit(resolvedStore, workspace, ["read-tree", oldHead], {
            indexFile: workspace.tempIndexFile,
            extraConfigOverrides: dynamicConfigOverrides,
            failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
            failureMessage:
              "Failed to initialize temporary git index from HEAD",
          })
        : Promise.resolve({ ok: true as const, stdout: "" }),
    ]);

    if (hashError !== null) {
      return { status: "failed", error: hashError };
    }
    if (!readTreeResult.ok) {
      return {
        status: "failed",
        error: toGitFailure(
          readTreeResult,
          GIT_FAILURE_REASONS.STAGE_FAILED,
          "Failed to initialize temporary git index from HEAD",
        ),
      };
    }

    const indexInfoParts: string[] = snapshots.map(
      (snap) =>
        `${snap.mode} ${snap.expectedBlobOid}\t${snap.resolved.repoRelativePath}\0`,
    );
    if (shouldRemoveOptionalPath && options.optionalRemovedPath !== undefined) {
      indexInfoParts.push(
        `0 ${zeroOid}\t${options.optionalRemovedPath.repoRelativePath}\0`,
      );
    }
    const indexInfoPayload = indexInfoParts.join("");

    const updateTempIndexResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["update-index", "-z", "--index-info"],
      {
        indexFile: workspace.tempIndexFile,
        stdin: indexInfoPayload,
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
        failureMessage: "Failed to stage memory files in temporary git index",
      },
    );
    if (!updateTempIndexResult.ok) {
      return {
        status: "failed",
        error: toGitFailure(
          updateTempIndexResult,
          GIT_FAILURE_REASONS.STAGE_FAILED,
          "Failed to stage memory files in temporary git index",
        ),
      };
    }

    const writeTreeResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["write-tree"],
      {
        indexFile: workspace.tempIndexFile,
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
      return {
        status: "failed",
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
          message: "Git returned an invalid tree identifier",
        }),
      };
    }

    if (oldTreeOid !== null && newTreeOid === oldTreeOid) {
      return {
        status: "failed",
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.NOTHING_TO_COMMIT,
          message: "Nothing to commit for the requested paths",
        }),
      };
    }

    if (options.beforeCommit !== undefined) {
      try {
        await options.beforeCommit();
      } catch {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
            message: "Git commit aborted before execution",
          }),
        };
      }
    }

    // Re-verify targets exist and bytes did not change, and no lock/merge appeared.
    for (const snap of snapshots) {
      let inspected: Awaited<ReturnType<typeof inspectStoreFilePath>>;
      try {
        inspected = await inspectStoreFilePath(
          resolvedStore,
          snap.resolved.absolutePath,
        );
      } catch {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
            message: "Staged memory file became invalid before git commit",
          }),
        };
      }

      if (!inspected.exists) {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
            message: "Staged memory file disappeared before git commit",
          }),
        };
      }

      let currentBytes: Buffer;
      try {
        currentBytes = await fs.readFile(snap.resolved.absolutePath);
      } catch {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
            message: "Staged memory file could not be verified before commit",
          }),
        };
      }

      const currentOid = computeGitBlobOid(currentBytes, objectFormat);
      if (currentOid !== snap.expectedBlobOid) {
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.TARGET_CHANGED,
            message: "Target memory file changed before git commit",
          }),
        };
      }
    }

    const postStageMarkerError =
      await this.checkRepoMarkersAndLock(resolvedStore);
    if (postStageMarkerError !== null) {
      return { status: "failed", error: postStageMarkerError };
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
      return {
        status: "failed",
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
          message: "Git returned an invalid commit identifier",
        }),
      };
    }

    // Single atomic commit step: compare-and-swap HEAD from oldHead (or zeroOid) to newCommitOid.
    const updateRefResult = await this.runRepoGit(
      resolvedStore,
      workspace,
      ["update-ref", "HEAD", newCommitOid, oldHead ?? zeroOid],
      {
        extraConfigOverrides: dynamicConfigOverrides,
        failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
        failureMessage: "Failed to update repository HEAD for commit",
      },
    );

    // Always decide the outcome from actual repository HEAD state.
    const headAfterCheck = await this.readHeadOnly(
      resolvedStore,
      workspace,
      dynamicConfigOverrides,
    );

    if (!headAfterCheck.ok) {
      return {
        status: "failed",
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE,
          message: "Git commit outcome could not be verified from HEAD state",
        }),
      };
    }

    if (headAfterCheck.headOid === newCommitOid) {
      // Verified committed! Update only the committed paths in the real index.
      await this.runRepoGit(
        resolvedStore,
        workspace,
        ["update-index", "-z", "--index-info"],
        {
          stdin: indexInfoPayload,
          extraConfigOverrides: dynamicConfigOverrides,
          failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
          failureMessage: "Failed to synchronize real git index after commit",
        },
      );

      return {
        status: "committed",
        commit: newCommitOid,
      };
    }

    if (headAfterCheck.headOid === oldHead) {
      return {
        status: "failed",
        error: updateRefResult.ok
          ? new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
              message: "Repository HEAD did not advance after commit",
            })
          : toGitFailure(
              updateRefResult,
              GIT_FAILURE_REASONS.COMMIT_FAILED,
              "Failed to update repository HEAD for commit",
            ),
      };
    }

    return {
      status: "failed",
      error: new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
        message: "Repository HEAD changed before commit could be applied",
      }),
    };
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
      if (seen.has(inspected.repoRelativePath)) {
        throw new GitError({
          code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
          reason: GIT_FAILURE_REASONS.INVALID_METADATA,
          message: "Import commit paths must not contain duplicates",
        });
      }
      seen.add(inspected.repoRelativePath);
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
      if (seenPaths.has(inspected.repoRelativePath)) {
        throw new GitError({
          code: GIT_ERROR_CODES.INVALID_GIT_INPUT,
          reason: GIT_FAILURE_REASONS.INVALID_METADATA,
          message: "Catchup entries must not contain duplicate file paths",
        });
      }
      seenPaths.add(inspected.repoRelativePath);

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
      if (
        resolvedRemoved.repoRelativePath === inspectedTarget.repoRelativePath
      ) {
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
        const headInfo = await this.readHeadOnly(
          resolvedStore,
          workspace,
          dynamicConfigOverrides,
        );
        if (!headInfo.ok) {
          return { status: "failed", error: headInfo.error };
        }

        const { headOid } = headInfo;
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
          headBlobs = parseLsTreeBlobs(treeResult.stdout);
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

        for (const repoRel of liveFiles) {
          const headEntry = headBlobs.get(repoRel);
          if (headEntry === undefined) {
            untracked.push(repoRel);
            continue;
          }

          const absPath = path.resolve(resolvedStore, ...repoRel.split("/"));
          try {
            const rawBytes = await fs.readFile(absPath);
            const liveOid = computeGitBlobOid(rawBytes, objectFormat);
            if (liveOid !== headEntry.oid) {
              modifiedSinceCommit.push(repoRel);
            }
          } catch (error) {
            if (extractOsCode(error) === "ENOENT") {
              deletedSinceCommit.push(repoRel);
            } else {
              return {
                status: "failed",
                error: new GitError({
                  code: GIT_ERROR_CODES.GIT_FAILED,
                  reason: GIT_FAILURE_REASONS.STATUS_FAILED,
                  message: "Failed to read store file during reconciliation",
                }),
              };
            }
          }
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
