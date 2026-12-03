import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  INDEX_ERROR_CODES,
  IndexError,
  indexFilePath,
  openIndex,
  sha256Bytes,
  sha256Text,
  type MemoryIndex,
} from "../../src/index/index.js";
import {
  generateId,
  memoryFilePath,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";

const tempDirs: string[] = [];
const openHandles: MemoryIndex[] = [];

async function createTempStore(prefix = "memoir-page-"): Promise<string> {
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
    tags: ["one", "two"],
    writer: "claude-code",
    created: "2026-12-03T10:00:00Z",
    status: "active",
    body: "Sample memory.",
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

describe("newest-first cursor paging and exact duplicate lookup", () => {
  it("pages list() and getProject() newest first (created desc, then id desc) with opaque cursors", async () => {
    const store = await createTempStore();
    const notes: MemoryFile[] = [
      makeMemory({
        id: "01JF8ZQ3M4N5P6R7S8T9V0W1A1",
        project: "alpha",
        created: "2026-12-03T10:00:00Z",
        body: "Oldest note",
      }),
      makeMemory({
        id: "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
        project: "alpha",
        created: "2026-12-03T10:05:00Z",
        body: "Middle tie lower id",
      }),
      makeMemory({
        id: "01JF8ZQ3M4N5P6R7S8T9V0W1Z9",
        project: "alpha",
        created: "2026-12-03T10:05:00Z",
        body: "Middle tie higher id",
      }),
      makeMemory({
        id: "01JF8ZQ3M4N5P6R7S8T9V0W1C3",
        project: "beta",
        created: "2026-12-03T10:10:00Z",
        body: "Beta newer note",
      }),
      makeMemory({
        id: "01JF8ZQ3M4N5P6R7S8T9V0W1D4",
        project: "alpha",
        created: "2026-12-03T10:15:00Z",
        body: "Newest note",
      }),
    ];

    for (const note of notes) {
      await writeMemoryFile(store, note);
    }

    const index = track(await openIndex(store, { logger: () => {} }));

    // Page all memories 2 at a time via list()
    const collectedList: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = index.list({ limit: 2, ...(cursor ? { cursor } : {}) });
      collectedList.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined);

    expect(pages).toBe(3);
    expect(collectedList).toEqual([
      "01JF8ZQ3M4N5P6R7S8T9V0W1D4",
      "01JF8ZQ3M4N5P6R7S8T9V0W1C3",
      "01JF8ZQ3M4N5P6R7S8T9V0W1Z9",
      "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
      "01JF8ZQ3M4N5P6R7S8T9V0W1A1",
    ]);

    // Page getProject("alpha") with varying limits across pages
    const p1 = index.getProject({ project: "alpha", limit: 1 });
    expect(p1).not.toBeNull();
    expect(p1!.memories.map((m) => m.id)).toEqual([
      "01JF8ZQ3M4N5P6R7S8T9V0W1D4",
    ]);
    expect(p1!.nextCursor).not.toBeNull();

    const p2 = index.getProject({
      project: "alpha",
      limit: 2,
      cursor: p1!.nextCursor!,
    });
    expect(p2!.memories.map((m) => m.id)).toEqual([
      "01JF8ZQ3M4N5P6R7S8T9V0W1Z9",
      "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
    ]);
    expect(p2!.nextCursor).not.toBeNull();

    const p3 = index.getProject({
      project: "alpha",
      limit: 5,
      cursor: p2!.nextCursor!,
    });
    expect(p3!.memories.map((m) => m.id)).toEqual([
      "01JF8ZQ3M4N5P6R7S8T9V0W1A1",
    ]);
    expect(p3!.nextCursor).toBeNull();
  });

  it("rejects malformed, truncated, tampered, and cross-scope cursors with INVALID_CURSOR", async () => {
    const store = await createTempStore();
    for (let i = 0; i < 4; i += 1) {
      await writeMemoryFile(
        store,
        makeMemory({
          id: generateId(Date.UTC(2026, 11, 3, 10, i, 0)),
          project: i < 3 ? "alpha" : "beta",
          tags: i % 2 === 0 ? ["even"] : ["odd"],
          created: `2026-12-03T10:0${i}:00Z`,
          body: `Note ${i}`,
        }),
      );
    }

    const index = track(await openIndex(store, { logger: () => {} }));
    const validListPage = index.list({ project: "alpha", limit: 1 });
    const validCursor = validListPage.nextCursor!;
    expect(typeof validCursor).toBe("string");

    const decoded = JSON.parse(
      Buffer.from(validCursor, "base64url").toString("utf8"),
    ) as { v: number; c: string; i: string; s: string };

    // Tampered timestamp keeping original tag
    const tamperedCreated = Buffer.from(
      JSON.stringify({ ...decoded, c: "2026-12-03T00:00:00Z" }),
      "utf8",
    ).toString("base64url");

    // Tampered id keeping original tag
    const tamperedId = Buffer.from(
      JSON.stringify({ ...decoded, i: "01JF8ZQ3M4N5P6R7S8T9V0W1X2" }),
      "utf8",
    ).toString("base64url");

    // Extra property injected
    const extraKey = Buffer.from(
      JSON.stringify({ ...decoded, extra: true }),
      "utf8",
    ).toString("base64url");

    // Wrong version
    const wrongVersion = Buffer.from(
      JSON.stringify({ ...decoded, v: 2 }),
      "utf8",
    ).toString("base64url");

    // Flipped character in base64url
    const flipped =
      validCursor.slice(0, 10) +
      (validCursor[10] === "A" ? "B" : "A") +
      validCursor.slice(11);

    const badCursors: unknown[] = [
      "",
      "   ",
      "not-valid-json",
      "!!!not-base64!!!",
      validCursor.slice(0, -1),
      validCursor.slice(0, 12),
      `${validCursor}=`,
      `${validCursor}A`,
      "a".repeat(300),
      Buffer.from("{}", "utf8").toString("base64url"),
      Buffer.from("[]", "utf8").toString("base64url"),
      Buffer.from("null", "utf8").toString("base64url"),
      tamperedCreated,
      tamperedId,
      extraKey,
      wrongVersion,
      flipped,
      12345,
      null,
      {},
    ];

    for (const bad of badCursors) {
      expect(() =>
        index.list({ project: "alpha", limit: 1, cursor: bad as string }),
      ).toThrow(IndexError);
      try {
        index.list({ project: "alpha", limit: 1, cursor: bad as string });
      } catch (err) {
        expect((err as IndexError).code).toBe(INDEX_ERROR_CODES.INVALID_CURSOR);
      }
    }

    // Cross-scope misuse: cursor from list(project="alpha") passed to list(project="beta") or getProject("alpha")
    expect(() =>
      index.list({ project: "beta", limit: 1, cursor: validCursor }),
    ).toThrow(IndexError);
    expect(() =>
      index.list({
        project: "alpha",
        tags: ["even"],
        limit: 1,
        cursor: validCursor,
      }),
    ).toThrow(IndexError);
    expect(() =>
      index.getProject({ project: "alpha", limit: 1, cursor: validCursor }),
    ).toThrow(IndexError);

    // Non-canonical JSON reformatting (pretty whitespace, reordered keys, unicode escapes)
    // must be rejected byte-for-byte on BOTH list() and getProject().
    const prettyCursor = Buffer.from(
      JSON.stringify(decoded, null, 2),
      "utf8",
    ).toString("base64url");
    const spacedCursor = Buffer.from(
      `{"v": ${decoded.v}, "c": "${decoded.c}", "i": "${decoded.i}", "s": "${decoded.s}"}`,
      "utf8",
    ).toString("base64url");
    const reorderedKeysCursor = Buffer.from(
      JSON.stringify({
        s: decoded.s,
        i: decoded.i,
        c: decoded.c,
        v: decoded.v,
      }),
      "utf8",
    ).toString("base64url");
    const escapedJsonCursor = Buffer.from(
      JSON.stringify(decoded).replace("Z", "\\u005A"),
      "utf8",
    ).toString("base64url");

    for (const reformatted of [
      prettyCursor,
      spacedCursor,
      reorderedKeysCursor,
      escapedJsonCursor,
    ]) {
      expect(() =>
        index.list({ project: "alpha", limit: 1, cursor: reformatted }),
      ).toThrow(IndexError);
      try {
        index.list({ project: "alpha", limit: 1, cursor: reformatted });
      } catch (err) {
        expect((err as IndexError).code).toBe(INDEX_ERROR_CODES.INVALID_CURSOR);
      }
    }

    // Same strict canonical check for getProject() cursors
    const validProjectPage = index.getProject({ project: "alpha", limit: 1 });
    const validProjectCursor = validProjectPage!.nextCursor!;
    const decodedProj = JSON.parse(
      Buffer.from(validProjectCursor, "base64url").toString("utf8"),
    ) as { v: number; c: string; i: string; s: string };
    const reformattedProjCursors = [
      Buffer.from(JSON.stringify(decodedProj, null, 2), "utf8").toString(
        "base64url",
      ),
      Buffer.from(
        JSON.stringify({
          c: decodedProj.c,
          v: decodedProj.v,
          i: decodedProj.i,
          s: decodedProj.s,
        }),
        "utf8",
      ).toString("base64url"),
      Buffer.from(
        JSON.stringify(decodedProj).replace("Z", "\\u005A"),
        "utf8",
      ).toString("base64url"),
    ];
    for (const badProjCursor of reformattedProjCursors) {
      expect(() =>
        index.getProject({
          project: "alpha",
          limit: 1,
          cursor: badProjCursor,
        }),
      ).toThrow(IndexError);
      try {
        index.getProject({
          project: "alpha",
          limit: 1,
          cursor: badProjCursor,
        });
      } catch (err) {
        expect((err as IndexError).code).toBe(INDEX_ERROR_CODES.INVALID_CURSOR);
      }
    }
    // Cross-project getProject cursor fails with INVALID_CURSOR
    expect(() =>
      index.getProject({
        project: "beta",
        limit: 1,
        cursor: validProjectCursor,
      }),
    ).toThrow(IndexError);
  });

  it("never returns rows outside caller filters or allowed projects even with a syntactically valid crafted cursor", async () => {
    const store = await createTempStore();
    const alphaSecret = makeMemory({
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1A1",
      project: "alpha",
      tags: ["even"],
      writer: "claude-code",
      created: "2026-12-03T10:00:00Z",
      status: "active",
      body: "Secret alpha note.",
    });
    const betaFlagged = makeMemory({
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
      project: "beta",
      tags: ["odd"],
      writer: "cursor",
      created: "2026-12-03T10:01:00Z",
      status: "flagged",
      flags: ["approval-bypass"],
      body: "Beta flagged note.",
    });
    const betaActive = makeMemory({
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1C3",
      project: "beta",
      tags: ["even"],
      writer: "claude-code",
      created: "2026-12-03T10:02:00Z",
      status: "active",
      body: "Beta active allowed note.",
    });
    for (const n of [alphaSecret, betaFlagged, betaActive]) {
      await writeMemoryFile(store, n);
    }

    const index = track(await openIndex(store, { logger: () => {} }));

    // Helper that crafts a canonically encoded unkeyed cursor for any query shape and position
    const craftCanonicalCursor = (
      scope: {
        kind: "list" | "get_project";
        project: string | null;
        projects: string[] | null;
        tags: string[] | null;
        writer: string | null;
        status: "active" | "flagged" | null;
      },
      created: string,
      id: string,
    ): string => {
      const scopeKey = createHash("sha256")
        .update(
          JSON.stringify({
            kind: scope.kind,
            project: scope.project,
            projects: scope.projects ? [...scope.projects].sort() : null,
            tags: scope.tags ? [...scope.tags].sort() : null,
            writer: scope.writer,
            status: scope.status,
          }),
          "utf8",
        )
        .digest("hex");
      const digest = createHash("sha256")
        .update(`memoir-cursor-v1:${scopeKey}:${created}:${id}`, "utf8")
        .digest("hex")
        .slice(0, 32);
      return Buffer.from(
        JSON.stringify({ v: 1, c: created, i: id, s: digest }),
        "utf8",
      ).toString("base64url");
    };

    // 1. Crafted cursor pointing to far-future timestamp on a restricted list() query
    // only ever returns rows matching projects=["beta"], tags=["even"], writer="claude-code", status="active"
    const craftedListCursor = craftCanonicalCursor(
      {
        kind: "list",
        project: null,
        projects: ["beta"],
        tags: ["even"],
        writer: "claude-code",
        status: "active",
      },
      "2099-12-31T23:59:59Z",
      "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
    );
    const listRes = index.list({
      projects: ["beta"],
      tags: ["even"],
      writer: "claude-code",
      status: "active",
      cursor: craftedListCursor,
    });
    expect(listRes.items.map((item) => item.id)).toEqual([betaActive.id]);
    expect(listRes.items.every((item) => item.project === "beta")).toBe(true);

    // 2. Crafted cursor pointing to alpha's row while allowedProjects is ["beta"]
    const craftedDisallowedGetProjectCursor = craftCanonicalCursor(
      {
        kind: "get_project",
        project: "alpha",
        projects: ["beta"],
        tags: null,
        writer: null,
        status: null,
      },
      "2099-12-31T23:59:59Z",
      "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
    );
    expect(
      index.getProject({
        project: "alpha",
        allowedProjects: ["beta"],
        cursor: craftedDisallowedGetProjectCursor,
      }),
    ).toBeNull();

    // 3. Crafted cursor for getProject("beta", allowedProjects: ["beta"]) never returns alpha rows
    const craftedBetaProjectCursor = craftCanonicalCursor(
      {
        kind: "get_project",
        project: "beta",
        projects: ["beta"],
        tags: null,
        writer: null,
        status: null,
      },
      "2099-12-31T23:59:59Z",
      "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
    );
    const betaRes = index.getProject({
      project: "beta",
      allowedProjects: ["beta"],
      cursor: craftedBetaProjectCursor,
    });
    expect(betaRes).not.toBeNull();
    expect(betaRes!.memories.map((m) => m.id)).toEqual([
      betaActive.id,
      betaFlagged.id,
    ]);
    expect(betaRes!.memories.every((m) => m.project === "beta")).toBe(true);
  });

  it("stores sha256 hash and body_hash and finds exact duplicates by project, body, and tag set", async () => {
    const store = await createTempStore();
    const note = makeMemory({
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1A1",
      project: "alpha",
      tags: ["preference", "tooling"],
      status: "flagged",
      flags: ["approval-bypass"],
      body: "Always run prettier before commit.",
    });
    const emptyTagNote = makeMemory({
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1B2",
      project: "alpha",
      tags: [],
      created: "2026-12-03T10:01:00Z",
      body: "Note with no tags.",
    });
    await writeMemoryFile(store, note);
    await writeMemoryFile(store, emptyTagNote);

    const index = track(await openIndex(store, { logger: () => {} }));

    // Verify stored hash (exact raw bytes) and body_hash (parsed body)
    const rawBytes = await fs.readFile(
      memoryFilePath(store, note.project, note.id),
    );
    index.close();
    const db = new DatabaseSync(indexFilePath(store));
    try {
      const row = db
        .prepare("SELECT hash, body_hash FROM memories WHERE id = ?")
        .get(note.id) as { hash: string; body_hash: string };
      expect(row.hash).toBe(sha256Bytes(rawBytes));
      expect(row.body_hash).toBe(sha256Text(note.body));
    } finally {
      db.close();
    }

    const reopened = track(await openIndex(store, { logger: () => {} }));

    // Exact match regardless of tag order or repeated tags in caller array
    const matchReordered = reopened.findDuplicate(
      "alpha",
      "Always run prettier before commit.",
      ["tooling", "preference"],
    );
    expect(matchReordered).not.toBeNull();
    expect(matchReordered!.id).toBe(note.id);
    expect(matchReordered!.status).toBe("flagged");
    expect(matchReordered!.flags).toEqual(["approval-bypass"]);

    const matchDupCallerTags = reopened.findDuplicate(
      "alpha",
      "Always run prettier before commit.",
      ["tooling", "preference", "tooling"],
    );
    expect(matchDupCallerTags?.id).toBe(note.id);

    // Empty tag set matches only empty tag set
    expect(reopened.findDuplicate("alpha", "Note with no tags.", [])?.id).toBe(
      emptyTagNote.id,
    );
    expect(
      reopened.findDuplicate("alpha", "Note with no tags.", ["extra"]),
    ).toBeNull();

    // Different project -> null
    expect(
      reopened.findDuplicate("beta", "Always run prettier before commit.", [
        "preference",
        "tooling",
      ]),
    ).toBeNull();

    // Subset or superset of tags -> null
    expect(
      reopened.findDuplicate("alpha", "Always run prettier before commit.", [
        "preference",
      ]),
    ).toBeNull();
    expect(
      reopened.findDuplicate("alpha", "Always run prettier before commit.", [
        "preference",
        "tooling",
        "extra",
      ]),
    ).toBeNull();

    // Slight body difference -> null
    expect(
      reopened.findDuplicate("alpha", "Always run prettier before commit. ", [
        "preference",
        "tooling",
      ]),
    ).toBeNull();

    // Even if body_hash collides in DB, exact body check prevents false duplicate
    const dbMut = new DatabaseSync(indexFilePath(store));
    try {
      dbMut
        .prepare("UPDATE memories SET body_hash = ? WHERE id = ?")
        .run(sha256Text("Different body with forced hash match"), note.id);
    } finally {
      dbMut.close();
    }
    expect(
      reopened.findDuplicate("alpha", "Different body with forced hash match", [
        "preference",
        "tooling",
      ]),
    ).toBeNull();
    await expect(
      openIndex(store, { mode: "readonly", logger: () => {} }).then(track),
    ).rejects.toMatchObject({ code: INDEX_ERROR_CODES.INDEX_FAILED });
  });
});
