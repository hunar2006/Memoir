import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INDEX_ERROR_CODES,
  IndexError,
  defaultIndexLogger,
  indexFilePath,
  type MemoryIndex,
} from "../../src/index/index.js";
import { openIndex, rebuildIndex, startIndex } from "./test-safety.js";
import {
  generateId,
  projectDir,
  projectsDir,
  serializeMemory,
  writeMemoryFile,
  type MemoryFile,
} from "../../src/store/index.js";

const CANARY = "MEMOIR_CANARY_9f8e7d6c";
const tempDirs: string[] = [];
const openHandles: MemoryIndex[] = [];

async function createCanaryStore(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `memoir-${CANARY}-`));
  tempDirs.push(dir);
  return dir;
}

function track<T extends MemoryIndex>(index: T): T {
  openHandles.push(index);
  return index;
}

function assertErrorClean(error: unknown, expectedCode?: string): void {
  expect(error).toBeInstanceOf(IndexError);
  const idxErr = error as IndexError;
  if (expectedCode !== undefined) {
    expect(idxErr.code).toBe(expectedCode);
  }
  expect("cause" in idxErr).toBe(false);

  const ownKeys = Object.getOwnPropertyNames(idxErr);
  const ownValues = ownKeys
    .filter((k) => k !== "stack")
    .map((k) => String((idxErr as unknown as Record<string, unknown>)[k]));

  const serialized = JSON.stringify(
    idxErr,
    ownKeys.filter((k) => k !== "stack"),
  );
  const inspected = util.inspect(idxErr, { depth: 5, showHidden: true });

  // Strip stack frames (which only point to source/test files) when checking stack-free representations,
  // and verify the canary never appears anywhere in message, own props, String, JSON, or inspect.
  for (const surface of [
    idxErr.message,
    ...ownValues,
    String(idxErr),
    serialized,
    inspected,
  ]) {
    expect(surface).not.toContain(CANARY);
    expect(surface).not.toContain("SELECT ");
    expect(surface).not.toContain("memories_fts");
    expect(surface).not.toContain("PRAGMA ");
  }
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

describe("zero-leak guarantees on errors and stderr logs", () => {
  it("never leaks store path, content, frontmatter values, query, tags, cursor, or file names in any thrown error", async () => {
    // 1. Missing store with canary in store path
    const missingStore = path.join(
      os.tmpdir(),
      `missing-${CANARY}-${Date.now()}`,
    );
    await expect(
      startIndex(missingStore, { logger: () => {} }),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });

    // 2. Blocked .index path with canary in store path
    const blockedStore = await createCanaryStore();
    await fs.writeFile(path.join(blockedStore, ".index"), CANARY, "utf8");
    await expect(
      rebuildIndex(blockedStore, { logger: () => {} }),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });

    // 3. Readonly open on missing index with canary in store path
    const emptyCanaryStore = await createCanaryStore();
    await expect(
      openIndex(emptyCanaryStore, { mode: "readonly", logger: () => {} }),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });

    // 4. Open valid store with canary in path and test every invalid input / runtime error path
    const store = await createCanaryStore();
    const note: MemoryFile = {
      id: generateId(Date.UTC(2026, 11, 3, 10, 0, 0)),
      project: "alpha",
      tags: ["safe-tag"],
      writer: "claude-code",
      created: "2026-12-03T10:00:00Z",
      status: "active",
      body: `Memory body containing ${CANARY}`,
    };
    await writeMemoryFile(store, note);

    const index = track(await openIndex(store, { logger: () => {} }));

    // Invalid query
    try {
      index.search({ query: { canary: CANARY } as unknown as string });
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_QUERY);
    }

    // Invalid filters containing canary
    try {
      index.search({
        query: CANARY,
        status: CANARY as unknown as "active",
      });
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_FILTER);
    }

    try {
      index.list({
        limit: -1,
        project: CANARY,
        tags: [CANARY],
        writer: CANARY,
      });
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_FILTER);
    }

    // Invalid cursor containing canary
    try {
      index.list({ cursor: `bad-cursor-${CANARY}` });
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_CURSOR);
    }

    try {
      index.getProject({
        project: CANARY,
        cursor: Buffer.from(`{"c":"${CANARY}"}`, "utf8").toString("base64url"),
      });
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_CURSOR);
    }

    // Invalid findDuplicate input containing canary
    try {
      index.findDuplicate(
        CANARY,
        CANARY,
        CANARY as unknown as readonly string[],
      );
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_FILTER);
    }

    // Invalid addMemory arguments containing canary
    await expect(index.addMemory(CANARY, CANARY)).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INVALID_RECORD);
      return true;
    });

    // Missing disk file during addMemory (canary in store path)
    await expect(
      index.addMemory("alpha", generateId(Date.UTC(2026, 11, 3, 10, 5, 0))),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });

    // .index vanishing mid-flight on startIndex, rebuildIndex, and addMemory
    // must surface only a clean IndexError without raw ENOENT or absolute store paths.
    const vanishStore = await createCanaryStore();
    await writeMemoryFile(vanishStore, note);
    const indexDirPath = path.join(vanishStore, ".index");
    const realRealpath = fs.realpath.bind(fs);
    const realpathSpy = vi
      .spyOn(fs, "realpath")
      .mockImplementation(async (p, opts) => {
        if (String(p) === indexDirPath) {
          await fs.rm(indexDirPath, { recursive: true, force: true });
        }
        return realRealpath(p, opts);
      });

    await expect(
      startIndex(vanishStore, { logger: () => {} }),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });
    await expect(
      rebuildIndex(vanishStore, { logger: () => {} }),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });
    realpathSpy.mockRestore();

    // Symlink/junction escape on addMemory surfaces clean INDEX_FAILED without leaking paths
    const symlinkStore = await createCanaryStore();
    const outsideDir = await createCanaryStore();
    const escapedNote: MemoryFile = {
      ...note,
      id: generateId(Date.UTC(2026, 11, 3, 10, 6, 0)),
      project: "linked",
      body: `Escaped ${CANARY}`,
    };
    await fs.writeFile(
      path.join(outsideDir, `${escapedNote.id}.md`),
      serializeMemory(escapedNote),
      "utf8",
    );
    await fs.mkdir(projectsDir(symlinkStore), { recursive: true });
    await fs.symlink(
      outsideDir,
      path.join(projectsDir(symlinkStore), "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const symIdx = track(await openIndex(symlinkStore, { logger: () => {} }));
    await expect(symIdx.addMemory("linked", escapedNote.id)).rejects.toSatisfy(
      (err) => {
        assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
        return true;
      },
    );

    // Forced failure when .index/index.sqlite is replaced by a directory
    // while a canary-named file sits inside projects/alpha/
    const dirBlockedStore = await createCanaryStore();
    await fs.mkdir(projectDir(dirBlockedStore, "alpha"), { recursive: true });
    await fs.writeFile(
      path.join(projectDir(dirBlockedStore, "alpha"), `${CANARY}.md`),
      `body ${CANARY}`,
      "utf8",
    );
    await fs.mkdir(indexFilePath(dirBlockedStore), { recursive: true });
    await expect(
      startIndex(dirBlockedStore, { logger: () => {} }),
    ).rejects.toSatisfy((err) => {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_FAILED);
      return true;
    });

    // Closed index error
    index.close();
    try {
      index.search({ query: CANARY });
      expect.unreachable();
    } catch (err) {
      assertErrorClean(err, INDEX_ERROR_CODES.INDEX_CLOSED);
    }
  });

  it("never leaks store path, memory body, or frontmatter values into skip logs, and writes default logs to stderr only", async () => {
    const store = await createCanaryStore();
    const alphaDir = projectDir(store, "alpha");
    await fs.mkdir(alphaDir, { recursive: true });

    // File with canary in invalid YAML, anchor/alias, tags, writer, flags, and body
    await fs.writeFile(
      path.join(alphaDir, "bad-1.md"),
      `---\nid: "${CANARY}"\nproject: alpha\ntags: ["${CANARY}"]\nwriter: "${CANARY}"\ncreated: 2026-12-03T10:00:00Z\nstatus: active\n---\nSecret body ${CANARY}\n`,
      "utf8",
    );

    // File with YAML syntax error containing canary
    await fs.writeFile(
      path.join(alphaDir, "bad-2.md"),
      `---\nid: *${CANARY}\n---\nBody ${CANARY}\n`,
      "utf8",
    );

    // File with review status containing canary in body and flags
    const reviewId = generateId(Date.UTC(2026, 11, 3, 10, 1, 0));
    await fs.writeFile(
      path.join(alphaDir, `${reviewId}.md`),
      serializeMemory({
        id: reviewId,
        project: "alpha",
        tags: ["tag-one"],
        writer: "claude-code",
        created: "2026-12-03T10:01:00Z",
        status: "review",
        flags: [`flag-${CANARY}`],
        body: `<|im_start|> Held body ${CANARY}`,
      }),
      "utf8",
    );

    // File with valid frontmatter whose id disagrees with filename
    const mismatchId = generateId(Date.UTC(2026, 11, 3, 10, 2, 0));
    await fs.writeFile(
      path.join(alphaDir, "different-name.md"),
      serializeMemory({
        id: mismatchId,
        project: "alpha",
        tags: ["tag-one"],
        writer: "claude-code",
        created: "2026-12-03T10:02:00Z",
        status: "active",
        body: `Mismatch body ${CANARY}`,
      }),
      "utf8",
    );

    // File with project mismatch
    const wrongProjId = generateId(Date.UTC(2026, 11, 3, 10, 3, 0));
    await fs.writeFile(
      path.join(alphaDir, `${wrongProjId}.md`),
      serializeMemory({
        id: wrongProjId,
        project: "beta",
        tags: ["tag-one"],
        writer: "claude-code",
        created: "2026-12-03T10:03:00Z",
        status: "active",
        body: `Wrong project body ${CANARY}`,
      }),
      "utf8",
    );

    // Also add a symlink to an outside directory named with canary
    const outsideCanary = await fs.mkdtemp(
      path.join(os.tmpdir(), `outside-${CANARY}-`),
    );
    tempDirs.push(outsideCanary);
    await fs.symlink(
      outsideCanary,
      path.join(projectsDir(store), "extlink"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const logs: string[] = [];
    const index = track(
      await openIndex(store, { logger: (l) => logs.push(l) }),
    );
    expect(index.list().items).toEqual([]);
    expect(logs).toHaveLength(6);

    for (const line of logs) {
      expect(line).not.toContain(CANARY);
      expect(line.split(/\r|\n/)).toHaveLength(1);
    }

    // Verify defaultIndexLogger writes to stderr only, never stdout
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);

    defaultIndexLogger("[memoir:index] test-line");
    expect(stderrSpy).toHaveBeenCalledWith("[memoir:index] test-line\n");
    expect(stdoutSpy).not.toHaveBeenCalled();
  });
});
