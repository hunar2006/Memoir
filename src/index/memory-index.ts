import fs from "node:fs/promises";
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { GIT_FAILURE_REASONS, type StoreGit } from "../git/index.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import { branchStamp } from "../store/format.js";
import { validateId, validateSlug } from "../store/index.js";
import { buildCursorScopeKey, decodeCursor, encodeCursor } from "./cursor.js";
import {
  INDEX_ERROR_CODES,
  IndexError,
  type IndexErrorCode,
} from "./errors.js";
import { haveSameTagSet, sha256Text } from "./hash.js";
import {
  defaultIndexLogger,
  emitSkipLog,
  INDEX_SKIP_REASON_CODES,
  type SkipLogDetails,
} from "./log.js";
import { indexDir, indexFilePath, memoryRelativePath } from "./paths.js";
import {
  buildTieredMatchExpressions,
  extractCodeTokens,
  parseSearchQuery,
  smartRankScore,
  type InlineOperatorKey,
  type SmartRankContext,
} from "./query.js";
import { resolveIndexSafety, type ScanSafety } from "./safety.js";
import {
  checkMemoryCandidate,
  getOsCode,
  isDirectChildInside,
  listProjectsForIndex,
  readMemoryCandidate,
  sameFileIdentity,
  scanStoreForIndex,
  selectCatchupEntries,
  type ExistingRowMeta,
  type GitScanContext,
  type ScannedMemoryRecord,
  type StoreScanResult,
} from "./scan.js";
import {
  INSERT_MEMORY,
  INSERT_SUPERSEDES_EDGES,
  META_KEY_SAFETY_RULES_VERSION,
  META_KEY_SCHEMA_VERSION,
  applyConnectionPragmas,
  createSchema,
  decodeSqliteUtf8Blob,
  dropSchema,
  isDatabaseUsable,
  isSqliteBusyOrLockedError,
  isSqliteNotDatabaseError,
  isSqlitePhysicalCorruptionError,
  parseSqliteJsonStringArray,
  retrySqliteLocked,
  rowDigest,
  NOT_INSTRUCTION,
  NOT_SUPERSEDED,
  SUPERSEDED_BY_EXPR,
  selectSqliteTextAsBlob,
} from "./schema.js";
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_LIST_LIMIT,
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

interface ResolvedIndexConfig {
  readonly safetyRulesVersion: string;
  readonly safety: ScanSafety;
  readonly busyTimeoutMs: number;
  readonly logger: IndexLogger;
  readonly signal?: AbortSignal;
}

interface RawMemoryRow {
  id: unknown;
  project: unknown;
  tags: unknown;
  writer: unknown;
  created: unknown;
  status: unknown;
  flags: unknown;
  content: unknown;
  extra: unknown;
  superseded_by: unknown;
}

interface NormalizedFilter {
  readonly emptyResult: boolean;
  readonly project: string | null;
  readonly projects: string[] | null;
  readonly scopeProjects: string[] | null;
  readonly tags: string[] | null;
  readonly writer: string | null;
  readonly status: IndexedMemoryStatus | null;
  readonly uiStatus?: boolean;
  readonly includeSuperseded: boolean;
  readonly includeInstructions: boolean;
  readonly branch: string | null;
  readonly since: string | null;
  readonly until: string | null;
}

interface RankedRow {
  readonly memory: IndexedMemory;
  readonly bm25: number;
}

/** Top bm25 candidates per tier that smart ranking reorders. */
const SMART_RANK_CANDIDATES = 200;

/** Smart score descending, then newest first. Row-local, so D-58 safe. */
function sortBySmartRank(
  rows: readonly RankedRow[],
  context: SmartRankContext,
): RankedRow[] {
  return rows
    .map((row) => ({
      row,
      score: smartRankScore(row.bm25, row.memory, context),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        compareCodeUnitOrder(b.row.memory.created, a.row.memory.created) ||
        compareCodeUnitOrder(b.row.memory.id, a.row.memory.id),
    )
    .map(({ row }) => row);
}

export interface StartIndexResult {
  readonly index: MemoryIndex;
  readonly action: "rebuilt" | "reconciled";
  readonly stats: IndexSyncStats;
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

function resolveIndexConfig(options?: IndexOptions): ResolvedIndexConfig {
  const busyTimeoutMs = options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const logger = options?.logger ?? defaultIndexLogger;

  if (
    !Number.isSafeInteger(busyTimeoutMs) ||
    busyTimeoutMs < 0 ||
    typeof logger !== "function"
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  }

  return {
    ...resolveIndexSafety(options?.safety ?? PACKAGE_SAFETY_CONFIG),
    busyTimeoutMs,
    logger,
    signal: options?.signal,
  };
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

const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:$|T)/;

/** An ISO-8601 timestamp in the stored `created` form (UTC, whole seconds). */
function normalizeTimestamp(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !ISO_DATE_PREFIX.test(value)) {
    throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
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
      includeSuperseded: false,
      includeInstructions: false,
      branch: null,
      since: null,
      until: null,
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

  let branch: string | null = null;
  if (filter.branch !== undefined) {
    if (typeof filter.branch !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    branch = filter.branch;
  }
  const since = normalizeTimestamp(filter.since);
  const until = normalizeTimestamp(filter.until);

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
    includeSuperseded: filter.includeSuperseded === true,
    uiStatus: filter.uiStatus === true,
    includeInstructions: filter.includeInstructions === true,
    branch,
    since,
    until,
  };
}

const UI_FLAGGED =
  "m.status = 'flagged' AND json_extract(m.extra, '$.reviewed') IS NOT 1";
const UI_ACTIVE =
  "(m.status = 'active' OR (m.status = 'flagged' AND json_extract(m.extra, '$.reviewed') = 1))";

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
    if (filter.tags.includes("instruction")) {
      clauses.push("m.is_instruction = 1");
    }
    if (filter.tags.length === 1) {
      clauses.push(
        "m.tags != '[]' AND EXISTS (SELECT 1 FROM json_each(m.tags) jt WHERE jt.value = ?)",
      );
      params.push(filter.tags[0]!);
    } else {
      clauses.push(
        "m.tags != '[]' AND (SELECT COUNT(DISTINCT jt.value) FROM json_each(m.tags) jt WHERE jt.value IN (SELECT value FROM json_each(?))) = ?",
      );
      params.push(JSON.stringify(filter.tags), filter.tags.length);
    }
  }

  if (filter.writer !== null) {
    clauses.push("m.writer = ?");
    params.push(filter.writer);
  }

  if (filter.status !== null) {
    if (filter.uiStatus) {
      clauses.push(filter.status === "flagged" ? UI_FLAGGED : UI_ACTIVE);
    } else {
      clauses.push("m.status = ?");
      params.push(filter.status);
    }
  }

  if (filter.branch !== null) {
    clauses.push("m.git_branch = ?");
    params.push(filter.branch);
  }
  if (filter.since !== null) {
    clauses.push("m.created >= ?");
    params.push(filter.since);
  }
  if (filter.until !== null) {
    clauses.push("m.created <= ?");
    params.push(filter.until);
  }

  // shortcut: cursors don't bind include_superseded; mixing modes across pages can skip notes.
  if (!filter.includeSuperseded) clauses.push(NOT_SUPERSEDED);
  // D-83: instructions are kept apart from memories unless asked for by tag.
  if (!filter.includeInstructions && !filter.tags?.includes("instruction"))
    clauses.push(NOT_INSTRUCTION);
}

function compareCodeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function selectMemoryRowColumns(contentExpr: string): string {
  return [
    selectSqliteTextAsBlob("m.id", "id"),
    selectSqliteTextAsBlob("m.project", "project"),
    selectSqliteTextAsBlob("m.tags", "tags"),
    selectSqliteTextAsBlob("m.writer", "writer"),
    selectSqliteTextAsBlob("m.created", "created"),
    selectSqliteTextAsBlob("m.status", "status"),
    selectSqliteTextAsBlob("m.flags", "flags"),
    selectSqliteTextAsBlob(contentExpr, "content"),
    selectSqliteTextAsBlob("m.extra", "extra"),
    selectSqliteTextAsBlob(SUPERSEDED_BY_EXPR, "superseded_by"),
  ].join(",\n        ");
}

function parseJsonStringArray(raw: string): string[] {
  const parsed = parseSqliteJsonStringArray(raw);
  if (parsed === null) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  return parsed;
}

/** The D-78/D-79 fields; anything malformed is dropped (the file is the source of truth). */
function parseExtra(
  raw: string | null,
): Pick<
  IndexedMemory,
  | "supersedes"
  | "git_branch"
  | "git_commit"
  | "t3_thread"
  | "confirmed_by"
  | "confirmed_at"
> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const {
    supersedes,
    git_branch,
    git_commit,
    t3_thread,
    confirmed_by,
    confirmed_at,
  } = parsed as Record<string, unknown>;
  return {
    ...(Array.isArray(supersedes) &&
    supersedes.length > 0 &&
    supersedes.every((id) => typeof id === "string")
      ? { supersedes: supersedes as string[] }
      : {}),
    ...(typeof git_branch === "string" ? { git_branch } : {}),
    ...(typeof git_commit === "string" ? { git_commit } : {}),
    ...(typeof t3_thread === "string" ? { t3_thread } : {}),
    ...(typeof confirmed_by === "string" ? { confirmed_by } : {}),
    ...(typeof confirmed_at === "string" ? { confirmed_at } : {}),
  };
}

function mapRawRow(row: RawMemoryRow): IndexedMemory {
  const id = decodeSqliteUtf8Blob(row.id);
  const project = decodeSqliteUtf8Blob(row.project);
  const tagsRaw = decodeSqliteUtf8Blob(row.tags);
  const writer = decodeSqliteUtf8Blob(row.writer);
  const created = decodeSqliteUtf8Blob(row.created);
  const status = decodeSqliteUtf8Blob(row.status);
  const flagsRaw = decodeSqliteUtf8Blob(row.flags);
  const content = decodeSqliteUtf8Blob(row.content, { allowNul: true });
  if (
    id === null ||
    project === null ||
    tagsRaw === null ||
    writer === null ||
    created === null ||
    (status !== "active" && status !== "flagged") ||
    flagsRaw === null ||
    content === null
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  const extra = parseExtra(decodeSqliteUtf8Blob(row.extra));
  const supersededBy = decodeSqliteUtf8Blob(row.superseded_by);
  return {
    id,
    project,
    tags: parseJsonStringArray(tagsRaw),
    writer,
    created,
    status,
    flags: parseJsonStringArray(flagsRaw),
    content,
    ...extra,
    ...(supersededBy !== null ? { superseded_by: supersededBy } : {}),
  };
}

// Prepared statements per connection. A replaced or closed connection drops its entry.
const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

function prepareCached(db: DatabaseSync, sql: string): StatementSync {
  let cache = statementCache.get(db);
  if (cache === undefined) {
    cache = new Map();
    statementCache.set(db, cache);
  }
  let statement = cache.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

function closeDbQuietly(db: DatabaseSync | null | undefined): void {
  if (!db) {
    return;
  }
  statementCache.delete(db);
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

async function resolveIndexTarget(
  storePath: string,
  create: boolean,
): Promise<{ targetPath: string; hasMain: boolean; hasSidecars: boolean }> {
  const realStorePath = await ensureStoreDirectory(storePath);
  const dir = indexDir(storePath);
  if (create) {
    try {
      await fs.mkdir(dir);
    } catch (error) {
      if (getOsCode(error) !== "EEXIST") throw error;
    }
  }

  const before = await fs.lstat(dir, { bigint: true });
  const realDir = await fs.realpath(dir);
  const after = await fs.lstat(realDir, { bigint: true });
  if (
    !before.isDirectory() ||
    !after.isDirectory() ||
    !sameFileIdentity(before, after) ||
    !isDirectChildInside(realDir, realStorePath)
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const targetPath = indexFilePath(realStorePath);
  let hasMain = false;
  let hasSidecars = false;
  for (const filename of [
    targetPath,
    `${targetPath}-wal`,
    `${targetPath}-shm`,
  ]) {
    try {
      // Opening a separate descriptor here could release SQLite's POSIX locks.
      const stat = await fs.lstat(filename);
      if (!stat.isFile()) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      if (filename === targetPath) hasMain = true;
      else hasSidecars = true;
    } catch (error) {
      if (getOsCode(error) !== "ENOENT") throw error;
    }
  }
  return { targetPath, hasMain, hasSidecars };
}

function probeWindowsMainDatabase(targetPath: string): void {
  // Even a read-only WAL connection can modify -shm during its first read.
  // Ask SQLite about the main file without opening sidecars before trying removal.
  const uri = pathToFileURL(targetPath);
  uri.searchParams.set("immutable", "1");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(uri.href, { readOnly: true });
    db.prepare("PRAGMA schema_version").get();
  } catch (error) {
    // This connection skips WAL, so let a normal connection judge other errors.
    if (isSqliteNotDatabaseError(error)) throw error;
  } finally {
    closeDbQuietly(db);
  }
}

function connectIndex(
  targetPath: string,
  config: ResolvedIndexConfig,
  readOnly = false,
): DatabaseSync {
  const db = new DatabaseSync(targetPath, { readOnly });
  try {
    retrySqliteLocked(config.busyTimeoutMs, () => {
      applyConnectionPragmas(db, config.busyTimeoutMs, { setWal: !readOnly });
      if (
        readOnly &&
        db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal"
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
    });
    return db;
  } catch (error) {
    closeDbQuietly(db);
    throw error;
  }
}

function memoryValues(
  record: ScannedMemoryRecord,
  rulesVersion: string,
): SQLInputValue[] {
  const values = [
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
  ];
  // The rules version shows which rows an app still running an older Memoir wrote.
  return [...values, `${rulesVersion}:${rowDigest(values)}`];
}

const INSERT_FTS =
  "INSERT INTO memories_fts (rowid, content, tags, code) VALUES (?, ?, ?, ?)";

function ftsValues(record: ScannedMemoryRecord): SQLInputValue[] {
  return [
    record.content,
    record.tags.join(" "),
    extractCodeTokens(record.content),
  ];
}

const DELETE_EDGES_FROM = `DELETE FROM memory_supersedes
  WHERE superseder_id = (SELECT id FROM memories WHERE rowid = ?)`;

/** Removes one memories row with its FTS row and the edges it creates. */
function deleteMemoryRow(db: DatabaseSync, rowid: number | bigint): void {
  prepareCached(db, DELETE_EDGES_FROM).run(rowid);
  prepareCached(db, "DELETE FROM memories_fts WHERE rowid = ?").run(rowid);
  prepareCached(db, "DELETE FROM memories WHERE rowid = ?").run(rowid);
}

function insertMemoryRow(
  db: DatabaseSync,
  record: ScannedMemoryRecord,
  rulesVersion: string,
): void {
  const inserted = prepareCached(db, INSERT_MEMORY).run(
    ...memoryValues(record, rulesVersion),
  );
  prepareCached(db, INSERT_FTS).run(
    inserted.lastInsertRowid,
    ...ftsValues(record),
  );
  prepareCached(db, `${INSERT_SUPERSEDES_EDGES} AND n.rowid = ?`).run(
    inserted.lastInsertRowid,
  );
}

function insertRecordsIntoFreshTables(
  db: DatabaseSync,
  records: readonly ScannedMemoryRecord[],
  rulesVersion: string,
): void {
  const insertMemory = db.prepare(INSERT_MEMORY);
  const insertFts = db.prepare(INSERT_FTS);

  for (const record of records) {
    const result = insertMemory.run(...memoryValues(record, rulesVersion));
    insertFts.run(result.lastInsertRowid, ...ftsValues(record));
  }
  db.exec(INSERT_SUPERSEDES_EDGES);
}

function upsertSingleRecordInTransaction(
  db: DatabaseSync,
  record: ScannedMemoryRecord,
  rulesVersion: string,
): void {
  const findById = prepareCached(db, "SELECT rowid FROM memories WHERE id = ?");
  const findByPath = prepareCached(
    db,
    "SELECT rowid FROM memories WHERE path = ?",
  );

  const existingById = findById.all(record.id) as { rowid: number | bigint }[];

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
    deleteMemoryRow(db, rowid);
  }

  insertMemoryRow(db, record, rulesVersion);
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

function fillScopedFts(db: DatabaseSync, filter: NormalizedFilter): void {
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS temp.scoped_fts USING fts5(content, tags, code, tokenize='unicode61')",
  );
  db.exec("DELETE FROM temp.scoped_fts");
  const [clause, param] =
    filter.project !== null
      ? ["m.project = ?", filter.project]
      : [
          "m.project IN (SELECT value FROM json_each(?))",
          JSON.stringify(filter.projects),
        ];
  db.prepare(
    `INSERT INTO temp.scoped_fts (rowid, content, tags, code)
     SELECT f.rowid, f.content, f.tags, f.code FROM memories_fts f
     JOIN memories m ON m.rowid = f.rowid WHERE ${clause}`,
  ).run(param);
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
  scan: StoreScanResult,
  config: ResolvedIndexConfig,
): IndexSyncStats {
  retrySqliteLocked(config.busyTimeoutMs, () =>
    runWriteTransaction(db, () => {
      statementCache.delete(db);
      dropSchema(db);
      createSchema(db, INDEX_SCHEMA_VERSION, config.safetyRulesVersion);
      insertRecordsIntoFreshTables(
        db,
        scan.recordsToUpsert,
        config.safetyRulesVersion,
      );
    }),
  );
  return {
    indexed: scan.recordsToUpsert.length,
    added: scan.recordsToUpsert.length,
    updated: 0,
    unchanged: 0,
    removed: 0,
    skipped: scan.skipped,
  };
}

async function recreateIndexFile(
  targetPath: string,
  scan: StoreScanResult,
  config: ResolvedIndexConfig,
  canOpen = () => {},
): Promise<{ db: DatabaseSync; stats: IndexSyncStats }> {
  const shared = sharedReaders.get(targetPath);
  if (shared) retireReader(targetPath, shared);
  // A live SQLite connection on Windows blocks removal of the main file.
  // Try it first so a blocked removal leaves both sidecars intact.
  for (const filename of [
    targetPath,
    `${targetPath}-wal`,
    `${targetPath}-shm`,
  ]) {
    try {
      await retryFsOp(() => {
        if (filename === targetPath) canOpen();
        return fs.unlink(filename);
      });
    } catch (error) {
      if (getOsCode(error) !== "ENOENT") throw error;
    }
  }

  canOpen();
  const db = connectIndex(targetPath, config);
  try {
    return { db, stats: rebuildInPlace(db, scan, config) };
  } catch (error) {
    closeDbQuietly(db);
    throw error;
  }
}

async function prepareGitScan(
  storePath: string,
  git: StoreGit | undefined,
  existingByPath: ReadonlyMap<string, ExistingRowMeta> | null,
  assertWriteLock?: () => Promise<void>,
): Promise<GitScanContext | undefined> {
  if (!git) return undefined;
  let reconciliation;
  try {
    reconciliation = await git.getReconciliationFacts(storePath);
  } catch {
    process.stderr.write("[memoir] GIT_FAILED\n");
    return undefined;
  }
  if (reconciliation.status === "unavailable") {
    return undefined;
  }
  if (reconciliation.status === "failed") {
    process.stderr.write("[memoir] GIT_FAILED\n");
    return undefined;
  }

  const { untracked, modifiedSinceCommit } = reconciliation.facts;
  const catchupPaths = new Set<string>();
  if (existingByPath && untracked.length > 0) {
    const entries = await selectCatchupEntries(
      storePath,
      untracked,
      existingByPath,
    );
    for (const entry of entries) {
      catchupPaths.add(entry.filePath);
    }
    if (entries.length > 0) {
      try {
        const catchupResult = await git.commitCatchup(storePath, {
          entries,
          beforeCommit: assertWriteLock,
        });
        if (
          catchupResult.status === "committed" ||
          catchupResult.status === "failed"
        ) {
          for (const committed of catchupResult.commits) {
            if (committed.indexSyncError !== undefined) {
              process.stderr.write(
                `[memoir] writer=${committed.writer} GIT_INDEX_SYNC_FAILED\n`,
              );
            }
          }
        }
        if (catchupResult.status === "failed") {
          if (
            catchupResult.error.reason ===
            GIT_FAILURE_REASONS.OUTCOME_INDETERMINATE
          ) {
            process.stderr.write(
              "[memoir] GIT_OUTCOME_INDETERMINATE: commit outcome is unknown\n",
            );
          }
          process.stderr.write("[memoir] GIT_FAILED\n");
        }
      } catch {
        process.stderr.write("[memoir] GIT_FAILED\n");
      }
    }
  }

  const externalPaths = new Set<string>(modifiedSinceCommit);
  for (const relPath of untracked) {
    if (!catchupPaths.has(relPath)) {
      externalPaths.add(relPath);
    }
  }
  return { storePath, git, externalPaths };
}

export class MemoryIndex {
  private readonly storePath: string;
  private readonly config: ResolvedIndexConfig;
  private readonly readOnly: boolean;
  private db: DatabaseSync | null;
  private closed = false;
  private readonly release: (db: DatabaseSync | null) => void;

  /** @internal Use startIndex or openIndex to construct a MemoryIndex. */
  constructor(
    storePath: string,
    db: DatabaseSync,
    config: ResolvedIndexConfig,
    readOnly = false,
    release: (db: DatabaseSync | null) => void = closeDbQuietly,
  ) {
    this.storePath = storePath;
    this.db = db;
    this.config = config;
    this.readOnly = readOnly;
    this.release = release;
  }

  get isClosed(): boolean {
    return this.closed || this.db === null;
  }

  get isReadOnly(): boolean {
    return this.readOnly;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const db = this.db;
    this.db = null;
    this.release(db);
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
  // Modifying operations (the caller holds the write lock)
  // ---------------------------------------------------------------------------

  async reconcile(): Promise<IndexSyncStats> {
    return (await this.sync(false)).stats;
  }

  /** @internal Run the same validation and repair for startup and reconcile. */
  async sync(
    forceRebuild: boolean,
    assertWriteLock?: () => Promise<void>,
    git?: StoreGit,
  ): Promise<Pick<StartIndexResult, "action" | "stats">> {
    try {
      const db = this.requireWritableDb();
      if (!forceRebuild) {
        let usable = false;
        try {
          usable = retrySqliteLocked(this.config.busyTimeoutMs, () =>
            runWriteTransaction(db, () =>
              isDatabaseUsable(
                db,
                INDEX_SCHEMA_VERSION,
                this.config.safetyRulesVersion,
                false,
              ),
            ),
          );
        } catch (error) {
          if (!isSqlitePhysicalCorruptionError(error)) throw error;
        }
        if (usable)
          return {
            action: "reconciled",
            stats: await this.reconcileValidIndex(assertWriteLock, git),
          };
      }
      return {
        action: "rebuilt",
        stats: await this.rebuildWithOptions(assertWriteLock, git),
      };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  private async reconcileValidIndex(
    assertWriteLock?: () => Promise<void>,
    git?: StoreGit,
  ): Promise<IndexSyncStats> {
    try {
      const db = this.requireWritableDb();
      const rawExistingRows = retrySqliteLocked(
        this.config.busyTimeoutMs,
        () =>
          db
            .prepare(
              `SELECT ${selectSqliteTextAsBlob("id", "id")}, ${selectSqliteTextAsBlob("path", "path")}, ${selectSqliteTextAsBlob("writer", "writer")}, mtime, ${selectSqliteTextAsBlob("hash", "hash")}, instr(row_digest, ?) = 1 AS checked FROM memories`,
            )
            .all(`${this.config.safetyRulesVersion}:`) as {
            id: unknown;
            path: unknown;
            writer: unknown;
            mtime: unknown;
            hash: unknown;
            checked: unknown;
          }[],
      );
      const existingRows: ExistingRowMeta[] = rawExistingRows.map((row) => {
        const id = decodeSqliteUtf8Blob(row.id);
        const filePath = decodeSqliteUtf8Blob(row.path);
        const writer = decodeSqliteUtf8Blob(row.writer);
        const hash = decodeSqliteUtf8Blob(row.hash);
        if (
          id === null ||
          filePath === null ||
          writer === null ||
          hash === null ||
          typeof row.mtime !== "number"
        ) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
        // -1 never matches a file, so a note checked by other rules is checked again.
        const mtime = row.checked === 1 ? row.mtime : -1;
        return { id, path: filePath, writer, mtime, hash };
      });

      const existingByPath = new Map<string, ExistingRowMeta>();
      for (const row of existingRows) {
        existingByPath.set(row.path, row);
      }

      const gitScan = await prepareGitScan(
        this.storePath,
        git,
        existingByPath,
        assertWriteLock,
      );

      const scan = await scanStoreForIndex(
        this.storePath,
        existingByPath,
        this.config.safety,
        this.config.logger,
        assertWriteLock,
        gitScan,
        this.config.signal,
      );

      // Recheck lifecycle after async scan; closed is terminal.
      await assertWriteLock?.();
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

      if (pathsToRemove.length || scan.recordsToUpsert.length)
        retrySqliteLocked(this.config.busyTimeoutMs, () =>
          runWriteTransaction(activeDb, () => {
            const findByPath = prepareCached(
              activeDb,
              "SELECT rowid FROM memories WHERE path = ?",
            );

            for (const relPath of pathsToRemove) {
              const found = findByPath.all(relPath) as {
                rowid: number | bigint;
              }[];
              for (const row of found) {
                deleteMemoryRow(activeDb, row.rowid);
              }
            }

            for (const record of scan.recordsToUpsert) {
              upsertSingleRecordInTransaction(
                activeDb,
                record,
                this.config.safetyRulesVersion,
              );
            }
          }),
        );

      return {
        indexed: scan.keptPaths.size + scan.recordsToUpsert.length,
        added,
        updated,
        unchanged: scan.keptPaths.size,
        removed: pathsToRemove.length,
        skipped: scan.skipped,
      };
    } catch (error) {
      if (this.closed) throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
      throw toIndexError(error);
    }
  }

  async rebuild(): Promise<IndexSyncStats> {
    return this.rebuildWithOptions();
  }

  private async rebuildWithOptions(
    assertWriteLock?: () => Promise<void>,
    git?: StoreGit,
  ): Promise<IndexSyncStats> {
    try {
      this.requireWritableDb();
      const gitScan = await prepareGitScan(
        this.storePath,
        git,
        null,
        assertWriteLock,
      );
      const scan = await scanStoreForIndex(
        this.storePath,
        null,
        this.config.safety,
        this.config.logger,
        gitScan ? assertWriteLock : undefined,
        gitScan,
        this.config.signal,
      );
      await assertWriteLock?.();
      const db = this.requireWritableDb();
      try {
        return rebuildInPlace(db, scan, this.config);
      } catch (error) {
        if (!isSqlitePhysicalCorruptionError(error)) throw error;
      }

      const { targetPath } = await resolveIndexTarget(this.storePath, false);
      this.requireWritableDb();
      statementCache.delete(db);
      db.close();
      this.db = null;
      const replacement = await recreateIndexFile(
        targetPath,
        scan,
        this.config,
        () => {
          if (this.closed) throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
        },
      );
      if (this.closed) {
        closeDbQuietly(replacement.db);
        throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
      }
      this.db = replacement.db;
      return replacement.stats;
    } catch (error) {
      if (this.closed) throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
      throw toIndexError(error);
    }
  }

  async addMemory(project: string, id: string): Promise<IndexedMemory> {
    try {
      this.requireWritableDb();
      if (validateSlug(project) !== null || validateId(id) !== null) {
        throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
      }

      const projects = await listProjectsForIndex(this.storePath);
      this.requireWritableDb();
      if (!projects.ok) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      const file = await readMemoryCandidate(projects, project, id);
      this.requireWritableDb();
      const result = file.ok
        ? checkMemoryCandidate(file, this.config.safety)
        : file;
      if (!result.ok) {
        this.excludeRecord(project, id, result.skip);
        throw new IndexError(result.errorCode);
      }

      for (const earlier of projects.names) {
        if (earlier >= project) break;
        const candidate = await readMemoryCandidate(projects, earlier, id);
        this.requireWritableDb();
        if (
          candidate.ok &&
          checkMemoryCandidate(candidate, this.config.safety).ok
        ) {
          emitSkipLog(this.config.logger, result.record.path, {
            code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
            field: "id",
          });
          throw new IndexError(INDEX_ERROR_CODES.DUPLICATE_ID);
        }
      }

      const db = this.requireWritableDb();
      const record = result.record;
      const displaced = retrySqliteLocked(this.config.busyTimeoutMs, () =>
        runWriteTransaction(db, () => {
          const previous = prepareCached(
            db,
            `SELECT ${selectSqliteTextAsBlob("project", "project")} FROM memories WHERE id = ?`,
          ).get(id);
          let previousProject: string | undefined;
          if (previous !== undefined) {
            const decoded = decodeSqliteUtf8Blob(previous.project);
            if (decoded === null) {
              throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
            }
            previousProject = decoded;
          }
          upsertSingleRecordInTransaction(
            db,
            record,
            this.config.safetyRulesVersion,
          );
          return previousProject !== undefined &&
            previousProject > project &&
            validateSlug(previousProject) === null
            ? previousProject
            : undefined;
        }),
      );
      if (displaced !== undefined) {
        emitSkipLog(this.config.logger, memoryRelativePath(displaced, id), {
          code: INDEX_SKIP_REASON_CODES.DUPLICATE_ID,
          field: "id",
        });
      }

      return {
        id: record.id,
        project: record.project,
        tags: record.tags,
        writer: record.writer,
        created: record.created,
        status: record.status,
        flags: record.flags,
        content: record.content,
      };
    } catch (error) {
      if (this.closed) throw new IndexError(INDEX_ERROR_CODES.INDEX_CLOSED);
      throw toIndexError(error);
    }
  }

  private excludeRecord(
    project: string,
    id: string,
    skip: SkipLogDetails,
  ): void {
    const db = this.requireWritableDb();
    const relativePath = memoryRelativePath(project, id);
    emitSkipLog(this.config.logger, relativePath, skip);
    retrySqliteLocked(this.config.busyTimeoutMs, () =>
      runWriteTransaction(db, () => {
        const found = prepareCached(
          db,
          "SELECT rowid FROM memories WHERE path = ?",
        ).all(relativePath) as { rowid: number | bigint }[];
        for (const row of found) deleteMemoryRow(db, row.rowid);
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // Read operations (lock-free under WAL mode)
  // ---------------------------------------------------------------------------

  getMeta(): IndexMeta {
    const db = this.requireDb();
    try {
      const rows = db
        .prepare(
          `SELECT ${selectSqliteTextAsBlob("key", "key")}, ${selectSqliteTextAsBlob("value", "value")} FROM meta WHERE key IN ('schema_version', 'safety_rules_version')`,
        )
        .all() as { key?: unknown; value?: unknown }[];
      const map = new Map<string, string>();
      for (const row of rows) {
        const key = decodeSqliteUtf8Blob(row.key);
        const value = decodeSqliteUtf8Blob(row.value);
        if (key === null || value === null) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
        map.set(key, value);
      }
      const rawSchemaVersion = map.get(META_KEY_SCHEMA_VERSION);
      const safetyRulesVersion = map.get(META_KEY_SAFETY_RULES_VERSION);
      if (
        rawSchemaVersion === undefined ||
        !/^\d+$/.test(rawSchemaVersion) ||
        safetyRulesVersion === undefined ||
        !/^[a-f0-9]{64}$/.test(safetyRulesVersion)
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
      const schemaVersion = Number(rawSchemaVersion);
      if (!Number.isSafeInteger(schemaVersion)) {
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

    const parsed = parseSearchQuery(options.query);
    const limit = validateLimit(options.limit, DEFAULT_SEARCH_LIMIT);
    const rank = options.rank ?? "smart";
    if (
      (rank !== "smart" && rank !== "text") ||
      (options.currentBranch !== undefined &&
        typeof options.currentBranch !== "string") ||
      (options.now !== undefined && !Number.isFinite(options.now))
    ) {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    const inline = (key: InlineOperatorKey): string[] => [
      ...new Set(
        parsed.operators.filter((op) => op.key === key).map((op) => op.value),
      ),
    ];
    const inlineTags = inline("tag");
    const writers = inline("writer");
    const branches = [...new Set(inline("branch").map(branchStamp))];

    // tag: joins the tag filter before normalizeFilter, so the D-83
    // instruction gate in appendFilterClauses stays the only one.
    const normalized = normalizeFilter(
      inlineTags.length > 0
        ? {
            ...options,
            tags: [...validateStringArray(options.tags ?? []), ...inlineTags],
          }
        : options,
    );
    let emptyResult =
      normalized.emptyResult || writers.length > 1 || branches.length > 1;
    let writer = normalized.writer;
    if (writers.length === 1) {
      if (writer !== null && writer !== writers[0]) emptyResult = true;
      writer = writers[0]!;
    }
    let branch = normalized.branch;
    if (branches.length === 1) {
      if (branch !== null && branch !== branches[0]) emptyResult = true;
      branch = branches[0]!;
    }
    const filter: NormalizedFilter = { ...normalized, writer, branch };
    const tiers = buildTieredMatchExpressions(parsed.terms, parsed.operators);

    if (
      emptyResult ||
      (tiers.tier1 === null && parsed.operators.length === 0)
    ) {
      return { results: [], truncated: false };
    }

    const appendClauses = (clauses: string[], params: SQLInputValue[]) => {
      appendFilterClauses(filter, clauses, params);
    };

    try {
      if (tiers.tier1 === null) {
        // Only metadata operators: newest matching notes in scope.
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        appendClauses(clauses, params);
        params.push(limit + 1);
        const rows = prepareCached(
          db,
          `SELECT ${selectMemoryRowColumns("f.content")}
           FROM memories m JOIN memories_fts f ON f.rowid = m.rowid
           WHERE ${clauses.join(" AND ")}
           ORDER BY m.created DESC, m.id DESC
           LIMIT ?`,
        ).all(...params) as unknown as RawMemoryRow[];
        return {
          results: rows.slice(0, limit).map(mapRawRow),
          truncated: rows.length > limit,
        };
      }

      // Rank against only the projects in scope, so notes outside it
      // cannot shift bm25 corpus statistics and leak through result order.
      const scoped = filter.project !== null || filter.projects !== null;
      const fts = scoped ? "scoped_fts" : "memories_fts";
      const cap =
        rank === "text"
          ? limit + 1
          : Math.max(SMART_RANK_CANDIDATES, limit + 1);
      const runTier = (matchExpr: string, take: number): RankedRow[] => {
        const clauses = [`${fts} MATCH ?`];
        const params: SQLInputValue[] = [matchExpr];
        appendClauses(clauses, params);
        params.push(take);
        const sql = `
          SELECT
            ${selectMemoryRowColumns(`${fts}.content`)},
            bm25(${fts}) AS bm25
          FROM ${fts}
          JOIN memories m ON m.rowid = ${fts}.rowid
          WHERE ${clauses.join(" AND ")}
          ORDER BY bm25(${fts}) ASC, m.created DESC, m.id DESC
          LIMIT ?
        `;
        return (
          prepareCached(db, sql).all(...params) as unknown as (RawMemoryRow & {
            bm25: number;
          })[]
        ).map((row) => ({ memory: mapRawRow(row), bm25: row.bm25 }));
      };

      // Keep every tier inside one read snapshot so a concurrent WAL
      // commit cannot make them disagree.
      const tiered = runReadSnapshot(db, () => {
        if (scoped) fillScopedFts(db, filter);
        try {
          const tier1 = runTier(tiers.tier1!, cap);
          const found = [tier1];
          const seen = new Set(tier1.map((r) => r.memory.id));
          for (const wider of [tiers.tier2, tiers.forms]) {
            if (wider === null || seen.size >= cap) continue;
            // Each wider tier matches everything before it did; keep only new rows.
            const added = runTier(wider, cap + seen.size)
              .filter((r) => !seen.has(r.memory.id))
              .slice(0, cap - seen.size);
            for (const r of added) seen.add(r.memory.id);
            found.push(added);
          }
          if (seen.size > 0 || tiers.tier3 === null) return found;
          return [runTier(tiers.tier3, cap)];
        } finally {
          if (scoped) db.exec("DELETE FROM temp.scoped_fts");
        }
      });

      const context = {
        nowMs: options.now ?? Date.now(),
        currentBranch: options.currentBranch,
      };
      const ordered = tiered.flatMap((rows) =>
        rank === "text" ? rows : sortBySmartRank(rows, context),
      );
      return {
        results: ordered.slice(0, limit).map((r) => r.memory),
        truncated: ordered.length > limit,
      };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  /**
   * The notes that only `id`, or a note it replaced, keeps hidden: deleting `id` alone
   * would bring the first of them back. Nearest version first.
   */
  olderVersions(id: string): string[] {
    try {
      const db = this.requireDb();
      const replaced = prepareCached(
        db,
        `SELECT s.superseded_id AS id FROM memory_supersedes s
         JOIN memories m ON m.id = s.superseded_id AND m.project = s.project
         WHERE s.superseder_id = ?`,
      );
      const hiddenBy = prepareCached(
        db,
        `SELECT s.superseder_id AS id FROM memory_supersedes s
         JOIN memories m ON m.id = s.superseded_id AND m.project = s.project
         WHERE s.superseded_id = ?`,
      );
      const gone = new Set([id]);
      for (const current of gone)
        for (const { id: older } of replaced.all(current) as { id: string }[])
          if (
            (hiddenBy.all(older) as { id: string }[]).every((n) =>
              gone.has(n.id),
            )
          )
            gone.add(older);
      gone.delete(id);
      return [...gone];
    } catch (error) {
      throw toIndexError(error);
    }
  }

  // Keep UI state out of IndexedMemory. The MCP output schemas are closed.
  uiReviewed(id: string): boolean {
    try {
      const row = prepareCached(
        this.requireDb(),
        "SELECT json_extract(extra,'$.reviewed') AS reviewed FROM memories WHERE id=? AND status='flagged'",
      ).get(id);
      return row?.reviewed === 1;
    } catch (error) {
      throw toIndexError(error);
    }
  }

  /** Exactly the rows visible in Memories, across all pages. */
  uiCounts(project?: string): ProjectCounts {
    try {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      appendFilterClauses(normalizeFilter({ project }), clauses, params);
      const row = prepareCached(
        this.requireDb(),
        `SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE ${UI_FLAGGED}) AS flagged
      FROM memories m WHERE ${clauses.join(" AND ")}`,
      ).get(...params) as { total: number; flagged: number };
      return { active: row.total - row.flagged, flagged: row.flagged };
    } catch (error) {
      throw toIndexError(error);
    }
  }

  listWriters(project?: string): string[] {
    const db = this.requireDb();
    if (project !== undefined && typeof project !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    try {
      const rows =
        project !== undefined
          ? prepareCached(db, PROJECT_WRITERS_SQL).all(project)
          : prepareCached(db, ALL_WRITERS_SQL).all();
      const writers = new Set<string>();
      for (const row of rows) {
        const writer = decodeSqliteUtf8Blob(row.writer);
        if (writer === null)
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        writers.add(writer);
      }
      return [...writers].sort(compareCodeUnitOrder);
    } catch (error) {
      throw toIndexError(error);
    }
  }

  listTags(project?: string): string[] {
    const db = this.requireDb();
    if (project !== undefined && typeof project !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    try {
      const rows =
        project !== undefined
          ? prepareCached(db, PROJECT_TAG_SETS_SQL).all(project)
          : prepareCached(db, ALL_TAG_SETS_SQL).all();
      const tags = new Set<string>();
      for (const row of rows) {
        const tagsRaw = decodeSqliteUtf8Blob(row.tags);
        if (tagsRaw === null)
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        for (const tag of parseJsonStringArray(tagsRaw)) {
          tags.add(tag);
        }
      }
      return [...tags].sort(compareCodeUnitOrder);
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
    const scopeKey =
      (filter.uiStatus && filter.status ? "ui:" : "") +
      buildCursorScopeKey({
        kind: "list",
        project: filter.project,
        projects: filter.scopeProjects,
        tags: filter.tags,
        writer: filter.writer,
        status: filter.status,
        branch: filter.branch,
        since: filter.since,
        until: filter.until,
        includeInstructions: filter.includeInstructions,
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
        ${selectMemoryRowColumns("f.content")}
      FROM memories m
      JOIN memories_fts f ON f.rowid = m.rowid
      ${whereClause}
      ORDER BY m.created DESC, m.id DESC
      LIMIT ?
    `;

    try {
      const rows = prepareCached(db, sql).all(
        ...params,
      ) as unknown as RawMemoryRow[];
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
      const projectColumn = selectSqliteTextAsBlob("project", "project");
      const rows =
        allowed !== null
          ? (prepareCached(
              db,
              `SELECT DISTINCT ${projectColumn} FROM memories WHERE project IN (SELECT value FROM json_each(?)) ORDER BY project ASC`,
            ).all(JSON.stringify(allowed)) as { project: unknown }[])
          : (prepareCached(
              db,
              `SELECT DISTINCT ${projectColumn} FROM memories ORDER BY project ASC`,
            ).all() as { project: unknown }[]);

      return rows.map((row) => {
        const project = decodeSqliteUtf8Blob(row.project);
        if (project === null) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
        return project;
      });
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
        if (options.includeSuperseded !== true) clauses.push(NOT_SUPERSEDED);
        clauses.push(NOT_INSTRUCTION);
        if (options.excludeIds?.length) {
          clauses.push("m.id NOT IN (SELECT value FROM json_each(?))");
          params.push(JSON.stringify(validateStringArray(options.excludeIds)));
        }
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
            ${selectMemoryRowColumns("f.content")}
          FROM memories m
          JOIN memories_fts f ON f.rowid = m.rowid
          WHERE ${clauses.join(" AND ")}
          ORDER BY m.created DESC, m.id DESC
          LIMIT ?
        `;
        const rows = prepareCached(db, sql).all(
          ...params,
        ) as unknown as RawMemoryRow[];
        let hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        let memories = pageRows.map(mapRawRow);
        if (options.fit !== undefined) {
          // Cut inside this snapshot so the cursor resumes exactly after the last kept row.
          const fit = options.fit;
          const kept: IndexedMemory[] = [];
          for (const memory of memories) {
            if (!fit(memory, kept.length)) break;
            kept.push(memory);
          }
          if (kept.length < memories.length) {
            memories = kept;
            hasMore = true;
          }
        }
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

  /** D-78: the indexed notes among `ids` in `project`, hidden or not. */
  findInProject(project: string, ids: readonly string[]): IndexedMemory[] {
    const db = this.requireDb();
    try {
      const rows = db
        .prepare(
          `SELECT ${selectMemoryRowColumns("f.content")}
           FROM memories m JOIN memories_fts f ON f.rowid = m.rowid
           WHERE m.project = ? AND m.id IN (SELECT value FROM json_each(?))`,
        )
        .all(
          project,
          JSON.stringify(validateStringArray(ids)),
        ) as unknown as RawMemoryRow[];
      return rows.map(mapRawRow);
    } catch (error) {
      throw toIndexError(error);
    }
  }

  /**
   * Notes among `ids` that search would show: not instructions, not superseded
   * unless asked, and in `projects` when given. The filter runs in SQL, so no
   * other row is loaded.
   */
  findVisible(
    ids: readonly string[],
    projects: readonly string[] | null,
    includeSuperseded = false,
  ): IndexedMemory[] {
    const db = this.requireDb();
    const clauses = [
      "m.id IN (SELECT value FROM json_each(?))",
      NOT_INSTRUCTION,
    ];
    const params: SQLInputValue[] = [JSON.stringify(validateStringArray(ids))];
    if (!includeSuperseded) clauses.push(NOT_SUPERSEDED);
    if (projects !== null) {
      clauses.push("m.project IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(validateStringArray(projects)));
    }
    try {
      const rows = db
        .prepare(
          `SELECT ${selectMemoryRowColumns("f.content")}
           FROM memories m JOIN memories_fts f ON f.rowid = m.rowid
           WHERE ${clauses.join(" AND ")}`,
        )
        .all(...params) as unknown as RawMemoryRow[];
      return rows.map(mapRawRow);
    } catch (error) {
      throw toIndexError(error);
    }
  }

  /** The indexed note with this id, hidden or not, or null. */
  getById(id: string): IndexedMemory | null {
    const db = this.requireDb();
    if (typeof id !== "string") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    try {
      const row = prepareCached(
        db,
        `SELECT ${selectMemoryRowColumns("f.content")}
         FROM memories m JOIN memories_fts f ON f.rowid = m.rowid
         WHERE m.id = ?`,
      ).get(id) as RawMemoryRow | undefined;
      return row === undefined ? null : mapRawRow(row);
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
      const rows = prepareCached(
        db,
        `
          SELECT
            ${selectMemoryRowColumns("f.content")}
          FROM memories m
          JOIN memories_fts f ON f.rowid = m.rowid
          WHERE m.project = ? AND m.body_hash = ?
          ORDER BY m.created ASC, m.id ASC
          `,
      ).all(project, bodyHash) as unknown as RawMemoryRow[];

      for (const row of rows) {
        const parsed = mapRawRow(row);
        if (parsed.content !== body) {
          continue;
        }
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

// Replaced notes are left out of the counts, as they are from the lists.
const PROJECT_COUNTS_SQL = `
  SELECT COUNT(*) AS total,
         COUNT(*) FILTER (WHERE status NOT IN ('active', 'flagged')) AS invalid,
         COUNT(*) FILTER (WHERE status = 'active' AND ${NOT_SUPERSEDED}) AS active,
         COUNT(*) FILTER (WHERE status = 'flagged' AND ${NOT_SUPERSEDED}) AS flagged
  FROM memories m WHERE project = ?`;
const PROJECT_WRITERS_SQL = `SELECT DISTINCT ${selectSqliteTextAsBlob("writer", "writer")} FROM memories WHERE project = ?`;
const ALL_WRITERS_SQL = `SELECT DISTINCT ${selectSqliteTextAsBlob("writer", "writer")} FROM memories`;
// Distinct tag sets, not rows: each set is still parsed and validated in JS.
const PROJECT_TAG_SETS_SQL = `SELECT DISTINCT ${selectSqliteTextAsBlob("tags", "tags")} FROM memories WHERE project = ?`;
const ALL_TAG_SETS_SQL = `SELECT DISTINCT ${selectSqliteTextAsBlob("tags", "tags")} FROM memories`;

function readProjectSummary(
  db: DatabaseSync,
  project: string,
): ProjectSummary | null {
  const totals = prepareCached(db, PROJECT_COUNTS_SQL).get(project) as {
    total: number;
    invalid: number;
    active: number;
    flagged: number;
  };
  if (totals.total === 0) {
    return null;
  }
  // A status outside the two values (the CHECK can be bypassed) fails like before.
  if (totals.invalid > 0) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const writers = new Set<string>();
  for (const row of prepareCached(db, PROJECT_WRITERS_SQL).all(project)) {
    const writer = decodeSqliteUtf8Blob(row.writer);
    if (writer === null) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    writers.add(writer);
  }

  const tags = new Set<string>();
  for (const row of prepareCached(db, PROJECT_TAG_SETS_SQL).all(project)) {
    const tagsRaw = decodeSqliteUtf8Blob(row.tags);
    if (tagsRaw === null) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    for (const tag of parseJsonStringArray(tagsRaw)) {
      tags.add(tag);
    }
  }

  const counts: ProjectCounts = {
    active: totals.active,
    flagged: totals.flagged,
  };
  return {
    project,
    counts,
    writers: [...writers].sort(compareCodeUnitOrder),
    tags: [...tags].sort(compareCodeUnitOrder),
  };
}

async function syncIndex(
  storePath: string,
  options: IndexOptions | undefined,
  forceRebuild: boolean,
): Promise<StartIndexResult> {
  try {
    const config = resolveIndexConfig(options);
    const { targetPath, hasMain, hasSidecars } = await resolveIndexTarget(
      storePath,
      true,
    );
    let db: DatabaseSync | undefined;
    try {
      if (process.platform === "win32" && hasMain && hasSidecars)
        probeWindowsMainDatabase(targetPath);
      // A missing main file must start fresh when old WAL sidecars remain.
      if (hasMain || !hasSidecars) db = connectIndex(targetPath, config);
    } catch (error) {
      closeDbQuietly(db);
      if (!isSqlitePhysicalCorruptionError(error)) throw error;
      db = undefined;
    }

    if (db === undefined) {
      const gitScan = options?.git
        ? await prepareGitScan(
            storePath,
            options.git,
            null,
            options.assertWriteLock,
          )
        : undefined;
      const scan = await scanStoreForIndex(
        storePath,
        null,
        config.safety,
        config.logger,
        gitScan ? options?.assertWriteLock : undefined,
        gitScan,
        config.signal,
      );
      const replacement = await recreateIndexFile(targetPath, scan, config);
      return {
        index: new MemoryIndex(storePath, replacement.db, config),
        action: "rebuilt",
        stats: replacement.stats,
      };
    }

    const index = new MemoryIndex(storePath, db, config);
    try {
      return {
        index,
        ...(await index.sync(
          forceRebuild,
          options?.assertWriteLock,
          options?.git,
        )),
      };
    } catch (error) {
      index.close();
      throw error;
    }
  } catch (error) {
    throw toIndexError(error);
  }
}

export function startIndex(
  storePath: string,
  options?: IndexOptions,
): Promise<StartIndexResult> {
  return syncIndex(storePath, options, false);
}

function openUnsharedReadonly(
  storePath: string,
  targetPath: string,
  config: ResolvedIndexConfig,
): MemoryIndex {
  let db: DatabaseSync | undefined;
  try {
    const connection = connectIndex(targetPath, config, true);
    db = connection;
    const usable = retrySqliteLocked(config.busyTimeoutMs, () =>
      runReadSnapshot(connection, () =>
        isDatabaseUsable(
          connection,
          INDEX_SCHEMA_VERSION,
          config.safetyRulesVersion,
          true,
        ),
      ),
    );
    if (!usable) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    return new MemoryIndex(storePath, connection, config, true);
  } catch (error) {
    closeDbQuietly(db);
    throw toIndexError(error);
  }
}

export async function openIndex(
  storePath: string,
  options?: OpenIndexOptions,
): Promise<MemoryIndex> {
  try {
    const mode = options?.mode ?? "start";
    if (mode === "start") return (await startIndex(storePath, options)).index;
    if (mode !== "readonly")
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);

    const config = resolveIndexConfig(options);
    const { targetPath } = await resolveIndexTarget(storePath, false);
    if (sharedStores.has(targetPath))
      return await openSharedReader(storePath, targetPath, config);
    return openUnsharedReadonly(storePath, targetPath, config);
  } catch (error) {
    throw toIndexError(error);
  }
}

// While `memoir ui` runs it keeps one read only connection per store, so the page's
// parallel reads do not each repeat the full check above. The check runs again before a
// reuse whenever SQLite reports a commit by any connection (data_version) or the index
// files' identity, size or modification time differ from the checked state. A replaced
// main file gets a new connection. Idle connections close soon, since on Windows an open
// connection blocks replacing a corrupt index file.
// Another process cannot retire our reader. Leave room in its 375 ms unlink retry window.
const SHARED_IDLE_MS = process.platform === "win32" ? 100 : 5_000;

interface SharedReader {
  readonly db: DatabaseSync;
  readonly identity: string;
  readonly safetyRulesVersion: string;
  readonly busyTimeoutMs: number;
  /** Files stamp and data_version of the last state that passed the check. */
  checked: string | null;
  users: number;
  retired: boolean;
  idle?: NodeJS.Timeout;
}

const sharedStores = new Map<string, number>();
const sharedReaders = new Map<string, SharedReader>();
const sharedLocks = new Map<string, Promise<void>>();

async function withSharedLock<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = sharedLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next);
  sharedLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sharedLocks.get(key) === tail) sharedLocks.delete(key);
  }
}

async function readFileStamp(
  filename: string,
): Promise<{ identity: string; full: string }> {
  try {
    const s = await fs.lstat(filename, { bigint: true });
    if (!s.isFile()) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    const identity = `${s.dev}:${s.ino}`;
    return {
      identity,
      full: `${identity}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`,
    };
  } catch (error) {
    if (getOsCode(error) === "ENOENT") {
      return { identity: "none", full: "none" };
    }
    throw error;
  }
}

function retireReader(targetPath: string, reader: SharedReader): void {
  reader.retired = true;
  clearTimeout(reader.idle);
  if (sharedReaders.get(targetPath) === reader)
    sharedReaders.delete(targetPath);
  if (reader.users === 0) closeDbQuietly(reader.db);
}

async function openSharedReader(
  storePath: string,
  targetPath: string,
  config: ResolvedIndexConfig,
): Promise<MemoryIndex> {
  return withSharedLock(targetPath, async () => {
    if (!sharedStores.has(targetPath)) {
      return openUnsharedReadonly(storePath, targetPath, config);
    }

    const [main, wal] = await Promise.all([
      readFileStamp(targetPath),
      readFileStamp(`${targetPath}-wal`),
    ]);
    if (main.identity === "none") {
      const stale = sharedReaders.get(targetPath);
      if (stale) retireReader(targetPath, stale);
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    let reader = sharedReaders.get(targetPath);
    if (
      reader &&
      (reader.retired ||
        reader.identity !== main.identity ||
        reader.safetyRulesVersion !== config.safetyRulesVersion ||
        reader.busyTimeoutMs !== config.busyTimeoutMs)
    ) {
      retireReader(targetPath, reader);
      reader = undefined;
    }

    const dataVersion = (db: DatabaseSync) =>
      String(db.prepare("PRAGMA data_version").get()?.data_version);

    // Replace the connection on any commit or file change so SQLite's FTS5
    // virtual-table cache cannot disagree with PRAGMA quick_check.
    if (reader) {
      const files = `${main.full}|${wal.full}`;
      let match = false;
      try {
        const version = retrySqliteLocked(config.busyTimeoutMs, () =>
          dataVersion(reader!.db),
        );
        match = reader.checked === `${files}|${version}`;
      } catch {
        match = false;
      }
      if (!match) {
        retireReader(targetPath, reader);
        reader = undefined;
      }
    }

    if (!reader) {
      const db = connectIndex(targetPath, config, true);
      let checkedFiles: string;
      try {
        // The connection must hold the file the path names now.
        const [afterMain, afterWal] = await Promise.all([
          readFileStamp(targetPath),
          readFileStamp(`${targetPath}-wal`),
        ]);
        if (afterMain.identity !== main.identity) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
        checkedFiles = `${afterMain.full}|${afterWal.full}`;
      } catch (error) {
        closeDbQuietly(db);
        throw error;
      }
      // Synchronous from here: unshareIndex cannot interleave before the lease is taken.
      if (!sharedStores.has(targetPath)) {
        closeDbQuietly(db);
        return openUnsharedReadonly(storePath, targetPath, config);
      }
      let checked: string | null;
      try {
        checked = retrySqliteLocked(config.busyTimeoutMs, () =>
          runReadSnapshot(db, () =>
            isDatabaseUsable(
              db,
              INDEX_SCHEMA_VERSION,
              config.safetyRulesVersion,
              true,
            )
              ? dataVersion(db)
              : null,
          ),
        );
        if (checked === null) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
      } catch (error) {
        closeDbQuietly(db);
        throw error;
      }
      const raced = sharedReaders.get(targetPath);
      if (raced) retireReader(targetPath, raced);
      reader = {
        db,
        identity: main.identity,
        safetyRulesVersion: config.safetyRulesVersion,
        busyTimeoutMs: config.busyTimeoutMs,
        // Files read before the check: a later change makes the next open check again.
        checked: `${checkedFiles}|${checked}`,
        users: 0,
        retired: false,
      };
      sharedReaders.set(targetPath, reader);
    }

    const shared = reader;
    shared.users += 1;
    clearTimeout(shared.idle);
    let released = false;
    return new MemoryIndex(storePath, shared.db, config, true, () => {
      if (released) return;
      released = true;
      shared.users -= 1;
      if (shared.users > 0) return;
      if (shared.retired || !sharedStores.has(targetPath)) {
        if (sharedReaders.get(targetPath) === shared) {
          sharedReaders.delete(targetPath);
        }
        closeDbQuietly(shared.db);
        return;
      }
      shared.idle = setTimeout(
        () => retireReader(targetPath, shared),
        SHARED_IDLE_MS,
      );
      shared.idle.unref();
    });
  });
}

/**
 * Lets read only opens of this store share one checked connection until the returned
 * function is called. Used by `memoir ui`; a store that cannot be resolved is not shared.
 */
export async function shareReadonlyIndex(
  storePath: string,
): Promise<() => void> {
  let targetPath: string;
  try {
    targetPath = indexFilePath(await fs.realpath(storePath));
  } catch {
    return () => {};
  }
  sharedStores.set(targetPath, (sharedStores.get(targetPath) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (sharedStores.get(targetPath) ?? 1) - 1;
    if (left > 0) return void sharedStores.set(targetPath, left);
    sharedStores.delete(targetPath);
    const reader = sharedReaders.get(targetPath);
    if (reader) retireReader(targetPath, reader);
  };
}

export async function rebuildIndex(
  storePath: string,
  options?: IndexOptions,
): Promise<IndexSyncStats> {
  const result = await syncIndex(storePath, options, true);
  result.index.close();
  return result.stats;
}
