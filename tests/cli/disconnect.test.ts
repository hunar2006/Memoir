import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDisconnect } from "../../src/cli/disconnect.js";
import { runSetup, verifyCrossToolRoundtrip } from "../../src/cli/setup.js";

let root: string;
let home: string;
let store: string;
let out: string;
let err: string;
const launch = {
  command: "/opt/node/bin/node",
  args: ["/opt/memoir/dist/cli/main.js"],
};
let extraEnv: Record<string, string> = {};
const env = () => ({
  MEMOIR_HOME: store,
  APPDATA: path.join(home, "AppData"),
  ...extraEnv,
});
const io = () => {
  out = "";
  err = "";
  return {
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: (c: string) => (err += c) },
  };
};
const setup = (args: string[] = []) =>
  runSetup(["--yes", ...args], {
    env: env(),
    homeDir: home,
    cwd: root,
    platform: "linux",
    launch,
    ...io(),
  });
const disconnect = (args: string[] = [], platform: NodeJS.Platform = "linux") =>
  runDisconnect(args, { env: env(), homeDir: home, platform, ...io() });

const file = (...parts: string[]) => path.join(home, ...parts);
const read = (f: string) => fs.readFile(f, "utf8");
const json = async (f: string) => JSON.parse(await read(f));
const exists = (f: string) =>
  fs.stat(f).then(
    () => true,
    () => false,
  );

/** Every file under `dir` with its bytes, so a test can prove nothing changed. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    result[path.relative(dir, full)] = (await fs.readFile(full)).toString(
      "base64",
    );
  }
  return result;
}

const otherHook = { hooks: [{ type: "command", command: "echo other" }] };

async function installEverything() {
  await fs.mkdir(file(".claude"), { recursive: true });
  await fs.mkdir(file(".cursor"), { recursive: true });
  await fs.mkdir(file(".codex"), { recursive: true });
  await fs.writeFile(
    file(".claude.json"),
    JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }),
  );
  await fs.writeFile(
    file(".claude", "settings.json"),
    JSON.stringify({
      model: "m",
      hooks: { SessionStart: [otherHook], PreToolUse: [otherHook] },
    }),
  );
  await fs.writeFile(
    file(".codex", "config.toml"),
    'model = "x"\n\n[mcp_servers.other]\ncommand = "y"\n',
  );
  expect(await setup()).toBe(0);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-disconnect-"));
  home = path.join(root, "home");
  store = path.join(root, "store");
  await fs.mkdir(home, { recursive: true });
  extraEnv = {};
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("memoir disconnect", () => {
  it("connects and disconnects Claude Code in CLAUDE_CONFIG_DIR", async () => {
    const claude = path.join(root, "my-claude");
    await fs.mkdir(claude);
    extraEnv = { CLAUDE_CONFIG_DIR: claude };
    expect(await setup(["--hooks"])).toBe(0);
    const skill = path.join(claude, "skills", "memoir", "SKILL.md");
    expect(
      (await json(path.join(claude, ".claude.json"))).mcpServers.memoir.env
        .MEMOIR_CLIENT,
    ).toBe("claude-code");
    expect(await read(path.join(claude, "settings.json"))).toContain("--hook");
    expect(await exists(skill)).toBe(true);
    expect(await exists(file(".claude"))).toBe(false);
    expect(await exists(file(".claude.json"))).toBe(false);

    expect(await disconnect()).toBe(0);
    expect(await read(path.join(claude, ".claude.json"))).not.toContain(
      "memoir",
    );
    expect(await read(path.join(claude, "settings.json"))).not.toContain(
      "--hook",
    );
    expect(await exists(skill)).toBe(false);
  });

  it("also clears what older versions put in ~/.claude", async () => {
    await fs.mkdir(file(".claude"));
    expect(await setup(["--hooks"])).toBe(0);
    const claude = path.join(root, "my-claude");
    await fs.mkdir(claude);
    extraEnv = { CLAUDE_CONFIG_DIR: claude };
    expect(await setup(["--hooks"])).toBe(0);

    expect(await disconnect()).toBe(0);
    for (const dir of [claude, file(".claude")]) {
      expect(await read(path.join(dir, "settings.json"))).not.toContain(
        "--hook",
      );
      expect(await exists(path.join(dir, "skills", "memoir"))).toBe(false);
    }
    for (const config of [
      path.join(claude, ".claude.json"),
      file(".claude.json"),
    ])
      expect(await read(config)).not.toContain("memoir");
  });

  it("reports each file once when CLAUDE_CONFIG_DIR names a default folder", async () => {
    await fs.mkdir(file(".claude"));
    expect(await setup(["--hooks"])).toBe(0);
    for (const dir of [file(".claude") + path.sep, home]) {
      extraEnv = { CLAUDE_CONFIG_DIR: dir };
      expect(await disconnect(["--dry-run"])).toBe(0);
      const lines = out.split("\n").filter((line) => line.includes("would"));
      expect(lines.length).toBeGreaterThan(0);
      expect(new Set(lines).size).toBe(lines.length);
    }
  });

  it("removes the Codex session hook from CODEX_HOME", async () => {
    const codexHome = path.join(root, "codex-home");
    await fs.mkdir(codexHome);
    extraEnv = { CODEX_HOME: codexHome };
    expect(await setup(["--hooks"])).toBe(0);
    expect(await read(path.join(codexHome, "hooks.json"))).toContain("--hook");

    expect(await disconnect()).toBe(0);

    expect(await read(path.join(codexHome, "hooks.json"))).not.toContain(
      "--hook",
    );
    expect(await read(path.join(codexHome, "config.toml"))).not.toContain(
      "memoir",
    );
  });

  it("removes only Memoir from configs, skills and hooks, and leaves the store byte for byte", async () => {
    await installEverything();
    const before = await snapshot(store);
    expect(Object.keys(before).length).toBeGreaterThan(0);

    expect(await disconnect()).toBe(0);

    const claude = await json(file(".claude.json"));
    expect(claude.theme).toBe("dark");
    expect(claude.mcpServers).toEqual({ other: { command: "x" } });
    expect(
      (await json(`${file(".claude.json")}.memoir-backup`)).mcpServers.memoir,
    ).toBeDefined();
    expect((await json(file(".cursor", "mcp.json"))).mcpServers).toEqual({});

    const toml = await read(file(".codex", "config.toml"));
    expect(toml).toBe('model = "x"\n\n[mcp_servers.other]\ncommand = "y"\n');
    expect(
      await read(`${file(".codex", "config.toml")}.memoir-backup`),
    ).toContain("[mcp_servers.memoir]");

    for (const folder of [".claude", ".agents"])
      expect(await exists(file(folder, "skills", "memoir"))).toBe(false);

    const settings = await json(file(".claude", "settings.json"));
    expect(settings.model).toBe("m");
    expect(settings.hooks).toEqual({
      SessionStart: [otherHook],
      PreToolUse: [otherHook],
    });
    for (const client of [".cursor", ".codex"])
      expect(
        JSON.stringify(await json(file(client, "hooks.json"))),
      ).not.toContain("--hook");

    expect(await snapshot(store)).toEqual(before);
    expect(out.trimEnd().split("\n").at(-1)).toBe(
      `Your memory notes were kept untouched at ${store}.`,
    );

    // A second run finds nothing left to remove.
    expect(await disconnect()).toBe(0);
    expect(out).not.toContain("removed");
  }, 60_000);

  it("changes nothing with --dry-run", async () => {
    await installEverything();
    const homeBefore = await snapshot(home);
    const storeBefore = await snapshot(store);

    expect(await disconnect(["--dry-run"])).toBe(0);

    expect(out).toContain("would remove");
    expect(await snapshot(home)).toEqual(homeBefore);
    expect(await snapshot(store)).toEqual(storeBefore);
  }, 60_000);

  it("keeps skills and hooks when asked", async () => {
    await installEverything();
    expect(await disconnect(["--keep-skills", "--keep-hooks"])).toBe(0);

    expect(await exists(file(".claude", "skills", "memoir", "SKILL.md"))).toBe(
      true,
    );
    expect(await read(file(".claude", "settings.json"))).toContain("--hook");
    expect(
      (await json(file(".claude.json"))).mcpServers.memoir,
    ).toBeUndefined();
  }, 60_000);

  it("keeps a skill file the user changed", async () => {
    const skill = file(".claude", "skills", "memoir", "SKILL.md");
    await fs.mkdir(path.dirname(skill), { recursive: true });
    await fs.writeFile(skill, "my own notes\n");

    expect(await disconnect()).toBe(1);

    expect(await read(skill)).toBe("my own notes\n");
    expect(out).toContain("differs from Memoir's copy");
  });

  it("skips a config it cannot parse and leaves it as is", async () => {
    const config = file(".cursor", "mcp.json");
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, "{ not json");

    expect(await disconnect()).toBe(1);

    expect(await read(config)).toBe("{ not json");
    expect(await exists(`${config}.memoir-backup`)).toBe(false);
    expect(out).toContain("Grok Build: skipped");
  });

  it("removes inline Memoir entries from a Codex config", async () => {
    const config = file(".codex", "config.toml");
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(
      config,
      '[mcp_servers]\nmemoir = { command = "a" }\nother = { command = "y" }\n',
    );

    expect(await disconnect()).toBe(0);

    expect(await read(config)).toBe(
      '[mcp_servers]\nother = { command = "y" }\n',
    );
  });

  it("removes the Windows shortcuts unless --keep-shortcuts", async () => {
    const start = path.join(
      home,
      "AppData",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Memoir.lnk",
    );
    const desktop = file("Desktop", "Memoir.lnk");
    for (const lnk of [start, desktop]) {
      await fs.mkdir(path.dirname(lnk), { recursive: true });
      await fs.writeFile(lnk, "lnk");
    }

    expect(await disconnect(["--keep-shortcuts"], "win32")).toBe(0);
    expect(await exists(start)).toBe(true);
    expect(await disconnect([], "linux")).toBe(0);
    expect(await exists(start)).toBe(true);

    expect(await disconnect([], "win32")).toBe(0);
    expect(await exists(start)).toBe(false);
    expect(await exists(desktop)).toBe(false);
    expect(out).toContain("Memoir icon: removed");
  });

  it("rejects unknown flags", async () => {
    expect(await disconnect(["--purge"])).toBe(1);
    expect(err).toContain("INVALID_INPUT");
  });
});

describe("memoir setup --verify", () => {
  const verifyDirs = async () =>
    (await fs.readdir(os.tmpdir())).filter((n) =>
      n.startsWith("memoir-verify-"),
    );

  it("saves as one tool, reads as another, and removes its temp store", async () => {
    const before = await verifyDirs();
    expect(await verifyCrossToolRoundtrip("cursor", "codex")).toEqual({
      ok: true,
    });
    expect(await verifyDirs()).toEqual(before);
  }, 60_000);

  it("prints the pass line after setup and leaves the real store alone", async () => {
    await fs.mkdir(file(".cursor"), { recursive: true });
    await fs.mkdir(file(".codex"), { recursive: true });
    expect(await setup()).toBe(0);
    const before = await snapshot(store);

    expect(await setup(["--verify"])).toBe(0);

    expect(out).toContain(
      "Verification: passed (saved as cursor, read as codex in an isolated check; your store was not modified).",
    );
    expect(out).toContain("This checks Memoir itself, not your apps.");
    expect(await snapshot(store)).toEqual(before);
  }, 60_000);

  it("leaves setup --dry-run output unchanged", async () => {
    await fs.mkdir(file(".cursor"), { recursive: true });
    expect(await setup(["--dry-run"])).toBe(0);
    const plain = out;
    expect(await setup(["--dry-run", "--verify"])).toBe(0);
    expect(out).toBe(plain);
    expect(out).not.toContain("Verification");
  });
});

describe("Mac and Linux launchers", () => {
  // Launchers exist only on macOS and Linux, where paths use forward slashes.
  it.skipIf(process.platform === "win32")(
    "setup adds a Linux app menu entry that disconnect removes",
    async () => {
      await fs.mkdir(file(".cursor"), { recursive: true });
      expect(await setup()).toBe(0);
      const entry = file(".local", "share", "applications", "memoir.desktop");
      const script = file(".local", "share", "memoir", "memoir-ui.sh");
      expect(await read(entry)).toContain(`Exec="${script}"`);
      expect(await read(script)).toContain("MEMOIR_HOME=");
      expect(await read(script)).toContain(" 'ui'");
      if (process.platform !== "win32")
        expect((await fs.stat(script)).mode & 0o111).not.toBe(0);

      expect(await disconnect()).toBe(0);
      expect(await exists(entry)).toBe(false);
      expect(await exists(script)).toBe(false);
    },
  );

  it("disconnect leaves an unrelated app that is also called Memoir", async () => {
    const plist = file("Applications", "Memoir.app", "Contents", "Info.plist");
    await fs.mkdir(path.dirname(plist), { recursive: true });
    await fs.writeFile(plist, "<plist>someone else's Memoir</plist>");
    expect(await disconnect([], "darwin")).toBe(0);
    expect(await exists(plist)).toBe(true);
  });
});
