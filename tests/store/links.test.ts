import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runLinkCommand } from "../../src/cli/link.js";
import {
  detectProject,
  folderSlug,
  identitiesFilePath,
  linksFilePath,
  readLinks,
  readProjectIdentities,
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
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const fromFolder = (folder: string, explicit = true) =>
  detectProject(store, [{ folder, explicit, source: "test" }]);

describe("project detection (D-74)", () => {
  it("walks up to the git top level and slugs its name", async () => {
    const found = await fromFolder(path.join(repo, "src", "deep"), false);
    expect(found).toMatchObject({ ok: true, project: "my-repo", folder: repo });
  });

  it("prefers a link, and gives another folder with the same name its own slug", async () => {
    await writeLink(store, repo, "memoir");
    expect(await fromFolder(path.join(repo, "src"))).toMatchObject({
      ok: true,
      project: "memoir",
    });
    expect([...(await readLinks(store)).values()]).toEqual(["memoir"]);

    const other = path.join(root, "elsewhere", "memoir");
    await fs.mkdir(path.join(other, ".git"), { recursive: true });
    const clash = await fromFolder(other);
    expect(clash).toMatchObject({ ok: true, project: "memoir-2" });

    await writeLink(store, repo, null);
    expect((await readLinks(store)).size).toBe(0);
  });

  it("keeps same-named unrelated repos apart by remote identity", async () => {
    const make = async (folder: string, remote: string) => {
      await fs.mkdir(folder, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main", folder]);
      execFileSync("git", ["-C", folder, "remote", "add", "origin", remote]);
    };
    const one = path.join(root, "one", "api");
    const two = path.join(root, "two", "api");
    await make(one, "https://example.test/one/api.git");
    await make(two, "https://example.test/two/api.git");

    expect(await fromFolder(one)).toMatchObject({ ok: true, project: "api" });
    expect(await fromFolder(two)).toMatchObject({ ok: true, project: "api-2" });
    expect(await fromFolder(one)).toMatchObject({ ok: true, project: "api" });
  });

  it("keeps an identity recorded between the initial read and the write", async () => {
    const file = identitiesFilePath(store);
    const otherKey = "remote:https://example.test/other/my-repo.git";
    await fs.writeFile(file, "identities: {}\n");
    const readFile = fs.readFile;
    let replacement = JSON.stringify({ identities: { [otherKey]: "my-repo" } });
    vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      const snapshot = await readFile(...args);
      if (args[0] === file && replacement) {
        await fs.writeFile(file, replacement);
        replacement = "";
      }
      return snapshot;
    });

    expect(await fromFolder(repo)).toMatchObject({
      ok: true,
      project: "my-repo-2",
    });
    expect((await readProjectIdentities(store)).get(otherKey)).toBe("my-repo");

    const broken = "identities: [unclosed\n";
    replacement = broken;
    expect(await fromFolder(path.join(root, "third", "My Repo"))).toEqual({
      ok: false,
      reason: "Invalid YAML in project-identities.yaml.",
    });
    expect(await fs.readFile(file, "utf8")).toBe(broken);
  });

  it("never copies a token from a clone URL into the store", async () => {
    const folder = path.join(root, "tok", "api");
    await fs.mkdir(folder, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", folder]);
    const token = ["ghp", "FAKE0123456789abcdefFAKE0123456789ab"].join("_");
    execFileSync("git", [
      "-C",
      folder,
      "remote",
      "add",
      "origin",
      `https://hunar:${token}@github.com/acme/api.git`,
    ]);
    expect(await fromFolder(folder)).toMatchObject({
      ok: true,
      project: "api",
    });
    const saved = await fs.readFile(
      path.join(store, "project-identities.yaml"),
      "utf8",
    );
    expect(saved).not.toContain(token);
    expect(saved).toContain("remote:https://github.com/acme/api.git");
  });

  it("keeps a repo's project when git can't answer, and when its remote changes", async () => {
    const api = path.join(root, "one", "api");
    await fs.mkdir(api, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", api]);
    execFileSync("git", [
      "-C",
      api,
      "remote",
      "add",
      "origin",
      "https://example.test/api.git",
    ]);
    const other = path.join(root, "two", "api");
    await fs.mkdir(other, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    expect(await fromFolder(other)).toMatchObject({ project: "api" });

    // First seen while git can't run: path identity only.
    vi.stubEnv("PATH", "");
    expect(await fromFolder(api)).toMatchObject({ ok: true, project: "api-2" });
    vi.unstubAllEnvs();
    // Git works again: the remote joins the same project instead of making api-3.
    expect(await fromFolder(api)).toMatchObject({ ok: true, project: "api-2" });
    execFileSync("git", [
      "-C",
      api,
      "remote",
      "set-url",
      "origin",
      "https://example.test/moved.git",
    ]);
    expect(await fromFolder(api)).toMatchObject({ ok: true, project: "api-2" });
  });

  it("gives clones with the same first remote the same project", async () => {
    const make = async (folder: string) => {
      await fs.mkdir(folder, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main", folder]);
      execFileSync("git", [
        "-C",
        folder,
        "remote",
        "add",
        "origin",
        "https://example.test/shared/api.git",
      ]);
    };
    const one = path.join(root, "clone-one", "api");
    const two = path.join(root, "clone-two", "api");
    await make(one);
    await make(two);

    const first = await fromFolder(one);
    expect(first.ok).toBe(true);
    expect(await fromFolder(two)).toMatchObject({
      ok: true,
      project: first.ok ? first.project : "",
    });
  });

  it("uses the root path when there is no remote, so a moved folder is distinct", async () => {
    const original = path.join(root, "plain-one", "api");
    const renamed = path.join(root, "plain-two", "api");
    for (const folder of [original, renamed]) {
      await fs.mkdir(folder, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main", folder]);
    }
    const first = await fromFolder(original);
    expect(first).toMatchObject({ ok: true, project: "api" });
    expect(await fromFolder(renamed)).toMatchObject({
      ok: true,
      project: "api-2",
    });
  });

  it("shares a project with a real linked worktree but not with submodule or crafted .git files", async () => {
    const mainRepo = path.join(root, "worktree-main");
    const worktree = path.join(root, "worktree-copy");
    await fs.mkdir(mainRepo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", mainRepo, ...args], { encoding: "utf8" });
    execFileSync("git", ["init", "-q", "-b", "main", mainRepo]);
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "x",
    );
    git("worktree", "add", "-q", "-b", "feature", worktree);

    const foundMain = await fromFolder(mainRepo);
    expect(foundMain.ok).toBe(true);
    expect(await fromFolder(path.join(worktree))).toMatchObject({
      ok: true,
      project: foundMain.ok ? foundMain.project : "",
      folder: await fs.realpath(mainRepo),
    });

    const submodule = path.join(root, "submodule");
    await fs.mkdir(submodule, { recursive: true });
    await fs.writeFile(
      path.join(submodule, ".git"),
      `gitdir: ${path.join(root, "mainRepo", ".git", "modules", "submodule")}\n`,
    );
    expect(await fromFolder(submodule)).toMatchObject({ folder: submodule });

    const crafted = path.join(root, "crafted");
    await fs.mkdir(crafted, { recursive: true });
    await fs.writeFile(
      path.join(crafted, ".git"),
      `gitdir: ${path.join(mainRepo, ".git", "worktrees", "crafted")}\n`,
    );
    expect(await fromFolder(crafted)).toMatchObject({ folder: crafted });
  }, 30_000);

  describe.each([
    ["broken YAML", "  broken: [unclosed\n"],
    ["an invalid mapping value", "  broken: 42\n"],
  ])("with %s", (_description, invalidEntry) => {
    it("preserves existing links and still detects by identity", async () => {
      await writeLink(store, repo, "custom");
      const file = linksFilePath(store);
      await fs.appendFile(file, invalidEntry);
      const before = await fs.readFile(file);
      await expect(writeLink(store, repo, "new-link")).rejects.toThrow(
        "links.yaml",
      );
      await expect(writeLink(store, repo, null)).rejects.toThrow("links.yaml");
      expect(await fs.readFile(file)).toEqual(before);
      expect(await readLinks(store)).toEqual(new Map());
      expect(await fromFolder(repo)).toMatchObject({
        ok: true,
        project: "my-repo",
      });
    });

    it("preserves identities and refuses to choose a new project", async () => {
      const other = path.join(root, "elsewhere", "My Repo");
      expect(await fromFolder(repo)).toMatchObject({ project: "my-repo" });
      expect(await fromFolder(other)).toMatchObject({ project: "my-repo-2" });
      const file = identitiesFilePath(store);
      await fs.appendFile(file, invalidEntry);
      const before = await fs.readFile(file);
      expect(await fromFolder(other)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("project-identities.yaml"),
      });
      await writeLink(store, other, "custom");
      expect(await fromFolder(other)).toMatchObject({
        ok: true,
        project: "custom",
      });
      expect(await fs.readFile(file)).toEqual(before);
    });
  });

  it.each(["links", "identities"])(
    "retries an unreadable %s file and preserves its original bytes",
    async (field) => {
      const file =
        field === "links" ? linksFilePath(store) : identitiesFilePath(store);
      await writeLink(store, repo, "my-repo");
      const other = path.join(root, "first", "My Repo");
      await fromFolder(other);
      const before = await fs.readFile(file);
      const readFile = fs.readFile;
      let attempts = 0;
      const read = vi
        .spyOn(fs, "readFile")
        .mockImplementation(async (...args) => {
          if (args[0] === file) {
            attempts += 1;
            throw Object.assign(new Error("File is busy"), { code: "EBUSY" });
          }
          return readFile(...args);
        });

      if (field === "links")
        await expect(writeLink(store, repo, "custom")).rejects.toThrow(
          "links.yaml",
        );
      else
        expect(await fromFolder(other)).toMatchObject({
          ok: false,
          reason: expect.stringContaining("project-identities.yaml"),
        });

      expect(attempts).toBeGreaterThan(1);
      read.mockRestore();
      expect(await fs.readFile(file)).toEqual(before);
    },
  );

  it.each([undefined, "", "# a comment\n"])(
    "accepts missing, empty or comment-only maps (%j)",
    async (content) => {
      if (content !== undefined) {
        await fs.writeFile(linksFilePath(store), content);
        await fs.writeFile(identitiesFilePath(store), content);
      }
      await writeLink(store, repo, "custom");
      expect([...(await readLinks(store)).values()]).toEqual(["custom"]);
      const other = path.join(root, "other", "Custom");
      expect(await fromFolder(other)).toMatchObject({
        ok: true,
        project: "custom-2",
      });
    },
  );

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
  it("reports a broken links file and exits with an error", async () => {
    const file = linksFilePath(store);
    const before = Buffer.from("links: [unclosed\n");
    await fs.writeFile(file, before);

    vi.stubEnv("MEMOIR_HOME", store);
    let stderr = "";
    const out = vi.fn();
    const code = await runLinkCommand(["custom"], {
      cwd: repo,
      out,
      err: (text) => (stderr += text),
    });
    expect(code).toBe(1);
    expect(out).not.toHaveBeenCalled();
    expect(stderr).toBe(
      "[memoir] FILE_READ_FAILED: Invalid YAML in links.yaml.\n",
    );
    expect(await fs.readFile(file)).toEqual(before);
  });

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
