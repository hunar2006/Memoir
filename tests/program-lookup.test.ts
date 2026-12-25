import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { gitHere } from "../src/cli/continue.js";
import { runExportCommand } from "../src/cli/rules.js";
import { runHandoffCommand } from "../src/cli/handoff.js";
import { createStoreGit, resetProcessGitState } from "../src/git/index.js";
import { resolveGitExecutable } from "../src/git/runner.js";
import { activity } from "../src/ui/projects.js";

// Memoir must start the Git found on PATH, never a file in the folder it runs in.
// The stand-in is a copy of Node that only records that it was started.

const windows = process.platform === "win32";
const start = process.cwd();
let root: string;
let repo: string;
let started: string;
let git: string;

const inRepo = (...args: string[]) =>
  execFileSync(git, ["-C", repo, ...args], { encoding: "utf8" }).trim();

beforeAll(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "memoir-lookup-")),
  );
  repo = path.join(root, "repo");
  started = path.join(root, "started.txt");
  await fs.mkdir(repo);
  git = (await resolveGitExecutable(repo))!;
  inRepo("init", "-q", "-b", "main");
  await fs.writeFile(path.join(repo, "AGENTS.md"), "one\n");
  inRepo("add", "AGENTS.md");
  inRepo(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "one",
  );
  await fs.writeFile(path.join(repo, "AGENTS.md"), "one\ntwo\n");

  const hook = path.join(root, "record.cjs");
  await fs.writeFile(
    hook,
    `if (/^git(\\.exe)?$/iu.test(require("node:path").basename(process.execPath)))
  require("node:fs").appendFileSync(${JSON.stringify(started)}, process.argv.join(" ") + "\\n");\n`,
  );
  await fs.copyFile(
    process.execPath,
    path.join(repo, windows ? "git.exe" : "git"),
  );
  vi.stubEnv("NODE_OPTIONS", `--require "${hook.replaceAll("\\", "/")}"`);
  vi.stubEnv("MEMOIR_HOME", path.join(root, "store"));
  // Some shells set this, which would hide the lookup under test.
  vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
  process.chdir(repo);
});

beforeEach(async () => {
  resetProcessGitState();
  await fs.rm(started, { force: true });
});

afterAll(async () => {
  process.chdir(start);
  vi.unstubAllEnvs();
  resetProcessGitState();
  await fs.rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });
});

const notStarted = () =>
  expect(fs.readFile(started, "utf8")).rejects.toThrow("ENOENT");

// Memoir gives Git 2 or 3 seconds and then goes on without it, which a busy CI computer can
// exceed, so these two try again.
const RETRY = { timeout: 20_000, interval: 200 };

it("memoir continue reads the branch with the installed Git", async () => {
  const head = inRepo("rev-parse", "HEAD");
  await vi.waitFor(
    async () =>
      expect(await gitHere(repo)).toMatchObject({
        root: repo,
        branch: "main",
        head,
      }),
    RETRY,
  );
  await notStarted();
}, 30_000);

it("memoir handoff --from-git lists changed files with the installed Git", async () => {
  await fs.mkdir(path.join(root, "store"), { recursive: true });
  const dir = path.join(root, "store", "projects", "repo");
  let attempt = 0;
  await vi.waitFor(async () => {
    let err = "";
    const code = await runHandoffCommand(
      [`Ship it ${++attempt}`, "--project", "repo", "--from-git"],
      { cwd: repo, out: () => {}, err: (t) => (err += t) },
    );
    expect({ code, err }).toEqual({ code: 0, err: "" });
    const notes = await Promise.all(
      (await fs.readdir(dir)).map((n) =>
        fs.readFile(path.join(dir, n), "utf8"),
      ),
    );
    expect(notes.join("\n")).toContain("AGENTS.md");
  }, RETRY);
  await notStarted();
}, 30_000);

it("memoir export checks a tracked file with the installed Git", async () => {
  await runExportCommand(
    ["--project", "demo", "--to", path.join(repo, "AGENTS.md")],
    { out: () => {}, err: () => {} },
  );
  await notStarted();
});

it("the store's own history uses the installed Git", async () => {
  expect(await createStoreGit({ stderr: () => {} }).probe()).toEqual({
    available: true,
  });
  resetProcessGitState();
  expect(
    await createStoreGit({ env: { HOME: root }, stderr: () => {} }).probe(),
  ).toEqual({ available: true });
  await activity(path.join(root, "store"));
  await notStarted();
});
