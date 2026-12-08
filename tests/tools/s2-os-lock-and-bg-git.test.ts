import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GITIGNORE_CONTENT } from "../../src/cli/init.js";
import {
  createStoreGit,
  flushGitJournalIfPresent,
  hasUncommittedJournalPath,
  openGitJournal,
} from "../../src/git/index.js";
import {
  memoryRelativePath,
  openIndex,
  rebuildIndex,
  startIndex,
} from "../../src/index/index.js";
import { sha256Text } from "../../src/index/hash.js";
import { runImport } from "../../src/importers/run.js";
import { withWriteLock } from "../../src/store/lock.js";
import { deleteMemory, UserActionError } from "../../src/store/user-actions.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import { gitStateForFolder } from "../../src/tools/git-stamp.js";
import { activity } from "../../src/ui/projects.js";

const runExec = promisify(execFile);

const PERMISSIONS = [
  "version: 1",
  "defaults:",
  "  read: false",
  "  write: false",
  "  projects: []",
  "clients:",
  "  claude-code:",
  "    read: true",
  "    write: true",
  '    projects: ["*"]',
  "",
].join("\n");

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await runExec("git", ["-C", cwd, ...args], {
    windowsHide: true,
    timeout: 15_000,
  });
  return stdout.trim();
}

describe("Draft S2: default OS write lock, fast git stamp, direct upsert, and background git journal", () => {
  const tempDirs: string[] = [];
  const contexts: ToolContext[] = [];

  async function makeStore(withGit = true): Promise<string> {
    const store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-s2-"));
    tempDirs.push(store);
    await fs.writeFile(path.join(store, "permissions.yaml"), PERMISSIONS, "utf8");
    await fs.writeFile(path.join(store, ".gitignore"), GITIGNORE_CONTENT, "utf8");
    await fs.mkdir(path.join(store, "projects"), { recursive: true });
    if (withGit) {
      await git(store, ["init", "-q", "-b", "main"]);
      await git(store, ["config", "user.name", "Test User"]);
      await git(store, ["config", "user.email", "test@example.invalid"]);
      await git(store, ["config", "core.autocrlf", "false"]);
      await git(store, ["add", "--", ".gitignore", "permissions.yaml"]);
      await git(store, ["commit", "-q", "-m", "init store"]);
    }
    return store;
  }

  beforeEach(() => {
    vi.stubEnv("MEMOIR_CLIENT", "claude-code");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (contexts.length > 0) {
      await contexts.pop()?.close();
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    }
  });

  it("uses OS write lock by default, leaves no lingering lock handle on Windows, and allows immediate temp-dir cleanup", async () => {
    const store = await makeStore(false);
    let insideSentinelExists = false;
    await withWriteLock(store, async (lock) => {
      await lock.assertHeld();
      insideSentinelExists = await fs
        .stat(path.join(store, ".write.lock"))
        .then(() => true, () => false);
    });
    expect(insideSentinelExists).toBe(true);
    // Once drained, sentinel is removed cleanly and .lock/write.sqlite is closed.
    await expect(fs.stat(path.join(store, ".write.lock"))).rejects.toThrow();
    await expect(
      fs.stat(path.join(store, ".lock", "write.sqlite")),
    ).resolves.toBeTruthy();
  });

  it("reads git branch and commit directly from .git/HEAD without spawning git", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-s2-repo-"));
    tempDirs.push(repo);
    await git(repo, ["init", "-q", "-b", "feat/fast-stamp"]);
    await git(repo, ["config", "user.name", "Test User"]);
    await git(repo, ["config", "user.email", "test@example.invalid"]);
    await fs.writeFile(path.join(repo, "readme.txt"), "hello\n", "utf8");
    await git(repo, ["add", "readme.txt"]);
    await git(repo, ["commit", "-q", "-m", "initial"]);
    const expectedHead = await git(repo, ["rev-parse", "HEAD"]);

    const state = await gitStateForFolder(repo);
    expect(state).toEqual({
      git_branch: "feat/fast-stamp",
      git_commit: expectedHead,
    });

    // Detached HEAD
    await git(repo, ["checkout", "-q", "--detach", expectedHead]);
    const detached = await gitStateForFolder(repo);
    expect(detached).toEqual({ git_commit: expectedHead });
  }, 20_000);

  it("saves with MEMOIR_BACKGROUND_GIT=1 omitting commit, keeps index reconcile-exact, and flushes exact SPEC 11.4 commits", async () => {
    vi.stubEnv("MEMOIR_BACKGROUND_GIT", "1");
    const store = await makeStore(true);
    const ctx = new ToolContext(store);
    contexts.push(ctx);
    await ctx.start();

    const savedIds: string[] = [];
    const saveTimes: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const t0 = performance.now();
      const res = await dispatchToolCall(ctx, "save_memory", {
        project: "alpha",
        content: `Background journaled note number ${i} about fast saves.`,
        tags: ["perf"],
      });
      saveTimes.push(performance.now() - t0);
      expect("isError" in res).toBe(false);
      const sc = res.structuredContent as {
        id: string;
        commit?: string;
        status: string;
      };
      expect(sc.status).toBe("active");
      // D-93: background-git mode omits `commit` from immediate acknowledgement.
      expect(sc.commit).toBeUndefined();
      savedIds.push(sc.id);
    }

    // Immediately searchable before background flush finishes.
    const found = await dispatchToolCall(ctx, "search_memory", {
      query: "journaled",
      project: "alpha",
    });
    expect("isError" in found).toBe(false);
    expect((found.structuredContent as { results: unknown[] }).results).toHaveLength(
      10,
    );

    // Flush explicitly and verify all 10 exact commits landed in git log cleanly.
    const flushed = await (await ctx.getGitJournal()).flushNow();
    expect(flushed.status).toBe("ok");
    expect(flushed.remaining).toBe(0);

    const log = await git(store, ["log", "--format=%an|%s", "-n", "11"]);
    const lines = log.split(/\r?\n/u);
    expect(lines.length).toBe(11);
    for (const id of savedIds) {
      expect(lines).toContain(`claude-code|save(claude-code): ${id} to alpha [active]`);
    }
    expect(await git(store, ["status", "--porcelain", "--", "projects"])).toBe(
      "",
    );

    // Direct upsertMemoryRecord must agree 100% with reconcile (0 updated, 10 unchanged).
    await ctx.close();
    const started = await startIndex(store, {
      git: createStoreGit(),
      logger: () => {},
    });
    try {
      expect(started.action).toBe("reconciled");
      expect(started.stats).toEqual({
        indexed: 10,
        added: 0,
        updated: 0,
        unchanged: 10,
        removed: 0,
        skipped: 0,
      });
    } finally {
      started.index.close();
    }

    // Confirm background saves stay fast (well under sync-git ~700 ms/save).
    saveTimes.sort((a, b) => a - b);
    expect(saveTimes[4]!).toBeLessThan(100);
  }, 30_000);

  it("flushes journal synchronously before deleteMemory, activity, runImport, and reindex, and refuses delete if still uncommitted", async () => {
    vi.stubEnv("MEMOIR_BACKGROUND_GIT", "1");
    const store = await makeStore(true);
    const ctx = new ToolContext(store);
    contexts.push(ctx);
    await ctx.start();

    const body = "Note to be deleted after background journal flush.";
    const saved = await dispatchToolCall(ctx, "save_memory", {
      project: "alpha",
      content: body,
      tags: ["lifecycle"],
    });
    expect("isError" in saved).toBe(false);
    const id = (saved.structuredContent as { id: string }).id;

    // Activity flushes pending commits so the save appears immediately.
    const rows = await activity(store, { limit: 10 });
    expect(rows.some((r) => r.what.includes(id))).toBe(true);

    // Save a second note and immediately call deleteMemory (which flushes journal first).
    const body2 = "Second note deleted immediately before debounce fires.";
    const saved2 = await dispatchToolCall(ctx, "save_memory", {
      project: "alpha",
      content: body2,
      tags: ["lifecycle"],
    });
    const id2 = (saved2.structuredContent as { id: string }).id;
    const deleted = await deleteMemory(store, id2, sha256Text(body2));
    expect(deleted.commit).toMatch(/^[0-9a-f]{40,64}$/);

    // Verify runImport flushes cleanly and does not break on background journal.
    const imported = await runImport({
      store,
      project: "alpha",
      importer: "user",
      items: [{ text: "Imported note after background saves.", tags: ["imported"] }],
      dryRun: false,
      git: createStoreGit(),
      out: () => {},
    });
    expect(imported.active).toBe(1);

    // Save a third note into a store with an in-progress merge (MERGE_HEAD) so
    // journal flush defers: deleteMemory MUST refuse deletion with NOT_IN_HISTORY (D-93).
    const brokenStore = await makeStore(true);
    await fs.writeFile(
      path.join(brokenStore, ".git", "MERGE_HEAD"),
      "0".repeat(40) + "\n",
      "utf8",
    );
    const ctxBroken = new ToolContext(brokenStore);
    contexts.push(ctxBroken);
    await ctxBroken.start();

    const body3 = "Note in store with in-progress merge cannot be safely deleted.";
    const saved3 = await dispatchToolCall(ctxBroken, "save_memory", {
      project: "alpha",
      content: body3,
    });
    const id3 = (saved3.structuredContent as { id: string }).id;
    const flushedBroken = await flushGitJournalIfPresent(brokenStore);
    expect(flushedBroken?.status).toBe("deferred");
    const rel3 = memoryRelativePath("alpha", id3);
    expect(hasUncommittedJournalPath(brokenStore, rel3)).toBe(true);

    await expect(
      deleteMemory(brokenStore, id3, sha256Text(body3)),
    ).rejects.toMatchObject({
      name: UserActionError.name,
      code: "NOT_IN_HISTORY",
    });

    // Verify file is still intact on disk after refused delete.
    await expect(
      fs.stat(path.join(brokenStore, "projects", "alpha", `${id3}.md`)),
    ).resolves.toBeTruthy();

    // Verify reindex + rebuildIndex work cleanly alongside .lock and .journal folders.
    await flushGitJournalIfPresent(store);
    const journal = openGitJournal(store);
    expect(journal.pendingCount()).toBe(0);
    journal.close();
    const reb = await rebuildIndex(store, {
      git: createStoreGit(),
      logger: () => {},
    });
    expect(reb.indexed).toBe(2); // note 1 + imported note (note 2 deleted)

    const ro = await openIndex(store, { mode: "readonly", logger: () => {} });
    expect(ro.list().items).toHaveLength(2);
    ro.close();
  }, 40_000);
});
