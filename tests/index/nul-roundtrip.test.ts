import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  INDEX_ERROR_CODES,
  indexFilePath,
  openIndex,
  sha256Text,
  startIndex,
  type MemoryIndex,
} from "../../src/index/index.js";
import { parseSqliteJsonStringArray } from "../../src/index/schema.js";
import {
  generateId,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";

const tempDirs: string[] = [];
const openHandles: MemoryIndex[] = [];

async function createTempStore(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-nul-idx-"));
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
    tags: ["synthetic"],
    writer: "field-notes",
    created: "2026-12-03T10:00:00Z",
    status: "active",
    body: "cedar\u0000split note",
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

// Each case takes ~20 ms on Linux; the 5 s timeouts were Windows runner I/O stalls (temp dirs, SQLite files), not slow code.
describe(
  "SQLite BLOB UTF-8 decoding for embedded U+0000 and leading U+FEFF",
  { timeout: 30_000 },
  () => {
    it("round-trips bodies containing U+0000 and leading U+FEFF through every read path without triggering a rebuild", async () => {
      const store = await createTempStore();
      const nulNote = makeMemory({
        id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
        created: "2026-12-03T10:00:00Z",
        body: "cedar\u0000split note",
      });
      const bomNulNote = makeMemory({
        id: generateId(Date.UTC(2026, 11, 3, 10, 1, 0)),
        created: "2026-12-03T10:01:00Z",
        body: "\uFEFFbirch\u0000after nul",
      });
      await writeMemoryFile(store, nulNote);
      await writeMemoryFile(store, bomNulNote);

      const assertEveryReadPath = (index: MemoryIndex) => {
        // search before and after U+0000
        expect(index.search({ query: "cedar" }).results[0]?.content).toBe(
          nulNote.body,
        );
        expect(index.search({ query: "split" }).results[0]?.content).toBe(
          nulNote.body,
        );
        expect(index.search({ query: "birch" }).results[0]?.content).toBe(
          bomNulNote.body,
        );

        // list
        const listed = index.list({ project: "alpha" }).items;
        expect(listed.map((item) => item.content)).toEqual([
          bomNulNote.body,
          nulNote.body,
        ]);

        // getProject
        const project = index.getProject({ project: "alpha" });
        expect(project?.memories.map((item) => item.content)).toEqual([
          bomNulNote.body,
          nulNote.body,
        ]);

        // findDuplicate
        expect(
          index.findDuplicate("alpha", nulNote.body, nulNote.tags)?.content,
        ).toBe(nulNote.body);
        expect(
          index.findDuplicate("alpha", bomNulNote.body, bomNulNote.tags)
            ?.content,
        ).toBe(bomNulNote.body);
        expect(index.findDuplicate("alpha", "cedar", nulNote.tags)).toBeNull();
      };

      const initial = await startIndex(store, { logger: () => {} });
      track(initial.index);
      expect(initial.action).toBe("rebuilt");
      assertEveryReadPath(initial.index);
      initial.index.close();

      // Reopening must reconcile cleanly without triggering a rebuild.
      const reopened = await startIndex(store, { logger: () => {} });
      track(reopened.index);
      expect(reopened.action).toBe("reconciled");
      expect(reopened.stats).toEqual({
        indexed: 2,
        added: 0,
        updated: 0,
        unchanged: 2,
        removed: 0,
        skipped: 0,
      });
      assertEveryReadPath(reopened.index);
      reopened.index.close();

      // Readonly open must also pass isDatabaseUsable and read full content.
      const readonly = track(
        await openIndex(store, { mode: "readonly", logger: () => {} }),
      );
      assertEveryReadPath(readonly);
      readonly.close();

      // Even with a forced body_hash collision on the prefix before U+0000,
      // findDuplicate must compare the full decoded content and reject the prefix.
      const forCollision = track(
        await openIndex(store, { mode: "readonly", logger: () => {} }),
      );
      const db = new DatabaseSync(indexFilePath(store));
      try {
        db.prepare("UPDATE memories SET body_hash = ? WHERE id = ?").run(
          sha256Text("cedar"),
          nulNote.id,
        );
      } finally {
        db.close();
      }
      expect(
        forCollision.findDuplicate("alpha", "cedar", nulNote.tags),
      ).toBeNull();
    });

    it("keeps the typeof(f.content) = 'text' integrity guard when FTS content is stored as a BLOB", async () => {
      const store = await createTempStore();
      const note = makeMemory({ body: "cedar\u0000split note" });
      await writeMemoryFile(store, note);

      const started = await startIndex(store, { logger: () => {} });
      started.index.close();

      // Overwrite memories_fts.content with the same UTF-8 bytes stored as SQLite BLOB.
      const db = new DatabaseSync(indexFilePath(store));
      try {
        db.prepare(
          "UPDATE memories_fts SET content = CAST(content AS BLOB)",
        ).run();
        const check = db
          .prepare("SELECT typeof(content) AS content_type FROM memories_fts")
          .get() as { content_type: string };
        expect(check.content_type).toBe("blob");
      } finally {
        db.close();
      }

      await expect(
        openIndex(store, { mode: "readonly", logger: () => {} }).then(track),
      ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

      const repaired = await startIndex(store, { logger: () => {} });
      track(repaired.index);
      expect(repaired.action).toBe("rebuilt");
      expect(repaired.index.list({ project: "alpha" }).items[0]?.content).toBe(
        note.body,
      );
    });

    const NUL_SUFFIX_CASES = [
      { suffixLabel: "NUL + invalid UTF-8 (00FF)", suffixHex: "00FF" },
      { suffixLabel: "NUL + ASCII suffix (0061)", suffixHex: "0061" },
    ] as const;

    const INTEGRITY_COLUMNS = [
      {
        column: "memories.body_hash",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET body_hash = CAST(CAST(body_hash AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db
            .prepare("SELECT typeof(body_hash) AS t FROM memories")
            .get() as { t: string };
        },
      },
      {
        column: "memories.hash",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET hash = CAST(CAST(hash AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db.prepare("SELECT typeof(hash) AS t FROM memories").get() as {
            t: string;
          };
        },
      },
      {
        column: "memories.tags",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET tags = CAST(X'5B2273796E746865746963225D${suffixHex}' AS TEXT)`,
          );
          return db.prepare("SELECT typeof(tags) AS t FROM memories").get() as {
            t: string;
          };
        },
      },
      {
        column: "memories.flags",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET flags = CAST(X'5B2273796E746865746963225D${suffixHex}' AS TEXT)`,
          );
          return db
            .prepare("SELECT typeof(flags) AS t FROM memories")
            .get() as {
            t: string;
          };
        },
      },
      {
        column: "memories.id",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET id = CAST(CAST(id AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db.prepare("SELECT typeof(id) AS t FROM memories").get() as {
            t: string;
          };
        },
      },
      {
        column: "memories.project",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET project = CAST(CAST(project AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db
            .prepare("SELECT typeof(project) AS t FROM memories")
            .get() as { t: string };
        },
      },
      {
        column: "memories.writer",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET writer = CAST(CAST(writer AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db
            .prepare("SELECT typeof(writer) AS t FROM memories")
            .get() as {
            t: string;
          };
        },
      },
      {
        column: "memories.created",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET created = CAST(CAST(created AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db
            .prepare("SELECT typeof(created) AS t FROM memories")
            .get() as { t: string };
        },
      },
      {
        column: "memories.status",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `PRAGMA ignore_check_constraints = ON; UPDATE memories SET status = CAST(CAST(status AS BLOB) || X'${suffixHex}' AS TEXT); PRAGMA ignore_check_constraints = OFF;`,
          );
          return db
            .prepare("SELECT typeof(status) AS t FROM memories")
            .get() as {
            t: string;
          };
        },
      },
      {
        column: "memories.path",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories SET path = CAST(CAST(path AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db.prepare("SELECT typeof(path) AS t FROM memories").get() as {
            t: string;
          };
        },
      },
      {
        column: "memories_fts.tags",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE memories_fts SET tags = CAST(CAST(tags AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          return db
            .prepare("SELECT typeof(tags) AS t FROM memories_fts")
            .get() as { t: string };
        },
      },
      {
        column: "meta.value (schema_version)",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE meta SET value = CAST(CAST(value AS BLOB) || X'${suffixHex}' AS TEXT) WHERE key = 'schema_version'`,
          );
          return db
            .prepare(
              "SELECT typeof(value) AS t FROM meta WHERE key = 'schema_version'",
            )
            .get() as { t: string };
        },
      },
      {
        column: "meta.value (safety_rules_version)",
        tamper: (db: DatabaseSync, suffixHex: string) => {
          db.exec(
            `UPDATE meta SET value = CAST(CAST(value AS BLOB) || X'${suffixHex}' AS TEXT) WHERE key = 'safety_rules_version'`,
          );
          return db
            .prepare(
              "SELECT typeof(value) AS t FROM meta WHERE key = 'safety_rules_version'",
            )
            .get() as { t: string };
        },
      },
    ] as const;

    it.each(
      INTEGRITY_COLUMNS.flatMap((col) =>
        NUL_SUFFIX_CASES.map((suffix) => ({
          ...col,
          ...suffix,
        })),
      ),
    )(
      "integrity check rejects tampered $column with $suffixLabel and triggers rebuild",
      async ({ tamper, suffixHex }) => {
        const store = await createTempStore();
        const note = makeMemory({
          status: "flagged",
          flags: ["approval-bypass"],
          body: "cedar intact note",
        });
        await writeMemoryFile(store, note);

        const started = await startIndex(store, { logger: () => {} });
        started.index.close();

        const db = new DatabaseSync(indexFilePath(store));
        try {
          const stored = tamper(db, suffixHex);
          expect(stored.t).toBe("text");
        } finally {
          db.close();
        }

        await expect(
          openIndex(store, { mode: "readonly", logger: () => {} }).then(track),
        ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

        const repaired = await startIndex(store, { logger: () => {} });
        track(repaired.index);
        expect(repaired.action).toBe("rebuilt");
        expect(
          repaired.index.list({ project: "alpha" }).items[0],
        ).toMatchObject({
          id: note.id,
          project: "alpha",
          tags: ["synthetic"],
          flags: ["approval-bypass"],
          content: note.body,
        });
      },
    );

    it.each(NUL_SUFFIX_CASES)(
      "already-open index rejects tampered metadata, JSON, and hash columns with $suffixLabel instead of returning partial values",
      async ({ suffixHex }) => {
        const makeTamperedOpenIndex = async (
          sql: string,
          mode: "readonly" | "start" = "readonly",
        ) => {
          const store = await createTempStore();
          const note = makeMemory({
            status: "flagged",
            flags: ["approval-bypass"],
            body: "cedar open handle note",
          });
          await writeMemoryFile(store, note);
          const started = await startIndex(store, { logger: () => {} });
          started.index.close();

          const index = track(
            await openIndex(store, { mode, logger: () => {} }),
          );
          const db = new DatabaseSync(indexFilePath(store));
          try {
            db.exec(sql);
          } finally {
            db.close();
          }
          return { index, note };
        };

        const expectIndexFailed = (fn: () => unknown) => {
          expect(fn).toThrow(
            expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
          );
        };

        // 1. memories.tags: ["synthetic"] followed by NUL + suffix
        {
          const { index, note } = await makeTamperedOpenIndex(
            `UPDATE memories SET tags = CAST(X'5B2273796E746865746963225D${suffixHex}' AS TEXT)`,
          );
          expectIndexFailed(() => index.list({ project: "alpha" }));
          expectIndexFailed(() => index.list({ tags: ["synthetic"] }));
          expectIndexFailed(() => index.search({ query: "cedar" }));
          expectIndexFailed(() =>
            index.search({ query: "cedar", tags: ["synthetic"] }),
          );
          expectIndexFailed(() => index.getProject({ project: "alpha" }));
          expectIndexFailed(() => index.getProjectSummary("alpha"));
          expectIndexFailed(() =>
            index.findDuplicate("alpha", note.body, ["synthetic"]),
          );
        }

        // 2. memories.flags: ["synthetic"] followed by NUL + suffix
        {
          const { index, note } = await makeTamperedOpenIndex(
            `UPDATE memories SET flags = CAST(X'5B2273796E746865746963225D${suffixHex}' AS TEXT)`,
          );
          expectIndexFailed(() => index.list({ project: "alpha" }));
          expectIndexFailed(() => index.search({ query: "cedar" }));
          expectIndexFailed(() => index.getProject({ project: "alpha" }));
          expectIndexFailed(() =>
            index.findDuplicate("alpha", note.body, ["synthetic"]),
          );
        }

        // 3. memories.id, writer, created, status
        for (const { sql, affectsSummary } of [
          {
            sql: `UPDATE memories SET id = CAST(CAST(id AS BLOB) || X'${suffixHex}' AS TEXT)`,
            affectsSummary: false,
          },
          {
            sql: `UPDATE memories SET writer = CAST(CAST(writer AS BLOB) || X'${suffixHex}' AS TEXT)`,
            affectsSummary: true,
          },
          {
            sql: `UPDATE memories SET created = CAST(CAST(created AS BLOB) || X'${suffixHex}' AS TEXT)`,
            affectsSummary: false,
          },
          {
            sql: `PRAGMA ignore_check_constraints = ON; UPDATE memories SET status = CAST(CAST(status AS BLOB) || X'${suffixHex}' AS TEXT); PRAGMA ignore_check_constraints = OFF;`,
            affectsSummary: true,
          },
        ]) {
          const { index, note } = await makeTamperedOpenIndex(sql);
          expectIndexFailed(() => index.list({ project: "alpha" }));
          expectIndexFailed(() => index.search({ query: "cedar" }));
          expectIndexFailed(() => index.getProject({ project: "alpha" }));
          expectIndexFailed(() =>
            index.findDuplicate("alpha", note.body, ["synthetic"]),
          );
          if (affectsSummary) {
            expectIndexFailed(() => index.getProjectSummary("alpha"));
          }
        }

        // 4. memories.project
        {
          const { index } = await makeTamperedOpenIndex(
            `UPDATE memories SET project = CAST(CAST(project AS BLOB) || X'${suffixHex}' AS TEXT)`,
          );
          expectIndexFailed(() => index.listProjects());
          expectIndexFailed(() => index.list());
          expectIndexFailed(() => index.search({ query: "cedar" }));
        }

        // 5. memories.hash and memories.path during reconcile on an open writable handle
        // Writable reconcile runs the same integrity check and repairs tampered columns in place.
        for (const column of ["hash", "path"] as const) {
          const { index, note } = await makeTamperedOpenIndex(
            `UPDATE memories SET ${column} = CAST(CAST(${column} AS BLOB) || X'${suffixHex}' AS TEXT)`,
            "start",
          );
          expect(await index.reconcile()).toMatchObject({
            indexed: 1,
            skipped: 0,
          });
          expect(index.list({ project: "alpha" }).items).toMatchObject([
            { id: note.id, content: note.body },
          ]);
        }

        // 6. meta.value via getMeta()
        {
          const { index } = await makeTamperedOpenIndex(
            `UPDATE meta SET value = CAST(CAST(value AS BLOB) || X'${suffixHex}' AS TEXT) WHERE key = 'schema_version'`,
          );
          expectIndexFailed(() => index.getMeta());
        }
      },
    );

    it("parseSqliteJsonStringArray rejects non-string elements and JSON-escaped U+0000", () => {
      const escapedNul = JSON.stringify(["synthetic\u0000tail"]);
      expect(escapedNul).not.toContain("\u0000");
      expect(parseSqliteJsonStringArray(escapedNul)).toBeNull();
      expect(parseSqliteJsonStringArray('["\\u0000"]')).toBeNull();
      expect(parseSqliteJsonStringArray('["ok", "bad\\u0000tag"]')).toBeNull();
      expect(parseSqliteJsonStringArray('["ok", 123]')).toBeNull();
      expect(parseSqliteJsonStringArray('{"a":"b"}')).toBeNull();
      expect(parseSqliteJsonStringArray('["ok", "clean"]')).toEqual([
        "ok",
        "clean",
      ]);
    });

    it.each([
      {
        column: "memories.flags",
        sql: "UPDATE memories SET flags = ?",
      },
      {
        column: "memories.tags",
        sql: "UPDATE memories SET tags = ?",
      },
    ] as const)(
      "integrity check rejects JSON-escaped U+0000 in $column (INDEX_FAILED on read-only, rebuild on startIndex)",
      async ({ column, sql }) => {
        const escapedNulJson = JSON.stringify(["synthetic\u0000tail"]);
        expect(escapedNulJson).not.toContain("\u0000");

        const store = await createTempStore();
        const note = makeMemory({
          status: "flagged",
          flags: ["approval-bypass"],
          body: "cedar escaped nul integrity note",
        });
        await writeMemoryFile(store, note);

        const started = await startIndex(store, { logger: () => {} });
        started.index.close();

        const colName = column.split(".")[1]!;
        const db = new DatabaseSync(indexFilePath(store));
        try {
          db.prepare(sql).run(escapedNulJson);
          const stored = db
            .prepare(
              `SELECT typeof(${colName}) AS t, CAST(${colName} AS BLOB) AS raw FROM memories`,
            )
            .get() as { t: string; raw: Uint8Array };
          expect(stored.t).toBe("text");
          expect(stored.raw.includes(0)).toBe(false);
        } finally {
          db.close();
        }

        await expect(
          openIndex(store, { mode: "readonly", logger: () => {} }).then(track),
        ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });

        const repaired = await startIndex(store, { logger: () => {} });
        track(repaired.index);
        expect(repaired.action).toBe("rebuilt");
        expect(
          repaired.index.list({ project: "alpha" }).items[0],
        ).toMatchObject({
          id: note.id,
          tags: ["synthetic"],
          flags: ["approval-bypass"],
          content: note.body,
        });
      },
    );

    it("already-open index rejects JSON-escaped U+0000 in flags and tags across every read path including project summary", async () => {
      const escapedFlagJson = JSON.stringify(["synthetic\u0000tail"]);
      const escapedTagJson = JSON.stringify(["synthetic", "bad\u0000tag"]);
      expect(escapedFlagJson).not.toContain("\u0000");
      expect(escapedTagJson).not.toContain("\u0000");

      const expectIndexFailed = (fn: () => unknown) => {
        expect(fn).toThrow(
          expect.objectContaining({ code: INDEX_ERROR_CODES.INDEX_FAILED }),
        );
      };

      const makeOpenTwoNoteIndex = async () => {
        const store = await createTempStore();
        const older = makeMemory({
          id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
          created: "2026-12-03T10:00:00Z",
          status: "flagged",
          flags: ["approval-bypass"],
          tags: ["synthetic"],
          body: "cedar older escaped nul note",
        });
        const newer = makeMemory({
          id: generateId(Date.UTC(2026, 11, 3, 10, 1, 0)),
          created: "2026-12-03T10:01:00Z",
          status: "flagged",
          flags: ["approval-bypass"],
          tags: ["synthetic"],
          body: "cedar newer clean note",
        });
        await writeMemoryFile(store, older);
        await writeMemoryFile(store, newer);
        const started = await startIndex(store, { logger: () => {} });
        started.index.close();
        const index = track(
          await openIndex(store, { mode: "readonly", logger: () => {} }),
        );
        return { store, index, older, newer };
      };

      // 1. JSON-escaped NUL in memories.flags
      {
        const { store, index, newer } = await makeOpenTwoNoteIndex();
        const db = new DatabaseSync(indexFilePath(store));
        try {
          db.prepare("UPDATE memories SET flags = ? WHERE id = ?").run(
            escapedFlagJson,
            newer.id,
          );
        } finally {
          db.close();
        }
        expectIndexFailed(() => index.list({ project: "alpha" }));
        expectIndexFailed(() => index.search({ query: "cedar" }));
        expectIndexFailed(() => index.getProject({ project: "alpha" }));
        expectIndexFailed(() =>
          index.findDuplicate("alpha", newer.body, ["synthetic"]),
        );
      }

      // 2. JSON-escaped NUL in memories.tags on the visible row
      {
        const { store, index, newer } = await makeOpenTwoNoteIndex();
        const db = new DatabaseSync(indexFilePath(store));
        try {
          db.prepare("UPDATE memories SET tags = ? WHERE id = ?").run(
            escapedTagJson,
            newer.id,
          );
        } finally {
          db.close();
        }
        expectIndexFailed(() => index.list({ project: "alpha" }));
        expectIndexFailed(() => index.list({ tags: ["synthetic"] }));
        expectIndexFailed(() => index.search({ query: "cedar" }));
        expectIndexFailed(() =>
          index.search({ query: "cedar", tags: ["synthetic"] }),
        );
        expectIndexFailed(() => index.getProject({ project: "alpha" }));
        expectIndexFailed(() => index.getProjectSummary("alpha"));
        expectIndexFailed(() =>
          index.findDuplicate("alpha", newer.body, ["synthetic"]),
        );
      }

      // 3. JSON-escaped NUL in memories.tags on an off-page row only hit by project summary
      {
        const { store, index, older } = await makeOpenTwoNoteIndex();
        const db = new DatabaseSync(indexFilePath(store));
        try {
          db.prepare("UPDATE memories SET tags = ? WHERE id = ?").run(
            escapedTagJson,
            older.id,
          );
        } finally {
          db.close();
        }
        expectIndexFailed(() => index.getProjectSummary("alpha"));
        expectIndexFailed(() =>
          index.getProject({ project: "alpha", limit: 1 }),
        );
      }
    });
  },
);
