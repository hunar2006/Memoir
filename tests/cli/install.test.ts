import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const windows = process.platform === "win32";
const source = fileURLToPath(
  new URL(
    windows ? "../../scripts/install.ps1" : "../../scripts/install.sh",
    import.meta.url,
  ),
);
let root: string;
let bin: string;
let installer: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-installer-"));
  bin = path.join(root, "bin");
  await fs.mkdir(bin);
  // Stub only the network calls. The consent tests still verify the local bytes.
  installer = path.join(root, path.basename(source));
  const digest = createHash("sha256").update("fixture").digest("hex");
  await fs.writeFile(path.join(root, "memoir.tgz"), "fixture");
  await fs.writeFile(path.join(root, "SHA256SUMS"), `${digest}  memoir.tgz\n`);
  const offline = (await fs.readFile(source, "utf8"))
    // Windows PowerShell launched by pwsh can lack the file hash cmdlet.
    .replace(
      "param([switch]$Yes)",
      () =>
        "param([switch]$Yes)\nfunction Get-FileHash { throw 'Get-FileHash unavailable' }",
    )
    .replaceAll(
      /Invoke-WebRequest .*?"\$base\/([^"]+)" -OutFile/g,
      'Copy-Item -LiteralPath "$env:MEMOIR_TEST_PREFIX/$1" -Destination',
    )
    .replaceAll(
      /curl -fsSL -o "([^"]+)" "\$base\/([^"]+)"/g,
      'cp "$MEMOIR_TEST_PREFIX/$2" "$1"',
    );
  expect(offline).not.toMatch(/^(?:\s*Invoke-WebRequest|\s*curl )/mu);
  await fs.writeFile(installer, offline);
  if (windows) {
    await fs.writeFile(
      path.join(bin, "npm.cmd"),
      '@echo off\r\nif "%1"=="prefix" echo %MEMOIR_TEST_PREFIX%\r\nexit /b 0\r\n',
    );
    await fs.writeFile(
      path.join(root, "memoir.cmd"),
      "@echo off\r\necho Setup called: %*\r\n",
    );
  } else {
    await fs.writeFile(
      path.join(bin, "npm"),
      '#!/bin/sh\nif [ "$1" = prefix ]; then printf "%s\\n" "$MEMOIR_TEST_PREFIX"; fi\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(bin, "memoir"),
      '#!/bin/sh\nprintf "Setup called: %s\\n" "$*"\n',
      { mode: 0o755 },
    );
  }
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function install(yes: boolean, piped = false) {
  const env = {
    ...process.env,
    MEMOIR_TEST_PREFIX: root,
    MEMOIR_TEST_INSTALLER: installer,
  };
  const pathKey =
    Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const installEnv = {
    ...env,
    [pathKey]: [bin, path.dirname(process.execPath), process.env[pathKey]].join(
      path.delimiter,
    ),
  };
  const args = windows
    ? [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        ...(piped
          ? [
              "-Command",
              "Get-Content -Raw -LiteralPath $env:MEMOIR_TEST_INSTALLER | Invoke-Expression",
            ]
          : ["-File", installer, ...(yes ? ["-Yes"] : [])]),
      ]
    : piped
      ? []
      : [installer, ...(yes ? ["--yes"] : [])];
  return spawnSync(windows ? "powershell.exe" : "sh", args, {
    env: installEnv,
    encoding: "utf8",
    input: piped && !windows ? await fs.readFile(installer, "utf8") : "\n",
    timeout: 15_000,
    windowsHide: true,
  });
}

it.each([false, true])(
  "installs without granting app access when redirected (script piped: %s)",
  async (piped) => {
    const result = await install(false, piped);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "Memoir installed. Run memoir setup in a terminal",
    );
    expect(result.stdout).not.toContain("Setup called");
  },
);

it("forwards setup --yes only when explicitly requested", async () => {
  const result = await install(true);
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Setup called: setup --yes");
});
