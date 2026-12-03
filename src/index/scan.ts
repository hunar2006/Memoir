import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  isValidSlug,
  parseMemory,
  projectsDir,
  type MemoryFile,
} from "../store/index.js";
import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import { sha256Bytes, sha256Text } from "./hash.js";
import {
  INDEX_SKIP_REASON_CODES,
  emitSkipLog,
  type SkipLogDetails,
} from "./log.js";
import { memoryRelativePath } from "./paths.js";
import type { IndexLogger, IndexedMemoryStatus } from "./types.js";

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });
const OPEN_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

export interface ExistingRowMeta {
  readonly id: string;
  readonly path: string;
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
}

export interface StoreScanResult {
  readonly recordsToUpsert: ScannedMemoryRecord[];
  readonly keptPaths: Set<string>;
  readonly skipped: number;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function getOsCode(error: unknown): string | undefined {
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

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  if (left.dev !== right.dev) {
    return false;
  }
  if ((left.ino !== 0n || right.ino !== 0n) && left.ino !== right.ino) {
    return false;
  }
  return true;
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
  let lstatBefore: BigIntStats;
  try {
    lstatBefore = await fs.lstat(dirPath, { bigint: true });
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "read_failed" };
  }

  if (lstatBefore.isSymbolicLink()) {
    return { ok: false, reason: "symlink" };
  }
  if (!lstatBefore.isDirectory()) {
    return { ok: false, reason: "not_a_directory" };
  }

  let realDirPath: string;
  try {
    realDirPath = await fs.realpath(dirPath);
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "read_failed" };
  }

  if (!isDirectChildInside(realDirPath, expectedParentRealPath)) {
    return { ok: false, reason: "symlink" };
  }

  let lstatAfter: BigIntStats;
  try {
    lstatAfter = await fs.lstat(realDirPath, { bigint: true });
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    return { ok: false, reason: "read_failed" };
  }

  if (
    lstatAfter.isSymbolicLink() ||
    !lstatAfter.isDirectory() ||
    !sameFileIdentity(lstatBefore, lstatAfter)
  ) {
    return { ok: false, reason: "symlink" };
  }

  return { ok: true, realPath: realDirPath };
}

type VerifiedFileReadResult =
  | { readonly ok: true; readonly rawBytes: Buffer; readonly mtime: number }
  | {
      readonly ok: false;
      readonly reason: "missing" | "symlink" | "not_a_file" | "read_failed";
    };

/**
 * Open the file handle FIRST (with O_NOFOLLOW when available), verify on the
 * open handle and via lstat/realpath that it is a regular file with matching
 * identity directly inside the verified project directory (no symlink,
 * junction, or swap), and only then read bytes from that same open handle.
 */
async function readVerifiedFileInProject(
  fullFilePath: string,
  realProjectPath: string,
): Promise<VerifiedFileReadResult> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(fullFilePath, OPEN_READ_FLAGS);
  } catch (error) {
    const code = getOsCode(error);
    if (code === "ELOOP") {
      return { ok: false, reason: "symlink" };
    }
    if (code === "ENOENT" || code === "EISDIR") {
      try {
        const lstat = await fs.lstat(fullFilePath);
        if (lstat.isSymbolicLink()) {
          return { ok: false, reason: "symlink" };
        }
      } catch {
        // Fall through to original open classification.
      }
      return {
        ok: false,
        reason: code === "ENOENT" ? "missing" : "not_a_file",
      };
    }
    return { ok: false, reason: "read_failed" };
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    const pathLstat = await fs.lstat(fullFilePath, { bigint: true });

    if (pathLstat.isSymbolicLink()) {
      return { ok: false, reason: "symlink" };
    }
    if (!fdStat.isFile() || !pathLstat.isFile()) {
      return { ok: false, reason: "not_a_file" };
    }
    if (!sameFileIdentity(fdStat, pathLstat)) {
      return { ok: false, reason: "read_failed" };
    }

    const realFilePath = await fs.realpath(fullFilePath);
    if (!isDirectChildInside(realFilePath, realProjectPath)) {
      return { ok: false, reason: "symlink" };
    }

    const postLstat = await fs.lstat(realFilePath, { bigint: true });
    if (
      postLstat.isSymbolicLink() ||
      !postLstat.isFile() ||
      !sameFileIdentity(fdStat, postLstat)
    ) {
      return { ok: false, reason: "symlink" };
    }

    const rawBytes = await handle.readFile();
    return {
      ok: true,
      rawBytes,
      mtime: bigIntStatMtimeMs(fdStat),
    };
  } catch (error) {
    const code = getOsCode(error);
    if (code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    if (code === "ELOOP") {
      return { ok: false, reason: "symlink" };
    }
    if (code === "EISDIR") {
      return { ok: false, reason: "not_a_file" };
    }
    return { ok: false, reason: "read_failed" };
  } finally {
    await handle.close().catch(() => {});
  }
}

function toScannedRecord(
  memory: MemoryFile,
  relPath: string,
  mtime: number,
  hash: string,
): ScannedMemoryRecord {
  return {
    id: memory.id,
    project: memory.project,
    tags: [...memory.tags],
    writer: memory.writer,
    created: memory.created,
    status: memory.status as IndexedMemoryStatus,
    flags: memory.flags ? [...memory.flags] : [],
    content: memory.body,
    path: relPath,
    mtime,
    hash,
    bodyHash: sha256Text(memory.body),
  };
}

type ParseBytesResult =
  | { readonly ok: true; readonly record: ScannedMemoryRecord }
  | { readonly ok: false; readonly skip: SkipLogDetails };

/**
 * Shared verified-bytes parser used by both full scan/reconcile and
 * incremental addMemory so they can never disagree on eligibility, content,
 * metadata, or hashes.
 */
export function parseVerifiedMemoryBytes(
  rawBytes: Buffer,
  mtime: number,
  projectName: string,
  expectedId: string,
  relFilePath: string,
): ParseBytesResult {
  const hash = sha256Bytes(rawBytes);

  let text: string;
  try {
    text = UTF8_STRICT_DECODER.decode(rawBytes);
  } catch {
    return {
      ok: false,
      skip: { code: INDEX_SKIP_REASON_CODES.INVALID_UTF8 },
    };
  }

  const parsed = parseMemory(text);
  if (!parsed.ok) {
    return {
      ok: false,
      skip: {
        code: parsed.error.code,
        ...(parsed.error.field !== undefined
          ? { field: parsed.error.field }
          : {}),
        ...(parsed.error.line !== undefined ? { line: parsed.error.line } : {}),
        ...(parsed.error.column !== undefined
          ? { column: parsed.error.column }
          : {}),
      },
    };
  }

  const memory = parsed.memory;
  if (memory.status === "review") {
    return {
      ok: false,
      skip: {
        code: INDEX_SKIP_REASON_CODES.REVIEW_STATUS_EXCLUDED,
        field: "status",
      },
    };
  }

  if (memory.id !== expectedId) {
    return {
      ok: false,
      skip: {
        code: INDEX_SKIP_REASON_CODES.ID_PATH_MISMATCH,
        field: "id",
      },
    };
  }

  if (memory.project !== projectName) {
    return {
      ok: false,
      skip: {
        code: INDEX_SKIP_REASON_CODES.PROJECT_PATH_MISMATCH,
        field: "project",
      },
    };
  }

  return {
    ok: true,
    record: toScannedRecord(memory, relFilePath, mtime, hash),
  };
}

/**
 * Shared single-file verified loader for incremental addMemory(project, id).
 * Reads bytes from disk via the exact same open-first verification and parsing
 * code path as rebuild and reconcile.
 */
export async function readAndParseMemoryFile(
  storePath: string,
  project: string,
  id: string,
): Promise<ScannedMemoryRecord> {
  let realStorePath: string;
  try {
    const storeStat = await fs.stat(storePath);
    if (!storeStat.isDirectory()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    realStorePath = await fs.realpath(storePath);
  } catch (error) {
    if (error instanceof IndexError) {
      throw error;
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const projectsRoot = projectsDir(storePath);
  const verifiedProjects = await verifyDirectChildDirectory(
    projectsRoot,
    realStorePath,
  );
  if (!verifiedProjects.ok) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const projectFullPath = path.join(projectsRoot, project);
  const verifiedProject = await verifyDirectChildDirectory(
    projectFullPath,
    verifiedProjects.realPath,
  );
  if (!verifiedProject.ok) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const fullFilePath = path.join(projectFullPath, `${id}.md`);
  const readResult = await readVerifiedFileInProject(
    fullFilePath,
    verifiedProject.realPath,
  );
  if (!readResult.ok) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const relFilePath = memoryRelativePath(project, id);
  const parsed = parseVerifiedMemoryBytes(
    readResult.rawBytes,
    readResult.mtime,
    project,
    id,
    relFilePath,
  );
  if (!parsed.ok) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
  }

  return parsed.record;
}

export async function scanStoreForIndex(
  storePath: string,
  existingByPath: ReadonlyMap<string, ExistingRowMeta>,
  logger: IndexLogger,
): Promise<StoreScanResult> {
  const recordsToUpsert: ScannedMemoryRecord[] = [];
  const keptPaths = new Set<string>();
  const seenIds = new Set<string>();
  let skipped = 0;

  let realStorePath: string;
  try {
    const storeStat = await fs.stat(storePath);
    if (!storeStat.isDirectory()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    realStorePath = await fs.realpath(storePath);
  } catch (error) {
    if (error instanceof IndexError) {
      throw error;
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const projectsRoot = projectsDir(storePath);
  const verifiedProjects = await verifyDirectChildDirectory(
    projectsRoot,
    realStorePath,
  );
  if (!verifiedProjects.ok) {
    if (verifiedProjects.reason === "missing") {
      return { recordsToUpsert, keptPaths, skipped };
    }
    if (verifiedProjects.reason === "symlink") {
      emitSkipLog(logger, "projects", {
        code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
      });
      return { recordsToUpsert, keptPaths, skipped: 1 };
    }
    if (verifiedProjects.reason === "not_a_directory") {
      emitSkipLog(logger, "projects", {
        code: INDEX_SKIP_REASON_CODES.NOT_A_DIRECTORY,
      });
      return { recordsToUpsert, keptPaths, skipped: 1 };
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let projectEntries: string[];
  try {
    projectEntries = await fs.readdir(projectsRoot);
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return { recordsToUpsert, keptPaths, skipped };
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  projectEntries.sort(compareCodeUnits);

  for (const projectName of projectEntries) {
    const projectFullPath = path.join(projectsRoot, projectName);
    const relProjectPath = path.posix.join("projects", projectName);

    const verifiedProject = await verifyDirectChildDirectory(
      projectFullPath,
      verifiedProjects.realPath,
    );
    if (!verifiedProject.ok) {
      if (verifiedProject.reason === "missing") {
        continue;
      }
      if (verifiedProject.reason === "not_a_directory") {
        // Ignore stray files directly inside projects/.
        continue;
      }
      if (verifiedProject.reason === "symlink") {
        emitSkipLog(logger, relProjectPath, {
          code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
        });
        skipped += 1;
        continue;
      }
      emitSkipLog(logger, relProjectPath, {
        code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
      });
      skipped += 1;
      continue;
    }

    if (!isValidSlug(projectName)) {
      continue;
    }

    let fileEntries: string[];
    try {
      fileEntries = await fs.readdir(projectFullPath);
    } catch (error) {
      if (getOsCode(error) === "ENOENT") {
        continue;
      }
      emitSkipLog(logger, relProjectPath, {
        code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
      });
      skipped += 1;
      continue;
    }
    fileEntries.sort(compareCodeUnits);

    for (const fileName of fileEntries) {
      if (!fileName.endsWith(".md")) {
        continue;
      }

      const fullFilePath = path.join(projectFullPath, fileName);
      const relFilePath = path.posix.join("projects", projectName, fileName);

      const readResult = await readVerifiedFileInProject(
        fullFilePath,
        verifiedProject.realPath,
      );
      if (!readResult.ok) {
        if (readResult.reason === "missing") {
          continue;
        }
        const reasonCode =
          readResult.reason === "symlink"
            ? INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED
            : readResult.reason === "not_a_file"
              ? INDEX_SKIP_REASON_CODES.NOT_A_FILE
              : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED;
        emitSkipLog(logger, relFilePath, { code: reasonCode });
        skipped += 1;
        continue;
      }

      const { rawBytes, mtime } = readResult;
      const hash = sha256Bytes(rawBytes);

      const existing = existingByPath.get(relFilePath);
      if (
        existing !== undefined &&
        existing.mtime === mtime &&
        existing.hash === hash &&
        !seenIds.has(existing.id)
      ) {
        seenIds.add(existing.id);
        keptPaths.add(relFilePath);
        continue;
      }

      const expectedId = fileName.slice(0, -3);
      const parsed = parseVerifiedMemoryBytes(
        rawBytes,
        mtime,
        projectName,
        expectedId,
        relFilePath,
      );
      if (!parsed.ok) {
        emitSkipLog(logger, relFilePath, parsed.skip);
        skipped += 1;
        continue;
      }

      if (seenIds.has(parsed.record.id)) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
          field: "id",
        });
        skipped += 1;
        continue;
      }

      seenIds.add(parsed.record.id);
      recordsToUpsert.push(parsed.record);
    }
  }

  return { recordsToUpsert, keptPaths, skipped };
}
