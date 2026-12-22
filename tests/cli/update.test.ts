import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installedByNpm } from "../../src/cli/update.js";

let root: string;
beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "memoir-update-cli-")),
  );
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

async function entryIn(...folders: string[]): Promise<string> {
  const dir = path.join(root, ...folders, "dist", "cli");
  await fs.mkdir(dir, { recursive: true });
  const entry = path.join(dir, "main.js");
  await fs.writeFile(entry, "");
  return entry;
}

it("accepts the package path that memoir.cmd and the app icons run", async () => {
  const entry = await entryIn("node_modules", "@hunar2006", "memoir");
  expect(installedByNpm(entry)).toBe(true);
});

// Creating a file link on Windows needs a privilege, and npm uses memoir.cmd there.
it.skipIf(process.platform === "win32")(
  "accepts npm's bin link, which is what macOS and Linux run",
  async () => {
    const entry = await entryIn("lib", "node_modules", "@hunar2006", "memoir");
    const link = path.join(root, "bin", "memoir");
    await fs.mkdir(path.dirname(link));
    await fs.symlink(path.relative(path.dirname(link), entry), link);
    expect(installedByNpm(link)).toBe(true);
  },
);

it("refuses a source checkout, also when npm link points at it", async () => {
  const entry = await entryIn("checkout");
  expect(installedByNpm(entry)).toBe(false);
  const scope = path.join(root, "node_modules", "@hunar2006");
  await fs.mkdir(scope, { recursive: true });
  await fs.symlink(
    path.join(root, "checkout"),
    path.join(scope, "memoir"),
    "junction",
  );
  expect(
    installedByNpm(path.join(scope, "memoir", "dist", "cli", "main.js")),
  ).toBe(false);
});

it("refuses a missing entry", () => {
  expect(installedByNpm(path.join(root, "node_modules", "gone.js"))).toBe(
    false,
  );
});
