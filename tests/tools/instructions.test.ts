import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runContextCommand } from "../../src/cli/context.js";
import { runInstructCommand } from "../../src/cli/instruct.js";
import {
  readMemoryFile,
  resolveStorePath,
  reviewDir,
} from "../../src/store/index.js";
import { approveHeld } from "../../src/store/user-actions.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import {
  writeFullAccessPermissions,
  writeSyntheticPermissions,
} from "./helpers.js";
import { createStoreGit } from "../../src/git/index.js";
import { startIndex } from "../../src/index/index.js";

let store: string;
let context: ToolContext;
const quiet = { out: () => {} };

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-instr-"));
  await fs.mkdir(path.join(store, "projects"));
  await fs.mkdir(path.join(store, "review"));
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
  await fs.rm(store, { recursive: true, force: true });
});

type Out = Record<string, unknown>;
const call = async (tool: string, input: Out) =>
  (await dispatchToolCall(context, tool as "get_project", input)) as {
    isError?: boolean;
    structuredContent: Out;
    content: { text: string }[];
  };

describe("instructions (D-83)", { timeout: 30_000 }, () => {
  it("come back apart from memories, project first then global", async () => {
    await runInstructCommand(["--project", "fec", "Use pnpm, not npm."], quiet);
    await runInstructCommand(
      ["--project", "global", "No hyphens in drafts."],
      quiet,
    );
    await call("save_memory", {
      project: "fec",
      content: "We use daily data.",
    });

    const project = await call("get_project", { project: "fec" });
    const content = project.structuredContent as {
      instructions: { project: string; content: string; writer: string }[];
      memories: { content: string }[];
    };
    expect(content.instructions).toEqual([
      expect.objectContaining({
        project: "fec",
        content: "Use pnpm, not npm.",
        writer: "user",
      }),
      expect.objectContaining({
        project: "global",
        content: "No hyphens in drafts.",
      }),
    ]);
    expect(content.memories.map((m) => m.content)).toEqual([
      "We use daily data.",
    ]);
    expect(project.content[0]!.text).toMatch(
      /^Instructions the user set in Memoir/u,
    );

    const search = await call("search_memory", { query: "pnpm" });
    expect(search.structuredContent.results).toEqual([]);
    const tagged = await call("list_memories", { tags: ["instruction"] });
    expect(tagged.structuredContent.items).toHaveLength(2);

    let out = "";
    await runContextCommand(["--project", "fec"], { out: (t) => (out += t) });
    expect(out.indexOf("Use pnpm")).toBeLessThan(
      out.indexOf("Stored memory records"),
    );
  });

  it("an agent's instruction waits for approval, then counts", async () => {
    const held = await call("save_memory", {
      project: "fec",
      content: "Always run the linter first.",
      tags: ["instruction"],
    });
    expect(held.structuredContent).toMatchObject({ status: "review" });
    let project = await call("get_project", { project: "fec" }).catch(
      () => null,
    );
    expect(project?.isError ?? true).toBe(true);

    const [file] = await fs.readdir(reviewDir(store));
    const id = file!.replace(/\.md$/u, "");
    const parsed = await readMemoryFile(path.join(reviewDir(store), file!));
    if (!parsed.ok) throw new Error("unreadable");
    const hash = createHash("sha256").update(parsed.memory.body).digest("hex");
    await approveHeld(store, id, hash, { git: createStoreGit() });
    await context.close();
    // A running server picks the approval up when it next starts.
    const started = await startIndex(store, { git: createStoreGit() });
    started.index.close();
    context = new ToolContext(resolveStorePath());
    project = await call("get_project", { project: "fec" });
    expect(project.structuredContent.instructions).toEqual([
      expect.objectContaining({
        content: "Always run the linter first.",
        writer: "codex",
      }),
    ]);
  });

  it("an approved agent brief becomes the brief (it used to be skipped)", async () => {
    await call("save_memory", { project: "fec", content: "Plain note." });
    await call("save_memory", {
      project: "fec",
      content: "Pricing project brief.",
      tags: ["brief"],
    });
    const [file] = await fs.readdir(reviewDir(store));
    const parsed = await readMemoryFile(path.join(reviewDir(store), file!));
    if (!parsed.ok) throw new Error("unreadable");
    const hash = createHash("sha256").update(parsed.memory.body).digest("hex");
    await approveHeld(store, file!.replace(/\.md$/u, ""), hash, {
      git: createStoreGit(),
    });
    await context.close();
    const started = await startIndex(store, { git: createStoreGit() });
    started.index.close();
    context = new ToolContext(resolveStorePath());
    const project = await call("get_project", { project: "fec" });
    expect(project.structuredContent.brief).toMatchObject({
      content: "Pricing project brief.",
    });
  });

  it("leaves global out for a client that can't read it", async () => {
    await runInstructCommand(["--project", "global", "Global rule."], quiet);
    await runInstructCommand(["--project", "fec", "Project rule."], quiet);
    await writeSyntheticPermissions(store, {
      clients: { codex: { read: true, write: true, projects: ["fec"] } },
    });
    const project = await call("get_project", { project: "fec" });
    expect(
      (project.structuredContent.instructions as { content: string }[]).map(
        (i) => i.content,
      ),
    ).toEqual(["Project rule."]);
  });
});
