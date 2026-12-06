import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runLinkCommand } from "../../src/cli/link.js";
import {
  detectProject,
  folderSlug,
  readLinks,
  resolveStorePath,
  serverCandidates,
  writeLink,
} from "../../src/store/index.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import { writeFullAccessPermissions } from "../tools/helpers.js";

let root: string;
let store: string;
let repo: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-links-"));
  store = path.join(root, "store");
  repo = path.join(root, "code", "My Repo");
  await fs.mkdir(path.join(store, "projects"), { recursive: true });
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  await fs.mkdir(path.join(repo, "src", "deep"), { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

const fromFolder = (folder: string, explicit = true) =>
  detectProject(store, [{ folder, explicit, source: "test" }]);

describe("project detection (D-74)", () => {
  it("walks up to the git top level and slugs its name", async () => {
    const found = await fromFolder(path.join(repo, "src", "deep"), false);
    expect(found).toMatchObject({ ok: true, project: "my-repo", folder: repo });
  });

  it("prefers a link, and refuses an auto slug another folder is linked to", async () => {
    await writeLink(store, repo, "memoir");
    expect(await fromFolder(path.join(repo, "src"))).toMatchObject({
      ok: true,
      project: "memoir",
    });
    expect([...(await readLinks(store)).values()]).toEqual(["memoir"]);

    const other = path.join(root, "elsewhere", "memoir");
    await fs.mkdir(path.join(other, ".git"), { recursive: true });
    const clash = await fromFolder(other);
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.reason).toContain("memoir link");

    await writeLink(store, repo, null);
    expect((await readLinks(store)).size).toBe(0);
  });

  it("uses the server's working folder only inside git", async () => {
    const plain = path.join(root, "plain");
    await fs.mkdir(plain);
    expect((await fromFolder(plain, false)).ok).toBe(false);
    expect(await fromFolder(plain, true)).toMatchObject({ project: "plain" });
    const order = serverCandidates(
      { MEMOIR_PROJECT_DIR: "/a", CLAUDE_PROJECT_DIR: "/b" },
      "/c",
    ).map((c) => c.folder);
    expect(order).toEqual(["/a", "/b", "/c"]);
  });

  it("turns folder names into slugs or gives up", () => {
    expect(folderSlug("/x/Memoir_App v2")).toBe("memoir-app-v2");
    expect(folderSlug("/x/___")).toBeNull();
    expect(folderSlug("/x/con")).toBeNull();
  });
});

describe("tools with the project left out", () => {
  let context: ToolContext;
  beforeEach(async () => {
    await writeFullAccessPermissions(store, ["claude-code"]);
    vi.stubEnv("MEMOIR_HOME", store);
    vi.stubEnv("MEMOIR_CLIENT", "claude-code");
    context = new ToolContext(resolveStorePath());
  });
  afterEach(() => context.close());

  it("save_memory and get_project use the detected project", async () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", path.join(repo, "src"));
    const saved = await dispatchToolCall(context, "save_memory", {
      content: "Detected project note.",
    });
    expect(saved.structuredContent).toMatchObject({ project: "my-repo" });
    const project = await dispatchToolCall(context, "get_project", {});
    expect(project.structuredContent).toMatchObject({ project: "my-repo" });
  }, 30_000);

  it("explains what to do when nothing is detected", async () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", "");
    vi.stubEnv("MEMOIR_PROJECT_DIR", "");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const failed = await dispatchToolCall(context, "save_memory", {
      content: "No project anywhere.",
    });
    expect(failed).toMatchObject({ isError: true });
    expect(JSON.stringify(failed)).toContain("memoir link");
  });
});

describe("memoir link", () => {
  it("links, shows and removes", async () => {
    vi.stubEnv("MEMOIR_HOME", store);
    let out = "";
    const io = { out: (t: string) => (out += t), cwd: path.join(repo, "src") };
    expect(await runLinkCommand(["fec"], io)).toBe(0);
    expect(out).toContain(`Linked ${repo} to project fec`);
    out = "";
    expect(await runLinkCommand([], io)).toBe(0);
    expect(out).toContain("Project fec for");
    expect(await runLinkCommand(["--remove"], io)).toBe(0);
    expect(await runLinkCommand(["Bad Name"], io)).toBe(1);
  });
});
