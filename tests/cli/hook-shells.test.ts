import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  editSessionHook,
  hookFile,
  type HookClient,
} from "../../src/cli/setup.js";
import { POWERSHELL, system32 } from "../../src/system32.js";

// The hook setup writes must run in the shell each app uses on Windows.

let home: string;
let main: string;
const store = "C:\\it's a store & more\\é";
// Every character a Windows folder name allows that some shell treats as special.
const awkward =
  "\\\\server\\$(echo RAN)\\$USER`n\\`echo RAN`\\%USERNAME%\\a;b,(c) [d]{e} !^#~=+@\\\u2018x\u2019 \u201cy\u201d";

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "memoir hook's & é-"));
  main = path.join(home, "main.js");
  await fs.writeFile(
    main,
    `let input = ""; process.stdin.on("data", (d) => (input += d)).on("end", () =>
      console.log(JSON.stringify({ args: process.argv.slice(2), input: input.trim() })));`,
  );
});
afterEach(() => fs.rm(home, { recursive: true, force: true }));

const edit = (
  client: HookClient,
  change: "install" | "remove",
  platform: NodeJS.Platform = "win32",
  storePath = store,
) =>
  editSessionHook(
    hookFile(client, home, {}),
    client,
    { command: process.execPath, args: [main] },
    storePath,
    false,
    change,
    platform,
  );

async function command(client: HookClient): Promise<string> {
  const text = await fs.readFile(hookFile(client, home, {}), "utf8");
  const found = /"command": ("(?:[^"\\]|\\.)*--hook(?:[^"\\]|\\.)*")/u.exec(
    text,
  );
  return JSON.parse(found![1]!) as string;
}

const input = '{"source":"startup"}';
const powershell = (line: string) =>
  spawnSync(system32(POWERSHELL), ["-NoProfile", "-Command", line], { input });
// How Codex starts it: cmd.exe /C "<command>".
const cmd = (line: string) =>
  spawnSync(system32("cmd.exe"), ["/C", `"${line}"`], {
    input,
    windowsVerbatimArguments: true,
  });
const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = (line: string) => spawnSync(gitBash, ["-c", line], { input });

describe.runIf(process.platform === "win32")("hook commands on Windows", () => {
  it.each([
    ["claude-code", "PowerShell", powershell],
    ["claude-code", "Git Bash", bash],
    ["cursor", "PowerShell", powershell],
    ["cursor", "cmd", cmd],
    ["codex", "cmd", cmd],
  ] as const)(
    "%s's hook runs in %s",
    async (client, shell, run) => {
      if (shell === "Git Bash" && !existsSync(gitBash)) return;
      expect((await edit(client, "install")).outcome).toBe("added");
      const result = run(await command(client));
      expect(result.stderr.toString()).toBe("");
      expect(JSON.parse(result.stdout.toString())).toEqual({
        args: ["context", "--hook", "--home", store, "--client", client],
        input,
      });
    },
    30_000,
  );

  it.each([
    ["claude-code", "PowerShell", powershell],
    ["claude-code", "Git Bash", bash],
    ["cursor", "PowerShell", powershell],
    ["cursor", "cmd", cmd],
  ] as const)(
    "%s's hook passes shell characters in a path through %s unchanged",
    async (client, shell, run) => {
      if (shell === "Git Bash" && !existsSync(gitBash)) return;
      await edit(client, "install", "win32", awkward);
      const result = run(await command(client));
      expect(result.stderr.toString()).toBe("");
      expect(
        (JSON.parse(result.stdout.toString()) as { args: string[] }).args[3],
      ).toBe(awkward);
      expect((await edit(client, "remove")).outcome).toBe("updated");
    },
    30_000,
  );
});

describe.runIf(process.platform === "win32")("PowerShell's own rules", () => {
  const install = async (program: string, storePath: string) => {
    await editSessionHook(
      hookFile("cursor", home, {}),
      "cursor",
      { command: program, args: [main] },
      storePath,
      false,
      "install",
      "win32",
    );
    return JSON.parse(
      powershell(await command("cursor")).stdout.toString(),
    ) as { args: string[]; program: string };
  };

  it("starts the program in a folder with brackets or backticks, not one they match", async () => {
    await fs.writeFile(
      main,
      "console.log(JSON.stringify({ args: process.argv.slice(2), program: process.execPath }));",
    );
    const programs = ["a[1]", "a1", "b[c", "`d[e]", "f``g", "f`g"].map((dir) =>
      path.join(home, dir, "node.exe"),
    );
    for (const program of programs) {
      await fs.mkdir(path.dirname(program));
      await fs.copyFile(process.execPath, program);
    }
    for (const program of programs)
      expect((await install(program, store)).program).toBe(program);
  }, 60_000);

  it("keeps the arguments apart after a share's trailing backslash", async () => {
    const share = "\\\\srv\\my share\\";
    expect((await install(process.execPath, share)).args).toEqual([
      "context",
      "--hook",
      "--home",
      share,
      "--client",
      "cursor",
    ]);
  }, 30_000);

  it("leaves a hook the user edited alone", async () => {
    await edit("cursor", "install");
    const file = hookFile("cursor", home, {});
    const text = await fs.readFile(file, "utf8");
    for (const edited of [
      text.replace('-Command \\"&', '-Command \\"echo mine; &'),
      text.replace('"command": "', '"command": "echo mine; '),
    ]) {
      expect(edited).not.toBe(text);
      await fs.writeFile(file, edited);
      expect((await edit("cursor", "remove")).outcome).toBe("unchanged");
      expect(await fs.readFile(file, "utf8")).toBe(edited);
    }
  });
});

it
  .skipIf(process.platform === "win32")
  .each(["claude-code", "cursor", "codex"] as const)(
  "%s's hook treats shell characters in a path as text",
  async (client) => {
    const odd = `/tmp/$(echo RAN)/$HOME/\`echo RAN\`/it's "x"/a\\\\b\\$c\\`;
    await edit(client, "install", process.platform, odd);
    const result = spawnSync("sh", ["-c", await command(client)], { input });
    expect(result.stderr.toString()).toBe("");
    expect(
      (JSON.parse(result.stdout.toString()) as { args: string[] }).args[3],
    ).toBe(odd);
    expect((await edit(client, "remove", process.platform)).outcome).toBe(
      "updated",
    );
  },
);

it.each(["claude-code", "cursor", "codex"] as const)(
  "replaces and removes %s's hook in the older form",
  async (client) => {
    await edit(client, "install", "linux");
    const older = await command(client);
    expect(older).toMatch(/^"/u);

    await edit(client, "install");
    const text = await fs.readFile(hookFile(client, home, {}), "utf8");
    expect(text.match(/--hook/gu)).toHaveLength(1);
    expect((await edit(client, "install")).outcome).toBe("unchanged");

    expect((await edit(client, "remove")).outcome).toBe("updated");
    expect(await fs.readFile(hookFile(client, home, {}), "utf8")).not.toContain(
      "--hook",
    );
  },
);
