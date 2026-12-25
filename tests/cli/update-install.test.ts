import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const { spawnSync } = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawnSync,
}));
vi.mock("../../src/update.js", async (original) => ({
  ...(await original<object>()),
  checkForUpdate: async () => ({
    current: "0.0.1",
    latest: "0.0.2",
    available: true,
  }),
  downloadVerifiedPackage: async (_version: string, dir: string) =>
    path.join(dir, "memoir.tgz"),
}));

import { runUpdateCommand } from "../../src/cli/update.js";

const argv1 = process.argv[1]!;
let root: string;
afterEach(async () => {
  process.argv[1] = argv1;
  spawnSync.mockReset();
  await fs.rm(root, { recursive: true, force: true });
});

it("runs npm from the download folder, not the folder the user is in", async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "memoir-update-install-")),
  );
  const entry = path.join(root, "node_modules", "memoir", "main.js");
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, "");
  process.argv[1] = entry;
  spawnSync.mockReturnValue({ status: 0 });
  const sink = { write: () => true } as unknown as NodeJS.WritableStream;

  expect(await runUpdateCommand([], sink, sink)).toBe(0);

  const [command, args, options] = spawnSync.mock.calls[0] as [
    string,
    string[],
    { cwd: string },
  ];
  expect(command).toMatch(/^npm(\.cmd)?$/u);
  expect(args[2]!.replaceAll('"', "")).toBe(
    path.join(options.cwd, "memoir.tgz"),
  );
  expect(path.basename(options.cwd)).toMatch(/^memoir-update-/u);
});

/** A global npm prefix holding these files, and an update run from inside it. */
async function updateWithPrefix(files: string[]): Promise<number> {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "memoir-update-install-")),
  );
  const entry = path.join(root, "node_modules", "memoir", "main.js");
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, "");
  process.argv[1] = entry;
  for (const file of files) await fs.writeFile(path.join(root, file), "");
  spawnSync.mockImplementation((_command: string, args: string[]) => ({
    status: 0,
    stdout: args[0] === "prefix" ? `${root}\n` : undefined,
  }));
  const sink = { write: () => true } as unknown as NodeJS.WritableStream;
  return runUpdateCommand([], sink, sink);
}

const onWindows = it.runIf(process.platform === "win32");

onWindows("removes only npm's memoir.ps1 after installing", async () => {
  expect(
    await updateWithPrefix(["memoir", "memoir.cmd", "memoir.ps1", "a.ps1"]),
  ).toBe(0);
  expect((await fs.readdir(root)).sort()).toEqual([
    "a.ps1",
    "memoir",
    "memoir.cmd",
    "node_modules",
  ]);
  // Asked from the download folder, like the install.
  const [install, prefix] = spawnSync.mock.calls as [
    string,
    string[],
    { cwd: string },
  ][];
  expect(prefix![1]).toEqual(["prefix", "-g"]);
  expect(prefix![2].cwd).toBe(install![2].cwd);
});

onWindows("keeps memoir.ps1 when there is no memoir.cmd", async () => {
  expect(await updateWithPrefix(["memoir.ps1"])).toBe(0);
  expect(await fs.readdir(root)).toContain("memoir.ps1");
});

onWindows("still updates when memoir.ps1 cannot be removed", async () => {
  const rm = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("EPERM"));
  try {
    expect(await updateWithPrefix(["memoir.cmd", "memoir.ps1"])).toBe(0);
    expect(rm.mock.calls[0]![0]).toBe(path.join(root, "memoir.ps1"));
  } finally {
    rm.mockRestore();
  }
});
