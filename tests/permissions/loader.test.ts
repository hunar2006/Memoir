import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PERMISSIONS_FILE_BYTES,
  PERMISSIONS_FAILURE_CODES,
  PermissionsLoader,
  canReadProject,
  canWriteProject,
  parsePermissions,
  permissionsFilePath,
  resolveClientPermission,
} from "../../src/permissions/index.js";
import { writeSyntheticPermissions } from "../tools/helpers.js";

let store: string;

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-perm-loader-"));
});

afterEach(async () => {
  await fs.rm(store, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
});

function windowsFileAcl(targetPath: string) {
  const system32 = path.join(process.env.SystemRoot!, "System32");
  const account = execFileSync(
    path.join(system32, "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", windowsHide: true },
  );
  const sid = account.match(/S-1-(?:\d+-)*\d+/)?.[0];
  expect(sid).toBeDefined();
  return (action: string, rights = "") =>
    execFileSync(
      path.join(system32, "icacls.exe"),
      [targetPath, action, `*${sid}${rights}`],
      { windowsHide: true },
    );
}

describe("PermissionsLoader", () => {
  it("caches parsed policy when file mtime matches and reloads when file changes", async () => {
    const filePath = await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: false, projects: ["alpha"] },
      },
    });
    const logs: string[] = [];
    const parseSpy = vi.fn(parsePermissions);
    const loader = new PermissionsLoader(store, {
      logger: (line) => logs.push(line),
      parse: parseSpy,
    });

    const first = await loader.load();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.fromCache).toBe(false);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    const second = await loader.load();
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.fromCache).toBe(true);
    expect(second.policy).toBe(first.policy);
    expect(parseSpy).toHaveBeenCalledTimes(1);

    await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: true, projects: ["alpha", "beta"] },
      },
    });
    const future = new Date(Date.now() + 5_000);
    await fs.utimes(filePath, future, future);

    const third = await loader.load();
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.fromCache).toBe(false);
    expect(third.policy).not.toBe(first.policy);
    expect(parseSpy).toHaveBeenCalledTimes(2);
    expect(
      canWriteProject(resolveClientPermission(third.policy, "tool-a"), "beta"),
    ).toBe(true);
    expect(logs).toEqual([]);
  });

  it("fails closed without fallback on deletion, malformed YAML, invalid UTF-8, and recovers cleanly", async () => {
    const filePath = await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: true, projects: ["*"] },
      },
    });
    const logs: string[] = [];
    const loader = new PermissionsLoader(store, {
      logger: (line) => logs.push(line),
    });

    const initial = await loader.load();
    expect(initial.ok).toBe(true);

    // Deletion after cached policy must fail closed and never recreate the file.
    await fs.unlink(filePath);
    const deleted = await loader.load();
    expect(deleted).toEqual({
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.FILE_MISSING },
    });
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });

    // Recovery after deletion.
    await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: false, projects: ["alpha"] },
      },
    });
    const recoveredAfterDelete = await loader.load();
    expect(recoveredAfterDelete.ok).toBe(true);
    if (!recoveredAfterDelete.ok) return;
    expect(recoveredAfterDelete.fromCache).toBe(false);
    expect(
      canReadProject(
        resolveClientPermission(recoveredAfterDelete.policy, "tool-a"),
        "alpha",
      ),
    ).toBe(true);

    // Malformed content with runtime-built fake secret must fail closed and never leak source/secret.
    const fakeSecret = ["ghp_", "Synth", "Secret", "0123456789abcdefghij"].join(
      "",
    );
    await fs.writeFile(
      filePath,
      `version: 1\ndefaults:\n  read: false\n  write: false\n  projects: [${fakeSecret}]\nclients: {}\n`,
      "utf8",
    );
    const bump1 = new Date(Date.now() + 10_000);
    await fs.utimes(filePath, bump1, bump1);

    const malformed = await loader.load();
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error.code).toBe(
        PERMISSIONS_FAILURE_CODES.INVALID_PROJECT_SLUG,
      );
    }

    // Invalid UTF-8 bytes must also fail closed.
    await fs.writeFile(filePath, Buffer.from([0xff, 0xfe, 0x80]));
    const bump2 = new Date(Date.now() + 15_000);
    await fs.utimes(filePath, bump2, bump2);
    const invalidUtf8 = await loader.load();
    expect(invalidUtf8).toEqual({
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.INVALID_UTF8 },
    });

    // Recovery after malformation and invalid UTF-8.
    await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: true, projects: ["beta"] },
      },
    });
    const bump3 = new Date(Date.now() + 20_000);
    await fs.utimes(filePath, bump3, bump3);

    const recovered = await loader.load();
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.fromCache).toBe(false);
    expect(
      canReadProject(
        resolveClientPermission(recovered.policy, "tool-a"),
        "beta",
      ),
    ).toBe(true);

    // Verify all logged reasons are safe: no secret, no raw source text, no full store path.
    const joinedLogs = logs.join("");
    expect(joinedLogs).toContain("permissions.yaml");
    expect(joinedLogs).toContain("code=FILE_MISSING");
    expect(joinedLogs).toContain("code=INVALID_PROJECT_SLUG");
    expect(joinedLogs).toContain("code=INVALID_UTF8");
    expect(joinedLogs).not.toContain(fakeSecret);
    expect(joinedLogs).not.toContain(store);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails closed when cached permissions.yaml becomes unreadable on POSIX and recovers",
    async () => {
      const filePath = await writeSyntheticPermissions(store, {
        clients: { "tool-a": { read: true, write: true, projects: ["*"] } },
      });
      const logs: string[] = [];
      const loader = new PermissionsLoader(store, {
        logger: (line) => logs.push(line),
      });

      expect((await loader.load()).ok).toBe(true);

      await fs.chmod(filePath, 0o000);
      try {
        const denied = await loader.load();
        expect(denied).toEqual({
          ok: false,
          error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
        });
      } finally {
        await fs.chmod(filePath, 0o600);
      }

      const recovered = await loader.load();
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        expect(recovered.fromCache).toBe(false);
      }
      expect(logs.join("")).toContain("code=FILE_UNREADABLE");
    },
  );

  it.runIf(process.platform === "win32")(
    "fails closed when cached permissions.yaml becomes unreadable via Windows ACL and recovers",
    async () => {
      const filePath = await writeSyntheticPermissions(store, {
        clients: { "tool-a": { read: true, write: true, projects: ["*"] } },
      });
      const logs: string[] = [];
      const loader = new PermissionsLoader(store, {
        logger: (line) => logs.push(line),
      });

      expect((await loader.load()).ok).toBe(true);

      const acl = windowsFileAcl(filePath);
      try {
        acl("/deny", ":(R)");
        const denied = await loader.load();
        expect(denied).toEqual({
          ok: false,
          error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
        });
      } finally {
        acl("/remove:d");
      }

      const recovered = await loader.load();
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        expect(recovered.fromCache).toBe(false);
      }
      expect(logs.join("")).toContain("code=FILE_UNREADABLE");
    },
  );

  it("rejects directory and oversized permissions.yaml files", async () => {
    const filePath = permissionsFilePath(store);
    const logs: string[] = [];
    const loader = new PermissionsLoader(store, {
      logger: (line) => logs.push(line),
    });

    await fs.mkdir(filePath);
    expect(await loader.load()).toEqual({
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.FILE_NOT_REGULAR },
    });
    await fs.rmdir(filePath);

    await fs.writeFile(
      filePath,
      Buffer.alloc(MAX_PERMISSIONS_FILE_BYTES + 1, 0x20),
    );
    expect(await loader.load()).toEqual({
      ok: false,
      error: { code: PERMISSIONS_FAILURE_CODES.FILE_TOO_LARGE },
    });
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlinked permissions.yaml",
    async () => {
      const outside = await fs.mkdtemp(
        path.join(os.tmpdir(), "memoir-perm-outside-"),
      );
      try {
        const externalPolicy = await writeSyntheticPermissions(outside, {
          clients: { "tool-a": { read: true, write: true, projects: ["*"] } },
        });
        await fs.symlink(externalPolicy, permissionsFilePath(store));

        const logs: string[] = [];
        const loader = new PermissionsLoader(store, {
          logger: (line) => logs.push(line),
        });
        expect(await loader.load()).toEqual({
          ok: false,
          error: { code: PERMISSIONS_FAILURE_CODES.SYMLINK_NOT_ALLOWED },
        });
        expect(logs.join("")).toContain("code=SYMLINK_NOT_ALLOWED");
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );
});
