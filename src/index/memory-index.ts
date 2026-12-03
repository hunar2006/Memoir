import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  memoryFilePath,
  validateCreated,
  validateFlags,
  validateId,
  validateSlug,
  validateStatus,
  validateTags,
  validateWriter,
  type MemoryFile,
} from "../store/index.js";
import { buildCursorScopeKey, decodeCursor, encodeCursor } from "./cursor.js";
import { INDEX_ERROR_CODES, IndexError } from "./errors.js";
import { haveSameTagSet, sha256Bytes, sha256Text } from "./hash.js";
import { defaultIndexLogger } from "./log.js";
import { indexDir, indexFilePath, memoryRelativePath } from "./paths.js";
import { buildFtsMatchExpressions } from "./query.js";
import {
  isPathStrictlyInside,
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
} from "./schema.js";
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_LIST_LIMIT,
  DEFAULT_SAFETY_RULES_VERSION,
  DEFAULT_SEARCH_LIMIT,
  INDEX_SCHEMA_VERSION,
  type AddMemoryOptions,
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

interface ResolvedIndexConfig {
  readonly safetyRulesVersion: number;
  readonly busyTimeoutMs: number;
  readonly logger: IndexLogger;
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
  if (filter.projects !== undefined) {
    projects = validateStringArray(filter.projects);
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

async function removeFileIfExists(filePath: string): Promise<void> {
  await retryFsOp(async () => {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if (getOsCode(error) === "ENOENT") {
        return;
      }
      throw error;
    }
  });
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
    if (error instanceof IndexError) {
      throw error;
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
}

async function ensureIndexDirectory(
  storePath: string,
  realStorePath: string,
): Promise<string> {
  const dir = indexDir(storePath);
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(dir);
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
      stat = await fs.lstat(dir);
    } catch {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let realIndexDir: string;
  try {
    realIndexDir = await fs.realpath(dir);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (!isPathStrictlyInside(realIndexDir, realStorePath)) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  return dir;
}

async function checkTargetIndexFilePath(
  targetPath: string,
  realIndexDir: string,
): Promise<"missing" | "file"> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(targetPath);
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return "missing";
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(targetPath);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (!isPathStrictlyInside(realTarget, realIndexDir)) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  return "file";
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
  const findExisting = db.prepare(
    "SELECT rowid FROM memories WHERE id = ? OR path = ?",
  );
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

  const existingRows = findExisting.all(record.id, record.path) as {
    rowid: number | bigint;
  }[];
  for (const row of existingRows) {
    deleteFts.run(row.rowid);
    deleteMemory.run(row.rowid);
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

async function rebuildViaStagingFile(
  storePath: string,
  records: readonly ScannedMemoryRecord[],
  config: ResolvedIndexConfig,
): Promise<DatabaseSync> {
  const realStorePath = await ensureStoreDirectory(storePath);
  const idxDir = await ensureIndexDirectory(storePath, realStorePath);
  const realIdxDir = await fs.realpath(idxDir);
  const targetPath = indexFilePath(storePath);

  await checkTargetIndexFilePath(targetPath, realIdxDir);

  const stagingPath = path.join(
    idxDir,
    `index.sqlite.rebuild.${randomUUID()}.tmp`,
  );

  let stagingDb: DatabaseSync | null = null;
  let finalDb: DatabaseSync | null = null;

  try {
    stagingDb = new DatabaseSync(stagingPath);
    applyConnectionPragmas(stagingDb, config.busyTimeoutMs, { setWal: false });
    runWriteTransaction(stagingDb, () => {
      createSchema(stagingDb!, INDEX_SCHEMA_VERSION, config.safetyRulesVersion);
      insertRecordsIntoFreshTables(stagingDb!, records);
    });
    stagingDb.close();
    stagingDb = null;

    await removeFileIfExists(`${targetPath}-wal`);
    await removeFileIfExists(`${targetPath}-shm`);

    await retryFsOp(async () => {
      try {
        await fs.rename(stagingPath, targetPath);
      } catch (error) {
        const code = getOsCode(error);
        if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
          try {
            await fs.unlink(targetPath);
          } catch (unlinkError) {
            if (getOsCode(unlinkError) !== "ENOENT") {
              throw error;
            }
          }
          await fs.rename(stagingPath, targetPath);
          return;
        }
        throw error;
      }
    });

    finalDb = new DatabaseSync(targetPath);
    applyConnectionPragmas(finalDb, config.busyTimeoutMs, { setWal: true });
    return finalDb;
  } catch {
    closeDbQuietly(stagingDb);
    closeDbQuietly(finalDb);
    await fs.rm(stagingPath, { force: true }).catch(() => {});
    await fs.rm(`${stagingPath}-wal`, { force: true }).catch(() => {});
    await fs.rm(`${stagingPath}-shm`, { force: true }).catch(() => {});
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
}

function validateMemoryForAdd(memory: unknown): MemoryFile {
  if (typeof memory !== "object" || memory === null || Array.isArray(memory)) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
  }
  const candidate = memory as Partial<MemoryFile>;
  if (
    validateId(candidate.id) !== null ||
    validateSlug(candidate.project) !== null ||
    validateTags(candidate.tags) !== null ||
    validateWriter(candidate.writer) !== null ||
    validateCreated(candidate.created) !== null ||
    validateStatus(candidate.status) !== null ||
    typeof candidate.body !== "string"
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
  }

  if (candidate.status === "review") {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
  }

  if (candidate.status === "active") {
    if (candidate.flags !== undefined) {
      if (!Array.isArray(candidate.flags) || candidate.flags.length > 0) {
        throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
      }
    }
  } else if (validateFlags(candidate.flags, candidate.status!) !== null) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
  }

  return {
    id: candidate.id!,
    project: candidate.project!,
    tags: [...candidate.tags!],
    writer: candidate.writer!,
    created: candidate.created!,
    status: candidate.status!,
    ...(candidate.flags !== undefined ? { flags: [...candidate.flags] } : {}),
    body: candidate.body,
  };
}

async function readDiskFileMetaForAdd(
  storePath: string,
  project: string,
  id: string,
): Promise<{ hash: string; mtime: number }> {
  const realStorePath = await ensureStoreDirectory(storePath);
  const fullPath = memoryFilePath(storePath, project, id);

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(fullPath);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let realFilePath: string;
  try {
    realFilePath = await fs.realpath(fullPath);
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  if (!isPathStrictlyInside(realFilePath, realStorePath)) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(fullPath, "r");
  } catch {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    const rawBytes = await handle.readFile();
    return {
      hash: sha256Bytes(rawBytes),
      mtime: fdStat.mtimeMs,
    };
  } catch (error) {
    if (error instanceof IndexError) {
      throw error;
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  } finally {
    await handle.close().catch(() => {});
  }
}

export class MemoryIndex {
  private readonly storePath: string;
  private readonly config: ResolvedIndexConfig;
  private readonly readOnly: boolean;
  private db: DatabaseSync | null;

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
    return this.db === null;
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  close(): void {
    const db = this.db;
    this.db = null;
    closeDbQuietly(db);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  private requireDb(): DatabaseSync {
    if (this.db === null) {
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
    const db = this.requireWritableDb();
    let existingRows: ExistingRowMeta[];
    try {
      existingRows = db
        .prepare("SELECT id, path, mtime, hash FROM memories")
        .all() as unknown as ExistingRowMeta[];
    } catch {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      runWriteTransaction(db, () => {
        const findByPath = db.prepare(
          "SELECT rowid FROM memories WHERE path = ?",
        );
        const deleteFts = db.prepare(
          "DELETE FROM memories_fts WHERE rowid = ?",
        );
        const deleteMem = db.prepare("DELETE FROM memories WHERE rowid = ?");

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
          upsertSingleRecordInTransaction(db, record);
        }
      });
    } catch {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    return {
      indexed: scan.keptPaths.size + scan.recordsToUpsert.length,
      added,
      updated,
      unchanged: scan.keptPaths.size,
      removed: pathsToRemove.length,
      skipped: scan.skipped,
    };
  }

  async rebuild(): Promise<IndexSyncStats> {
    this.requireWritableDb();
    const scan = await scanStoreForIndex(
      this.storePath,
      new Map(),
      this.config.logger,
    );

    const currentDb = this.db;
    if (currentDb !== null) {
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
      } catch {
        this.db = null;
        closeDbQuietly(currentDb);
      }
    }

    const freshDb = await rebuildViaStagingFile(
      this.storePath,
      scan.recordsToUpsert,
      this.config,
    );
    this.db = freshDb;

    return {
      indexed: scan.recordsToUpsert.length,
      added: scan.recordsToUpsert.length,
      updated: 0,
      unchanged: 0,
      removed: 0,
      skipped: scan.skipped,
    };
  }

  async addMemory(
    memory: MemoryFile,
    options?: AddMemoryOptions,
  ): Promise<IndexedMemory> {
    const db = this.requireWritableDb();
    const valid = validateMemoryForAdd(memory);

    let hash: string;
    let mtime: number;

    if (
      options !== undefined &&
      (options.rawBytes !== undefined || options.mtime !== undefined)
    ) {
      if (
        !(options.rawBytes instanceof Uint8Array) ||
        typeof options.mtime !== "number" ||
        !Number.isFinite(options.mtime)
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
      }
      hash = sha256Bytes(options.rawBytes);
      mtime = options.mtime;
    } else {
      const diskMeta = await readDiskFileMetaForAdd(
        this.storePath,
        valid.project,
        valid.id,
      );
      hash = diskMeta.hash;
      mtime = diskMeta.mtime;
    }

    const record: ScannedMemoryRecord = {
      id: valid.id,
      project: valid.project,
      tags: [...valid.tags],
      writer: valid.writer,
      created: valid.created,
      status: valid.status as IndexedMemoryStatus,
      flags: valid.flags ? [...valid.flags] : [],
      content: valid.body,
      path: memoryRelativePath(valid.project, valid.id),
      mtime,
      hash,
      bodyHash: sha256Text(valid.body),
    };

    try {
      runWriteTransaction(db, () => {
        upsertSingleRecordInTransaction(db, record);
      });
    } catch {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      if (error instanceof IndexError) {
        throw error;
      }
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      let rows = runQuery(matchExpressions.andExpr);
      if (rows.length === 0 && matchExpressions.orExpr !== null) {
        rows = runQuery(matchExpressions.orExpr);
      }

      const truncated = rows.length > limit;
      const sliced = truncated ? rows.slice(0, limit) : rows;
      return {
        results: sliced.map(mapRawRow),
        truncated,
      };
    } catch (error) {
      if (error instanceof IndexError) {
        throw error;
      }
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      projects: filter.projects,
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
      if (error instanceof IndexError) {
        throw error;
      }
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
    } catch {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      if (error instanceof IndexError) {
        throw error;
      }
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      projects: null,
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
      if (error instanceof IndexError) {
        throw error;
      }
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
      if (error instanceof IndexError) {
        throw error;
      }
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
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
  const config = resolveIndexConfig(options);
  const realStorePath = await ensureStoreDirectory(storePath);
  const idxDir = await ensureIndexDirectory(storePath, realStorePath);
  const realIdxDir = await fs.realpath(idxDir);
  const targetPath = indexFilePath(storePath);

  const fileState = await checkTargetIndexFilePath(targetPath, realIdxDir);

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
  let health: ReturnType<typeof checkDatabaseHealth> = {
    ok: false,
    reason: "corrupt",
  };

  try {
    db = new DatabaseSync(targetPath);
    applyConnectionPragmas(db, config.busyTimeoutMs, { setWal: true });
    health = checkDatabaseHealth(
      db,
      INDEX_SCHEMA_VERSION,
      config.safetyRulesVersion,
      { checkFtsIntegrity: true },
    );
  } catch {
    closeDbQuietly(db);
    db = null;
    health = { ok: false, reason: "corrupt" };
  }

  if (health.ok && db !== null) {
    const index = new MemoryIndex(storePath, db, config);
    try {
      const stats = await index.reconcile();
      return { index, action: "reconciled", stats };
    } catch (error) {
      index.close();
      throw error;
    }
  }

  if (
    db !== null &&
    !health.ok &&
    (health.reason === "version_mismatch" ||
      health.reason === "schema_mismatch")
  ) {
    try {
      const scan = await scanStoreForIndex(storePath, new Map(), config.logger);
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
    } catch {
      closeDbQuietly(db);
      db = null;
    }
  } else {
    closeDbQuietly(db);
    db = null;
  }

  const scan = await scanStoreForIndex(storePath, new Map(), config.logger);
  const freshDb = await rebuildViaStagingFile(
    storePath,
    scan.recordsToUpsert,
    config,
  );
  const index = new MemoryIndex(storePath, freshDb, config);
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

export async function openIndex(
  storePath: string,
  options?: OpenIndexOptions,
): Promise<MemoryIndex> {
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
  const idxDir = indexDir(storePath);

  let realIdxDir: string;
  try {
    const dirStat = await fs.lstat(idxDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    realIdxDir = await fs.realpath(idxDir);
    if (!isPathStrictlyInside(realIdxDir, realStorePath)) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
  } catch (error) {
    if (error instanceof IndexError) {
      throw error;
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const targetPath = indexFilePath(storePath);
  const fileState = await checkTargetIndexFilePath(targetPath, realIdxDir);
  if (fileState === "missing") {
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
    if (error instanceof IndexError) {
      throw error;
    }
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
}

export async function rebuildIndex(
  storePath: string,
  options?: IndexOptions,
): Promise<IndexSyncStats> {
  const config = resolveIndexConfig(options);
  const realStorePath = await ensureStoreDirectory(storePath);
  const idxDir = await ensureIndexDirectory(storePath, realStorePath);
  const realIdxDir = await fs.realpath(idxDir);
  const targetPath = indexFilePath(storePath);

  const fileState = await checkTargetIndexFilePath(targetPath, realIdxDir);
  const scan = await scanStoreForIndex(storePath, new Map(), config.logger);

  if (fileState === "file") {
    let existingDb: DatabaseSync | null = null;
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
    } catch {
      // Fall back to staging file replacement below.
    } finally {
      closeDbQuietly(existingDb);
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
}
