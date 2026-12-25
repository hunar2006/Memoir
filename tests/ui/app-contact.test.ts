import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudePluginFiles } from "../../src/cli/claude-plugin.js";
import { GITIGNORE_CONTENT } from "../../src/cli/init.js";
import { readContact, recordContact } from "../../src/store/contacts.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import { appStatus, toolsInfo, type ToolRow } from "../../src/ui/data.js";
import { writeFullAccessPermissions } from "../tools/helpers.js";

// D-125: last contact per app id, and the Apps status built from it.

let root: string;
let store: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-contact-"));
  store = path.join(root, "store");
  await fs.mkdir(store);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function call(
  client: string | undefined,
  options: { launcher?: string; input?: Record<string, unknown> } = {},
) {
  vi.stubEnv("MEMOIR_CLIENT", client);
  vi.stubEnv("MEMOIR_LAUNCHER", options.launcher);
  const context = new ToolContext(store);
  vi.spyOn(context, "read").mockResolvedValue({
    projects: [],
    items: [],
    nextCursor: null,
  });
  try {
    return await dispatchToolCall(
      context,
      "list_memories",
      options.input ?? { project: "garden", tags: ["zebrafish"] },
    );
  } finally {
    await context.close();
  }
}

const contactsDir = () => path.join(store, ".index", "contacts");
const noContacts = () => expect(fs.stat(contactsDir())).rejects.toThrow();

describe("recording contact", () => {
  beforeEach(() =>
    writeFullAccessPermissions(store, ["codex", "claude-desktop"]),
  );

  it("keeps only the time of an allowed tool call, never what was asked", async () => {
    const result = await call("codex");
    expect(result).not.toHaveProperty("isError");
    const contact = await readContact(store, "codex");
    expect(contact).toEqual({
      lastUsedAt: expect.any(String),
      pluginUsedAt: null,
    });
    const files = await fs.readdir(contactsDir());
    expect(files).toEqual([`codex.call.${Date.parse(contact!.lastUsedAt)}`]);
    expect(await fs.readFile(path.join(contactsDir(), files[0]!), "utf8")).toBe(
      "",
    );
  });

  it("does not count an empty answer given because nothing is readable", async () => {
    // Unlisted apps fall back to deny-all defaults: list and search succeed, empty.
    for (const [tool, input] of [
      ["list_memories", {}],
      ["search_memory", { query: "zebrafish" }],
      ["search_memory", { ids: ["01JF0000000000000000000000"] }],
    ] as const) {
      vi.stubEnv("MEMOIR_CLIENT", "antigravity");
      const context = new ToolContext(store);
      try {
        const result = await dispatchToolCall(context, tool, input);
        expect(result, JSON.stringify(result)).not.toHaveProperty("isError");
      } finally {
        await context.close();
      }
    }
    await noContacts();
  });

  it("does not count a refused call as contact", async () => {
    // Not in permissions.yaml, like an app waiting for Allow: the project is hidden.
    expect(await call("antigravity")).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "NOT_FOUND" } },
    });
    await noContacts();
  });

  it("does not count a call that fails before running", async () => {
    expect(await call("codex", { input: { forged: true } })).toMatchObject({
      isError: true,
    });
    await noContacts();
  });

  it("marks calls through the Claude plugin and keeps that mark", async () => {
    await call("claude-desktop", { launcher: "claude-plugin" });
    const viaPlugin = await readContact(store, "claude-desktop");
    expect(viaPlugin?.pluginUsedAt).toBe(viaPlugin?.lastUsedAt);
    await recordContact(
      store,
      "claude-desktop",
      false,
      new Date(Date.now() + 60_000),
    );
    const later = await readContact(store, "claude-desktop");
    expect(later?.pluginUsedAt).toBe(viaPlugin?.pluginUsedAt);
    expect(later?.lastUsedAt).not.toBe(viaPlugin?.lastUsedAt);
  });

  it("never moves either time back when servers write at once", async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s));
    // An older config server finishing late must not undo a newer plugin call.
    await Promise.all(
      [5, 9, 1, 7, 3, 9].flatMap((s) => [
        recordContact(store, "claude-desktop", true, at(s)),
        recordContact(store, "claude-desktop", false, at(s - 1)),
      ]),
    );
    await recordContact(store, "claude-desktop", false, at(2));
    expect(await readContact(store, "claude-desktop")).toEqual({
      lastUsedAt: at(9).toISOString(),
      pluginUsedAt: at(9).toISOString(),
    });
    // Older names are pruned, so the folder stays small.
    expect(await fs.readdir(contactsDir())).toEqual([
      `claude-desktop.plugin.${at(9).getTime()}`,
    ]);
  });

  it("keeps the contact when another server is deleting the same old file", async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 18, 10, 0, s));
    await recordContact(store, "codex", false, at(1));
    const rm = vi
      .spyOn(fs, "rm")
      .mockRejectedValueOnce(
        Object.assign(new Error("not permitted"), { code: "EPERM" }),
      );
    await recordContact(store, "codex", false, at(2));
    expect(rm).toHaveBeenCalledTimes(1);
    rm.mockRestore();
    expect((await readContact(store, "codex"))?.lastUsedAt).toBe(
      at(2).toISOString(),
    );
    // The next contact clears what was left.
    await recordContact(store, "codex", false, at(3));
    expect(await fs.readdir(contactsDir())).toEqual([
      `codex.call.${at(3).getTime()}`,
    ]);
  });

  it("stays out of Git for stores made before contacts existed", async () => {
    // The .gitignore of every earlier store, and of a fresh one.
    expect(GITIGNORE_CONTENT).toBe(".index/\n.write.lock\n");
    await fs.writeFile(path.join(store, ".gitignore"), GITIGNORE_CONTENT);
    execFileSync("git", ["init", "-q"], { cwd: store });
    await recordContact(store, "codex", false);
    const status = execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: store, encoding: "utf8" },
    );
    expect(await fs.readdir(contactsDir())).toHaveLength(1);
    expect(status).toContain("?? .gitignore");
    expect(status).not.toMatch(/index|contact/u);
  });

  it("records nothing for an unidentified app", async () => {
    await call(undefined);
    await call("user");
    await noContacts();
  });

  it("never creates a missing store", async () => {
    const gone = path.join(root, "gone");
    await expect(recordContact(gone, "codex", false)).rejects.toThrow();
    await expect(fs.stat(gone)).rejects.toThrow();
  });

  it("refuses an app id that is not a writer id", async () => {
    await expect(recordContact(store, "../x", false)).rejects.toThrow();
    expect(await readContact(store, "../x")).toBeNull();
  });

  it("puts the plugin marker in the generated plugin env", () => {
    const mcp = claudePluginFiles(
      { command: "node", args: ["memoir.js"] },
      store,
      null,
      "0.0.0",
    ).find((f) => f.name === ".mcp.json")!;
    expect(JSON.parse(mcp.data.toString("utf8")).mcpServers.memoir.env).toEqual(
      {
        MEMOIR_CLIENT: "claude-desktop",
        MEMOIR_HOME: store,
        MEMOIR_LAUNCHER: "claude-plugin",
      },
    );
  });
});

describe("app status", () => {
  const T = "2026-12-18T10:00:00.000Z";
  const row = (over: Partial<ToolRow>): Omit<ToolRow, "status"> => ({
    id: "codex",
    name: "Codex",
    installed: true,
    configFound: true,
    listed: true,
    lastUsedAt: null,
    pluginUsedAt: null,
    read: true,
    write: true,
    projects: ["*"],
    ...over,
  });

  it.each([
    ["connected after a call", {}, T, "connected"],
    ["not used yet before a call", {}, null, "not-used"],
    [
      "needs your OK while unlisted, even once used",
      { listed: false },
      T,
      "needs-ok",
    ],
    [
      "not on this computer even when listed and once used",
      { installed: false, configFound: false },
      T,
      "absent",
    ],
    [
      "finish setup when installed but not configured",
      { configFound: false, listed: false },
      null,
      "finish-setup",
    ],
    [
      "finish setup after disconnect, despite an old call",
      { configFound: false },
      T,
      "finish-setup",
    ],
    [
      "Claude Desktop: finish setup until a plugin call",
      { id: "claude-desktop" },
      T,
      "finish-setup",
    ],
  ] as const)("%s", (_name, over, lastUsedAt, expected) => {
    expect(appStatus(row({ ...over, lastUsedAt }))).toBe(expected);
  });

  it("Claude Desktop is connected after a call through the plugin", () => {
    expect(
      appStatus(row({ id: "claude-desktop", lastUsedAt: T, pluginUsedAt: T })),
    ).toBe("connected");
    expect(
      appStatus(
        row({
          id: "claude-desktop",
          configFound: false,
          lastUsedAt: T,
          pluginUsedAt: T,
        }),
      ),
    ).toBe("finish-setup");
  });
});

describe("toolsInfo", () => {
  it("reads markers and contact times from this computer", async () => {
    const home = path.join(root, "home");
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await fs.mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFullAccessPermissions(store, ["codex", "cursor", "claude-code"]);
    await fs.writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          memoir: { env: { MEMOIR_CLIENT: "claude-code", MEMOIR_HOME: store } },
        },
      }),
    );
    await recordContact(store, "claude-code", false);
    // Codex called, then was disconnected: its config no longer holds Memoir.
    await recordContact(store, "codex", false);
    const info = await toolsInfo(store, home, {}, "win32");
    const by = Object.fromEntries(info.rows.map((r) => [r.id, r]));
    expect(by["claude-code"]).toMatchObject({
      installed: true,
      configFound: true,
      status: "connected",
      lastUsedAt: expect.any(String),
    });
    expect(by.codex).toMatchObject({
      installed: true,
      configFound: false,
      lastUsedAt: expect.any(String),
      status: "finish-setup",
    });
    // Listed in permissions.yaml but its folder is missing.
    expect(by.cursor).toMatchObject({
      installed: false,
      listed: true,
      status: "absent",
    });
  });
});
