import type { DatabaseSync } from "node:sqlite";
import type { IndexMeta } from "./types.js";

export const META_KEY_SCHEMA_VERSION = "schema_version";
export const META_KEY_SAFETY_RULES_VERSION = "safety_rules_version";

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
      readonly reason: "corrupt" | "schema_mismatch" | "version_mismatch";
    };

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
      return { ok: false, reason: "corrupt" };
    }
  } catch {
    return { ok: false, reason: "corrupt" };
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
  } catch {
    return { ok: false, reason: "corrupt" };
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
  } catch {
    return { ok: false, reason: "corrupt" };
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
  } catch {
    return { ok: false, reason: "corrupt" };
  }

  if (
    schemaVersion !== expectedSchemaVersion ||
    safetyRulesVersion !== expectedSafetyRulesVersion
  ) {
    return { ok: false, reason: "version_mismatch" };
  }

  try {
    const counts = db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM memories) AS m_count, (SELECT COUNT(*) FROM memories_fts) AS f_count",
      )
      .get() as { m_count?: unknown; f_count?: unknown } | undefined;
    if (
      typeof counts?.m_count !== "number" ||
      typeof counts?.f_count !== "number" ||
      counts.m_count !== counts.f_count
    ) {
      return { ok: false, reason: "corrupt" };
    }
  } catch {
    return { ok: false, reason: "corrupt" };
  }

  if (options.checkFtsIntegrity) {
    try {
      db.exec(
        "INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')",
      );
    } catch {
      return { ok: false, reason: "corrupt" };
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
