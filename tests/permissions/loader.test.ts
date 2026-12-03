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

  it("reloads updated grants when file content changes with an unchanged stamp and mtime", async () => {
    const filePath = await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: false, projects: ["alpha"] },
      },
    });
    const loader = new PermissionsLoader(store, { logger: () => {} });

    const first = await loader.load();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(
      canReadProject(resolveClientPermission(first.policy, "tool-a"), "alpha"),
    ).toBe(true);

    const origStat = await fs.stat(filePath);
    const origBigStat = await fs.lstat(filePath, { bigint: true });

    // Same byte length overwrite ("alpha" -> "delta") with restored mtime and simulated identical stamp.
    await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: false, projects: ["delta"] },
      },
    });
    await fs.utimes(filePath, origStat.atime, origStat.mtime);

    const realLstat = fs.lstat.bind(fs);
    const realOpen = fs.open.bind(fs);
    const lstatSpy = vi
      .spyOn(fs, "lstat")
      .mockImplementation((async (
        target: Parameters<typeof fs.lstat>[0],
        options?: Parameters<typeof fs.lstat>[1],
      ) => {
        const res = await realLstat(target, options);
        if (
          typeof target === "string" &&
          path.basename(target) === "permissions.yaml" &&
          options &&
          typeof options === "object" &&
          "bigint" in options &&
          options.bigint
        ) {
          return origBigStat;
        }
        return res;
      }) as typeof fs.lstat);
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation((async (
        target: Parameters<typeof fs.open>[0],
        flags?: Parameters<typeof fs.open>[1],
        mode?: Parameters<typeof fs.open>[2],
      ) => {
        const handle = await realOpen(target, flags, mode);
        if (
          typeof target === "string" &&
          path.basename(target) === "permissions.yaml"
        ) {
          const origHandleStat = handle.stat.bind(handle);
          handle.stat = (async (
            opts?: Parameters<typeof handle.stat>[0],
          ) => {
            if (opts && typeof opts === "object" && "bigint" in opts && opts.bigint) {
              return origBigStat;
            }
            return origHandleStat(opts);
          }) as typeof handle.stat;
        }
        return handle;
      }) as typeof fs.open);

    try {
      const second = await loader.load();
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.fromCache).toBe(false);
      expect(
        canReadProject(
          resolveClientPermission(second.policy, "tool-a"),
          "alpha",
        ),
      ).toBe(false);
      expect(
        canReadProject(
          resolveClientPermission(second.policy, "tool-a"),
          "delta",
        ),
      ).toBe(true);
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });

  it("fails closed on cached path if permissions.yaml changes between open and path verification", async () => {
    const filePath = await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: true, projects: ["alpha"] },
      },
    });
    const loader = new PermissionsLoader(store, { logger: () => {} });

    const first = await loader.load();
    expect(first.ok).toBe(true);

    const realRealpath = fs.realpath.bind(fs);
    let mutated = false;
    const realpathSpy = vi
      .spyOn(fs, "realpath")
      .mockImplementation((async (
        target: Parameters<typeof fs.realpath>[0],
        options?: Parameters<typeof fs.realpath>[1],
      ) => {
        const resolved = await realRealpath(target, options);
        if (
          !mutated &&
          typeof target === "string" &&
          path.basename(target) === "permissions.yaml"
        ) {
          mutated = true;
          await writeSyntheticPermissions(store, {
            clients: {
              "tool-a": { read: true, write: false, projects: ["alpha"] },
            },
          });
          const bumped = new Date(Date.now() + 5_000);
          await fs.utimes(filePath, bumped, bumped);
        }
        return resolved;
      }) as typeof fs.realpath);

    try {
      const duringEdit = await loader.load();
      expect(duringEdit).toEqual({
        ok: false,
        error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
      });
    } finally {
      realpathSpy.mockRestore();
    }

    const after = await loader.load();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.fromCache).toBe(false);
    expect(
      canWriteProject(resolveClientPermission(after.policy, "tool-a"), "alpha"),
    ).toBe(false);
  });

  it("fails closed on cold load if permissions.yaml changes or path swaps during read", async () => {
    const filePath = await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: true, projects: ["alpha"] },
      },
    });
    const loader = new PermissionsLoader(store, { logger: () => {} });

    const realOpen = fs.open.bind(fs);
    let mutated = false;
    const mutateDuringRead = async () => {
      if (mutated) return;
      mutated = true;
      await writeSyntheticPermissions(store, {
        clients: {
          "tool-a": { read: true, write: false, projects: ["alpha"] },
        },
      });
      const bumped = new Date(Date.now() + 5_000);
      await fs.utimes(filePath, bumped, bumped);
    };
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation((async (
        target: Parameters<typeof fs.open>[0],
        flags?: Parameters<typeof fs.open>[1],
        mode?: Parameters<typeof fs.open>[2],
      ) => {
        const handle = await realOpen(target, flags, mode);
        if (
          typeof target === "string" &&
          path.basename(target) === "permissions.yaml"
        ) {
          const origRead = handle.read.bind(handle);
          handle.read = (async (...args: Parameters<typeof handle.read>) => {
            const res = await origRead(...args);
            await mutateDuringRead();
            return res;
          }) as typeof handle.read;
          const origReadFile = handle.readFile.bind(handle);
          handle.readFile = (async (
            ...args: Parameters<typeof handle.readFile>
          ) => {
            const res = await origReadFile(...args);
            await mutateDuringRead();
            return res;
          }) as typeof handle.readFile;
        }
        return handle;
      }) as typeof fs.open);

    try {
      const result = await loader.load();
      expect(result).toEqual({
        ok: false,
        error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
      });
    } finally {
      openSpy.mockRestore();
    }

    const clean = await loader.load();
    expect(clean.ok).toBe(true);
    if (!clean.ok) return;
    expect(clean.fromCache).toBe(false);
    expect(
      canWriteProject(resolveClientPermission(clean.policy, "tool-a"), "alpha"),
    ).toBe(false);
  });

  it("fails closed on cold load if path inode swaps after read while handle stat stays unchanged", async () => {
    await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: true, projects: ["alpha"] },
      },
    });
    const loader = new PermissionsLoader(store, { logger: () => {} });

    const realLstat = fs.lstat.bind(fs);
    let permLstatCalls = 0;
    const lstatSpy = vi
      .spyOn(fs, "lstat")
      .mockImplementation((async (
        target: Parameters<typeof fs.lstat>[0],
        options?: Parameters<typeof fs.lstat>[1],
      ) => {
        const res = await realLstat(target, options);
        if (
          typeof target === "string" &&
          path.basename(target) === "permissions.yaml" &&
          options &&
          typeof options === "object" &&
          "bigint" in options &&
          options.bigint
        ) {
          permLstatCalls += 1;
          // 1st: before, 2nd & 3rd: initialPath, 4th+: finalPath after read.
          if (permLstatCalls >= 4) {
            return Object.assign(
              Object.create(Object.getPrototypeOf(res)),
              res,
              { ino: BigInt(res.ino) + 1n },
            );
          }
        }
        return res;
      }) as typeof fs.lstat);

    try {
      const result = await loader.load();
      expect(result).toEqual({
        ok: false,
        error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
      });
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "fails closed on cold load if permissions.yaml is atomically renamed during read on POSIX",
    async () => {
      const filePath = await writeSyntheticPermissions(store, {
        clients: {
          "tool-a": { read: true, write: true, projects: ["alpha"] },
        },
      });
      const loader = new PermissionsLoader(store, { logger: () => {} });

      const realOpen = fs.open.bind(fs);
      let replaced = false;
      const replaceFile = async () => {
        if (replaced) return;
        replaced = true;
        const tmp = path.join(store, "permissions.yaml.tmp");
        await fs.writeFile(
          tmp,
          "version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  tool-a:\n    read: true\n    write: false\n    projects:\n      - alpha\n",
          "utf8",
        );
        await fs.rename(tmp, filePath);
      };
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation((async (
          target: Parameters<typeof fs.open>[0],
          flags?: Parameters<typeof fs.open>[1],
          mode?: Parameters<typeof fs.open>[2],
        ) => {
          const handle = await realOpen(target, flags, mode);
          if (
            typeof target === "string" &&
            path.basename(target) === "permissions.yaml"
          ) {
            const origRead = handle.read.bind(handle);
            handle.read = (async (...args: Parameters<typeof handle.read>) => {
              const res = await origRead(...args);
              await replaceFile();
              return res;
            }) as typeof handle.read;
          }
          return handle;
        }) as typeof fs.open);

      try {
        const result = await loader.load();
        expect(result).toEqual({
          ok: false,
          error: { code: PERMISSIONS_FAILURE_CODES.FILE_UNREADABLE },
        });
      } finally {
        openSpy.mockRestore();
      }

      const clean = await loader.load();
      expect(clean.ok).toBe(true);
      if (!clean.ok) return;
      expect(
        canWriteProject(
          resolveClientPermission(clean.policy, "tool-a"),
          "alpha",
        ),
      ).toBe(false);
    },
  );

  it("bounds the read itself when permissions.yaml grows past the cap after stat", async () => {
    const filePath = await writeSyntheticPermissions(store, {
      clients: {
        "tool-a": { read: true, write: false, projects: ["alpha"] },
      },
    });
    const loader = new PermissionsLoader(store, { logger: () => {} });

    const realOpen = fs.open.bind(fs);
    let readFileCalled = false;
    let totalBytesRead = 0;
    let grew = false;
    const growOnce = async () => {
      if (grew) return;
      grew = true;
      await fs.appendFile(
        filePath,
        Buffer.alloc(MAX_PERMISSIONS_FILE_BYTES + 256 * 1024, 0x20),
      );
    };
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation((async (
        target: Parameters<typeof fs.open>[0],
        flags?: Parameters<typeof fs.open>[1],
        mode?: Parameters<typeof fs.open>[2],
      ) => {
        const handle = await realOpen(target, flags, mode);
        if (
          typeof target === "string" &&
          path.basename(target) === "permissions.yaml"
        ) {
          const origRead = handle.read.bind(handle);
          handle.read = (async (...args: Parameters<typeof handle.read>) => {
            await growOnce();
            const res = await origRead(...args);
            totalBytesRead += res.bytesRead;
            return res;
          }) as typeof handle.read;

          const origReadFile = handle.readFile.bind(handle);
          handle.readFile = (async (
            ...args: Parameters<typeof handle.readFile>
          ) => {
            readFileCalled = true;
            await growOnce();
            return origReadFile(...args);
          }) as typeof handle.readFile;
        }
        return handle;
      }) as typeof fs.open);

    try {
      const result = await loader.load();
      expect(result).toEqual({
        ok: false,
        error: { code: PERMISSIONS_FAILURE_CODES.FILE_TOO_LARGE },
      });
      expect(readFileCalled).toBe(false);
      expect(totalBytesRead).toBeLessThanOrEqual(
        MAX_PERMISSIONS_FILE_BYTES + 1,
      );
    } finally {
      openSpy.mockRestore();
    }
  });
});
