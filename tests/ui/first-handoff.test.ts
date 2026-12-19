import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSetup } from "../../src/cli/setup.js";
import { rebuildIndex } from "../../src/index/index.js";
import { generateId, writeMemoryFile } from "../../src/store/index.js";
import {
  dismissFirstHandoff,
  firstHandoffView,
  handoffApps,
  toolsInfo,
} from "../../src/ui/data.js";
import {
  CONTINUE_PROMPT,
  firstHandoffLines,
  SAVE_PROMPT,
} from "../../src/ui/first-handoff.js";

let root: string;
let home: string;
let store: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-first-handoff-"));
  home = path.join(root, "home");
  store = path.join(root, "store");
  await fs.mkdir(home, { recursive: true });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function setup(args: string[] = [], cwd = root) {
  let out = "";
  const env = { MEMOIR_HOME: store, APPDATA: path.join(home, "AppData") };
  const code = await runSetup(["--yes", ...args], {
    env,
    homeDir: home,
    cwd,
    platform: "linux",
    launch: { command: "node", args: ["main.js"] },
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: () => true },
  });
  expect(code).toBe(0);
  const tail = out.split("Try your first handoff:\n")[1];
  return {
    printed: tail ? tail.trimEnd().split("\n") : [],
    // What Home offers for the same store and computer.
    home: firstHandoffLines(
      handoffApps(await toolsInfo(store, home, env, "linux")),
    ),
  };
}

describe("first handoff prompts (D-126)", () => {
  it("setup ends with the same two lines Home shows: save in one app, continue in another", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    const { printed, home: shown } = await setup();
    expect(printed).toEqual(shown);
    expect(printed).toEqual([
      `1. In Grok Build, say: ${SAVE_PROMPT}`,
      `2. In Codex (and the ChatGPT app), say: ${CONTINUE_PROMPT}`,
    ]);
  });

  it("uses a new chat in the same app when only one app is set up", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    const { printed, home: shown } = await setup();
    expect(printed).toEqual(shown);
    expect(printed[1]).toBe(
      `2. In a new Grok Build chat, say: ${CONTINUE_PROMPT}`,
    );
  });

  it("offers nothing when no app may save, as with --scoped outside a project", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    // A folder name that is no project slug, so no project is detected.
    const odd = path.join(root, "!!!");
    await fs.mkdir(odd);
    const { printed, home: shown } = await setup(["--scoped"], odd);
    expect(printed).toEqual([]);
    expect(shown).toEqual([]);
  });
});

describe("Home's first handoff view", () => {
  async function save(tags: string[], writer = "cursor") {
    await writeMemoryFile(store, {
      id: generateId(),
      project: "orchard",
      tags,
      writer,
      created: "2026-12-03T10:00:00Z",
      status: "active",
      body: "Goal: prune the pear trees.",
    });
    await rebuildIndex(store);
  }

  it("finds a handoff in any project, ignoring other notes and outside edits", async () => {
    await fs.mkdir(path.join(store, "projects"), { recursive: true });
    await save([]);
    await save(["handoff"], "external");
    expect((await firstHandoffView(store, true)).handoff).toBeNull();
    await save(["handoff"]);
    expect((await firstHandoffView(store, true)).handoff).toEqual({
      project: "orchard",
    });
  });

  it("remembers a dismissal across launches", async () => {
    await fs.mkdir(path.join(store, ".index"), { recursive: true });
    expect((await firstHandoffView(store, true)).dismissed).toBe(false);
    await dismissFirstHandoff(store);
    expect((await firstHandoffView(store, true)).dismissed).toBe(true);
  });
});
