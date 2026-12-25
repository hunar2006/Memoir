import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runSetup } from "../../src/cli/setup.js";
import { runPowerShell, shortcutScript } from "../../src/cli/shortcut.js";

let home: string;
let store: string;
const launch = { command: "C:\\node\\node.exe", args: ["C:\\o'neil\\main.js"] };

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-lnk-"));
  store = path.join(home, "MemoirStore");
  await fs.mkdir(path.join(home, ".cursor"));
  await fs.mkdir(path.join(home, "Desktop"));
});
afterEach(() => fs.rm(home, { recursive: true, force: true }));

const setup = (args: string[], scripts: string[]) => {
  let out = "";
  return runSetup(["--yes", ...args], {
    env: { MEMOIR_HOME: store, APPDATA: path.join(home, "AppData") },
    homeDir: home,
    platform: "win32",
    launch,
    runScript: async (s) => void scripts.push(s),
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: () => true },
  }).then(() => out);
};

it("setup adds a Start menu and desktop icon that opens memoir ui on the setup store", async () => {
  const scripts: string[] = [];
  expect(await setup(["--dry-run"], scripts)).toContain(
    "Memoir icon: would add",
  );
  expect(scripts).toEqual([]);
  expect(await setup([], scripts)).toContain("Memoir icon: added");
  const script = scripts[0]!;
  expect(script).toContain(
    path.join(
      home,
      "AppData",
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Memoir.lnk",
    ),
  );
  expect(script).toContain(path.join(home, "Desktop", "Memoir.lnk"));
  expect(script).toContain(store);
  expect(script).toContain("o''''neil"); // quoted twice: inside the command, then as the Arguments string
  expect(script).toContain("-WindowStyle Hidden");
});

it.runIf(process.platform === "win32")(
  "writes a real shortcut on Windows",
  async () => {
    const lnk = path.join(home, "Memoir.lnk");
    await runPowerShell(shortcutScript(launch, store, [lnk]));
    expect((await fs.stat(lnk)).size).toBeGreaterThan(0);
    const { execFileSync } = await import("node:child_process");
    const saved = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}').Arguments`,
      ],
      { encoding: "utf8" },
    );
    expect(saved).toContain(
      "& 'C:\\node\\node.exe' 'C:\\o''neil\\main.js' 'ui'",
    );
  },
  30_000,
);

it.runIf(process.platform === "win32")(
  "makes a missing Start menu folder, and fails when a shortcut can't be saved",
  async () => {
    const desktop = path.join(home, "Desktop", "Memoir.lnk");
    const menu = path.join(home, "Start Menu", "Programs", "Memoir.lnk");
    await runPowerShell(shortcutScript(launch, store, [menu, desktop]));
    expect((await fs.stat(menu)).size).toBeGreaterThan(0);

    const blocked = path.join(home, "Blocked", "Memoir.lnk");
    await fs.mkdir(blocked, { recursive: true });
    await expect(
      runPowerShell(shortcutScript(launch, store, [blocked, desktop])),
    ).rejects.toThrow();
    // Running setup again edits the icon that is there.
    await runPowerShell(shortcutScript(launch, store, [menu, desktop]));
    expect((await fs.stat(menu)).size).toBeGreaterThan(0);
  },
  30_000,
);

it.runIf(process.platform === "win32")(
  "saves a shortcut that runs exactly, whatever characters are in the paths",
  async () => {
    const odd = path.join(home, "中 日本 é ’ ' & $x `n 100%");
    const oddStore = path.join(odd, "store");
    const main = path.join(odd, "install", "main.js");
    const icon = path.join(odd, "install", "memoir.ico");
    const lnk = path.join(odd, "Desktop", "Memoir.lnk");
    const program = path.join(home, "a[1]``b", "node.exe");
    await fs.mkdir(path.dirname(main), { recursive: true });
    await fs.mkdir(path.dirname(program));
    await fs.copyFile(process.execPath, program);
    await fs.writeFile(
      main,
      `require("node:fs").writeFileSync(require("node:path").join(__dirname, "out.json"), JSON.stringify([process.execPath, process.argv.slice(1), process.env.MEMOIR_HOME]));`,
    );
    await runPowerShell(
      shortcutScript({ command: program, args: [main] }, oddStore, [lnk], icon),
    );

    // Read it back, then open the shortcut itself, as a double click would.
    const { execFileSync } = await import("node:child_process");
    const saved = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        [
          "$ErrorActionPreference = 'Stop'",
          "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
          "$dir = (New-Object -ComObject Shell.Application).NameSpace([IO.Path]::GetDirectoryName($env:LNK))",
          "$icon = ''",
          "[void]$dir.ParseName('Memoir.lnk').GetLink.GetIconLocation([ref]$icon)",
          "$icon",
          "Start-Process -FilePath $env:LNK -Wait",
        ].join("; "),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          LNK: lnk,
          HOME: home,
          USERPROFILE: home,
          APPDATA: home,
          LOCALAPPDATA: home,
        },
      },
    );
    expect(saved.trim()).toBe(icon);
    const ran = await fs.readFile(
      path.join(path.dirname(main), "out.json"),
      "utf8",
    );
    expect(JSON.parse(ran)).toEqual([program, [main, "ui"], oddStore]);
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "the Mac app runs memoir ui on the setup store, quoting paths with spaces and quotes",
  async () => {
    const { launcherFiles } = await import("../../src/cli/shortcut.js");
    const files = launcherFiles(
      { command: "/usr/local/bin/node", args: ["/opt/it's here/main.js"] },
      "/Users/h/My Store",
      "/Users/h",
      "darwin",
    );
    const script = files.find((f) => f.path.endsWith("MacOS/Memoir"))!;
    expect(script.mode).toBe(0o755);
    expect(script.content).toBe(
      "#!/bin/sh\nMEMOIR_HOME='/Users/h/My Store' exec '/usr/local/bin/node' '/opt/it'\\''s here/main.js' 'ui'\n",
    );
    expect(
      files.some((f) => f.content.includes("io.github.hunar2006.memoir")),
    ).toBe(true);
  },
);
