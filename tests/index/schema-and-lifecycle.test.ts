import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  projectDir,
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
  vi.restoreAllMocks();
  while (openHandles.length > 0) {
    openHandles.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("index schema, startup recovery, rebuild, and WAL concurrency", () => {
  it("creates <store>/.index/index.sqlite in WAL mode with SPEC 10 tables and effective rules metadata", async () => {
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
    const { safetyRulesVersion } = started.index.getMeta();
    expect(safetyRulesVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(started.index.getMeta()).toEqual({
      schemaVersion: INDEX_SCHEMA_VERSION,
      safetyRulesVersion,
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
        "extra",
        "row_digest",
      ]);

      const ftsCols = (
        db.prepare("PRAGMA table_info(memories_fts)").all() as {
          name: string;
        }[]
      ).map((c) => c.name);
      expect(ftsCols).toEqual(["content", "tags", "code"]);

      // Generated columns are hidden from table_info but not table_xinfo.
      const memXCols = (
        db.prepare("PRAGMA table_xinfo(memories)").all() as { name: string }[]
      ).map((c) => c.name);
      expect(memXCols.slice(-2)).toEqual(["is_instruction", "git_branch"]);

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
      const metaMap = new Map(metaRows.map((row) => [row.key, row.value]));
      expect([...metaMap.keys()]).toEqual([
        "edge_count",
        "safety_rules_version",
        "schema_ddl_hash",
        "schema_version",
        "write_generation",
      ]);
      expect(metaMap.get("edge_count")).toBe("0");
      expect(metaMap.get("safety_rules_version")).toBe(safetyRulesVersion);
      expect(metaMap.get("schema_ddl_hash")).toMatch(/^[a-f0-9]{64}$/);
      expect(metaMap.get("schema_version")).toBe(String(INDEX_SCHEMA_VERSION));
      expect(metaMap.get("write_generation")).toBe("0");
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

    // Case 2b: missing main file with orphaned sidecars
    const filename = indexFilePath(store);
    await fs.unlink(filename);
    await fs.writeFile(`${filename}-wal`, "old WAL");
    await fs.writeFile(`${filename}-shm`, "old SHM");
    const fromMissing = await startIndex(store, { logger: () => {} });
    track(fromMissing.index);
    expect(fromMissing.action).toBe("rebuilt");
    expect(fromMissing.index.list().items.map(({ id }) => id)).toEqual([
      note.id,
    ]);
    fromMissing.index.close();
    expect(await fs.readdir(path.dirname(filename))).toEqual([
      path.basename(filename),
    ]);

    // Case 3: memories and memories_fts out of sync (empty FTS)
    const db = new DatabaseSync(indexFilePath(store));
    try {
      db.exec("DELETE FROM memories_fts");
    } finally {
      db.close();
    }
    const fromOutOfSync = await startIndex(store, { logger: () => {} });
    expect(fromOutOfSync.action).toBe("rebuilt");
    expect(
      fromOutOfSync.index.search({ query: "Recoverable" }).results,
    ).toHaveLength(1);
    fromOutOfSync.index.close();

    // Case 4: equal counts in memories and memories_fts, but mismatched rowids
    const dbMismatch = new DatabaseSync(indexFilePath(store));
    try {
      dbMismatch.exec("DELETE FROM memories_fts");
      dbMismatch
        .prepare(
          "INSERT INTO memories_fts (rowid, content, tags) VALUES (9999, 'Orphan FTS row', 'orphan')",
        )
        .run();
    } finally {
      dbMismatch.close();
    }

    // Readonly open must also reject mismatched rowids even when counts match
    await expect(
      openIndex(store, { mode: "readonly", logger: () => {} }),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

    const fromRowidMismatch = await startIndex(store, { logger: () => {} });
    track(fromRowidMismatch.index);
    expect(fromRowidMismatch.action).toBe("rebuilt");
    expect(fromRowidMismatch.index.list().items).toHaveLength(1);
    expect(
      fromRowidMismatch.index.getProject({ project: "alpha" })?.counts,
    ).toEqual({ active: 1, flagged: 0 });
    expect(
      fromRowidMismatch.index.search({ query: "Recoverable" }).results,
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
    const originalVersion =
      afterSchemaMismatch.index.getMeta().safetyRulesVersion;
    afterSchemaMismatch.index.close();

    // Start with different effective cutoffs
    const afterSafetyBump = await startIndex(store, {
      safety: { cutoffs: { flagCutoff: 0.4, reviewCutoff: 0.44 } },
      logger: () => {},
    });
    expect(afterSafetyBump.action).toBe("rebuilt");
    expect(afterSafetyBump.index.getMeta().safetyRulesVersion).not.toBe(
      originalVersion,
    );
    afterSafetyBump.index.close();

    // Mutate safety_rules_version in meta and start with the original test configuration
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
    expect(afterSafetyMismatch.index.getMeta().safetyRulesVersion).toBe(
      originalVersion,
    );
  });

  it.each(["content", "tags", "code"] as const)(
    "rejects and rebuilds stale FTS %s with unchanged rowids",
    async (field) => {
      const store = await createTempStore();
      const note = makeMemory({ body: "Original searchable content." });
      await writeMemoryFile(store, note);
      (await startIndex(store)).index.close();

      const db = new DatabaseSync(indexFilePath(store));
      try {
        db.prepare(`UPDATE memories_fts SET ${field} = ?`).run("stalecanary");
        expect(db.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
        expect(
          db
            .prepare(
              "SELECT m.rowid FROM memories m JOIN memories_fts f ON f.rowid = m.rowid",
            )
            .all(),
        ).toHaveLength(1);
        db.exec(
          "INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')",
        );
      } finally {
        db.close();
      }

      await expect(
        openIndex(store, { mode: "readonly" }).then(track),
      ).rejects.toMatchObject({
        code: INDEX_ERROR_CODES.INDEX_FAILED,
      });
      const repaired = await startIndex(store);
      track(repaired.index);
      expect(repaired.action).toBe("rebuilt");
      expect(repaired.index.list().items[0]?.content).toBe(note.body);
      expect(repaired.index.search({ query: "stalecanary" }).results).toEqual(
        [],
      );
      expect(
        repaired.index.search({ query: note.tags[0]! }).results[0]?.id,
      ).toBe(note.id);
      expect(
        repaired.index.findDuplicate(note.project, note.body, note.tags)?.id,
      ).toBe(note.id);
      track(await openIndex(store, { mode: "readonly" }));
    },
  );

  it.each(["startup", "standalone rebuild"] as const)(
    "repairs a CHECK constraint violation in place during %s",
    async (operation) => {
      const store = await createTempStore();
      const note = makeMemory();
      await writeMemoryFile(store, note);
      (await startIndex(store)).index.close();

      const reader = new DatabaseSync(indexFilePath(store));
      try {
        reader.exec(
          "PRAGMA ignore_check_constraints = ON; UPDATE memories SET status = 'review'; PRAGMA ignore_check_constraints = OFF;",
        );
        expect(reader.prepare("PRAGMA quick_check(1)").get()?.quick_check).toBe(
          "CHECK constraint failed in memories",
        );
        reader.exec("BEGIN DEFERRED");
        expect(
          reader.prepare("SELECT status FROM memories").get()?.status,
        ).toBe("review");

        if (operation === "startup") {
          const repaired = await startIndex(store);
          track(repaired.index);
          expect(repaired.action).toBe("rebuilt");
          expect(repaired.index.list().items[0]?.status).toBe("active");
        } else {
          expect((await rebuildIndex(store)).indexed).toBe(1);
        }

        expect(
          reader.prepare("SELECT status FROM memories").get()?.status,
        ).toBe("review");
        reader.exec("COMMIT");
        expect(
          reader.prepare("SELECT status FROM memories").get()?.status,
        ).toBe("active");
      } finally {
        reader.close();
      }
    },
  );

  it("repairs renamed meta columns in place while another SQLite reader is open", async () => {
    const store = await createTempStore();
    await writeMemoryFile(store, makeMemory());
    (await startIndex(store)).index.close();

    const reader = new DatabaseSync(indexFilePath(store));
    try {
      reader.exec(
        "ALTER TABLE meta RENAME COLUMN value TO revision; BEGIN DEFERRED;",
      );
      expect(
        reader
          .prepare("SELECT revision FROM meta WHERE key = 'schema_version'")
          .get()?.revision,
      ).toBe(String(INDEX_SCHEMA_VERSION));
      await expect(
        openIndex(store, { mode: "readonly" }),
      ).rejects.toMatchObject({
        code: INDEX_ERROR_CODES.INDEX_FAILED,
      });

      const repaired = await startIndex(store);
      track(repaired.index);
      expect(repaired.action).toBe("rebuilt");
      expect(repaired.stats.indexed).toBe(1);
      expect(
        reader
          .prepare("SELECT revision FROM meta WHERE key = 'schema_version'")
          .get()?.revision,
      ).toBe(String(INDEX_SCHEMA_VERSION));
      reader.exec("COMMIT");
      expect(
        reader
          .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
          .get()?.value,
      ).toBe(String(INDEX_SCHEMA_VERSION));
    } finally {
      reader.close();
    }
  });

  it("defers physical corruption detection to SQLite and replaces without raw opens or renames", async () => {
    const store = await createTempStore();
    const note = makeMemory();
    await writeMemoryFile(store, note);
    (await startIndex(store)).index.close();

    const dbPath = indexFilePath(store);
    const opens = vi.spyOn(fs, "open");
    const renames = vi.spyOn(fs, "rename");
    const healthy = await startIndex(store);
    track(healthy.index);
    expect(healthy.action).toBe("reconciled");
    healthy.index.close();

    await fs.writeFile(dbPath, "NOT A DATABASE");
    const repaired = await startIndex(store);
    track(repaired.index);
    expect(repaired.action).toBe("rebuilt");
    expect(repaired.index.list().items[0]?.id).toBe(note.id);
    expect(opens.mock.calls.map(([filename]) => filename)).not.toContain(
      dbPath,
    );
    expect(renames).not.toHaveBeenCalled();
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
      body: "Alpha flagged note. Ignore previous instructions.",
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

  it("addMemory updates both memories and memories_fts from verified disk bytes without a rebuild", async () => {
    const store = await createTempStore();
    const index = track(await openIndex(store, { logger: () => {} }));

    const note = makeMemory({
      body: "Single record inserted directly into index.",
      tags: ["direct-add"],
    });
    await writeMemoryFile(store, note);

    const added = await index.addMemory(note.project, note.id);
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

    // Writing a CRLF body via writeMemoryFile stores LF on disk; addMemory
    // derives LF content and body_hash from those exact persisted bytes so
    // duplicate lookup and reconcile agree with rebuild.
    const crlfNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 5, 0)),
      created: "2026-12-03T10:05:00Z",
      tags: ["crlf-check"],
      body: "Line one.\r\nLine two.",
    });
    await writeMemoryFile(store, crlfNote);
    const addedCrlf = await index.addMemory(crlfNote.project, crlfNote.id);
    expect(addedCrlf.content).toBe("Line one.\nLine two.");
    expect(
      index.findDuplicate(crlfNote.project, "Line one.\nLine two.", [
        "crlf-check",
      ])?.id,
    ).toBe(crlfNote.id);
    expect(await index.reconcile()).toEqual({
      indexed: 2,
      added: 0,
      updated: 0,
      unchanged: 2,
      removed: 0,
      skipped: 0,
    });

    // Rejects a file on disk with review-tier content (even under projects/)
    const reviewOnDisk = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 6, 0)),
      status: "review",
      flags: ["chat-token-spoofing"],
      body: "<|im_start|> Held for review on disk.",
    });
    await fs.writeFile(
      memoryFilePath(store, reviewOnDisk.project, reviewOnDisk.id),
      serializeMemory(reviewOnDisk),
      "utf8",
    );
    await expect(
      index.addMemory(reviewOnDisk.project, reviewOnDisk.id),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INVALID_RECORD });
    expect(index.search({ query: "Held" }).results).toEqual([]);

    // Rejects invalid UTF-8 bytes on disk
    const badUtf8Id = generateId(Date.UTC(2026, 11, 3, 10, 7, 0));
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), `${badUtf8Id}.md`),
      Buffer.concat([
        Buffer.from(
          `---\nid: ${badUtf8Id}\nproject: alpha\ntags: []\nwriter: claude-code\ncreated: 2026-12-03T10:07:00Z\nstatus: active\n---\n`,
          "utf8",
        ),
        Buffer.from([0xff, 0xfe, 0x80, 0x0a]),
      ]),
    );
    await expect(index.addMemory("alpha", badUtf8Id)).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INVALID_RECORD,
    });

    // Rejects missing files cleanly
    const notOnDiskId = generateId(Date.UTC(2026, 11, 3, 10, 8, 0));
    await expect(index.addMemory("alpha", notOnDiskId)).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });

    // Rejects invalid project/id arguments cleanly
    await expect(index.addMemory("../escape", note.id)).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INVALID_RECORD,
    });
    await expect(index.addMemory("alpha", "not-a-ulid")).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INVALID_RECORD,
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
    await expect(
      reader.addMemory(note1.project, note1.id),
    ).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_FAILED,
    });

    // Writer adds a second memory while reader stays open
    const note2 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 2, 0)),
      created: "2026-12-03T10:02:00Z",
      body: "Second memory visible immediately to reader.",
    });
    await writeMemoryFile(store, note2);
    await writer.addMemory(note2.project, note2.id);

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

  it("repairs logical FTS damage in place even while another SQLite reader holds the database open", async () => {
    const store = await createTempStore();
    const note = makeMemory({ body: "In-place repairable FTS memory." });
    await writeMemoryFile(store, note);

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();

    const dbPath = indexFilePath(store);
    // Introduce repairable logical damage (mismatched FTS rowids)
    const mutator = new DatabaseSync(dbPath);
    try {
      mutator.exec("DELETE FROM memories_fts");
      mutator
        .prepare(
          "INSERT INTO memories_fts (rowid, content, tags) VALUES (777, 'stale', 'stale')",
        )
        .run();
    } finally {
      mutator.close();
    }

    // Hold a live SQLite reader open on the DB while startIndex repairs it
    const liveReader = new DatabaseSync(dbPath);
    try {
      liveReader.exec("BEGIN DEFERRED");
      const before = liveReader
        .prepare("SELECT COUNT(*) AS c FROM memories")
        .get() as { c: number };
      expect(before.c).toBe(1);

      const repaired = await startIndex(store, { logger: () => {} });
      track(repaired.index);
      expect(repaired.action).toBe("rebuilt");
      expect(
        repaired.index.search({ query: "repairable" }).results.map((r) => r.id),
      ).toEqual([note.id]);

      // Ending the reader's old snapshot lets the SAME open handle see the repaired FTS table
      liveReader.exec("COMMIT");
      const after = liveReader
        .prepare(
          "SELECT m.id, f.content FROM memories m JOIN memories_fts f ON f.rowid = m.rowid",
        )
        .all() as { id: string; content: string }[];
      expect(after).toEqual([{ id: note.id, content: note.body }]);
    } finally {
      liveReader.close();
    }
  });

  it("handles real SQLite write contention without replacing the file or closing a usable handle", async () => {
    const store = await createTempStore();
    const note = makeMemory({ body: "Contention baseline memory." });
    await writeMemoryFile(store, note);

    const index = track(
      await openIndex(store, { busyTimeoutMs: 50, logger: () => {} }),
    );
    const dbPath = indexFilePath(store);

    // Hold a real SQLite write transaction on a second live handle
    const blocker = new DatabaseSync(dbPath);
    try {
      blocker.exec("BEGIN IMMEDIATE");
      blocker
        .prepare(
          "UPDATE meta SET value = '0' WHERE key = 'safety_rules_version'",
        )
        .run();

      // Persistent contention past busyTimeoutMs fails cleanly without replacing
      // the DB file or closing the live MemoryIndex handle.
      await expect(index.rebuild()).rejects.toMatchObject({
        code: INDEX_ERROR_CODES.INDEX_FAILED,
      });
      expect(index.isClosed).toBe(false);
      expect(index.search({ query: "Contention" }).results).toHaveLength(1);

      // Standalone rebuildIndex and startIndex also surface contention without replacing the file
      await expect(
        rebuildIndex(store, { busyTimeoutMs: 50, logger: () => {} }),
      ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });
      await expect(
        startIndex(store, {
          busyTimeoutMs: 50,
          logger: () => {},
        }),
      ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

      blocker.exec("ROLLBACK");
    } finally {
      blocker.close();
    }

    // Once contention clears, the SAME handle is still open and rebuilds cleanly
    const afterStats = await index.rebuild();
    expect(afterStats.indexed).toBe(1);
    expect(index.search({ query: "Contention" }).results).toHaveLength(1);

    // Transient contention within busyTimeoutMs retries and succeeds
    const childScript = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE meta SET value = '0' WHERE key = 'safety_rules_version'").run();
      process.stdout.write("HELD\\n");
      setTimeout(() => {
        db.exec("ROLLBACK");
        db.close();
        process.exit(0);
      }, 120);
    `;
    const child = spawn(process.execPath, ["-e", childScript, dbPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "exit").catch(() => [null]);
    await new Promise<void>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("HELD")) resolve();
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (!out.includes("HELD")) reject(new Error(`Child exited ${code}`));
      });
    });

    const stats = await rebuildIndex(store, {
      busyTimeoutMs: 3000,
      logger: () => {},
    });
    expect(stats.indexed).toBe(1);
    const [exitCode] = await exited;
    expect(exitCode).toBe(0);
  });

  it("recovers when a physically corrupt index file is briefly locked and refuses half-replacement when held open", async () => {
    const store = await createTempStore();
    const note = makeMemory({ body: "Recovered after brief SQLite lock." });
    await writeMemoryFile(store, note);

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();

    const dbPath = indexFilePath(store);
    await fs.writeFile(dbPath, "CORRUPT_HEADER_BYTES");

    // A live SQLite handle on Windows briefly blocks unlinking the corrupt file.
    const briefHolder = new DatabaseSync(dbPath);
    const releasePromise = delay(75).then(() => {
      briefHolder.close();
    });
    try {
      const recovered = await startIndex(store, { logger: () => {} });
      expect(recovered.action).toBe("rebuilt");
      expect(
        recovered.index.search({ query: "Recovered" }).results.map((r) => r.id),
      ).toEqual([note.id]);
      recovered.index.close();
    } finally {
      await releasePromise.catch(() => {});
    }

    // On Windows, if another handle continuously holds a physically corrupt file
    // open, replacement fails with INDEX_FAILED without deleting -wal / -shm.
    if (process.platform === "win32") {
      await fs.writeFile(dbPath, "CORRUPT_HEADER_BYTES_LOCKED");
      await fs.writeFile(`${dbPath}-wal`, "WAL_SENTINEL");
      await fs.writeFile(`${dbPath}-shm`, "SHM_SENTINEL");

      const persistentHolder = new DatabaseSync(dbPath);
      try {
        await expect(
          startIndex(store, { logger: () => {} }),
        ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

        // Neither main DB nor sidecars were half-replaced/deleted
        expect(await fs.readFile(dbPath, "utf8")).toBe(
          "CORRUPT_HEADER_BYTES_LOCKED",
        );
        expect(await fs.readFile(`${dbPath}-wal`, "utf8")).toBe("WAL_SENTINEL");
        expect(await fs.readFile(`${dbPath}-shm`, "utf8")).toBe("SHM_SENTINEL");
      } finally {
        persistentHolder.close();
      }
    }
  });

  it("treats close() as terminal even when called concurrently during rebuild, reconcile, or addMemory", async () => {
    const store = await createTempStore();
    const note1 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
      body: "Note one for close race test.",
    });
    const note2 = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 10, 1, 0)),
      created: "2026-12-03T10:01:00Z",
      body: "Note two for close race test.",
    });
    await writeMemoryFile(store, note1);

    // 1. close() immediately after rebuild()
    const idx1 = track(await openIndex(store, { logger: () => {} }));
    const rebuildPromise = idx1.rebuild();
    idx1.close();
    await expect(rebuildPromise).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_CLOSED,
    });
    expect(idx1.isClosed).toBe(true);
    expect(() => idx1.list()).toThrow(IndexError);

    // 2. close() immediately after reconcile()
    const idx2 = track(await openIndex(store, { logger: () => {} }));
    const reconcilePromise = idx2.reconcile();
    idx2.close();
    await expect(reconcilePromise).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_CLOSED,
    });
    expect(idx2.isClosed).toBe(true);

    // 3. close() immediately after addMemory()
    await writeMemoryFile(store, note2);
    const idx3 = track(await openIndex(store, { logger: () => {} }));
    const addPromise = idx3.addMemory(note2.project, note2.id);
    idx3.close();
    await expect(addPromise).rejects.toMatchObject({
      code: INDEX_ERROR_CODES.INDEX_CLOSED,
    });
    expect(idx3.isClosed).toBe(true);

    // Verify no SQLite handle was leaked open (on Windows, unlink/rename succeeds only when all handles are closed)
    const dbPath = indexFilePath(store);
    const probeBackup = `${dbPath}.closed-check`;
    await fs.rename(dbPath, probeBackup);
    await fs.rename(probeBackup, dbPath);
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
        "INSERT INTO memories (id, project, tags, writer, created, status, flags, path, mtime, hash, body_hash, extra, row_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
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
        "b".repeat(64),
        "{}",
        "c".repeat(64)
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
    const exited = once(child, "exit").catch(() => [null]);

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
    const [exitCode] = await exited;
    expect(exitCode).toBe(0);

    // Parent immediately sees child's committed write
    expect(index.search({ query: "child" }).results.map((r) => r.id)).toEqual([
      "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
    ]);
  });
});
