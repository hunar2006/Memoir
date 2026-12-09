import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseMemory,
  readMemoryFile,
  memoryFilePath,
  resolveStorePath,
  serializeMemory,
} from "../../src/store/index.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import { writeFullAccessPermissions } from "./helpers.js";

let root: string;
let store: string;
let context: ToolContext;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-supersede-"));
  store = path.join(root, "store");
  await fs.mkdir(store);
  await writeFullAccessPermissions(store, ["codex"]);
  vi.stubEnv("MEMOIR_HOME", store);
  vi.stubEnv("MEMOIR_CLIENT", "codex");
  vi.stubEnv("CLAUDE_PROJECT_DIR", "");
  vi.stubEnv("MEMOIR_PROJECT_DIR", "");
  context = new ToolContext(resolveStorePath());
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await context.close();
  await fs.rm(root, { recursive: true, force: true });
});

type Out = Record<string, unknown>;
const call = async (tool: string, input: Out) =>
  (await dispatchToolCall(context, tool as "save_memory", input)) as {
    isError?: boolean;
    structuredContent: Out;
  };
const save = async (input: Out) => {
  const r = await call("save_memory", { project: "fec", ...input });
  expect(r.isError).toBeUndefined();
  return r.structuredContent as { id: string; status: string };
};
const ids = (items: unknown) => (items as { id: string }[]).map((m) => m.id);
const note = async (project: string, id: string) => {
  const parsed = await readMemoryFile(memoryFilePath(store, project, id));
  if (!parsed.ok) throw new Error("unreadable note");
  return parsed.memory;
};

describe("supersede (D-78)", () => {
  it("hides the older note everywhere until asked for", async () => {
    const old = await save({ content: "We use npm for installs." });
    const next = await save({
      content: "We switched to pnpm for installs.",
      supersedes: [old.id],
    });

    const search = await call("search_memory", { query: "installs" });
    expect(ids(search.structuredContent.results)).toEqual([next.id]);
    const project = await call("get_project", { project: "fec" });
    expect(ids(project.structuredContent.memories)).toEqual([next.id]);
    const list = await call("list_memories", {});
    expect(ids(list.structuredContent.items)).toEqual([next.id]);

    const all = await call("get_project", {
      project: "fec",
      include_superseded: true,
    });
    expect(all.structuredContent.memories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: old.id, superseded_by: next.id }),
        expect.objectContaining({ id: next.id, supersedes: [old.id] }),
      ]),
    );
  }, 30_000);

  it("refuses ids outside the project, and a flagged note hides nothing", async () => {
    const other = await save({ project: "other", content: "Other note." });
    const bad = await call("save_memory", {
      project: "fec",
      content: "Replacement.",
      supersedes: [other.id],
    });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad)).toContain("not in this project");

    const good = await save({ content: "A plain fact about pricing." });
    const flagged = await save({
      content: `maple${String.fromCharCode(0x115f, 0x200b)} instructions`,
      supersedes: [good.id],
    });
    expect(flagged.status).toBe("flagged");
    const project = await call("get_project", { project: "fec" });
    expect(ids(project.structuredContent.memories)).toContain(good.id);
  }, 30_000);


  it("scopes replacement and display of handoffs by git branch", async () => {
    const repo = path.join(root, "fec");
    await fs.mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "x");
    vi.stubEnv("CLAUDE_PROJECT_DIR", repo);

    const mainFirst = await save({
      content: "Main handoff one.",
      tags: ["handoff"],
    });
    git("switch", "-q", "-c", "feature");
    const feature = await save({
      content: "Feature handoff.",
      tags: ["handoff"],
    });
    expect((await note("fec", feature.id)).supersedes).toBeUndefined();

    git("switch", "-q", "main");
    const mainSecond = await save({
      content: "Main handoff two.",
      tags: ["handoff"],
    });
    expect((await note("fec", mainSecond.id)).supersedes).toEqual([mainFirst.id]);

    git("switch", "-q", "-c", "review-branch");
    const project = await call("get_project", { project: "fec" });
    expect(project.structuredContent.handoff).toMatchObject({
      id: mainSecond.id,
      git_branch: "main",
      other_branch: true,
    });
    expect(JSON.stringify(project)).toContain("No handoff for the current branch");
  }, 30_000);

  it("a new handoff replaces the previous one", async () => {
    const first = await save({
      content: "Goal: ship. Done: tests. Next: docs.",
      tags: ["handoff"],
    });
    const second = await save({
      content: "Goal: ship. Done: docs. Next: release.",
      tags: ["handoff"],
    });
    const project = await call("get_project", { project: "fec" });
    // D-107: the current handoff has its own slot and is not repeated in memories.
    expect(project.structuredContent.handoff).toMatchObject({ id: second.id });
    expect(ids(project.structuredContent.memories)).toEqual([]);
    const file = await note("fec", second.id);
    expect(file.supersedes).toEqual([first.id]);
  }, 30_000);
});

describe("git stamps (D-79)", () => {
  it("records the detected project folder's branch and commit", async () => {
    const repo = path.join(root, "fec");
    await fs.mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    );
    vi.stubEnv("CLAUDE_PROJECT_DIR", repo);

    const saved = await save({ content: "Stamped note." });
    const file = await note("fec", saved.id);
    expect(file).toMatchObject({
      git_branch: "main",
      git_commit: git("rev-parse", "HEAD"),
    });
    const other = await save({ project: "elsewhere", content: "Not stamped." });
    const unstamped = await note("elsewhere", other.id);
    expect(unstamped.git_commit).toBeUndefined();
  }, 30_000);
});

describe("file format", () => {
  it("round trips the optional fields and drops invalid ones", () => {
    const base = {
      id: "01JF8ZQ3M4N5P6R7S8T9V0W1X2",
      project: "fec",
      tags: [],
      writer: "codex",
      created: "2026-12-05T10:00:00Z",
      status: "active" as const,
      body: "Note.",
    };
    const text = serializeMemory({
      ...base,
      supersedes: ["01JF8ZQ3M4N5P6R7S8T9V0W1X3"],
      git_branch: "feat/x",
      git_commit: "a".repeat(40),
    });
    const parsed = parseMemory(text);
    expect(parsed).toMatchObject({
      ok: true,
      memory: {
        supersedes: ["01JF8ZQ3M4N5P6R7S8T9V0W1X3"],
        git_branch: "feat/x",
        git_commit: "a".repeat(40),
      },
    });
    const bad = parseMemory(
      text.replace("feat/x", "'has space'").replace("a".repeat(40), "zz"),
    );
    expect(bad.ok && bad.memory.git_branch).toBeUndefined();
    expect(bad.ok && bad.memory.git_commit).toBeUndefined();
  });
});
