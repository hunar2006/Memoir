import fsSync from "node:fs";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { StoreGit } from "../git/client.js";
import { GIT_FAILURE_REASONS } from "../git/types.js";
import { PACKAGE_SAFETY_CONFIG } from "../safety/config.js";
import { validateId } from "../store/id.js";
import { validateSlug } from "../store/validate.js";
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
  getOsCode,
  isDirectChildInside,
  sameFileIdentity,
} from "./fs-utils.js";
import type {
  ExistingRowMeta,
  GitScanContext,
  ScannedMemoryRecord,
  StoreScanResult,
} from "./scan.js";

let scanModulePromise: Promise<typeof import("./scan.js")> | undefined;
function loadScanModule(): Promise<typeof import("./scan.js")> {
  scanModulePromise ??= import("./scan.js");
  return scanModulePromise;
}
import {
  INSERT_MEMORY,
  INSERT_SUPERSEDES_EDGES,
  META_KEY_SAFETY_RULES_VERSION,
  META_KEY_SCHEMA_VERSION,
  META_KEY_WRITE_GENERATION,
  NOT_INSTRUCTION,
  NOT_SUPERSEDED,
  SUPERSEDED_BY_EXPR,
  applyConnectionPragmas,
  canonicalScopeKey,
  createCoreTables,
  createSecondaryIndexes,
  decodeSqliteUtf8Blob,
  dropSchema,
  finalizeSchemaMeta,
  isDatabaseFastUsable,
  isDatabaseUsable,
  isSqliteBusyOrLockedError,
  isSqliteNotDatabaseError,
  isSqlitePhysicalCorruptionError,
  parseScopeProjects,
  parseSqliteJsonStringArray,
  refreshMetaStats,
  retrySqliteLocked,
  rowDigest,
  scopeTableName,
  selectSqliteTextAsBlob,
  verifyScopeCorpusMatches,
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
  path?: unknown;
  mtime?: unknown;
  hash?: unknown;
  body_hash?: unknown;
  row_digest?: unknown;
  is_instruction?: unknown;
  git_branch_type?: unknown;
  git_branch?: unknown;
  fts_rowid?: unknown;
}

const PERSISTENT_SCOPE_MIN_ROWS = 256;
const PERSISTENT_SCOPE_DROP_ROWS = 128;
const MAX_PERSISTENT_SCOPES = 16;
const MAX_LATE_MAT_K = 4096;

interface ScopeEntry {
  readonly scopeKey: string;
  readonly tableId: number;
  readonly tableName: string;
  readonly projects: ReadonlySet<string>;
  readonly projectsList: readonly string[];
  readonly rowCount: number;
}

interface NormalizedFilter {
  readonly emptyResult: boolean;
  readonly project: string | null;
  readonly projects: string[] | null;
  readonly scopeProjects: string[] | null;
  readonly tags: string[] | null;
  readonly writer: string | null;
  readonly status: IndexedMemoryStatus | null;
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
    includeInstructions: filter.includeInstructions === true,
    branch,
    since,
    until,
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

function selectMemoryRowColumns(
  contentExpr: string,
  verifyOnRead: boolean,
): string {
  const columns = [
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
  ];
  if (verifyOnRead) {
    columns.push(
      selectSqliteTextAsBlob("m.path", "path"),
      "m.mtime AS mtime",
      selectSqliteTextAsBlob("m.hash", "hash"),
      selectSqliteTextAsBlob("m.body_hash", "body_hash"),
      selectSqliteTextAsBlob("m.row_digest", "row_digest"),
      "m.is_instruction AS is_instruction",
      "typeof(m.git_branch) AS git_branch_type",
      selectSqliteTextAsBlob("m.git_branch", "git_branch"),
      "f.rowid AS fts_rowid",
    );
  }
  return columns.join(",\n        ");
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
  "supersedes" | "git_branch" | "git_commit" | "confirmed_by" | "confirmed_at"
> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const { supersedes, git_branch, git_commit, confirmed_by, confirmed_at } =
    parsed as Record<string, unknown>;
  return {
    ...(Array.isArray(supersedes) &&
    supersedes.length > 0 &&
    supersedes.every((id) => typeof id === "string")
      ? { supersedes: supersedes as string[] }
      : {}),
    ...(typeof git_branch === "string" ? { git_branch } : {}),
    ...(typeof git_commit === "string" ? { git_commit } : {}),
    ...(typeof confirmed_by === "string" ? { confirmed_by } : {}),
    ...(typeof confirmed_at === "string" ? { confirmed_at } : {}),
  };
}

function mapRawRow(row: RawMemoryRow, verifyOnRead = false): IndexedMemory {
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
  const tags = parseJsonStringArray(tagsRaw);
  const flags = parseJsonStringArray(flagsRaw);
  const extraRaw = decodeSqliteUtf8Blob(row.extra);
  const extra = parseExtra(extraRaw);

  if (verifyOnRead) {
    const filePath = decodeSqliteUtf8Blob(row.path);
    const hash = decodeSqliteUtf8Blob(row.hash);
    const bodyHash = decodeSqliteUtf8Blob(row.body_hash);
    const digest = decodeSqliteUtf8Blob(row.row_digest);
    const gitBranch =
      row.git_branch_type === "null"
        ? null
        : decodeSqliteUtf8Blob(row.git_branch, { allowNul: true });
    if (
      row.fts_rowid === null ||
      row.fts_rowid === undefined ||
      extraRaw === null ||
      filePath === null ||
      typeof row.mtime !== "number" ||
      !Number.isFinite(row.mtime) ||
      hash === null ||
      bodyHash === null ||
      digest === null ||
      sha256Text(content) !== bodyHash ||
      (row.git_branch_type !== "null" && gitBranch === null) ||
      gitBranch !== (extra.git_branch ?? null) ||
      row.is_instruction !== (tags.includes("instruction") ? 1 : 0) ||
      rowDigest([
        id,
        project,
        tagsRaw,
        writer,
        created,
        status,
        flagsRaw,
        filePath,
        row.mtime,
        hash,
        bodyHash,
        extraRaw,
      ]) !== digest
    ) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
  }

  const supersededBy = decodeSqliteUtf8Blob(row.superseded_by);
  return {
    id,
    project,
    tags,
    writer,
    created,
    status,
    flags,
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

async function ensureStoreDirectory(
  storePath: string,
): Promise<{
  readonly storeStat: BigIntStats;
  readonly realStorePath: string | null;
}> {
  if (typeof storePath !== "string" || storePath.length === 0) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }
  try {
    const storeStat = await fs.lstat(storePath, { bigint: true });
    if (storeStat.isSymbolicLink() || !storeStat.isDirectory()) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    try {
      const realStorePath = await fs.realpath(storePath);
      return { storeStat, realStorePath };
    } catch (error) {
      const code = getOsCode(error);
      if (
        process.platform === "win32" &&
        (code === "EPERM" || code === "EACCES")
      ) {
        // Windows ACLs that deny write on the store root can also deny realpath
        // while still allowing reads of child files (matching PermissionsLoader).
        return { storeStat, realStorePath: null };
      }
      throw error;
    }
  } catch (error) {
    throw toIndexError(error);
  }
}

async function resolveIndexTarget(
  storePath: string,
  create: boolean,
): Promise<{ targetPath: string; hasMain: boolean; hasSidecars: boolean }> {
  const { storeStat, realStorePath } = await ensureStoreDirectory(storePath);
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
  const parentPath = path.dirname(realDir);
  const parentStat = await fs.stat(parentPath, { bigint: true });
  if (
    before.isSymbolicLink() ||
    !before.isDirectory() ||
    !after.isDirectory() ||
    !sameFileIdentity(before, after) ||
    !parentStat.isDirectory() ||
    !sameFileIdentity(storeStat, parentStat) ||
    (realStorePath !== null && !isDirectChildInside(realDir, realStorePath))
  ) {
    throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
  }

  const targetPath = indexFilePath(realStorePath ?? parentPath);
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

function memoryValues(record: ScannedMemoryRecord): SQLInputValue[] {
  const tagsJson = JSON.stringify(record.tags);
  const flagsJson = JSON.stringify(record.flags);
  const values: SQLInputValue[] = [
    record.id,
    record.project,
    tagsJson,
    record.writer,
    record.created,
    record.status,
    flagsJson,
    record.path,
    record.mtime,
    record.hash,
    record.bodyHash,
    record.extra,
  ];
  const digest = record.rowDigest ?? rowDigest(values);
  return [...values, digest];
}

const INSERT_FTS =
  "INSERT INTO memories_fts (rowid, content, tags, code) VALUES (?, ?, ?, ?)";

function ftsValues(record: ScannedMemoryRecord): SQLInputValue[] {
  return [
    record.content,
    record.tags.join(" "),
    record.codeTokens ?? extractCodeTokens(record.content),
  ];
}

const LIST_ALL_PROJECTS_SKIP_SCAN_SQL = `
  WITH RECURSIVE p(project) AS (
    SELECT MIN(project) FROM memories
    UNION ALL
    SELECT (SELECT MIN(project) FROM memories WHERE project > p.project)
    FROM p WHERE p.project IS NOT NULL
  )
  SELECT ${selectSqliteTextAsBlob("project", "project")}
  FROM p
  WHERE project IS NOT NULL
  ORDER BY project ASC
`;

function listAllProjectsFast(db: DatabaseSync): string[] {
  const rows = prepareCached(db, LIST_ALL_PROJECTS_SKIP_SCAN_SQL).all() as {
    project: unknown;
  }[];
  return rows.map((row) => {
    const project = decodeSqliteUtf8Blob(row.project);
    if (project === null) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    return project;
  });
}

/**
 * Returns true if the index contains any distinct `memories.project` outside
 * `included` (including malformed/tampered project bytes, without leaking or
 * failing closed on out-of-scope rows during P2-05 scoped reads).
 */
function hasProjectOutside(
  db: DatabaseSync,
  included: ReadonlySet<string>,
): boolean {
  const rows = prepareCached(db, LIST_ALL_PROJECTS_SKIP_SCAN_SQL).all() as {
    project: unknown;
  }[];
  for (const row of rows) {
    const project = decodeSqliteUtf8Blob(row.project);
    if (project === null || !included.has(project)) {
      return true;
    }
  }
  return false;
}

function listScopeEntries(db: DatabaseSync): ScopeEntry[] {
  const rows = prepareCached(
    db,
    `SELECT ${selectSqliteTextAsBlob("scope_key", "scope_key")},
            table_id,
            ${selectSqliteTextAsBlob("projects_json", "projects_json")},
            ${selectSqliteTextAsBlob("state", "state")},
            row_count
     FROM fts_scopes`,
  ).all() as {
    scope_key: unknown;
    table_id: unknown;
    projects_json: unknown;
    state: unknown;
    row_count: unknown;
  }[];
  const entries: ScopeEntry[] = [];
  for (const row of rows) {
    const scopeKey = decodeSqliteUtf8Blob(row.scope_key);
    const projectsJson = decodeSqliteUtf8Blob(row.projects_json);
    const state = decodeSqliteUtf8Blob(row.state);
    if (
      scopeKey === null ||
      projectsJson === null ||
      state !== "ready" ||
      typeof row.table_id !== "number" ||
      !Number.isSafeInteger(row.table_id) ||
      row.table_id < 1 ||
      typeof row.row_count !== "number" ||
      !Number.isSafeInteger(row.row_count) ||
      row.row_count < 0
    ) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    const projectsList = parseScopeProjects(projectsJson);
    if (projectsList === null) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    entries.push({
      scopeKey,
      tableId: row.table_id,
      tableName: scopeTableName(row.table_id),
      projects: new Set(projectsList),
      projectsList,
      rowCount: row.row_count,
    });
  }
  return entries;
}

function createPersistentScopeTable(
  db: DatabaseSync,
  projects: readonly string[],
): ScopeEntry | null {
  const sorted = [...new Set(projects)].sort(compareCodeUnitOrder);
  if (sorted.length === 0) return null;
  const scopeKey = canonicalScopeKey(sorted);
  const existing = listScopeEntries(db);
  const found = existing.find((s) => s.scopeKey === scopeKey);
  if (found !== undefined) return found;
  if (existing.length >= MAX_PERSISTENT_SCOPES) return null;

  const maxRow = db
    .prepare("SELECT COALESCE(MAX(table_id), 0) AS max_id FROM fts_scopes")
    .get() as { max_id?: unknown } | undefined;
  const tableId =
    (typeof maxRow?.max_id === "number" && Number.isSafeInteger(maxRow.max_id)
      ? maxRow.max_id
      : 0) + 1;
  const tableName = scopeTableName(tableId);
  const projectsJson = JSON.stringify(sorted);

  db.prepare(
    "INSERT INTO fts_scopes (scope_key, table_id, projects_json, state, row_count) VALUES (?, ?, ?, 'building', 0)",
  ).run(scopeKey, tableId, projectsJson);

  db.exec(
    `CREATE VIRTUAL TABLE ${tableName} USING fts5(content, tags, code, content='', tokenize='unicode61')`,
  );

  let rowCount = 0;
  if (sorted.length === 1) {
    const project = sorted[0]!;
    db.prepare(
      `INSERT INTO ${tableName} (rowid, content, tags, code)
       SELECT f.rowid, f.content, f.tags, f.code
       FROM memories m
       JOIN memories_fts f ON f.rowid = m.rowid
       WHERE m.project = ?`,
    ).run(project);
    const countRow = db
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE project = ?")
      .get(project) as { c: number };
    rowCount = countRow.c;
  } else {
    db.prepare(
      `INSERT INTO ${tableName} (rowid, content, tags, code)
       SELECT f.rowid, f.content, f.tags, f.code
       FROM memories m
       JOIN memories_fts f ON f.rowid = m.rowid
       WHERE m.project IN (SELECT value FROM json_each(?))`,
    ).run(projectsJson);
    const countRow = db
      .prepare(
        "SELECT COUNT(*) AS c FROM memories WHERE project IN (SELECT value FROM json_each(?))",
      )
      .get(projectsJson) as { c: number };
    rowCount = countRow.c;
  }

  db.prepare(
    "UPDATE fts_scopes SET state = 'ready', row_count = ? WHERE scope_key = ?",
  ).run(rowCount, scopeKey);

  return {
    scopeKey,
    tableId,
    tableName,
    projects: new Set(sorted),
    projectsList: sorted,
    rowCount,
  };
}

function dropPersistentScopeTable(db: DatabaseSync, tableId: number): void {
  const tableName = scopeTableName(tableId);
  statementCache.delete(db);
  db.exec(`DROP TABLE IF EXISTS ${tableName}`);
  db.prepare("DELETE FROM fts_scopes WHERE table_id = ?").run(tableId);
}

function syncPersistentScopesAfterWrite(
  db: DatabaseSync,
): void {
  const scopes = listScopeEntries(db);
  for (const scope of scopes) {
    if (scope.rowCount < PERSISTENT_SCOPE_DROP_ROWS) {
      dropPersistentScopeTable(db, scope.tableId);
    }
  }
}

const DELETE_EDGES_FROM = `DELETE FROM memory_supersedes
  WHERE superseder_id = (SELECT id FROM memories WHERE rowid = ?)`;

/** Removes one memories row with its FTS rows (main + scoped) and edges. */
function deleteMemoryRow(
  db: DatabaseSync,
  rowid: number | bigint,
  scopes?: readonly ScopeEntry[],
): void {
  const activeScopes = scopes ?? listScopeEntries(db);
  if (activeScopes.length > 0) {
    const projectRow = prepareCached(
      db,
      `SELECT ${selectSqliteTextAsBlob("project", "project")} FROM memories WHERE rowid = ?`,
    ).get(rowid) as { project?: unknown } | undefined;
    const project =
      projectRow !== undefined
        ? decodeSqliteUtf8Blob(projectRow.project)
        : null;
    if (project !== null) {
      const matching = activeScopes.filter((s) => s.projects.has(project));
      if (matching.length > 0) {
        const oldFts = prepareCached(
          db,
          `SELECT ${selectSqliteTextAsBlob("content", "content")},
                  ${selectSqliteTextAsBlob("tags", "tags")},
                  ${selectSqliteTextAsBlob("code", "code")}
           FROM memories_fts WHERE rowid = ?`,
        ).get(rowid) as
          | { content?: unknown; tags?: unknown; code?: unknown }
          | undefined;
        const content =
          oldFts !== undefined
            ? decodeSqliteUtf8Blob(oldFts.content, { allowNul: true })
            : null;
        const tags =
          oldFts !== undefined ? decodeSqliteUtf8Blob(oldFts.tags) : null;
        const code =
          oldFts !== undefined ? decodeSqliteUtf8Blob(oldFts.code) : null;
        if (content === null || tags === null || code === null) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
        const decCount = prepareCached(
          db,
          "UPDATE fts_scopes SET row_count = row_count - 1 WHERE table_id = ?",
        );
        for (const scope of matching) {
          prepareCached(
            db,
            `INSERT INTO ${scope.tableName}(${scope.tableName}, rowid, content, tags, code) VALUES ('delete', ?, ?, ?, ?)`,
          ).run(rowid, content, tags, code);
          decCount.run(scope.tableId);
        }
      }
    }
  }
  prepareCached(db, DELETE_EDGES_FROM).run(rowid);
  prepareCached(db, "DELETE FROM memories_fts WHERE rowid = ?").run(rowid);
  prepareCached(db, "DELETE FROM memories WHERE rowid = ?").run(rowid);
}

function insertMemoryRow(
  db: DatabaseSync,
  record: ScannedMemoryRecord,
  scopes?: readonly ScopeEntry[],
): void {
  const inserted = prepareCached(db, INSERT_MEMORY).run(
    ...memoryValues(record),
  );
  const fts = ftsValues(record);
  prepareCached(db, INSERT_FTS).run(inserted.lastInsertRowid, ...fts);
  prepareCached(db, `${INSERT_SUPERSEDES_EDGES} AND n.rowid = ?`).run(
    inserted.lastInsertRowid,
  );

  const activeScopes = scopes ?? listScopeEntries(db);
  if (activeScopes.length > 0) {
    const incCount = prepareCached(
      db,
      "UPDATE fts_scopes SET row_count = row_count + 1 WHERE table_id = ?",
    );
    for (const scope of activeScopes) {
      if (!scope.projects.has(record.project)) continue;
      prepareCached(
        db,
        `INSERT INTO ${scope.tableName} (rowid, content, tags, code) VALUES (?, ?, ?, ?)`,
      ).run(inserted.lastInsertRowid, ...fts);
      incCount.run(scope.tableId);
    }
  }
}

function insertRecordsIntoFreshTables(
  db: DatabaseSync,
  records: readonly ScannedMemoryRecord[],
): void {
  const insertMemory = db.prepare(INSERT_MEMORY);
  const insertFts = db.prepare(INSERT_FTS);

  for (const record of records) {
    const result = insertMemory.run(...memoryValues(record));
    insertFts.run(result.lastInsertRowid, ...ftsValues(record));
  }
  db.exec(INSERT_SUPERSEDES_EDGES);
}

function upsertSingleRecordInTransaction(
  db: DatabaseSync,
  record: ScannedMemoryRecord,
  scopes?: readonly ScopeEntry[],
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

  const activeScopes = scopes ?? listScopeEntries(db);
  for (const rowid of rowidsToDelete) {
    deleteMemoryRow(db, rowid, activeScopes);
  }

  insertMemoryRow(db, record, activeScopes);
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
  retrySqliteLocked(config.busyTimeoutMs, () => {
    db.exec("PRAGMA temp_store = MEMORY;");
    db.exec("PRAGMA cache_size = -64000;");
    db.exec("PRAGMA synchronous = OFF;");
    try {
      runWriteTransaction(db, () => {
        statementCache.delete(db);
        dropSchema(db);
        createCoreTables(db, INDEX_SCHEMA_VERSION, config.safetyRulesVersion);
        insertRecordsIntoFreshTables(db, scan.recordsToUpsert);
        createSecondaryIndexes(db);
        finalizeSchemaMeta(db);
      });
    } finally {
      try {
        db.exec("PRAGMA synchronous = NORMAL;");
      } catch {
        // Ignore if connection errored.
      }
    }
  });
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
  // D-93 / Review #4: flush any durable background git journal before catchup/adoption
  // so journaled saves are committed cleanly instead of being adopted as external.
  const journalFile = path.join(storePath, ".journal", "commits.sqlite");
  const pendingJournalHashes = new Map<string, Set<string>>();
  if (fsSync.existsSync(journalFile)) {
    try {
      const { flushGitJournalIfPresent } = await import("../git/background.js");
      await flushGitJournalIfPresent(storePath);
    } catch {
      // Pending intents still matter when the flush fails.
    }
    if (fsSync.existsSync(journalFile)) {
      try {
        const { openGitJournal } = await import("../git/journal.js");
        const journal = openGitJournal(storePath);
        try {
          for (const row of journal.listPending(-1)) {
            let hashes = pendingJournalHashes.get(row.rel_path);
            if (hashes === undefined) {
              hashes = new Set<string>();
              pendingJournalHashes.set(row.rel_path, hashes);
            }
            hashes.add(row.file_sha256);
          }
        } finally {
          journal.close();
        }
      } catch {
        // Without a readable intent, use the normal external-edit checks.
      }
    }
  }

  // Fast single-pass rebuild path: when `existingByPath === null` (full rebuild,
  // no catchup commits), fetch only `HEAD` blobs via `git ls-tree` (~40 ms) and
  // let the scan worker pool hash live bytes in memory in a single disk pass.
  if (
    existingByPath === null &&
    typeof (git as { getHeadBlobs?: unknown }).getHeadBlobs === "function"
  ) {
    let headResult;
    try {
      headResult = await (
        git as {
          getHeadBlobs: (
            s: string,
          ) => Promise<
            | { readonly status: "unavailable" }
            | { readonly status: "failed" }
            | {
                readonly status: "ok";
                readonly objectFormat: "sha1" | "sha256";
                readonly headBlobs: Map<
                  string,
                  { readonly mode: string; readonly oid: string }
                >;
              }
          >;
        }
      ).getHeadBlobs(storePath);
    } catch {
      process.stderr.write("[memoir] GIT_FAILED\n");
      return undefined;
    }
    if (headResult.status === "unavailable") return undefined;
    if (headResult.status === "failed") {
      process.stderr.write("[memoir] GIT_FAILED\n");
      return undefined;
    }
    return {
      storePath,
      git,
      externalPaths: new Set<string>(),
      headBlobs: headResult.headBlobs,
      headObjectFormat: headResult.objectFormat,
      pendingJournalHashes,
    };
  }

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
    const { selectCatchupEntries } = await loadScanModule();
    const entries = await selectCatchupEntries(
      storePath,
      untracked.filter((relPath) => !pendingJournalHashes.has(relPath)),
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
  return { storePath, git, externalPaths, pendingJournalHashes };
}

export class MemoryIndex {
  private readonly storePath: string;
  private readonly config: ResolvedIndexConfig;
  private readonly readOnly: boolean;
  private readonly verifyOnRead: boolean;
  private db: DatabaseSync | null;
  private closed = false;
  private readonly verifiedSupersederStamps = new Map<string, string>();
  private readonly verifiedProjectSummaryStamps = new Map<string, string>();
  private readonly verifiedScopeStamps = new Map<string, string>();

  /** @internal Use startIndex or openIndex to construct a MemoryIndex. */
  constructor(
    storePath: string,
    db: DatabaseSync,
    config: ResolvedIndexConfig,
    readOnly = false,
    verifyOnRead = false,
  ) {
    this.storePath = storePath;
    this.db = db;
    this.config = config;
    this.readOnly = readOnly;
    this.verifyOnRead = verifyOnRead;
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

  private readVerificationStamp(db: DatabaseSync): string {
    const dv = prepareCached(db, "PRAGMA data_version").get() as
      | { data_version?: unknown }
      | undefined;
    const wg = prepareCached(
      db,
      `SELECT ${selectSqliteTextAsBlob("value", "value")} FROM meta WHERE key = ?`,
    ).get(META_KEY_WRITE_GENERATION) as { value?: unknown } | undefined;
    const gen = wg !== undefined ? decodeSqliteUtf8Blob(wg.value) : null;
    if (typeof dv?.data_version !== "number" || gen === null) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    return `${dv.data_version}:${gen}`;
  }

  /**
   * Under deferred verification, verifies every row referenced in
   * `memory_supersedes` (digest, body_hash, fts_rowid, active status, and exact
   * edge membership) before any query evaluates `NOT_SUPERSEDED` or
   * `SUPERSEDED_BY_EXPR`. Cached by project scope and verification stamp.
   */
  private ensureSupersedersVerified(
    db: DatabaseSync,
    scopeProjects: readonly string[] | null,
  ): void {
    if (!this.verifyOnRead) return;
    if (scopeProjects?.length === 0) return;
    const scopeKey =
      scopeProjects === null ? "*" : canonicalScopeKey(scopeProjects);
    const scopeParams = scopeProjects === null ? [] : [scopeKey];
    const projectFilter =
      scopeProjects === null
        ? ""
        : "project IN (SELECT value FROM json_each(?))";
    const stamp = this.readVerificationStamp(db);
    if (this.verifiedSupersederStamps.get(scopeKey) === stamp) return;

    const edges = prepareCached(
      db,
      `SELECT ${selectSqliteTextAsBlob("project", "project")},
              ${selectSqliteTextAsBlob("superseded_id", "superseded_id")},
              ${selectSqliteTextAsBlob("superseder_id", "superseder_id")},
              ${selectSqliteTextAsBlob("superseder_created", "superseder_created")}
       FROM memory_supersedes ${projectFilter ? `WHERE ${projectFilter}` : ""}`,
    ).all(...scopeParams) as {
      project: unknown;
      superseded_id: unknown;
      superseder_id: unknown;
      superseder_created: unknown;
    }[];

    const edgeKeys = new Set<string>();
    if (edges.length > 0) {
      const uniqueIds = new Set<string>();
      const decodedEdges: {
        project: string;
        supersededId: string;
        supersederId: string;
        supersederCreated: string;
      }[] = [];
      for (const edge of edges) {
        const project = decodeSqliteUtf8Blob(edge.project);
        const supersededId = decodeSqliteUtf8Blob(edge.superseded_id);
        const supersederId = decodeSqliteUtf8Blob(edge.superseder_id);
        const supersederCreated = decodeSqliteUtf8Blob(edge.superseder_created);
        if (
          project === null ||
          supersededId === null ||
          supersederId === null ||
          supersederCreated === null
        ) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
        uniqueIds.add(supersederId);
        edgeKeys.add(
          `${project}\0${supersededId}\0${supersederId}\0${supersederCreated}`,
        );
        decodedEdges.push({
          project,
          supersededId,
          supersederId,
          supersederCreated,
        });
      }

      const supRows = prepareCached(
        db,
        `SELECT ${selectMemoryRowColumns("f.content", true)}
         FROM memories m
         LEFT JOIN memories_fts f ON f.rowid = m.rowid
         WHERE m.id IN (SELECT value FROM json_each(?))
         ${projectFilter ? `AND m.${projectFilter}` : ""}`,
      ).all(
        JSON.stringify([...uniqueIds]),
        ...scopeParams,
      ) as unknown as RawMemoryRow[];

      const verifiedById = new Map<string, IndexedMemory>();
      for (const row of supRows) {
        const parsed = mapRawRow(row, true);
        verifiedById.set(parsed.id, parsed);
      }

      for (const edge of decodedEdges) {
        const sup = verifiedById.get(edge.supersederId);
        if (
          sup === undefined ||
          sup.status !== "active" ||
          sup.project !== edge.project ||
          sup.created !== edge.supersederCreated ||
          !sup.supersedes?.includes(edge.supersededId)
        ) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
      }
    }

    // Reverse check: ensure no superseder edge was deleted from `memory_supersedes`
    // for any active memory declaring `supersedes` in `memories.extra`.
    const activeWithSupersedes = prepareCached(
      db,
      `SELECT ${selectMemoryRowColumns("f.content", true)}
       FROM memories m
       LEFT JOIN memories_fts f ON f.rowid = m.rowid
       WHERE m.status = 'active' AND m.extra LIKE '%"supersedes"%'
       ${projectFilter ? `AND m.${projectFilter}` : ""}`,
    ).all(...scopeParams) as unknown as RawMemoryRow[];
    for (const row of activeWithSupersedes) {
      const parsed = mapRawRow(row, true);
      if (parsed.supersedes === undefined) continue;
      for (const targetId of parsed.supersedes) {
        if (
          !edgeKeys.has(
            `${parsed.project}\0${targetId}\0${parsed.id}\0${parsed.created}`,
          )
        ) {
          throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
        }
      }
    }

    this.verifiedSupersederStamps.set(scopeKey, stamp);
  }

  private ensureProjectMetadataVerified(db: DatabaseSync, project: string): void {
    if (!this.verifyOnRead) return;
    const stamp = this.readVerificationStamp(db);
    if (this.verifiedProjectSummaryStamps.get(project) === stamp) return;

    const rows = prepareCached(
      db,
      `SELECT ${selectSqliteTextAsBlob("m.id", "id")},
              ${selectSqliteTextAsBlob("m.project", "project")},
              ${selectSqliteTextAsBlob("m.tags", "tags")},
              ${selectSqliteTextAsBlob("m.writer", "writer")},
              ${selectSqliteTextAsBlob("m.created", "created")},
              ${selectSqliteTextAsBlob("m.status", "status")},
              ${selectSqliteTextAsBlob("m.flags", "flags")},
              ${selectSqliteTextAsBlob("m.path", "path")},
              m.mtime AS mtime,
              ${selectSqliteTextAsBlob("m.hash", "hash")},
              ${selectSqliteTextAsBlob("m.body_hash", "body_hash")},
              ${selectSqliteTextAsBlob("m.extra", "extra")},
              ${selectSqliteTextAsBlob("m.row_digest", "row_digest")},
              m.is_instruction AS is_instruction,
              typeof(m.git_branch) AS git_branch_type,
              ${selectSqliteTextAsBlob("m.git_branch", "git_branch")}
       FROM memories m
       WHERE m.project = ?`,
    ).all(project) as {
      id: unknown;
      project: unknown;
      tags: unknown;
      writer: unknown;
      created: unknown;
      status: unknown;
      flags: unknown;
      path: unknown;
      mtime: unknown;
      hash: unknown;
      body_hash: unknown;
      extra: unknown;
      row_digest: unknown;
      is_instruction: unknown;
      git_branch_type: unknown;
      git_branch: unknown;
    }[];

    for (const row of rows) {
      const id = decodeSqliteUtf8Blob(row.id);
      const proj = decodeSqliteUtf8Blob(row.project);
      const tagsRaw = decodeSqliteUtf8Blob(row.tags);
      const writer = decodeSqliteUtf8Blob(row.writer);
      const created = decodeSqliteUtf8Blob(row.created);
      const status = decodeSqliteUtf8Blob(row.status);
      const flagsRaw = decodeSqliteUtf8Blob(row.flags);
      const filePath = decodeSqliteUtf8Blob(row.path);
      const hash = decodeSqliteUtf8Blob(row.hash);
      const bodyHash = decodeSqliteUtf8Blob(row.body_hash);
      const extraRaw = decodeSqliteUtf8Blob(row.extra);
      const digest = decodeSqliteUtf8Blob(row.row_digest);
      const gitBranch =
        row.git_branch_type === "null"
          ? null
          : decodeSqliteUtf8Blob(row.git_branch, { allowNul: true });
      if (
        id === null ||
        proj !== project ||
        tagsRaw === null ||
        writer === null ||
        created === null ||
        (status !== "active" && status !== "flagged") ||
        flagsRaw === null ||
        filePath === null ||
        typeof row.mtime !== "number" ||
        !Number.isFinite(row.mtime) ||
        hash === null ||
        bodyHash === null ||
        extraRaw === null ||
        digest === null ||
        (row.git_branch_type !== "null" && gitBranch === null)
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
      const tags = parseJsonStringArray(tagsRaw);
      const extra = parseExtra(extraRaw);
      if (
        gitBranch !== (extra.git_branch ?? null) ||
        row.is_instruction !== (tags.includes("instruction") ? 1 : 0) ||
        rowDigest([
          id,
          proj,
          tagsRaw,
          writer,
          created,
          status,
          flagsRaw,
          filePath,
          row.mtime,
          hash,
          bodyHash,
          extraRaw,
        ]) !== digest
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
      }
    }

    this.verifiedProjectSummaryStamps.set(project, stamp);
  }

  private ensureScopeCorpusVerified(
    db: DatabaseSync,
    scopeKey: string,
    tableName: string,
    projectsJson: string,
  ): void {
    if (!this.verifyOnRead) return;
    const stamp = this.readVerificationStamp(db);
    if (this.verifiedScopeStamps.get(scopeKey) === stamp) return;
    if (!verifyScopeCorpusMatches(db, tableName, projectsJson)) {
      throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    }
    this.verifiedScopeStamps.set(scopeKey, stamp);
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
              `SELECT ${selectSqliteTextAsBlob("id", "id")}, ${selectSqliteTextAsBlob("path", "path")}, ${selectSqliteTextAsBlob("writer", "writer")}, mtime, ${selectSqliteTextAsBlob("hash", "hash")} FROM memories`,
            )
            .all() as {
            id: unknown;
            path: unknown;
            writer: unknown;
            mtime: unknown;
            hash: unknown;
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
        return { id, path: filePath, writer, mtime: row.mtime, hash };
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

      const { scanStoreForIndex } = await loadScanModule();
      const scan = await scanStoreForIndex(
        this.storePath,
        existingByPath,
        this.config.safety,
        this.config.logger,
        assertWriteLock,
        gitScan,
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
            const scopes = listScopeEntries(activeDb);
            const findByPath = prepareCached(
              activeDb,
              "SELECT rowid FROM memories WHERE path = ?",
            );

            for (const relPath of pathsToRemove) {
              const found = findByPath.all(relPath) as {
                rowid: number | bigint;
              }[];
              for (const row of found) {
                deleteMemoryRow(activeDb, row.rowid, scopes);
              }
            }

            for (const record of scan.recordsToUpsert) {
              upsertSingleRecordInTransaction(activeDb, record, scopes);
            }

            syncPersistentScopesAfterWrite(activeDb);
            refreshMetaStats(activeDb, { bumpGeneration: true });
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
      const { scanStoreForIndex } = await loadScanModule();
      const scan = await scanStoreForIndex(
        this.storePath,
        null,
        this.config.safety,
        this.config.logger,
        gitScan ? assertWriteLock : undefined,
        gitScan,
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

      const {
        checkMemoryCandidate,
        listProjectsForIndex,
        readMemoryCandidate,
      } = await loadScanModule();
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
          upsertSingleRecordInTransaction(db, record);
          syncPersistentScopesAfterWrite(db);
          refreshMetaStats(db, { bumpGeneration: true });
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

  /**
   * Direct in-memory upsert for a brand-new note just written and verified by
   * `save_memory`. Avoids re-listing project directories, re-reading disk bytes,
   * and re-running `scoreMemory` on the save hot path while writing the exact
   * same `memories`, `memories_fts`, `memory_supersedes`, and `fts_scopes` rows
   * that `addMemory` and `rebuild` produce.
   */
  upsertMemoryRecord(record: ScannedMemoryRecord): IndexedMemory {
    try {
      const db = this.requireWritableDb();
      if (
        validateSlug(record.project) !== null ||
        validateId(record.id) !== null
      ) {
        throw new IndexError(INDEX_ERROR_CODES.INVALID_RECORD);
      }
      retrySqliteLocked(this.config.busyTimeoutMs, () =>
        runWriteTransaction(db, () => {
          upsertSingleRecordInTransaction(db, record);
          syncPersistentScopesAfterWrite(db);
          refreshMetaStats(db, { bumpGeneration: true });
        }),
      );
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

  /**
   * Lazily builds a persistent contentless FTS5 table for a multi-project
   * scope when it has at least 256 notes and is a strict subset of the store.
   */
  ensureScopeFts(projects: readonly string[]): boolean {
    const db = this.requireWritableDb();
    const requested = validateStringArray(projects).sort(compareCodeUnitOrder);
    if (requested.length === 0) return false;
    try {
      return retrySqliteLocked(this.config.busyTimeoutMs, () =>
        runWriteTransaction(db, () => {
          const requestedSet = new Set(requested);
          if (!hasProjectOutside(db, requestedSet)) return false;

          const scopeKey = canonicalScopeKey(requested);
          const scopes = listScopeEntries(db);
          if (
            scopes.some((s) => s.scopeKey === scopeKey) ||
            scopes.length >= MAX_PERSISTENT_SCOPES
          ) {
            return false;
          }
          const countRow = db
            .prepare(
              "SELECT COUNT(*) AS c FROM memories WHERE project IN (SELECT value FROM json_each(?))",
            )
            .get(JSON.stringify(requested)) as { c: number };
          if (countRow.c < PERSISTENT_SCOPE_MIN_ROWS) return false;

          createPersistentScopeTable(db, requested);
          refreshMetaStats(db, { bumpGeneration: true });
          return true;
        }),
      );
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
        const scopes = listScopeEntries(db);
        const found = prepareCached(
          db,
          "SELECT rowid FROM memories WHERE path = ?",
        ).all(relativePath) as { rowid: number | bigint }[];
        if (found.length === 0) return;
        for (const row of found) deleteMemoryRow(db, row.rowid, scopes);
        syncPersistentScopesAfterWrite(db);
        refreshMetaStats(db, { bumpGeneration: true });
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // Read operations (lock-free under WAL mode)
  // ---------------------------------------------------------------------------

  /** Runs full schema, row_digest, edge, and FTS integrity verification. */
  verifyFull(): boolean {
    const db = this.requireDb();
    try {
      return retrySqliteLocked(this.config.busyTimeoutMs, () =>
        runReadSnapshot(db, () =>
          isDatabaseUsable(
            db,
            INDEX_SCHEMA_VERSION,
            this.config.safetyRulesVersion,
            this.readOnly,
          ),
        ),
      );
    } catch (error) {
      if (isSqlitePhysicalCorruptionError(error)) {
        return false;
      }
      throw toIndexError(error);
    }
  }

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
    const branches = inline("branch");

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
    const requestedProjects =
      filter.project === null ? filter.projects : [filter.project];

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
        return runReadSnapshot(db, () => {
          this.ensureSupersedersVerified(db, requestedProjects);
          const clauses: string[] = [];
          const params: SQLInputValue[] = [];
          appendClauses(clauses, params);
          params.push(limit + 1);
          const whereClause =
            clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
          const rows = prepareCached(
            db,
            `SELECT ${selectMemoryRowColumns("f.content", this.verifyOnRead)}
             FROM memories m LEFT JOIN memories_fts f ON f.rowid = m.rowid
             ${whereClause}
             ORDER BY m.created DESC, m.id DESC
             LIMIT ?`,
          ).all(...params) as unknown as RawMemoryRow[];
          return {
            results: rows
              .slice(0, limit)
              .map((row) => mapRawRow(row, this.verifyOnRead)),
            truncated: rows.length > limit,
          };
        });
      }

      // Rank against only the projects in scope, so notes outside it
      // cannot shift bm25 corpus statistics and leak through result order (D-58).
      // D-95: lazily materialize a persistent contentless FTS5 table for large
      // strict-subset scopes on writable handles so rebuild stays fast and
      // subsequent scoped queries (including read-only handles) run in O(hits).
      if (requestedProjects !== null && !this.readOnly) {
        const requestedSet = new Set(requestedProjects);
        const isStrictSubset = hasProjectOutside(db, requestedSet);
        if (isStrictSubset) {
          const scopeKey = canonicalScopeKey(requestedProjects);
          const scopes = listScopeEntries(db);
          if (
            scopes.length < MAX_PERSISTENT_SCOPES &&
            !scopes.some((s) => s.scopeKey === scopeKey)
          ) {
            const countRow = prepareCached(
              db,
              "SELECT COUNT(*) AS c FROM memories WHERE project IN (SELECT value FROM json_each(?))",
            ).get(JSON.stringify(requestedProjects)) as { c: number };
            if (countRow.c >= PERSISTENT_SCOPE_MIN_ROWS) {
              try {
                this.ensureScopeFts(requestedProjects);
              } catch (err) {
                // Lazy scope materialization is an optimization; never fail a
                // read because another process holds a transient SQLite write lock.
                if (
                  !(
                    err instanceof IndexError &&
                    err.message === "Memory index is busy or locked"
                  )
                ) {
                  throw err;
                }
              }
            }
          }
        }
      }

      const cap =
        rank === "text"
          ? limit + 1
          : Math.max(SMART_RANK_CANDIDATES, limit + 1);

      // Keep scope resolution and every tier inside one read snapshot so a
      // concurrent WAL commit cannot make them disagree.
      const tiered = runReadSnapshot(db, () => {
        this.ensureSupersedersVerified(db, requestedProjects);
        let fts = "memories_fts";
        let usesTempScopedFts = false;

        if (requestedProjects !== null) {
          const requestedSet = new Set(requestedProjects);
          const coversAllProjects = !hasProjectOutside(db, requestedSet);

          if (!coversAllProjects) {
            const sortedRequested = [...new Set(requestedProjects)].sort(
              compareCodeUnitOrder,
            );
            const expectedProjectsJson = JSON.stringify(sortedRequested);
            const scopeKey = canonicalScopeKey(sortedRequested);
            const persistent = prepareCached(
              db,
              `SELECT table_id,
                      ${selectSqliteTextAsBlob("projects_json", "projects_json")},
                      ${selectSqliteTextAsBlob("state", "state")}
               FROM fts_scopes WHERE scope_key = ?`,
            ).get(scopeKey) as
              | { table_id?: unknown; projects_json?: unknown; state?: unknown }
              | undefined;
            const persistentProjectsJson =
              persistent !== undefined
                ? decodeSqliteUtf8Blob(persistent.projects_json)
                : null;
            const persistentState =
              persistent !== undefined
                ? decodeSqliteUtf8Blob(persistent.state)
                : null;
            if (persistent !== undefined) {
              if (
                typeof persistent.table_id !== "number" ||
                !Number.isSafeInteger(persistent.table_id) ||
                persistent.table_id < 1 ||
                persistentProjectsJson !== expectedProjectsJson ||
                (persistentState !== "ready" && persistentState !== "building")
              ) {
                throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
              }
            }
            if (persistent !== undefined && persistentState === "ready") {
              const scopeName = scopeTableName(persistent.table_id as number);
              this.ensureScopeCorpusVerified(
                db,
                scopeKey,
                scopeName,
                expectedProjectsJson,
              );
              fts = scopeName;
            } else {
              fillScopedFts(db, filter);
              fts = "scoped_fts";
              usesTempScopedFts = true;
            }
          }
        }

        const filterClauses: string[] = [];
        const filterParams: SQLInputValue[] = [];
        appendClauses(filterClauses, filterParams);
        const whereClause =
          filterClauses.length > 0
            ? `WHERE ${filterClauses.join(" AND ")}`
            : "";
        const rowSelect = selectMemoryRowColumns(
          "f.content",
          this.verifyOnRead,
        );

        const boundedSql = `
          WITH hits AS MATERIALIZED (
            SELECT rowid, rank AS bm25
            FROM ${fts}
            WHERE ${fts} MATCH ?
            ORDER BY rank
            LIMIT ?
          ),
          meta_hits AS (
            SELECT COUNT(*) AS raw_count, MAX(bm25) AS cutoff_bm25 FROM hits
          ),
          top AS MATERIALIZED (
            SELECT m.rowid AS rowid, hits.bm25 AS bm25,
                   meta_hits.raw_count AS raw_count,
                   meta_hits.cutoff_bm25 AS cutoff_bm25
            FROM hits
            CROSS JOIN meta_hits
            CROSS JOIN memories m ON m.rowid = hits.rowid
            ${whereClause}
            ORDER BY hits.bm25 ASC, m.created DESC, m.id DESC
            LIMIT ?
          )
          SELECT
            ${rowSelect},
            top.bm25 AS bm25,
            top.raw_count AS raw_count,
            top.cutoff_bm25 AS cutoff_bm25
          FROM top
          CROSS JOIN memories m ON m.rowid = top.rowid
          LEFT JOIN memories_fts f ON f.rowid = m.rowid
          ORDER BY top.bm25 ASC, m.created DESC, m.id DESC
        `;

        const unboundedSql = `
          WITH hits AS MATERIALIZED (
            SELECT rowid, rank AS bm25
            FROM ${fts}
            WHERE ${fts} MATCH ?
          ),
          top AS MATERIALIZED (
            SELECT m.rowid AS rowid, hits.bm25 AS bm25
            FROM hits
            CROSS JOIN memories m ON m.rowid = hits.rowid
            ${whereClause}
            ORDER BY hits.bm25 ASC, m.created DESC, m.id DESC
            LIMIT ?
          )
          SELECT
            ${rowSelect},
            top.bm25 AS bm25
          FROM top
          CROSS JOIN memories m ON m.rowid = top.rowid
          LEFT JOIN memories_fts f ON f.rowid = m.rowid
          ORDER BY top.bm25 ASC, m.created DESC, m.id DESC
        `;

        const hasMoreRawSql = `SELECT EXISTS (SELECT 1 FROM ${fts} WHERE ${fts} MATCH ? LIMIT 1 OFFSET ?) AS more`;

        const runTier = (matchExpr: string, take: number): RankedRow[] => {
          const boundedStmt = prepareCached(db, boundedSql);
          for (
            let k = Math.max(take * 2, 64);
            k <= MAX_LATE_MAT_K;
            k *= 2
          ) {
            const rows = boundedStmt.all(
              matchExpr,
              k + 1,
              ...filterParams,
              take,
            ) as unknown as (RawMemoryRow & {
              bm25: number;
              raw_count: number;
              cutoff_bm25: number;
            })[];
            if (rows.length === 0) {
              const probe = prepareCached(db, hasMoreRawSql).get(
                matchExpr,
                k,
              ) as { more?: unknown } | undefined;
              if (probe?.more === 0) return [];
              continue;
            }
            const first = rows[0]!;
            const exhausted = first.raw_count <= k;
            const strictTop =
              rows.length >= take && rows[take - 1]!.bm25 < first.cutoff_bm25;
            if (exhausted || strictTop) {
              return rows.map((row) => ({
                memory: mapRawRow(row, this.verifyOnRead),
                bm25: row.bm25,
              }));
            }
            if (rows.length >= take && first.bm25 === first.cutoff_bm25) {
              // All top k+1 matches share an identical rank plateau; jump directly
              // to the single-pass unbounded query instead of re-scanning at larger k.
              break;
            }
          }

          const rows = prepareCached(db, unboundedSql).all(
            matchExpr,
            ...filterParams,
            take,
          ) as unknown as (RawMemoryRow & { bm25: number })[];
          return rows.map((row) => ({
            memory: mapRawRow(row, this.verifyOnRead),
            bm25: row.bm25,
          }));
        };

        try {
          const tier1 = runTier(tiers.tier1!, cap);
          let tier2: RankedRow[] = [];
          // Tiers are ranked independently and concatenated, so once tier 1
          // already fills `limit + 1` rows, tier 2 can affect neither results
          // nor `truncated`.
          if (tiers.tier2 !== null && tier1.length <= limit) {
            // Tier 2 matches everything tier 1 did; keep only new rows.
            const seen = new Set(tier1.map((r) => r.memory.id));
            tier2 = runTier(tiers.tier2, cap + tier1.length)
              .filter((r) => !seen.has(r.memory.id))
              .slice(0, cap - tier1.length);
          }
          if (tier1.length > 0 || tier2.length > 0 || tiers.tier3 === null) {
            return [tier1, tier2];
          }
          return [runTier(tiers.tier3, cap)];
        } finally {
          if (usesTempScopedFts) db.exec("DELETE FROM temp.scoped_fts");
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
        ${selectMemoryRowColumns("f.content", this.verifyOnRead)}
      FROM memories m
      LEFT JOIN memories_fts f ON f.rowid = m.rowid
      ${whereClause}
      ORDER BY m.created DESC, m.id DESC
      LIMIT ?
    `;

    try {
      return runReadSnapshot(db, () => {
        this.ensureSupersedersVerified(
          db,
          filter.project === null ? filter.projects : [filter.project],
        );
        const rows = prepareCached(db, sql).all(
          ...params,
        ) as unknown as RawMemoryRow[];
        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const items = pageRows.map((row) => mapRawRow(row, this.verifyOnRead));
        const lastItem = items[items.length - 1];
        const nextCursor =
          hasMore && lastItem !== undefined
            ? encodeCursor(scopeKey, lastItem.created, lastItem.id)
            : null;
        return { items, nextCursor };
      });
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
      if (allowed === null) {
        return listAllProjectsFast(db);
      }
      // P2-05 scoped probe: inspect only the caller's allowed projects via the
      // project index so tampered out-of-scope rows cannot alter scoped reads.
      const existsStmt = prepareCached(
        db,
        "SELECT 1 FROM memories WHERE project = ? LIMIT 1",
      );
      const present: string[] = [];
      for (const project of allowed) {
        if (existsStmt.get(project) !== undefined) {
          present.push(project);
        }
      }
      present.sort(compareCodeUnitOrder);
      return present;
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
      return runReadSnapshot(db, () => {
        this.ensureProjectMetadataVerified(db, project);
        return readProjectSummary(db, project);
      });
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
        this.ensureSupersedersVerified(db, [options.project]);
        this.ensureProjectMetadataVerified(db, options.project);
        const summary = readProjectSummary(db, options.project);
        if (summary === null) {
          return null;
        }

        const clauses = ["m.project = ?"];
        const params: SQLInputValue[] = [options.project];
        if (options.includeSuperseded !== true) clauses.push(NOT_SUPERSEDED);
        clauses.push(NOT_INSTRUCTION);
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
            ${selectMemoryRowColumns("f.content", this.verifyOnRead)}
          FROM memories m
          LEFT JOIN memories_fts f ON f.rowid = m.rowid
          WHERE ${clauses.join(" AND ")}
          ORDER BY m.created DESC, m.id DESC
          LIMIT ?
        `;
        const rows = prepareCached(db, sql).all(
          ...params,
        ) as unknown as RawMemoryRow[];
        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const memories = pageRows.map((row) =>
          mapRawRow(row, this.verifyOnRead),
        );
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
      return runReadSnapshot(db, () => {
        this.ensureSupersedersVerified(db, [project]);
        const rows = db
          .prepare(
            `SELECT ${selectMemoryRowColumns("f.content", this.verifyOnRead)}
             FROM memories m LEFT JOIN memories_fts f ON f.rowid = m.rowid
             WHERE m.project = ? AND m.id IN (SELECT value FROM json_each(?))`,
          )
          .all(
            project,
            JSON.stringify(validateStringArray(ids)),
          ) as unknown as RawMemoryRow[];
        return rows.map((row) => mapRawRow(row, this.verifyOnRead));
      });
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
      return runReadSnapshot(db, () => {
        const row = prepareCached(
          db,
          `SELECT ${selectMemoryRowColumns("f.content", this.verifyOnRead)}
           FROM memories m LEFT JOIN memories_fts f ON f.rowid = m.rowid
           WHERE m.id = ?`,
        ).get(id) as RawMemoryRow | undefined;
        if (row === undefined) return null;
        const memory = mapRawRow(row, this.verifyOnRead);
        this.ensureSupersedersVerified(db, [memory.project]);
        return memory;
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
      return runReadSnapshot(db, () => {
        this.ensureSupersedersVerified(db, [project]);
        const rows = prepareCached(
          db,
          `
            SELECT
              ${selectMemoryRowColumns("f.content", this.verifyOnRead)}
            FROM memories m
            LEFT JOIN memories_fts f ON f.rowid = m.rowid
            WHERE m.project = ? AND m.body_hash = ?
            ORDER BY m.created ASC, m.id ASC
            `,
        ).all(project, bodyHash) as unknown as RawMemoryRow[];

        for (const row of rows) {
          const parsed = mapRawRow(row, this.verifyOnRead);
          if (parsed.content !== body) {
            continue;
          }
          if (haveSameTagSet(parsed.tags, requestedTags)) {
            return parsed;
          }
        }
        return null;
      });
    } catch (error) {
      throw toIndexError(error);
    }
  }
}

const PROJECT_COUNTS_SQL = `
  SELECT COUNT(*) AS total,
         COALESCE(SUM(status = 'active'), 0) AS active,
         COALESCE(SUM(status = 'flagged'), 0) AS flagged
  FROM memories WHERE project = ?`;
const PROJECT_WRITERS_SQL = `SELECT DISTINCT ${selectSqliteTextAsBlob("writer", "writer")} FROM memories WHERE project = ?`;
// Distinct tag sets, not rows: each set is still parsed and validated in JS.
const PROJECT_TAG_SETS_SQL = `SELECT DISTINCT ${selectSqliteTextAsBlob("tags", "tags")} FROM memories WHERE project = ?`;

function readProjectSummary(
  db: DatabaseSync,
  project: string,
): ProjectSummary | null {
  const totals = prepareCached(db, PROJECT_COUNTS_SQL).get(project) as {
    total: number;
    active: number;
    flagged: number;
  };
  if (totals.total === 0) {
    return null;
  }
  // A status outside the two values (the CHECK can be bypassed) fails like before.
  if (totals.active + totals.flagged !== totals.total) {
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
      const { scanStoreForIndex } = await loadScanModule();
      const scan = await scanStoreForIndex(
        storePath,
        null,
        config.safety,
        config.logger,
        gitScan ? options?.assertWriteLock : undefined,
        gitScan,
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

export async function openIndex(
  storePath: string,
  options?: OpenIndexOptions,
): Promise<MemoryIndex> {
  let db: DatabaseSync | undefined;
  try {
    const mode = options?.mode ?? "start";
    const verify = options?.verify ?? "full";
    if (verify !== "full" && verify !== "deferred") {
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);
    }
    if (mode === "start") return (await startIndex(storePath, options)).index;
    if (mode !== "readonly" && mode !== "readwrite")
      throw new IndexError(INDEX_ERROR_CODES.INVALID_FILTER);

    const readOnly = mode === "readonly";
    const config = resolveIndexConfig(options);
    const { targetPath } = await resolveIndexTarget(storePath, false);
    const connection = connectIndex(targetPath, config, readOnly);
    db = connection;
    const usable = retrySqliteLocked(config.busyTimeoutMs, () =>
      runReadSnapshot(connection, () =>
        verify === "deferred"
          ? isDatabaseFastUsable(
              connection,
              INDEX_SCHEMA_VERSION,
              config.safetyRulesVersion,
            )
          : isDatabaseUsable(
              connection,
              INDEX_SCHEMA_VERSION,
              config.safetyRulesVersion,
              true,
            ),
      ),
    );
    if (!usable) throw new IndexError(INDEX_ERROR_CODES.INDEX_FAILED);
    return new MemoryIndex(
      storePath,
      connection,
      config,
      readOnly,
      verify === "deferred",
    );
  } catch (error) {
    closeDbQuietly(db);
    throw toIndexError(error);
  }
}

export async function rebuildIndex(
  storePath: string,
  options?: IndexOptions,
): Promise<IndexSyncStats> {
  const result = await syncIndex(storePath, options, true);
  result.index.close();
  return result.stats;
}
