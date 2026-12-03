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
  withEmptyHooksDir,
  type HermeticGitRunResult,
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
  inspectStoreFilePath,
  resolveStoreFilePath,
  type ResolvedStorePath,
} from "./validate.js";

const COMMIT_OID_PATTERN = /^[0-9a-f]{40,64}$/;
const STAGE_LINE_PATTERN = /^([0-7]{6}) ([0-9a-f]{40,64}) ([0-3])\t(.+)$/;

interface StagedIndexEntry {
  readonly mode: string;
  readonly oid: string;
}

function normalizePathEqual(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (process.platform === "win32") {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}

function parseStagedEntries(stdout: string): Map<string, StagedIndexEntry> {
  const entries = new Map<string, StagedIndexEntry>();
  if (stdout.length === 0) {
    return entries;
  }
  const records = stdout.split("\0");
  for (const record of records) {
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

function parseNulPaths(stdout: string): string[] {
  if (stdout.length === 0) {
    return [];
  }
  return stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function parseNameStatusZ(stdout: string): {
  readonly modified: string[];
  readonly deleted: string[];
} {
  const modified: string[] = [];
  const deleted: string[] = [];
  if (stdout.length === 0) {
    return { modified, deleted };
  }
  const tokens = stdout.split("\0");
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]!;
    const filePath = tokens[i + 1]!;
    if (status.length === 0 || filePath.length === 0) {
      continue;
    }
    if (status.startsWith("D")) {
      deleted.push(filePath);
    } else {
      modified.push(filePath);
    }
  }
  modified.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  deleted.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { modified, deleted };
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

export class StoreGit {
  private readonly gitExecutable: string;
  private readonly env?: Readonly<Record<string, string | undefined>>;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly stderr: (line: string) => void;
  private availabilityPromise: Promise<GitProbeResult> | null = null;
  private unavailableWarningEmitted = false;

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
  }

  async probe(): Promise<GitProbeResult> {
    if (this.availabilityPromise !== null) {
      return this.availabilityPromise;
    }

    const pending = this.runProbe();
    this.availabilityPromise = pending;
    try {
      return await pending;
    } catch (error) {
      this.availabilityPromise = null;
      throw error;
    }
  }

  private async runProbe(): Promise<GitProbeResult> {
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
      return { available: true };
    }
    if (result.missing) {
      return { available: false };
    }
    throw result.error;
  }

  private async probeOrFail(): Promise<
    | { readonly state: "available" }
    | { readonly state: "unavailable" }
    | { readonly state: "failed"; readonly error: GitError }
  > {
    try {
      const probeResult = await this.probe();
      if (!probeResult.available) {
        return { state: "unavailable" };
      }
      return { state: "available" };
    } catch (error) {
      if (error instanceof GitError) {
        return { state: "failed", error };
      }
      return {
        state: "failed",
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.EXEC_FAILED,
          message: "Failed to probe git availability",
        }),
      };
    }
  }

  private handleSaveUnavailable(): GitCommitResult {
    if (!this.unavailableWarningEmitted) {
      this.unavailableWarningEmitted = true;
      this.stderr(GIT_UNAVAILABLE_STDERR_LINE);
      return {
        status: "unavailable",
        warning: GIT_UNAVAILABLE_WARNING,
      };
    }
    return { status: "unavailable" };
  }

  private runRepoGit(
    cwd: string,
    hooksPath: string,
    args: readonly string[],
    options: {
      readonly identity?: GitAuthorIdentity;
      readonly failureReason: GitFailureReason;
      readonly failureMessage: string;
    },
  ): Promise<HermeticGitRunResult> {
    return runHermeticGit({
      gitExecutable: this.gitExecutable,
      cwd,
      hooksPath,
      args,
      env: this.env,
      identity: options.identity,
      includeRepoOverrides: true,
      timeoutMs: this.timeoutMs,
      maxBufferBytes: this.maxBufferBytes,
      failureReason: options.failureReason,
      failureMessage: options.failureMessage,
    });
  }

  private async verifyRepoTopLevel(
    resolvedStore: string,
    hooksPath: string,
  ): Promise<GitError | null> {
    const topLevelResult = await this.runRepoGit(
      resolvedStore,
      hooksPath,
      ["rev-parse", "--show-toplevel"],
      {
        failureReason: GIT_FAILURE_REASONS.REPO_MISMATCH,
        failureMessage: "Failed to verify git repository root",
      },
    );

    if (!topLevelResult.ok) {
      return toGitFailure(
        topLevelResult,
        GIT_FAILURE_REASONS.REPO_MISMATCH,
        "Failed to verify git repository root",
      );
    }

    const reportedTopLevel = topLevelResult.stdout.trim();
    if (reportedTopLevel.length === 0) {
      return new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
        message: "Git repository root could not be resolved",
      });
    }

    try {
      const realStore = await fs.realpath(resolvedStore);
      const realTopLevel = await fs.realpath(reportedTopLevel);
      if (!normalizePathEqual(realStore, realTopLevel)) {
        return new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
          message: "Store directory is not the git repository root",
        });
      }
      return null;
    } catch {
      return new GitError({
        code: GIT_ERROR_CODES.GIT_FAILED,
        reason: GIT_FAILURE_REASONS.REPO_MISMATCH,
        message: "Failed to confirm git repository root path",
      });
    }
  }

  private async ensureRepoWithHooks(
    resolvedStore: string,
    hooksPath: string,
  ): Promise<GitEnsureRepoResult> {
    const gitMarkerPath = path.join(resolvedStore, ".git");
    let hasLocalGitMarker = true;

    try {
      await fs.lstat(gitMarkerPath);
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
      const initResult = await this.runRepoGit(
        resolvedStore,
        hooksPath,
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

    const verifyError = await this.verifyRepoTopLevel(resolvedStore, hooksPath);
    if (verifyError !== null) {
      return { status: "failed", error: verifyError };
    }

    return {
      status: "ready",
      initialized: !hasLocalGitMarker,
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

    return withEmptyHooksDir((hooksPath) =>
      this.ensureRepoWithHooks(resolvedStore, hooksPath),
    );
  }

  private async restoreIndexPaths(
    resolvedStore: string,
    hooksPath: string,
    repoPaths: readonly string[],
    preStageSnapshot: ReadonlyMap<string, StagedIndexEntry>,
  ): Promise<void> {
    const toRemove: string[] = [];
    const toRestore: Array<{
      readonly filePath: string;
      readonly entry: StagedIndexEntry;
    }> = [];

    for (const filePath of repoPaths) {
      const previous = preStageSnapshot.get(filePath);
      if (previous === undefined) {
        toRemove.push(filePath);
      } else {
        toRestore.push({ filePath, entry: previous });
      }
    }

    if (toRemove.length > 0) {
      await this.runRepoGit(
        resolvedStore,
        hooksPath,
        ["update-index", "--force-remove", "--", ...toRemove],
        {
          failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
          failureMessage: "Failed to restore git index after failed commit",
        },
      );
    }

    for (const item of toRestore) {
      await this.runRepoGit(
        resolvedStore,
        hooksPath,
        [
          "update-index",
          "--cacheinfo",
          item.entry.mode,
          item.entry.oid,
          item.filePath,
        ],
        {
          failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
          failureMessage:
            "Failed to restore git index entry after failed commit",
        },
      );
    }
  }

  private async stageAndCommitWithHooks(
    resolvedStore: string,
    hooksPath: string,
    options: {
      readonly expectedPresentPaths: readonly ResolvedStorePath[];
      readonly optionalRemovedPath?: ResolvedStorePath;
      readonly identity: GitAuthorIdentity;
      readonly message: string;
      readonly beforeCommit?: () => void | Promise<void>;
    },
  ): Promise<GitCommitResult> {
    const ensureResult = await this.ensureRepoWithHooks(
      resolvedStore,
      hooksPath,
    );
    if (ensureResult.status === "unavailable") {
      return { status: "unavailable" };
    }
    if (ensureResult.status === "failed") {
      return { status: "failed", error: ensureResult.error };
    }

    const inspectPaths = [
      ...options.expectedPresentPaths.map((p) => p.repoRelativePath),
      ...(options.optionalRemovedPath !== undefined
        ? [options.optionalRemovedPath.repoRelativePath]
        : []),
    ];

    const preStageResult = await this.runRepoGit(
      resolvedStore,
      hooksPath,
      ["ls-files", "--stage", "-z", "--", ...inspectPaths],
      {
        failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
        failureMessage: "Failed to inspect git index state",
      },
    );
    if (!preStageResult.ok) {
      return {
        status: "failed",
        error: toGitFailure(
          preStageResult,
          GIT_FAILURE_REASONS.STATUS_FAILED,
          "Failed to inspect git index state",
        ),
      };
    }

    const preStageSnapshot = parseStagedEntries(preStageResult.stdout);

    const targetRepoPaths: string[] = options.expectedPresentPaths.map(
      (p) => p.repoRelativePath,
    );
    if (
      options.optionalRemovedPath !== undefined &&
      preStageSnapshot.has(options.optionalRemovedPath.repoRelativePath)
    ) {
      targetRepoPaths.push(options.optionalRemovedPath.repoRelativePath);
    }

    const addResult = await this.runRepoGit(
      resolvedStore,
      hooksPath,
      ["add", "--", ...targetRepoPaths],
      {
        failureReason: GIT_FAILURE_REASONS.STAGE_FAILED,
        failureMessage: "Failed to stage memory files in git",
      },
    );
    if (!addResult.ok) {
      await this.restoreIndexPaths(
        resolvedStore,
        hooksPath,
        targetRepoPaths,
        preStageSnapshot,
      ).catch(() => {});
      return {
        status: "failed",
        error: toGitFailure(
          addResult,
          GIT_FAILURE_REASONS.STAGE_FAILED,
          "Failed to stage memory files in git",
        ),
      };
    }

    if (options.beforeCommit !== undefined) {
      try {
        await options.beforeCommit();
      } catch {
        await this.restoreIndexPaths(
          resolvedStore,
          hooksPath,
          targetRepoPaths,
          preStageSnapshot,
        ).catch(() => {});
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

    for (const expectedPath of options.expectedPresentPaths) {
      try {
        const inspected = await inspectStoreFilePath(
          resolvedStore,
          expectedPath.absolutePath,
        );
        if (!inspected.exists) {
          await this.restoreIndexPaths(
            resolvedStore,
            hooksPath,
            targetRepoPaths,
            preStageSnapshot,
          ).catch(() => {});
          return {
            status: "failed",
            error: new GitError({
              code: GIT_ERROR_CODES.GIT_FAILED,
              reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
              message: "Staged memory file disappeared before git commit",
            }),
          };
        }
      } catch {
        await this.restoreIndexPaths(
          resolvedStore,
          hooksPath,
          targetRepoPaths,
          preStageSnapshot,
        ).catch(() => {});
        return {
          status: "failed",
          error: new GitError({
            code: GIT_ERROR_CODES.GIT_FAILED,
            reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
            message: "Staged memory file became invalid before git commit",
          }),
        };
      }
    }

    const commitResult = await this.runRepoGit(
      resolvedStore,
      hooksPath,
      [
        "commit",
        "--only",
        "--no-verify",
        "--cleanup=verbatim",
        "-m",
        options.message,
        "--",
        ...targetRepoPaths,
      ],
      {
        identity: options.identity,
        failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
        failureMessage: "Failed to commit memory files in git",
      },
    );

    if (!commitResult.ok) {
      await this.restoreIndexPaths(
        resolvedStore,
        hooksPath,
        targetRepoPaths,
        preStageSnapshot,
      ).catch(() => {});
      return {
        status: "failed",
        error: toGitFailure(
          commitResult,
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Failed to commit memory files in git",
        ),
      };
    }

    const headResult = await this.runRepoGit(
      resolvedStore,
      hooksPath,
      ["rev-parse", "--verify", "HEAD"],
      {
        failureReason: GIT_FAILURE_REASONS.COMMIT_FAILED,
        failureMessage: "Failed to read commit identifier after git commit",
      },
    );
    if (!headResult.ok) {
      return {
        status: "failed",
        error: toGitFailure(
          headResult,
          GIT_FAILURE_REASONS.COMMIT_FAILED,
          "Failed to read commit identifier after git commit",
        ),
      };
    }

    const commitId = headResult.stdout.trim();
    if (!COMMIT_OID_PATTERN.test(commitId)) {
      return {
        status: "failed",
        error: new GitError({
          code: GIT_ERROR_CODES.GIT_FAILED,
          reason: GIT_FAILURE_REASONS.COMMIT_FAILED,
          message: "Git returned an invalid commit identifier",
        }),
      };
    }

    return {
      status: "committed",
      commit: commitId,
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

    return withEmptyHooksDir((hooksPath) =>
      this.stageAndCommitWithHooks(resolvedStore, hooksPath, {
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

    return withEmptyHooksDir((hooksPath) =>
      this.stageAndCommitWithHooks(resolvedStore, hooksPath, {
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

    return withEmptyHooksDir((hooksPath) =>
      this.stageAndCommitWithHooks(resolvedStore, hooksPath, {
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

    return withEmptyHooksDir((hooksPath) =>
      this.stageAndCommitWithHooks(resolvedStore, hooksPath, {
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

    const sortedWriters = [...grouped.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    return withEmptyHooksDir(async (hooksPath) => {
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
        const identity = formatAuthorIdentity(writer, { allowReserved: true });

        const commitResult = await this.stageAndCommitWithHooks(
          resolvedStore,
          hooksPath,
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
    });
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

    return withEmptyHooksDir((hooksPath) =>
      this.stageAndCommitWithHooks(resolvedStore, hooksPath, {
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

    return withEmptyHooksDir(async (hooksPath) => {
      const ensureResult = await this.ensureRepoWithHooks(
        resolvedStore,
        hooksPath,
      );
      if (ensureResult.status === "unavailable") {
        return { status: "unavailable" };
      }
      if (ensureResult.status === "failed") {
        return { status: "failed", error: ensureResult.error };
      }

      const headCheck = await this.runRepoGit(
        resolvedStore,
        hooksPath,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        {
          failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
          failureMessage: "Failed to check repository HEAD state",
        },
      );

      let hasHead: boolean;
      if (headCheck.ok) {
        hasHead = true;
      } else if (!headCheck.missing && headCheck.error.exitCode === 1) {
        hasHead = false;
      } else {
        return {
          status: "failed",
          error: toGitFailure(
            headCheck,
            GIT_FAILURE_REASONS.STATUS_FAILED,
            "Failed to check repository HEAD state",
          ),
        };
      }

      const untrackedResult = await this.runRepoGit(
        resolvedStore,
        hooksPath,
        ["ls-files", "--others", "--exclude-standard", "-z"],
        {
          failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
          failureMessage: "Failed to list untracked store files",
        },
      );
      if (!untrackedResult.ok) {
        return {
          status: "failed",
          error: toGitFailure(
            untrackedResult,
            GIT_FAILURE_REASONS.STATUS_FAILED,
            "Failed to list untracked store files",
          ),
        };
      }

      const untracked = parseNulPaths(untrackedResult.stdout);

      if (!hasHead) {
        const stagedResult = await this.runRepoGit(
          resolvedStore,
          hooksPath,
          ["ls-files", "-z"],
          {
            failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
            failureMessage: "Failed to list staged store files",
          },
        );
        if (!stagedResult.ok) {
          return {
            status: "failed",
            error: toGitFailure(
              stagedResult,
              GIT_FAILURE_REASONS.STATUS_FAILED,
              "Failed to list staged store files",
            ),
          };
        }

        const stagedPaths = parseNulPaths(stagedResult.stdout);
        const modifiedSinceCommit: string[] = [];
        const deletedSinceCommit: string[] = [];
        for (const repoRel of stagedPaths) {
          const absPath = path.resolve(resolvedStore, ...repoRel.split("/"));
          try {
            await fs.lstat(absPath);
            modifiedSinceCommit.push(repoRel);
          } catch (error) {
            if (extractOsCode(error) === "ENOENT") {
              deletedSinceCommit.push(repoRel);
            } else {
              modifiedSinceCommit.push(repoRel);
            }
          }
        }

        return {
          status: "ok",
          facts: {
            hasHead: false,
            untracked,
            modifiedSinceCommit,
            deletedSinceCommit,
          },
        };
      }

      const diffResult = await this.runRepoGit(
        resolvedStore,
        hooksPath,
        ["diff", "--name-status", "--no-renames", "-z", "HEAD"],
        {
          failureReason: GIT_FAILURE_REASONS.STATUS_FAILED,
          failureMessage: "Failed to inspect changed store files",
        },
      );
      if (!diffResult.ok) {
        return {
          status: "failed",
          error: toGitFailure(
            diffResult,
            GIT_FAILURE_REASONS.STATUS_FAILED,
            "Failed to inspect changed store files",
          ),
        };
      }

      const { modified, deleted } = parseNameStatusZ(diffResult.stdout);
      return {
        status: "ok",
        facts: {
          hasHead: true,
          untracked,
          modifiedSinceCommit: modified,
          deletedSinceCommit: deleted,
        },
      };
    });
  }
}

export function createStoreGit(options?: StoreGitOptions): StoreGit {
  return new StoreGit(options);
}
