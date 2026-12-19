import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSetup } from "../../src/cli/setup.js";
import { rebuildIndex } from "../../src/index/index.js";
import { recordContact } from "../../src/store/contacts.js";
import { generateId, writeMemoryFile } from "../../src/store/index.js";
import {
  dismissFirstHandoff,
  firstHandoffView,
  handoffCandidates,
  readPolicy,
  toolsInfo,
} from "../../src/ui/data.js";
import {
  CONTINUE_PROMPT,
  firstHandoffLines,
  planFirstHandoff,
  SAVE_PROMPT,
  type HandoffCandidate,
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
      planFirstHandoff(
        handoffCandidates(
          await toolsInfo(store, home, env, "linux"),
          await readPolicy(store),
        ),
      ),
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

  it("prefers the last caller in setup and Home on an existing store", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await setup();
    await recordContact(store, "codex", false);
    const { printed, home: shown } = await setup();
    expect(printed).toEqual(shown);
    expect(printed[0]).toContain("In Codex");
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

  it("never suggests Claude Desktop on a fresh install: it needs its plugin first", async () => {
    await fs.mkdir(path.join(home, ".config", "Claude"), { recursive: true });
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    const { printed, home: shown } = await setup();
    expect(printed).toEqual(shown);
    expect(printed.join("\n")).not.toContain("Claude Desktop");
    expect(printed[1]).toBe(
      `2. In a new Codex (and the ChatGPT app) chat, say: ${CONTINUE_PROMPT}`,
    );
  });

  it("reads write_projects from an existing store and names the shared project", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(
      path.join(store, "permissions.yaml"),
      [
        "version: 1",
        "defaults: { read: false, write: false, projects: [] }",
        "clients:",
        "  cursor: { read: true, write: true, projects: [garden], write_projects: [] }",
        "  codex: { read: true, write: true, projects: [orchard], write_projects: [orchard] }",
        "",
      ].join("\n"),
    );
    const { printed, home: shown } = await setup();
    expect(printed).toEqual(shown);
    // Grok Build may save nowhere and cannot read orchard, so Codex continues in a new chat.
    expect(printed).toEqual([
      `1. In Codex (and the ChatGPT app), say: ${SAVE_PROMPT.replace("this project", "the orchard project")}`,
      `2. In a new Codex (and the ChatGPT app) chat, say: ${CONTINUE_PROMPT.replace("this project", "the orchard project")}`,
    ]);
  });
});

describe("planning the first handoff", () => {
  const app = (
    id: string,
    read: HandoffCandidate["read"],
    write: HandoffCandidate["write"],
    more: Partial<HandoffCandidate> = {},
  ): HandoffCandidate => ({ id, name: id, read, write, ...more });

  it("pairs two apps that can reach every project without naming one", () => {
    expect(planFirstHandoff([app("a", "*", "*"), app("b", "*", "*")])).toEqual({
      save: "a",
      resume: "b",
    });
  });

  it("never pairs apps whose projects do not overlap", () => {
    expect(
      planFirstHandoff([app("a", ["x"], ["x"]), app("b", ["y"], ["y"])]),
    ).toEqual({ save: "a", project: "x" });
  });

  it("narrows to the project both apps share", () => {
    expect(
      planFirstHandoff([app("a", "*", ["x", "y"]), app("b", ["y", "z"], [])]),
    ).toEqual({ save: "a", resume: "b", project: "y" });
  });

  it("offers nothing when no app can save a note it or another can read", () => {
    expect(planFirstHandoff([app("a", ["y"], []), app("b", [], ["x"])])).toBe(
      null,
    );
    expect(planFirstHandoff([])).toBe(null);
  });

  it("suggests Claude Desktop only after a call through its plugin", () => {
    const desktop = (more: Partial<HandoffCandidate>) =>
      app("claude-desktop", "*", "*", more);
    // An old config entry sets lastUsedAt without the plugin.
    expect(
      planFirstHandoff([
        desktop({ lastUsedAt: "2026-12-18T10:00:00Z" }),
        app("b", "*", "*"),
      ]),
    ).toEqual({ save: "b" });
    expect(
      planFirstHandoff([
        app("b", "*", "*"),
        desktop({ pluginUsedAt: "2026-12-18T10:00:00Z" }),
      ]),
    ).toEqual({ save: "claude-desktop", resume: "b" });
  });

  it("puts apps that have called Memoir first, newest first", () => {
    expect(
      planFirstHandoff([
        app("a", "*", "*"),
        app("b", "*", "*", { lastUsedAt: "2026-12-17T10:00:00Z" }),
        app("c", "*", "*", { lastUsedAt: "2026-12-18T10:00:00Z" }),
      ]),
    ).toEqual({ save: "c", resume: "b" });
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

  it("reports a dismissal it could not save", async () => {
    // A file where the .index folder should be makes the write fail on every platform.
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(path.join(store, ".index"), "");
    await expect(dismissFirstHandoff(store)).rejects.toThrow();
  });
});
