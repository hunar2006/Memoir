import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientTargets, hookFile } from "../../src/cli/setup.js";
import { runStatus } from "../../src/cli/status.js";

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-status-"));
  await fs.mkdir(path.join(home, "store"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("MEMOIR_HOME", path.join(home, "store"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

const hooksIn = async (dir: string) => {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "hooks.json"),
    '{"command":"memoir context --hook"}',
  );
};
const status = async () => {
  let out = "";
  expect(await runStatus([], (text) => (out += text))).toBe(0);
  return out;
};

it("finds the Codex session hook under CODEX_HOME", async () => {
  const codexHome = path.join(home, "elsewhere");
  await hooksIn(codexHome);
  vi.stubEnv("CODEX_HOME", codexHome);
  expect(await status()).toContain("Session start rules: on (codex)");
  vi.stubEnv("CODEX_HOME", undefined);
  expect(await status()).toContain("Session start rules: off");
});

it("finds the Claude Code session hook under CLAUDE_CONFIG_DIR", async () => {
  const dir = path.join(home, "my-claude");
  await fs.mkdir(dir);
  await fs.writeFile(
    path.join(dir, "settings.json"),
    '{"command":"memoir context --hook"}',
  );
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  expect(await status()).toContain("Session start rules: on (claude-code)");
});

it("treats an empty CODEX_HOME as not set", async () => {
  const codex = path.join(home, ".codex");
  await hooksIn(codex);
  vi.stubEnv("CODEX_HOME", "");
  expect(await status()).toContain("Session start rules: on (codex)");
  expect(hookFile("codex", home, { CODEX_HOME: "" })).toBe(
    path.join(codex, "hooks.json"),
  );
  expect(
    clientTargets(home, { CODEX_HOME: "" }, process.platform).find(
      (t) => t.id === "codex",
    )?.configFile,
  ).toBe(path.join(codex, "config.toml"));
});
