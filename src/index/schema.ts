import type { DatabaseSync } from "node:sqlite";
import type { IndexMeta } from "./types.js";

export const META_KEY_SCHEMA_VERSION = "schema_version";
export const META_KEY_SAFETY_RULES_VERSION = "safety_rules_version";

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CORRUPT = 11;
const SQLITE_FORMAT = 24;
const SQLITE_NOTADB = 26;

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

const EXPECTED_FTS_COLUMNS = ["content", "tags"] as const;

export type DatabaseHealthResult =
  | { readonly ok: true; readonly meta: IndexMeta }
  | {
      readonly ok: false;
      readonly reason:
        | "busy"
        | "physical_corrupt"
        | "logical_corrupt"
        | "schema_mismatch"
        | "version_mismatch"
        | "error";
    };

export function getSqlitePrimaryErrcode(error: unknown): number | undefined {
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
  if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) {
    return true;
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (
      msg.includes("database is locked") ||
      msg.includes("database table is locked") ||
      msg.includes("database schema is locked")
    ) {
      return true;
    }
  }
  return false;
}

export function isSqlitePhysicalCorruptionError(error: unknown): boolean {
  const primary = getSqlitePrimaryErrcode(error);
  if (
    primary === SQLITE_CORRUPT ||
    primary === SQLITE_NOTADB ||
    primary === SQLITE_FORMAT
  ) {
    return true;
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (
      msg.includes("file is not a database") ||
      msg.includes("database disk image is malformed")
    ) {
      return true;
    }
  }
  return false;
}

function classifyCheckError(
  error: unknown,
): "busy" | "physical_corrupt" | "error" {
  if (isSqliteBusyOrLockedError(error)) {
    return "busy";
  }
  if (isSqlitePhysicalCorruptionError(error)) {
    return "physical_corrupt";
  }
  return "error";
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
  db.exec(`
    DROP TABLE IF EXISTS memories_fts;
    DROP TABLE IF EXISTS memories;
    DROP TABLE IF EXISTS meta;
  `);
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
  tableName: "memories" | "memories_fts",
  expected: readonly string[],
): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as {
    name?: unknown;
  }[];
  if (rows.length !== expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i += 1) {
    if (rows[i]?.name !== expected[i]) {
      return false;
    }
  }
  return true;
}

export function checkDatabaseHealth(
  db: DatabaseSync,
  expectedSchemaVersion: number,
  expectedSafetyRulesVersion: number,
  options: { checkFtsIntegrity: boolean },
): DatabaseHealthResult {
  try {
    const qcRows = db.prepare("PRAGMA quick_check(1)").all() as {
      quick_check?: unknown;
    }[];
    if (qcRows.length !== 1 || qcRows[0]?.quick_check !== "ok") {
      return { ok: false, reason: "physical_corrupt" };
    }
  } catch (error) {
    return { ok: false, reason: classifyCheckError(error) };
  }

  let tableNames: Set<string>;
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'memories', 'memories_fts')",
      )
      .all() as { name?: unknown }[];
    tableNames = new Set(
      tables
        .map((row) => row.name)
        .filter((name): name is string => typeof name === "string"),
    );
  } catch (error) {
    return { ok: false, reason: classifyCheckError(error) };
  }

  if (
    !tableNames.has("meta") ||
    !tableNames.has("memories") ||
    !tableNames.has("memories_fts")
  ) {
    return { ok: false, reason: "schema_mismatch" };
  }

  try {
    if (
      !hasExactColumns(db, "memories", EXPECTED_MEMORIES_COLUMNS) ||
      !hasExactColumns(db, "memories_fts", EXPECTED_FTS_COLUMNS)
    ) {
      return { ok: false, reason: "schema_mismatch" };
    }
  } catch (error) {
    return { ok: false, reason: classifyCheckError(error) };
  }

  let schemaVersion: number | null;
  let safetyRulesVersion: number | null;
  try {
    const metaRows = db
      .prepare(
        "SELECT key, value FROM meta WHERE key IN ('schema_version', 'safety_rules_version')",
      )
      .all() as { key?: unknown; value?: unknown }[];
    const metaMap = new Map<string, unknown>();
    for (const row of metaRows) {
      if (typeof row.key === "string") {
        metaMap.set(row.key, row.value);
      }
    }
    schemaVersion = parseMetaVersion(metaMap.get(META_KEY_SCHEMA_VERSION));
    safetyRulesVersion = parseMetaVersion(
      metaMap.get(META_KEY_SAFETY_RULES_VERSION),
    );
  } catch (error) {
    return { ok: false, reason: classifyCheckError(error) };
  }

  if (
    schemaVersion !== expectedSchemaVersion ||
    safetyRulesVersion !== expectedSafetyRulesVersion
  ) {
    return { ok: false, reason: "version_mismatch" };
  }

  // Verify exact bidirectional rowid correspondence between memories and memories_fts.
  try {
    const syncRow = db
      .prepare(
        `
        SELECT
          (SELECT COUNT(*) FROM memories) AS m_count,
          (SELECT COUNT(*) FROM memories_fts) AS f_count,
          EXISTS(
            SELECT 1 FROM memories m
            WHERE NOT EXISTS (SELECT 1 FROM memories_fts f WHERE f.rowid = m.rowid)
          ) AS missing_fts,
          EXISTS(
            SELECT 1 FROM memories_fts f
            WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.rowid = f.rowid)
          ) AS orphan_fts
        `,
      )
      .get() as
      | {
          m_count?: unknown;
          f_count?: unknown;
          missing_fts?: unknown;
          orphan_fts?: unknown;
        }
      | undefined;
    if (
      typeof syncRow?.m_count !== "number" ||
      typeof syncRow?.f_count !== "number" ||
      syncRow.m_count !== syncRow.f_count ||
      syncRow.missing_fts !== 0 ||
      syncRow.orphan_fts !== 0
    ) {
      return { ok: false, reason: "logical_corrupt" };
    }
  } catch (error) {
    if (isSqliteBusyOrLockedError(error)) {
      return { ok: false, reason: "busy" };
    }
    // PRAGMA quick_check(1) already passed, so FTS table read errors are
    // treated as logically repairable in place first.
    return { ok: false, reason: "logical_corrupt" };
  }

  if (options.checkFtsIntegrity) {
    try {
      db.exec(
        "INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')",
      );
    } catch (error) {
      if (isSqliteBusyOrLockedError(error)) {
        return { ok: false, reason: "busy" };
      }
      // PRAGMA quick_check(1) already passed, so FTS5 shadow-table corruption
      // can be repaired in place inside a transaction without deleting the DB file.
      return { ok: false, reason: "logical_corrupt" };
    }
  }

  return {
    ok: true,
    meta: {
      schemaVersion,
      safetyRulesVersion,
    },
  };
}
