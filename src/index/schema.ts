import type { DatabaseSync } from "node:sqlite";
import { sha256Text } from "./hash.js";
import { extractCodeTokens } from "./query.js";

export const META_KEY_SCHEMA_VERSION = "schema_version";
export const META_KEY_SAFETY_RULES_VERSION = "safety_rules_version";
export const META_KEY_SCHEMA_DDL_HASH = "schema_ddl_hash";
export const META_KEY_EDGE_COUNT = "edge_count";
export const META_KEY_WRITE_GENERATION = "write_generation";

export const FTS_SCOPE_TABLE_PREFIX = "fts_s_";
const FTS_SCOPE_TABLE_PATTERN = /^fts_s_([1-9]\d*)$/;

export const FTS_SCOPES_COLUMNS = [
  "scope_key",
  "table_id",
  "projects_json",
  "state",
  "row_count",
] as const;

const CORE_SCHEMA_TABLE_NAMES = [
  "fts_scopes",
  "memories",
  "memories_fts",
  "memory_supersedes",
  "meta",
] as const;

const CORE_SCHEMA_INDEX_NAMES = [
  "idx_memories_created_id",
  "idx_memories_instr_created",
  "idx_memories_path",
  "idx_memories_project_branch",
  "idx_memories_project_body_hash",
  "idx_memories_project_created_id",
  "idx_memories_project_instr_created",
  "idx_memories_status",
  "idx_memories_writer",
  "idx_memory_supersedes_lookup",
  "idx_memory_supersedes_superseder",
] as const;

export function scopeTableName(tableId: number): string {
  if (!Number.isSafeInteger(tableId) || tableId < 1) {
    throw new RangeError("Invalid FTS scope table id");
  }
  return `${FTS_SCOPE_TABLE_PREFIX}${tableId}`;
}

export function canonicalScopeKey(projects: readonly string[]): string {
  const unique = [...new Set(projects)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return JSON.stringify(unique);
}

export function parseScopeProjects(raw: string): string[] | null {
  const parsed = parseSqliteJsonStringArray(raw);
  if (parsed === null || parsed.length === 0) return null;
  for (let i = 1; i < parsed.length; i += 1) {
    if (parsed[i - 1]! >= parsed[i]!) return null;
  }
  return parsed;
}

const SQLITE_ERROR = 1;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const lockWait = new Int32Array(new SharedArrayBuffer(4));
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

// Node 22's node:sqlite truncates TEXT values at the first U+0000 byte.
// Queries guard with typeof(...) = 'text' and CAST(... AS BLOB), then decode here
// with ignoreBOM so embedded NUL (when allowed) and leading U+FEFF round-trip intact.
export function selectSqliteTextAsBlob(expr: string, alias: string): string {
  return `CASE WHEN typeof(${expr}) = 'text' THEN CAST(${expr} AS BLOB) END AS ${alias}`;
}

export function decodeSqliteUtf8Blob(
  value: unknown,
  options?: { allowNul?: boolean },
): string | null {
  if (!(value instanceof Uint8Array)) {
    return null;
  }
  try {
    const decoded = STRICT_UTF8_DECODER.decode(value);
    if (!options?.allowNul && decoded.includes("\u0000")) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function parseSqliteJsonStringArray(raw: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((v) => typeof v !== "string" || v.includes("\u0000"))
  ) {
    return null;
  }
  return [...(parsed as string[])];
}

const MEMORY_COLUMNS = [
  "id",
  "project",
  "tags",
  "writer",
  "created",
  "status",
  "flags",
  "path",
  "mtime",
  "hash",
  "body_hash",
  "extra",
] as const;

const SUPERSEDES_COLUMNS = [
  "project",
  "superseded_id",
  "superseder_id",
  "superseder_created",
] as const;

export const INSERT_MEMORY = `
  INSERT INTO memories (${MEMORY_COLUMNS.join(", ")}, row_digest)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/** D-83: `m` is not tagged `instruction`. */
export const NOT_INSTRUCTION = "m.is_instruction = 0";

/**
 * D-78: an active note's `supersedes` entries as edge rows. Callers add a WHERE
 * filter on `n`. Every edge table write and the open-time check use this one query.
 */
export const DERIVED_SUPERSEDES_EDGES = `
  SELECT n.project, CAST(j.value AS TEXT), n.id, n.created
  FROM memories n, json_each(n.extra, '$.supersedes') j
  WHERE n.status = 'active' AND j.atom IS NOT NULL
`;

export const INSERT_SUPERSEDES_EDGES = `
  INSERT OR IGNORE INTO memory_supersedes (${SUPERSEDES_COLUMNS.join(", ")})
  ${DERIVED_SUPERSEDES_EDGES}
`;

/**
 * D-78: a note is hidden when an active note in its project lists it in `supersedes`.
 * `m` is the outer memories alias. Joins the superseder row in `memories` so a
 * forged edge cannot hide a note even under deferred verification.
 */
export const SUPERSEDED_BY_EXPR = `(
  SELECT s.superseder_id
  FROM memory_supersedes s
  JOIN memories sup ON sup.id = s.superseder_id
  WHERE s.project = m.project
    AND s.superseded_id = m.id
    AND sup.project = m.project
    AND sup.status = 'active'
    AND EXISTS (
      SELECT 1 FROM json_each(sup.extra, '$.supersedes') j
      WHERE CAST(j.value AS TEXT) = m.id
    )
  ORDER BY s.superseder_created DESC, s.superseder_id DESC
  LIMIT 1
)`;

/** D-78: `m` is not hidden by any verified active note in its project. */
export const NOT_SUPERSEDED = `NOT EXISTS (
  SELECT 1
  FROM memory_supersedes s
  JOIN memories sup ON sup.id = s.superseder_id
  WHERE s.project = m.project
    AND s.superseded_id = m.id
    AND sup.project = m.project
    AND sup.status = 'active'
    AND EXISTS (
      SELECT 1 FROM json_each(sup.extra, '$.supersedes') j
      WHERE CAST(j.value AS TEXT) = m.id
    )
)`;

export function rowDigest(values: readonly unknown[]): string {
  return sha256Text(JSON.stringify(values));
}

const EXPECTED_FTS_COLUMNS = [
  "content",
  "tags",
  "code",
  "memories_fts",
  "rank",
];

function getSqlitePrimaryErrcode(error: unknown): number | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    typeof (error as { errcode?: unknown }).errcode === "number"
  ) {
    return (error as { errcode: number }).errcode & 0xff;
  }
  return undefined;
}

export function isSqliteBusyOrLockedError(error: unknown): boolean {
  const primary = getSqlitePrimaryErrcode(error);
  return primary === SQLITE_BUSY || primary === SQLITE_LOCKED;
}

export function isSqlitePhysicalCorruptionError(error: unknown): boolean {
  const primary = getSqlitePrimaryErrcode(error);
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB;
}

export function isSqliteNotDatabaseError(error: unknown): boolean {
  return getSqlitePrimaryErrcode(error) === SQLITE_NOTADB;
}

export function retrySqliteLocked<T>(timeoutMs: number, run: () => T): T {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      return run();
    } catch (error) {
      const remaining = deadline - performance.now();
      // SQLite's busy handler waits for BUSY. It is not called for LOCKED.
      if (getSqlitePrimaryErrcode(error) !== SQLITE_LOCKED || remaining <= 0) {
        throw error;
      }
      Atomics.wait(lockWait, 0, 0, Math.min(remaining, 25));
    }
  }
}

export function applyConnectionPragmas(
  db: DatabaseSync,
  busyTimeoutMs: number,
  options?: { setWal?: boolean },
): void {
  const timeout = Math.max(0, Math.trunc(busyTimeoutMs));
  db.exec(`PRAGMA busy_timeout = ${timeout};`);
  if (options?.setWal !== false) {
    const row = db.prepare("PRAGMA journal_mode = WAL").get() as
      { journal_mode?: unknown } | undefined;
    if (
      typeof row?.journal_mode !== "string" ||
      row.journal_mode.toLowerCase() !== "wal"
    ) {
      throw new Error("WAL mode unavailable");
    }
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
}

export function dropSchema(db: DatabaseSync): void {
  const scopeTables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'fts_s_[0-9]*'",
    )
    .all() as { name?: unknown }[];
  for (const row of scopeTables) {
    if (typeof row.name === "string" && FTS_SCOPE_TABLE_PATTERN.test(row.name)) {
      db.exec(`DROP TABLE ${row.name}`);
    }
  }

  const lookup = db.prepare(
    "SELECT type FROM sqlite_schema WHERE name = ? COLLATE NOCASE",
  );
  for (const name of [
    "fts_scopes",
    "memory_supersedes",
    "memories_fts",
    "memories",
    "meta",
  ]) {
    const type = lookup.get(name)?.type;
    if (type === "view") db.exec(`DROP VIEW ${name}`);
    if (type === "table") db.exec(`DROP TABLE ${name}`);
    if (type === "index") db.exec(`DROP INDEX ${name}`);
  }
}

export function createCoreTables(
  db: DatabaseSync,
  schemaVersion: number,
  safetyRulesVersion: string,
): void {
  db.exec(`
    CREATE TABLE meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      tags TEXT NOT NULL,
      writer TEXT NOT NULL,
      created TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'flagged')),
      flags TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      mtime REAL NOT NULL,
      hash TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      extra TEXT NOT NULL,
      row_digest TEXT NOT NULL,
      -- D-83: 1 when the tags array holds "instruction". tags is compact
      -- JSON.stringify output, where ,"x", can only be a whole element.
      -- isDatabaseUsable checks it against a real JSON parse of tags.
      is_instruction INTEGER NOT NULL GENERATED ALWAYS AS (
        instr(',' || substr(tags, 2, length(tags) - 2) || ',', ',"instruction",') > 0
      ) VIRTUAL,
      -- The note's git_branch (extra JSON) for branch: filters and ranking.
      -- isDatabaseUsable checks it against a real JSON parse of extra.
      git_branch TEXT GENERATED ALWAYS AS (
        CASE WHEN json_type(extra, '$.git_branch') = 'text'
             THEN json_extract(extra, '$.git_branch')
             ELSE NULL END
      ) VIRTUAL
    );

    CREATE TABLE memory_supersedes (
      project TEXT NOT NULL,
      superseded_id TEXT NOT NULL,
      superseder_id TEXT NOT NULL,
      superseder_created TEXT NOT NULL,
      PRIMARY KEY (project, superseded_id, superseder_id)
    );

    CREATE TABLE fts_scopes (
      scope_key TEXT PRIMARY KEY,
      table_id INTEGER NOT NULL UNIQUE,
      projects_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('ready', 'building')),
      row_count INTEGER NOT NULL
    );

    -- code holds extractCodeTokens(content): camelCase and letter/digit splits.
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      content,
      tags,
      code,
      tokenize='unicode61'
    );
  `);

  const insertMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  insertMeta.run(META_KEY_SCHEMA_VERSION, String(schemaVersion));
  insertMeta.run(META_KEY_SAFETY_RULES_VERSION, safetyRulesVersion);
}

export function createSecondaryIndexes(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX idx_memories_created_id
      ON memories (created DESC, id DESC);
    CREATE INDEX idx_memories_project_created_id
      ON memories (project, created DESC, id DESC);
    CREATE INDEX idx_memories_project_body_hash
      ON memories (project, body_hash);
    CREATE INDEX idx_memories_path
      ON memories (path);
    CREATE INDEX idx_memories_status
      ON memories (status);
    CREATE INDEX idx_memories_writer
      ON memories (writer);
    CREATE INDEX idx_memories_project_instr_created
      ON memories (project, is_instruction, created DESC, id DESC);
    CREATE INDEX idx_memories_project_branch
      ON memories (project, git_branch);
    CREATE INDEX idx_memories_instr_created
      ON memories (is_instruction, created DESC, id DESC);
    CREATE INDEX idx_memory_supersedes_lookup
      ON memory_supersedes (project, superseded_id, superseder_created DESC, superseder_id DESC);
    CREATE INDEX idx_memory_supersedes_superseder
      ON memory_supersedes (superseder_id);
  `);
}

/**
 * SHA-256 of the canonical DDL of the core schema tables and secondary indexes.
 * Protects generated VIRTUAL columns, CHECK constraints, FTS5 tokenizer, and
 * index definitions during O(1) deferred open.
 */
export function computeCoreDdlHash(db: DatabaseSync): string | null {
  const tableSet = new Set<string>(CORE_SCHEMA_TABLE_NAMES);
  const indexSet = new Set<string>(CORE_SCHEMA_INDEX_NAMES);
  const rows = db
    .prepare(
      `SELECT type, name, tbl_name, sql
       FROM main.sqlite_schema
       WHERE type IN ('table', 'index') AND sql IS NOT NULL
       ORDER BY type ASC, name ASC`,
    )
    .all() as {
    type?: unknown;
    name?: unknown;
    tbl_name?: unknown;
    sql?: unknown;
  }[];
  const entries: [string, string, string, string][] = [];
  for (const row of rows) {
    if (
      typeof row.type !== "string" ||
      typeof row.name !== "string" ||
      typeof row.tbl_name !== "string" ||
      typeof row.sql !== "string"
    ) {
      continue;
    }
    if (
      (row.type === "table" && tableSet.has(row.name)) ||
      (row.type === "index" && indexSet.has(row.name))
    ) {
      entries.push([row.type, row.name, row.tbl_name, row.sql]);
    }
  }
  if (entries.length !== tableSet.size + indexSet.size) {
    return null;
  }
  return sha256Text(JSON.stringify(entries));
}

export function refreshMetaStats(
  db: DatabaseSync,
  options?: { bumpGeneration?: boolean; resetGeneration?: boolean },
): void {
  const edgeRow = db
    .prepare("SELECT COUNT(*) AS c FROM memory_supersedes")
    .get() as { c?: unknown } | undefined;
  const edgeCount =
    typeof edgeRow?.c === "number" && Number.isSafeInteger(edgeRow.c)
      ? edgeRow.c
      : 0;
  const upsert = db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  upsert.run(META_KEY_EDGE_COUNT, String(edgeCount));

  if (options?.resetGeneration) {
    upsert.run(META_KEY_WRITE_GENERATION, "0");
  } else if (options?.bumpGeneration) {
    const existing = db
      .prepare(
        `SELECT ${selectSqliteTextAsBlob("value", "value")} FROM meta WHERE key = ?`,
      )
      .get(META_KEY_WRITE_GENERATION) as { value?: unknown } | undefined;
    const current = parseMetaVersion(existing?.value) ?? 0;
    upsert.run(META_KEY_WRITE_GENERATION, String(current + 1));
  }
}

export function finalizeSchemaMeta(db: DatabaseSync): void {
  const ddlHash = computeCoreDdlHash(db);
  if (ddlHash === null) {
    throw new Error("Incomplete index schema");
  }
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(META_KEY_SCHEMA_DDL_HASH, ddlHash);
  refreshMetaStats(db, { resetGeneration: true });
}

export function createSchema(
  db: DatabaseSync,
  schemaVersion: number,
  safetyRulesVersion: string,
): void {
  createCoreTables(db, schemaVersion, safetyRulesVersion);
  createSecondaryIndexes(db);
  finalizeSchemaMeta(db);
}

function parseMetaVersion(value: unknown): number | null {
  const decoded = decodeSqliteUtf8Blob(value);
  if (decoded === null || !/^\d+$/.test(decoded)) {
    return null;
  }
  const num = Number(decoded);
  return Number.isSafeInteger(num) ? num : null;
}

function hasExactColumns(
  db: DatabaseSync,
  table: string,
  expected: readonly string[],
): boolean {
  const rows = db.prepare(`PRAGMA table_xinfo(${table})`).all();
  return (
    rows.length === expected.length &&
    expected.every((name, index) => rows[index]?.name === name)
  );
}

interface VerifiedScopeTable {
  readonly scopeKey: string;
  readonly tableId: number;
  readonly tableName: string;
  readonly projectsJson: string;
  readonly rowCount: number;
}

function checkCoreStructureAndMeta(
  db: DatabaseSync,
  expectedSchemaVersion: number,
  expectedSafetyRulesVersion: string,
): { ok: true; scopes: VerifiedScopeTable[] } | { ok: false } {
  const tables = new Map(
    db
      .prepare("PRAGMA main.table_list")
      .all()
      .map((row) => [row.name, row.type]),
  );
  if (
    tables.get("meta") !== "table" ||
    tables.get("memories") !== "table" ||
    tables.get("memories_fts") !== "virtual" ||
    tables.get("memory_supersedes") !== "table" ||
    tables.get("fts_scopes") !== "table" ||
    !hasExactColumns(db, "memories", [
      ...MEMORY_COLUMNS,
      "row_digest",
      "is_instruction",
      "git_branch",
    ]) ||
    !hasExactColumns(db, "meta", ["key", "value"]) ||
    !hasExactColumns(db, "memory_supersedes", SUPERSEDES_COLUMNS) ||
    !hasExactColumns(db, "fts_scopes", FTS_SCOPES_COLUMNS)
  ) {
    return { ok: false };
  }

  const versions = db.prepare(
    `SELECT ${selectSqliteTextAsBlob("value", "value")} FROM meta WHERE key = ?`,
  );
  const ddlHash = computeCoreDdlHash(db);
  const edgeMeta = parseMetaVersion(versions.get(META_KEY_EDGE_COUNT)?.value);
  const writeGen = parseMetaVersion(
    versions.get(META_KEY_WRITE_GENERATION)?.value,
  );
  if (
    parseMetaVersion(versions.get(META_KEY_SCHEMA_VERSION)?.value) !==
      expectedSchemaVersion ||
    decodeSqliteUtf8Blob(versions.get(META_KEY_SAFETY_RULES_VERSION)?.value) !==
      expectedSafetyRulesVersion ||
    ddlHash === null ||
    decodeSqliteUtf8Blob(versions.get(META_KEY_SCHEMA_DDL_HASH)?.value) !==
      ddlHash ||
    edgeMeta === null ||
    writeGen === null
  ) {
    return { ok: false };
  }

  const actualEdgeRow = db
    .prepare("SELECT COUNT(*) AS c FROM memory_supersedes")
    .get() as { c?: unknown } | undefined;
  if (actualEdgeRow?.c !== edgeMeta) {
    return { ok: false };
  }

  if (!hasExactColumns(db, "memories_fts", EXPECTED_FTS_COLUMNS)) {
    return { ok: false };
  }

  // Verify 1-to-1 bijection between registered fts_scopes rows and fts_s_* virtual tables.
  const scopeRows = db
    .prepare(
      `SELECT ${selectSqliteTextAsBlob("scope_key", "scope_key")},
              table_id,
              ${selectSqliteTextAsBlob("projects_json", "projects_json")},
              ${selectSqliteTextAsBlob("state", "state")},
              row_count
       FROM fts_scopes`,
    )
    .all() as {
    scope_key: unknown;
    table_id: unknown;
    projects_json: unknown;
    state: unknown;
    row_count: unknown;
  }[];

  const expectedScopeTables = new Set<string>();
  const scopes: VerifiedScopeTable[] = [];
  for (const row of scopeRows) {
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
      return { ok: false };
    }
    const projects = parseScopeProjects(projectsJson);
    if (projects === null || canonicalScopeKey(projects) !== scopeKey) {
      return { ok: false };
    }
    const tableName = scopeTableName(row.table_id);
    if (tables.get(tableName) !== "virtual") {
      return { ok: false };
    }
    if (
      !hasExactColumns(db, tableName, [
        "content",
        "tags",
        "code",
        tableName,
        "rank",
      ])
    ) {
      return { ok: false };
    }
    const ddlRow = db
      .prepare("SELECT sql FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
      .get(tableName) as { sql?: unknown } | undefined;
    if (
      typeof ddlRow?.sql !== "string" ||
      !ddlRow.sql.includes("content=''") ||
      !ddlRow.sql.includes("tokenize='unicode61'")
    ) {
      return { ok: false };
    }
    const docsizeCount = db
      .prepare(`SELECT COUNT(*) AS c FROM ${tableName}_docsize`)
      .get() as { c?: unknown } | undefined;
    if (docsizeCount?.c !== row.row_count) {
      return { ok: false };
    }
    expectedScopeTables.add(tableName);
    scopes.push({
      scopeKey,
      tableId: row.table_id,
      tableName,
      projectsJson,
      rowCount: row.row_count,
    });
  }

  for (const [name, type] of tables) {
    if (
      typeof name === "string" &&
      FTS_SCOPE_TABLE_PATTERN.test(name) &&
      (type !== "virtual" || !expectedScopeTables.has(name))
    ) {
      return { ok: false };
    }
  }

  return { ok: true, scopes };
}

/**
 * O(1) open check for `verify: "deferred"`: validates schema tables, columns,
 * versions, canonical core DDL hash, edge count, and scope registry without
 * scanning every memory row. Returned rows are verified individually on read.
 */
export function isDatabaseFastUsable(
  db: DatabaseSync,
  expectedSchemaVersion: number,
  expectedSafetyRulesVersion: string,
): boolean {
  try {
    return checkCoreStructureAndMeta(
      db,
      expectedSchemaVersion,
      expectedSafetyRulesVersion,
    ).ok;
  } catch (error) {
    const code = getSqlitePrimaryErrcode(error);
    if (code === SQLITE_CORRUPT || code === SQLITE_ERROR) {
      return false;
    }
    throw error;
  }
}

export function isDatabaseUsable(
  db: DatabaseSync,
  expectedSchemaVersion: number,
  expectedSafetyRulesVersion: string,
  readOnly: boolean,
): boolean {
  if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
    return false;
  }

  try {
    const core = checkCoreStructureAndMeta(
      db,
      expectedSchemaVersion,
      expectedSafetyRulesVersion,
    );
    if (!core.ok) {
      return false;
    }

    const rows = db
      .prepare(
        `
      SELECT m.rowid AS memory_rowid, f.rowid AS fts_rowid,
             ${selectSqliteTextAsBlob("m.id", "id")},
             ${selectSqliteTextAsBlob("m.project", "project")},
             ${selectSqliteTextAsBlob("m.tags", "expected_tags")},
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
             ${selectSqliteTextAsBlob("m.git_branch", "git_branch")},
             ${selectSqliteTextAsBlob("f.content", "content")},
             ${selectSqliteTextAsBlob("f.tags", "tags")},
             ${selectSqliteTextAsBlob("f.code", "code")}
      FROM memories m FULL OUTER JOIN memories_fts f ON f.rowid = m.rowid
    `,
      )
      .iterate();
    for (const row of rows) {
      const id = decodeSqliteUtf8Blob(row.id);
      const project = decodeSqliteUtf8Blob(row.project);
      const expectedTags = decodeSqliteUtf8Blob(row.expected_tags);
      const writer = decodeSqliteUtf8Blob(row.writer);
      const created = decodeSqliteUtf8Blob(row.created);
      const status = decodeSqliteUtf8Blob(row.status);
      const flags = decodeSqliteUtf8Blob(row.flags);
      const filePath = decodeSqliteUtf8Blob(row.path);
      const hash = decodeSqliteUtf8Blob(row.hash);
      const bodyHash = decodeSqliteUtf8Blob(row.body_hash);
      const extra = decodeSqliteUtf8Blob(row.extra);
      const digest = decodeSqliteUtf8Blob(row.row_digest);
      const content = decodeSqliteUtf8Blob(row.content, { allowNul: true });
      const tags = decodeSqliteUtf8Blob(row.tags);
      const code = decodeSqliteUtf8Blob(row.code);
      const gitBranch =
        row.git_branch_type === "null"
          ? null
          : decodeSqliteUtf8Blob(row.git_branch, { allowNul: true });
      if (
        row.memory_rowid === null ||
        row.fts_rowid === null ||
        id === null ||
        project === null ||
        expectedTags === null ||
        writer === null ||
        created === null ||
        (status !== "active" && status !== "flagged") ||
        flags === null ||
        parseSqliteJsonStringArray(flags) === null ||
        filePath === null ||
        typeof row.mtime !== "number" ||
        !Number.isFinite(row.mtime) ||
        hash === null ||
        bodyHash === null ||
        extra === null ||
        digest === null ||
        content === null ||
        sha256Text(content) !== bodyHash ||
        tags === null ||
        !ftsTagsMatch(expectedTags, tags) ||
        code === null ||
        code !== extractCodeTokens(content) ||
        (row.git_branch_type !== "null" && gitBranch === null) ||
        gitBranch !== extraGitBranch(extra) ||
        row.is_instruction !==
          (parseSqliteJsonStringArray(expectedTags)?.includes("instruction")
            ? 1
            : 0) ||
        rowDigest([
          id,
          project,
          expectedTags,
          writer,
          created,
          status,
          flags,
          filePath,
          row.mtime,
          hash,
          bodyHash,
          extra,
        ]) !== digest
      ) {
        return false;
      }
    }

    // The edge table must equal what the memories rows imply, in both directions.
    const stored = `SELECT ${SUPERSEDES_COLUMNS.join(", ")} FROM memory_supersedes`;
    const edgeMismatch = db
      .prepare(
        `SELECT EXISTS (${DERIVED_SUPERSEDES_EDGES} EXCEPT ${stored})
             OR EXISTS (${stored} EXCEPT ${DERIVED_SUPERSEDES_EDGES}) AS bad`,
      )
      .get()?.bad;
    if (edgeMismatch !== 0) {
      return false;
    }

    // Every persistent scoped FTS table must contain the EXACT (id, sz) corpus
    // of memories_fts for its authorized project subset (D-58 isolation).
    for (const scope of core.scopes) {
      if (!verifyScopeCorpusMatches(db, scope.tableName, scope.projectsJson)) {
        return false;
      }
    }

    if (!readOnly) {
      db.exec(
        "INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')",
      );
      for (const scope of core.scopes) {
        db.exec(
          `INSERT INTO ${scope.tableName}(${scope.tableName}) VALUES('integrity-check')`,
        );
      }
    }
    return true;
  } catch (error) {
    const code = getSqlitePrimaryErrcode(error);
    if (code === SQLITE_CORRUPT || code === SQLITE_ERROR) {
      // A broken FTS table can usually be dropped even when it cannot be read.
      return false;
    }
    throw error;
  }
}

/**
 * Verifies exact D-58 corpus isolation for a persistent contentless scoped FTS5
 * table by checking bidirectional set equality of `(id, sz)` against
 * `memories_fts_docsize` restricted to the scope's authorized projects.
 */
export function verifyScopeCorpusMatches(
  db: DatabaseSync,
  tableName: string,
  projectsJson: string,
): boolean {
  if (!FTS_SCOPE_TABLE_PATTERN.test(tableName)) {
    return false;
  }
  const mismatch = db
    .prepare(
      `SELECT EXISTS (
         SELECT id, sz FROM ${tableName}_docsize
         EXCEPT
         SELECT f.id, f.sz
         FROM memories_fts_docsize f
         JOIN memories m ON m.rowid = f.id
         WHERE m.project IN (SELECT value FROM json_each(?))
       ) OR EXISTS (
         SELECT f.id, f.sz
         FROM memories_fts_docsize f
         JOIN memories m ON m.rowid = f.id
         WHERE m.project IN (SELECT value FROM json_each(?))
         EXCEPT
         SELECT id, sz FROM ${tableName}_docsize
       ) AS bad`,
    )
    .get(projectsJson, projectsJson) as { bad?: unknown } | undefined;
  return mismatch?.bad === 0;
}

/** The git_branch string in extra JSON, or null; mirrors the generated column. */
function extraGitBranch(extra: string | null): string | null {
  try {
    const parsed: unknown = JSON.parse(extra ?? "");
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const value = (parsed as Record<string, unknown>).git_branch;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function ftsTagsMatch(expected: string, actual: string): boolean {
  const tags = parseSqliteJsonStringArray(expected);
  return tags !== null && tags.join(" ") === actual;
}
