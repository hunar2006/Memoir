import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDisconnect } from "../../src/cli/disconnect.js";
import { runSetup, setupChoicePath } from "../../src/cli/setup.js";

let home: string;
let output: string;
const launch = {
  command: "C:\\Program Files\\nodejs\\node.exe",
  args: ["C:\\Tools\\Memoir\\dist\\cli\\main.js"],
};
const options = () => ({
  homeDir: home,
  cwd: home,
  env: { MEMOIR_HOME: path.join(home, "store") },
  platform: "win32" as const,
  launch,
  runScript: async () => {},
  stdout: { write: (value: string) => (output += value) },
  stderr: { write: (value: string) => (output += value) },
});
const setup = (...args: string[]) =>
  runSetup(["--yes", "--no-skill", ...args], options());
const disconnect = () => runDisconnect(["--keep-shortcuts"], options());

async function put(relative: string, content: string | Buffer) {
  const file = path.join(home, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

async function expectUntouched(file: string, original: string | Buffer) {
  expect(await fs.readFile(file)).toEqual(Buffer.from(original));
  await expect(fs.stat(`${file}.memoir-backup`)).rejects.toMatchObject({
    code: "ENOENT",
  });
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-config-"));
  output = "";
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe("setup and disconnect config preservation", () => {
  it.each([
    '{"projects":{"synthetic":{"x":1,"\\u0078":2}}}',
    '{"projects":{"synthetic":{"count":9007199254740993}}}',
    '{"projects":{"synthetic":{"count":1e9999}}}',
    '{"projects":{"synthetic":{"count":-0}}}',
    '{ // keep this comment\n"projects":{}}',
    '{"mcpServers":null}',
    Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]),
  ])(
    "leaves ambiguous Claude Code config bytes and backup alone (%s)",
    async (data) => {
      await fs.mkdir(path.join(home, ".claude"));
      const file = await put(".claude.json", data);

      expect(await setup("--no-session-start")).toBe(1);
      await expectUntouched(file, data);
      expect(output).toMatch(/Claude Code: skipped.*add.*manually/iu);
      expect(output).toContain('"type": "stdio"');
    },
  );

  it("keeps unknown settings in Memoir's existing JSON server entry", async () => {
    await fs.mkdir(path.join(home, ".claude"));
    const file = await put(
      ".claude.json",
      '{"mcpServers":{"memoir":{"command":"old","timeout":25,"env":{"EXTRA":"value"}}}}',
    );
    expect(await setup("--no-session-start")).toBe(0);
    const updated = await fs.readFile(file, "utf8");
    expect(JSON.parse(updated).mcpServers.memoir).toMatchObject({
      command: launch.command,
      timeout: 25,
      env: { MEMOIR_CLIENT: "claude-code", EXTRA: "value" },
    });

    expect(await disconnect()).toBe(1);
    expect(await fs.readFile(file, "utf8")).toBe(updated);
    expect(output).toMatch(/Claude Code: skipped.*remove.*manually/iu);
  });

  it("preserves duplicates during disconnect even when a Memoir server is present", async () => {
    const data =
      '{"mcpServers":{"memoir":{"command":"node"}},"projects":1,"projects":2}';
    const file = await put(".claude.json", data);
    expect(await disconnect()).toBe(1);
    await expectUntouched(file, data);
  });

  it("remembers the session choice without dropping other setup preferences", async () => {
    await fs.mkdir(path.join(home, ".claude"));
    const file = setupChoicePath(options().env, home, "win32");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      '{"anotherPreference":"keep","sessionStart":true}',
    );
    expect(await setup("--no-session-start")).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      anotherPreference: "keep",
      sessionStart: false,
    });

    const duplicate = '{"sessionStart":true,"sessionStart":false}';
    await fs.writeFile(file, duplicate);
    expect(await setup("--no-session-start")).toBe(0);
    await expectUntouched(file, duplicate);
    expect(output).toContain("Session start preference was kept untouched");
  });

  it.each([
    [
      ".claude/settings.json",
      '{"hooks":{"SessionStart":[],"SessionStart":[]}}',
    ],
    [".codex/hooks.json", '{"hooks":{"SessionStart":{"custom":true}}}'],
    [".cursor/hooks.json", '{"version":2,"hooks":{"sessionStart":[]}}'],
  ])("skips ambiguous hook settings in %s", async (relative, data) => {
    const file = await put(relative, data);
    expect(await setup("--hooks")).toBe(1);
    await expectUntouched(file, data);
    expect(output).toMatch(/Session hook .*: skipped.*add.*manually/iu);
  });

  it("keeps a custom hook mentioning context --hook and refuses to discard a mixed hook group", async () => {
    const custom = 'echo "context" "--hook"';
    const file = await put(
      ".claude/settings.json",
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: custom }] }],
        },
      }),
    );
    expect(await setup("--hooks")).toBe(0);
    const config = JSON.parse(await fs.readFile(file, "utf8"));
    expect(config.hooks.SessionStart[0].hooks[0].command).toBe(custom);
    expect(config.hooks.SessionStart).toHaveLength(2);
    config.hooks.SessionStart[1].hooks.push({
      type: "command",
      command: "echo keep",
    });
    const mixed = JSON.stringify(config);
    await fs.writeFile(file, mixed);

    expect(await disconnect()).toBe(1);
    expect(await fs.readFile(file, "utf8")).toBe(mixed);
    expect(output).toMatch(/Session hook .*: skipped.*remove.*manually/iu);
  });

  it.each([
    '[mcp_servers.memoir]\ncommand = "one"\ncommand = "two"\n',
    '[mcp_servers.memoir]\ncommand = "node" # keep this note\n',
    '[mcp_servers.memoir]\ncommand = "node"\ntimeout = 30\n',
    '[mcp_servers]\nmemoir = { command = "one", "command" = "two" }\n',
    '"mcp_servers" = { memoir = { command = "node" } }\n',
    'notes = """\n[mcp_servers.memoir]\ncommand = "not a table"\n"""\n',
    '[mcp_servers.other]\nargs = [\n  "foo",\n',
  ])(
    "skips Codex config when target boundaries or values are ambiguous (%s)",
    async (data) => {
      const file = await put(".codex/config.toml", data);
      expect(await setup("--no-session-start")).toBe(1);
      await expectUntouched(file, data);
      expect(output).toMatch(/Codex .*: skipped.*add.*manually/iu);
      expect(await disconnect()).toBe(1);
      await expectUntouched(file, data);
    },
  );

  it("keeps unrelated TOML bytes and comments with Windows line endings", async () => {
    const data =
      '# keep these bytes\r\nmodel = "x"  \r\n\r\n[mcp_servers.other]\r\ncommand = "y"\r\n';
    const file = await put(".codex/config.toml", data);
    expect(await setup("--no-session-start")).toBe(0);
    const next = await fs.readFile(file, "utf8");
    expect(next.startsWith(data)).toBe(true);
    expect(next).toContain("[mcp_servers.memoir]\r\n");
    expect(next.replace(/\r\n/gu, "")).not.toContain("\n");
    expect(await disconnect()).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe(data);
  });
});
