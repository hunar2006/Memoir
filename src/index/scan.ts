import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  GIT_FAILURE_REASONS,
  type CatchupEntry,
  type StoreGit,
} from "../git/index.js";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import { adoptMemoryFrontmatter } from "../store/format.js";
import { reviewDigest } from "../store/reviewed.js";
import {
  MAX_BODY_CODE_POINTS,
  MEMORY_REJECTION_CODES,
  countCodePoints,
  parseMemory,
  projectsDir,
  validateId,
  validateSlug,
  writeFileAtomic,
} from "../store/index.js";
import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import { sha256Bytes, sha256Text } from "./hash.js";
import {
  INDEX_SKIP_REASON_CODES,
  emitSkipLog,
  type SkipLogDetails,
} from "./log.js";
import { memoryRelativePath } from "./paths.js";
import { areKnownFlags, type ScanSafety } from "./safety.js";
import type { IndexLogger, IndexedMemoryStatus } from "./types.js";

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

export interface ExistingRowMeta {
  readonly id: string;
  readonly path: string;
  readonly writer: string;
  readonly mtime: number;
  readonly hash: string;
}

export interface GitScanContext {
  readonly storePath: string;
  readonly git: StoreGit;
  readonly externalPaths: ReadonlySet<string>;
}

export interface ScannedMemoryRecord {
  readonly id: string;
  readonly project: string;
  readonly tags: string[];
  readonly writer: string;
  readonly created: string;
  readonly status: IndexedMemoryStatus;
  readonly flags: string[];
  readonly content: string;
  readonly path: string;
  readonly mtime: number;
  readonly hash: string;
  readonly bodyHash: string;
  /** JSON of the optional D-78/D-79 fields, `{}` when none. */
  readonly extra: string;
}

export interface StoreScanResult {
  readonly recordsToUpsert: ScannedMemoryRecord[];
  readonly keptPaths: Set<string>;
  readonly skipped: number;
}

export function getOsCode(error: unknown): string | undefined {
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

export function isPathStrictlyInside(
  childRealPath: string,
  rootRealPath: string,
): boolean {
  const rel = path.relative(rootRealPath, childRealPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isDirectChildInside(
  childRealPath: string,
  parentRealPath: string,
): boolean {
  return (
    isPathStrictlyInside(childRealPath, parentRealPath) &&
    path.dirname(childRealPath) === parentRealPath
  );
}

export function sameFileIdentity(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  // Matching zero values mean the filesystem cannot supply that identifier.
  return left.dev === right.dev && left.ino === right.ino;
}

function bigIntStatMtimeMs(stat: BigIntStats): number {
  return Number(stat.mtimeMs) + Number(stat.mtimeNs % 1_000_000n) / 1_000_000;
}

type VerifiedDirResult =
  | { readonly ok: true; readonly realPath: string }
  | {
      readonly ok: false;
      readonly reason:
        "missing" | "symlink" | "not_a_directory" | "read_failed";
    };

async function verifyDirectChildDirectory(
  dirPath: string,
  expectedParentRealPath: string,
): Promise<VerifiedDirResult> {
  try {
    const before = await fs.lstat(dirPath, { bigint: true });
    if (before.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!before.isDirectory()) return { ok: false, reason: "not_a_directory" };

    const realPath = await fs.realpath(dirPath);
    const after = await fs.lstat(realPath, { bigint: true });
    if (
      !isDirectChildInside(realPath, expectedParentRealPath) ||
      path.basename(realPath) !== path.basename(dirPath) ||
      !after.isDirectory() ||
      !sameFileIdentity(before, after)
    ) {
      return { ok: false, reason: "symlink" };
    }
    return { ok: true, realPath };
  } catch (error) {
    return {
      ok: false,
      reason: getOsCode(error) === "ENOENT" ? "missing" : "read_failed",
    };
  }
}

type VerifiedFileReadResult =
  | { readonly ok: true; readonly rawBytes: Buffer; readonly stat: BigIntStats }
  | {
      readonly ok: false;
      readonly reason:
        "missing" | "symlink" | "not_a_file" | "read_failed" | "changed";
    };

function sameFileVersion(left: BigIntStats, right: BigIntStats): boolean {
  return (
    sameFileIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function readVerifiedFileInProject(
  fullFilePath: string,
  realProjectPath: string,
): Promise<VerifiedFileReadResult> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const before = await fs.lstat(fullFilePath, { bigint: true });
    if (before.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!before.isFile()) return { ok: false, reason: "not_a_file" };

    handle = await fs.open(fullFilePath, OPEN_READ_FLAGS);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { ok: false, reason: "not_a_file" };
    if (!sameFileIdentity(before, opened))
      return { ok: false, reason: "read_failed" };

    const realFilePath = await fs.realpath(fullFilePath);
    const after = await fs.lstat(realFilePath, { bigint: true });
    if (
      !isDirectChildInside(realFilePath, realProjectPath) ||
      path.basename(realFilePath) !== path.basename(fullFilePath) ||
      !after.isFile() ||
      !sameFileIdentity(opened, after)
    ) {
      return { ok: false, reason: "symlink" };
    }

    const rawBytes = await handle.readFile();
    const stat = await fs.lstat(fullFilePath, { bigint: true });
    if (!stat.isFile() || !sameFileVersion(opened, stat))
      return { ok: false, reason: "changed" };
    return { ok: true, rawBytes, stat };
  } catch (error) {
    const code = getOsCode(error);
    if (code === "ENOENT") return { ok: false, reason: "missing" };
    if (code === "ELOOP") return { ok: false, reason: "symlink" };
    if (code === "EISDIR") return { ok: false, reason: "not_a_file" };
    return { ok: false, reason: "read_failed" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

type MemorySkip = {
  readonly ok: false;
  readonly skip: SkipLogDetails;
  readonly errorCode: "INVALID_RECORD" | "INDEX_FAILED";
};
type MemoryCandidate = Extract<VerifiedFileReadResult, { ok: true }> & {
  readonly filename: string;
  readonly realProjectPath: string;
  readonly projectsPath: string;
  readonly relativePath: string;
  readonly id: string;
  readonly project: string;
  readonly hash: string;
  readonly mtime: number;
};

function invalidRecord(skip: SkipLogDetails): MemorySkip {
  return { ok: false, errorCode: INDEX_ERROR_CODES.INVALID_RECORD, skip };
}

export function checkMemoryCandidate(
  candidate: MemoryCandidate,
  safety: ScanSafety,
  trustReview = false,
):
  | {
      readonly ok: true;
      readonly record: ScannedMemoryRecord;
      readonly text: string;
    }
  | MemorySkip {
  let text: string;
  try {
    text = UTF8_STRICT_DECODER.decode(candidate.rawBytes);
  } catch {
    return invalidRecord({ code: INDEX_SKIP_REASON_CODES.INVALID_UTF8 });
  }

  const parsed = parseMemory(text, { preserveBodyLineEndings: true });
  if (!parsed.ok) {
    if (
      parsed.error.code === MEMORY_REJECTION_CODES.FLAGS_NOT_ALLOWED ||
      parsed.error.code === MEMORY_REJECTION_CODES.INVALID_FLAGS
    ) {
      return invalidRecord({ code: MEMORY_REJECTION_CODES.INVALID_FLAGS });
    }
    return invalidRecord(parsed.error);
  }

  const memory = parsed.memory;
  if (!areKnownFlags(memory.flags ?? [])) {
    return invalidRecord({ code: MEMORY_REJECTION_CODES.INVALID_FLAGS });
  }
  if (memory.id !== candidate.id) {
    return invalidRecord({
      code: INDEX_SKIP_REASON_CODES.ID_PATH_MISMATCH,
      field: "id",
    });
  }
  if (memory.project !== candidate.project) {
    return invalidRecord({
      code: INDEX_SKIP_REASON_CODES.PROJECT_PATH_MISMATCH,
      field: "project",
    });
  }
  if (countCodePoints(memory.body) > MAX_BODY_CODE_POINTS) {
    return invalidRecord({ code: INDEX_SKIP_REASON_CODES.CONTENT_TOO_LARGE });
  }

  const scored = scoreMemory({
    content: memory.body,
    tags: memory.tags,
    profile: safety.profile,
  });
  if (scored.score === null) {
    return invalidRecord({
      code: INDEX_SKIP_REASON_CODES.SECRET_DETECTED,
      labels: scored.secretLabels,
    });
  }
  if (!areKnownFlags(scored.labels)) {
    return invalidRecord({ code: MEMORY_REJECTION_CODES.INVALID_FLAGS });
  }
  const computedStatus = classifyMemory(scored, safety.cutoffs);
  // D-42, D-84: a note marked flagged was saved or approved through Memoir, so a review
  // score keeps it flagged. The same body marked active was edited outside Memoir: held.
  const keptFlagged =
    computedStatus === "review" && memory.status === "flagged";
  if (
    memory.status === "review" ||
    (computedStatus === "review" && !keptFlagged)
  ) {
    return invalidRecord({
      code: INDEX_SKIP_REASON_CODES.REVIEW_REQUIRED,
      labels: scored.labels,
    });
  }

  // Stored metadata preserves evidence stripped by the save pipeline.
  const status =
    memory.status === "flagged" || computedStatus !== "active"
      ? "flagged"
      : "active";
  return {
    ok: true,
    text,
    record: {
      id: memory.id,
      project: memory.project,
      tags: memory.tags,
      writer: memory.writer,
      created: memory.created,
      status,
      flags:
        status === "flagged"
          ? [...new Set([...(memory.flags ?? []), ...scored.labels])]
          : [],
      content: memory.body,
      path: candidate.relativePath,
      mtime: candidate.mtime,
      hash: candidate.hash,
      bodyHash: sha256Text(memory.body),
      extra: JSON.stringify({
        ...(trustReview &&
        status === "flagged" &&
        memory.reviewed_sha256 &&
        memory.reviewed_sha256 === reviewDigest(memory) &&
        scored.labels.every((label) => memory.flags?.includes(label))
          ? { reviewed: true }
          : {}),
        ...(memory.supersedes ? { supersedes: memory.supersedes } : {}),
        ...(memory.git_branch ? { git_branch: memory.git_branch } : {}),
        ...(memory.git_commit ? { git_commit: memory.git_commit } : {}),
        ...(memory.t3_thread ? { t3_thread: memory.t3_thread } : {}),
        ...(memory.confirmed_by ? { confirmed_by: memory.confirmed_by } : {}),
        ...(memory.confirmed_at ? { confirmed_at: memory.confirmed_at } : {}),
      }),
    },
  };
}

type DirectoryListing =
  | {
      readonly ok: true;
      readonly realPath: string;
      readonly names: ReadonlySet<string>;
    }
  | Extract<VerifiedDirResult, { ok: false }>;

async function listVerifiedDirectory(
  dir: string,
  parent: string,
): Promise<DirectoryListing> {
  const verified = await verifyDirectChildDirectory(dir, parent);
  if (!verified.ok) return verified;
  try {
    const entries = await fs.readdir(verified.realPath);
    return { ...verified, names: new Set(entries.sort()) };
  } catch (error) {
    return {
      ok: false,
      reason: getOsCode(error) === "ENOENT" ? "missing" : "read_failed",
    };
  }
}

export async function listProjectsForIndex(
  storePath: string,
): Promise<DirectoryListing> {
  const realStore = await fs.realpath(storePath);
  return listVerifiedDirectory(projectsDir(realStore), realStore);
}

function listProjectFiles(
  projects: Extract<DirectoryListing, { ok: true }>,
  project: string,
): Promise<DirectoryListing> {
  return listVerifiedDirectory(
    path.join(projects.realPath, project),
    projects.realPath,
  );
}

export async function readMemoryCandidate(
  projects: Extract<DirectoryListing, { ok: true }>,
  project: string,
  id: string,
  listedFiles?: Extract<DirectoryListing, { ok: true }>,
): Promise<MemoryCandidate | MemorySkip> {
  const invalid = validateSlug(project) ?? validateId(id);
  if (invalid !== null) {
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INVALID_RECORD,
      skip: { code: invalid.code, field: invalid.field },
    };
  }

  const filename = `${id}.md`;
  if (!projects.names.has(project)) {
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: { code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED },
    };
  }
  const files = listedFiles ?? (await listProjectFiles(projects, project));
  if (!files.ok || !files.names.has(filename)) {
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: {
        code:
          !files.ok && files.reason === "symlink"
            ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
            : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
      },
    };
  }

  const read = await readVerifiedFileInProject(
    path.join(files.realPath, filename),
    files.realPath,
  );
  if (!read.ok) {
    const code =
      read.reason === "symlink"
        ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
        : read.reason === "not_a_file"
          ? INDEX_SKIP_REASON_CODES.NOT_A_FILE
          : read.reason === "changed"
            ? INDEX_SKIP_REASON_CODES.FILE_CHANGED
            : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED;
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: { code },
    };
  }
  return {
    ...read,
    filename: path.join(files.realPath, filename),
    realProjectPath: files.realPath,
    projectsPath: projects.realPath,
    relativePath: memoryRelativePath(project, id),
    id,
    project,
    hash: sha256Bytes(read.rawBytes),
    mtime: bigIntStatMtimeMs(read.stat),
  };
}

async function adoptCandidate(
  candidate: MemoryCandidate,
  text: string,
  record: ScannedMemoryRecord,
  assertWriteLock: () => Promise<void>,
): Promise<ScannedMemoryRecord | MemorySkip | null> {
  const bytes = adoptMemoryFrontmatter(
    candidate.rawBytes,
    text,
    record.status,
    record.flags,
  );
  if (bytes === null) return null;
  const changed = new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  try {
    await assertWriteLock();
    const dir = await verifyDirectChildDirectory(
      candidate.realProjectPath,
      candidate.projectsPath,
    );
    if (!dir.ok || dir.realPath !== candidate.realProjectPath) throw changed;
    await writeFileAtomic(candidate.filename, bytes, {
      replacing: true,
      beforeRename: async () => {
        await assertWriteLock();
        const current = await readVerifiedFileInProject(
          candidate.filename,
          candidate.realProjectPath,
        );
        // shortcut: Node has no conditional rename, so a non-cooperating edit can still race this check.
        if (
          !current.ok ||
          !sameFileVersion(candidate.stat, current.stat) ||
          !candidate.rawBytes.equals(current.rawBytes)
        )
          throw changed;
      },
    });
  } catch (error) {
    return invalidRecord({
      code:
        error === changed
          ? INDEX_SKIP_REASON_CODES.FILE_CHANGED
          : INDEX_SKIP_REASON_CODES.ADOPTION_FAILED,
    });
  }
  const written = await readVerifiedFileInProject(
    candidate.filename,
    candidate.realProjectPath,
  );
  if (!written.ok || !written.rawBytes.equals(bytes)) {
    return invalidRecord({ code: INDEX_SKIP_REASON_CODES.FILE_CHANGED });
  }
  return {
    ...record,
    mtime: bigIntStatMtimeMs(written.stat),
    hash: sha256Bytes(written.rawBytes),
  };
}

async function commitAdoptedMemory(
  gitScan: GitScanContext,
  record: ScannedMemoryRecord,
  relativePath: string,
  assertWriteLock: () => Promise<void>,
): Promise<void> {
  try {
    const result = await gitScan.git.commitAdopt(gitScan.storePath, {
      filePath: relativePath,
      id: record.id,
      project: record.project,
      status: record.status,
      beforeCommit: assertWriteLock,
    });
    if (result.status === "failed") {
      if (result.error.reason === GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE) {
        process.stderr.write(
          `[memoir] id=${record.id} GIT_OUTCOME_INDETERMINATE: commit outcome is unknown\n`,
        );
      }
      process.stderr.write(`[memoir] id=${record.id} GIT_FAILED\n`);
    } else if (
      result.status === "committed" &&
      result.indexSyncError !== undefined
    ) {
      process.stderr.write(`[memoir] id=${record.id} GIT_INDEX_SYNC_FAILED\n`);
    }
  } catch {
    process.stderr.write(`[memoir] id=${record.id} GIT_FAILED\n`);
  }
}

export async function selectCatchupEntries(
  storePath: string,
  untrackedPaths: readonly string[],
  existingByPath: ReadonlyMap<string, ExistingRowMeta>,
): Promise<CatchupEntry[]> {
  const projects = await listProjectsForIndex(storePath);
  if (!projects.ok) {
    return [];
  }

  const filesByProject = new Map<
    string,
    Extract<DirectoryListing, { ok: true }> | null
  >();
  const entries: CatchupEntry[] = [];

  for (const relPath of untrackedPaths) {
    const row = existingByPath.get(relPath);
    if (!row) continue;

    const parts = relPath.split("/");
    if (
      parts.length !== 3 ||
      parts[0] !== "projects" ||
      !parts[2]?.endsWith(".md")
    ) {
      continue;
    }
    const project = parts[1]!;
    const id = parts[2].slice(0, -3);
    if (id !== row.id) continue;

    let files = filesByProject.get(project);
    if (files === undefined) {
      const listed = await listProjectFiles(projects, project);
      files = listed.ok ? listed : null;
      filesByProject.set(project, files);
    }
    if (!files) continue;

    const candidate = await readMemoryCandidate(projects, project, id, files);
    if (!candidate.ok || candidate.hash !== row.hash) {
      continue;
    }

    // A dismissal always has a Git commit. An untracked marker cannot be a
    // legitimate offline save. Let normal adoption discard it as external.
    let text: string;
    try {
      text = UTF8_STRICT_DECODER.decode(candidate.rawBytes);
    } catch {
      continue;
    }
    const parsed = parseMemory(text);
    if (!parsed.ok || parsed.memory.reviewed_sha256) continue;

    entries.push({ filePath: relPath, writer: row.writer });
  }

  return entries;
}

export async function scanStoreForIndex(
  storePath: string,
  existingByPath: ReadonlyMap<string, ExistingRowMeta> | null,
  safety: ScanSafety,
  logger: IndexLogger,
  assertWriteLock?: () => Promise<void>,
  gitScan?: GitScanContext,
  signal?: AbortSignal,
): Promise<StoreScanResult> {
  const recordsToUpsert: ScannedMemoryRecord[] = [];
  const keptPaths = new Set<string>();
  const seenIds = new Set<string>();
  let skipped = 0;
  const skip = (relativePath: string, details: SkipLogDetails): void => {
    emitSkipLog(logger, relativePath, details);
    skipped += 1;
  };

  const projects = await listProjectsForIndex(storePath);
  if (!projects.ok) {
    if (projects.reason === "read_failed")
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    if (projects.reason !== "missing") {
      skip("projects", {
        code:
          projects.reason === "symlink"
            ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
            : INDEX_SKIP_REASON_CODES.NOT_A_DIRECTORY,
      });
    }
    return { recordsToUpsert, keptPaths, skipped };
  }

  for (const project of projects.names) {
    if (validateSlug(project) !== null) continue;
    const files = await listProjectFiles(projects, project);
    if (!files.ok) {
      if (files.reason === "symlink" || files.reason === "read_failed") {
        skip(path.posix.join("projects", project), {
          code:
            files.reason === "symlink"
              ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
              : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
        });
      }
      continue;
    }

    for (const filename of files.names) {
      signal?.throwIfAborted();
      if (!filename.endsWith(".md")) continue;
      const id = filename.slice(0, -3);
      const candidate = await readMemoryCandidate(projects, project, id, files);
      if (!candidate.ok) {
        skip(path.posix.join("projects", project, filename), candidate.skip);
        continue;
      }

      const existing = existingByPath?.get(candidate.relativePath);
      const gitExternal = gitScan
        ? gitScan.externalPaths.has(candidate.relativePath)
        : false;
      const unchanged =
        !gitExternal &&
        existing?.id === id &&
        existing.mtime === candidate.mtime &&
        existing.hash === candidate.hash;
      const checked = unchanged
        ? null
        : checkMemoryCandidate(candidate, safety, !!gitScan && !gitExternal);
      if (checked && !checked.ok) {
        skip(candidate.relativePath, checked.skip);
        continue;
      }
      if (seenIds.has(id)) {
        skip(candidate.relativePath, {
          code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
          field: "id",
        });
        continue;
      }
      if (!checked) {
        keptPaths.add(candidate.relativePath);
      } else {
        const external = gitScan
          ? gitExternal
          : Boolean(existingByPath && existing?.hash !== candidate.hash);
        let record: ScannedMemoryRecord | MemorySkip = checked.record;
        if (external) {
          const extra = JSON.parse(record.extra);
          delete extra.reviewed;
          record = {
            ...record,
            writer: "external",
            extra: JSON.stringify(extra),
          };
          if (assertWriteLock) {
            const adopted = await adoptCandidate(
              candidate,
              checked.text,
              record,
              assertWriteLock,
            );
            if (adopted) {
              record = adopted;
              if (gitScan && !("skip" in record)) {
                await commitAdoptedMemory(
                  gitScan,
                  record,
                  candidate.relativePath,
                  assertWriteLock,
                );
              }
            } else {
              emitSkipLog(logger, candidate.relativePath, {
                code: INDEX_SKIP_REASON_CODES.ADOPTION_UNSUPPORTED,
              });
            }
          }
        }
        if ("skip" in record) {
          skip(candidate.relativePath, record.skip);
          continue;
        }
        recordsToUpsert.push(record);
      }
      seenIds.add(id);
    }
  }
  return { recordsToUpsert, keptPaths, skipped };
}
