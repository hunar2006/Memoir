import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  INDEX_ERROR_CODES,
  INDEX_SCHEMA_VERSION,
  IndexError,
  indexFilePath,
  openIndex,
  rebuildIndex,
  startIndex,
  type MemoryIndex,
} from "../../src/index/index.js";
import {
  generateId,
  memoryFilePath,
  serializeMemory,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";

const tempDirs: string[] = [];
const openHandles: MemoryIndex[] = [];

async function createTempStore(prefix = "memoir-idx-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function track<T extends MemoryIndex>(index: T): T {
  openHandles.push(index);
  return index;
}

function makeMemory(overrides: Partial<MemoryFile> = {}): MemoryFile {
  return {
    id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
    project: "alpha",
    tags: ["preference", "tooling"],
    writer: "claude-code",
    created: "2026-12-03T10:00:00Z",
    status: "active",
    body: "Prefers pnpm over npm in every repo.",
    ...overrides,
  };
}

afterEach(async () => {
  while (openHandles.length > 0) {
    openHandles.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("index schema, startup recovery, rebuild, and WAL concurrency", () => {
  it("creates <store>/.index/index.sqlite in WAL mode with SPEC 10 tables and Phase 1 meta", async () => {
    const store = await createTempStore();
    const note = makeMemory();
    await writeMemoryFile(store, note);

    const logs: string[] = [];
    const started = await startIndex(store, { logger: (l) => logs.push(l) });
    track(started.index);

    expect(started.action).toBe("rebuilt");
    expect(started.stats).toEqual({
      indexed: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      removed: 0,
      skipped: 0,
    });
    expect(logs).toEqual([]);
    expect(started.index.getMeta()).toEqual({
      schemaVersion: INDEX_SCHEMA_VERSION,
      safetyRulesVersion: 0,
    });

    const dbPath = indexFilePath(store);
    const stat = await fs.stat(dbPath);
    expect(stat.isFile()).toBe(true);

    started.index.close();

    const db = new DatabaseSync(dbPath);
    try {
      const jm = db.prepare("PRAGMA journal_mode").get() as {
        journal_mode: string;
      };
      expect(jm.journal_mode.toLowerCase()).toBe("wal");

      const memCols = (
        db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]
      ).map((c) => c.name);
      expect(memCols).toEqual([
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
      ]);

      const ftsCols = (
        db.prepare("PRAGMA table_info(memories_fts)").all() as {
          name: string;
        }[]
      ).map((c) => c.name);
      expect(ftsCols).toEqual(["content", "tags"]);

      const ftsMaster = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'",
        )
        .get() as { sql: string };
      expect(ftsMaster.sql.toLowerCase()).toContain("fts5");
      expect(ftsMaster.sql.toLowerCase()).toContain("unicode61");

      const metaRows = db
        .prepare("SELECT key, value FROM meta ORDER BY key ASC")
        .all() as { key: string; value: string }[];
      expect(metaRows).toEqual([
        { key: "safety_rules_version", value: "0" },
        { key: "schema_version", value: String(INDEX_SCHEMA_VERSION) },
      ]);
    } finally {
      db.close();
    }
  });

  it("handles an empty store without a projects directory", async () => {
    const store = await createTempStore();
    const started = await startIndex(store, { logger: () => {} });
    track(started.index);

    expect(started.action).toBe("rebuilt");
    expect(started.stats.indexed).toBe(0);
    expect(started.index.list().items).toEqual([]);
    expect(started.index.listProjects()).toEqual([]);
    expect(started.index.search({ query: "anything" })).toEqual({
      results: [],
      truncated: false,
    });
  });

  it("reconciles on subsequent start when index is healthy", async () => {
    const store = await createTempStore();
    const note = makeMemory();
    await writeMemoryFile(store, note);

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();
    expect(first.action).toBe("rebuilt");

    const second = await startIndex(store, { logger: () => {} });
    track(second.index);
    expect(second.action).toBe("reconciled");
    expect(second.stats).toEqual({
      indexed: 1,
      added: 0,
      updated: 0,
      unchanged: 1,
      removed: 0,
      skipped: 0,
    });
  });

  it("rebuilds automatically when index file is corrupt, truncated, or has corrupted FTS5 tables", async () => {
    const store = await createTempStore();
    const note = makeMemory({ body: "Recoverable memory text." });
    await writeMemoryFile(store, note);

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();

    // Case 1: garbage bytes in index.sqlite
    await fs.writeFile(indexFilePath(store), "NOT A SQLITE DATABASE AT ALL!");
    const fromGarbage = await startIndex(store, { logger: () => {} });
    expect(fromGarbage.action).toBe("rebuilt");
    expect(
      fromGarbage.index.search({ query: "Recoverable" }).results,
    ).toHaveLength(1);
    fromGarbage.index.close();

    // Case 2: truncated 0-byte file
    await fs.writeFile(indexFilePath(store), Buffer.alloc(0));
    const fromEmpty = await startIndex(store, { logger: () => {} });
    expect(fromEmpty.action).toBe("rebuilt");
    expect(fromEmpty.index.list().items).toHaveLength(1);
    fromEmpty.index.close();

    // Case 3: memories and memories_fts out of sync
    const db = new DatabaseSync(indexFilePath(store));
    try {
      db.exec("DELETE FROM memories_fts");
    } finally {
      db.close();
    }
    const fromOutOfSync = await startIndex(store, { logger: () => {} });
    track(fromOutOfSync.index);
    expect(fromOutOfSync.action).toBe("rebuilt");
    expect(
      fromOutOfSync.index.search({ query: "Recoverable" }).results,
    ).toHaveLength(1);
  });

  it("rebuilds automatically when schema version or safety rules version differs", async () => {
    const store = await createTempStore();
    const note = makeMemory({ body: "Version test note." });
    await writeMemoryFile(store, note);

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();

    // Mutate schema_version in meta
    const db1 = new DatabaseSync(indexFilePath(store));
    try {
      db1
        .prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'")
        .run();
    } finally {
      db1.close();
    }

    const afterSchemaMismatch = await startIndex(store, { logger: () => {} });
    expect(afterSchemaMismatch.action).toBe("rebuilt");
    expect(afterSchemaMismatch.index.getMeta().schemaVersion).toBe(
      INDEX_SCHEMA_VERSION,
    );
    afterSchemaMismatch.index.close();

    // Start with a bumped safetyRulesVersion
    const afterSafetyBump = await startIndex(store, {
      safetyRulesVersion: 2,
      logger: () => {},
    });
    expect(afterSafetyBump.action).toBe("rebuilt");
    expect(afterSafetyBump.index.getMeta().safetyRulesVersion).toBe(2);
    afterSafetyBump.index.close();

    // Mutate safety_rules_version in meta and start with default (0)
    const db2 = new DatabaseSync(indexFilePath(store));
    try {
      db2
        .prepare(
          "UPDATE meta SET value = '7' WHERE key = 'safety_rules_version'",
        )
        .run();
    } finally {
      db2.close();
    }
    const afterSafetyMismatch = await startIndex(store, { logger: () => {} });
    track(afterSafetyMismatch.index);
    expect(afterSafetyMismatch.action).toBe("rebuilt");
    expect(afterSafetyMismatch.index.getMeta().safetyRulesVersion).toBe(0);
  });

  it("exposes INDEX_FAILED when rebuild cannot succeed", async () => {
    // Missing store directory
    const nonexistent = path.join(os.tmpdir(), `memoir-missing-${Date.now()}`);
    await expect(startIndex(nonexistent, { logger: () => {} })).rejects.toThrow(
      IndexError,
    );
    try {
      await startIndex(nonexistent, { logger: () => {} });
    } catch (err) {
      expect(err).toBeInstanceOf(IndexError);
      expect((err as IndexError).code).toBe(INDEX_ERROR_CODES.INDEX_FAILED);
    }

    // .index is a file instead of a directory
    const store1 = await createTempStore();
    await fs.writeFile(path.join(store1, ".index"), "not-a-dir");
    await expect(
      startIndex(store1, { logger: () => {} }),
    ).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });

    // .index/index.sqlite is a directory instead of a file
    const store2 = await createTempStore();
    await fs.mkdir(indexFilePath(store2), { recursive: true });
    await expect(
      rebuildIndex(store2, { logger: () => {} }),
    ).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });
  });

  it("supports forced rebuild via index.rebuild() and standalone rebuildIndex()", async () => {
    const store = await createTempStore();
    const note1 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
      body: "First note for forced rebuild.",
    });
    const note2 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 1, 0)),
      created: "2026-12-03T10:01:00Z",
      body: "Second note added on disk.",
    });
    await writeMemoryFile(store, note1);

    const index = track(await openIndex(store, { logger: () => {} }));
    expect(index.list().items).toHaveLength(1);

    await writeMemoryFile(store, note2);
    const rebuildStats = await index.rebuild();
    expect(rebuildStats.indexed).toBe(2);
    expect(index.list().items).toHaveLength(2);
    index.close();

    const cliStats = await rebuildIndex(store, { logger: () => {} });
    expect(cliStats.indexed).toBe(2);
  });

  it("rebuilding twice from the same files produces identical rows", async () => {
    const store = await createTempStore();
    const n1 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 9, 0, 0)),
      project: "beta",
      tags: ["z-tag", "a-tag"],
      created: "2026-12-03T09:00:00Z",
      body: "Beta note body.",
    });
    const n2 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 9, 1, 0)),
      project: "alpha",
      tags: ["one"],
      created: "2026-12-03T09:01:00Z",
      status: "flagged",
      flags: ["approval-bypass"],
      body: "Alpha flagged note.",
    });
    await writeMemoryFile(store, n1);
    await writeMemoryFile(store, n2);

    const readAllRows = () => {
      const db = new DatabaseSync(indexFilePath(store));
      try {
        const memories = db
          .prepare("SELECT rowid, * FROM memories ORDER BY id ASC")
          .all();
        const fts = db
          .prepare(
            "SELECT rowid, content, tags FROM memories_fts ORDER BY rowid ASC",
          )
          .all();
        return { memories, fts };
      } finally {
        db.close();
      }
    };

    await rebuildIndex(store, { logger: () => {} });
    const firstSnapshot = readAllRows();

    await rebuildIndex(store, { logger: () => {} });
    const secondSnapshot = readAllRows();

    expect(secondSnapshot).toEqual(firstSnapshot);
  });

  it("addMemory updates both memories and memories_fts without a rebuild", async () => {
    const store = await createTempStore();
    const index = track(await openIndex(store, { logger: () => {} }));

    const note = makeMemory({
      body: "Single record inserted directly into index.",
      tags: ["direct-add"],
    });
    await writeMemoryFile(store, note);

    const added = await index.addMemory(note);
    expect(added).toEqual({
      id: note.id,
      project: note.project,
      tags: ["direct-add"],
      writer: note.writer,
      created: note.created,
      status: "active",
      flags: [],
      content: note.body,
    });

    // Immediately searchable via FTS5 and listable
    expect(
      index.search({ query: "directly" }).results.map((r) => r.id),
    ).toEqual([note.id]);
    expect(
      index.search({ query: "direct-add" }).results.map((r) => r.id),
    ).toEqual([note.id]);

    // Subsequent reconcile sees matching mtime + hash and leaves it unchanged
    const reconcileStats = await index.reconcile();
    expect(reconcileStats).toEqual({
      indexed: 1,
      added: 0,
      updated: 0,
      unchanged: 1,
      removed: 0,
      skipped: 0,
    });

    // Supports explicit rawBytes + mtime without touching disk
    const note2 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 5, 0)),
      created: "2026-12-03T10:05:00Z",
      body: "Added with explicit bytes.",
    });
    const serialized = Buffer.from(serializeMemory(note2), "utf8");
    await index.addMemory(note2, { rawBytes: serialized, mtime: 1234567890 });
    expect(index.search({ query: "explicit" }).results).toHaveLength(1);

    // Rejects review status and missing files cleanly
    await expect(
      index.addMemory(makeMemory({ status: "review", flags: ["hold"] })),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INVALID_RECORD });

    const notOnDisk = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 6, 0)),
    });
    await expect(index.addMemory(notOnDisk)).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });
  });

  it("allows concurrent WAL reads while another handle writes or rebuilds in place", async () => {
    const store = await createTempStore();
    const note1 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
      body: "Initial shared WAL memory.",
    });
    await writeMemoryFile(store, note1);

    const writer = track(await openIndex(store, { logger: () => {} }));
    const reader = track(
      await openIndex(store, { mode: "readonly", logger: () => {} }),
    );

    expect(reader.isReadOnly).toBe(true);
    expect(reader.search({ query: "Initial" }).results).toHaveLength(1);

    // Read-only handle refuses modifying calls
    await expect(reader.reconcile()).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });
    await expect(reader.rebuild()).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });
    await expect(reader.addMemory(note1)).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });

    // Writer adds a second memory while reader stays open
    const note2 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 2, 0)),
      created: "2026-12-03T10:02:00Z",
      body: "Second memory visible immediately to reader.",
    });
    await writeMemoryFile(store, note2);
    await writer.addMemory(note2);

    expect(reader.search({ query: "immediately" }).results).toHaveLength(1);

    // In-place rebuild keeps the same DB inode so reader still sees updates
    const note3 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 3, 0)),
      created: "2026-12-03T10:03:00Z",
      body: "Third memory after in-place rebuild.",
    });
    await writeMemoryFile(store, note3);
    await writer.rebuild();

    expect(reader.list().items).toHaveLength(3);
    expect(reader.search({ query: "in-place" }).results).toHaveLength(1);

    // Verify closed handle throws INDEX_CLOSED and close() is idempotent
    reader.close();
    reader.close();
    expect(reader.isClosed).toBe(true);
    expect(() => reader.list()).toThrow(IndexError);
    try {
      reader.list();
    } catch (err) {
      expect((err as IndexError).code).toBe(INDEX_ERROR_CODES.INDEX_CLOSED);
    }

    // Also verify missing file path for readonly fails without creating an empty file
    const emptyStore = await createTempStore();
    await expect(
      openIndex(emptyStore, { mode: "readonly", logger: () => {} }),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });
    await expect(fs.lstat(indexFilePath(emptyStore))).rejects.toThrow();
    expect(memoryFilePath(store, note1.project, note1.id)).toContain(note1.id);
  });

  it("recovers when a corrupt index file is briefly locked on Windows/POSIX", async () => {
    const store = await createTempStore();
    const note = makeMemory({ body: "Recovered after brief file lock." });
    await writeMemoryFile(store, note);

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();

    const dbPath = indexFilePath(store);
    await fs.writeFile(dbPath, "CORRUPT_HEADER_BYTES");

    // Hold an open handle briefly while startIndex attempts recovery
    const lockHandle = await fs.open(dbPath, "r");
    let releasePromise: Promise<void> | undefined;
    try {
      releasePromise = delay(75).then(() => lockHandle.close());
      const recovered = await startIndex(store, { logger: () => {} });
      track(recovered.index);
      expect(recovered.action).toBe("rebuilt");
      expect(
        recovered.index.search({ query: "Recovered" }).results.map((r) => r.id),
      ).toEqual([note.id]);
    } finally {
      if (releasePromise) {
        await releasePromise.catch(() => {});
      } else {
        await lockHandle.close().catch(() => {});
      }
    }
  });

  it("supports multi-process WAL concurrent reads while another process holds a write transaction", async () => {
    const store = await createTempStore();
    const note1 = makeMemory({
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1A1",
      body: "Initial multi-process note.",
    });
    await writeMemoryFile(store, note1);

    const index = track(await openIndex(store, { logger: () => {} }));
    const dbPath = indexFilePath(store);

    const childScript = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("BEGIN IMMEDIATE");
      const res = db.prepare(
        "INSERT INTO memories (id, project, tags, writer, created, status, flags, path, mtime, hash, body_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
        "alpha",
        '["child"]',
        "cursor",
        "2026-12-03T10:05:00Z",
        "active",
        "[]",
        "projects/alpha/01JF8ZQ3M4N5P6R7S8T9V0W1B2.md",
        1000,
        "a".repeat(64),
        "b".repeat(64)
      );
      db.prepare("INSERT INTO memories_fts (rowid, content, tags) VALUES (?, ?, ?)")
        .run(res.lastInsertRowid, "Written by child process.", "child");
      process.stdout.write("LOCKED\\n");
      setTimeout(() => {
        db.exec("COMMIT");
        db.close();
        process.exit(0);
      }, 150);
    `;

    const child = spawn(process.execPath, ["-e", childScript, dbPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (stdout.includes("LOCKED")) {
          resolve();
        }
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!stdout.includes("LOCKED")) {
          reject(new Error(`Child exited early with code ${code}`));
        }
      });
    });

    // While child holds an active BEGIN IMMEDIATE transaction, parent reads succeed in WAL mode
    expect(index.search({ query: "Initial" }).results.map((r) => r.id)).toEqual(
      [note1.id],
    );
    expect(index.list().items.map((r) => r.id)).toEqual([note1.id]);
    expect(index.listProjects()).toEqual(["alpha"]);

    // Wait for child to commit and exit
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => resolve(code));
    });
    expect(exitCode).toBe(0);

    // Parent immediately sees child's committed write
    expect(index.search({ query: "child" }).results.map((r) => r.id)).toEqual([
      "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
    ]);
  });
});
