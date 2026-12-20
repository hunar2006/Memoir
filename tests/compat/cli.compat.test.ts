/**
 * Golden snapshots for every CLI command, run as child processes against
 * materialized v0.2.3 stores with isolated HOME/USERPROFILE/MEMOIR_HOME.
 * Regenerate goldens with COMPAT_UPDATE_GOLDEN=1 after intentional changes.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  FIXTURE_IDS,
  Golden,
  materializeV023Store,
  normalizeText,
  pathReplacements,
  runCli,
  type MaterializedStore,
  type Replacement,
} from "./helpers.js";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true });
}

const cleanups: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
}, 120_000);

async function freshStore(
  options: { withGit?: boolean; buildIndex?: boolean } = {},
): Promise<MaterializedStore> {
  const materialized = await materializeV023Store(options);
  cleanups.push(materialized.cleanup);
  return materialized;
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() =>
    fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  );
  return dir;
}

it("does not accept a piped Enter as setup consent", async () => {
  const { home, store } = await freshStore();
  const claude = path.join(home, ".claude");
  await fs.mkdir(claude);
  const file = path.join(store, "permissions.yaml");
  const policy = await fs.readFile(file, "utf8");

  const result = await runCli(["setup"], { home, store, input: "\n" });

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("pass --yes for unattended setup");
  await expect(fs.stat(path.join(home, ".claude.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(fs.readdir(claude)).resolves.toEqual([]);
  await expect(fs.readFile(file, "utf8")).resolves.toBe(policy);
});

it("matches the v0.2.3 golden snapshots", async () => {
  const golden = new Golden("cli.golden.json");

  async function run(
    caseName: string,
    args: readonly string[],
    options: Parameters<typeof runCli>[1],
    replacements: Replacement[],
    stdinInput?: string,
  ): Promise<void> {
    const result = await runCli(args, { ...options, input: stdinInput });
    golden.capture(caseName, {
      code: result.code,
      stdout: normalizeText(result.stdout, replacements),
      stderr: normalizeText(result.stderr, replacements),
    });
  }

  // --- help / version / unknown ---
  {
    const materialized = await freshStore();
    const replacements = pathReplacements(materialized);
    const home = materialized.home;
    await run("help", ["--help"], { home }, replacements);
    await run("version", ["--version"], { home }, replacements);
    await run("unknown-command", ["frobnicate"], { home }, replacements);
  }

  // --- init ---
  {
    const materialized = await freshStore();
    const replacements = pathReplacements(materialized);
    // init needs an empty store dir; the fixture files would already include
    // permissions.yaml, so clear the materialized store back to empty.
    for (const entry of await fs.readdir(materialized.store)) {
      await fs.rm(path.join(materialized.store, entry), {
        recursive: true,
        force: true,
      });
    }
    const options = { home: materialized.home, store: materialized.store };
    await run(
      "init",
      ["init", "--client", "claude-code", "--client", "codex"],
      options,
      replacements,
    );
    await run("init-rerun", ["init"], options, replacements);
  }

  // --- status / add / brief / instruct ---
  {
    const materialized = await freshStore({ withGit: true, buildIndex: true });
    const replacements = pathReplacements(materialized);
    const options = { home: materialized.home, store: materialized.store };
    await run("status", ["status"], options, replacements);
    await run(
      "add",
      ["add", "New CLI note", "--project", "alpha"],
      options,
      replacements,
    );
    await run(
      "add-duplicate",
      ["add", "New CLI note", "--project", "alpha"],
      options,
      replacements,
    );
    await run("brief-read", ["brief", "--project", "alpha"], options, replacements);
    await run(
      "brief-write",
      ["brief", "--project", "alpha", "Updated brief"],
      options,
      replacements,
    );
    await run(
      "instruct-read",
      ["instruct", "--project", "alpha"],
      options,
      replacements,
    );
    await run(
      "instruct-write",
      ["instruct", "--project", "alpha", "Always run lint."],
      options,
      replacements,
    );
  }

  // --- context ---
  {
    const materialized = await freshStore({ withGit: true, buildIndex: true });
    const cwd = await tempDir("memoir-compat-cwd-");
    const replacements = pathReplacements(materialized, [[cwd, "<CWD>"]]);
    const options = {
      home: materialized.home,
      store: materialized.store,
      cwd,
    };
    await run("context", ["context", "--project", "alpha"], options, replacements);
    await run(
      "context-short",
      ["context", "--project", "alpha", "--short"],
      options,
      replacements,
    );

    // Hook mode needs a git repo whose remote identity maps to alpha.
    const repo = path.join(cwd, "alpharepo");
    await fs.mkdir(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.name", "Memoir Compat"]);
    git(repo, ["config", "user.email", "compat@example.invalid"]);
    git(repo, [
      "remote",
      "add",
      "origin",
      "https://example.invalid/org/alpha.git",
    ]);
    await fs.writeFile(path.join(repo, "seed.txt"), "seed\n", "utf8");
    git(repo, ["add", "seed.txt"]);
    git(repo, ["commit", "-q", "-m", "seed"]);
    const stdin = JSON.stringify({ cwd: repo });
    for (const client of ["claude-code", "cursor", "codex"] as const) {
      await run(
        `context-hook-${client}`,
        [
          "context",
          "--hook",
          "--client",
          client,
          "--home",
          materialized.store,
        ],
        { home: materialized.home, cwd },
        replacements,
        stdin,
      );
    }
  }

  // --- link ---
  {
    const materialized = await freshStore();
    const cwd = await tempDir("memoir-compat-link-");
    const repo = path.join(cwd, "alpharepo");
    await fs.mkdir(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.name", "Memoir Compat"]);
    git(repo, ["config", "user.email", "compat@example.invalid"]);
    await fs.writeFile(path.join(repo, "seed.txt"), "seed\n", "utf8");
    git(repo, ["add", "seed.txt"]);
    git(repo, ["commit", "-q", "-m", "seed"]);
    const replacements = pathReplacements(materialized, [
      [repo, "<REPO_DIR>"],
      [cwd, "<CWD>"],
    ]);
    const options = {
      home: materialized.home,
      store: materialized.store,
      cwd: repo,
    };
    await run("link-show", ["link"], options, replacements);
    await run("link-set", ["link", "custom-slug"], options, replacements);
    await run("link-show-linked", ["link"], options, replacements);
    await run("link-remove", ["link", "--remove"], options, replacements);
    await run("link-show-removed", ["link"], options, replacements);
  }

  // --- export ---
  {
    const materialized = await freshStore({ withGit: true, buildIndex: true });
    const outDir = await tempDir("memoir-compat-export-");
    const target = path.join(outDir, "AGENTS.md");
    const replacements = pathReplacements(materialized, [
      [target, "<EXPORT_FILE>"],
      [outDir, "<EXPORT_DIR>"],
    ]);
    const options = { home: materialized.home, store: materialized.store };
    await run(
      "export-dry-run",
      ["export", "--project", "alpha", "--to", target],
      options,
      replacements,
    );
    await run(
      "export-yes",
      ["export", "--project", "alpha", "--to", target, "--yes"],
      options,
      replacements,
    );
  }

  // --- import ---
  {
    const materialized = await freshStore({ withGit: true, buildIndex: true });
    const workDir = await tempDir("memoir-compat-import-");
    const claudeFile = path.join(workDir, "claude-memories.txt");
    await fs.writeFile(
      claudeFile,
      "- Alpha deploys on Fridays.\n- The alpha maintainer is Priya.\n",
      "utf8",
    );
    const chatgptFile = path.join(workDir, "chatgpt-memories.txt");
    await fs.writeFile(
      chatgptFile,
      "- Prefers concise answers.\n- Uses pnpm everywhere.\n",
      "utf8",
    );
    const repoDir = path.join(workDir, "rule-repo");
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(
      path.join(repoDir, "AGENTS.md"),
      "# Rules\n\nAlways run tests first.\n\nKeep diffs small.\n",
      "utf8",
    );
    const replacements = pathReplacements(materialized, [
      [claudeFile, "<CLAUDE_FILE>"],
      [chatgptFile, "<CHATGPT_FILE>"],
      [repoDir, "<RULE_REPO>"],
      [workDir, "<WORK_DIR>"],
    ]);
    const options = { home: materialized.home, store: materialized.store };
    await run(
      "import-claude-dry-run",
      [
        "import",
        "claude",
        "--project",
        "alpha",
        "--dry-run",
        "--file",
        claudeFile,
      ],
      options,
      replacements,
    );
    await run(
      "import-claude-real",
      ["import", "claude", "--project", "alpha", "--file", claudeFile],
      options,
      replacements,
    );
    await run(
      "import-chatgpt-memories-dry-run",
      [
        "import",
        "chatgpt-memories",
        "--project",
        "alpha",
        "--dry-run",
        "--file",
        chatgptFile,
      ],
      options,
      replacements,
    );
    await run(
      "import-repo-dry-run",
      ["import", "repo", repoDir, "--project", "alpha"],
      options,
      replacements,
    );
  }

  // --- reindex ---
  {
    const materialized = await freshStore({ withGit: true, buildIndex: true });
    const replacements = pathReplacements(materialized);
    const options = { home: materialized.home, store: materialized.store };
    await run("reindex", ["reindex"], options, replacements);
  }

  // --- setup --dry-run ---
  {
    const materialized = await freshStore();
    await fs.mkdir(path.join(materialized.home, ".claude"), {
      recursive: true,
    });
    await fs.mkdir(path.join(materialized.home, ".codex"), { recursive: true });
    const replacements = pathReplacements(materialized);
    await run(
      "setup-dry-run",
      ["setup", "--dry-run"],
      { home: materialized.home, store: materialized.store },
      replacements,
    );
  }

  // --- approve / reject / delete (non-TTY) ---
  {
    const materialized = await freshStore({ withGit: true, buildIndex: true });
    const replacements = pathReplacements(materialized);
    const options = { home: materialized.home, store: materialized.store };
    await run(
      "approve-non-tty",
      ["approve", FIXTURE_IDS.heldNote],
      options,
      replacements,
    );
    await run(
      "reject-non-tty",
      ["reject", FIXTURE_IDS.heldNote],
      options,
      replacements,
    );
    await run(
      "delete-non-tty",
      ["delete", FIXTURE_IDS.alphaActive],
      options,
      replacements,
    );
  }

  golden.verify();
  expect(true).toBe(true);
}, 300_000);
