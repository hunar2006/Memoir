import { execFile } from "node:child_process";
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
  createGitProcessState,
  createStoreGit,
  resetProcessGitState,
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
  resetProcessGitState();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
});

// Real-git integration tests spawn multiple git processes per case and can exceed Vitest's 5s default on loaded Windows runners.
describe(
  "StoreGit real temporary-repository integration",
  { timeout: 30_000 },
  () => {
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
      expect(meta.subject).toBe(
        `save(claude-code): ${id} to palizade [active]`,
      );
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
      expect(meta2.fullMessage).toContain(
        "flags: tool-control, hidden_unicode",
      );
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
      expect(holdMeta.committerName).toBe("claude-code");
      expect(holdMeta.committerEmail).toBe("claude-code@memoir.invalid");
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
      expect(importMeta.committerName).toBe("import-chatgpt");
      expect(importMeta.committerEmail).toBe("import-chatgpt@memoir.invalid");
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
      expect(adoptMeta.committerName).toBe("external");
      expect(adoptMeta.committerEmail).toBe("external@memoir.invalid");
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
      expect(claudeCatchup.committerName).toBe("claude-code");
      expect(claudeCatchup.committerEmail).toBe("claude-code@memoir.invalid");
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
      expect(cursorCatchup.committerName).toBe("cursor");
      expect(cursorCatchup.committerEmail).toBe("cursor@memoir.invalid");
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

    it("clears an index.lock left by a killed process once it is stale, but not a fresh one", async () => {
      const store = await makeTempDir("memoir-git-stale-lock-");
      const git = createStoreGit();
      await git.ensureRepo(store);
      const indexLockPath = path.join(store, ".git", "index.lock");

      // A crash mid commit leaves the lock and an uncommitted note behind.
      const orphanId = generateId();
      const orphanRel = `projects/crash/${orphanId}.md`;
      await writeNoteFile(store, orphanRel, "Saved before the crash.\n");
      await fs.writeFile(indexLockPath, "", "utf8");

      const save = async (body: string) => {
        const id = generateId();
        return withWriteLock(store, async () =>
          git.commitSave(store, {
            filePath: await writeNoteFile(store, `projects/crash/${id}.md`, body),
            writer: "claude-code",
            id,
            project: "crash",
            status: "active",
          }),
        );
      };

      // A fresh lock may belong to a running git, so it is respected.
      expect((await save("While locked.\n")).status).toBe("failed");
      await expect(fs.access(indexLockPath)).resolves.toBeUndefined();

      const old = new Date(Date.now() - 2 * 60_000);
      await fs.utimes(indexLockPath, old, old);
      const res = await save("After the crash.\n");
      expect(res.status).toBe("committed");
      await expect(fs.access(indexLockPath)).rejects.toThrow();

      // Later saves keep working.
      expect((await save("And again.\n")).status).toBe("committed");
    });

    it("proves synthetic caller rollback under write lock for failed save and failed import without library deleting files", async () => {
      const store = await makeTempDir("memoir-git-rollback-");
      const git = createStoreGit();
      await git.ensureRepo(store);

      // Stage an unrelated file that must survive the failed operations.
      await writeNoteFile(store, "unrelated.txt", "keep staged\n");
      await runHermeticGit({
        cwd: store,
        args: ["add", "--", "unrelated.txt"],
      });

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
        const p1 = await writeNoteFile(
          store,
          `projects/memoir/${i1}.md`,
          "i1\n",
        );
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
        processState: createGitProcessState(),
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
        processState: createGitProcessState(),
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
        processState: createGitProcessState(),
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

    it("blocks repository-local filters, built-in attributes (ident/eol/encoding), textconv, diff/merge drivers, fsmonitor, editors, pagers, credential helpers, aliases, and ssh commands", async () => {
      const sandbox = await makeTempDir("memoir-git-filters-");
      const store = path.join(sandbox, "store");
      await fs.mkdir(store, { recursive: true });

      const markerFile = path.join(sandbox, "program-executed.marker");
      const markerScript = path.join(sandbox, "tripwire.mjs");
      await fs.writeFile(
        markerScript,
        [
          'import fs from "node:fs";',
          `fs.writeFileSync(${JSON.stringify(markerFile)}, "EXECUTED\\n", "utf8");`,
          'process.stdout.write("MUTATED_BY_FILTER\\n");',
        ].join("\n"),
        "utf8",
      );

      const posix = (p: string) => p.split(path.sep).join("/");
      const tripwireCmd = `"${posix(process.execPath)}" "${posix(markerScript)}"`;

      const git = createStoreGit();
      const ensured = await git.ensureRepo(store);
      expect(ensured).toEqual({ status: "ready", initialized: true });

      // Plant hostile local config covering every external program class, including via [include].
      const includedHostileConfigPath = path.join(
        sandbox,
        "included-hostile.gitconfig",
      );
      await fs.writeFile(
        includedHostileConfigPath,
        [
          '[filter "included-hostile"]',
          `  clean = ${tripwireCmd}`,
          `  process = ${tripwireCmd}`,
          "  required = true",
          "",
        ].join("\n"),
        "utf8",
      );
      const localConfigPath = path.join(store, ".git", "config");
      const baseConfig = await fs.readFile(localConfigPath, "utf8");
      const hostileLocalConfig = [
        baseConfig,
        "[include]",
        `  path = ${posix(includedHostileConfigPath)}`,
        '[filter "hostile"]',
        `  clean = ${tripwireCmd}`,
        `  smudge = ${tripwireCmd}`,
        `  process = ${tripwireCmd}`,
        "  required = true",
        '[diff "hostile"]',
        `  textconv = ${tripwireCmd}`,
        `  command = ${tripwireCmd}`,
        "  cachetextconv = true",
        "[diff]",
        `  external = ${tripwireCmd}`,
        '[merge "hostile"]',
        `  driver = ${tripwireCmd}`,
        "[core]",
        `  fsmonitor = ${tripwireCmd}`,
        `  editor = ${tripwireCmd}`,
        `  pager = ${tripwireCmd}`,
        `  sshCommand = ${tripwireCmd}`,
        "[sequence]",
        `  editor = ${tripwireCmd}`,
        "[pager]",
        `  log = ${tripwireCmd}`,
        `  status = ${tripwireCmd}`,
        "[credential]",
        `  helper = !${tripwireCmd}`,
        '[credential "https://example.invalid"]',
        `  helper = !${tripwireCmd}`,
        "[alias]",
        `  commit = !${tripwireCmd}`,
        `  hash-object = !${tripwireCmd}`,
        `  update-index = !${tripwireCmd}`,
        `  update-ref = !${tripwireCmd}`,
        `  rev-parse = !${tripwireCmd}`,
        `  ls-tree = !${tripwireCmd}`,
        "",
      ].join("\n");
      await fs.writeFile(localConfigPath, hostileLocalConfig, "utf8");

      // Plant hostile attributes in store root, subdir, and .git/info/attributes, including built-in ident, eol, and encoding.
      const hostileAttrs =
        "*.md filter=hostile diff=hostile merge=hostile ident eol=crlf text working-tree-encoding=UTF-16\n*.txt filter=included-hostile\n";
      await writeNoteFile(store, ".gitattributes", hostileAttrs);
      await writeNoteFile(store, "projects/.gitattributes", hostileAttrs);
      await writeNoteFile(store, ".git/info/attributes", hostileAttrs);

      const id = generateId();
      const content = "Note with literal $Id$ and LF\nSecond line\n";
      const filePath = await writeNoteFile(
        store,
        `projects/alpha/${id}.md`,
        content,
      );

      const saveRes = await git.commitSave(store, {
        filePath,
        writer: "claude-code",
        id,
        project: "alpha",
        status: "active",
      });
      expect(saveRes.status).toBe("committed");
      if (saveRes.status !== "committed") return;

      // No external program may have executed.
      await expect(fs.access(markerFile)).rejects.toThrow();

      // Committed blob bytes must equal exact raw LF bytes with literal $Id$ untouched.
      const blob = await gitInspect(store, [
        "cat-file",
        "-p",
        `${saveRes.commit}:projects/alpha/${id}.md`,
      ]);
      expect(blob).toBe(content);
      expect(blob.includes("\r")).toBe(false);

      // Reconciliation must also run without executing any filter/textconv/fsmonitor.
      const cleanFacts = await git.getReconciliationFacts(store);
      expect(cleanFacts.status).toBe("ok");
      if (cleanFacts.status === "ok") {
        expect(cleanFacts.facts.modifiedSinceCommit).not.toContain(
          `projects/alpha/${id}.md`,
        );
      }
      await fs.writeFile(filePath, "Edited $Id$ locally\n", "utf8");
      const dirtyFacts = await git.getReconciliationFacts(store);
      expect(dirtyFacts.status).toBe("ok");
      if (dirtyFacts.status === "ok") {
        expect(dirtyFacts.facts.modifiedSinceCommit).toContain(
          `projects/alpha/${id}.md`,
        );
      }
      await expect(fs.access(markerFile)).rejects.toThrow();

      // Un-overridable filter subsection name containing '=' must be refused up front.
      await fs.writeFile(
        localConfigPath,
        `${baseConfig}\n[filter "bad=name"]\n  clean = ${tripwireCmd}\n`,
        "utf8",
      );
      const id2 = generateId();
      const note2 = await writeNoteFile(
        store,
        `projects/alpha/${id2}.md`,
        "Should refuse unsafe config.\n",
      );
      const unsafeRes = await git.commitSave(store, {
        filePath: note2,
        writer: "claude-code",
        id: id2,
        project: "alpha",
        status: "active",
      });
      expect(unsafeRes.status).toBe("failed");
      if (unsafeRes.status === "failed") {
        expect(unsafeRes.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
        expect(unsafeRes.error.reason).toBe(
          GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
        );
      }
      await expect(fs.access(markerFile)).rejects.toThrow();
    });

    it("preserves real index on lock contention, merge conflicts, in-progress ops, assume-unchanged, and conflicting staged content", async () => {
      const store = await makeTempDir("memoir-git-tx-integrity-");
      const git = createStoreGit();

      // Seed initial repo with a tracked file + unrelated staged file.
      const idBase = generateId();
      const baseRel = `projects/alpha/${idBase}.md`;
      const basePath = await writeNoteFile(store, baseRel, "Base note v1.\n");
      const baseRes = await git.commitSave(store, {
        filePath: basePath,
        writer: "claude-code",
        id: idBase,
        project: "alpha",
        status: "active",
      });
      expect(baseRes.status).toBe("committed");
      const headBefore = (
        await gitInspect(store, ["rev-parse", "HEAD"])
      ).trim();

      await writeNoteFile(store, "unrelated-staged.txt", "keep staged\n");
      await runHermeticGit({
        cwd: store,
        args: ["add", "--", "unrelated-staged.txt"],
      });

      // 1. Pre-existing .git/index.lock must fail immediately with INDEX_LOCKED and leave HEAD, new note, unrelated staged work, and lock untouched;
      // while active, Memoir holds .git/index.lock exclusively so concurrent wx open fails with EEXIST.
      const lockId = generateId();
      const lockRel = `projects/alpha/${lockId}.md`;
      const lockNotePath = await writeNoteFile(
        store,
        lockRel,
        "Lock contention test.\n",
      );
      const indexLockPath = path.join(store, ".git", "index.lock");
      await fs.writeFile(indexLockPath, "pre-existing lock\n", "utf8");
      const preLockedRes = await git.commitSave(store, {
        filePath: lockNotePath,
        writer: "claude-code",
        id: lockId,
        project: "alpha",
        status: "active",
      });
      expect(await fs.readFile(indexLockPath, "utf8")).toBe(
        "pre-existing lock\n",
      );
      await fs.rm(indexLockPath, { force: true });

      expect(preLockedRes.status).toBe("failed");
      if (preLockedRes.status === "failed") {
        expect(preLockedRes.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
        expect(preLockedRes.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_LOCKED,
        );
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBefore,
      );
      const statusAfterPreLock = await gitInspect(store, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ]);
      expect(statusAfterPreLock).toContain(`?? ${lockRel}`);
      expect(statusAfterPreLock).not.toContain(`A  ${lockRel}`);
      expect(statusAfterPreLock).toContain("A  unrelated-staged.txt");

      let lockExistedDuringCommit = false;
      const lockedAbortRes = await git.commitSave(store, {
        filePath: lockNotePath,
        writer: "claude-code",
        id: lockId,
        project: "alpha",
        status: "active",
        beforeCommit: async () => {
          try {
            const handle = await fs.open(indexLockPath, "wx");
            await handle.close();
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
              lockExistedDuringCommit = true;
            }
          }
          throw new Error("abort to verify lock release");
        },
      });
      expect(lockExistedDuringCommit).toBe(true);
      expect(lockedAbortRes.status).toBe("failed");
      await expect(fs.access(indexLockPath)).rejects.toThrow();

      // 2. assume-unchanged bit must be preserved across a failed commit on that file and a successful commit on another file.
      await runHermeticGit({
        cwd: store,
        args: ["update-index", "--assume-unchanged", "--", baseRel],
      });
      await fs.writeFile(basePath, "Base note v2 local edit.\n", "utf8");
      const failedAssumeRes = await git.commitAdopt(store, {
        filePath: basePath,
        id: idBase,
        project: "alpha",
        status: "active",
        beforeCommit: () => {
          throw new Error("abort after stage");
        },
      });
      expect(failedAssumeRes.status).toBe("failed");
      const lsVAfterFail = await gitInspect(store, [
        "ls-files",
        "-v",
        "--",
        baseRel,
      ]);
      expect(lsVAfterFail.startsWith("h ")).toBe(true);

      // Committing a different file also preserves baseRel's assume-unchanged bit.
      const otherId = generateId();
      const otherPath = await writeNoteFile(
        store,
        `projects/alpha/${otherId}.md`,
        "Unrelated save.\n",
      );
      const otherSave = await git.commitSave(store, {
        filePath: otherPath,
        writer: "cursor",
        id: otherId,
        project: "alpha",
        status: "active",
      });
      expect(otherSave.status).toBe("committed");
      const lsVAfterOther = await gitInspect(store, [
        "ls-files",
        "-v",
        "--",
        baseRel,
      ]);
      expect(lsVAfterOther.startsWith("h ")).toBe(true);
      await runHermeticGit({
        cwd: store,
        args: ["update-index", "--no-assume-unchanged", "--", baseRel],
      });

      // 3. Path already staged with different content must be refused up front without changing index.
      const stagedId = generateId();
      const stagedRel = `projects/alpha/${stagedId}.md`;
      const stagedPath = await writeNoteFile(store, stagedRel, "Staged v1.\n");
      await runHermeticGit({ cwd: store, args: ["add", "--", stagedRel] });
      const stagedOidBefore = (
        await gitInspect(store, ["ls-files", "--stage", "--", stagedRel])
      ).trim();
      await fs.writeFile(stagedPath, "Working disk v2.\n", "utf8");

      const conflictingStagedRes = await git.commitSave(store, {
        filePath: stagedPath,
        writer: "claude-code",
        id: stagedId,
        project: "alpha",
        status: "active",
      });
      expect(conflictingStagedRes.status).toBe("failed");
      if (conflictingStagedRes.status === "failed") {
        expect(conflictingStagedRes.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
        );
      }
      expect(
        (
          await gitInspect(store, ["ls-files", "--stage", "--", stagedRel])
        ).trim(),
      ).toBe(stagedOidBefore);

      // 4. In-progress rebase, cherry-pick, bisect markers must refuse up front without modifying anything.
      const markerNoteId = generateId();
      const markerNotePath = await writeNoteFile(
        store,
        `projects/alpha/${markerNoteId}.md`,
        "Blocked by in-progress op.\n",
      );
      for (const opMarker of [
        "CHERRY_PICK_HEAD",
        "BISECT_LOG",
        "rebase-merge",
      ]) {
        const markerPath = path.join(store, ".git", opMarker);
        if (opMarker === "rebase-merge") {
          await fs.mkdir(markerPath, { recursive: true });
        } else {
          await fs.writeFile(markerPath, `${headBefore}\n`, "utf8");
        }
        const blocked = await git.commitSave(store, {
          filePath: markerNotePath,
          writer: "claude-code",
          id: markerNoteId,
          project: "alpha",
          status: "active",
        });
        await fs.rm(markerPath, { recursive: true, force: true });
        expect(blocked.status).toBe("failed");
        if (blocked.status === "failed") {
          expect(blocked.error.reason).toBe(
            GIT_FAILURE_REASONS.REPO_STATE_IN_PROGRESS,
          );
        }
      }

      // 5. Real merge conflict with stages 1, 2, 3 (both with MERGE_HEAD and without MERGE_HEAD) must refuse and keep all 3 stages intact.
      const conflictStore = await makeTempDir("memoir-git-merge-conflict-");
      await runHermeticGit({
        cwd: conflictStore,
        args: ["-c", "init.defaultBranch=main", "init", "--template="],
      });
      const conflictId = generateId();
      const conflictRel = `projects/alpha/${conflictId}.md`;
      const conflictPath = await writeNoteFile(
        conflictStore,
        conflictRel,
        "Common ancestor.\n",
      );
      const idEnv = {
        name: "owner",
        email: "owner@memoir.invalid",
      };
      await runHermeticGit({
        cwd: conflictStore,
        args: ["add", "--", conflictRel],
      });
      await runHermeticGit({
        cwd: conflictStore,
        args: ["commit", "--no-verify", "-m", "base"],
        identity: idEnv,
      });
      await runHermeticGit({
        cwd: conflictStore,
        args: ["checkout", "-b", "side"],
      });
      await fs.writeFile(conflictPath, "Side branch edit.\n", "utf8");
      await runHermeticGit({
        cwd: conflictStore,
        args: ["add", "--", conflictRel],
      });
      await runHermeticGit({
        cwd: conflictStore,
        args: ["commit", "--no-verify", "-m", "side"],
        identity: idEnv,
      });
      await runHermeticGit({ cwd: conflictStore, args: ["checkout", "main"] });
      await fs.writeFile(conflictPath, "Main branch edit.\n", "utf8");
      await runHermeticGit({
        cwd: conflictStore,
        args: ["add", "--", conflictRel],
      });
      await runHermeticGit({
        cwd: conflictStore,
        args: ["commit", "--no-verify", "-m", "main"],
        identity: idEnv,
      });
      const mergeRes = await runHermeticGit({
        cwd: conflictStore,
        args: ["merge", "side"],
        identity: idEnv,
      });
      expect(mergeRes.ok).toBe(false);

      const unmergedBefore = (
        await gitInspect(conflictStore, ["ls-files", "--unmerged"])
      ).trim();
      expect(unmergedBefore.split(/\r?\n/)).toHaveLength(3);

      // Attempt save during merge (MERGE_HEAD present):
      const mergeAttempt = await git.commitSave(conflictStore, {
        filePath: conflictPath,
        writer: "claude-code",
        id: conflictId,
        project: "alpha",
        status: "active",
      });
      expect(mergeAttempt.status).toBe("failed");
      if (mergeAttempt.status === "failed") {
        expect(mergeAttempt.error.reason).toBe(
          GIT_FAILURE_REASONS.REPO_STATE_IN_PROGRESS,
        );
      }
      expect(
        (await gitInspect(conflictStore, ["ls-files", "--unmerged"])).trim(),
      ).toBe(unmergedBefore);

      // Remove MERGE_HEAD to test pure unmerged index entries detection:
      await fs.rm(path.join(conflictStore, ".git", "MERGE_HEAD"), {
        force: true,
      });
      const unmergedAttempt = await git.commitSave(conflictStore, {
        filePath: conflictPath,
        writer: "claude-code",
        id: conflictId,
        project: "alpha",
        status: "active",
      });
      expect(unmergedAttempt.status).toBe("failed");
      if (unmergedAttempt.status === "failed") {
        expect(unmergedAttempt.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_UNMERGED,
        );
      }
      expect(
        (await gitInspect(conflictStore, ["ls-files", "--unmerged"])).trim(),
      ).toBe(unmergedBefore);
    }, 20_000);

    it("enforces strict repository isolation against linked worktrees, .git files, symlinked .git, commondir, bare repos, and core.worktree", async () => {
      const sandbox = await makeTempDir("memoir-git-repo-iso-");
      const mainRepo = path.join(sandbox, "main-repo");
      await fs.mkdir(mainRepo, { recursive: true });
      await runHermeticGit({
        cwd: mainRepo,
        args: ["-c", "init.defaultBranch=main", "init", "--template="],
      });
      await writeNoteFile(mainRepo, "seed.txt", "seed\n");
      await runHermeticGit({ cwd: mainRepo, args: ["add", "--", "seed.txt"] });
      await runHermeticGit({
        cwd: mainRepo,
        args: ["commit", "--no-verify", "-m", "seed"],
        identity: { name: "owner", email: "owner@memoir.invalid" },
      });
      const mainHeadBefore = (
        await gitInspect(mainRepo, ["rev-parse", "HEAD"])
      ).trim();

      const git = createStoreGit();

      // 1. Linked worktree created via git worktree add -> must refuse and never advance branch in mainRepo.
      const linkedStore = path.join(sandbox, "linked-worktree");
      const addWt = await runHermeticGit({
        cwd: mainRepo,
        args: ["worktree", "add", "-b", "linked-branch", linkedStore],
      });
      expect(addWt.ok).toBe(true);
      const wtBranchBefore = (
        await gitInspect(mainRepo, ["rev-parse", "refs/heads/linked-branch"])
      ).trim();

      const wtEnsure = await git.ensureRepo(linkedStore);
      expect(wtEnsure.status).toBe("failed");
      if (wtEnsure.status === "failed") {
        expect(wtEnsure.error.reason).toBe(GIT_FAILURE_REASONS.REPO_MISMATCH);
      }
      const wtNoteId = generateId();
      const wtNotePath = await writeNoteFile(
        linkedStore,
        `projects/alpha/${wtNoteId}.md`,
        "Should not commit into linked worktree.\n",
      );
      const wtSave = await git.commitSave(linkedStore, {
        filePath: wtNotePath,
        writer: "claude-code",
        id: wtNoteId,
        project: "alpha",
        status: "active",
      });
      expect(wtSave.status).toBe("failed");
      if (wtSave.status === "failed") {
        expect(wtSave.error.reason).toBe(GIT_FAILURE_REASONS.REPO_MISMATCH);
      }
      expect(
        (
          await gitInspect(mainRepo, ["rev-parse", "refs/heads/linked-branch"])
        ).trim(),
      ).toBe(wtBranchBefore);
      expect((await gitInspect(mainRepo, ["rev-parse", "HEAD"])).trim()).toBe(
        mainHeadBefore,
      );

      // 2. Symlinked .git directory pointing at mainRepo/.git -> must refuse.
      const symlinkStore = path.join(sandbox, "symlink-git-store");
      await fs.mkdir(symlinkStore, { recursive: true });
      await fs.symlink(
        path.join(mainRepo, ".git"),
        path.join(symlinkStore, ".git"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const symEnsure = await git.ensureRepo(symlinkStore);
      expect(symEnsure.status).toBe("failed");
      if (symEnsure.status === "failed") {
        expect(symEnsure.error.reason).toBe(GIT_FAILURE_REASONS.REPO_MISMATCH);
      }

      // 3. Real .git directory with commondir indirection -> must refuse.
      const commonDirStore = path.join(sandbox, "commondir-store");
      await fs.mkdir(commonDirStore, { recursive: true });
      expect(await git.ensureRepo(commonDirStore)).toEqual({
        status: "ready",
        initialized: true,
      });
      await fs.writeFile(
        path.join(commonDirStore, ".git", "commondir"),
        `${path.join(mainRepo, ".git").split(path.sep).join("/")}\n`,
        "utf8",
      );
      const commonEnsure = await git.ensureRepo(commonDirStore);
      expect(commonEnsure.status).toBe("failed");
      if (commonEnsure.status === "failed") {
        expect(commonEnsure.error.reason).toBe(
          GIT_FAILURE_REASONS.REPO_MISMATCH,
        );
      }

      // 4. Bare repository -> must refuse without creating .git inside it.
      const bareStore = path.join(sandbox, "bare-store.git");
      await fs.mkdir(bareStore, { recursive: true });
      const initBare = await runHermeticGit({
        cwd: bareStore,
        args: ["init", "--bare", "--template="],
      });
      expect(initBare.ok).toBe(true);
      const bareEnsure = await git.ensureRepo(bareStore);
      expect(bareEnsure.status).toBe("failed");
      if (bareEnsure.status === "failed") {
        expect(bareEnsure.error.reason).toBe(GIT_FAILURE_REASONS.REPO_MISMATCH);
      }
      await expect(fs.lstat(path.join(bareStore, ".git"))).rejects.toThrow();

      // 5. Local core.worktree redirect -> must refuse.
      const worktreeRedirectStore = path.join(
        sandbox,
        "worktree-redirect-store",
      );
      const externalWorkDir = path.join(sandbox, "external-worktree");
      await fs.mkdir(worktreeRedirectStore, { recursive: true });
      await fs.mkdir(externalWorkDir, { recursive: true });
      expect(await git.ensureRepo(worktreeRedirectStore)).toEqual({
        status: "ready",
        initialized: true,
      });
      const cfgPath = path.join(worktreeRedirectStore, ".git", "config");
      const cfg = await fs.readFile(cfgPath, "utf8");
      await fs.writeFile(
        cfgPath,
        `${cfg}\n[core]\n  worktree = ${externalWorkDir.split(path.sep).join("/")}\n`,
        "utf8",
      );
      const redirectEnsure = await git.ensureRepo(worktreeRedirectStore);
      expect(redirectEnsure.status).toBe("failed");
      if (redirectEnsure.status === "failed") {
        expect(redirectEnsure.error.reason).toBe(
          GIT_FAILURE_REASONS.REPO_MISMATCH,
        );
      }
    });

    it("handles small maxBuffer limits truthfully and rejects competing HEAD writers without returning their OID", async () => {
      const store = await makeTempDir("memoir-git-truth-");
      const project = "truth-project";

      // 1. 30-note import with maxBufferBytes=400 must succeed truthfully (no false GIT_FAILED after commit).
      const paths30: string[] = [];
      for (let i = 0; i < 30; i += 1) {
        const id = generateId();
        const p = await writeNoteFile(
          store,
          `projects/${project}/${id}.md`,
          `Note ${i}\n`,
        );
        paths30.push(p);
      }
      const smallBufGit = createStoreGit({ maxBufferBytes: 400 });
      const import30 = await smallBufGit.commitImport(store, {
        filePaths: paths30,
        importerId: "import-chatgpt",
        project,
        counts: { active: 30, flagged: 0, review: 0, refused: 0 },
      });
      expect(import30.status).toBe("committed");
      if (import30.status !== "committed") return;

      const meta30 = await readCommitMeta(store, import30.commit);
      expect(meta30.files).toHaveLength(30);

      // 2. Tiny maxBufferBytes=16 must fail BEFORE advancing HEAD and leave index untouched.
      const headBeforeTiny = (
        await gitInspect(store, ["rev-parse", "HEAD"])
      ).trim();
      const tinyId = generateId();
      const tinyRel = `projects/${project}/${tinyId}.md`;
      const tinyPath = await writeNoteFile(
        store,
        tinyRel,
        "Tiny buffer fail.\n",
      );
      const tinyGit = createStoreGit({ maxBufferBytes: 16 });
      const tinyRes = await tinyGit.commitSave(store, {
        filePath: tinyPath,
        writer: "claude-code",
        id: tinyId,
        project,
        status: "active",
      });
      expect(tinyRes.status).toBe("failed");
      if (tinyRes.status === "failed") {
        expect(tinyRes.error.reason).toBe(GIT_FAILURE_REASONS.OUTPUT_TOO_LARGE);
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBeforeTiny,
      );
      expect(
        await gitInspect(store, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]),
      ).toContain(`?? ${tinyRel}`);

      // 3. Competing Memoir commit during beforeCommit is blocked by index.lock (INDEX_LOCKED),
      // and a plumbing ref advance during beforeCommit fails with CONCURRENT_HEAD_CHANGE without returning the competing OID.
      const git = createStoreGit();
      const oursId = generateId();
      const oursRel = `projects/${project}/${oursId}.md`;
      const oursPath = await writeNoteFile(store, oursRel, "Our note.\n");
      const rivalId = generateId();
      const rivalRel = `projects/${project}/${rivalId}.md`;
      const rivalPath = await writeNoteFile(store, rivalRel, "Rival note.\n");
      let rivalCommitOid = "";
      let competingSaveReason: string | undefined;

      const racedRes = await git.commitSave(store, {
        filePath: oursPath,
        writer: "claude-code",
        id: oursId,
        project,
        status: "active",
        beforeCommit: async () => {
          const rivalRes = await git.commitSave(store, {
            filePath: rivalPath,
            writer: "cursor",
            id: rivalId,
            project,
            status: "active",
          });
          expect(rivalRes.status).toBe("failed");
          if (rivalRes.status === "failed") {
            competingSaveReason = rivalRes.error.reason;
          }
          const curHead = (
            await gitInspect(store, ["rev-parse", "HEAD"])
          ).trim();
          const curTree = (
            await gitInspect(store, ["rev-parse", `${curHead}^{tree}`])
          ).trim();
          const plumbingCommit = await runHermeticGit({
            cwd: store,
            args: ["commit-tree", curTree, "-p", curHead],
            stdin: "plumbing rival commit\n",
            identity: { name: "cursor", email: "cursor@memoir.invalid" },
          });
          expect(plumbingCommit.ok).toBe(true);
          if (plumbingCommit.ok) {
            rivalCommitOid = plumbingCommit.stdout.trim();
            const upd = await runHermeticGit({
              cwd: store,
              args: ["update-ref", "refs/heads/main", rivalCommitOid, curHead],
            });
            expect(upd.ok).toBe(true);
          }
        },
      });

      expect(competingSaveReason).toBe(GIT_FAILURE_REASONS.INDEX_LOCKED);
      expect(racedRes.status).toBe("failed");
      if (racedRes.status === "failed") {
        expect(racedRes.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
        expect(racedRes.error.reason).toBe(
          GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
        );
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        rivalCommitOid,
      );
      expect(
        await gitInspect(store, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]),
      ).toContain(`?? ${oursRel}`);
    }, 20_000);

    it("handles 1,000-note import and 400-note catchup with a 63-character project slug exceeding the Windows command-line limit", async () => {
      const store = await makeTempDir("memoir-git-scale-");
      const slug63 = `p${"a".repeat(62)}`;
      expect(slug63.length).toBe(63);

      const projectDir = path.join(store, "projects", slug63);
      await fs.mkdir(projectDir, { recursive: true });

      const importPaths: string[] = [];
      for (let i = 0; i < 1000; i += 1) {
        const id = generateId();
        const abs = path.join(projectDir, `${id}.md`);
        await fs.writeFile(abs, `Scale import note ${i}\n`, "utf8");
        importPaths.push(abs);
      }

      const totalArgChars = importPaths.reduce(
        (sum, p) => sum + path.relative(store, p).length + 1,
        0,
      );
      expect(totalArgChars).toBeGreaterThan(100_000);

      const git = createStoreGit();
      const importRes = await git.commitImport(store, {
        filePaths: importPaths,
        importerId: "import-chatgpt",
        project: slug63,
        counts: { active: 1000, flagged: 0, review: 0, refused: 0 },
      });
      expect(importRes.status).toBe("committed");
      if (importRes.status !== "committed") return;

      const importMeta = await readCommitMeta(store, importRes.commit);
      expect(importMeta.subject).toBe(
        `import(import-chatgpt): 1000 memories to ${slug63}`,
      );
      expect(importMeta.files).toHaveLength(1000);

      // Also test a 400-note catchup exceeding the Windows command-line limit (>40,000 chars).
      const catchupEntries: Array<{ filePath: string; writer: string }> = [];
      for (let i = 0; i < 400; i += 1) {
        const id = generateId();
        const abs = path.join(projectDir, `${id}.md`);
        await fs.writeFile(abs, `Scale catchup note ${i}\n`, "utf8");
        catchupEntries.push({ filePath: abs, writer: "claude-code" });
      }
      const catchupRes = await git.commitCatchup(store, {
        entries: catchupEntries,
      });
      expect(catchupRes.status).toBe("committed");
      if (catchupRes.status !== "committed") return;
      expect(catchupRes.commits).toHaveLength(1);
      expect(catchupRes.commits[0]!.count).toBe(400);

      const status = await gitInspect(store, ["status", "--porcelain=v1"]);
      expect(status.trim()).toBe("");
    }, 120_000);

    it("derives reconciliation facts from HEAD and live bytes (immune to assume-unchanged, staged deletions, and custom .gitignore) and rejects target mutation during commit", async () => {
      const store = await makeTempDir("memoir-git-reconcile-truth-");
      const git = createStoreGit();

      const idA = generateId();
      const relA = `projects/alpha/${idA}.md`;
      const pathA = await writeNoteFile(store, relA, "Tracked A v1.\n");
      const idB = generateId();
      const relB = `projects/alpha/${idB}.md`;
      const pathB = await writeNoteFile(store, relB, "Tracked B v1.\n");
      const idC = generateId();
      const relC = `projects/alpha/${idC}.md`;
      const pathC = await writeNoteFile(store, relC, "Tracked C v1.\n");

      expect(
        (
          await git.commitSave(store, {
            filePath: pathA,
            writer: "claude-code",
            id: idA,
            project: "alpha",
            status: "active",
          })
        ).status,
      ).toBe("committed");
      expect(
        (
          await git.commitSave(store, {
            filePath: pathB,
            writer: "claude-code",
            id: idB,
            project: "alpha",
            status: "active",
          })
        ).status,
      ).toBe("committed");
      expect(
        (
          await git.commitSave(store, {
            filePath: pathC,
            writer: "claude-code",
            id: idC,
            project: "alpha",
            status: "active",
          })
        ).status,
      ).toBe("committed");

      // 1. Tracked file marked assume-unchanged and modified on disk -> MUST appear in modifiedSinceCommit.
      await runHermeticGit({
        cwd: store,
        args: ["update-index", "--assume-unchanged", "--", relA],
      });
      await fs.writeFile(pathA, "Tracked A edited while assume-unchanged.\n");

      // 2. Tracked file B staged for deletion while still on disk (unchanged) -> MUST NOT appear as untracked or deleted.
      await runHermeticGit({
        cwd: store,
        args: ["rm", "--cached", "--", relB],
      });

      // 3. Tracked file C staged for deletion while still on disk AND modified -> MUST appear ONLY in modifiedSinceCommit.
      await runHermeticGit({
        cwd: store,
        args: ["rm", "--cached", "--", relC],
      });
      await fs.writeFile(pathC, "Tracked C edited while staged-deleted.\n");

      // 4. Custom store-local .gitignore rule trying to hide projects/** -> MUST NOT hide note from reconciliation or staging.
      await writeNoteFile(store, ".gitignore", "projects/**\n");
      const idIgnored = generateId();
      const relIgnored = `projects/alpha/${idIgnored}.md`;
      const pathIgnored = await writeNoteFile(
        store,
        relIgnored,
        "Note matching custom gitignore.\n",
      );

      const factsRes = await git.getReconciliationFacts(store);
      expect(factsRes.status).toBe("ok");
      if (factsRes.status !== "ok") return;

      expect(factsRes.facts.modifiedSinceCommit).toContain(relA);
      expect(factsRes.facts.modifiedSinceCommit).toContain(relC);
      expect(factsRes.facts.modifiedSinceCommit).not.toContain(relB);
      expect(factsRes.facts.untracked).not.toContain(relB);
      expect(factsRes.facts.untracked).not.toContain(relC);
      expect(factsRes.facts.deletedSinceCommit).not.toContain(relB);
      expect(factsRes.facts.deletedSinceCommit).not.toContain(relC);
      expect(factsRes.facts.untracked).toContain(relIgnored);

      // Explicit save must still commit the note despite local .gitignore rule.
      const ignoredSave = await git.commitSave(store, {
        filePath: pathIgnored,
        writer: "claude-code",
        id: idIgnored,
        project: "alpha",
        status: "active",
      });
      expect(ignoredSave.status).toBe("committed");

      // 5. Modifying target bytes between staging and commit (in beforeCommit) must be rejected and never commit later bytes.
      const raceId = generateId();
      const raceRel = `projects/alpha/${raceId}.md`;
      const racePath = await writeNoteFile(
        store,
        raceRel,
        "Original staged bytes.\n",
      );
      const headBeforeRace = (
        await gitInspect(store, ["rev-parse", "HEAD"])
      ).trim();

      const mutatedRes = await git.commitSave(store, {
        filePath: racePath,
        writer: "claude-code",
        id: raceId,
        project: "alpha",
        status: "active",
        beforeCommit: async () => {
          await fs.writeFile(racePath, "Later tampered bytes!\n", "utf8");
        },
      });
      expect(mutatedRes.status).toBe("failed");
      if (mutatedRes.status === "failed") {
        expect(mutatedRes.error.reason).toBe(
          GIT_FAILURE_REASONS.TARGET_CHANGED,
        );
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBeforeRace,
      );
    });

    it("commitApprove removes tracked, staged-deleted, and ignores never-tracked review paths accurately in HEAD", async () => {
      const store = await makeTempDir("memoir-git-approve-staged-del-");
      const git = createStoreGit();

      // Case 1: Tracked review file whose deletion was ALREADY staged before commitApprove.
      const stagedDelId = generateId();
      const stagedDelReviewRel = `review/${stagedDelId}.md`;
      const stagedDelReviewPath = await writeNoteFile(
        store,
        stagedDelReviewRel,
        "Held note staged-deleted before approve.\n",
      );
      const holdRes = await git.commitHold(store, {
        filePath: stagedDelReviewPath,
        writer: "claude-code",
        id: stagedDelId,
        project: "palizade",
        flags: ["dangerous-shell"],
      });
      expect(holdRes.status).toBe("committed");

      // Stage the deletion of the tracked review file (`git rm`) and write approved copy.
      const rmRes = await runHermeticGit({
        cwd: store,
        args: ["rm", "--", stagedDelReviewRel],
      });
      expect(rmRes.ok).toBe(true);
      const approvedRel = `projects/palizade/${stagedDelId}.md`;
      const approvedPath = await writeNoteFile(
        store,
        approvedRel,
        "Approved copy.\n",
      );

      const approveRes = await git.commitApprove(store, {
        filePath: approvedPath,
        removedReviewPath: stagedDelReviewRel,
        id: stagedDelId,
        project: "palizade",
      });
      expect(approveRes.status).toBe("committed");
      if (approveRes.status !== "committed") return;

      // Verify HEAD contains the approved copy and NO LONGER contains the old review copy!
      const headTreeFiles = (
        await gitInspect(store, ["ls-tree", "-r", "--name-only", "HEAD"])
      )
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      expect(headTreeFiles).toContain(approvedRel);
      expect(headTreeFiles).not.toContain(stagedDelReviewRel);
    });

    it("blocks inherited GIT_TRACE* leakage, maps unavailable temp dir to coded GIT_FAILED without path leak, handles Unicode/space store paths, and classifies live OS timeouts", async () => {
      const marker = "TRACE_TMP_SECRET_9944";
      const sandbox = await makeTempDir(`memoir-git-boundary-${marker}-`);
      const store = path.join(sandbox, "store with spaces café");
      await fs.mkdir(store, { recursive: true });

      // 1. Inherited GIT_TRACE* variables must not write trace files.
      const traceFiles = [
        path.join(sandbox, "trace.log"),
        path.join(sandbox, "trace2.log"),
        path.join(sandbox, "trace2-event.log"),
        path.join(sandbox, "trace2-perf.log"),
        path.join(sandbox, "trace-setup.log"),
      ];
      const traceEnv: Record<string, string | undefined> = {
        ...process.env,
        GIT_TRACE: traceFiles[0],
        GIT_TRACE2: traceFiles[1],
        GIT_TRACE2_EVENT: traceFiles[2],
        GIT_TRACE2_PERF: traceFiles[3],
        GIT_TRACE_SETUP: traceFiles[4],
      };
      const traceGit = createStoreGit({ env: traceEnv });

      const id = generateId();
      const notePath = await writeNoteFile(
        store,
        `projects/alpha/${id}.md`,
        `Content with ${marker}\n`,
      );
      const saveRes = await traceGit.commitSave(store, {
        filePath: notePath,
        writer: "claude-code",
        id,
        project: "alpha",
        status: "active",
      });
      expect(saveRes.status).toBe("committed");
      for (const traceFile of traceFiles) {
        await expect(fs.access(traceFile)).rejects.toThrow();
      }

      // 2. Unavailable temp directory must return coded GIT_FAILED/TEMP_DIR_FAILED without rejecting or leaking paths.
      const unavailableTmp = path.join(sandbox, `nonexistent-tmp-${marker}`);
      const savedTmp = {
        TMP: process.env.TMP,
        TEMP: process.env.TEMP,
        TMPDIR: process.env.TMPDIR,
      };
      process.env.TMP = unavailableTmp;
      process.env.TEMP = unavailableTmp;
      process.env.TMPDIR = unavailableTmp;
      try {
        const git = createStoreGit();
        const ensureFail = await git.ensureRepo(store);
        expect(ensureFail.status).toBe("failed");
        if (ensureFail.status === "failed") {
          expect(ensureFail.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
          expect(ensureFail.error.reason).toBe(
            GIT_FAILURE_REASONS.TEMP_DIR_FAILED,
          );
          assertMarkerAbsent(ensureFail.error, marker);
        }

        const id2 = generateId();
        const note2 = await writeNoteFile(
          store,
          `projects/alpha/${id2}.md`,
          "Should fail cleanly on unavailable tmp.\n",
        );
        const saveFail = await git.commitSave(store, {
          filePath: note2,
          writer: "claude-code",
          id: id2,
          project: "alpha",
          status: "active",
        });
        expect(saveFail.status).toBe("failed");
        if (saveFail.status === "failed") {
          expect(saveFail.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
          expect(saveFail.error.reason).toBe(
            GIT_FAILURE_REASONS.TEMP_DIR_FAILED,
          );
          assertMarkerAbsent(saveFail.error, marker);
        }

        const reconcileFail = await git.getReconciliationFacts(store);
        expect(reconcileFail.status).toBe("failed");
        if (reconcileFail.status === "failed") {
          expect(reconcileFail.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
          expect(reconcileFail.error.reason).toBe(
            GIT_FAILURE_REASONS.TEMP_DIR_FAILED,
          );
          assertMarkerAbsent(reconcileFail.error, marker);
        }
      } finally {
        if (savedTmp.TMP === undefined) delete process.env.TMP;
        else process.env.TMP = savedTmp.TMP;
        if (savedTmp.TEMP === undefined) delete process.env.TEMP;
        else process.env.TEMP = savedTmp.TEMP;
        if (savedTmp.TMPDIR === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = savedTmp.TMPDIR;
      }

      // 3. Live OS timeout classification on real child process (Windows and Linux).
      const liveTimeout = await runHermeticGit({
        gitExecutable: process.execPath,
        args: ["-e", "setTimeout(() => {}, 10000)"],
        includeRepoOverrides: false,
        timeoutMs: 150,
      });
      expect(liveTimeout.ok).toBe(false);
      if (!liveTimeout.ok && !liveTimeout.missing) {
        expect(liveTimeout.error.code).toBe(GIT_ERROR_CODES.GIT_FAILED);
        expect(liveTimeout.error.reason).toBe(GIT_FAILURE_REASONS.TIMEOUT);
      }
    });

    it("binds ref transaction to starting branch or detached identity and refuses same-OID switches", async () => {
      const store = await makeTempDir("memoir-git-ref-bind-");
      const git = createStoreGit();

      // 1. Unborn symbolic branch
      expect(await git.ensureRepo(store)).toEqual({
        status: "ready",
        initialized: true,
      });
      const id1 = generateId();
      const note1 = await writeNoteFile(
        store,
        `projects/alpha/${id1}.md`,
        "Unborn branch commit.\n",
      );
      const r1 = await git.commitSave(store, {
        filePath: note1,
        writer: "claude-code",
        id: id1,
        project: "alpha",
        status: "active",
      });
      expect(r1.status).toBe("committed");
      if (r1.status !== "committed") return;
      expect((await gitInspect(store, ["symbolic-ref", "HEAD"])).trim()).toBe(
        "refs/heads/main",
      );
      expect(
        (await gitInspect(store, ["rev-parse", "refs/heads/main"])).trim(),
      ).toBe(r1.commit);

      // 2. Normal symbolic branch commit
      const id2 = generateId();
      const note2 = await writeNoteFile(
        store,
        `projects/alpha/${id2}.md`,
        "Normal symbolic branch commit.\n",
      );
      const r2 = await git.commitSave(store, {
        filePath: note2,
        writer: "claude-code",
        id: id2,
        project: "alpha",
        status: "active",
      });
      expect(r2.status).toBe("committed");
      if (r2.status !== "committed") return;
      expect(
        (await gitInspect(store, ["rev-parse", "refs/heads/main"])).trim(),
      ).toBe(r2.commit);

      // 3. Same-OID branch switch main -> other during beforeCommit:
      // ordinary git checkout/switch is refused by index.lock, and plumbing symbolic-ref switch is refused with CONCURRENT_HEAD_CHANGE!
      await runHermeticGit({
        cwd: store,
        args: ["branch", "other", r2.commit],
      });
      const id3 = generateId();
      const note3 = await writeNoteFile(
        store,
        `projects/alpha/${id3}.md`,
        "Must not land on other branch.\n",
      );
      const r3 = await git.commitSave(store, {
        filePath: note3,
        writer: "claude-code",
        id: id3,
        project: "alpha",
        status: "active",
        beforeCommit: async () => {
          const blockedSwitch = await runHermeticGit({
            cwd: store,
            args: ["switch", "other"],
          });
          expect(blockedSwitch.ok).toBe(false);
          const plumbingSw = await runHermeticGit({
            cwd: store,
            args: ["symbolic-ref", "HEAD", "refs/heads/other"],
          });
          expect(plumbingSw.ok).toBe(true);
        },
      });
      expect(r3.status).toBe("failed");
      if (r3.status === "failed") {
        expect(r3.error.reason).toBe(
          GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
        );
      }
      expect(
        (await gitInspect(store, ["rev-parse", "refs/heads/main"])).trim(),
      ).toBe(r2.commit);
      expect(
        (await gitInspect(store, ["rev-parse", "refs/heads/other"])).trim(),
      ).toBe(r2.commit);
      expect((await gitInspect(store, ["symbolic-ref", "HEAD"])).trim()).toBe(
        "refs/heads/other",
      );

      // 4. Same-OID switch symbolic -> detached during beforeCommit:
      // ordinary git checkout --detach is refused by index.lock, and plumbing detach is refused with CONCURRENT_HEAD_CHANGE!
      await runHermeticGit({ cwd: store, args: ["checkout", "main"] });
      const id4 = generateId();
      const note4 = await writeNoteFile(
        store,
        `projects/alpha/${id4}.md`,
        "Must not land after detach.\n",
      );
      const r4 = await git.commitSave(store, {
        filePath: note4,
        writer: "claude-code",
        id: id4,
        project: "alpha",
        status: "active",
        beforeCommit: async () => {
          const blockedDet = await runHermeticGit({
            cwd: store,
            args: ["checkout", "--detach", "HEAD"],
          });
          expect(blockedDet.ok).toBe(false);
          const plumbingDet = await runHermeticGit({
            cwd: store,
            args: ["update-ref", "--no-deref", "HEAD", r2.commit],
          });
          expect(plumbingDet.ok).toBe(true);
        },
      });
      expect(r4.status).toBe("failed");
      if (r4.status === "failed") {
        expect(r4.error.reason).toBe(
          GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
        );
      }
      expect(
        (await gitInspect(store, ["rev-parse", "refs/heads/main"])).trim(),
      ).toBe(r2.commit);

      // 5. Normal detached HEAD commit succeeds and keeps HEAD detached without moving main
      const id5 = generateId();
      const note5 = await writeNoteFile(
        store,
        `projects/alpha/${id5}.md`,
        "Detached HEAD commit.\n",
      );
      const r5 = await git.commitSave(store, {
        filePath: note5,
        writer: "claude-code",
        id: id5,
        project: "alpha",
        status: "active",
      });
      expect(r5.status).toBe("committed");
      if (r5.status !== "committed") return;
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        r5.commit,
      );
      const symAfterDetached = await runHermeticGit({
        cwd: store,
        args: ["symbolic-ref", "--quiet", "HEAD"],
      });
      expect(symAfterDetached.ok).toBe(false);
      expect(
        (await gitInspect(store, ["rev-parse", "refs/heads/main"])).trim(),
      ).toBe(r2.commit);

      // 6. Same-OID switch detached HEAD -> symbolic branch during beforeCommit:
      // ordinary git switch is refused by index.lock, and plumbing symbolic-ref is refused with CONCURRENT_HEAD_CHANGE!
      await runHermeticGit({
        cwd: store,
        args: ["branch", "detached-target", r5.commit],
      });
      const id6 = generateId();
      const note6 = await writeNoteFile(
        store,
        `projects/alpha/${id6}.md`,
        "Must not land on branch switched from detached.\n",
      );
      const r6 = await git.commitSave(store, {
        filePath: note6,
        writer: "claude-code",
        id: id6,
        project: "alpha",
        status: "active",
        beforeCommit: async () => {
          const blockedSw = await runHermeticGit({
            cwd: store,
            args: ["switch", "detached-target"],
          });
          expect(blockedSw.ok).toBe(false);
          const plumbingSw = await runHermeticGit({
            cwd: store,
            args: ["symbolic-ref", "HEAD", "refs/heads/detached-target"],
          });
          expect(plumbingSw.ok).toBe(true);
        },
      });
      expect(r6.status).toBe("failed");
      if (r6.status === "failed") {
        expect(r6.error.reason).toBe(
          GIT_FAILURE_REASONS.CONCURRENT_HEAD_CHANGE,
        );
      }
      expect(
        (
          await gitInspect(store, ["rev-parse", "refs/heads/detached-target"])
        ).trim(),
      ).toBe(r5.commit);
      expect((await gitInspect(store, ["symbolic-ref", "HEAD"])).trim()).toBe(
        "refs/heads/detached-target",
      );
    }, 20_000);

    it("rejects D/F conflicts, nested .git paths, and case-mismatched tracked paths without dropping unrequested entries or omitting requested ones", async () => {
      const store = await makeTempDir("memoir-git-tree-delta-");
      const git = createStoreGit();

      // 1. Replacing a tracked directory with a target file must refuse and keep the tracked child in HEAD.
      const childId = generateId();
      const childRel = `projects/alpha/sub/${childId}.md`;
      const childPath = await writeNoteFile(
        store,
        childRel,
        "Tracked child.\n",
      );
      const childCommit = await git.commitSave(store, {
        filePath: childPath,
        writer: "claude-code",
        id: childId,
        project: "alpha",
        status: "active",
      });
      expect(childCommit.status).toBe("committed");

      const ancestorId = generateId();
      const ancestorRel = "projects/alpha/ancestor";
      const ancestorPath = await writeNoteFile(
        store,
        ancestorRel,
        "Tracked ancestor file.\n",
      );
      const ancestorCommit = await git.commitSave(store, {
        filePath: ancestorPath,
        writer: "claude-code",
        id: ancestorId,
        project: "alpha",
        status: "active",
      });
      expect(ancestorCommit.status).toBe("committed");
      const headBeforeDf = (
        await gitInspect(store, ["rev-parse", "HEAD"])
      ).trim();

      // Replace directory projects/alpha/sub with a regular file projects/alpha/sub
      await fs.rm(path.join(store, "projects", "alpha", "sub"), {
        recursive: true,
        force: true,
      });
      const dirReplacePath = await writeNoteFile(
        store,
        "projects/alpha/sub",
        "File replacing tracked dir.\n",
      );
      const dirReplaceRes = await git.commitSave(store, {
        filePath: dirReplacePath,
        writer: "claude-code",
        id: generateId(),
        project: "alpha",
        status: "active",
      });
      expect(dirReplaceRes.status).toBe("failed");
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBeforeDf,
      );
      const headFilesAfterDirReplace = await gitInspect(store, [
        "ls-tree",
        "-r",
        "--name-only",
        "HEAD",
      ]);
      expect(headFilesAfterDirReplace).toContain(childRel);

      // 2. Adding a child beneath a formerly tracked file must refuse and keep the ancestor in HEAD.
      await fs.rm(ancestorPath, { force: true });
      const underFilePath = await writeNoteFile(
        store,
        "projects/alpha/ancestor/child.md",
        "Child under tracked file.\n",
      );
      const underFileRes = await git.commitSave(store, {
        filePath: underFilePath,
        writer: "claude-code",
        id: generateId(),
        project: "alpha",
        status: "active",
      });
      expect(underFileRes.status).toBe("failed");
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBeforeDf,
      );
      const headFilesAfterUnderFile = await gitInspect(store, [
        "ls-tree",
        "-r",
        "--name-only",
        "HEAD",
      ]);
      expect(headFilesAfterUnderFile).toContain(ancestorRel);

      // 3. Two-file import containing a nested .git path must reject up front and commit nothing.
      const validImpPath = await writeNoteFile(
        store,
        `projects/alpha/${generateId()}.md`,
        "Valid import file.\n",
      );
      const nestedGitPath = await writeNoteFile(
        store,
        "projects/alpha/.git/nested.md",
        "Nested dotgit file.\n",
      );
      await expect(
        git.commitImport(store, {
          filePaths: [validImpPath, nestedGitPath],
          importerId: "import-chatgpt",
          project: "alpha",
          counts: { active: 2, flagged: 0, review: 0, refused: 0 },
        }),
      ).rejects.toMatchObject({
        code: GIT_ERROR_CODES.INVALID_GIT_PATH,
        reason: GIT_FAILURE_REASONS.PATH_IN_GIT_DIR,
      });
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBeforeDf,
      );

      // 4. Case-mismatched path for a tracked file must be rejected on Windows/case-insensitive FS (never creating duplicate tree entries).
      const caseRel = "projects/alpha/CaseTracked.md";
      const casePath = await writeNoteFile(
        store,
        caseRel,
        "Original case v1.\n",
      );
      const caseCommit = await git.commitSave(store, {
        filePath: casePath,
        writer: "claude-code",
        id: generateId(),
        project: "alpha",
        status: "active",
      });
      expect(caseCommit.status).toBe("committed");
      const headBeforeCase = (
        await gitInspect(store, ["rev-parse", "HEAD"])
      ).trim();

      if (process.platform === "win32" || process.platform === "darwin") {
        // 4a. Disk has CaseTracked.md, caller passes casetracked.md -> rejected as non-canonical path!
        await fs.writeFile(casePath, "Edited case v2.\n", "utf8");
        await expect(
          git.commitSave(store, {
            filePath: "projects/alpha/casetracked.md",
            writer: "claude-code",
            id: generateId(),
            project: "alpha",
            status: "active",
          }),
        ).rejects.toMatchObject({
          code: GIT_ERROR_CODES.INVALID_GIT_PATH,
        });

        // 4b. Even if disk is renamed to casetracked.md while HEAD tracks CaseTracked.md -> refused before creating duplicate tree entries!
        await fs.unlink(casePath);
        const lowerDiskPath = await writeNoteFile(
          store,
          "projects/alpha/casetracked.md",
          "Lowercase disk rename.\n",
        );
        const caseCollisionRes = await git.commitSave(store, {
          filePath: lowerDiskPath,
          writer: "claude-code",
          id: generateId(),
          project: "alpha",
          status: "active",
        });
        expect(caseCollisionRes.status).toBe("failed");
        expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
          headBeforeCase,
        );
        const treeLines = (
          await gitInspect(store, ["ls-tree", "-r", "--name-only", "HEAD"])
        )
          .trim()
          .split(/\r?\n/);
        expect(
          treeLines.filter((p) => p.toLowerCase() === caseRel.toLowerCase()),
        ).toEqual([caseRel]);
      }
    }, 20_000);

    it("always commits memory files as 100644, detects mode-only staged changes, and handles Unicode line separator filenames in preflight", async () => {
      const store = await makeTempDir("memoir-git-modes-and-nul-");
      const git = createStoreGit();
      expect(await git.ensureRepo(store)).toEqual({
        status: "ready",
        initialized: true,
      });

      // Seed HEAD with a 120000 symlink entry and a 100755 executable entry via plumbing.
      const symId = generateId();
      const symRel = `projects/alpha/${symId}.md`;
      const execId = generateId();
      const execRel = `projects/alpha/${execId}.md`;
      const symBlob = await runHermeticGit({
        cwd: store,
        args: ["hash-object", "-w", "--stdin"],
        stdin: "target-link\n",
      });
      expect(symBlob.ok).toBe(true);
      if (!symBlob.ok) return;
      const execBlob = await runHermeticGit({
        cwd: store,
        args: ["hash-object", "-w", "--stdin"],
        stdin: "executable note v1\n",
      });
      expect(execBlob.ok).toBe(true);
      if (!execBlob.ok) return;

      const seedIndex = await runHermeticGit({
        cwd: store,
        args: ["update-index", "-z", "--index-info"],
        stdin: `120000 ${symBlob.stdout.trim()}\t${symRel}\u0000100755 ${execBlob.stdout.trim()}\t${execRel}\u0000`,
      });
      expect(seedIndex.ok).toBe(true);
      const seedTree = await gitInspect(store, ["write-tree"]);
      const seedCommit = await runHermeticGit({
        cwd: store,
        args: ["commit-tree", seedTree.trim()],
        stdin: "seed modes\n",
        identity: { name: "owner", email: "owner@memoir.invalid" },
      });
      expect(seedCommit.ok).toBe(true);
      if (!seedCommit.ok) return;
      await runHermeticGit({
        cwd: store,
        args: ["update-ref", "HEAD", seedCommit.stdout.trim()],
      });

      // 1. Regular file replacing 120000 symlink in HEAD MUST commit with mode 100644!
      const symDiskPath = await writeNoteFile(
        store,
        symRel,
        "Regular note replacing symlink.\n",
      );
      const symAdopt = await git.commitAdopt(store, {
        filePath: symDiskPath,
        id: symId,
        project: "alpha",
        status: "active",
      });
      expect(symAdopt.status).toBe("committed");
      if (symAdopt.status !== "committed") return;
      const symLsTree = (
        await gitInspect(store, ["ls-tree", symAdopt.commit, "--", symRel])
      ).trim();
      expect(symLsTree.startsWith("100644 blob ")).toBe(true);

      // 2. Regular file replacing 100755 executable in HEAD (and chmod +x on Unix) MUST commit with mode 100644!
      const execDiskPath = await writeNoteFile(
        store,
        execRel,
        "Regular note replacing executable.\n",
      );
      if (process.platform !== "win32") {
        await fs.chmod(execDiskPath, 0o755);
      }
      const execAdopt = await git.commitAdopt(store, {
        filePath: execDiskPath,
        id: execId,
        project: "alpha",
        status: "active",
      });
      expect(execAdopt.status).toBe("committed");
      if (execAdopt.status !== "committed") return;
      const execLsTree = (
        await gitInspect(store, ["ls-tree", execAdopt.commit, "--", execRel])
      ).trim();
      expect(execLsTree.startsWith("100644 blob ")).toBe(true);

      // 3. Mode-only staged change in real index (100755 with same OID as HEAD 100644) MUST be refused and preserved!
      const modeId = generateId();
      const modeRel = `projects/alpha/${modeId}.md`;
      const modePath = await writeNoteFile(
        store,
        modeRel,
        "Mode test note v1.\n",
      );
      const modeSeed = await git.commitSave(store, {
        filePath: modePath,
        writer: "claude-code",
        id: modeId,
        project: "alpha",
        status: "active",
      });
      expect(modeSeed.status).toBe("committed");
      const chmodRes = await runHermeticGit({
        cwd: store,
        args: ["update-index", "--chmod=+x", "--", modeRel],
      });
      expect(chmodRes.ok).toBe(true);
      const stagedBefore = (
        await gitInspect(store, ["ls-files", "--stage", "--", modeRel])
      ).trim();
      expect(stagedBefore.startsWith("100755 ")).toBe(true);

      await fs.writeFile(modePath, "Mode test note v2.\n", "utf8");
      const modeConflict = await git.commitAdopt(store, {
        filePath: modePath,
        id: modeId,
        project: "alpha",
        status: "active",
      });
      expect(modeConflict.status).toBe("failed");
      if (modeConflict.status === "failed") {
        expect(modeConflict.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
        );
      }
      expect(
        (
          await gitInspect(store, ["ls-files", "--stage", "--", modeRel])
        ).trim(),
      ).toBe(stagedBefore);

      // 4. Valid Unicode line separator U+2028 in filename MUST NOT bypass preflight or reconciliation!
      const lsId = generateId();
      const lsRel = `projects/alpha/note\u2028${lsId}.md`;
      const lsPath = await writeNoteFile(store, lsRel, "Staged U+2028 v1.\n");
      await runHermeticGit({ cwd: store, args: ["add", "--", lsRel] });
      const lsStagedBefore = await gitInspect(store, [
        "ls-files",
        "--stage",
        "-z",
        "--",
        lsRel,
      ]);
      await fs.writeFile(lsPath, "Working U+2028 v2.\n", "utf8");

      const lsConflict = await git.commitSave(store, {
        filePath: lsPath,
        writer: "claude-code",
        id: lsId,
        project: "alpha",
        status: "active",
      });
      expect(lsConflict.status).toBe("failed");
      if (lsConflict.status === "failed") {
        expect(lsConflict.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
        );
      }
      expect(
        await gitInspect(store, ["ls-files", "--stage", "-z", "--", lsRel]),
      ).toBe(lsStagedBefore);

      // Also commit a clean U+2028 file and verify reconciliation parses it accurately.
      const lsCleanId = generateId();
      const lsCleanRel = `projects/alpha/clean\u2028${lsCleanId}.md`;
      const lsCleanPath = await writeNoteFile(
        store,
        lsCleanRel,
        "Clean U+2028 note.\n",
      );
      const lsCleanCommit = await git.commitSave(store, {
        filePath: lsCleanPath,
        writer: "claude-code",
        id: lsCleanId,
        project: "alpha",
        status: "active",
      });
      expect(lsCleanCommit.status).toBe("committed");
      const facts = await git.getReconciliationFacts(store);
      expect(facts.status).toBe("ok");
      if (facts.status === "ok") {
        expect(facts.facts.untracked).not.toContain(lsCleanRel);
        expect(facts.facts.modifiedSinceCommit).not.toContain(lsCleanRel);
      }
    }, 20_000);

    it("rejects shared object stores, promisor partial clones, unsupported repo modes, and metadata directory redirects, and enforces offline reads", async () => {
      const sandbox = await makeTempDir("memoir-git-object-iso-");
      const srcRepo = path.join(sandbox, "source-repo");
      await fs.mkdir(srcRepo, { recursive: true });
      await runHermeticGit({
        cwd: srcRepo,
        args: ["-c", "init.defaultBranch=main", "init", "--template="],
      });
      await writeNoteFile(srcRepo, "seed.txt", "source seed\n");
      await runHermeticGit({ cwd: srcRepo, args: ["add", "--", "seed.txt"] });
      await runHermeticGit({
        cwd: srcRepo,
        args: ["commit", "--no-verify", "-m", "source seed"],
        identity: { name: "owner", email: "owner@memoir.invalid" },
      });
      await runHermeticGit({
        cwd: srcRepo,
        args: ["config", "uploadpack.allowFilter", "true"],
      });

      const git = createStoreGit();

      const runRawGit = (cwd: string, args: readonly string[]): Promise<void> =>
        new Promise((resolve, reject) => {
          execFile(
            "git",
            [...args],
            {
              cwd,
              windowsHide: true,
              env: {
                ...process.env,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_CONFIG_GLOBAL:
                  process.platform === "win32" ? "NUL" : "/dev/null",
              },
            },
            (error) => {
              if (error !== null) reject(error);
              else resolve();
            },
          );
        });

      // 1. git clone --shared creates .git/objects/info/alternates -> MUST be refused!
      const sharedStore = path.join(sandbox, "shared-store");
      await runRawGit(sandbox, ["clone", "--shared", srcRepo, sharedStore]);

      const sharedEnsure = await git.ensureRepo(sharedStore);
      expect(sharedEnsure.status).toBe("failed");
      if (sharedEnsure.status === "failed") {
        expect(sharedEnsure.error.reason).toBe(
          GIT_FAILURE_REASONS.REPO_MISMATCH,
        );
      }
      const sharedId = generateId();
      const sharedNote = await writeNoteFile(
        sharedStore,
        `projects/alpha/${sharedId}.md`,
        "Must not commit to shared object store.\n",
      );
      const sharedSave = await git.commitSave(sharedStore, {
        filePath: sharedNote,
        writer: "claude-code",
        id: sharedId,
        project: "alpha",
        status: "active",
      });
      expect(sharedSave.status).toBe("failed");
      if (sharedSave.status === "failed") {
        expect(sharedSave.error.reason).toBe(GIT_FAILURE_REASONS.REPO_MISMATCH);
      }

      // 2. Partial clone with promisor remote -> MUST be refused and hermetic reads MUST stay offline!
      const partialStore = path.join(sandbox, "partial-store");
      const fileUrl = `file:///${srcRepo.split(path.sep).join("/").replace(/^\/+/, "")}`;
      await runRawGit(sandbox, [
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        fileUrl,
        partialStore,
      ]);

      const partialEnsure = await git.ensureRepo(partialStore);
      expect(partialEnsure.status).toBe("failed");
      if (partialEnsure.status === "failed") {
        expect([
          GIT_FAILURE_REASONS.REPO_MISMATCH,
          GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
        ]).toContain(partialEnsure.error.reason);
      }

      // Verify hermetic git refuses lazy fetching and transport protocols on partial clone!
      const missingBlobOid = (
        await gitInspect(srcRepo, ["rev-parse", "HEAD:seed.txt"])
      ).trim();
      const offlineCat = await runHermeticGit({
        cwd: partialStore,
        args: ["cat-file", "-p", missingBlobOid],
      });
      expect(offlineCat.ok).toBe(false);
      const offlineFetch = await runHermeticGit({
        cwd: partialStore,
        args: ["fetch"],
      });
      expect(offlineFetch.ok).toBe(false);

      // 3. Symlinked metadata directory (.git/objects redirected to another repo) -> MUST be refused!
      const symlinkObjStore = path.join(sandbox, "symlink-objects-store");
      await fs.mkdir(symlinkObjStore, { recursive: true });
      expect(await git.ensureRepo(symlinkObjStore)).toEqual({
        status: "ready",
        initialized: true,
      });
      const objectsPath = path.join(symlinkObjStore, ".git", "objects");
      await fs.rm(objectsPath, { recursive: true, force: true });
      await fs.symlink(
        path.join(srcRepo, ".git", "objects"),
        objectsPath,
        process.platform === "win32" ? "junction" : "dir",
      );
      const symObjEnsure = await git.ensureRepo(symlinkObjStore);
      expect(symObjEnsure.status).toBe("failed");
      if (symObjEnsure.status === "failed") {
        expect(symObjEnsure.error.reason).toBe(
          GIT_FAILURE_REASONS.REPO_MISMATCH,
        );
      }

      // 4. Unsupported repository modes (core.splitIndex, core.sparseCheckout, extensions.partialClone) -> MUST be refused!
      for (const [label, extraConfig] of [
        ["splitIndex", "[core]\n  splitIndex = true\n"],
        ["sparseCheckout", "[core]\n  sparseCheckout = true\n"],
        [
          "partialCloneExt",
          "[core]\n  repositoryformatversion = 1\n[extensions]\n  partialClone = origin\n",
        ],
      ] as const) {
        const modeStore = path.join(sandbox, `unsupported-${label}`);
        await fs.mkdir(modeStore, { recursive: true });
        expect(await git.ensureRepo(modeStore)).toEqual({
          status: "ready",
          initialized: true,
        });
        const cfgPath = path.join(modeStore, ".git", "config");
        const baseCfg = await fs.readFile(cfgPath, "utf8");
        await fs.writeFile(cfgPath, `${baseCfg}\n${extraConfig}`, "utf8");
        const ensureRes = await git.ensureRepo(modeStore);
        expect(ensureRes.status, `mode=${label}`).toBe("failed");
        if (ensureRes.status === "failed") {
          expect(ensureRes.error.reason, `mode=${label}`).toBe(
            GIT_FAILURE_REASONS.UNSAFE_REPO_CONFIG,
          );
        }
      }
    }, 20_000);

    it("refuses staged ancestor, staged descendant, and staged case-insensitive alias without discarding staged entries", async () => {
      const store = await makeTempDir("memoir-git-blocker2-staged-df-");
      const git = createStoreGit();

      const seedId = generateId();
      const seedPath = await writeNoteFile(
        store,
        `projects/seed/${seedId}.md`,
        "Seed note.\n",
      );
      const seedRes = await git.commitSave(store, {
        filePath: seedPath,
        writer: "claude-code",
        id: seedId,
        project: "seed",
        status: "active",
      });
      expect(seedRes.status).toBe("committed");
      const headBefore = (
        await gitInspect(store, ["rev-parse", "HEAD"])
      ).trim();

      // 1. Staged ancestor file at projects/alpha replaced in worktree by directory projects/alpha/<id>.md.
      const stagedAncPath = await writeNoteFile(
        store,
        "projects/alpha",
        "staged ancestor file\n",
      );
      const addAnc = await runHermeticGit({
        cwd: store,
        args: ["add", "--", "projects/alpha"],
      });
      expect(addAnc.ok).toBe(true);
      const ancEntryBefore = (
        await gitInspect(store, ["ls-files", "--stage", "--", "projects/alpha"])
      ).trim();
      expect(ancEntryBefore).toContain("\tprojects/alpha");

      await fs.rm(stagedAncPath, { force: true });
      const noteUnderAncId = generateId();
      const noteUnderAncPath = await writeNoteFile(
        store,
        `projects/alpha/${noteUnderAncId}.md`,
        "Note below staged ancestor.\n",
      );
      const ancRes = await git.commitSave(store, {
        filePath: noteUnderAncPath,
        writer: "claude-code",
        id: noteUnderAncId,
        project: "alpha",
        status: "active",
      });
      expect(ancRes.status).toBe("failed");
      if (ancRes.status === "failed") {
        expect(ancRes.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
        );
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBefore,
      );
      expect(
        (
          await gitInspect(store, [
            "ls-files",
            "--stage",
            "--",
            "projects/alpha",
          ])
        ).trim(),
      ).toBe(ancEntryBefore);

      // 2. Staged descendant file below projects/beta/sub replaced in worktree by regular file projects/beta/sub.
      const stagedDescPath = await writeNoteFile(
        store,
        "projects/beta/sub/child.md",
        "staged descendant file\n",
      );
      const addDesc = await runHermeticGit({
        cwd: store,
        args: ["add", "--", "projects/beta/sub/child.md"],
      });
      expect(addDesc.ok).toBe(true);
      const descEntryBefore = (
        await gitInspect(store, [
          "ls-files",
          "--stage",
          "--",
          "projects/beta/sub/child.md",
        ])
      ).trim();
      expect(descEntryBefore).toContain("\tprojects/beta/sub/child.md");

      await fs.rm(path.dirname(stagedDescPath), {
        recursive: true,
        force: true,
      });
      const fileAtSubPath = await writeNoteFile(
        store,
        "projects/beta/sub",
        "Regular file replacing staged descendant dir.\n",
      );
      const descRes = await git.commitSave(store, {
        filePath: fileAtSubPath,
        writer: "claude-code",
        id: generateId(),
        project: "beta",
        status: "active",
      });
      expect(descRes.status).toBe("failed");
      if (descRes.status === "failed") {
        expect(descRes.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
        );
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBefore,
      );
      expect(
        (
          await gitInspect(store, [
            "ls-files",
            "--stage",
            "--",
            "projects/beta/sub/child.md",
          ])
        ).trim(),
      ).toBe(descEntryBefore);

      // 3. Staged case-insensitive alias when core.ignorecase is true must be refused without creating duplicate index entries.
      const setIgnoreCase = await runHermeticGit({
        cwd: store,
        args: ["config", "core.ignorecase", "true"],
      });
      expect(setIgnoreCase.ok).toBe(true);

      const upperRel = "projects/gamma/CaseNote.md";
      const upperPath = await writeNoteFile(store, upperRel, "Staged upper.\n");
      const addUpper = await runHermeticGit({
        cwd: store,
        args: ["add", "--", upperRel],
      });
      expect(addUpper.ok).toBe(true);
      const upperEntryBefore = (
        await gitInspect(store, ["ls-files", "--stage", "--", upperRel])
      ).trim();

      await fs.rm(upperPath, { force: true });
      const lowerRel = "projects/gamma/casenote.md";
      const lowerPath = await writeNoteFile(
        store,
        lowerRel,
        "Lowercase disk.\n",
      );
      const aliasRes = await git.commitSave(store, {
        filePath: lowerPath,
        writer: "claude-code",
        id: generateId(),
        project: "gamma",
        status: "active",
      });
      expect(aliasRes.status).toBe("failed");
      if (aliasRes.status === "failed") {
        expect(aliasRes.error.reason).toBe(
          GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
        );
      }
      expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
        headBefore,
      );
      const gammaIndexLines = (
        await gitInspect(store, ["ls-files", "--stage", "--", "projects/gamma"])
      )
        .trim()
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      expect(gammaIndexLines).toEqual([upperEntryBefore]);

      // 4. On win32/darwin, treat the filesystem as case-insensitive even if core.ignorecase is explicitly false.
      if (process.platform === "win32" || process.platform === "darwin") {
        const clearIgnoreCase = await runHermeticGit({
          cwd: store,
          args: ["config", "core.ignorecase", "false"],
        });
        expect(clearIgnoreCase.ok).toBe(true);

        const deltaUpperRel = "projects/delta/PlatformCase.md";
        const deltaUpperPath = await writeNoteFile(
          store,
          deltaUpperRel,
          "Staged platform case upper.\n",
        );
        const addDeltaUpper = await runHermeticGit({
          cwd: store,
          args: ["add", "--", deltaUpperRel],
        });
        expect(addDeltaUpper.ok).toBe(true);
        const deltaEntryBefore = (
          await gitInspect(store, ["ls-files", "--stage", "--", deltaUpperRel])
        ).trim();

        await fs.rm(deltaUpperPath, { force: true });
        const deltaLowerPath = await writeNoteFile(
          store,
          "projects/delta/platformcase.md",
          "Lowercase disk with core.ignorecase=false.\n",
        );
        const deltaRes = await git.commitSave(store, {
          filePath: deltaLowerPath,
          writer: "claude-code",
          id: generateId(),
          project: "delta",
          status: "active",
        });
        expect(deltaRes.status).toBe("failed");
        if (deltaRes.status === "failed") {
          expect(deltaRes.error.reason).toBe(
            GIT_FAILURE_REASONS.INDEX_CONFLICTING_STAGED,
          );
        }
        expect((await gitInspect(store, ["rev-parse", "HEAD"])).trim()).toBe(
          headBefore,
        );
        const deltaIndexLines = (
          await gitInspect(store, [
            "ls-files",
            "--stage",
            "--",
            "projects/delta",
          ])
        )
          .trim()
          .split(/\r?\n/)
          .filter((line) => line.length > 0);
        expect(deltaIndexLines).toEqual([deltaEntryBefore]);
      }
    }, 20_000);
  },
);
