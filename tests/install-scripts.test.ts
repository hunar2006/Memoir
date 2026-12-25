import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Runs a copy of the real installer against a local server and a fake npm, so nothing is
// downloaded or installed: the copy only swaps the release URL, as the release workflow
// swaps the version.
const windows = process.platform === "win32";
const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const installers = [
  ...(windows ? ["install.ps1"] : []),
  ...(hasSh ? ["install.sh"] : []),
];
const tgz = Buffer.from("pretend package bytes");
const hash = createHash("sha256").update(tgz).digest("hex");

let dir: string;
let server: http.Server;
let sums: string;
let version: string;

beforeEach(async () => {
  version = "9.9.9";
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-installer-"));
  server = http.createServer((req, res) => {
    if (req.url === `/v${version}/SHA256SUMS`) res.end(sums);
    else if (req.url === `/v${version}/memoir.tgz`) res.end(tgz);
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(dir, { recursive: true, force: true });
});

async function runInstaller(
  name: string,
): Promise<{ ok: boolean; log: string; stderr: string }> {
  const ps1 = name.endsWith(".ps1");
  const script = path.resolve("scripts", name);
  const port = (server.address() as AddressInfo).port;
  const copy = path.join(dir, name);
  const text = (await fs.readFile(script, "utf8"))
    .replace("__MEMOIR_VERSION__", version)
    .replaceAll(
      "https://github.com/hunar2006/Memoir/releases/download/",
      `http://127.0.0.1:${port}/`,
    )
    .replaceAll(
      "https://github.com/hunar2006/Memoir/releases/latest/download",
      `http://127.0.0.1:${port}/latest`,
    );
  expect(text).not.toContain("github.com/hunar2006");
  await fs.writeFile(copy, text);
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  const log = path.join(dir, "calls.log");
  if (ps1) {
    await fs.writeFile(
      path.join(bin, "npm.cmd"),
      `@echo off\r\necho npm %*>>"${log}"\r\nif "%1"=="prefix" echo ${bin}\r\nexit /b 0\r\n`,
    );
    await fs.writeFile(
      path.join(bin, "memoir.cmd"),
      `@echo off\r\necho memoir %*>>"${log}"\r\n`,
    );
    // npm writes these beside memoir.cmd.
    for (const shim of ["memoir.ps1", "other.ps1"])
      await fs.writeFile(path.join(bin, shim), "");
  } else {
    for (const tool of ["npm", "memoir"])
      await fs.writeFile(
        path.join(bin, tool),
        `#!/bin/sh\necho ${tool} "$@" >> '${log}'\n[ "$1" = prefix ] && echo '${dir}'\nexit 0\n`,
        { mode: 0o755 },
      );
  }
  const env = { ...process.env };
  const pathKey =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ""}`;
  const [cmd, args] = ps1
    ? [
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", copy, "-Yes"],
      ]
    : ["sh", [copy, "--yes"]];
  let ok = true;
  let stderr = "";
  try {
    await promisify(execFile)(cmd, args, { env, timeout: 60_000 });
  } catch (error) {
    ok = false;
    stderr = String((error as { stderr?: unknown }).stderr ?? error);
  }
  return { ok, stderr, log: await fs.readFile(log, "utf8").catch(() => "") };
}

describe.each(installers)("%s", (name) => {
  it.each(["9.9.9", "9.9.9-rc.1"])(
    "installs the verified package from v%s",
    async (tag) => {
      version = tag;
      sums = `${"0".repeat(64)}  install.sh\n${hash}  memoir.tgz\n`;
      const { ok, log, stderr } = await runInstaller(name);
      expect(stderr).toBe("");
      expect(ok).toBe(true);
      expect(log).toMatch(/npm install -g .*memoir\.tgz/u);
      expect(log).toMatch(/memoir setup --yes/u);
      if (name === "install.ps1") {
        const left = await fs.readdir(path.join(dir, "bin"));
        expect(left).not.toContain("memoir.ps1");
        expect(left).toEqual(
          expect.arrayContaining(["memoir.cmd", "other.ps1"]),
        );
      }
    },
    90_000,
  );

  it.each([
    [
      "does not match",
      `${"a".repeat(64)}  memoir.tgz\n`,
      /does not match the release checksum/u,
    ],
    [
      "has no entry in",
      `${hash}  memoir-9.9.9.tgz\n`,
      /no single entry for memoir\.tgz/u,
    ],
  ])(
    "installs nothing when memoir.tgz %s SHA256SUMS",
    async (_what, body, reason) => {
      sums = body;
      const { ok, log, stderr } = await runInstaller(name);
      expect(ok).toBe(false);
      expect(stderr.replace(/\s+/gu, " ")).toMatch(reason);
      expect(log).not.toMatch(/install|setup/u);
    },
    90_000,
  );
});
