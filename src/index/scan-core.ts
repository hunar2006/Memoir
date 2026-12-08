import { createHash } from "node:crypto";
import fsSync, {
  constants as fsConstants,
  type BigIntStats,
} from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { classifyMemory, scoreMemory } from "../safety/pipeline.js";
import { tryParseCanonicalMemoryFast } from "../store/fast-format.js";
import type { ParseMemoryResult } from "../store/types.js";
import { validateId } from "../store/id.js";
import { MEMORY_REJECTION_CODES } from "../store/types.js";
import {
  MAX_BODY_CODE_POINTS,
  countCodePoints,
  validateSlug,
} from "../store/validate.js";
import { INDEX_ERROR_CODES } from "./errors.js";
import { sha256Bytes, sha256Text } from "./hash.js";
import { INDEX_SKIP_REASON_CODES, type SkipLogDetails } from "./log.js";
import { extractCodeTokens } from "./query.js";
import { areKnownFlags, type ScanSafety } from "./safety.js";
import type { IndexedMemoryStatus } from "./types.js";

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
  /** Optional precomputed extractCodeTokens(content) (populated by worker scan). */
  readonly codeTokens?: string;
  /** Optional precomputed rowDigest(12 columns) (populated by worker scan). */
  readonly rowDigest?: string;
}

export function computeRecordRowDigest(record: ScannedMemoryRecord): string {
  return sha256Text(
    JSON.stringify([
      record.id,
      record.project,
      JSON.stringify(record.tags),
      record.writer,
      record.created,
      record.status,
      JSON.stringify(record.flags),
      record.path,
      record.mtime,
      record.hash,
      record.bodyHash,
      record.extra,
    ]),
  );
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

export function sameFileIdentity(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function bigIntStatMtimeMs(stat: BigIntStats): number {
  return Number(stat.mtimeMs) + Number(stat.mtimeNs % 1_000_000n) / 1_000_000;
}

export function sameFileVersion(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return (
    sameFileIdentity(left, right) &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function isDirectChildInsidePath(
  childRealPath: string,
  parentRealPath: string,
): boolean {
  const rel = path.relative(parentRealPath, childRealPath);
  return (
    rel !== "" &&
    !rel.startsWith("..") &&
    !path.isAbsolute(rel) &&
    path.dirname(childRealPath) === parentRealPath
  );
}

export type VerifiedFileReadResult =
  | { readonly ok: true; readonly rawBytes: Buffer; readonly stat: BigIntStats }
  | {
      readonly ok: false;
      readonly reason:
        | "missing"
        | "symlink"
        | "not_a_file"
        | "read_failed"
        | "changed";
    };

export function readVerifiedFileInProjectSync(
  fullFilePath: string,
  realProjectPath: string,
): VerifiedFileReadResult {
  if (path.dirname(fullFilePath) !== realProjectPath) {
    return { ok: false, reason: "symlink" };
  }
  let fd: number | undefined;
  try {
    const dirBefore = fsSync.lstatSync(realProjectPath, { bigint: true });
    if (dirBefore.isSymbolicLink() || !dirBefore.isDirectory()) {
      return { ok: false, reason: "symlink" };
    }
    const before = fsSync.lstatSync(fullFilePath, { bigint: true });
    if (before.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!before.isFile()) return { ok: false, reason: "not_a_file" };

    fd = fsSync.openSync(fullFilePath, OPEN_READ_FLAGS);
    const opened = fsSync.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return { ok: false, reason: "not_a_file" };
    if (!sameFileIdentity(before, opened))
      return { ok: false, reason: "read_failed" };

    const rawBytes = fsSync.readFileSync(fd);
    const afterFd = fsSync.fstatSync(fd, { bigint: true });
    if (!afterFd.isFile() || !sameFileVersion(opened, afterFd))
      return { ok: false, reason: "changed" };

    // Confirm both the resolved file path and its parent directory identity
    // remained unchanged and directly inside the verified project directory.
    const realAfter = fsSync.realpathSync.native(fullFilePath);
    if (!isDirectChildInsidePath(realAfter, realProjectPath)) {
      return { ok: false, reason: "symlink" };
    }
    const dirAfter = fsSync.lstatSync(path.dirname(realAfter), { bigint: true });
    if (
      dirAfter.isSymbolicLink() ||
      !dirAfter.isDirectory() ||
      !sameFileIdentity(dirBefore, dirAfter)
    ) {
      return { ok: false, reason: "symlink" };
    }
    const realAfterStat = fsSync.lstatSync(realAfter, { bigint: true });
    if (realAfterStat.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!realAfterStat.isFile() || !sameFileVersion(opened, realAfterStat))
      return { ok: false, reason: "changed" };
    if (fsSync.realpathSync.native(fullFilePath) !== realAfter) {
      return { ok: false, reason: "changed" };
    }
    return { ok: true, rawBytes, stat: realAfterStat };
  } catch (error) {
    const code = getOsCode(error);
    if (code === "ENOENT") return { ok: false, reason: "missing" };
    if (code === "ELOOP") return { ok: false, reason: "symlink" };
    if (code === "EISDIR") return { ok: false, reason: "not_a_file" };
    return { ok: false, reason: "read_failed" };
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
  }
}

export async function readVerifiedFileInProject(
  fullFilePath: string,
  realProjectPath: string,
): Promise<VerifiedFileReadResult> {
  if (path.dirname(fullFilePath) !== realProjectPath) {
    return { ok: false, reason: "symlink" };
  }
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    const dirBefore = await fs.lstat(realProjectPath, { bigint: true });
    if (dirBefore.isSymbolicLink() || !dirBefore.isDirectory()) {
      return { ok: false, reason: "symlink" };
    }
    const before = await fs.lstat(fullFilePath, { bigint: true });
    if (before.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!before.isFile()) return { ok: false, reason: "not_a_file" };

    handle = await fs.open(fullFilePath, OPEN_READ_FLAGS);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { ok: false, reason: "not_a_file" };
    if (!sameFileIdentity(before, opened))
      return { ok: false, reason: "read_failed" };

    const rawBytes = await handle.readFile();
    const afterHandle = await handle.stat({ bigint: true });
    if (!afterHandle.isFile() || !sameFileVersion(opened, afterHandle)) {
      return { ok: false, reason: "changed" };
    }
    const realAfter = await fs.realpath(fullFilePath);
    if (!isDirectChildInsidePath(realAfter, realProjectPath)) {
      return { ok: false, reason: "symlink" };
    }
    const dirAfter = await fs.lstat(path.dirname(realAfter), { bigint: true });
    if (
      dirAfter.isSymbolicLink() ||
      !dirAfter.isDirectory() ||
      !sameFileIdentity(dirBefore, dirAfter)
    ) {
      return { ok: false, reason: "symlink" };
    }
    const stat = await fs.lstat(realAfter, { bigint: true });
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (!stat.isFile() || !sameFileVersion(opened, stat))
      return { ok: false, reason: "changed" };
    if ((await fs.realpath(fullFilePath)) !== realAfter) {
      return { ok: false, reason: "changed" };
    }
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

export type MemorySkip = {
  readonly ok: false;
  readonly skip: SkipLogDetails;
  readonly errorCode: "INVALID_RECORD" | "INDEX_FAILED";
};

export type MemoryCandidate = Extract<VerifiedFileReadResult, { ok: true }> & {
  readonly filename: string;
  readonly realProjectPath: string;
  readonly projectsPath: string;
  readonly relativePath: string;
  readonly id: string;
  readonly project: string;
  readonly hash: string;
  readonly mtime: number;
};

export function invalidRecord(skip: SkipLogDetails): MemorySkip {
  return { ok: false, errorCode: INDEX_ERROR_CODES.INVALID_RECORD, skip };
}

type FallbackMemoryParser = (
  raw: string,
  options?: { preserveBodyLineEndings: boolean },
) => ParseMemoryResult;

let fallbackParser: FallbackMemoryParser | undefined;

export function setFallbackMemoryParser(parser: FallbackMemoryParser): void {
  fallbackParser = parser;
}

export function checkMemoryCandidate(
  candidate: MemoryCandidate,
  safety: ScanSafety,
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

  const parsed =
    tryParseCanonicalMemoryFast(text, { preserveBodyLineEndings: true }) ??
    fallbackParser?.(text, { preserveBodyLineEndings: true });
  if (parsed === undefined) {
    throw new Error("FALLBACK_PARSER_REQUIRED");
  }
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
        ...(memory.supersedes ? { supersedes: memory.supersedes } : {}),
        ...(memory.git_branch ? { git_branch: memory.git_branch } : {}),
        ...(memory.git_commit ? { git_commit: memory.git_commit } : {}),
        ...(memory.confirmed_by ? { confirmed_by: memory.confirmed_by } : {}),
        ...(memory.confirmed_at ? { confirmed_at: memory.confirmed_at } : {}),
      }),
    },
  };
}

export interface CompactProjectRef {
  readonly project: string;
  readonly realProjectPath: string;
}

export interface CompactScanItem {
  readonly projectIndex: number;
  readonly filename: string;
  readonly existing: ExistingRowMeta | null;
  readonly gitExternal: boolean;
  readonly pendingJournalHashes?: readonly string[];
  /**
   * Optional HEAD blob OID from `git ls-tree` for single-pass rebuilds:
   * when set, the worker hashes `rawBytes` in-memory to detect modifications
   * without a second disk pass.
   */
  readonly expectedHeadOid?: string;
  readonly headObjectFormat?: "sha1" | "sha256";
}

export type ScanWorkOutcome =
  | {
      readonly kind: "skip";
      readonly relativePath: string;
      readonly skip: SkipLogDetails;
    }
  | {
      readonly kind: "unchanged";
      readonly id: string;
      readonly relativePath: string;
    }
  | {
      readonly kind: "record";
      readonly id: string;
      readonly relativePath: string;
      readonly record: ScannedMemoryRecord;
    }
  | {
      readonly kind: "needs_adopt";
      readonly id: string;
      readonly project: string;
      readonly relativePath: string;
      readonly hash: string;
    };

function readFailureSkip(
  reason: Extract<VerifiedFileReadResult, { ok: false }>["reason"],
): SkipLogDetails {
  const code =
    reason === "symlink"
      ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
      : reason === "not_a_file"
        ? INDEX_SKIP_REASON_CODES.NOT_A_FILE
        : reason === "changed"
          ? INDEX_SKIP_REASON_CODES.FILE_CHANGED
          : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED;
  return { code };
}

function finishCompactItem(
  projectRef: CompactProjectRef,
  projectsPath: string,
  item: CompactScanItem,
  id: string,
  relativePath: string,
  fullPath: string,
  read: VerifiedFileReadResult,
  safety: ScanSafety,
  hasExistingByPath: boolean,
  hasGitScan: boolean,
  hasAssertWriteLock: boolean,
): ScanWorkOutcome {
  if (!read.ok) {
    return {
      kind: "skip",
      relativePath,
      skip: readFailureSkip(read.reason),
    };
  }

  const hash = sha256Bytes(read.rawBytes);
  const mtime = bigIntStatMtimeMs(read.stat);
  const matchesPendingIntent =
    item.pendingJournalHashes?.includes(hash) ?? false;
  let gitExternal = !matchesPendingIntent && item.gitExternal;
  if (
    !matchesPendingIntent &&
    !gitExternal &&
    item.expectedHeadOid !== undefined
  ) {
    const liveOid = createHash(item.headObjectFormat ?? "sha1")
      .update(`blob ${read.rawBytes.byteLength}\0`)
      .update(read.rawBytes)
      .digest("hex");
    if (liveOid !== item.expectedHeadOid) {
      gitExternal = true;
    }
  }
  const unchanged =
    !gitExternal &&
    item.existing?.id === id &&
    item.existing.mtime === mtime &&
    item.existing.hash === hash;
  if (unchanged) {
    return { kind: "unchanged", id, relativePath };
  }

  const external = hasGitScan
    ? gitExternal
    : Boolean(hasExistingByPath && item.existing?.hash !== hash);
  if (external && hasAssertWriteLock) {
    return {
      kind: "needs_adopt",
      id,
      project: projectRef.project,
      relativePath,
      hash,
    };
  }

  const candidate: MemoryCandidate = {
    ...read,
    filename: fullPath,
    realProjectPath: projectRef.realProjectPath,
    projectsPath,
    relativePath,
    id,
    project: projectRef.project,
    hash,
    mtime,
  };
  const checked = checkMemoryCandidate(candidate, safety);
  if (!checked.ok) {
    return {
      kind: "skip",
      relativePath,
      skip: checked.skip,
    };
  }

  const baseRecord = external
    ? { ...checked.record, writer: "external" }
    : checked.record;
  const record: ScannedMemoryRecord = {
    ...baseRecord,
    codeTokens: extractCodeTokens(baseRecord.content),
    rowDigest: computeRecordRowDigest(baseRecord),
  };
  return {
    kind: "record",
    id,
    relativePath,
    record,
  };
}

/**
 * Synchronous worker-thread scan path: bypasses Node's shared 4-thread libuv
 * fs pool and avoids importing git/SQLite modules inside workers.
 */
export function processCompactWorkItemsSync(
  projectsPath: string,
  projectRefs: readonly CompactProjectRef[],
  items: readonly CompactScanItem[],
  safety: ScanSafety,
  hasExistingByPath: boolean,
  hasGitScan: boolean,
  hasAssertWriteLock: boolean,
): ScanWorkOutcome[] {
  const outcomes = new Array<ScanWorkOutcome>(items.length);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const projectRef = projectRefs[item.projectIndex]!;
    const id = item.filename.slice(0, -3);
    const relativePath = `projects/${projectRef.project}/${item.filename}`;
    const invalid = validateSlug(projectRef.project) ?? validateId(id);
    if (invalid !== null) {
      outcomes[i] = {
        kind: "skip",
        relativePath,
        skip: { code: invalid.code, field: invalid.field },
      };
      continue;
    }
    const fullPath = path.join(projectRef.realProjectPath, item.filename);
    const read = readVerifiedFileInProjectSync(
      fullPath,
      projectRef.realProjectPath,
    );
    outcomes[i] = finishCompactItem(
      projectRef,
      projectsPath,
      item,
      id,
      relativePath,
      fullPath,
      read,
      safety,
      hasExistingByPath,
      hasGitScan,
      hasAssertWriteLock,
    );
  }
  return outcomes;
}

export async function processCompactWorkItemsAsync(
  projectsPath: string,
  projectRefs: readonly CompactProjectRef[],
  items: readonly CompactScanItem[],
  safety: ScanSafety,
  hasExistingByPath: boolean,
  hasGitScan: boolean,
  hasAssertWriteLock: boolean,
  concurrency: number,
): Promise<ScanWorkOutcome[]> {
  const runOne = async (item: CompactScanItem): Promise<ScanWorkOutcome> => {
    const projectRef = projectRefs[item.projectIndex]!;
    const id = item.filename.slice(0, -3);
    const relativePath = `projects/${projectRef.project}/${item.filename}`;
    const invalid = validateSlug(projectRef.project) ?? validateId(id);
    if (invalid !== null) {
      return {
        kind: "skip",
        relativePath,
        skip: { code: invalid.code, field: invalid.field },
      };
    }
    const fullPath = path.join(projectRef.realProjectPath, item.filename);
    const read = await readVerifiedFileInProject(
      fullPath,
      projectRef.realProjectPath,
    );
    return finishCompactItem(
      projectRef,
      projectsPath,
      item,
      id,
      relativePath,
      fullPath,
      read,
      safety,
      hasExistingByPath,
      hasGitScan,
      hasAssertWriteLock,
    );
  };

  const outcomes = new Array<ScanWorkOutcome>(items.length);
  if (concurrency <= 1 || items.length <= 4) {
    for (let i = 0; i < items.length; i += 1) {
      outcomes[i] = await runOne(items[i]!);
    }
    return outcomes;
  }

  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        outcomes[index] = await runOne(items[index]!);
      }
    }),
  );
  return outcomes;
}
