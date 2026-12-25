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
