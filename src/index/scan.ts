import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  parseMemory,
  projectsDir,
  validateId,
  validateSlug,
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
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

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
  | { readonly ok: true; readonly rawBytes: Buffer; readonly mtime: number }
  | {
      readonly ok: false;
      readonly reason: "missing" | "symlink" | "not_a_file" | "read_failed";
    };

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

    return {
      ok: true,
      rawBytes: await handle.readFile(),
      mtime: bigIntStatMtimeMs(opened),
    };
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

function parseVerifiedMemoryBytes(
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

type MemoryReadResult =
  | Extract<ParseBytesResult, { ok: true }>
  | (Extract<ParseBytesResult, { ok: false }> & {
      readonly errorCode: "INVALID_RECORD" | "INDEX_FAILED";
    });

export async function readAndParseMemoryFile(
  projects: Extract<DirectoryListing, { ok: true }>,
  project: string,
  id: string,
  listedFiles?: Extract<DirectoryListing, { ok: true }>,
): Promise<MemoryReadResult> {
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
          : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED;
    return {
      ok: false,
      errorCode: INDEX_ERROR_CODES.INDEX_FAILED,
      skip: { code },
    };
  }
  const result = parseVerifiedMemoryBytes(
    read.rawBytes,
    read.mtime,
    project,
    id,
    memoryRelativePath(project, id),
  );
  return result.ok
    ? result
    : { ...result, errorCode: INDEX_ERROR_CODES.INVALID_RECORD };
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
      if (!filename.endsWith(".md")) continue;
      const id = filename.slice(0, -3);
      const result = await readAndParseMemoryFile(projects, project, id, files);
      if (!result.ok) {
        skip(path.posix.join("projects", project, filename), result.skip);
        continue;
      }

      const { record } = result;
      if (seenIds.has(id)) {
        skip(record.path, {
          code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
          field: "id",
        });
        continue;
      }
      seenIds.add(id);

      const existing = existingByPath.get(record.path);
      if (
        existing?.id === record.id &&
        existing.mtime === record.mtime &&
        existing.hash === record.hash
      ) {
        keptPaths.add(record.path);
      } else {
        recordsToUpsert.push(record);
      }
    }
  }
  return { recordsToUpsert, keptPaths, skipped };
}
