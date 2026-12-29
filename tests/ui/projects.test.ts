import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAddCommand } from "../../src/cli/add.js";
import { createStoreGit } from "../../src/git/index.js";
import {
  formatCreated,
  generateId,
  writeMemoryFile,
} from "../../src/store/index.js";
import {
  confirmInstruction,
  readStoredNote,
} from "../../src/store/user-actions.js";
import { commitOldHold } from "../git/old-hold-commit.js";
import {
  activity,
  addNote,
  editNote,
  listProjectPage,
  pinNote,
  projectContextText,
} from "../../src/ui/projects.js";

let store: string;
const git = createStoreGit();

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-uiproj-"));
  await fs.mkdir(path.join(store, "projects"));
  await fs.mkdir(path.join(store, "review"));
  execFileSync("git", ["-C", store, "init", "-q"]);
  vi.stubEnv("MEMOIR_HOME", store);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(store, { recursive: true, force: true });
});

const firstId = async (project: string) => {
  const rows = await fs.readdir(path.join(store, "projects", project));
  return rows.map((f) => f.replace(/\.md$/u, ""));
};

describe("UI projects (D-80)", { timeout: 60_000 }, () => {
  it("adds, edits as a replacement, pins as brief, and lists it all", async () => {
    expect(await addNote(store, git, "fec", "We use daily SPX data.")).toEqual({
      outcome: "saved",
    });
    const [id] = await firstId("fec");
    const note = await readStoredNote(store, id!);

    await expect(
      editNote(store, git, id!, "0".repeat(64), "stale edit"),
    ).rejects.toThrow("changed since you opened it");
    expect(
      await editNote(
        store,
        git,
        id!,
        note.bodySha256,
        "We use daily and weekly SPX data.",
      ),
    ).toEqual({ outcome: "saved" });

    let rows = (await listProjectPage(store)).items;
    expect(rows).toEqual([
      // A superseded original is history, not a second visible memory.
      expect.objectContaining({ project: "fec", active: 1, brief: null }),
      expect.objectContaining({ project: "global", active: 0 }),
    ]);
    let text = await projectContextText(store, "fec");
    expect(text.full).toContain("We use daily and weekly SPX data.");
    expect(text.full).not.toContain("- We use daily SPX data.");

    const ids = await firstId("fec");
    const edited = ids.find((x) => x !== id)!;
    const editedNote = await readStoredNote(store, edited);
    expect(await pinNote(store, git, edited, editedNote.bodySha256)).toEqual({
      outcome: "saved",
    });
    rows = (await listProjectPage(store)).items;
    expect(rows[0]!.brief).toBe("We use daily and weekly SPX data.");
    text = await projectContextText(store, "fec");
    expect(text.short.length).toBeLessThanOrEqual(1500);
    expect(text.full).toContain("Brief (user):");

    const log = await activity(store);
    expect(log.length).toBeGreaterThanOrEqual(3);
    expect(log[0]).toMatchObject({ writer: "user" });
  });

  it("lists a hold commit from an older version", async () => {
    const id = generateId();
    const filePath = path.join(store, "review", `${id}.md`);
    await fs.writeFile(filePath, "Held note.\n");
    commitOldHold(store, {
      filePath,
      writer: "cursor",
      id,
      project: "fec",
      flags: ["ignore-instructions"],
    });
    expect(await activity(store)).toEqual([
      {
        writer: "cursor",
        when: expect.any(String),
        what: `hold(cursor): ${id} to review [review]`,
      },
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "lists activity without running a program named in the store's git config",
    async () => {
      const marker = path.join(store, "ran");
      const program = path.join(store, "fake-gpg.sh");
      await fs.writeFile(program, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, {
        mode: 0o755,
      });
      const sh = (args: string[], input = "") =>
        execFileSync("git", ["-C", store, ...args], {
          encoding: "utf8",
          input,
        }).trim();
      sh(["config", "log.showSignature", "true"]);
      sh(["config", "gpg.program", program]);
      const tree = sh(["mktree"]);
      const commit = sh(
        ["hash-object", "-t", "commit", "-w", "--stdin"],
        `tree ${tree}\nauthor user <user@memoir> 0 +0000\ncommitter user <user@memoir> 0 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\nsigned\n`,
      );
      sh(["update-ref", "HEAD", commit]);

      const log = await activity(store);

      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ writer: "user", what: "signed" });
    },
  );

  it("promotes an agent-written instruction without changing its writer", async () => {
    const id = generateId();
    await writeMemoryFile(store, {
      id,
      project: "fec",
      tags: ["instruction"],
      writer: "codex",
      created: formatCreated(new Date()),
      status: "active",
      body: "Run the tests before committing.",
    });
    const shown = await readStoredNote(store, id);
    const result = await confirmInstruction(store, id, shown.bodySha256, {
      git,
    });
    expect(result.commit).not.toBeNull();
    const confirmed = await readStoredNote(store, id);
    expect(confirmed.memory).toMatchObject({
      writer: "codex",
      confirmed_by: "user",
    });
    expect(confirmed.memory.confirmed_at).toBeTruthy();
    const rows = (await listProjectPage(store)).items;
    expect(
      rows.find((row) => row.project === "fec")?.instructions[0],
    ).toMatchObject({
      writer: "codex",
      confirmed: true,
    });
  });

  it("refuses a secret and reports duplicates", async () => {
    await runAddCommand(["Plain fact.", "--project", "p"], { out: () => {} });
    expect(await addNote(store, git, "p", "Plain fact.")).toEqual({
      outcome: "duplicate",
    });
    await expect(
      addNote(store, git, "p", "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
    ).rejects.toThrow("Not saved");
  });
});
