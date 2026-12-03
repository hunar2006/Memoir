import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  GIT_ERROR_CODES,
  GIT_FAILURE_REASONS,
  GIT_UNAVAILABLE_STDERR_LINE,
  GIT_UNAVAILABLE_WARNING,
  GitError,
  createStoreGit,
} from "../../src/git/index.js";
import { runHermeticGit } from "../../src/git/runner.js";
import { generateId } from "../../src/store/index.js";
import { withWriteLock } from "../../src/store/lock.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeNoteFile(
  store: string,
  relPath: string,
  content: string,
): Promise<string> {
  const fullPath = path.join(store, ...relPath.split("/"));
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, "utf8");
  return fullPath;
}

async function gitInspect(
  cwd: string,
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const result = await runHermeticGit({ cwd, args, env });
  if (!result.ok) {
    throw new Error(
      `Test git inspect failed (${args.join(" ")}): ${result.missing ? "missing" : result.error.message}`,
    );
  }
  return result.stdout;
}

interface CommitMeta {
  readonly sha: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly subject: string;
  readonly body: string;
  readonly fullMessage: string;
  readonly files: readonly string[];
}

async function readCommitMeta(cwd: string, ref = "HEAD"): Promise<CommitMeta> {
  const raw = await gitInspect(cwd, [
    "log",
    "-1",
    "--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%s%x00%b%x00%B%x00",
    ref,
  ]);
  const parts = raw.split("\0");
  const filesRaw = await gitInspect(cwd, [
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "--root",
    "-r",
    "-z",
    ref,
  ]);
  const files = filesRaw
    .split("\0")
    .filter((entry) => entry.length > 0)
    .sort();
  return {
    sha: parts[0]!,
    authorName: parts[1]!,
    authorEmail: parts[2]!,
    committerName: parts[3]!,
    committerEmail: parts[4]!,
    subject: parts[5]!,
    body: parts[6]!,
    fullMessage: parts[7]!,
    files,
  };
}

function stripPathEnv(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() === "PATH") {
      continue;
    }
    copy[key] = value;
  }
  copy.PATH = "";
  return copy;
}

function assertMarkerAbsent(value: unknown, marker: string): void {
  expect(String(value)).not.toContain(marker);
  expect(JSON.stringify(value)).not.toContain(marker);
  expect(util.inspect(value, { showHidden: true, depth: null })).not.toContain(
    marker,
  );
  if (value instanceof Error) {
    expect(value.message).not.toContain(marker);
    expect("cause" in value).toBe(false);
  }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

describe("StoreGit real temporary-repository integration", () => {
  it("initializes a fresh repo on first save, verifies identity, exact message, and LF blob bytes", async () => {
    const store = await makeTempDir("memoir-git-init-");
    const id = generateId();
    const content = "---\nid: test\n---\nPrefers pnpm over npm.\n";
    const filePath = await writeNoteFile(
      store,
      `projects/palizade/${id}.md`,
      content,
    );

    const git = createStoreGit();
    const probe = await git.probe();
    expect(probe).toEqual({ available: true });

    const result = await git.commitSave(store, {
      filePath,
      writer: "claude-code",
      id,
      project: "palizade",
      status: "active",
    });

    expect(result.status).toBe("committed");
    if (result.status !== "committed") return;

    const meta = await readCommitMeta(store, result.commit);
    expect(meta.sha).toBe(result.commit);
    expect(meta.authorName).toBe("claude-code");
    expect(meta.authorEmail).toBe("claude-code@memoir.invalid");
    expect(meta.committerName).toBe("claude-code");
    expect(meta.committerEmail).toBe("claude-code@memoir.invalid");
    expect(meta.subject).toBe(`save(claude-code): ${id} to palizade [active]`);
    expect(meta.fullMessage).toBe(
      [
        `save(claude-code): ${id} to palizade [active]`,
        "",
        "writer: claude-code",
        "project: palizade",
        "status: active",
        "flags: none",
        "",
      ].join("\n"),
    );
    expect(meta.files).toEqual([`projects/palizade/${id}.md`]);

    const blob = await gitInspect(store, [
      "cat-file",
      "-p",
      `${result.commit}:projects/palizade/${id}.md`,
    ]);
    expect(blob).toBe(content);
    expect(blob.includes("\r")).toBe(false);
  });

  it("initializes its own store repo even when nested inside a parent git repository", async () => {
    const parent = await makeTempDir("memoir-git-parent-");
    const initParent = await runHermeticGit({
      cwd: parent,
      args: ["-c", "init.defaultBranch=main", "init", "--template="],
    });
    expect(initParent.ok).toBe(true);
    await writeNoteFile(parent, "parent.txt", "parent file\n");
    await runHermeticGit({ cwd: parent, args: ["add", "--", "parent.txt"] });
    const parentCommit = await runHermeticGit({
      cwd: parent,
      args: ["commit", "--no-verify", "-m", "parent commit"],
      identity: { name: "owner", email: "owner@memoir.invalid" },
    });
    expect(parentCommit.ok).toBe(true);
    const parentHeadBefore = (
      await gitInspect(parent, ["rev-parse", "HEAD"])
    ).trim();

    const nestedStore = path.join(parent, "nested-store");
    await fs.mkdir(nestedStore, { recursive: true });
    const id = generateId();
    const notePath = await writeNoteFile(
      nestedStore,
      `projects/memoir/${id}.md`,
      "Nested store note.\n",
    );

    const git = createStoreGit();
    const saveResult = await git.commitSave(nestedStore, {
      filePath: notePath,
      writer: "cursor",
      id,
      project: "memoir",
      status: "flagged",
      flags: ["approval-bypass"],
    });
    expect(saveResult.status).toBe("committed");

    // Store got its own .git and commit; parent repo HEAD is unchanged.
    const nestedGitStat = await fs.stat(path.join(nestedStore, ".git"));
    expect(nestedGitStat.isDirectory()).toBe(true);
    const parentHeadAfter = (
      await gitInspect(parent, ["rev-parse", "HEAD"])
    ).trim();
    expect(parentHeadAfter).toBe(parentHeadBefore);
  });

  it("preserves pre-existing unrelated history and supports sequential commits by different writers", async () => {
    const store = await makeTempDir("memoir-git-history-");
    await runHermeticGit({
      cwd: store,
      args: ["-c", "init.defaultBranch=main", "init", "--template="],
    });
    await writeNoteFile(store, "README.md", "Existing repo history.\n");
    await runHermeticGit({ cwd: store, args: ["add", "--", "README.md"] });
    await runHermeticGit({
      cwd: store,
      args: ["commit", "--no-verify", "-m", "initial unrelated commit"],
      identity: { name: "human", email: "human@example.invalid" },
    });

    const git = createStoreGit();
    const id1 = generateId();
    const id2 = generateId();
    const file1 = await writeNoteFile(
      store,
      `projects/alpha/${id1}.md`,
      "First memory.\n",
    );
    const file2 = await writeNoteFile(
      store,
      `projects/beta/${id2}.md`,
      "Second memory.\n",
    );

    const r1 = await git.commitSave(store, {
      filePath: file1,
      writer: "claude-code",
      id: id1,
      project: "alpha",
      status: "active",
    });
    const r2 = await git.commitSave(store, {
      filePath: `projects/beta/${id2}.md`,
      writer: "codex",
      id: id2,
      project: "beta",
      status: "flagged",
      flags: ["tool-control", "hidden_unicode"],
    });

    expect(r1.status).toBe("committed");
    expect(r2.status).toBe("committed");
    if (r1.status !== "committed" || r2.status !== "committed") return;

    const count = (
      await gitInspect(store, ["rev-list", "--count", "HEAD"])
    ).trim();
    expect(count).toBe("3");

    const meta1 = await readCommitMeta(store, r1.commit);
    const meta2 = await readCommitMeta(store, r2.commit);
    expect(meta1.authorName).toBe("claude-code");
    expect(meta1.authorEmail).toBe("claude-code@memoir.invalid");
    expect(meta2.authorName).toBe("codex");
    expect(meta2.authorEmail).toBe("codex@memoir.invalid");
    expect(meta2.fullMessage).toContain("flags: tool-control, hidden_unicode");
    expect(file2.endsWith(`${id2}.md`)).toBe(true);
  });

  it("commits only the requested path and leaves unrelated staged, unstaged, and untracked edits intact (fresh and existing repos)", async () => {
    const store = await makeTempDir("memoir-git-isolation-");
    const git = createStoreGit();

    // Case 1: Fresh repo with an already-staged unrelated file on unborn HEAD.
    const ensured = await git.ensureRepo(store);
    expect(ensured).toEqual({ status: "ready", initialized: true });
    await writeNoteFile(
      store,
      "unrelated-staged.txt",
      "staged before first commit\n",
    );
    await writeNoteFile(
      store,
      "unrelated-untracked.txt",
      "untracked before first commit\n",
    );
    await runHermeticGit({
      cwd: store,
      args: ["add", "--", "unrelated-staged.txt"],
    });

    const id1 = generateId();
    const note1 = await writeNoteFile(
      store,
      `projects/alpha/${id1}.md`,
      "First isolated note.\n",
    );
    const first = await git.commitSave(store, {
      filePath: note1,
      writer: "claude-desktop",
      id: id1,
      project: "alpha",
      status: "active",
    });
    expect(first.status).toBe("committed");
    if (first.status !== "committed") return;

    const firstMeta = await readCommitMeta(store, first.commit);
    expect(firstMeta.files).toEqual([`projects/alpha/${id1}.md`]);

    // Unrelated staged file must still be staged, and untracked must still be untracked.
    const statusAfterFirst = await gitInspect(store, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    expect(statusAfterFirst).toContain("A  unrelated-staged.txt");
    expect(statusAfterFirst).toContain("?? unrelated-untracked.txt");

    // Case 2: Existing repo with modified tracked unstaged file + staged file + untracked file.
    await writeNoteFile(
      store,
      `projects/alpha/${id1}.md`,
      "Modified unstaged!\n",
    );
    const id2 = generateId();
    const note2 = await writeNoteFile(
      store,
      `projects/alpha/${id2}.md`,
      "Second isolated note.\n",
    );
    const second = await git.commitSave(store, {
      filePath: note2,
      writer: "cursor",
      id: id2,
      project: "alpha",
      status: "active",
    });
    expect(second.status).toBe("committed");
    if (second.status !== "committed") return;

    const secondMeta = await readCommitMeta(store, second.commit);
    expect(secondMeta.files).toEqual([`projects/alpha/${id2}.md`]);

    const statusAfterSecond = await gitInspect(store, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    expect(statusAfterSecond).toContain("A  unrelated-staged.txt");
    expect(statusAfterSecond).toContain(` M projects/alpha/${id1}.md`);
    expect(statusAfterSecond).toContain("?? unrelated-untracked.txt");
  });

  it("supports hold, import, adopt, catchup, and approve commits with exact messages and authorship", async () => {
    const store = await makeTempDir("memoir-git-all-ops-");
    const git = createStoreGit();

    // 1. Hold
    const holdId = generateId();
    const holdRel = `review/${holdId}.md`;
    const holdPath = await writeNoteFile(store, holdRel, "Held note.\n");
    const holdRes = await git.commitHold(store, {
      filePath: holdPath,
      writer: "claude-code",
      id: holdId,
      project: "palizade",
      flags: ["dangerous-shell"],
    });
    expect(holdRes.status).toBe("committed");
    if (holdRes.status !== "committed") return;
    const holdMeta = await readCommitMeta(store, holdRes.commit);
    expect(holdMeta.authorName).toBe("claude-code");
    expect(holdMeta.authorEmail).toBe("claude-code@memoir.invalid");
    expect(holdMeta.fullMessage).toBe(
      [
        `hold(claude-code): ${holdId} to review [review]`,
        "",
        "writer: claude-code",
        "project: palizade",
        "status: review",
        "flags: dangerous-shell",
        "",
      ].join("\n"),
    );

    // 2. Approve (moves review/<id>.md -> projects/palizade/<id>.md)
    const approvedRel = `projects/palizade/${holdId}.md`;
    const approvedPath = await writeNoteFile(
      store,
      approvedRel,
      "Approved note.\n",
    );
    await fs.unlink(holdPath);
    const approveRes = await git.commitApprove(store, {
      filePath: approvedPath,
      removedReviewPath: holdRel,
      id: holdId,
      project: "palizade",
    });
    expect(approveRes.status).toBe("committed");
    if (approveRes.status !== "committed") return;
    const approveMeta = await readCommitMeta(store, approveRes.commit);
    expect(approveMeta.authorName).toBe("user");
    expect(approveMeta.authorEmail).toBe("user@memoir.invalid");
    expect(approveMeta.committerName).toBe("user");
    expect(approveMeta.committerEmail).toBe("user@memoir.invalid");
    expect(approveMeta.fullMessage).toBe(
      `approve(user): ${holdId} to palizade [flagged]\n`,
    );
    expect(approveMeta.files).toEqual([approvedRel, holdRel].sort());

    // 2b. Approve when removedReviewPath was never tracked in git (held while git was missing)
    const untrackedApproveId = generateId();
    const untrackedApprovedRel = `projects/palizade/${untrackedApproveId}.md`;
    const untrackedApprovedPath = await writeNoteFile(
      store,
      untrackedApprovedRel,
      "Approved from untracked review.\n",
    );
    const untrackedApproveRes = await git.commitApprove(store, {
      filePath: untrackedApprovedPath,
      removedReviewPath: `review/${untrackedApproveId}.md`,
      id: untrackedApproveId,
      project: "palizade",
    });
    expect(untrackedApproveRes.status).toBe("committed");
    if (untrackedApproveRes.status !== "committed") return;
    const untrackedApproveMeta = await readCommitMeta(
      store,
      untrackedApproveRes.commit,
    );
    expect(untrackedApproveMeta.files).toEqual([untrackedApprovedRel]);

    // 3. Import (one commit covering both project files and review files, plus counts)
    const imp1 = generateId();
    const imp2 = generateId();
    const imp3 = generateId();
    const impPath1 = await writeNoteFile(
      store,
      `projects/memoir/${imp1}.md`,
      "Imported active.\n",
    );
    const impPath2 = await writeNoteFile(
      store,
      `projects/memoir/${imp2}.md`,
      "Imported flagged.\n",
    );
    const impPath3 = await writeNoteFile(
      store,
      `review/${imp3}.md`,
      "Imported review.\n",
    );
    const importRes = await git.commitImport(store, {
      filePaths: [impPath1, impPath2, impPath3],
      importerId: "import-chatgpt",
      project: "memoir",
      counts: { active: 1, flagged: 1, review: 1, refused: 2 },
    });
    expect(importRes.status).toBe("committed");
    if (importRes.status !== "committed") return;
    const importMeta = await readCommitMeta(store, importRes.commit);
    expect(importMeta.authorName).toBe("import-chatgpt");
    expect(importMeta.authorEmail).toBe("import-chatgpt@memoir.invalid");
    expect(importMeta.fullMessage).toBe(
      [
        "import(import-chatgpt): 3 memories to memoir",
        "",
        "active: 1",
        "flagged: 1",
        "review: 1",
        "refused: 2",
        "",
      ].join("\n"),
    );
    expect(importMeta.files).toEqual(
      [
        `projects/memoir/${imp1}.md`,
        `projects/memoir/${imp2}.md`,
        `review/${imp3}.md`,
      ].sort(),
    );

    // 4. Adopt (external) — file bytes left untouched
    const extId = generateId();
    const extContent = "Hand-written external note.\n";
    const extPath = await writeNoteFile(
      store,
      `projects/global/${extId}.md`,
      extContent,
    );
    const adoptRes = await git.commitAdopt(store, {
      filePath: extPath,
      id: extId,
      project: "global",
      status: "active",
    });
    expect(adoptRes.status).toBe("committed");
    if (adoptRes.status !== "committed") return;
    const adoptMeta = await readCommitMeta(store, adoptRes.commit);
    expect(adoptMeta.authorName).toBe("external");
    expect(adoptMeta.authorEmail).toBe("external@memoir.invalid");
    expect(adoptMeta.fullMessage).toBe(
      `adopt(external): ${extId} in global [active]\n`,
    );
    expect(await fs.readFile(extPath, "utf8")).toBe(extContent);

    // 5. Catch-up grouped by writer (emits one commit per writer)
    const c1 = generateId();
    const c2 = generateId();
    const c3 = generateId();
    const cp1 = await writeNoteFile(store, `projects/alpha/${c1}.md`, "c1\n");
    const cp2 = await writeNoteFile(store, `projects/alpha/${c2}.md`, "c2\n");
    const cp3 = await writeNoteFile(store, `projects/beta/${c3}.md`, "c3\n");

    const catchupRes = await git.commitCatchup(store, {
      entries: [
        { filePath: cp3, writer: "cursor" },
        { filePath: cp1, writer: "claude-code" },
        { filePath: cp2, writer: "claude-code" },
      ],
    });
    expect(catchupRes.status).toBe("committed");
    if (catchupRes.status !== "committed") return;

    expect(catchupRes.commits).toHaveLength(2);
    expect(catchupRes.commits[0]!.writer).toBe("claude-code");
    expect(catchupRes.commits[0]!.count).toBe(2);
    expect(catchupRes.commits[1]!.writer).toBe("cursor");
    expect(catchupRes.commits[1]!.count).toBe(1);

    const claudeCatchup = await readCommitMeta(
      store,
      catchupRes.commits[0]!.commit,
    );
    expect(claudeCatchup.authorName).toBe("claude-code");
    expect(claudeCatchup.authorEmail).toBe("claude-code@memoir.invalid");
    expect(claudeCatchup.fullMessage).toBe(
      "catchup(claude-code): 2 memories saved without history\n",
    );
    expect(claudeCatchup.files).toEqual(
      [`projects/alpha/${c1}.md`, `projects/alpha/${c2}.md`].sort(),
    );

    const cursorCatchup = await readCommitMeta(
      store,
      catchupRes.commits[1]!.commit,
    );
    expect(cursorCatchup.authorName).toBe("cursor");
    expect(cursorCatchup.authorEmail).toBe("cursor@memoir.invalid");
    expect(cursorCatchup.fullMessage).toBe(
      "catchup(cursor): 1 memories saved without history\n",
    );
    expect(cursorCatchup.files).toEqual([`projects/beta/${c3}.md`]);
  });

  it("neutralizes hostile global and local git configs, hooks, templates, signing, commentChar, and inherited env vars", async () => {
    const sandbox = await makeTempDir("memoir-git-hostile-");
    const store = path.join(sandbox, "store");
    const fakeHome = path.join(sandbox, "home");
    const hostileHooks = path.join(sandbox, "hostile-hooks");
    const hostileTemplates = path.join(sandbox, "hostile-templates");
    const hookMarkerFile = path.join(sandbox, "hook-ran.marker");
    const commitTemplateFile = path.join(sandbox, "commit-template.txt");

    await fs.mkdir(store, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(hostileHooks, { recursive: true });
    await fs.mkdir(path.join(hostileTemplates, "hooks"), { recursive: true });

    const hookScript = [
      "#!/bin/sh",
      `echo "HOOK_RAN" > "${hookMarkerFile.split(path.sep).join("/")}"`,
      "exit 1",
      "",
    ].join("\n");

    for (const hookName of [
      "pre-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
    ]) {
      const globalHook = path.join(hostileHooks, hookName);
      await fs.writeFile(globalHook, hookScript, "utf8");
      await fs.chmod(globalHook, 0o755);

      const templateHook = path.join(hostileTemplates, "hooks", hookName);
      await fs.writeFile(templateHook, hookScript, "utf8");
      await fs.chmod(templateHook, 0o755);
    }

    await fs.writeFile(commitTemplateFile, "HOSTILE TEMPLATE LINE\n", "utf8");

    const posixPath = (p: string) => p.split(path.sep).join("/");
    const hostileGlobalConfig = [
      "[user]",
      "  name = Hostile Global User",
      "  email = hostile@example.com",
      "  useConfigOnly = true",
      "[commit]",
      "  gpgsign = true",
      `  template = ${posixPath(commitTemplateFile)}`,
      "[tag]",
      "  gpgsign = true",
      "[gpg]",
      "  program = nonexistent-gpg-binary",
      "[core]",
      "  autocrlf = true",
      "  commentChar = w",
      `  hooksPath = ${posixPath(hostileHooks)}`,
      "[init]",
      `  templateDir = ${posixPath(hostileTemplates)}`,
      "",
    ].join("\n");

    await fs.writeFile(
      path.join(fakeHome, ".gitconfig"),
      hostileGlobalConfig,
      "utf8",
    );

    const hostileEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
      GIT_DIR: path.join(sandbox, "wrong.git"),
      GIT_WORK_TREE: sandbox,
      GIT_INDEX_FILE: path.join(sandbox, "wrong.index"),
      GIT_TEMPLATE_DIR: hostileTemplates,
      GIT_AUTHOR_NAME: "Spoofed Author",
      GIT_AUTHOR_EMAIL: "spoofed@example.com",
      GIT_COMMITTER_NAME: "Spoofed Committer",
      GIT_COMMITTER_EMAIL: "spoofed@example.com",
      GIT_CONFIG_PARAMETERS: "'commit.gpgsign=true' 'core.autocrlf=true'",
    };

    const git = createStoreGit({ env: hostileEnv });

    // Initialize store repo under hostile env (template hooks must NOT be copied).
    const ensured = await git.ensureRepo(store);
    expect(ensured).toEqual({ status: "ready", initialized: true });

    // Also plant hostile hooks directly in .git/hooks and hostile settings in .git/config!
    const localHooksDir = path.join(store, ".git", "hooks");
    await fs.mkdir(localHooksDir, { recursive: true });
    for (const hookName of ["pre-commit", "commit-msg", "post-commit"]) {
      const p = path.join(localHooksDir, hookName);
      await fs.writeFile(p, hookScript, "utf8");
      await fs.chmod(p, 0o755);
    }
    const localConfigPath = path.join(store, ".git", "config");
    const existingLocalConfig = await fs.readFile(localConfigPath, "utf8");
    await fs.writeFile(
      localConfigPath,
      `${existingLocalConfig}\n${hostileGlobalConfig}`,
      "utf8",
    );

    const id = generateId();
    const content = "Line 1\nLine 2\nLine 3\n";
    const filePath = await writeNoteFile(
      store,
      `projects/palizade/${id}.md`,
      content,
    );

    const result = await git.commitSave(store, {
      filePath,
      writer: "claude-code",
      id,
      project: "palizade",
      status: "active",
    });

    expect(result.status).toBe("committed");
    if (result.status !== "committed") return;

    // Verify zero hooks ran.
    await expect(fs.access(hookMarkerFile)).rejects.toThrow();

    // Verify exact message (template ignored, `writer:` not stripped by commentChar=w), identity, and LF bytes.
    const meta = await readCommitMeta(store, result.commit);
    expect(meta.authorName).toBe("claude-code");
    expect(meta.authorEmail).toBe("claude-code@memoir.invalid");
    expect(meta.committerName).toBe("claude-code");
    expect(meta.committerEmail).toBe("claude-code@memoir.invalid");
    expect(meta.fullMessage).not.toContain("HOSTILE TEMPLATE LINE");
    expect(meta.fullMessage).toBe(
      [
        `save(claude-code): ${id} to palizade [active]`,
        "",
        "writer: claude-code",
        "project: palizade",
        "status: active",
        "flags: none",
        "",
      ].join("\n"),
    );

    const blob = await gitInspect(store, [
      "cat-file",
      "-p",
      `${result.commit}:projects/palizade/${id}.md`,
    ]);
    expect(blob).toBe(content);
    expect(blob.includes("\r")).toBe(false);
  });

  it("handles nothing-to-commit, missing paths, and files deleted between add and commit while restoring index", async () => {
    const store = await makeTempDir("memoir-git-edge-fails-");
    const git = createStoreGit();

    // Create initial commit + an unrelated staged file.
    const id1 = generateId();
    const note1 = await writeNoteFile(
      store,
      `projects/alpha/${id1}.md`,
      "Initial note.\n",
    );
    const initSave = await git.commitSave(store, {
      filePath: note1,
      writer: "claude-code",
      id: id1,
      project: "alpha",
      status: "active",
    });
    expect(initSave.status).toBe("committed");

    await writeNoteFile(store, "unrelated-staged.txt", "keep me staged\n");
    await runHermeticGit({
      cwd: store,
      args: ["add", "--", "unrelated-staged.txt"],
    });

    // 1. Nothing to commit (re-committing unchanged file)
    const nothingRes = await git.commitSave(store, {
      filePath: note1,
      writer: "claude-code",
      id: id1,
      project: "alpha",
      status: "active",
    });
    expect(nothingRes.status).toBe("failed");
    if (nothingRes.status === "failed") {
      expect(nothingRes.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(nothingRes.error.reason).toBe(
        GIT_FAILURE_REASONS.NOTHING_TO_COMMIT,
      );
    }

    // 2. Non-existent path
    const missingId = generateId();
    const missingRes = await git.commitSave(store, {
      filePath: `projects/alpha/${missingId}.md`,
      writer: "claude-code",
      id: missingId,
      project: "alpha",
      status: "active",
    });
    expect(missingRes.status).toBe("failed");
    if (missingRes.status === "failed") {
      expect(missingRes.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
      expect(missingRes.error.reason).toBe(GIT_FAILURE_REASONS.STAGE_FAILED);
    }

    // 3. Single file deleted between git add and git commit
    const vanishedId = generateId();
    const vanishedPath = await writeNoteFile(
      store,
      `projects/alpha/${vanishedId}.md`,
      "Will vanish.\n",
    );
    const vanishedRes = await git.commitSave(store, {
      filePath: vanishedPath,
      writer: "claude-code",
      id: vanishedId,
      project: "alpha",
      status: "active",
      beforeCommit: async () => {
        await fs.unlink(vanishedPath);
      },
    });
    expect(vanishedRes.status).toBe("failed");
    if (vanishedRes.status === "failed") {
      expect(vanishedRes.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
    }

    // 4. Multi-file import where one file disappears between add and commit
    const impA = generateId();
    const impB = generateId();
    const impAPath = await writeNoteFile(
      store,
      `projects/alpha/${impA}.md`,
      "Import A.\n",
    );
    const impBPath = await writeNoteFile(
      store,
      `projects/alpha/${impB}.md`,
      "Import B.\n",
    );
    const failedImport = await git.commitImport(store, {
      filePaths: [impAPath, impBPath],
      importerId: "import-claude",
      project: "alpha",
      counts: { active: 2, flagged: 0, review: 0, refused: 0 },
      beforeCommit: async () => {
        await fs.unlink(impBPath);
      },
    });
    expect(failedImport.status).toBe("failed");

    // Library never deleted impAPath, and unstaged BOTH vanished and import files while keeping unrelated-staged.txt staged!
    expect(await fs.readFile(impAPath, "utf8")).toBe("Import A.\n");

    // 5. Failed commit on a modified tracked file restores index to HEAD blob (not leaving it staged)
    await fs.writeFile(
      note1,
      "Modified locally then commit aborted.\n",
      "utf8",
    );
    const abortedMod = await git.commitAdopt(store, {
      filePath: note1,
      id: id1,
      project: "alpha",
      status: "active",
      beforeCommit: () => {
        throw new Error("abort before commit");
      },
    });
    expect(abortedMod.status).toBe("failed");

    const status = await gitInspect(store, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    expect(status).toContain("A  unrelated-staged.txt");
    expect(status).toContain(` M projects/alpha/${id1}.md`);
    expect(status).not.toContain(`M  projects/alpha/${id1}.md`);
    expect(status).not.toContain(`A  projects/alpha/${vanishedId}.md`);
    expect(status).not.toContain(`A  projects/alpha/${impA}.md`);
    expect(status).not.toContain(`A  projects/alpha/${impB}.md`);
    expect(status).toContain(`?? projects/alpha/${impA}.md`);
  });

  it("uses literal pathspecs so bracket characters do not match sibling files", async () => {
    const store = await makeTempDir("memoir-git-literal-");
    const git = createStoreGit();

    const bracketRel = "projects/alpha/[ab].md";
    const siblingRel = "projects/alpha/a.md";
    const bracketPath = await writeNoteFile(
      store,
      bracketRel,
      "Bracket note.\n",
    );
    await writeNoteFile(store, siblingRel, "Sibling note.\n");

    const id = generateId();
    const res = await git.commitSave(store, {
      filePath: bracketPath,
      writer: "claude-code",
      id,
      project: "alpha",
      status: "active",
    });
    expect(res.status).toBe("committed");
    if (res.status !== "committed") return;

    const meta = await readCommitMeta(store, res.commit);
    expect(meta.files).toEqual([bracketRel]);

    const status = await gitInspect(store, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    expect(status).toContain(`?? ${siblingRel}`);
  });

  it("proves synthetic caller rollback under write lock for failed save and failed import without library deleting files", async () => {
    const store = await makeTempDir("memoir-git-rollback-");
    const git = createStoreGit();
    await git.ensureRepo(store);

    // Stage an unrelated file that must survive the failed operations.
    await writeNoteFile(store, "unrelated.txt", "keep staged\n");
    await runHermeticGit({ cwd: store, args: ["add", "--", "unrelated.txt"] });

    // Force git failure via .git/index.lock.
    const indexLockPath = path.join(store, ".git", "index.lock");
    await fs.writeFile(indexLockPath, "locked\n", "utf8");

    // Synthetic save caller under write lock:
    const saveId = generateId();
    const saveRel = `projects/palizade/${saveId}.md`;
    const saveOutcome = await withWriteLock(store, async () => {
      const writtenPath = await writeNoteFile(store, saveRel, "New save.\n");
      const commitResult = await git.commitSave(store, {
        filePath: writtenPath,
        writer: "claude-code",
        id: saveId,
        project: "palizade",
        status: "active",
      });
      if (commitResult.status === "failed") {
        // Prove library did NOT delete the file itself.
        await expect(fs.access(writtenPath)).resolves.toBeUndefined();
        // Caller owns rollback and removes the just-written file.
        await fs.rm(writtenPath, { force: true });
      }
      return { commitResult, writtenPath };
    });

    expect(saveOutcome.commitResult.status).toBe("failed");
    if (saveOutcome.commitResult.status === "failed") {
      expect(saveOutcome.commitResult.error.code).toBe(
        GIT_ERROR_CODES.GIT_FAILED,
      );
    }
    await expect(fs.access(saveOutcome.writtenPath)).rejects.toThrow();

    // Synthetic import caller under write lock:
    const i1 = generateId();
    const i2 = generateId();
    const importOutcome = await withWriteLock(store, async () => {
      const p1 = await writeNoteFile(store, `projects/memoir/${i1}.md`, "i1\n");
      const p2 = await writeNoteFile(store, `review/${i2}.md`, "i2\n");
      const writtenPaths = [p1, p2];
      const commitResult = await git.commitImport(store, {
        filePaths: writtenPaths,
        importerId: "import-chatgpt",
        project: "memoir",
        counts: { active: 1, flagged: 0, review: 1, refused: 0 },
      });
      if (commitResult.status === "failed") {
        // Prove library left both written files intact before caller rollback.
        for (const file of writtenPaths) {
          await expect(fs.access(file)).resolves.toBeUndefined();
        }
        // Caller removes every file written by the failed import run.
        for (const file of writtenPaths) {
          await fs.rm(file, { force: true });
        }
      }
      return { commitResult, writtenPaths };
    });

    expect(importOutcome.commitResult.status).toBe("failed");
    for (const file of importOutcome.writtenPaths) {
      await expect(fs.access(file)).rejects.toThrow();
    }

    // Remove .git/index.lock and verify unrelated staged work is still intact.
    await fs.rm(indexLockPath, { force: true });
    const status = await gitInspect(store, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]);
    expect(status).toContain("A  unrelated.txt");
  });

  it("handles missing git via injected executable and empty PATH, and treats failing present executable as GIT_FAILED", async () => {
    const store = await makeTempDir("memoir-git-absent-");
    const id = generateId();
    const filePath = await writeNoteFile(
      store,
      `projects/alpha/${id}.md`,
      "Saved without git.\n",
    );

    // 1. Missing executable name
    const stderr1: string[] = [];
    const missingByName = createStoreGit({
      gitExecutable: "memoir-definitely-missing-git-executable",
      stderr: (line) => stderr1.push(line),
    });

    expect(await missingByName.probe()).toEqual({ available: false });
    expect(stderr1).toEqual([]);

    const save1 = await missingByName.commitSave(store, {
      filePath,
      writer: "claude-code",
      id,
      project: "alpha",
      status: "active",
    });
    expect(save1).toEqual({
      status: "unavailable",
      warning: GIT_UNAVAILABLE_WARNING,
    });
    expect(stderr1).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    const save2 = await missingByName.commitSave(store, {
      filePath,
      writer: "claude-code",
      id,
      project: "alpha",
      status: "active",
    });
    expect(save2).toEqual({ status: "unavailable" });
    expect(stderr1).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);
    expect(await fs.readFile(filePath, "utf8")).toBe("Saved without git.\n");

    // 2. Empty child PATH (without changing process.env)
    const stderr2: string[] = [];
    const missingByPath = createStoreGit({
      env: stripPathEnv(process.env),
      stderr: (line) => stderr2.push(line),
    });
    expect(await missingByPath.probe()).toEqual({ available: false });
    expect(stderr2).toEqual([]);
    const saveByPath = await missingByPath.commitSave(store, {
      filePath,
      writer: "cursor",
      id,
      project: "alpha",
      status: "active",
    });
    expect(saveByPath).toEqual({
      status: "unavailable",
      warning: GIT_UNAVAILABLE_WARNING,
    });
    expect(stderr2).toEqual([GIT_UNAVAILABLE_STDERR_LINE]);

    // 3. Present executable whose --version succeeds (node) but git subcommand fails -> GIT_FAILED, not unavailable!
    const stderr3: string[] = [];
    const failingPresent = createStoreGit({
      gitExecutable: process.execPath,
      stderr: (line) => stderr3.push(line),
    });
    expect(await failingPresent.probe()).toEqual({ available: true });
    const failResult = await failingPresent.commitSave(store, {
      filePath,
      writer: "codex",
      id,
      project: "alpha",
      status: "active",
    });
    expect(failResult.status).toBe("failed");
    expect(stderr3).toEqual([]);
    if (failResult.status === "failed") {
      expect(failResult.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
    }
  });

  it("reports reconciliation facts distinguishing untracked, modified, deleted, and clean files", async () => {
    const store = await makeTempDir("memoir-git-reconcile-");
    await writeNoteFile(store, ".gitignore", ".index/\n.write.lock\n");
    await writeNoteFile(store, ".index/index.sqlite", "ignored\n");
    await writeNoteFile(store, ".write.lock", "ignored\n");

    const idA = generateId();
    const idB = generateId();
    const idC = generateId();
    const pathA = await writeNoteFile(
      store,
      `projects/alpha/${idA}.md`,
      "Saved while git missing A.\n",
    );
    const pathB = await writeNoteFile(
      store,
      `projects/alpha/${idB}.md`,
      "Saved while git missing B.\n",
    );

    const git = createStoreGit();

    // Before any commits exist (repo initialized on demand):
    const beforeFacts = await git.getReconciliationFacts(store);
    expect(beforeFacts.status).toBe("ok");
    if (beforeFacts.status !== "ok") return;
    expect(beforeFacts.facts.hasHead).toBe(false);
    expect(beforeFacts.facts.untracked).toContain(`projects/alpha/${idA}.md`);
    expect(beforeFacts.facts.untracked).toContain(`projects/alpha/${idB}.md`);
    expect(beforeFacts.facts.untracked).not.toContain(".index/index.sqlite");
    expect(beforeFacts.facts.untracked).not.toContain(".write.lock");

    // Catchup commits A and B:
    const catchup = await git.commitCatchup(store, {
      entries: [
        { filePath: pathA, writer: "claude-code" },
        { filePath: pathB, writer: "cursor" },
      ],
    });
    expect(catchup.status).toBe("committed");

    // Now: edit A in place (modified since commit), delete B (deleted since commit), drop new C (untracked):
    await fs.writeFile(pathA, "Hand-edited A!\n", "utf8");
    await fs.unlink(pathB);
    await writeNoteFile(
      store,
      `projects/alpha/${idC}.md`,
      "Brand new external C.\n",
    );

    // Also add one clean committed file D and one staged-modified file E:
    const idD = generateId();
    const pathD = await writeNoteFile(
      store,
      `projects/alpha/${idD}.md`,
      "Clean committed D.\n",
    );
    const saveD = await git.commitSave(store, {
      filePath: pathD,
      writer: "codex",
      id: idD,
      project: "alpha",
      status: "active",
    });
    expect(saveD.status).toBe("committed");

    const idE = generateId();
    const pathE = await writeNoteFile(
      store,
      `projects/alpha/${idE}.md`,
      "Committed E v1.\n",
    );
    const saveE = await git.commitSave(store, {
      filePath: pathE,
      writer: "codex",
      id: idE,
      project: "alpha",
      status: "active",
    });
    expect(saveE.status).toBe("committed");
    await fs.writeFile(pathE, "Hand-edited and staged E v2.\n", "utf8");
    await runHermeticGit({
      cwd: store,
      args: ["add", "--", `projects/alpha/${idE}.md`],
    });

    const afterFacts = await git.getReconciliationFacts(store);
    expect(afterFacts.status).toBe("ok");
    if (afterFacts.status !== "ok") return;
    expect(afterFacts.facts.hasHead).toBe(true);
    expect(afterFacts.facts.untracked).toContain(`projects/alpha/${idC}.md`);
    expect(afterFacts.facts.untracked).not.toContain(
      `projects/alpha/${idD}.md`,
    );
    expect(afterFacts.facts.modifiedSinceCommit).toEqual(
      [`projects/alpha/${idA}.md`, `projects/alpha/${idE}.md`].sort(),
    );
    expect(afterFacts.facts.deletedSinceCommit).toEqual([
      `projects/alpha/${idB}.md`,
    ]);
  });

  it("never leaks store path, file name, or memory content markers in real git errors or logs", async () => {
    const marker = "UNIQUE_SENSITIVE_MARKER_5501";
    const store = await makeTempDir(`memoir-store-${marker}-`);
    const stderrLines: string[] = [];
    const git = createStoreGit({ stderr: (line) => stderrLines.push(line) });

    await git.ensureRepo(store);

    // 1. Missing file with marker in filename and store path
    const missingResult = await git.commitSave(store, {
      filePath: `projects/alpha/${marker}-missing.md`,
      writer: "claude-code",
      id: generateId(),
      project: "alpha",
      status: "active",
    });
    expect(missingResult.status).toBe("failed");
    if (missingResult.status === "failed") {
      expect(missingResult.error).toBeInstanceOf(GitError);
      assertMarkerAbsent(missingResult.error, marker);
    }

    // 2. Real commit failure via index.lock with marker in content, file name, and store path
    const lockPath = path.join(store, ".git", "index.lock");
    await fs.writeFile(lockPath, "locked\n", "utf8");
    const lockedFile = await writeNoteFile(
      store,
      `projects/alpha/${marker}.md`,
      `Confidential memory body containing ${marker}\n`,
    );
    const lockedResult = await git.commitSave(store, {
      filePath: lockedFile,
      writer: "claude-code",
      id: generateId(),
      project: "alpha",
      status: "active",
    });
    expect(lockedResult.status).toBe("failed");
    if (lockedResult.status === "failed") {
      assertMarkerAbsent(lockedResult.error, marker);
    }
    await fs.rm(lockPath, { force: true });

    expect(stderrLines.join("")).not.toContain(marker);
  });
});
