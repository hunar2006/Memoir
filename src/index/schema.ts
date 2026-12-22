import type { DatabaseSync } from "node:sqlite";
import { sha256Text } from "./hash.js";
import { extractCodeTokens } from "./query.js";

export const META_KEY_SCHEMA_VERSION = "schema_version";
export const META_KEY_SAFETY_RULES_VERSION = "safety_rules_version";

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
 * `m` is the outer memories alias. memory_supersedes holds only active superseders.
 */
export const SUPERSEDED_BY_EXPR = `(
  SELECT s.superseder_id FROM memory_supersedes s
  WHERE s.project = m.project AND s.superseded_id = m.id
  ORDER BY s.superseder_created DESC, s.superseder_id DESC LIMIT 1
)`;

/** D-78: `m` is not hidden by any active note. */
export const NOT_SUPERSEDED = `NOT EXISTS (
  SELECT 1 FROM memory_supersedes s
  WHERE s.project = m.project AND s.superseded_id = m.id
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
  const lookup = db.prepare(
    "SELECT type FROM sqlite_schema WHERE name = ? COLLATE NOCASE",
  );
  for (const name of [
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

export function createSchema(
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

    -- code holds extractCodeTokens(content): camelCase and letter/digit splits.
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      content,
      tags,
      code,
      tokenize='unicode61'
    );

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

  const insertMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  insertMeta.run(META_KEY_SCHEMA_VERSION, String(schemaVersion));
  insertMeta.run(META_KEY_SAFETY_RULES_VERSION, safetyRulesVersion);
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
  table: "meta" | "memories" | "memories_fts" | "memory_supersedes",
  expected: readonly string[],
): boolean {
  const rows = db.prepare(`PRAGMA table_xinfo(${table})`).all();
  return (
    rows.length === expected.length &&
    expected.every((name, index) => rows[index]?.name === name)
  );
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
    !hasExactColumns(db, "memories", [
      ...MEMORY_COLUMNS,
      "row_digest",
      "is_instruction",
      "git_branch",
    ]) ||
    !hasExactColumns(db, "meta", ["key", "value"]) ||
    !hasExactColumns(db, "memory_supersedes", SUPERSEDES_COLUMNS)
  ) {
    return false;
  }

  const versions = db.prepare(
    `SELECT ${selectSqliteTextAsBlob("value", "value")} FROM meta WHERE key = ?`,
  );
  if (
    parseMetaVersion(versions.get(META_KEY_SCHEMA_VERSION)?.value) !==
      expectedSchemaVersion ||
    decodeSqliteUtf8Blob(versions.get(META_KEY_SAFETY_RULES_VERSION)?.value) !==
      expectedSafetyRulesVersion
  ) {
    return false;
  }

  try {
    if (!hasExactColumns(db, "memories_fts", EXPECTED_FTS_COLUMNS)) {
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
        ]) !== digest.replace(/^[a-f0-9]{64}:/u, "")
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

    if (!readOnly) {
      db.exec(
        "INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')",
      );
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
