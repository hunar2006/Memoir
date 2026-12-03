import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  INDEX_SKIP_REASON_CODES,
  formatSkipLogLine,
  openIndex,
  sanitizeLogPath,
  startIndex,
  type MemoryIndex,
} from "../../src/index/index.js";
import {
  generateId,
  memoryFilePath,
  projectDir,
  projectsDir,
  reviewDir,
  serializeMemory,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";

const tempDirs: string[] = [];
const openHandles: MemoryIndex[] = [];

async function createTempStore(prefix = "memoir-scan-"): Promise<string> {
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
    id: generateId(Date.UTC(2026, 11, 3, 12, 0, 0)),
    project: "alpha",
    tags: ["note"],
    writer: "claude-code",
    created: "2026-12-03T12:00:00Z",
    status: "active",
    body: "Default memory body.",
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

describe("reconcile, eligibility rules, hostile paths, and skip logging", () => {
  it("indexes active and flagged notes, excludes review/ and review status, and logs skipped invalid files", async () => {
    const store = await createTempStore();
    const activeNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 0, 0)),
      body: "Active note content.",
    });
    const flaggedNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 1, 0)),
      created: "2026-12-03T12:01:00Z",
      status: "flagged",
      flags: ["approval-bypass"],
      body: "Flagged note content.",
    });
    const flaggedWithoutFlags = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 2, 0)),
      created: "2026-12-03T12:02:00Z",
      status: "flagged",
      body: "Flagged without explicit flags array.",
    });
    const heldReviewNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 3, 0)),
      created: "2026-12-03T12:03:00Z",
      status: "review",
      flags: ["dangerous-shell"],
      body: "Held in review folder SECRET_REVIEW_BODY.",
    });

    await writeMemoryFile(store, activeNote);
    await writeMemoryFile(store, flaggedNote);
    await writeMemoryFile(store, flaggedWithoutFlags);
    await writeMemoryFile(store, heldReviewNote);

    // Also place a status: review file manually under projects/alpha/
    const reviewInProjects = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 4, 0)),
      status: "review",
      flags: ["dangerous-shell"],
      body: "Review file wrongly placed in projects.",
    });
    await fs.writeFile(
      memoryFilePath(store, "alpha", reviewInProjects.id),
      serializeMemory(reviewInProjects),
      "utf8",
    );

    // Invalid frontmatter
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), "broken-yaml.md"),
      "---\nid: [unterminated\n---\nDO_NOT_LOG_THIS_BODY\n",
      "utf8",
    );

    // ID mismatch with filename
    const wrongIdFile = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 5, 0)),
      body: "ID mismatch body.",
    });
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), "01JF8ZQ3M4N5P6R7S8T9V0W1X2.md"),
      serializeMemory(wrongIdFile),
      "utf8",
    );

    // Project mismatch with folder
    const wrongProjectFile = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 6, 0)),
      project: "beta",
      body: "Project mismatch body.",
    });
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), `${wrongProjectFile.id}.md`),
      serializeMemory(wrongProjectFile),
      "utf8",
    );

    // Duplicate ID across two projects
    const dupId = generateId(Date.UTC(2026, 11, 3, 12, 7, 0));
    await writeMemoryFile(
      store,
      makeMemory({ id: dupId, project: "alpha", body: "Alpha copy." }),
    );
    await writeMemoryFile(
      store,
      makeMemory({ id: dupId, project: "beta", body: "Beta duplicate id." }),
    );

    const logs: string[] = [];
    const started = await startIndex(store, {
      logger: (line) => logs.push(line),
    });
    track(started.index);

    expect(started.stats.indexed).toBe(4);
    expect(started.stats.skipped).toBe(5);

    const indexedIds = started.index
      .list()
      .items.map((item) => item.id)
      .sort();
    expect(indexedIds).toEqual(
      [activeNote.id, flaggedNote.id, flaggedWithoutFlags.id, dupId].sort(),
    );

    // review/ file is never indexed and never logged
    expect(
      started.index.search({ query: "SECRET_REVIEW_BODY" }).results,
    ).toEqual([]);
    expect(logs.some((l) => l.includes(heldReviewNote.id))).toBe(false);
    expect(logs.some((l) => l.includes("DO_NOT_LOG_THIS_BODY"))).toBe(false);
    expect(logs.some((l) => l.includes(store))).toBe(false);

    // Verify expected skip log reasons and relative paths
    expect(logs).toHaveLength(5);
    expect(
      logs.some(
        (l) =>
          l.includes(`path=projects/alpha/${reviewInProjects.id}.md`) &&
          l.includes(
            `reason=${INDEX_SKIP_REASON_CODES.REVIEW_STATUS_EXCLUDED}`,
          ),
      ),
    ).toBe(true);
    expect(
      logs.some((l) => l.includes("path=projects/alpha/broken-yaml.md")),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.includes("path=projects/alpha/01JF8ZQ3M4N5P6R7S8T9V0W1X2.md") &&
          l.includes(`reason=${INDEX_SKIP_REASON_CODES.ID_PATH_MISMATCH}`),
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.includes(`path=projects/alpha/${wrongProjectFile.id}.md`) &&
          l.includes(`reason=${INDEX_SKIP_REASON_CODES.PROJECT_PATH_MISMATCH}`),
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.includes(`path=projects/beta/${dupId}.md`) &&
          l.includes(`reason=${INDEX_SKIP_REASON_CODES.DUPLICATE_ID}`),
      ),
    ).toBe(true);

    // Confirm review/ directory exists on disk and wasn't touched
    const reviewEntries = await fs.readdir(reviewDir(store));
    expect(reviewEntries).toContain(`${heldReviewNote.id}.md`);
  });

  it("reconciles added, mtime-changed, same-mtime-different-content, deleted, and newly ineligible files", async () => {
    const store = await createTempStore();
    const keepNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 0, 0)),
      body: "Unchanged baseline note.",
    });
    const sameMtimeNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 1, 0)),
      created: "2026-12-03T12:01:00Z",
      body: "Original body before same-mtime edit.",
    });
    const mtimeTouchNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 2, 0)),
      created: "2026-12-03T12:02:00Z",
      body: "Touched mtime note.",
    });
    const deleteNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 3, 0)),
      created: "2026-12-03T12:03:00Z",
      body: "Note to be deleted.",
    });
    const becomeInvalidNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 4, 0)),
      created: "2026-12-03T12:04:00Z",
      body: "Note that will become invalid.",
    });
    const replacedByFolderNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 5, 0)),
      created: "2026-12-03T12:05:00Z",
      body: "Note that will be replaced by a directory.",
    });

    for (const n of [
      keepNote,
      sameMtimeNote,
      mtimeTouchNote,
      deleteNote,
      becomeInvalidNote,
      replacedByFolderNote,
    ]) {
      await writeMemoryFile(store, n);
    }

    const first = await startIndex(store, { logger: () => {} });
    first.index.close();
    expect(first.stats.indexed).toBe(6);

    // 1. Add a new note
    const addedNote = makeMemory({
      id: generateId(Date.UTC(2026, 11, 3, 12, 6, 0)),
      created: "2026-12-03T12:06:00Z",
      body: "Brand new note added before restart.",
    });
    await writeMemoryFile(store, addedNote);

    // 2. Modify sameMtimeNote while preserving its exact atime & mtime
    const sameMtimePath = memoryFilePath(store, "alpha", sameMtimeNote.id);
    const beforeStat = await fs.stat(sameMtimePath);
    const updatedSameMtime = {
      ...sameMtimeNote,
      body: "Mutated body with identical mtime!",
    };
    await fs.writeFile(
      sameMtimePath,
      serializeMemory(updatedSameMtime),
      "utf8",
    );
    await fs.utimes(sameMtimePath, beforeStat.atime, beforeStat.mtime);

    // 3. Touch mtimeTouchNote with a newer mtime (same content)
    const touchPath = memoryFilePath(store, "alpha", mtimeTouchNote.id);
    const touchStat = await fs.stat(touchPath);
    const futureDate = new Date(touchStat.mtimeMs + 10_000);
    await fs.utimes(touchPath, futureDate, futureDate);

    // 4. Delete deleteNote
    await fs.unlink(memoryFilePath(store, "alpha", deleteNote.id));

    // 5. Corrupt becomeInvalidNote so it is no longer eligible
    await fs.writeFile(
      memoryFilePath(store, "alpha", becomeInvalidNote.id),
      "no frontmatter anymore",
      "utf8",
    );

    // 6. Replace replacedByFolderNote with a folder of the exact same name
    const folderTarget = memoryFilePath(
      store,
      "alpha",
      replacedByFolderNote.id,
    );
    await fs.unlink(folderTarget);
    await fs.mkdir(folderTarget);

    const logs: string[] = [];
    const second = await startIndex(store, { logger: (l) => logs.push(l) });
    track(second.index);

    expect(second.action).toBe("reconciled");
    expect(second.stats).toEqual({
      indexed: 4,
      added: 1,
      updated: 2,
      unchanged: 1,
      removed: 3,
      skipped: 2,
    });

    // Old content is gone from FTS5, new content is searchable
    expect(second.index.search({ query: "Original" }).results).toEqual([]);
    expect(
      second.index.search({ query: "Mutated" }).results.map((r) => r.id),
    ).toEqual([sameMtimeNote.id]);
    expect(
      second.index.search({ query: "Brand" }).results.map((r) => r.id),
    ).toEqual([addedNote.id]);
    expect(second.index.search({ query: "deleted" }).results).toEqual([]);
    expect(second.index.search({ query: "become invalid" }).results).toEqual(
      [],
    );
    expect(
      second.index.search({ query: "replaced by a directory" }).results,
    ).toEqual([]);

    expect(
      logs.some(
        (l) =>
          l.includes(`projects/alpha/${replacedByFolderNote.id}.md`) &&
          l.includes(`reason=${INDEX_SKIP_REASON_CODES.NOT_A_FILE}`),
      ),
    ).toBe(true);
  });

  it("ignores non-.md files, .tmp files, nested folders, stray files, and folders named like files", async () => {
    const store = await createTempStore();
    const valid = makeMemory({ body: "Only valid memory." });
    await writeMemoryFile(store, valid);

    // Stray file directly in projects/
    await fs.writeFile(
      path.join(projectsDir(store), `${generateId()}.md`),
      serializeMemory(makeMemory({ body: "Stray in projects root." })),
      "utf8",
    );

    // Invalid project folder named like a file
    const badFolder = path.join(projectsDir(store), "bad.md");
    await fs.mkdir(badFolder, { recursive: true });
    await fs.writeFile(
      path.join(badFolder, `${generateId()}.md`),
      serializeMemory(makeMemory({ body: "Inside folder named like a file." })),
      "utf8",
    );

    // Nested subdirectory inside a valid project
    const nestedDir = path.join(projectDir(store, "alpha"), "nested");
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.writeFile(
      path.join(nestedDir, `${generateId()}.md`),
      serializeMemory(makeMemory({ body: "Nested too deeply." })),
      "utf8",
    );

    // Non-.md and .tmp files inside a valid project
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), `${generateId()}.md.tmp`),
      serializeMemory(makeMemory({ body: "Staging temp file." })),
      "utf8",
    );
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), "notes.txt"),
      "plain text",
      "utf8",
    );
    await fs.writeFile(
      path.join(projectDir(store, "alpha"), `${generateId()}.MD`),
      serializeMemory(makeMemory({ body: "Uppercase MD extension." })),
      "utf8",
    );

    const logs: string[] = [];
    const index = track(
      await openIndex(store, { logger: (l) => logs.push(l) }),
    );

    expect(index.list().items.map((i) => i.id)).toEqual([valid.id]);
    expect(logs).toEqual([]);
  });

  it("does not follow directory junctions or symlinks pointing outside the store", async () => {
    const store = await createTempStore("memoir-symlink-store-");
    const outsideDir = await createTempStore("memoir-outside-");

    const outsideNote = makeMemory({
      project: "linked",
      body: "OUTSIDE_SECRET_MEMORY_NEVER_INDEX",
    });
    await fs.writeFile(
      path.join(outsideDir, `${outsideNote.id}.md`),
      serializeMemory(outsideNote),
      "utf8",
    );

    await fs.mkdir(projectsDir(store), { recursive: true });

    // Junction on Windows (works without admin), dir symlink on POSIX
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(
      outsideDir,
      path.join(projectsDir(store), "linked"),
      linkType,
    );

    // Also try a file symlink inside projects/alpha/ (may require privilege on Windows)
    const alphaDir = projectDir(store, "alpha");
    await fs.mkdir(alphaDir, { recursive: true });
    let fileSymlinkCreated = false;
    const outsideFileNote = makeMemory({
      project: "alpha",
      body: "OUTSIDE_FILE_SYMLINK_NEVER_INDEX",
    });
    const outsideFilePath = path.join(outsideDir, `${outsideFileNote.id}.md`);
    await fs.writeFile(
      outsideFilePath,
      serializeMemory(outsideFileNote),
      "utf8",
    );
    try {
      await fs.symlink(
        outsideFilePath,
        path.join(alphaDir, `${outsideFileNote.id}.md`),
        "file",
      );
      fileSymlinkCreated = true;
    } catch {
      // Windows without symlink privilege; junction test above still runs unconditionally.
    }

    const logs: string[] = [];
    const index = track(
      await openIndex(store, { logger: (l) => logs.push(l) }),
    );

    expect(index.list().items).toEqual([]);
    expect(
      index.search({ query: "OUTSIDE_SECRET_MEMORY_NEVER_INDEX" }).results,
    ).toEqual([]);
    expect(
      logs.some(
        (l) =>
          l.includes("path=projects/linked") &&
          l.includes(`reason=${INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED}`),
      ),
    ).toBe(true);

    if (fileSymlinkCreated) {
      expect(
        index.search({ query: "OUTSIDE_FILE_SYMLINK_NEVER_INDEX" }).results,
      ).toEqual([]);
      expect(
        logs.some(
          (l) =>
            l.includes(`path=projects/alpha/${outsideFileNote.id}.md`) &&
            l.includes(`reason=${INDEX_SKIP_REASON_CODES.SYMLINK_SKIPPED}`),
        ),
      ).toBe(true);
    }
  });

  it("sanitizes hostile paths with control characters, newlines, and excessive length into one log line", () => {
    const hostilePath = `projects/alpha/bad\nline2\r\x00\x1b[31m\u202E\u2028${"x".repeat(400)}.md`;
    const safe = sanitizeLogPath(hostilePath);
    expect(safe).not.toMatch(/[\r\n\0\x1b\u202E\u2028]/);
    expect(safe.length).toBeLessThanOrEqual(256);
    expect(safe.endsWith("...")).toBe(true);
    expect(safe).toContain("\\u{000A}");
    expect(safe).toContain("\\u{000D}");
    expect(safe).toContain("\\u{0000}");

    const line = formatSkipLogLine(hostilePath, {
      code: INDEX_SKIP_REASON_CODES.ID_PATH_MISMATCH,
      field: "id",
      line: 2,
      column: 5,
    });
    expect(line.split(/\r|\n/)).toHaveLength(1);
    expect(line).toContain("reason=ID_PATH_MISMATCH");
    expect(line).toContain("field=id");
    expect(line).toContain("line=2");
    expect(line).toContain("column=5");
  });

  it("reconciles cleanly when a note is moved between projects with the same id", async () => {
    const store = await createTempStore();
    const sharedId = generateId(Date.UTC(2026, 11, 3, 12, 0, 0));
    await writeMemoryFile(
      store,
      makeMemory({ id: sharedId, project: "alpha", body: "In alpha first." }),
    );

    const index = track(await openIndex(store, { logger: () => {} }));
    expect(index.listProjects()).toEqual(["alpha"]);

    await fs.unlink(memoryFilePath(store, "alpha", sharedId));
    await writeMemoryFile(
      store,
      makeMemory({ id: sharedId, project: "beta", body: "Moved to beta." }),
    );

    const stats = await index.reconcile();
    expect(stats).toEqual({
      indexed: 1,
      added: 1,
      updated: 0,
      unchanged: 0,
      removed: 1,
      skipped: 0,
    });
    expect(index.listProjects()).toEqual(["beta"]);
    expect(index.search({ query: "alpha" }).results).toEqual([]);
    expect(
      index.search({ query: "Moved" }).results.map((r) => r.project),
    ).toEqual(["beta"]);
  });
});
