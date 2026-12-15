import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GITATTRIBUTES_CONTENT,
  GITIGNORE_CONTENT,
  currentLaunchCommand,
  formatClientSnippet,
  runInit,
} from "../../src/cli/init.js";
import { createGitProcessState, createStoreGit } from "../../src/git/index.js";
import {
  PERMISSIONS_TEMPLATE_COMMENT,
  PermissionsLoader,
  canReadProject,
  canWriteProject,
  parsePermissions,
  permissionsFilePath,
  resolveClientPermission,
  serializePermissionsTemplate,
  validateAndDeduplicateClientIds,
  validateClientId,
} from "../../src/permissions/index.js";
import { projectsDir, reviewDir } from "../../src/store/index.js";

const cliEntry = fileURLToPath(
  new URL("../../src/cli/main.ts", import.meta.url),
);
const sourceLoader = new URL("../tools/source-loader.mjs", import.meta.url);
const registerLoader =
  "data:text/javascript," +
  encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(sourceLoader.href)});`,
  );

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-init-test-"));
});

afterEach(async () => {
  await fs.rm(tempRoot, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

function createMemoryStream() {
  let text = "";
  return {
    stream: {
      write(chunk: string) {
        text += chunk;
        return true;
      },
    },
    read: () => text,
  };
}

function assertLfOnlyUtf8WithoutBom(rawBytes: Buffer, expectedText: string) {
  expect(rawBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(
    false,
  );
  expect(rawBytes.includes(0x0d)).toBe(false);
  expect(rawBytes.toString("utf8")).toBe(expectedText);
}

function stripNodeExperimentalWarnings(stderr: string): string {
  const kept = stderr.split("\n").filter((line, index, lines) => {
    if (index === lines.length - 1 && line === "") {
      return false;
    }
    const normalized = line.replace(/\r$/, "");
    if (/^\(node:\d+\) ExperimentalWarning/.test(normalized)) {
      return false;
    }
    if (normalized.startsWith("(Use `node --trace-warnings ...`")) {
      return false;
    }
    return true;
  });
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`;
}

async function runCliSubprocess(
  args: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>>,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  rawStderr: string;
}> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        registerLoader,
        cliEntry,
        ...args,
      ],
      { env, windowsHide: true },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout,
        stderr: stripNodeExperimentalWarnings(stderr),
        rawStderr: stderr,
      });
    });
  });
}

function windowsDenyWriteAcl(targetPath: string) {
  const system32 = path.join(process.env.SystemRoot!, "System32");
  const account = execFileSync(
    path.join(system32, "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", windowsHide: true },
  );
  const sid = account.match(/S-1-(?:\d+-)*\d+/)?.[0];
  expect(sid).toBeDefined();
  return (action: string, rights = "") =>
    execFileSync(
      path.join(system32, "icacls.exe"),
      [targetPath, action, `*${sid}${rights}`],
      { windowsHide: true },
    );
}

describe("permissions template helpers", () => {
  it("validates client ids against SPEC 5 item 2 and reserved ids", () => {
    for (const valid of [
      "a",
      "claude-desktop",
      "claude-code",
      "cursor",
      "codex",
      "a1-b2",
      "a".repeat(40),
    ]) {
      expect(validateClientId(valid)).toEqual({ ok: true, clientId: valid });
    }

    for (const invalid of [
      "",
      "Claude",
      "claude code",
      "claude_code",
      "-leading",
      "a".repeat(41),
      "dir/client",
      "dir\\client",
      "..",
      ".",
      "import-chatgpt",
      "import-claude",
      "external",
      "user",
    ]) {
      expect(validateClientId(invalid).ok).toBe(false);
    }
  });

  it("deduplicates repeated client ids silently while keeping order", () => {
    expect(
      validateAndDeduplicateClientIds([
        "claude-desktop",
        "codex",
        "claude-desktop",
        "cursor",
        "codex",
      ]),
    ).toEqual({
      ok: true,
      clientIds: ["claude-desktop", "codex", "cursor"],
    });
  });

  it("serializes version 1 YAML with LF line endings and parses cleanly", () => {
    const emptyYaml = serializePermissionsTemplate([]);
    expect(emptyYaml.startsWith(`${PERMISSIONS_TEMPLATE_COMMENT}\n`)).toBe(
      true,
    );
    expect(emptyYaml).not.toContain("\r");
    expect(emptyYaml).toContain("clients: {}");
    const parsedEmpty = parsePermissions(emptyYaml);
    expect(parsedEmpty.ok).toBe(true);
    if (parsedEmpty.ok) {
      expect(parsedEmpty.policy.clients.size).toBe(0);
    }

    const withClients = serializePermissionsTemplate([
      "claude-desktop",
      "claude-code",
      "claude-desktop",
    ]);
    expect(withClients.startsWith(`${PERMISSIONS_TEMPLATE_COMMENT}\n`)).toBe(
      true,
    );
    expect(withClients).not.toContain("\r");
    const parsed = parsePermissions(withClients);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect([...parsed.policy.clients.keys()]).toEqual([
      "claude-desktop",
      "claude-code",
    ]);
    expect(parsed.policy.defaults).toEqual({
      read: false,
      write: false,
      wildcard: false,
      projects: new Set(),
    });
  });

  it("formats JSON and Codex TOML snippets with MEMOIR_HOME only when provided", () => {
    const defaultDesktop = formatClientSnippet("claude-desktop");
    expect(JSON.parse(defaultDesktop)).toEqual({
      mcpServers: {
        memoir: {
          command: process.execPath,
          args: [expect.stringMatching(/main\.js$/u)],
          env: { MEMOIR_CLIENT: "claude-desktop" },
        },
      },
    });
    expect(defaultDesktop).not.toContain("MEMOIR_HOME");

    const customHome = path.join(tempRoot, "custom-store");
    const withHomeDesktop = formatClientSnippet("claude-desktop", customHome);
    expect(JSON.parse(withHomeDesktop)).toEqual({
      mcpServers: {
        memoir: {
          command: process.execPath,
          args: [expect.stringMatching(/main\.js$/u)],
          env: { MEMOIR_CLIENT: "claude-desktop", MEMOIR_HOME: customHome },
        },
      },
    });

    const defaultCodex = formatClientSnippet("codex");
    expect(defaultCodex).toContain("[mcp_servers.memoir]");
    expect(defaultCodex).toContain('env = { MEMOIR_CLIENT = "codex" }');
    expect(defaultCodex).not.toContain("MEMOIR_HOME");

    const winHome = "C:\\Users\\example\\MemoirStore";
    const winCodex = formatClientSnippet("codex", winHome);
    expect(winCodex).toContain(
      `env = { MEMOIR_CLIENT = "codex", MEMOIR_HOME = '${winHome}' }`,
    );
  });

  it("launches with this node and the given entry file, installed or not", () => {
    const installed = path.join(
      tempRoot,
      "node_modules",
      "@hunar2006",
      "memoir",
      "dist",
      "cli",
      "main.js",
    );
    expect(currentLaunchCommand(installed)).toEqual({
      command: process.execPath,
      args: [installed],
    });

    const local = path.join(
      tempRoot,
      "code",
      "Memoir",
      "dist",
      "cli",
      "main.js",
    );
    const launch = currentLaunchCommand(local);
    expect(launch).toEqual({ command: process.execPath, args: [local] });

    expect(
      JSON.parse(formatClientSnippet("cursor", undefined, launch)).mcpServers
        .memoir,
    ).toEqual({
      command: process.execPath,
      args: [local],
      env: { MEMOIR_CLIENT: "cursor" },
    });

    const winLaunch = {
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Users\\you\\code\\Memoir\\dist\\cli\\main.js"],
    };
    const codex = formatClientSnippet("codex", undefined, winLaunch);
    expect(codex).toContain(`command = 'C:\\Program Files\\nodejs\\node.exe'`);
    expect(codex).toContain(
      `args = ['C:\\Users\\you\\code\\Memoir\\dist\\cli\\main.js']`,
    );
  });
});

describe("runInit unit behavior", () => {
  it("resolves default store via homeDir when MEMOIR_HOME is unset and omits MEMOIR_HOME from snippets", async () => {
    const fakeHome = path.join(tempRoot, "home");
    const expectedStore = path.join(fakeHome, "Memoir");
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();

    const code = await runInit(["--client", "claude-desktop"], {
      env: {},
      homeDir: fakeHome,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(0);
    expect(stderr.read()).toBe("");
    expect(stdout.read()).toContain(
      `Created ${permissionsFilePath(expectedStore)}\n`,
    );
    expect(stdout.read()).not.toContain("MEMOIR_HOME");
    expect((await fs.stat(projectsDir(expectedStore))).isDirectory()).toBe(
      true,
    );
    expect((await fs.stat(reviewDir(expectedStore))).isDirectory()).toBe(true);
  });

  it("supports zero --client flags with deny-all clients: {} and stderr note", async () => {
    const store = path.join(tempRoot, "zero-clients");
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();

    const code = await runInit([], {
      env: { MEMOIR_HOME: store },
      homeDir: tempRoot,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(0);
    expect(stderr.read()).toContain("every client is denied");
    expect(stdout.read()).toBe(`Created ${permissionsFilePath(store)}\n`);

    const loader = new PermissionsLoader(store);
    const loaded = await loader.load();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const perm = resolveClientPermission(loaded.policy, "claude-desktop");
    expect(canReadProject(perm, "global")).toBe(false);
    expect(canWriteProject(perm, "global")).toBe(false);
  });

  it("leaves existing .gitignore, .gitattributes, projects/, and review/ untouched", async () => {
    const store = path.join(tempRoot, "existing-artifacts");
    await fs.mkdir(projectsDir(store), { recursive: true });
    await fs.mkdir(reviewDir(store), { recursive: true });
    const existingGitignore = "# custom\r\n.index/\r\n";
    const existingGitattributes = "* text=auto\r\n";
    const existingNote = path.join(projectsDir(store), "keep.txt");
    await fs.writeFile(
      path.join(store, ".gitignore"),
      existingGitignore,
      "utf8",
    );
    await fs.writeFile(
      path.join(store, ".gitattributes"),
      existingGitattributes,
      "utf8",
    );
    await fs.writeFile(existingNote, "keep", "utf8");

    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const code = await runInit(["--client=cursor"], {
      env: { MEMOIR_HOME: store },
      homeDir: tempRoot,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(0);
    expect(await fs.readFile(path.join(store, ".gitignore"), "utf8")).toBe(
      existingGitignore,
    );
    expect(await fs.readFile(path.join(store, ".gitattributes"), "utf8")).toBe(
      existingGitattributes,
    );
    expect(await fs.readFile(existingNote, "utf8")).toBe("keep");
  });

  it("refuses to overwrite existing permissions.yaml file or directory and keeps bytes identical", async () => {
    const store = path.join(tempRoot, "existing-perms");
    await fs.mkdir(store, { recursive: true });
    const permPath = permissionsFilePath(store);
    const customBytes = Buffer.from(
      "# user custom policy\r\nversion: 1\r\n",
      "utf8",
    );
    await fs.writeFile(permPath, customBytes);

    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const code = await runInit(["--client", "claude-desktop"], {
      env: { MEMOIR_HOME: store },
      homeDir: tempRoot,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(1);
    expect(stdout.read()).toBe("");
    expect(stderr.read()).toBe(
      `[memoir] PERMISSIONS_EXISTS: ${permPath} was not changed\n`,
    );
    expect(Buffer.compare(await fs.readFile(permPath), customBytes)).toBe(0);

    // Also refuses when permissions.yaml is a directory.
    const dirStore = path.join(tempRoot, "dir-perms");
    const dirPermPath = permissionsFilePath(dirStore);
    await fs.mkdir(dirPermPath, { recursive: true });
    const dirStdout = createMemoryStream();
    const dirStderr = createMemoryStream();
    const dirCode = await runInit(["--client", "claude-desktop"], {
      env: { MEMOIR_HOME: dirStore },
      homeDir: tempRoot,
      stdout: dirStdout.stream,
      stderr: dirStderr.stream,
    });
    expect(dirCode).toBe(1);
    expect(dirStderr.read()).toBe(
      `[memoir] PERMISSIONS_EXISTS: ${dirPermPath} was not changed\n`,
    );
    expect((await fs.lstat(dirPermPath)).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "refuses to overwrite symlinked permissions.yaml (including dangling symlink)",
    async () => {
      const store = path.join(tempRoot, "symlink-perms");
      await fs.mkdir(store, { recursive: true });
      const permPath = permissionsFilePath(store);
      const target = path.join(tempRoot, "missing-target.yaml");
      await fs.symlink(target, permPath);

      const stdout = createMemoryStream();
      const stderr = createMemoryStream();
      const code = await runInit(["--client", "claude-desktop"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      expect(code).toBe(1);
      expect(stderr.read()).toBe(
        `[memoir] PERMISSIONS_EXISTS: ${permPath} was not changed\n`,
      );
      expect((await fs.lstat(permPath)).isSymbolicLink()).toBe(true);
      await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("handles concurrent init runs safely via exclusive file creation", async () => {
    const store = path.join(tempRoot, "concurrent");
    const out1 = createMemoryStream();
    const err1 = createMemoryStream();
    const out2 = createMemoryStream();
    const err2 = createMemoryStream();

    const [code1, code2] = await Promise.all([
      runInit(["--client", "claude-desktop"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: out1.stream,
        stderr: err1.stream,
      }),
      runInit(["--client", "claude-code"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: out2.stream,
        stderr: err2.stream,
      }),
    ]);

    expect([code1, code2].sort()).toEqual([0, 1]);
    const failingStderr = code1 === 1 ? err1.read() : err2.read();
    expect(failingStderr).toContain("[memoir] PERMISSIONS_EXISTS:");

    const loader = new PermissionsLoader(store);
    const loaded = await loader.load();
    expect(loaded.ok).toBe(true);
  });

  it("warns on stderr without failing when store is inside an existing git working tree", async () => {
    const repoRoot = path.join(tempRoot, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    const storeInRepo = path.join(repoRoot, "nested", "store");

    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const code = await runInit(["--client", "claude-code"], {
      env: { MEMOIR_HOME: storeInRepo },
      homeDir: tempRoot,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(0);
    expect(stderr.read()).toContain("git working tree");
    expect(stderr.read()).toContain("outside");
    expect(stdout.read()).toContain(
      `Created ${permissionsFilePath(storeInRepo)}\n`,
    );

    // Also detects `.git` file (worktree/submodule style).
    const worktreeRoot = path.join(tempRoot, "worktree");
    await fs.mkdir(worktreeRoot, { recursive: true });
    await fs.writeFile(
      path.join(worktreeRoot, ".git"),
      "gitdir: ../repo/.git/worktrees/wt\n",
      "utf8",
    );
    const storeInWorktree = path.join(worktreeRoot, "store");
    const wtOut = createMemoryStream();
    const wtErr = createMemoryStream();
    const wtCode = await runInit(["--client", "codex"], {
      env: { MEMOIR_HOME: storeInWorktree },
      homeDir: tempRoot,
      stdout: wtOut.stream,
      stderr: wtErr.stream,
    });
    expect(wtCode).toBe(0);
    expect(wtErr.read()).toContain("git working tree");
  });

  it("warns, but still creates the store, when the folder looks like a code project", async () => {
    const codeStore = path.join(tempRoot, "looks-like-code");
    await fs.mkdir(path.join(codeStore, "src"), { recursive: true });
    await fs.writeFile(path.join(codeStore, "package.json"), "{}", "utf8");

    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const code = await runInit(["--client", "claude-desktop"], {
      env: { MEMOIR_HOME: codeStore },
      homeDir: tempRoot,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(0);
    expect(stderr.read()).toContain(
      "looks like a code project (package.json, src)",
    );
  });

  it("rejects non-directory store with STORE_UNAVAILABLE", async () => {
    const fileStore = path.join(tempRoot, "not-a-dir");
    await fs.writeFile(fileStore, "existing content", "utf8");

    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const code = await runInit(["--client", "claude-desktop"], {
      env: { MEMOIR_HOME: fileStore },
      homeDir: tempRoot,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(1);
    expect(stdout.read()).toBe("");
    expect(stderr.read()).toBe("[memoir] STORE_UNAVAILABLE\n");
    expect(await fs.readFile(fileStore, "utf8")).toBe("existing content");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects unwritable store with STORE_UNAVAILABLE on POSIX",
    async () => {
      const roStore = path.join(tempRoot, "ro-store");
      await fs.mkdir(roStore, { recursive: true });
      await fs.chmod(roStore, 0o555);
      try {
        const stdout = createMemoryStream();
        const stderr = createMemoryStream();
        const code = await runInit(["--client", "claude-desktop"], {
          env: { MEMOIR_HOME: roStore },
          homeDir: tempRoot,
          stdout: stdout.stream,
          stderr: stderr.stream,
        });

        expect(code).toBe(1);
        expect(stdout.read()).toBe("");
        expect(stderr.read()).toBe("[memoir] STORE_UNAVAILABLE\n");
      } finally {
        await fs.chmod(roStore, 0o755);
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "rejects unwritable store with STORE_UNAVAILABLE on Windows ACL",
    async () => {
      const roStore = path.join(tempRoot, "win-ro-store");
      await fs.mkdir(roStore, { recursive: true });
      const acl = windowsDenyWriteAcl(roStore);
      try {
        acl("/deny", ":(W)");
        const stdout = createMemoryStream();
        const stderr = createMemoryStream();
        const code = await runInit(["--client", "claude-desktop"], {
          env: { MEMOIR_HOME: roStore },
          homeDir: tempRoot,
          stdout: stdout.stream,
          stderr: stderr.stream,
        });

        expect(code).toBe(1);
        expect(stdout.read()).toBe("");
        expect(stderr.read()).toBe("[memoir] STORE_UNAVAILABLE\n");
      } finally {
        acl("/remove:d");
      }
    },
  );
});

describe("memoir init CLI subprocess", () => {
  it("creates store files with LF bytes, loads via PermissionsLoader, and prints snippets", async () => {
    const store = path.join(tempRoot, "cli-store");
    const result = await runCliSubprocess(
      [
        "init",
        "--client",
        "claude-desktop",
        "--client=claude-code",
        "--client",
        "codex",
        "--client",
        "claude-desktop",
      ],
      { MEMOIR_HOME: store },
    );

    expect(result.code).toBe(0);
    expect(result.rawStderr).not.toMatch(/sqlite/i);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`Created ${permissionsFilePath(store)}\n`);
    expect(result.stdout).toContain('"MEMOIR_CLIENT": "claude-desktop"');
    expect(result.stdout).toContain('"MEMOIR_CLIENT": "claude-code"');
    expect(result.stdout).toContain('env = { MEMOIR_CLIENT = "codex"');
    expect(result.stdout).toContain("MEMOIR_HOME");

    assertLfOnlyUtf8WithoutBom(
      await fs.readFile(path.join(store, ".gitignore")),
      GITIGNORE_CONTENT,
    );
    assertLfOnlyUtf8WithoutBom(
      await fs.readFile(path.join(store, ".gitattributes")),
      GITATTRIBUTES_CONTENT,
    );

    const rawPerms = await fs.readFile(permissionsFilePath(store));
    assertLfOnlyUtf8WithoutBom(rawPerms, rawPerms.toString("utf8"));
    expect((await fs.stat(projectsDir(store))).isDirectory()).toBe(true);
    expect((await fs.stat(reviewDir(store))).isDirectory()).toBe(true);

    const loader = new PermissionsLoader(store);
    const loaded = await loader.load();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    for (const allowed of ["claude-desktop", "claude-code", "codex"]) {
      const perm = resolveClientPermission(loaded.policy, allowed);
      expect(canReadProject(perm, "alpha")).toBe(true);
      expect(canWriteProject(perm, "alpha")).toBe(true);
      expect(canReadProject(perm, "global")).toBe(true);
      expect(canWriteProject(perm, "global")).toBe(true);
    }

    const unnamed = resolveClientPermission(loaded.policy, "cursor");
    expect(unnamed).toEqual({
      read: false,
      write: false,
      wildcard: false,
      projects: new Set(),
    });
    expect(canReadProject(unnamed, "alpha")).toBe(false);
    expect(canWriteProject(unnamed, "alpha")).toBe(false);
    expect(canReadProject(unnamed, "global")).toBe(false);
    expect(canWriteProject(unnamed, "global")).toBe(false);

    // Re-running init refuses to overwrite permissions.yaml and preserves bytes.
    const rerun = await runCliSubprocess(["init", "--client", "cursor"], {
      MEMOIR_HOME: store,
    });
    expect(rerun.code).toBe(1);
    expect(rerun.rawStderr).not.toMatch(/sqlite/i);
    expect(rerun.stdout).toBe("");
    expect(rerun.stderr).toBe(
      `[memoir] PERMISSIONS_EXISTS: ${permissionsFilePath(store)} was not changed\n`,
    );
    expect(
      Buffer.compare(await fs.readFile(permissionsFilePath(store)), rawPerms),
    ).toBe(0);
  }, 30_000);

  it.each([
    ["missing value", ["init", "--client"]],
    ["empty value", ["init", "--client", ""]],
    ["uppercase", ["init", "--client", "Claude"]],
    ["underscore", ["init", "--client", "claude_code"]],
    ["spaces", ["init", "--client", "claude code"]],
    ["leading hyphen", ["init", "--client=-bad"]],
    ["too long", ["init", "--client", "a".repeat(41)]],
    ["path traversal", ["init", "--client", "../escape"]],
    ["reserved import-chatgpt", ["init", "--client", "import-chatgpt"]],
    ["reserved import-claude", ["init", "--client", "import-claude"]],
    ["reserved external", ["init", "--client", "external"]],
    ["reserved user", ["init", "--client", "user"]],
    ["unknown flag", ["init", "--bogus"]],
    ["positional arg", ["init", "unexpected"]],
  ])(
    "rejects %s with INVALID_INPUT before creating store or permissions.yaml",
    async (_label, cliArgs) => {
      const store = path.join(tempRoot, "rejected-store");
      const result = await runCliSubprocess(cliArgs, { MEMOIR_HOME: store });

      expect(result.code).toBe(1);
      expect(result.rawStderr).not.toMatch(/sqlite/i);
      expect(result.stdout).toBe("");
      expect(result.stderr.startsWith("[memoir] INVALID_INPUT: ")).toBe(true);
      await expect(fs.stat(store)).rejects.toMatchObject({ code: "ENOENT" });
    },
    30_000,
  );

  it("uses temp homeDir when MEMOIR_HOME is unset in subprocess", async () => {
    const fakeHome = path.join(tempRoot, "sub-home");
    const expectedStore = path.join(fakeHome, "Memoir");
    const result = await runCliSubprocess(
      ["init", "--client", "claude-desktop"],
      {
        MEMOIR_HOME: undefined,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
      },
    );

    expect(result.code).toBe(0);
    expect(result.rawStderr).not.toMatch(/sqlite/i);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(
      `Created ${permissionsFilePath(expectedStore)}\n`,
    );
    expect(result.stdout).not.toContain("MEMOIR_HOME");
    expect((await fs.stat(permissionsFilePath(expectedStore))).isFile()).toBe(
      true,
    );
  }, 30_000);
});

// Windows real-git spawns take 1-4s each under parallel suite load.
describe(
  "memoir init git repository initialization",
  { timeout: 30_000 },
  () => {
    it("creates an isolated store git repository when git is present", async () => {
      const store = path.join(tempRoot, "git-store");
      const stdout = createMemoryStream();
      const stderr = createMemoryStream();

      const code = await runInit(["--client", "claude-code"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      expect(code).toBe(0);
      expect(stderr.read()).toBe("");
      expect((await fs.stat(path.join(store, ".git"))).isDirectory()).toBe(
        true,
      );
      const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: store,
        encoding: "utf8",
        windowsHide: true,
      }).trim();
      expect(await fs.realpath(topLevel)).toBe(await fs.realpath(store));

      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: store,
          encoding: "utf8",
          windowsHide: true,
        }).trim();
      expect(git(["status", "--porcelain"])).toBe("");
      expect(git(["log", "--format=%an|%s"])).toBe(
        "user|init(user): store setup",
      );
      expect(git(["ls-files"]).split("\n").sort()).toEqual([
        ".gitattributes",
        ".gitignore",
        "permissions.yaml",
      ]);
    });

    it("still succeeds without creating .git when git is unavailable", async () => {
      const store = path.join(tempRoot, "no-git-store");
      const stdout = createMemoryStream();
      const stderr = createMemoryStream();
      const missingGit = createStoreGit({
        gitExecutable: path.join(tempRoot, "missing-git-executable"),
        processState: createGitProcessState(),
      });

      const code = await runInit(["--client", "claude-code"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: stdout.stream,
        stderr: stderr.stream,
        git: missingGit,
      });

      expect(code).toBe(0);
      expect(stderr.read()).toBe("");
      expect(stdout.read()).toContain(
        `Created ${permissionsFilePath(store)}\n`,
      );
      expect((await fs.stat(permissionsFilePath(store))).isFile()).toBe(true);
      await expect(fs.stat(path.join(store, ".git"))).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Subprocess check with empty PATH also succeeds when git cannot be found.
      const emptyPathStore = path.join(tempRoot, "empty-path-store");
      const sub = await runCliSubprocess(["init", "--client", "codex"], {
        MEMOIR_HOME: emptyPathStore,
        PATH: path.join(tempRoot, "empty-bin"),
        Path: path.join(tempRoot, "empty-bin"),
      });
      expect(sub.code).toBe(0);
      expect(sub.stderr).toBe("");
      await expect(
        fs.stat(path.join(emptyPathStore, ".git")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("refuses a store folder that is already a git repository with other files", async () => {
      const store = path.join(tempRoot, "code-repo");
      await fs.mkdir(path.join(store, "src"), { recursive: true });
      await fs.writeFile(path.join(store, "package.json"), "{}\n", "utf8");
      await fs.writeFile(path.join(store, "src", "a.ts"), "export {};\n");
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: store,
          encoding: "utf8",
          windowsHide: true,
        }).trim();
      git(["init", "-q"]);
      git(["add", "."]);
      git([
        "-c",
        "user.name=dev",
        "-c",
        "user.email=dev@example.com",
        "commit",
        "-q",
        "-m",
        "dev work",
      ]);
      const stdout = createMemoryStream();
      const stderr = createMemoryStream();

      const code = await runInit(["--client", "claude-code"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      expect(code).toBe(1);
      expect(stdout.read()).toBe("");
      expect(stderr.read()).toContain("[memoir] STORE_UNAVAILABLE:");
      expect(git(["log", "--format=%s"])).toBe("dev work");
      await expect(fs.stat(permissionsFilePath(store))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(fs.stat(projectsDir(store))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("fails with GIT_FAILED and cleans up permissions.yaml when git init fails", async () => {
      const store = path.join(tempRoot, "broken-git-store");
      await fs.mkdir(store, { recursive: true });
      await fs.writeFile(path.join(store, ".git"), "not-a-directory", "utf8");
      const stdout = createMemoryStream();
      const stderr = createMemoryStream();

      const code = await runInit(["--client", "claude-code"], {
        env: { MEMOIR_HOME: store },
        homeDir: tempRoot,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      expect(code).toBe(1);
      expect(stdout.read()).toBe("");
      expect(stderr.read()).toContain("[memoir] GIT_FAILED:");
      await expect(fs.stat(permissionsFilePath(store))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);
