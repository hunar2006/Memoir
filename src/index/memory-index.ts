import { randomUUID } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { validateId, validateSlug } from "../store/index.js";
import { buildCursorScopeKey, decodeCursor, encodeCursor } from "./cursor.js";
import {
  INDEX_ERROR_CODES,
  IndexError,
  type IndexErrorCode,
} from "./errors.js";
import { haveSameTagSet, sha256Text } from "./hash.js";
import { defaultIndexLogger } from "./log.js";
import { indexDir, indexFilePath } from "./paths.js";
import { buildFtsMatchExpressions } from "./query.js";
import {
  isDirectChildInside,
  readAndParseMemoryFile,
  scanStoreForIndex,
  type ExistingRowMeta,
  type ScannedMemoryRecord,
} from "./scan.js";
import {
  META_KEY_SAFETY_RULES_VERSION,
  META_KEY_SCHEMA_VERSION,
  applyConnectionPragmas,
  checkDatabaseHealth,
  createSchema,
  dropSchema,
  isSqliteBusyOrLockedError,
  isSqlitePhysicalCorruptionError,
} from "./schema.js";
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_LIST_LIMIT,
  DEFAULT_SAFETY_RULES_VERSION,
  DEFAULT_SEARCH_LIMIT,
  INDEX_SCHEMA_VERSION,
  type GetProjectOptions,
  type GetProjectResult,
  type IndexLogger,
  type IndexMeta,
  type IndexOptions,
  type IndexSyncStats,
  type IndexedMemory,
  type IndexedMemoryStatus,
  type ListMemoriesOptions,
  type ListMemoriesResult,
  type MemoryFilter,
  type OpenIndexOptions,
  type ProjectCounts,
  type ProjectSummary,
  type SearchMemoriesOptions,
  type SearchMemoriesResult,
} from "./types.js";

const FS_RETRY_ATTEMPTS = 6;
const FS_RETRY_BASE_DELAY_MS = 25;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
const OPEN_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

interface ResolvedIndexConfig {
  readonly safetyRulesVersion: number;
  readonly busyTimeoutMs: number;
  readonly logger: IndexLogger;
}

interface VerifiedIndexDir {
  readonly dir: string;
  readonly realDir: string;
}

interface RawMemoryRow {
  id: string;
  project: string;
  tags: string;
  writer: string;
  created: string;
  status: IndexedMemoryStatus;
  flags: string;
  content: string;
}

interface NormalizedFilter {
  readonly emptyResult: boolean;
  readonly project: string | null;
  readonly projects: string[] | null;
  readonly scopeProjects: string[] | null;
  readonly tags: string[] | null;
  readonly writer: string | null;
  readonly status: IndexedMemoryStatus | null;
}

export interface StartIndexResult {
  readonly index: MemoryIndex;
  readonly action: "rebuilt" | "reconciled";
  readonly stats: IndexSyncStats;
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

function toIndexError(
  error: unknown,
  fallbackCode: IndexErrorCode = INDEX_ERROR_CODES.INDEX_FAILED,
): IndexError {
  if (error instanceof IndexError) {
    return error;
  }
  if (isSqliteBusyOrLockedError(error)) {
    return new IndexError(
      INDEX_ERROR_CODES.INDEX_FAILED,
      "Memory index is busy or locked",
    );
  }
  return new IndexError(fallbackCode);
}

function sameStatIdentity(left: BigIntStats, right: BigIntStats): boolean {
  if (left.dev !== right.dev) {
    return false;
  }
  if ((left.ino !== 0n || right.ino !== 0n) && left.ino !== right.ino) {
    return false;
  }
  return true;
}

function resolveIndexConfig(options?: IndexOptions): ResolvedIndexConfig {
  const safetyRulesVersion =
    options?.safetyRulesVersion ?? DEFAULT_SAFETY_RULES_VERSION;
  const busyTimeoutMs = options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const logger = options?.logger ?? defaultIndexLogger;

  if (
    !Number.isSafeInteger(safetyRulesVersion) ||
    safetyRulesVersion < 0 ||
    !Number.isSafeInteger(busyTimeoutMs) ||
    busyTimeoutMs < 0 ||
    typeof logger !== "function"
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  }

  return { safetyRulesVersion, busyTimeoutMs, logger };
}

function validateLimit(value: unknown, defaultLimit: number): number {
  if (value === undefined) {
    return defaultLimit;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  }
  return value;
}

function validateStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
  }
  return [...new Set(value)];
}

function normalizeFilter(filter?: MemoryFilter): NormalizedFilter {
  if (filter === undefined) {
    return {
      emptyResult: false,
      project: null,
      projects: null,
      scopeProjects: null,
      tags: null,
      writer: null,
      status: null,
    };
  }
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  }

  let project: string | null = null;
  if (filter.project !== undefined) {
    if (typeof filter.project !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    project = filter.project;
  }

  let projects: string[] | null = null;
  let scopeProjects: string[] | null = null;
  if (filter.projects !== undefined) {
    projects = validateStringArray(filter.projects);
    scopeProjects = [...projects];
  }

  let tags: string[] | null = null;
  if (filter.tags !== undefined) {
    const deduped = validateStringArray(filter.tags);
    tags = deduped.length > 0 ? deduped : null;
  }

  let writer: string | null = null;
  if (filter.writer !== undefined) {
    if (typeof filter.writer !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    writer = filter.writer;
  }

  let status: IndexedMemoryStatus | null = null;
  if (filter.status !== undefined) {
    if (filter.status !== "active" && filter.status !== "flagged") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    status = filter.status;
  }

  let emptyResult = false;
  if (projects !== null) {
    if (projects.length === 0) {
      emptyResult = true;
    } else if (project !== null) {
      if (!projects.includes(project)) {
        emptyResult = true;
      } else {
        projects = null;
      }
    }
  }

  return {
    emptyResult,
    project,
    projects,
    scopeProjects,
    tags,
    writer,
    status,
  };
}

function appendFilterClauses(
  filter: NormalizedFilter,
  clauses: string[],
  params: SQLInputValue[],
): void {
  if (filter.project !== null) {
    clauses.push("m.project = ?");
    params.push(filter.project);
  } else if (filter.projects !== null) {
    clauses.push("m.project IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(filter.projects));
  }

  if (filter.tags !== null && filter.tags.length > 0) {
    clauses.push(
      "(SELECT COUNT(DISTINCT jt.value) FROM json_each(m.tags) jt WHERE jt.value IN (SELECT value FROM json_each(?))) = ?",
    );
    params.push(JSON.stringify(filter.tags), filter.tags.length);
  }

  if (filter.writer !== null) {
    clauses.push("m.writer = ?");
    params.push(filter.writer);
  }

  if (filter.status !== null) {
    clauses.push("m.status = ?");
    params.push(filter.status);
  }
}

function parseJsonStringArray(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string")) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  return [...(parsed as string[])];
}

function mapRawRow(row: RawMemoryRow): IndexedMemory {
  if (row.status !== "active" && row.status !== "flagged") {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  return {
    id: row.id,
    project: row.project,
    tags: parseJsonStringArray(row.tags),
    writer: row.writer,
    created: row.created,
    status: row.status,
    flags: parseJsonStringArray(row.flags),
    content: row.content,
  };
}

function closeDbQuietly(db: DatabaseSync | null | undefined): void {
  if (!db) {
    return;
  }
  try {
    db.close();
  } catch {
    // Ignore close errors during cleanup.
  }
}

async function retryFsOp<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < FS_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const code = getOsCode(error);
      if (
        code === undefined ||
        !TRANSIENT_FS_CODES.has(code) ||
        attempt === FS_RETRY_ATTEMPTS - 1
      ) {
        throw error;
      }
      await delay(FS_RETRY_BASE_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

async function ensureStoreDirectory(storePath: string): Promise<string> {
  if (typeof storePath !== "string" || storePath.length === 0) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  try {
    const stat = await fs.stat(storePath);
    if (!stat.isDirectory()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    return await fs.realpath(storePath);
  } catch (error) {
    throw toIndexError(error);
  }
}

async function ensureIndexDirectory(
  storePath: string,
  realStorePath: string,
): Promise<VerifiedIndexDir> {
  const dir = indexDir(storePath);
  let statBefore: BigIntStats;
  try {
    statBefore = await fs.lstat(dir, { bigint: true });
  } catch (error) {
    if (getOsCode(error) !== "ENOENT") {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    try {
      await fs.mkdir(dir);
    } catch (mkdirError) {
      if (getOsCode(mkdirError) !== "EEXIST") {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
    }
    try {
      statBefore = await fs.lstat(dir, { bigint: true });
    } catch {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
  }

  if (statBefore.isSymbolicLink() || !statBefore.isDirectory()) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let realDir: string;
  let statAfter: BigIntStats;
  try {
    realDir = await fs.realpath(dir);
    statAfter = await fs.lstat(realDir, { bigint: true });
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (
    !isDirectChildInside(realDir, realStorePath) ||
    statAfter.isSymbolicLink() ||
    !statAfter.isDirectory() ||
    !sameStatIdentity(statBefore, statAfter)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  return { dir, realDir };
}

async function verifyExistingIndexDirectory(
  storePath: string,
  realStorePath: string,
): Promise<VerifiedIndexDir> {
  const dir = indexDir(storePath);
  let statBefore: BigIntStats;
  let realDir: string;
  let statAfter: BigIntStats;
  try {
    statBefore = await fs.lstat(dir, { bigint: true });
    if (statBefore.isSymbolicLink() || !statBefore.isDirectory()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    realDir = await fs.realpath(dir);
    statAfter = await fs.lstat(realDir, { bigint: true });
  } catch (error) {
    throw toIndexError(error);
  }

  if (
    !isDirectChildInside(realDir, realStorePath) ||
    statAfter.isSymbolicLink() ||
    !statAfter.isDirectory() ||
    !sameStatIdentity(statBefore, statAfter)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  return { dir, realDir };
}

async function checkTargetIndexFilePath(
  targetPath: string,
  realIndexDir: string,
): Promise<"missing" | "file"> {
  let statBefore: BigIntStats;
  try {
    statBefore = await fs.lstat(targetPath, { bigint: true });
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return "missing";
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (statBefore.isSymbolicLink() || !statBefore.isFile()) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let realTarget: string;
  let statAfter: BigIntStats;
  try {
    realTarget = await fs.realpath(targetPath);
    statAfter = await fs.lstat(realTarget, { bigint: true });
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (
    !isDirectChildInside(realTarget, realIndexDir) ||
    statAfter.isSymbolicLink() ||
    !statAfter.isFile() ||
    !sameStatIdentity(statBefore, statAfter)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  return "file";
}

type InspectedIndexFile = "missing" | "empty" | "sqlite_header" | "not_sqlite";

/**
 * Open the target index file first (with O_NOFOLLOW when supported), verify
 * on the open handle and lstat/realpath that it is a regular file directly
 * inside the verified .index directory, and inspect its 16-byte SQLite header
 * from that same handle.
 */
async function inspectTargetIndexFile(
  targetPath: string,
  realIndexDir: string,
): Promise<InspectedIndexFile> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(targetPath, OPEN_READ_FLAGS);
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      try {
        const lstat = await fs.lstat(targetPath);
        if (lstat.isSymbolicLink()) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
      } catch (lstatError) {
        if (lstatError instanceof IndexError) {
          throw lstatError;
        }
        if (getOsCode(lstatError) !== "ENOENT") {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
      }
      return "missing";
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  try {
    const fdStat = await handle.stat({ bigint: true });
    const pathLstat = await fs.lstat(targetPath, { bigint: true });
    if (
      pathLstat.isSymbolicLink() ||
      !fdStat.isFile() ||
      !pathLstat.isFile() ||
      !sameStatIdentity(fdStat, pathLstat)
    ) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    const realTarget = await fs.realpath(targetPath);
    if (!isDirectChildInside(realTarget, realIndexDir)) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    const postLstat = await fs.lstat(realTarget, { bigint: true });
    if (
      postLstat.isSymbolicLink() ||
      !postLstat.isFile() ||
      !sameStatIdentity(fdStat, postLstat)
    ) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    if (fdStat.size === 0n) {
      return "empty";
    }
    if (fdStat.size < BigInt(SQLITE_HEADER_MAGIC.length)) {
      return "not_sqlite";
    }
    const header = Buffer.alloc(SQLITE_HEADER_MAGIC.length);
    const { bytesRead } = await handle.read(
      header,
      0,
      SQLITE_HEADER_MAGIC.length,
      0,
    );
    if (bytesRead < SQLITE_HEADER_MAGIC.length) {
      return "not_sqlite";
    }
    return header.equals(SQLITE_HEADER_MAGIC) ? "sqlite_header" : "not_sqlite";
  } catch (error) {
    throw toIndexError(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

async function moveRegularFileIfExists(
  sourcePath: string,
  backupPath: string,
  realIndexDir: string,
): Promise<boolean> {
  const state = await checkTargetIndexFilePath(sourcePath, realIndexDir);
  if (state === "missing") {
    return false;
  }

  return await retryFsOp(async () => {
    try {
      await fs.rename(sourcePath, backupPath);
      return true;
    } catch (error) {
      if (getOsCode(error) === "ENOENT") {
        return false;
      }
      throw error;
    }
  });
}

function insertRecordsIntoFreshTables(
  db: DatabaseSync,
  records: readonly ScannedMemoryRecord[],
): void {
  const insertMemory = db.prepare(`
    INSERT INTO memories (
      id, project, tags, writer, created, status, flags, path, mtime, hash, body_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, ?)
  `);

  for (const record of records) {
    const result = insertMemory.run(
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
    );
    insertFts.run(
      result.lastInsertRowid,
      record.content,
      record.tags.join(" "),
    );
  }
}

function upsertSingleRecordInTransaction(
  db: DatabaseSync,
  record: ScannedMemoryRecord,
): void {
  const findById = db.prepare(
    "SELECT rowid, project, path FROM memories WHERE id = ?",
  );
  const findByPath = db.prepare("SELECT rowid FROM memories WHERE path = ?");
  const deleteFts = db.prepare("DELETE FROM memories_fts WHERE rowid = ?");
  const deleteMemory = db.prepare("DELETE FROM memories WHERE rowid = ?");
  const insertMemory = db.prepare(`
    INSERT INTO memories (
      id, project, tags, writer, created, status, flags, path, mtime, hash, body_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, ?)
  `);

  const existingById = findById.all(record.id) as {
    rowid: number | bigint;
    project: string;
    path: string;
  }[];
  for (const row of existingById) {
    if (row.project !== record.project) {
      throw new IndexError(INDEX_ERROR_CODES.DUPLICATE_ID);
    }
  }

  const rowidsToDelete = new Set<number | bigint>();
  for (const row of existingById) {
    rowidsToDelete.add(row.rowid);
  }
  const existingByPath = findByPath.all(record.path) as {
    rowid: number | bigint;
  }[];
  for (const row of existingByPath) {
    rowidsToDelete.add(row.rowid);
  }

  for (const rowid of rowidsToDelete) {
    deleteFts.run(rowid);
    deleteMemory.run(rowid);
  }

  const inserted = insertMemory.run(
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
  );
  insertFts.run(
    inserted.lastInsertRowid,
    record.content,
    record.tags.join(" "),
  );
}

function runWriteTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if transaction already aborted.
    }
    throw error;
  }
}

function runReadSnapshot<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN DEFERRED");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors.
    }
    throw error;
  }
}

function rebuildInPlace(
  db: DatabaseSync,
  records: readonly ScannedMemoryRecord[],
  safetyRulesVersion: number,
): void {
  runWriteTransaction(db, () => {
    dropSchema(db);
    createSchema(db, INDEX_SCHEMA_VERSION, safetyRulesVersion);
    insertRecordsIntoFreshTables(db, records);
  });
}

/**
 * Replace a missing or verified physically corrupt database file via a staged
 * SQLite database. Before touching WAL/SHM sidecars or replacing the target,
 * existing files are moved to temporary backups in the same directory so that
 * any Windows open-handle lock prevents partial/half replacement and rolls back
 * cleanly with INDEX_FAILED.
 */
async function rebuildViaStagingFile(
  storePath: string,
  records: readonly ScannedMemoryRecord[],
  config: ResolvedIndexConfig,
): Promise<DatabaseSync> {
  const realStorePath = await ensureStoreDirectory(storePath);
  const { dir: idxDir, realDir: realIdxDir } = await ensureIndexDirectory(
    storePath,
    realStorePath,
  );
  const targetPath = indexFilePath(storePath);

  await checkTargetIndexFilePath(targetPath, realIdxDir);

  const token = randomUUID();
  const stagingPath = path.join(idxDir, `index.sqlite.rebuild.${token}.tmp`);
  const backupMain = path.join(idxDir, `index.sqlite.corrupt.${token}.bak`);
  const backupWal = path.join(idxDir, `index.sqlite.corrupt.${token}.bak-wal`);
  const backupShm = path.join(idxDir, `index.sqlite.corrupt.${token}.bak-shm`);

  let stagingDb: DatabaseSync | null = null;
  let finalDb: DatabaseSync | null = null;
  const movedBackups: { original: string; backup: string }[] = [];

  const restoreBackups = async (): Promise<void> => {
    for (let i = movedBackups.length - 1; i >= 0; i -= 1) {
      const entry = movedBackups[i]!;
      await retryFsOp(() => fs.rename(entry.backup, entry.original)).catch(
        () => {},
      );
    }
  };

  try {
    stagingDb = new DatabaseSync(stagingPath);
    applyConnectionPragmas(stagingDb, config.busyTimeoutMs, { setWal: false });
    runWriteTransaction(stagingDb, () => {
      createSchema(stagingDb!, INDEX_SCHEMA_VERSION, config.safetyRulesVersion);
      insertRecordsIntoFreshTables(stagingDb!, records);
    });
    stagingDb.close();
    stagingDb = null;

    // Move target file FIRST so an open reader/writer handle on Windows fails
    // before WAL/SHM sidecars are touched.
    const movedMain = await moveRegularFileIfExists(
      targetPath,
      backupMain,
      realIdxDir,
    );
    if (movedMain) {
      movedBackups.push({ original: targetPath, backup: backupMain });
    }

    const walPath = `${targetPath}-wal`;
    const movedWal = await moveRegularFileIfExists(
      walPath,
      backupWal,
      realIdxDir,
    );
    if (movedWal) {
      movedBackups.push({ original: walPath, backup: backupWal });
    }

    const shmPath = `${targetPath}-shm`;
    const movedShm = await moveRegularFileIfExists(
      shmPath,
      backupShm,
      realIdxDir,
    );
    if (movedShm) {
      movedBackups.push({ original: shmPath, backup: backupShm });
    }

    await retryFsOp(() => fs.rename(stagingPath, targetPath));

    // Replacement succeeded; remove backups best-effort.
    for (const entry of movedBackups) {
      await fs.rm(entry.backup, { force: true }).catch(() => {});
    }
    movedBackups.length = 0;

    finalDb = new DatabaseSync(targetPath);
    applyConnectionPragmas(finalDb, config.busyTimeoutMs, { setWal: true });
    return finalDb;
  } catch {
    closeDbQuietly(stagingDb);
    closeDbQuietly(finalDb);
    if (movedBackups.length > 0) {
      await restoreBackups();
    }
    await fs.rm(stagingPath, { force: true }).catch(() => {});
    await fs.rm(`${stagingPath}-wal`, { force: true }).catch(() => {});
    await fs.rm(`${stagingPath}-shm`, { force: true }).catch(() => {});
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
}

export class MemoryIndex {
  private readonly storePath: string;
  private readonly config: ResolvedIndexConfig;
  private readonly readOnly: boolean;
  private db: DatabaseSync | null;
  private closed = false;

  /** @internal Use startIndex or openIndex to construct a MemoryIndex. */
  constructor(
    storePath: string,
    db: DatabaseSync,
    config: ResolvedIndexConfig,
    readOnly = false,
  ) {
    this.storePath = storePath;
    this.db = db;
    this.config = config;
    this.readOnly = readOnly;
  }

  get isClosed(): boolean {
    return this.closed || this.db === null;
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  close(): void {
    this.closed = true;
    const db = this.db;
    this.db = null;
    closeDbQuietly(db);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private requireDb(): DatabaseSync {
    if (this.closed || this.db === null) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
    }
    return this.db;
  }

  private requireWritableDb(): DatabaseSync {
    const db = this.requireDb();
    if (this.readOnly) {
      throw new IndexError(
        INDEX_ERROR_CODES.INDEX_FAILED,
        "Memory index is opened in read-only mode",
      );
    }
    return db;
  }

  // ---------------------------------------------------------------------------
  // Modifying operations (caller owns the write lock in P1-04)
  // ---------------------------------------------------------------------------

  async reconcile(): Promise<IndexSyncStats> {
    try {
      const db = this.requireWritableDb();
      let existingRows: ExistingRowMeta[];
      try {
        existingRows = db
          .prepare("SELECT id, path, mtime, hash FROM memories")
          .all() as unknown as ExistingRowMeta[];
      } catch (error) {
        throw toIndexError(error);
      }

      const existingByPath = new Map<string, ExistingRowMeta>();
      for (const row of existingRows) {
        existingByPath.set(row.path, row);
      }

      const scan = await scanStoreForIndex(
        this.storePath,
        existingByPath,
        this.config.logger,
      );

      // Recheck lifecycle after async scan; closed is terminal.
      const activeDb = this.requireWritableDb();

      const upsertedPaths = new Set(scan.recordsToUpsert.map((r) => r.path));
      const pathsToRemove: string[] = [];
      for (const row of existingRows) {
        if (!scan.keptPaths.has(row.path) && !upsertedPaths.has(row.path)) {
          pathsToRemove.push(row.path);
        }
      }

      let added = 0;
      let updated = 0;
      for (const record of scan.recordsToUpsert) {
        if (existingByPath.has(record.path)) {
          updated += 1;
        } else {
          added += 1;
        }
      }

      try {
        runWriteTransaction(activeDb, () => {
          const findByPath = activeDb.prepare(
            "SELECT rowid FROM memories WHERE path = ?",
          );
          const deleteFts = activeDb.prepare(
            "DELETE FROM memories_fts WHERE rowid = ?",
          );
          const deleteMem = activeDb.prepare(
            "DELETE FROM memories WHERE rowid = ?",
          );

          for (const relPath of pathsToRemove) {
            const found = findByPath.all(relPath) as {
              rowid: number | bigint;
            }[];
            for (const row of found) {
              deleteFts.run(row.rowid);
              deleteMem.run(row.rowid);
            }
          }

          for (const record of scan.recordsToUpsert) {
            upsertSingleRecordInTransaction(activeDb, record);
          }
        });
      } catch (error) {
        throw toIndexError(error);
      }

      return {
        indexed: scan.keptPaths.size + scan.recordsToUpsert.length,
        added,
        updated,
        unchanged: scan.keptPaths.size,
        removed: pathsToRemove.length,
        skipped: scan.skipped,
      };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  async rebuild(): Promise<IndexSyncStats> {
    try {
      this.requireWritableDb();
      const scan = await scanStoreForIndex(
        this.storePath,
        new Map(),
        this.config.logger,
      );

      // Recheck lifecycle after async scan; closed is terminal.
      const currentDb = this.requireWritableDb();

      try {
        rebuildInPlace(
          currentDb,
          scan.recordsToUpsert,
          this.config.safetyRulesVersion,
        );
        return {
          indexed: scan.recordsToUpsert.length,
          added: scan.recordsToUpsert.length,
          updated: 0,
          unchanged: 0,
          removed: 0,
          skipped: scan.skipped,
        };
      } catch (error) {
        // Contention (busy/locked) and other non-corruption errors must keep
        // the live usable handle intact and never replace the physical file.
        if (
          isSqliteBusyOrLockedError(error) ||
          !isSqlitePhysicalCorruptionError(error)
        ) {
          throw toIndexError(error);
        }
      }

      // Only verified physical corruption triggers physical file replacement.
      if (this.closed) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
      }

      this.db = null;
      closeDbQuietly(currentDb);

      let freshDb: DatabaseSync;
      try {
        freshDb = await rebuildViaStagingFile(
          this.storePath,
          scan.recordsToUpsert,
          this.config,
        );
      } catch (error) {
        if (this.closed) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
        }
        throw toIndexError(error);
      }

      // Recheck lifecycle after async replacement; close newly opened handle
      // immediately if close() ran while rebuild was in flight.
      if (this.closed) {
        closeDbQuietly(freshDb);
        throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
      }

      this.db = freshDb;

      return {
        indexed: scan.recordsToUpsert.length,
        added: scan.recordsToUpsert.length,
        updated: 0,
        unchanged: 0,
        removed: 0,
        skipped: scan.skipped,
      };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  /**
   * Incrementally index one persisted memory file by its (project, id) target.
   * Reads, verifies, parses, and hashes the file from disk through the exact
   * same code path as rebuild and reconcile so they can never disagree.
   */
  async addMemory(project: string, id: string): Promise<IndexedMemory> {
    try {
      this.requireWritableDb();

      if (validateSlug(project) !== null || validateId(id) !== null) {
        throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
      }

      const record = await readAndParseMemoryFile(this.storePath, project, id);

      // Recheck lifecycle after async disk read; closed is terminal.
      const activeDb = this.requireWritableDb();

      try {
        runWriteTransaction(activeDb, () => {
          upsertSingleRecordInTransaction(activeDb, record);
        });
      } catch (error) {
        throw toIndexError(error);
      }

      return {
        id: record.id,
        project: record.project,
        tags: [...record.tags],
        writer: record.writer,
        created: record.created,
        status: record.status,
        flags: [...record.flags],
        content: record.content,
      };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Read operations (lock-free under WAL mode)
  // ---------------------------------------------------------------------------

  getMeta(): IndexMeta {
    const db = this.requireDb();
    try {
      const rows = db
        .prepare(
          "SELECT key, value FROM meta WHERE key IN ('schema_version', 'safety_rules_version')",
        )
        .all() as { key?: unknown; value?: unknown }[];
      const map = new Map<string, string>();
      for (const row of rows) {
        if (typeof row.key === "string" && typeof row.value === "string") {
          map.set(row.key, row.value);
        }
      }
      const schemaVersion = Number(map.get(META_KEY_SCHEMA_VERSION));
      const safetyRulesVersion = Number(map.get(META_KEY_SAFETY_RULES_VERSION));
      if (
        !Number.isSafeInteger(schemaVersion) ||
        !Number.isSafeInteger(safetyRulesVersion)
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
      return { schemaVersion, safetyRulesVersion };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  search(options: SearchMemoriesOptions): SearchMemoriesResult {
    const db = this.requireDb();
    if (typeof options !== "object" || options === null) {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }

    const matchExpressions = buildFtsMatchExpressions(options.query);
    const limit = validateLimit(options.limit, DEFAULT_SEARCH_LIMIT);
    const filter = normalizeFilter(options);

    if (matchExpressions === null || filter.emptyResult) {
      return { results: [], truncated: false };
    }

    const runQuery = (matchExpr: string): RawMemoryRow[] => {
      const clauses = ["memories_fts MATCH ?"];
      const params: SQLInputValue[] = [matchExpr];
      appendFilterClauses(filter, clauses, params);
      params.push(limit + 1);

      const sql = `
        SELECT
          m.id,
          m.project,
          m.tags,
          m.writer,
          m.created,
          m.status,
          m.flags,
          memories_fts.content AS content
        FROM memories_fts
        JOIN memories m ON m.rowid = memories_fts.rowid
        WHERE ${clauses.join(" AND ")}
        ORDER BY bm25(memories_fts) ASC, m.created DESC, m.id DESC
        LIMIT ?
      `;
      return db.prepare(sql).all(...params) as unknown as RawMemoryRow[];
    };

    try {
      // Keep the AND pass and optional OR fallback inside one read snapshot
      // so a concurrent WAL commit cannot make them disagree.
      const rows = runReadSnapshot(db, () => {
        const andRows = runQuery(matchExpressions.andExpr);
        if (andRows.length > 0 || matchExpressions.orExpr === null) {
          return andRows;
        }
        return runQuery(matchExpressions.orExpr);
      });

      const truncated = rows.length > limit;
      const sliced = truncated ? rows.slice(0, limit) : rows;
      return {
        results: sliced.map(mapRawRow),
        truncated,
      };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  list(options?: ListMemoriesOptions): ListMemoriesResult {
    const db = this.requireDb();
    if (
      options !== undefined &&
      (typeof options !== "object" ||
        options === null ||
        Array.isArray(options))
    ) {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }

    const limit = validateLimit(options?.limit, DEFAULT_LIST_LIMIT);
    const filter = normalizeFilter(options);
    const scopeKey = buildCursorScopeKey({
      kind: "list",
      project: filter.project,
      projects: filter.scopeProjects,
      tags: filter.tags,
      writer: filter.writer,
      status: filter.status,
    });

    const decodedCursor =
      options?.cursor !== undefined
        ? decodeCursor(options.cursor, scopeKey)
        : null;

    if (filter.emptyResult) {
      return { items: [], nextCursor: null };
    }

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    appendFilterClauses(filter, clauses, params);

    if (decodedCursor !== null) {
      clauses.push("(m.created < ? OR (m.created = ? AND m.id < ?))");
      params.push(
        decodedCursor.created,
        decodedCursor.created,
        decodedCursor.id,
      );
    }

    params.push(limit + 1);
    const whereClause =
      clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const sql = `
      SELECT
        m.id,
        m.project,
        m.tags,
        m.writer,
        m.created,
        m.status,
        m.flags,
        f.content AS content
      FROM memories m
      JOIN memories_fts f ON f.rowid = m.rowid
      ${whereClause}
      ORDER BY m.created DESC, m.id DESC
      LIMIT ?
    `;

    try {
      const rows = db.prepare(sql).all(...params) as unknown as RawMemoryRow[];
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(mapRawRow);
      const lastItem = items[items.length - 1];
      const nextCursor =
        hasMore && lastItem !== undefined
          ? encodeCursor(scopeKey, lastItem.created, lastItem.id)
          : null;
      return { items, nextCursor };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  listProjects(allowedProjects?: readonly string[]): string[] {
    const db = this.requireDb();
    const allowed =
      allowedProjects !== undefined
        ? validateStringArray(allowedProjects)
        : null;

    if (allowed !== null && allowed.length === 0) {
      return [];
    }

    try {
      const rows =
        allowed !== null
          ? (db
              .prepare(
                "SELECT DISTINCT project FROM memories WHERE project IN (SELECT value FROM json_each(?)) ORDER BY project ASC",
              )
              .all(JSON.stringify(allowed)) as { project: string }[])
          : (db
              .prepare(
                "SELECT DISTINCT project FROM memories ORDER BY project ASC",
              )
              .all() as { project: string }[]);

      return rows.map((row) => row.project);
    } catch (error) {
      throw toIndexError(error);
    }
  }

  getProjectSummary(
    project: string,
    allowedProjects?: readonly string[],
  ): ProjectSummary | null {
    const db = this.requireDb();
    if (typeof project !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    const allowed =
      allowedProjects !== undefined
        ? validateStringArray(allowedProjects)
        : null;

    if (allowed !== null && !allowed.includes(project)) {
      return null;
    }

    try {
      return runReadSnapshot(db, () => readProjectSummary(db, project));
    } catch (error) {
      throw toIndexError(error);
    }
  }

  getProject(options: GetProjectOptions): GetProjectResult | null {
    const db = this.requireDb();
    if (typeof options !== "object" || options === null) {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    if (typeof options.project !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }

    const allowed =
      options.allowedProjects !== undefined
        ? validateStringArray(options.allowedProjects)
        : null;
    const limit = validateLimit(options.limit, DEFAULT_LIST_LIMIT);

    const scopeKey = buildCursorScopeKey({
      kind: "get_project",
      project: options.project,
      projects: allowed,
      tags: null,
      writer: null,
      status: null,
    });

    const decodedCursor =
      options.cursor !== undefined
        ? decodeCursor(options.cursor, scopeKey)
        : null;

    if (allowed !== null && !allowed.includes(options.project)) {
      return null;
    }

    try {
      return runReadSnapshot(db, () => {
        const summary = readProjectSummary(db, options.project);
        if (summary === null) {
          return null;
        }

        const clauses = ["m.project = ?"];
        const params: SQLInputValue[] = [options.project];
        if (decodedCursor !== null) {
          clauses.push("(m.created < ? OR (m.created = ? AND m.id < ?))");
          params.push(
            decodedCursor.created,
            decodedCursor.created,
            decodedCursor.id,
          );
        }
        params.push(limit + 1);

        const sql = `
          SELECT
            m.id,
            m.project,
            m.tags,
            m.writer,
            m.created,
            m.status,
            m.flags,
            f.content AS content
          FROM memories m
          JOIN memories_fts f ON f.rowid = m.rowid
          WHERE ${clauses.join(" AND ")}
          ORDER BY m.created DESC, m.id DESC
          LIMIT ?
        `;
        const rows = db
          .prepare(sql)
          .all(...params) as unknown as RawMemoryRow[];
        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const memories = pageRows.map(mapRawRow);
        const lastItem = memories[memories.length - 1];
        const nextCursor =
          hasMore && lastItem !== undefined
            ? encodeCursor(scopeKey, lastItem.created, lastItem.id)
            : null;

        return {
          ...summary,
          memories,
          nextCursor,
        };
      });
    } catch (error) {
      throw toIndexError(error);
    }
  }

  findDuplicate(
    project: string,
    body: string,
    tags: readonly string[],
  ): IndexedMemory | null {
    const db = this.requireDb();
    if (typeof project !== "string" || typeof body !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    const requestedTags = validateStringArray(tags);
    const bodyHash = sha256Text(body);

    try {
      const rows = db
        .prepare(
          `
          SELECT
            m.id,
            m.project,
            m.tags,
            m.writer,
            m.created,
            m.status,
            m.flags,
            f.content AS content
          FROM memories m
          JOIN memories_fts f ON f.rowid = m.rowid
          WHERE m.project = ? AND m.body_hash = ?
          ORDER BY m.created ASC, m.id ASC
          `,
        )
        .all(project, bodyHash) as unknown as RawMemoryRow[];

      for (const row of rows) {
        if (row.content !== body) {
          continue;
        }
        const parsed = mapRawRow(row);
        if (haveSameTagSet(parsed.tags, requestedTags)) {
          return parsed;
        }
      }
      return null;
    } catch (error) {
      throw toIndexError(error);
    }
  }
}

function readProjectSummary(
  db: DatabaseSync,
  project: string,
): ProjectSummary | null {
  const countRows = db
    .prepare(
      "SELECT status, COUNT(*) AS count FROM memories WHERE project = ? GROUP BY status",
    )
    .all(project) as { status: string; count: number }[];

  const counts: ProjectCounts = { active: 0, flagged: 0 };
  for (const row of countRows) {
    if (row.status === "active") {
      counts.active = row.count;
    } else if (row.status === "flagged") {
      counts.flagged = row.count;
    }
  }

  if (counts.active + counts.flagged === 0) {
    return null;
  }

  const writerRows = db
    .prepare(
      "SELECT DISTINCT writer FROM memories WHERE project = ? ORDER BY writer ASC",
    )
    .all(project) as { writer: string }[];

  const tagRows = db
    .prepare(
      "SELECT DISTINCT j.value AS tag FROM memories m, json_each(m.tags) j WHERE m.project = ? ORDER BY j.value ASC",
    )
    .all(project) as { tag: string }[];

  return {
    project,
    counts,
    writers: writerRows.map((row) => row.writer),
    tags: tagRows.map((row) => row.tag),
  };
}

export async function startIndex(
  storePath: string,
  options?: IndexOptions,
): Promise<StartIndexResult> {
  try {
    const config = resolveIndexConfig(options);
    const realStorePath = await ensureStoreDirectory(storePath);
    const { realDir: realIdxDir } = await ensureIndexDirectory(
      storePath,
      realStorePath,
    );
    const targetPath = indexFilePath(storePath);

    const fileState = await inspectTargetIndexFile(targetPath, realIdxDir);

    if (fileState === "missing") {
      const scan = await scanStoreForIndex(storePath, new Map(), config.logger);
      const db = await rebuildViaStagingFile(
        storePath,
        scan.recordsToUpsert,
        config,
      );
      const index = new MemoryIndex(storePath, db, config);
      return {
        index,
        action: "rebuilt",
        stats: {
          indexed: scan.recordsToUpsert.length,
          added: scan.recordsToUpsert.length,
          updated: 0,
          unchanged: 0,
          removed: 0,
          skipped: scan.skipped,
        },
      };
    }

    let db: DatabaseSync | null = null;
    let health: ReturnType<typeof checkDatabaseHealth>;

    if (fileState === "not_sqlite") {
      health = { ok: false, reason: "physical_corrupt" };
    } else {
      try {
        db = new DatabaseSync(targetPath);
        applyConnectionPragmas(db, config.busyTimeoutMs, { setWal: true });
        health = checkDatabaseHealth(
          db,
          INDEX_SCHEMA_VERSION,
          config.safetyRulesVersion,
          { checkFtsIntegrity: true },
        );
      } catch (error) {
        closeDbQuietly(db);
        db = null;
        if (isSqliteBusyOrLockedError(error)) {
          throw new IndexError(
            INDEX_ERROR_CODES.INDEX_FAILED,
            "Memory index is busy or locked",
          );
        }
        if (!isSqlitePhysicalCorruptionError(error)) {
          throw toIndexError(error);
        }
        health = { ok: false, reason: "physical_corrupt" };
      }
    }

    if (health.ok && db !== null) {
      const index = new MemoryIndex(storePath, db, config);
      try {
        const stats = await index.reconcile();
        return { index, action: "reconciled", stats };
      } catch (error) {
        index.close();
        throw toIndexError(error);
      }
    }

    if (!health.ok && health.reason === "busy") {
      closeDbQuietly(db);
      throw new IndexError(
        INDEX_ERROR_CODES.INDEX_FAILED,
        "Memory index is busy or locked",
      );
    }

    if (!health.ok && health.reason === "error") {
      closeDbQuietly(db);
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    let scan: Awaited<ReturnType<typeof scanStoreForIndex>> | null = null;

    if (
      db !== null &&
      !health.ok &&
      (health.reason === "version_mismatch" ||
        health.reason === "schema_mismatch" ||
        health.reason === "logical_corrupt")
    ) {
      try {
        scan = await scanStoreForIndex(storePath, new Map(), config.logger);
        rebuildInPlace(db, scan.recordsToUpsert, config.safetyRulesVersion);
        const index = new MemoryIndex(storePath, db, config);
        return {
          index,
          action: "rebuilt",
          stats: {
            indexed: scan.recordsToUpsert.length,
            added: scan.recordsToUpsert.length,
            updated: 0,
            unchanged: 0,
            removed: 0,
            skipped: scan.skipped,
          },
        };
      } catch (error) {
        closeDbQuietly(db);
        db = null;
        if (
          isSqliteBusyOrLockedError(error) ||
          !isSqlitePhysicalCorruptionError(error)
        ) {
          throw toIndexError(error);
        }
      }
    } else {
      closeDbQuietly(db);
      db = null;
    }

    // Verified physical corruption only: replace the physical file via staging.
    const finalScan =
      scan ?? (await scanStoreForIndex(storePath, new Map(), config.logger));
    const freshDb = await rebuildViaStagingFile(
      storePath,
      finalScan.recordsToUpsert,
      config,
    );
    const index = new MemoryIndex(storePath, freshDb, config);
    return {
      index,
      action: "rebuilt",
      stats: {
        indexed: finalScan.recordsToUpsert.length,
        added: finalScan.recordsToUpsert.length,
        updated: 0,
        unchanged: 0,
        removed: 0,
        skipped: finalScan.skipped,
      },
    };
  } catch (error) {
    throw toIndexError(error);
  }
}

export async function openIndex(
  storePath: string,
  options?: OpenIndexOptions,
): Promise<MemoryIndex> {
  try {
    const mode = options?.mode ?? "start";
    if (mode !== "start" && mode !== "readonly") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }

    if (mode === "start") {
      const started = await startIndex(storePath, options);
      return started.index;
    }

    const config = resolveIndexConfig(options);
    const realStorePath = await ensureStoreDirectory(storePath);
    const { realDir: realIdxDir } = await verifyExistingIndexDirectory(
      storePath,
      realStorePath,
    );

    const targetPath = indexFilePath(storePath);
    const fileState = await inspectTargetIndexFile(targetPath, realIdxDir);
    if (fileState !== "sqlite_header") {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(targetPath);
      applyConnectionPragmas(db, config.busyTimeoutMs, { setWal: false });
      const jmRow = db.prepare("PRAGMA journal_mode").get() as
        { journal_mode?: unknown } | undefined;
      if (
        typeof jmRow?.journal_mode !== "string" ||
        jmRow.journal_mode.toLowerCase() !== "wal"
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
      const health = checkDatabaseHealth(
        db,
        INDEX_SCHEMA_VERSION,
        config.safetyRulesVersion,
        { checkFtsIntegrity: false },
      );
      if (!health.ok) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
      return new MemoryIndex(storePath, db, config, true);
    } catch (error) {
      closeDbQuietly(db);
      throw toIndexError(error);
    }
  } catch (error) {
    throw toIndexError(error);
  }
}

export async function rebuildIndex(
  storePath: string,
  options?: IndexOptions,
): Promise<IndexSyncStats> {
  try {
    const config = resolveIndexConfig(options);
    const realStorePath = await ensureStoreDirectory(storePath);
    const { realDir: realIdxDir } = await ensureIndexDirectory(
      storePath,
      realStorePath,
    );
    const targetPath = indexFilePath(storePath);

    const fileState = await inspectTargetIndexFile(targetPath, realIdxDir);
    const scan = await scanStoreForIndex(storePath, new Map(), config.logger);

    if (fileState !== "missing") {
      let existingDb: DatabaseSync | null = null;
      let needsPhysicalReplacement = fileState === "not_sqlite";

      if (!needsPhysicalReplacement) {
        try {
          existingDb = new DatabaseSync(targetPath);
          applyConnectionPragmas(existingDb, config.busyTimeoutMs, {
            setWal: true,
          });
          const qcRows = existingDb.prepare("PRAGMA quick_check(1)").all() as {
            quick_check?: unknown;
          }[];
          if (qcRows.length === 1 && qcRows[0]?.quick_check === "ok") {
            rebuildInPlace(
              existingDb,
              scan.recordsToUpsert,
              config.safetyRulesVersion,
            );
            closeDbQuietly(existingDb);
            existingDb = null;
            return {
              indexed: scan.recordsToUpsert.length,
              added: scan.recordsToUpsert.length,
              updated: 0,
              unchanged: 0,
              removed: 0,
              skipped: scan.skipped,
            };
          }
          needsPhysicalReplacement = true;
        } catch (error) {
          if (isSqliteBusyOrLockedError(error)) {
            throw new IndexError(
              INDEX_ERROR_CODES.INDEX_FAILED,
              "Memory index is busy or locked",
            );
          }
          if (isSqlitePhysicalCorruptionError(error)) {
            needsPhysicalReplacement = true;
          } else {
            throw toIndexError(error);
          }
        } finally {
          closeDbQuietly(existingDb);
        }
      }

      if (!needsPhysicalReplacement) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
    }

    const freshDb = await rebuildViaStagingFile(
      storePath,
      scan.recordsToUpsert,
      config,
    );
    closeDbQuietly(freshDb);
    return {
      indexed: scan.recordsToUpsert.length,
      added: scan.recordsToUpsert.length,
      updated: 0,
      unchanged: 0,
      removed: 0,
      skipped: scan.skipped,
    };
  } catch (error) {
    throw toIndexError(error);
  }
}
