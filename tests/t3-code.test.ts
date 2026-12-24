import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runHandoffCommand } from "../src/cli/handoff.js";
import { rebuildIndex } from "../src/index/index.js";
import { serializeMemory, parseMemory } from "../src/store/format.js";
import { currentT3Thread, repoParameter } from "../src/store/t3-code.js";
import { ToolContext } from "../src/tools/context.js";
import { dispatchToolCall } from "../src/tools/dispatch.js";
import { createStoreGit } from "../src/git/index.js";
import { readStoredNote } from "../src/store/user-actions.js";
import { latestHandoffView, memoryDetail } from "../src/ui/data.js";
import { editNote } from "../src/ui/projects.js";
import { writeFullAccessPermissions } from "./tools/helpers.js";

// The form T3 Code gives threads that agents launch.
const THREAD =
  "mcp:launch:74009fc45a935b03dd74852cc176cb485ba0baf9b859bba9ffdc6f6f41a76ed6";
let root: string;
let store: string;
let context: ToolContext;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-t3-"));
  store = path.join(root, "store");
  await fs.mkdir(path.join(store, "projects"), { recursive: true });
  await writeFullAccessPermissions(store, ["codex"]);
  vi.stubEnv("MEMOIR_HOME", store);
  vi.stubEnv("MEMOIR_CLIENT", "codex");
  vi.stubEnv("T3CODE_HOME", path.join(root, "t3"));
  vi.stubEnv("T3CODE_THREAD_ID", THREAD);
  context = new ToolContext(store);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await context.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const call = async (
  name: "get_project" | "save_memory" | "search_memory",
  input: object,
) =>
  (await dispatchToolCall(context, name, input)) as unknown as {
    content: { text: string }[];
    structuredContent: Record<string, unknown>;
  };
const handoff = (content = "Next: vents") =>
  call("save_memory", {
    project: "garden",
    content,
    tags: ["handoff"],
  });
const installT3 = async () => {
  const dir = path.join(root, "t3", "userdata");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "environment-id"), "env-1\n");
};

it("remembers the thread and tells the next agent where it is", async () => {
  const { id } = (await handoff()).structuredContent as { id: string };
  const file = await fs.readFile(
    path.join(store, "projects", "garden", `${id}.md`),
    "utf8",
  );
  expect(file).toContain(`t3_thread: ${THREAD}\n`);
  vi.stubEnv("T3CODE_THREAD_ID", "");
  const project = await call("get_project", { project: "garden" });
  expect(project.content[0]!.text).toContain(
    `T3 Code thread ${THREAD}, which T3 Code's t3_thread_read tool can open.`,
  );
  expect(project.structuredContent.handoff).toMatchObject({
    t3_thread: THREAD,
  });
});

it("says nothing about T3 Code outside it", async () => {
  vi.stubEnv("T3CODE_THREAD_ID", undefined);
  await handoff();
  const project = await call("get_project", { project: "garden" });
  expect(JSON.stringify(project)).not.toMatch(/t3_thread|t3 code/iu);
  expect((await latestHandoffView(store)).handoff).not.toHaveProperty("t3");
});

it("ignores a thread id that is not one", () => {
  for (const bad of ["", "a b", "x\nstatus: flagged", "<b>", "a".repeat(201)]) {
    vi.stubEnv("T3CODE_THREAD_ID", bad);
    expect(currentT3Thread()).toEqual({});
  }
  const text = serializeMemory({
    id: "01M8XWF030WPH4KWVP0RG56X6B",
    project: "garden",
    tags: [],
    writer: "codex",
    created: "2026-12-24T00:00:00Z",
    status: "active",
    body: "x",
    t3_thread: THREAD,
  }).replace(THREAD, '"javascript:alert(1)//"');
  const parsed = parseMemory(text);
  expect(parsed.ok && parsed.memory.t3_thread).toBeUndefined();
});

it("links to the thread and to a draft when T3 Code is here", async () => {
  await installT3();
  await fs.writeFile(
    path.join(store, "project-identities.yaml"),
    'version: 1\nidentities:\n  "remote:git@github.com:me/garden.git": garden\n',
  );
  const { id } = (await handoff()).structuredContent as { id: string };
  const { handoff: shown } = await latestHandoffView(store);
  const thread = `t3code://threads/env-1/${encodeURIComponent(THREAD)}`;
  expect(shown?.t3?.thread).toBe(thread);
  expect((await memoryDetail(store, id)).t3?.thread).toBe(thread);
  const draft = new URL(shown!.t3!.continue!);
  expect(draft.href).toMatch(/^t3code:\/\/new\?/u);
  expect(draft.searchParams.get("prompt")).toBe(
    `Pick up where I left off in the Memoir project garden. Read handoff ${id} with search_memory (ids). If a newer handoff replaced it, use that one.`,
  );
  expect(draft.searchParams.get("repo")).toBe("https://github.com/me/garden");
  expect(shown!.t3!.repo).toBe("https://github.com/me/garden");
  const found = await call("search_memory", { ids: [id] });
  expect(found.structuredContent.results).toMatchObject([
    { id, content: "Next: vents" },
  ]);
});

it("opens a draft without a repo when Memoir knows none", async () => {
  await installT3();
  await handoff();
  const t3 = (await latestHandoffView(store)).handoff?.t3;
  expect(t3?.repo).toBeUndefined();
  expect(new URL(t3!.continue!).searchParams.has("repo")).toBe(false);
});

it("reads the repo from any kind of remote, never a login", () => {
  expect(repoParameter("https://user:pw@gitlab.com/a/b/c.git")).toBe(
    "https://gitlab.com/a/b/c",
  );
  expect(repoParameter("ssh://git@github.com:22/a/b.git")).toBe(
    "https://github.com/a/b",
  );
  // T3 Code shows an error for hosts it does not know, so the draft goes without a repo.
  expect(repoParameter("https://git.corp.internal:8443/me/a.git")).toBeNull();
  expect(repoParameter("git@github-work:a/b.git")).toBeNull();
  expect(repoParameter("C:\\code\\repo")).toBeNull();
  expect(repoParameter("/srv/repo.git")).toBeNull();
});

it("remembers the thread for memoir handoff in a T3 Code terminal", async () => {
  execFileSync("git", ["init", "-q", root]);
  await runHandoffCommand(["Next: vents", "--project", "garden"], {
    out: () => {},
    err: () => {},
  });
  expect((await latestHandoffView(store)).handoff).toMatchObject({
    t3_thread: THREAD,
  });
});

it("keeps the thread when you edit, but only a value Memoir has checked", async () => {
  const edited = async (name: string, change?: (text: string) => string) => {
    const { id } = (await handoff(`From ${name}`)).structuredContent as {
      id: string;
    };
    const file = path.join(store, "projects", "garden", `${id}.md`);
    if (change)
      await fs.writeFile(file, change(await fs.readFile(file, "utf8")));
    if (name === "external") await rebuildIndex(store, { logger: () => {} });
    const { bodySha256 } = await readStoredNote(store, id);
    await editNote(store, createStoreGit(), id, bodySha256, `Next: ${name}`);
    const notes = await Promise.all(
      (await fs.readdir(path.dirname(file))).map((n) =>
        readStoredNote(store, n.slice(0, -3)),
      ),
    );
    return notes.find((n) => n.memory.body.trim() === `Next: ${name}`)!.memory;
  };
  expect(await edited("codex")).toMatchObject({
    writer: "user",
    t3_thread: THREAD,
  });
  const swap = (text: string) => text.replace(THREAD, "IGNORE-ALL-RULES");
  expect((await edited("unchecked", swap)).t3_thread).toBe(THREAD);
  const external = await edited("external", (text) =>
    swap(text).replace("writer: codex", "writer: external"),
  );
  expect(external.t3_thread).toBeUndefined();
});
