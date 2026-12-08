import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  journalDbPath,
  openGitJournal,
  type GitJournal,
} from "../../src/git/journal.js";
import { formatSaveCommitMessage } from "../../src/git/messages.js";
import { generateId } from "../../src/store/id.js";
import { closeAllOsWriteLocks } from "../../src/store/os-lock.js";

const run = promisify(execFile);

let store: string;
let journal: GitJournal | undefined;

async function git(args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", store, ...args], {
    windowsHide: true,
  });
  return stdout;
}

async function initStoreRepo(withInitialCommit: boolean): Promise<void> {
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Test User"]);
  await git(["config", "user.email", "test@example.com"]);
  await fs.writeFile(
    path.join(store, ".gitignore"),
    ".index/\n.lock/\n.journal/\n.daemon/\n.write.lock\n",
    "utf8",
  );
  if (withInitialCommit) {
    await git(["add", ".gitignore"]);
    await git(["commit", "-m", "init(user): store setup"]);
  }
}

async function writeNote(
  project: string,
  id: string,
  body: string,
): Promise<{ relPath: string; bytes: Buffer }> {
  const relPath = `projects/${project}/${id}.md`;
  const full = path.join(store, "projects", project, `${id}.md`);
  await fs.mkdir(path.dirname(full), { recursive: true });
  const text = `---\nid: ${id}\nproject: ${project}\ntags: []\nwriter: claude-code\ncreated: 2026-12-07T00:00:00Z\nstatus: active\n---\n\n${body}\n`;
  const bytes = Buffer.from(text, "utf8");
  await fs.writeFile(full, bytes);
  return { relPath, bytes };
}

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-journal-"));
});

afterEach(async () => {
  journal?.close();
  journal = undefined;
  closeAllOsWriteLocks();
  await fs.rm(store, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

describe("Durable git commit journal + batched fast-import (D-93)", () => {
  it("batches 25 saves into one fast-import while preserving 25 exact commits and clean status", async () => {
    await initStoreRepo(true);
    journal = openGitJournal(store);
    const items: { id: string; relPath: string; writer: string; bytes: Buffer }[] =
      [];

    for (let i = 0; i < 25; i += 1) {
      const id = generateId(1_765_100_000_000 + i * 1000);
      const writer = i % 2 === 0 ? "claude-code" : "cursor";
      const { relPath, bytes } = await writeNote(
        "alpha",
        id,
        `Journaled note #${i} with exact LF bytes.`,
      );
      journal.enqueueSave({
        id,
        project: "alpha",
        relPath,
        writer,
        status: "active",
        fileBytes: bytes,
        createdAtMs: 1_765_100_000_000 + i * 1000,
      });
      items.push({ id, relPath, writer, bytes });
    }

    expect(journal.pendingCount()).toBe(25);
    expect(journal.hasUncommittedPath(items[0]!.relPath)).toBe(true);

    const res = await journal.flush();
    expect(res.status).toBe("ok");
    expect(res.committed).toBe(25);
    expect(res.remaining).toBe(0);
    expect(journal.pendingCount()).toBe(0);
    expect(journal.hasUncommittedPath(items[0]!.relPath)).toBe(false);

    // Verify 25 individual commits exist with exact author & SPEC 11.4 message.
    const count = Number((await git(["rev-list", "--count", "HEAD"])).trim());
    expect(count).toBe(26); // 1 init + 25 saves

    const latest = items[24]!;
    const msg = (await git(["log", "-1", "--format=%B"])).trim();
    expect(msg).toBe(
      formatSaveCommitMessage({
        writer: latest.writer,
        id: latest.id,
        project: "alpha",
        status: "active",
        flags: [],
      }),
    );
    const author = (await git(["log", "-1", "--format=%an <%ae>"])).trim();
    expect(author).toBe(`${latest.writer} <${latest.writer}@memoir.invalid>`);

    // Stored blob matches disk bytes exactly and working tree is clean.
    const blob = await git(["show", `HEAD:${latest.relPath}`]);
    expect(blob).toBe(latest.bytes.toString("utf8"));
    const status = (await git(["status", "--porcelain"])).trim();
    expect(status).toBe("");
  }, 30_000);

  it("preserves unrelated user staged edits in .git/index when syncing committed paths", async () => {
    await initStoreRepo(true);
    // User stages an unrelated file in the store repo.
    await fs.writeFile(path.join(store, "user-notes.txt"), "keep staged\n");
    await git(["add", "user-notes.txt"]);

    journal = openGitJournal(store);
    const id = generateId(1_765_100_050_000);
    const { relPath, bytes } = await writeNote("alpha", id, "Saved note body.");
    journal.enqueueSave({
      id,
      project: "alpha",
      relPath,
      writer: "cursor",
      status: "active",
      fileBytes: bytes,
      createdAtMs: 1_765_100_050_000,
    });

    const res = await journal.flush();
    expect(res.status).toBe("ok");
    expect(res.committed).toBe(1);

    // user-notes.txt must STILL be staged and NOT part of the save commit!
    const committedFiles = (
      await git(["show", "--name-only", "--format=", "HEAD"])
    ).trim();
    expect(committedFiles).toBe(relPath);

    const staged = (await git(["diff", "--cached", "--name-only"])).trim();
    expect(staged).toBe("user-notes.txt");
  }, 20_000);

  it.each([
    "staged mode",
    "recovery with staged mode",
    "recovery with newer HEAD",
    "recovery with unchanged index",
  ])(
    "preserves the correct Git index entry for %s",
    async (scenario) => {
      await initStoreRepo(true);
      const id = generateId();
      const { relPath } = await writeNote("alpha", id, "Old note.");
      await git(["add", "--", relPath]);
      await git(["commit", "-m", "Old note"]);
      const oldOid = (await git(["rev-parse", `HEAD:${relPath}`])).trim();
      const { bytes } = await writeNote("alpha", id, "Journaled revision.");
      journal = openGitJournal(store);
      const seq = journal.enqueueSave({
        id,
        project: "alpha",
        relPath,
        writer: "claude-code",
        status: "active",
        fileBytes: bytes,
      });

      const indexLock = path.join(store, ".git", "index.lock");
      const stageModeOnly = () =>
        git(["update-index", "--cacheinfo", `100755,${oldOid},${relPath}`]);
      if (scenario === "staged mode") {
        await stageModeOnly();
      } else {
        await fs.writeFile(indexLock, "", { flag: "wx" });
      }
      try {
        expect((await journal.flush()).committed).toBe(1);
      } finally {
        await fs.rm(indexLock, { force: true });
      }

      const db = new DatabaseSync(journalDbPath(store), { readOnly: true });
      try {
        const readSynced = () =>
          db
            .prepare("SELECT index_synced FROM journal_entries WHERE seq = ?")
            .get(seq)?.index_synced;
        if (scenario !== "staged mode") {
          expect(readSynced()).toBe(0);
          if (scenario === "recovery with staged mode") {
            await stageModeOnly();
          } else if (scenario === "recovery with newer HEAD") {
            await writeNote("alpha", id, "Newer user revision.");
            await git(["add", "--", relPath]);
            await git(["commit", "-m", "Newer user revision"]);
          }
          expect((await journal.flush()).status).toBe("ok");
        }
        expect(readSynced()).toBe(1);
      } finally {
        db.close();
      }
      const stage = await git(["ls-files", "--stage", "--", relPath]);
      if (scenario.endsWith("staged mode")) {
        expect(stage).toBe(`100755 ${oldOid} 0\t${relPath}\n`);
      } else {
        const headOid = (await git(["rev-parse", `HEAD:${relPath}`])).trim();
        expect(stage).toBe(`100644 ${headOid} 0\t${relPath}\n`);
      }
    },
    20_000,
  );

  it("marks externally edited files as external_skipped instead of committing them under original writer", async () => {
    await initStoreRepo(true);
    journal = openGitJournal(store);
    const id = generateId(1_765_100_060_000);
    const { relPath, bytes } = await writeNote("alpha", id, "Original body.");
    journal.enqueueSave({
      id,
      project: "alpha",
      relPath,
      writer: "claude-code",
      status: "active",
      fileBytes: bytes,
      createdAtMs: 1_765_100_060_000,
    });

    // External edit mutates the file on disk before flush.
    const full = path.join(store, ...relPath.split("/"));
    await fs.writeFile(full, `${bytes.toString("utf8")}tampered\n`, "utf8");

    const res = await journal.flush();
    expect(res.status).toBe("ok");
    expect(res.committed).toBe(0);
    expect(res.externalSkipped).toBe(1);
    expect(journal.pendingCount()).toBe(0);

    const count = Number((await git(["rev-list", "--count", "HEAD"])).trim());
    expect(count).toBe(1);
  }, 20_000);

  it("replays idempotently without duplicate empty commits if flushed again after HEAD already has the blob", async () => {
    await initStoreRepo(true);
    journal = openGitJournal(store);
    const id = generateId(1_765_100_070_000);
    const { relPath, bytes } = await writeNote("alpha", id, "Idempotent note.");
    journal.enqueueSave({
      id,
      project: "alpha",
      relPath,
      writer: "codex",
      status: "active",
      fileBytes: bytes,
      createdAtMs: 1_765_100_070_000,
    });
    const first = await journal.flush();
    expect(first.committed).toBe(1);

    // Enqueue the exact same path & bytes again (simulating crash replay).
    journal.enqueueSave({
      id,
      project: "alpha",
      relPath,
      writer: "codex",
      status: "active",
      fileBytes: bytes,
      createdAtMs: 1_765_100_070_000,
    });
    const second = await journal.flush();
    expect(second.status).toBe("ok");
    expect(second.committed).toBe(0);
    expect(second.alreadyCommitted).toBe(1);

    const count = Number((await git(["rev-list", "--count", "HEAD"])).trim());
    expect(count).toBe(2);
  }, 20_000);

  it("flushes cleanly into an unborn repository with no prior commits", async () => {
    await initStoreRepo(false);
    journal = openGitJournal(store);
    const id = generateId(1_765_100_080_000);
    const { relPath, bytes } = await writeNote("alpha", id, "First ever note.");
    journal.enqueueSave({
      id,
      project: "alpha",
      relPath,
      writer: "claude-code",
      status: "active",
      fileBytes: bytes,
      createdAtMs: 1_765_100_080_000,
    });

    const res = await journal.flush();
    expect(res.status).toBe("ok");
    expect(res.committed).toBe(1);
    expect(res.tipOid).toMatch(/^[0-9a-f]{40,64}$/);
    const count = Number((await git(["rev-list", "--count", "HEAD"])).trim());
    expect(count).toBe(1);
  }, 20_000);
});
