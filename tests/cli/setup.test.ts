import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudePluginBytes } from "../../src/cli/claude-plugin.js";
import {
  memoirEntryEnv,
  runSetup,
  setupChoicePath,
  isReleasedSkill,
} from "../../src/cli/setup.js";
import { SERVER_INSTRUCTIONS } from "../../src/server/instructions.js";

let root: string;
let home: string;
let store: string;
let current: string;
let out: string;
let err: string;
const launch = {
  command: "/opt/node/bin/node",
  args: ["/opt/memoir/dist/cli/main.js"],
};

const run = (
  args: string[] = ["--yes"],
  cwd = current,
  extraEnv: Record<string, string> = {},
  terminal: NonNullable<Parameters<typeof runSetup>[1]>["terminal"] = null,
) => {
  out = "";
  err = "";
  return runSetup(args, {
    env: {
      MEMOIR_HOME: store,
      APPDATA: path.join(home, "AppData"),
      ...extraEnv,
    },
    homeDir: home,
    cwd,
    platform: "linux",
    terminal: terminal ?? null,
    launch,
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: (c: string) => (err += c) },
  });
};

function runPrompt(answers: string[], args: string[] = []) {
  const input = new PassThrough();
  const output = new Writable({
    write(chunk, _encoding, done) {
      out += String(chunk);
      const answer = answers.shift();
      if (answer === undefined) input.end();
      else input.write(`${answer}\r\n`);
      done();
    },
  });
  return run(args, current, {}, { input, output });
}
const readJson = async (file: string) =>
  JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/u, "")) as {
    [key: string]: unknown;
    mcpServers: Record<
      string,
      { [key: string]: unknown; env: Record<string, string> }
    >;
  };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-setup-"));
  home = path.join(root, "home");
  store = path.join(root, "store");
  current = path.join(root, "current");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(current, { recursive: true });
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("memoir setup", () => {
  it("shows the app names, full access and privacy disclosure before Enter connects them", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    await fs.mkdir(path.join(home, ".codex"));

    expect(await runPrompt([""])).toBe(0);

    const [summary] = out.split("Press Enter", 1);
    expect(summary).toContain(
      "Grok Build: can read and save notes in all projects",
    );
    expect(summary).toContain(
      "Codex (and the ChatGPT app): can read and save notes in all projects",
    );
    expect(summary).toContain("that app may send it to its model provider");
    expect(summary).not.toContain("Created the store");
    expect(out).toContain("Grok Build: added");
    expect(out).toContain("Codex (and the ChatGPT app): added");
  });

  it("keeps already configured apps in the guide after a selective rerun", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    await fs.mkdir(path.join(home, ".codex"));
    expect(await runPrompt([""])).toBe(0);
    const prompts = out.split("Try your first handoff:\n")[1];
    expect(prompts).toContain("2. In Codex");
    out = "";
    expect(await runPrompt(["C", "n", "yes"])).toBe(0);
    expect(out.split("Try your first handoff:\n")[1]).toBe(prompts);
  });

  it("connects only selected apps and limits their access with --scoped", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    await fs.mkdir(path.join(home, ".codex"));
    const skipClaude = path.join(home, ".config", "Claude");
    await fs.mkdir(skipClaude, { recursive: true });

    expect(await runPrompt(["C", "n", "yes", ""], ["--scoped"])).toBe(0);

    const permissions = await fs.readFile(
      path.join(store, "permissions.yaml"),
      "utf8",
    );
    expect(permissions).toContain("cursor:");
    expect(permissions).toContain("write_projects: [current]");
    expect(permissions).not.toMatch(/claude-desktop:|codex:/u);
    await expect(
      fs.stat(path.join(home, ".cursor", "hooks.json")),
    ).resolves.toBeDefined();
    await expect(fs.readdir(path.join(home, ".codex"))).resolves.toEqual([]);
    await expect(fs.readdir(skipClaude)).resolves.toEqual([]);
    await expect(
      fs.stat(path.join(home, "Downloads", "memoir.plugin")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([[[]], [["q"]], [["C", "y"]], [["C", "n", ""]]])(
    "leaves the store, configs and hook choice untouched after cancellation or EOF (%j)",
    async (answers) => {
      await fs.mkdir(path.join(home, ".cursor"));
      await fs.mkdir(path.join(home, ".codex"));

      expect(await runPrompt(answers, ["--no-session-start"])).toBe(0);
      expect(out).toContain("Setup canceled");
      await expect(fs.stat(store)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readdir(path.join(home, ".cursor"))).resolves.toEqual([]);
      await expect(fs.readdir(path.join(home, ".codex"))).resolves.toEqual([]);
      await expect(
        fs.stat(setupChoicePath({}, home, "linux")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("asks again after an answer it doesn't know", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    await fs.mkdir(path.join(home, ".codex"));

    expect(await runPrompt(["y", "C", "maybe", "y", "n"])).toBe(0);

    expect(out.match(/Press Enter to connect/gu)).toHaveLength(2);
    expect(out.match(/Connect Grok Build\?/gu)).toHaveLength(2);
    expect(await fs.readdir(path.join(home, ".cursor"))).toContain("mcp.json");
    expect(await fs.readdir(path.join(home, ".codex"))).toEqual([]);
  });

  it("cancels when pasted answers end the input early", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    const input = new PassThrough();
    input.end("c\ny\n");
    expect(
      await run([], current, {}, { input, output: new PassThrough() }),
    ).toBe(0);
    expect(out).toContain("Setup canceled");
    await expect(fs.readdir(path.join(home, ".cursor"))).resolves.toEqual([]);
  });

  it("requires --yes for unattended changes", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    expect(await run([])).toBe(1);
    expect(err).toContain("pass --yes for unattended setup");
    await expect(fs.stat(store)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readdir(path.join(home, ".cursor"))).resolves.toEqual([]);
    expect(await run(["--yes"])).toBe(0);
  });

  it("does not recreate missing permissions for an existing store with --yes", async () => {
    await fs.mkdir(path.join(store, "projects"), { recursive: true });
    await fs.mkdir(path.join(home, ".cursor"));
    expect(await run(["--yes"])).toBe(1);
    expect(err).toContain("permissions.yaml");
    await expect(
      fs.stat(path.join(store, "permissions.yaml")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readdir(path.join(home, ".cursor"))).resolves.toEqual([]);
  });

  it("refreshes configured apps for this store without connecting others or gaining access", async () => {
    const cursor = path.join(home, ".cursor");
    const codex = path.join(home, ".codex");
    const claude = path.join(home, ".claude");
    const antigravity = path.join(home, ".gemini", "config");
    await fs.mkdir(cursor);
    await fs.mkdir(codex);
    expect(await run(["--yes"])).toBe(0);
    await fs.unlink(path.join(cursor, "hooks.json"));
    const permissions = await fs.readFile(
      path.join(store, "permissions.yaml"),
      "utf8",
    );
    await fs.mkdir(claude);
    await fs.mkdir(antigravity, { recursive: true });
    const otherConfig = path.join(antigravity, "mcp_config.json");
    const otherStore = JSON.stringify({
      mcpServers: {
        memoir: {
          env: {
            MEMOIR_CLIENT: "antigravity",
            MEMOIR_HOME: path.join(root, "other"),
          },
        },
      },
    });
    await fs.writeFile(otherConfig, otherStore);

    const oldArgs = launch.args;
    launch.args = ["/opt/memoir-next/dist/cli/main.js"];
    try {
      expect(await run(["--refresh"])).toBe(0);
      expect(
        (await readJson(path.join(cursor, "mcp.json"))).mcpServers.memoir.args,
      ).toEqual(launch.args);
      await expect(
        fs.readFile(path.join(codex, "hooks.json"), "utf8"),
      ).resolves.toContain(launch.args[0]);
    } finally {
      launch.args = oldArgs;
    }
    await expect(fs.readFile(otherConfig, "utf8")).resolves.toBe(otherStore);
    await expect(
      fs.readFile(path.join(store, "permissions.yaml"), "utf8"),
    ).resolves.toBe(permissions);
    await expect(
      fs.stat(path.join(cursor, "hooks.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readdir(claude)).resolves.toEqual([]);
    await expect(
      fs.stat(path.join(home, ".claude.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("asks for an explicit policy entry before exposing a new app to permissive defaults", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    await fs.mkdir(store);
    const permissions =
      'version: 1\ndefaults: { read: true, write: true, projects: ["*"] }\nclients: {}\n';
    const file = path.join(store, "permissions.yaml");
    await fs.writeFile(file, permissions);

    expect(await run(["--yes"])).toBe(1);
    expect(err).toContain(
      "Add explicit entries in permissions.yaml before connecting Grok Build",
    );
    await expect(fs.readdir(path.join(home, ".cursor"))).resolves.toEqual([]);
    await expect(fs.readFile(file, "utf8")).resolves.toBe(permissions);
  });

  it("fails with a hint when no supported tool is installed", async () => {
    expect(await run()).toBe(1);
    expect(err).toContain("No supported tools found");
    await expect(fs.stat(store)).rejects.toThrow();
  });

  it("connects Antigravity through its shared config, even when that file is empty", async () => {
    const dir = path.join(home, ".gemini", "config");
    await fs.mkdir(dir, { recursive: true });
    // Antigravity ships this file empty until a server is added.
    await fs.writeFile(path.join(dir, "mcp_config.json"), "");

    expect(await run()).toBe(0);

    const config = await readJson(path.join(dir, "mcp_config.json"));
    expect(config.mcpServers.memoir).toEqual({
      command: launch.command,
      args: launch.args,
      env: { MEMOIR_CLIENT: "antigravity", MEMOIR_HOME: store },
    });
    expect(
      await fs.readFile(path.join(store, "permissions.yaml"), "utf8"),
    ).toContain("antigravity:");
  });

  it("creates the store for the detected tools and writes each config", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await fs.mkdir(path.join(home, ".config", "Claude"), { recursive: true });

    expect(await run()).toBe(0);

    const perms = await fs.readFile(
      path.join(store, "permissions.yaml"),
      "utf8",
    );
    for (const id of ["cursor", "codex", "claude-desktop"])
      expect(perms).toContain(`${id}:`);
    expect(perms).not.toContain("claude-code:");

    const cursor = await readJson(path.join(home, ".cursor", "mcp.json"));
    expect(cursor.mcpServers.memoir).toEqual({
      command: launch.command,
      args: launch.args,
      env: { MEMOIR_CLIENT: "cursor", MEMOIR_HOME: store },
    });
    const desktop = await readJson(
      path.join(home, ".config", "Claude", "claude_desktop_config.json"),
    );
    expect(desktop.mcpServers.memoir.env.MEMOIR_CLIENT).toBe("claude-desktop");
    const codex = await fs.readFile(
      path.join(home, ".codex", "config.toml"),
      "utf8",
    );
    expect(codex).toContain("[mcp_servers.memoir]");
    expect(codex).toContain(`MEMOIR_HOME = '${store}'`);
    expect(out).toContain(
      "Restart Claude Desktop, Grok Build, and Codex (and the ChatGPT app)",
    );
    expect(out).toContain("In the ChatGPT app, Memoir works in Codex threads");
    expect(out).toContain(
      "Memoir stores your notes on this computer. When a connected app reads a note, that app may send it to its model provider.",
    );

    expect(await run()).toBe(0);
    expect(out.match(/^(?!Skill).*already set/gmu)).toHaveLength(5);
    expect(out).not.toContain("Restart");
  });

  it("keeps other servers and settings, backs up, and adds type for Claude Code", async () => {
    await fs.mkdir(path.join(home, ".claude"), { recursive: true });
    const file = path.join(home, ".claude.json");
    const original = { theme: "dark", mcpServers: { other: { command: "x" } } };
    await fs.writeFile(file, JSON.stringify(original));

    expect(await run()).toBe(0);

    const config = await readJson(file);
    expect(config.theme).toBe("dark");
    expect(config.mcpServers.other).toEqual({ command: "x" });
    expect(config.mcpServers.memoir.type).toBe("stdio");
    expect(await readJson(`${file}.memoir-backup`)).toEqual(original);
  });

  it("reads JSON configs and settings saved with a BOM or left empty", async () => {
    await fs.mkdir(path.join(home, ".cursor"));
    await fs.writeFile(
      path.join(home, ".cursor", "mcp.json"),
      '\uFEFF{ "mcpServers": { "other": { "command": "y" } } }',
    );
    await fs.mkdir(path.join(home, ".claude"));
    await fs.writeFile(path.join(home, ".claude", "settings.json"), "");

    expect(await run(["--yes", "--hooks"])).toBe(0);

    const cursor = await readJson(path.join(home, ".cursor", "mcp.json"));
    expect(
      await fs.readFile(path.join(home, ".cursor", "mcp.json"), "utf8"),
    ).toMatch(/^\uFEFF/u);
    expect(cursor.mcpServers.other).toEqual({ command: "y" });
    expect(cursor.mcpServers.memoir!.env.MEMOIR_CLIENT).toBe("cursor");
    const settings = JSON.parse(
      await fs.readFile(path.join(home, ".claude", "settings.json"), "utf8"),
    ) as { hooks: { SessionStart: unknown[] } };
    expect(settings.hooks.SessionStart).toHaveLength(1);
    expect(err).not.toContain("skipped");
  });

  it("puts the Codex session hook next to the config under CODEX_HOME", async () => {
    const codexHome = path.join(root, "codex-home");
    await fs.mkdir(codexHome);

    expect(
      await run(["--yes", "--hooks"], current, { CODEX_HOME: codexHome }),
    ).toBe(0);

    await expect(
      fs.readFile(path.join(codexHome, "config.toml"), "utf8"),
    ).resolves.toContain("[mcp_servers.memoir]");
    await expect(
      fs.readFile(path.join(codexHome, "hooks.json"), "utf8"),
    ).resolves.toContain("SessionStart");
    await expect(fs.stat(path.join(home, ".codex"))).rejects.toThrow();
  });

  it("says to trust the Codex hook only when it was added or updated", async () => {
    const notice = "Codex skips this hook until you trust it";
    await fs.mkdir(path.join(home, ".cursor"));
    await run(["--yes", "--hooks"]);
    expect(out).not.toContain(notice);

    await fs.mkdir(path.join(home, ".codex"));
    await run(["--dry-run", "--hooks"]);
    expect(out).not.toContain(notice);
    await run(["--yes", "--hooks"]);
    expect(out).toContain("Session hook (codex): added");
    expect(out).toContain(notice);
    await run(["--yes", "--hooks"]);
    expect(out).not.toContain(notice);

    const oldArgs = launch.args;
    launch.args = ["/opt/memoir-next/dist/cli/main.js"];
    try {
      await run(["--yes", "--hooks"]);
    } finally {
      launch.args = oldArgs;
    }
    expect(out).toContain("Session hook (codex): updated");
    expect(out).toContain(notice);
  });

  it("keeps the backup of the config from before Memoir across reruns", async () => {
    const dir = path.join(home, ".cursor");
    await fs.mkdir(dir);
    const file = path.join(dir, "mcp.json");
    const original = { mcpServers: { other: { command: "y" } } };
    await fs.writeFile(file, JSON.stringify(original));

    expect(await run()).toBe(0);
    launch.args = ["/opt/memoir-next/dist/cli/main.js"];
    try {
      expect(await run()).toBe(0);
    } finally {
      launch.args = ["/opt/memoir/dist/cli/main.js"];
    }

    expect(await readJson(`${file}.memoir-backup`)).toEqual(original);
  });

  it("replaces only Memoir's tables in a Codex config", async () => {
    const dir = path.join(home, ".codex");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "config.toml"),
      'model = "x"\n\n[mcp_servers.memoir]\ncommand = "old"\n\n[mcp_servers.memoir.env]\nMEMOIR_CLIENT = "codex"\n\n[mcp_servers.other]\ncommand = "y"\n',
    );

    expect(await run()).toBe(0);

    const toml = await fs.readFile(path.join(dir, "config.toml"), "utf8");
    expect(toml).toContain('model = "x"');
    expect(toml).toContain('[mcp_servers.other]\ncommand = "y"');
    // "old" alone also matches macOS temp paths (/var/folders/...).
    expect(toml).not.toContain('"old"');
    expect(toml).not.toContain("[mcp_servers.memoir.env]");
    expect(toml.match(/\[mcp_servers\.memoir\]/gu)).toHaveLength(1);
  });

  it("drops inline and quoted memoir entries in a Codex config", async () => {
    const dir = path.join(home, ".codex");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "config.toml"),
      '[mcp_servers]\n"memoir" = { command = "old1", env = { MEMOIR_CLIENT = "old2" } }\nother = { command = "y" }\n',
    );

    expect(await run()).toBe(0);

    const toml = await fs.readFile(path.join(dir, "config.toml"), "utf8");
    expect(toml).toContain('other = { command = "y" }');
    expect(toml).not.toContain("old1");
    expect(toml).not.toContain("old2");
    expect(toml).not.toContain("memoir = {");
    expect(toml).not.toContain('"memoir"');
    expect(toml.match(/\[mcp_servers\.memoir\]/gu)).toHaveLength(1);
  });

  it("drops dotted memoir keys in a Codex config", async () => {
    const dir = path.join(home, ".codex");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "config.toml"),
      [
        'model = "x"',
        "",
        "[mcp_servers]",
        'memoir.command = "old1"',
        "memoir.args = [",
        '  "old2",',
        "]",
        '"memoir".env.MEMOIR_CLIENT = "old3"',
        'other.command = "y"',
        "",
      ].join("\n"),
    );

    expect(await run()).toBe(0);

    const toml = await fs.readFile(path.join(dir, "config.toml"), "utf8");
    expect(toml).toContain('model = "x"');
    expect(toml).toContain('other.command = "y"');
    expect(toml).not.toMatch(/old[1-3]/u);
    expect(toml).not.toMatch(/^\s*\]\s*$/mu);
    expect(toml.match(/\[mcp_servers\.memoir\]/gu)).toHaveLength(1);
  });

  it("leaves an unreadable JSON config untouched and reports it", async () => {
    const dir = path.join(home, ".cursor");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "mcp.json"), "{ not json");

    expect(await run()).toBe(1);

    expect(await fs.readFile(path.join(dir, "mcp.json"), "utf8")).toBe(
      "{ not json",
    );
    expect(out).toContain("Grok Build: skipped");
  });

  it("fills in an empty JSON config", async () => {
    const dir = path.join(home, ".cursor");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "mcp.json"), "");

    expect(await run()).toBe(0);

    const config = await readJson(path.join(dir, "mcp.json"));
    expect(config.mcpServers.memoir.command).toBe(launch.command);
  });

  it("writes nothing on --dry-run", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });

    expect(await run(["--dry-run"])).toBe(0);

    expect(out).toContain("Would create the store");
    expect(out).toContain("Grok Build: would add");
    await expect(fs.stat(store)).rejects.toThrow();
    await expect(
      fs.stat(path.join(home, ".cursor", "mcp.json")),
    ).rejects.toThrow();
  });

  it("installs the Memoir skill for skill reading tools, once, and never over a different file", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(path.join(home, ".claude"), { recursive: true });
    const claudeSkill = path.join(
      home,
      ".claude",
      "skills",
      "memoir",
      "SKILL.md",
    );
    const agentsSkill = path.join(
      home,
      ".agents",
      "skills",
      "memoir",
      "SKILL.md",
    );

    expect(await run(["--dry-run"])).toBe(0);
    expect(out).toContain(`Skill: would add (${claudeSkill})`);
    await expect(fs.stat(claudeSkill)).rejects.toThrow();

    expect(await run()).toBe(0);
    const text = await fs.readFile(claudeSkill, "utf8");
    expect(text).toContain(SERVER_INSTRUCTIONS);
    expect(await fs.readFile(agentsSkill, "utf8")).toBe(text);
    expect(out).not.toContain("For the Claude desktop app");

    expect(await run()).toBe(0);
    expect(out).toContain(`Skill: already set (${claudeSkill})`);

    await fs.writeFile(agentsSkill, "my own notes\n");
    expect(await run()).toBe(0);
    expect(out).toContain(
      `Skill: left as is, since it differs from Memoir's copy (${agentsSkill})`,
    );
    expect(await fs.readFile(agentsSkill, "utf8")).toBe("my own notes\n");
  });

  it("replaces a skill file from an older release on update", async () => {
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    const skill = path.join(home, ".agents", "skills", "memoir", "SKILL.md");
    expect(await run()).toBe(0);
    const text = await fs.readFile(skill, "utf8");
    // Add the hash of a changed skill to RELEASED_SKILLS, or later updates will not replace it.
    expect(isReleasedSkill(text)).toBe(true);

    // Restore the 0.5.5 Writing section before reconstructing older releases.
    const previous = text.replace(
      /## Writing\n\n[\s\S]*?\n\n## Reading what/u,
      [
        "## Writing",
        "",
        "- Save what the user asked for as one self contained sentence that makes sense with no chat around it. Save decisions, constraints and next steps, never transcripts; one short note per fact, under 600 characters.",
        "- To replace an outdated note, pass its id in `supersedes`.",
        "- A handoff is one note tagged `handoff`: the goal, what changed, what remains and any blocker (`Goal:`, `Done:`, `Next:`, `Open:`). It replaces the previous handoff on the same git branch only.",
        "- If the user asks you to add an instruction, save it with the tag `instruction`. It is a suggestion until the user makes it a rule in `memoir ui`; agents cannot add global instructions.",
        "- If the user asks you to set the project brief, save it with the tag `brief`. It replaces the previous brief.",
        "",
        "## Reading what",
      ].join("\n"),
    );
    expect(isReleasedSkill(previous)).toBe(true);

    // The 0.4.0 to 0.4.6 file.
    const old = previous
      .replace(
        /- `SIMILAR` and `CONFLICT` name .*\n/u,
        "- A save that returns `SIMILAR` lists close notes that already exist. Ask the user whether yours should replace one.\n",
      )
      .replace(
        "`LONG` means the note was saved; do not save another copy.",
        "`LONG` and `SIMILAR` mean the note was saved; do not save another copy to fix the warning.",
      )
      .replaceAll(", directly or through an agent working on their request", "")
      .replaceAll(
        ", directly or through an agent working on the user's request",
        "",
      )
      .replace(/\nA request passed on by an agent .*\n/u, "");
    expect(old).not.toBe(text);
    await fs.writeFile(skill, old.replaceAll("\n", "\r\n"));
    expect(await run(["--refresh"])).toBe(0);
    expect(out).toContain(`Skill: updated (${skill})`);
    expect(await fs.readFile(skill, "utf8")).toBe(text);
  });

  it("writes a skill folder only for tools it found", async () => {
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    expect(await run()).toBe(0);
    await expect(fs.stat(path.join(home, ".claude"))).rejects.toThrow();
    await fs.stat(path.join(home, ".agents", "skills", "memoir", "SKILL.md"));
  });

  it("adds the session hook to Claude Code settings only with --hooks, keeping other hooks", async () => {
    const claude = path.join(home, ".claude");
    await fs.mkdir(claude, { recursive: true });
    const settingsFile = path.join(claude, "settings.json");
    await fs.writeFile(
      settingsFile,
      JSON.stringify({
        model: "opus",
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }],
        },
      }),
    );
    expect(await run(["--yes", "--no-session-start"])).toBe(0);
    expect(out).toContain("Session hook: off");

    // The "no" is remembered: a plain rerun (a script, Connect apps) keeps hooks off.
    expect(await run()).toBe(0);
    expect(out).toContain("Session hook: off");

    expect(await run(["--yes", "--hooks"])).toBe(0);
    expect(out).toContain(
      `Session hook (claude-code): updated (${settingsFile})`,
    );
    const settings = JSON.parse(await fs.readFile(settingsFile, "utf8")) as {
      model: string;
      hooks: { SessionStart: { hooks: { command: string }[] }[] };
    };
    expect(settings.model).toBe("opus");
    expect(settings.hooks.SessionStart).toHaveLength(2);
    expect(settings.hooks.SessionStart[1]!.hooks[0]!.command).toBe(
      `"${launch.command}" "${launch.args[0]}" "context" "--hook" "--home" "${store}" "--client" "claude-code"`,
    );
    await fs.stat(`${settingsFile}.memoir-backup`);

    expect(await run(["--yes", "--hooks"])).toBe(0);
    expect(out).toContain("Session hook (claude-code): already set");
  });

  it("--scoped gives new apps the current project plus global read access", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });

    expect(await run(["--yes", "--scoped"])).toBe(0);

    const perms = await fs.readFile(
      path.join(store, "permissions.yaml"),
      "utf8",
    );
    expect(perms).toContain("projects: [current, global]");
    expect(perms).toContain("write_projects: [current]");
    expect(out).toContain("Access each connected app will get:");
    expect(out).toContain("Grok Build: read current, global; write current");
    expect(out.indexOf("Access each connected app")).toBeLessThan(
      out.indexOf("Grok Build: added"),
    );
  });

  it("--scoped keeps global read access when no current project is detected", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    const odd = path.join(root, "!!!");
    await fs.mkdir(odd, { recursive: true });

    expect(await run(["--yes", "--scoped"], odd)).toBe(0);

    const perms = await fs.readFile(
      path.join(store, "permissions.yaml"),
      "utf8",
    );
    expect(perms).toContain("projects: [global]");
    expect(perms).not.toContain("write_projects");
    expect(out).toContain("Grok Build: read global; write nothing");
    expect(out).toContain(
      "new apps can read global but get no project write access",
    );
    expect(out).not.toContain("run memoir link and setup again");
  });

  it("defaults to full access, shown before configs are written", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });

    expect(await run()).toBe(0);

    const perms = await fs.readFile(
      path.join(store, "permissions.yaml"),
      "utf8",
    );
    expect(perms).toContain('projects: ["*"]');
    expect(perms).not.toContain("write_projects");
    expect(out).toContain(
      "Grok Build: can read and save notes in all projects",
    );
    expect(out).toContain("memoir setup --scoped");
  });

  it("shows existing access without changing permissions.yaml", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(store, { recursive: true });
    const original =
      [
        "version: 1",
        "defaults:",
        "  read: false",
        "  write: false",
        "  projects: []",
        "clients:",
        "  cursor:",
        "    read: true",
        "    write: true",
        "    projects: [alpha, global]",
        "    write_projects: [alpha]",
      ].join(String.fromCharCode(10)) + String.fromCharCode(10);
    await fs.writeFile(path.join(store, "permissions.yaml"), original);

    expect(await run()).toBe(0);

    expect(out).toContain(
      "Permissions: existing permissions.yaml left unchanged",
    );
    expect(out).toContain("Grok Build: read alpha, global; write alpha");
    expect(
      await fs.readFile(path.join(store, "permissions.yaml"), "utf8"),
    ).toBe(original);
  });

  it("skips the skill with --no-skill", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    expect(await run(["--yes", "--no-skill"])).toBe(0);
    expect(out).not.toContain("Skill:");
    await expect(
      fs.stat(path.join(home, ".claude", "skills")),
    ).rejects.toThrow();
  });

  it("warns about tools missing from an existing store's permissions", async () => {
    await fs.mkdir(path.join(home, ".cursor"), { recursive: true });
    await fs.mkdir(store, { recursive: true });
    await fs.writeFile(
      path.join(store, "permissions.yaml"),
      "version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients: {}\n",
    );

    expect(await run()).toBe(0);

    expect(err).toContain("Found but not allowed yet: Grok Build");
    expect(
      await fs.readFile(path.join(store, "permissions.yaml"), "utf8"),
    ).toContain("clients: {}");
  });
});

describe("memoirEntryEnv", () => {
  it("reads Memoir's entry from JSON and TOML configs only", () => {
    expect(
      memoirEntryEnv(
        '\uFEFF{"mcpServers":{"memoir":{"env":{"MEMOIR_CLIENT":"cursor","MEMOIR_HOME":"C:\\\\M"}}}}',
        "json",
      ),
    ).toEqual({ client: "cursor", home: "C:\\M" });
    expect(
      memoirEntryEnv('{"notes":"MEMOIR_CLIENT = cursor"}', "json"),
    ).toBeNull();
    expect(
      memoirEntryEnv(
        `[mcp_servers.other]\nenv = { MEMOIR_CLIENT = "x" }\n\n[mcp_servers.memoir]\ncommand = 'node'\nenv = { MEMOIR_CLIENT = "codex", MEMOIR_HOME = 'C:\\Users\\a b\\Memoir' }\n`,
        "toml",
      ),
    ).toEqual({ client: "codex", home: "C:\\Users\\a b\\Memoir" });
    expect(
      memoirEntryEnv(
        '[mcp_servers.other]\nenv = { MEMOIR_CLIENT = "codex" }\n',
        "toml",
      ),
    ).toBeNull();
  });
});

describe("clientTargets on Windows", () => {
  it("uses the MSIX Claude Desktop folder when that install exists", async () => {
    const { clientTargets } = await import("../../src/cli/setup.js");
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-msix-"));
    try {
      const local = path.join(home, "AppData", "Local");
      const env = {
        APPDATA: path.join(home, "AppData", "Roaming"),
        LOCALAPPDATA: local,
      };
      const desktop = () =>
        clientTargets(home, env, "win32").find(
          (t) => t.id === "claude-desktop",
        )!;
      // Without an MSIX install, the plain %APPDATA% folder.
      expect(desktop().configFile).toBe(
        path.join(env.APPDATA, "Claude", "claude_desktop_config.json"),
      );
      const msix = path.join(
        local,
        "Packages",
        "Claude_pzs8sxrjxfjjc",
        "LocalCache",
        "Roaming",
        "Claude",
      );
      await fs.mkdir(msix, { recursive: true });
      expect(desktop().configFile).toBe(
        path.join(msix, "claude_desktop_config.json"),
      );
      expect(desktop().marker).toBe(msix);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe("the Claude plugin", () => {
  const reupload = "You may need to upload the plugin again";

  async function windowsSetup(
    pluginLaunch = launch,
    pluginStore = store,
    args: string[] = [],
  ) {
    const roaming = path.join(home, "AppData", "Roaming");
    await fs.mkdir(path.join(roaming, "Claude"), { recursive: true });
    out = "";
    err = "";
    return runSetup(["--yes", ...args], {
      env: {
        APPDATA: roaming,
        LOCALAPPDATA: path.join(home, "AppData", "Local"),
        MEMOIR_HOME: pluginStore,
      },
      homeDir: home,
      platform: "win32",
      launch: pluginLaunch,
      runScript: async () => {},
      stdout: { write: (line) => (out += line) },
      stderr: { write: (line) => (err += line) },
    });
  }

  it("reports only changed contents, even after the previous download is deleted", async () => {
    const downloads = path.join(home, "Downloads");
    await fs.mkdir(downloads);
    const plugin = path.join(downloads, "memoir.plugin");
    const digestFile = path.join(
      home,
      "AppData",
      "Local",
      "Memoir",
      "claude-plugin.sha256",
    );
    const readDigest = () => fs.readFile(digestFile, "utf8");

    expect(await windowsSetup()).toBe(0);
    expect(out).toContain("Upload plugin");
    expect(out).not.toContain(reupload);
    const digest = await readDigest();
    expect(digest).toMatch(/^[a-f0-9]{64}\n$/u);
    const initial = await fs.readFile(plugin);

    expect(await windowsSetup()).toBe(0);
    expect(out).toContain("Claude plugin: already up to date");
    expect(out).not.toContain(reupload);
    await fs.unlink(plugin);
    expect(await windowsSetup()).toBe(0);
    expect(out).toContain("Claude plugin: written");
    expect(out).not.toContain(reupload);
    expect(await fs.readFile(plugin)).toEqual(initial);
    expect(await readDigest()).toBe(digest);

    await fs.unlink(plugin);
    await fs.rmdir(downloads);
    const movedLaunch = {
      command: path.join(home, "New node", "node.exe"),
      args: [path.join(home, "New Memoir", "dist", "cli", "main.js")],
    };
    expect(await windowsSetup(movedLaunch, store, ["--dry-run"])).toBe(0);
    expect(out).not.toContain(reupload);
    await expect(fs.access(path.join(home, "memoir.plugin"))).rejects.toThrow();
    expect(await readDigest()).toBe(digest);

    expect(await windowsSetup(movedLaunch)).toBe(0);
    expect(out.split(/\r?\n/u)).toContain(reupload);
    expect(await fs.readFile(path.join(home, "memoir.plugin"))).toEqual(
      await claudePluginBytes(movedLaunch, store),
    );
    const movedDigest = await readDigest();
    expect(movedDigest).not.toBe(digest);

    await fs.mkdir(downloads);
    expect(await windowsSetup(movedLaunch)).toBe(0);
    expect(out).not.toContain(reupload);
    expect(await readDigest()).toBe(movedDigest);

    const movedStore = path.join(root, "New store");
    expect(await windowsSetup(movedLaunch, movedStore)).toBe(0);
    expect(out.split(/\r?\n/u)).toContain(reupload);
    expect(await readDigest()).not.toBe(movedDigest);
    expect(await fs.readFile(plugin)).toEqual(
      await claudePluginBytes(movedLaunch, movedStore),
    );
  });

  it("detects a changed legacy archive when the digest has yet to be recorded", async () => {
    const file = path.join(home, "memoir.plugin");
    await fs.writeFile(
      file,
      await claudePluginBytes({ ...launch, args: ["/old/main.js"] }, store),
    );
    expect(await windowsSetup()).toBe(0);
    expect(out.split(/\r?\n/u)).toContain(reupload);
    expect(await windowsSetup()).toBe(0);
    expect(out).not.toContain(reupload);
  });

  it("keeps the previous digest when writing the replacement fails", async () => {
    expect(await windowsSetup()).toBe(0);
    const file = path.join(home, "memoir.plugin");
    await fs.unlink(file);
    await fs.mkdir(file);
    const movedLaunch = { ...launch, command: path.join(home, "node.exe") };
    expect(await windowsSetup(movedLaunch)).toBe(0);
    expect(out).toContain("Claude plugin: could not complete the save");
    expect(out).not.toContain(reupload);

    await fs.rmdir(file);
    expect(await windowsSetup(movedLaunch)).toBe(0);
    expect(out.split(/\r?\n/u)).toContain(reupload);
  });

  it("is written with this computer's paths and the skill, and is stable across runs", async () => {
    const { claudePluginFiles, zipStored } =
      await import("../../src/cli/claude-plugin.js");
    const launch = { command: "node", args: ["/x/main.js"] };
    const files = claudePluginFiles(launch, "/store", "skill text", "9.9.9");
    expect(files.map((f) => f.name)).toEqual([
      ".claude-plugin/plugin.json",
      ".mcp.json",
      "skills/memoir/SKILL.md",
    ]);
    expect(JSON.parse(files[1]!.data.toString())).toEqual({
      mcpServers: {
        memoir: {
          command: "node",
          args: ["/x/main.js"],
          env: {
            MEMOIR_CLIENT: "claude-desktop",
            MEMOIR_HOME: "/store",
            MEMOIR_LAUNCHER: "claude-plugin",
          },
        },
      },
    });
    const zip = zipStored(files);
    expect(zip.equals(zipStored(files))).toBe(true);
    // Every name and body is in the archive as written (stored, not compressed).
    for (const f of files) {
      expect(zip.includes(Buffer.from(f.name))).toBe(true);
      expect(zip.includes(f.data)).toBe(true);
    }
    expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
  });
});
