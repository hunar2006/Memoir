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
import { INDEX_SKIP_REASON_CODES, emitSkipLog } from "./log.js";
import type { IndexLogger, IndexedMemoryStatus } from "./types.js";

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

async function readRegularFileWithMeta(
  fullFilePath: string,
): Promise<
  | { ok: true; rawBytes: Buffer; mtime: number }
  | { ok: false; reason: "missing" | "not_a_file" | "read_failed" }
> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(fullFilePath, "r");
  } catch (error) {
    const code = getOsCode(error);
    if (code === "ENOENT") {
      return { ok: false, reason: "missing" };
    }
    if (code === "EISDIR") {
      return { ok: false, reason: "not_a_file" };
    }
    return { ok: false, reason: "read_failed" };
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return { ok: false, reason: "not_a_file" };
    }
    const rawBytes = await handle.readFile();
    return { ok: true, rawBytes, mtime: fdStat.mtimeMs };
  } catch (error) {
    const code = getOsCode(error);
    if (code === "ENOENT") {
      return { ok: false, reason: "missing" };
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

export async function scanStoreForIndex(
  storePath: string,
  existingByPath: ReadonlyMap<string, ExistingRowMeta>,
  logger: IndexLogger,
): Promise<StoreScanResult> {
  const recordsToUpsert: ScannedMemoryRecord[] = [];
  const keptPaths = new Set<string>();
  const seenIds = new Set<string>();
  let skipped = 0;

  const projectsRoot = projectsDir(storePath);

  let projectsStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    projectsStat = await fs.lstat(projectsRoot);
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return { recordsToUpsert, keptPaths, skipped };
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (projectsStat.isSymbolicLink()) {
    emitSkipLog(logger, "projects", {
      code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
    });
    return { recordsToUpsert, keptPaths, skipped: 1 };
  }

  if (!projectsStat.isDirectory()) {
    emitSkipLog(logger, "projects", {
      code: INDEX_SKIP_REASON_CODES.NOT_A_DIRECTORY,
    });
    return { recordsToUpsert, keptPaths, skipped: 1 };
  }

  let realStorePath: string;
  let realProjectsRoot: string;
  try {
    realStorePath = await fs.realpath(storePath);
    realProjectsRoot = await fs.realpath(projectsRoot);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (!isPathStrictlyInside(realProjectsRoot, realStorePath)) {
    emitSkipLog(logger, "projects", {
      code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
    });
    return { recordsToUpsert, keptPaths, skipped: 1 };
  }

  let projectEntries: string[];
  try {
    projectEntries = await fs.readdir(projectsRoot);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  projectEntries.sort(compareCodeUnits);

  for (const projectName of projectEntries) {
    const projectFullPath = path.join(projectsRoot, projectName);
    const relProjectPath = `projects/${projectName}`;

    let projectStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      projectStat = await fs.lstat(projectFullPath);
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

    if (projectStat.isSymbolicLink()) {
      emitSkipLog(logger, relProjectPath, {
        code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
      });
      skipped += 1;
      continue;
    }

    if (!projectStat.isDirectory()) {
      continue;
    }

    if (!isValidSlug(projectName)) {
      continue;
    }

    let realProjectPath: string;
    try {
      realProjectPath = await fs.realpath(projectFullPath);
    } catch {
      emitSkipLog(logger, relProjectPath, {
        code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
      });
      skipped += 1;
      continue;
    }

    if (!isPathStrictlyInside(realProjectPath, realProjectsRoot)) {
      emitSkipLog(logger, relProjectPath, {
        code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
      });
      skipped += 1;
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
      const relFilePath = `projects/${projectName}/${fileName}`;

      let fileStat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        fileStat = await fs.lstat(fullFilePath);
      } catch (error) {
        if (getOsCode(error) === "ENOENT") {
          continue;
        }
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
        });
        skipped += 1;
        continue;
      }

      if (fileStat.isSymbolicLink()) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
        });
        skipped += 1;
        continue;
      }

      if (!fileStat.isFile()) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.NOT_A_FILE,
        });
        skipped += 1;
        continue;
      }

      let realFilePath: string;
      try {
        realFilePath = await fs.realpath(fullFilePath);
      } catch (error) {
        if (getOsCode(error) === "ENOENT") {
          continue;
        }
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
        });
        skipped += 1;
        continue;
      }

      if (!isPathStrictlyInside(realFilePath, realProjectPath)) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED,
        });
        skipped += 1;
        continue;
      }

      const readResult = await readRegularFileWithMeta(fullFilePath);
      if (!readResult.ok) {
        if (readResult.reason === "missing") {
          continue;
        }
        emitSkipLog(logger, relFilePath, {
          code:
            readResult.reason === "not_a_file"
              ? INDEX_SKIP_REASON_CODES.NOT_A_FILE
              : INDEX_SKIP_REASON_CODES.FILE_READ_FAILED,
        });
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

      const parsed = parseMemory(rawBytes.toString("utf8"));
      if (!parsed.ok) {
        emitSkipLog(logger, relFilePath, {
          code: parsed.error.code,
          ...(parsed.error.field !== undefined
            ? { field: parsed.error.field }
            : {}),
          ...(parsed.error.line !== undefined
            ? { line: parsed.error.line }
            : {}),
          ...(parsed.error.column !== undefined
            ? { column: parsed.error.column }
            : {}),
        });
        skipped += 1;
        continue;
      }

      const memory = parsed.memory;
      if (memory.status === "review") {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.REVIEW_STATUS_EXCLUDED,
          field: "status",
        });
        skipped += 1;
        continue;
      }

      const expectedId = fileName.slice(0, -3);
      if (memory.id !== expectedId) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.ID_PATH_MISMATCH,
          field: "id",
        });
        skipped += 1;
        continue;
      }

      if (memory.project !== projectName) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.PROJECT_PATH_MISMATCH,
          field: "project",
        });
        skipped += 1;
        continue;
      }

      if (seenIds.has(memory.id)) {
        emitSkipLog(logger, relFilePath, {
          code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
          field: "id",
        });
        skipped += 1;
        continue;
      }

      seenIds.add(memory.id);
      recordsToUpsert.push(toScannedRecord(memory, relFilePath, mtime, hash));
    }
  }

  return { recordsToUpsert, keptPaths, skipped };
}
