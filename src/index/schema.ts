import type { DatabaseSync } from "node:sqlite";
import { sha256Text } from "./hash.js";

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
// with ignoreBOM so embedded NUL and leading U+FEFF round-trip intact.
export function decodeSqliteUtf8Blob(value: unknown): string | null {
  if (!(value instanceof Uint8Array)) {
    return null;
  }
  try {
    return STRICT_UTF8_DECODER.decode(value);
  } catch {
    return null;
  }
}

const EXPECTED_MEMORIES_COLUMNS = [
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
] as const;

const EXPECTED_FTS_COLUMNS = ["content", "tags", "memories_fts", "rank"];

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
  for (const name of ["memories_fts", "memories", "meta"]) {
    const type = lookup.get(name)?.type;
    if (type === "view") db.exec(`DROP VIEW ${name}`);
    if (type === "table") db.exec(`DROP TABLE ${name}`);
    if (type === "index") db.exec(`DROP INDEX ${name}`);
  }
}

export function createSchema(
  db: DatabaseSync,
  schemaVersion: number,
  safetyRulesVersion: number,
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
      body_hash TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE memories_fts USING fts5(
      content,
      tags,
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
  `);

  const insertMeta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  insertMeta.run(META_KEY_SCHEMA_VERSION, String(schemaVersion));
  insertMeta.run(META_KEY_SAFETY_RULES_VERSION, String(safetyRulesVersion));
}

function parseMetaVersion(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return null;
  }
  const num = Number(value);
  return Number.isSafeInteger(num) ? num : null;
}

function hasExactColumns(
  db: DatabaseSync,
  table: "meta" | "memories" | "memories_fts",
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
  expectedSafetyRulesVersion: number,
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
    !hasExactColumns(db, "memories", EXPECTED_MEMORIES_COLUMNS) ||
    !hasExactColumns(db, "meta", ["key", "value"])
  ) {
    return false;
  }

  const versions = db.prepare("SELECT value FROM meta WHERE key = ?");
  if (
    parseMetaVersion(versions.get(META_KEY_SCHEMA_VERSION)?.value) !==
      expectedSchemaVersion ||
    parseMetaVersion(versions.get(META_KEY_SAFETY_RULES_VERSION)?.value) !==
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
             m.status, m.body_hash,
             CASE WHEN typeof(m.tags) = 'text' THEN CAST(m.tags AS BLOB) END AS expected_tags,
             CASE WHEN typeof(f.content) = 'text' THEN CAST(f.content AS BLOB) END AS content,
             CASE WHEN typeof(f.tags) = 'text' THEN CAST(f.tags AS BLOB) END AS tags
      FROM memories m FULL OUTER JOIN memories_fts f ON f.rowid = m.rowid
    `,
      )
      .iterate();
    for (const row of rows) {
      const content = decodeSqliteUtf8Blob(row.content);
      const expectedTags = decodeSqliteUtf8Blob(row.expected_tags);
      const tags = decodeSqliteUtf8Blob(row.tags);
      if (
        row.memory_rowid === null ||
        row.fts_rowid === null ||
        (row.status !== "active" && row.status !== "flagged") ||
        content === null ||
        sha256Text(content) !== row.body_hash ||
        expectedTags === null ||
        tags === null ||
        !ftsTagsMatch(expectedTags, tags)
      ) {
        return false;
      }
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

function ftsTagsMatch(expected: string, actual: string): boolean {
  try {
    const tags: unknown = JSON.parse(expected);
    return (
      Array.isArray(tags) &&
      tags.every((tag) => typeof tag === "string") &&
      tags.join(" ") === actual
    );
  } catch {
    return false;
  }
}
