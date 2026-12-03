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

describe("SQLite BLOB UTF-8 decoding for embedded U+0000 and leading U+FEFF", () => {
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
        index.findDuplicate("alpha", bomNulNote.body, bomNulNote.tags)?.content,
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
});
