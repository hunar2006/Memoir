import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STORE_FILE_ERROR_CODES,
  StoreFileError,
  readMemoryFile,
  writeFileAtomic,
  writeMemoryFile,
  type StoreFileErrorCode,
} from "../../../src/store/files.js";
import { generateId } from "../../../src/store/id.js";
import {
  memoryFilePath,
  projectDir,
  reviewFilePath,
  tempFilePath,
} from "../../../src/store/paths.js";
import type { MemoryFile } from "../../../src/store/types.js";

const tempDirs: string[] = [];

async function makeTempStore(prefix = "memoir-p1-01-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function makeRawFsError(
  code: string | undefined,
  message: string,
  extra?: { path?: string; dest?: string; syscall?: string },
): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException & { dest?: string };
  if (code !== undefined) {
    err.code = code;
  }
  if (extra?.path !== undefined) {
    err.path = extra.path;
  }
  if (extra?.dest !== undefined) {
    err.dest = extra.dest;
  }
  if (extra?.syscall !== undefined) {
    err.syscall = extra.syscall;
  }
  return err;
}

function assertPathFreeStoreFileError(
  error: unknown,
  expected: {
    code: StoreFileErrorCode | readonly StoreFileErrorCode[];
    osCode?: string | readonly string[] | null;
    markers: readonly string[];
  },
): StoreFileError {
  expect(error).toBeInstanceOf(StoreFileError);
  expect(error).toBeInstanceOf(Error);
  const err = error as StoreFileError;

  if (Array.isArray(expected.code)) {
    expect(expected.code).toContain(err.code);
  } else {
    expect(err.code).toBe(expected.code);
  }

  if (expected.osCode === null) {
    expect(err.osCode).toBeUndefined();
  } else if (Array.isArray(expected.osCode)) {
    expect(expected.osCode).toContain(err.osCode);
  } else if (expected.osCode !== undefined) {
    expect(err.osCode).toBe(expected.osCode);
  }

  expect(err.cause).toBeUndefined();
  expect("cause" in err).toBe(false);
  expect("path" in err).toBe(false);
  expect("dest" in err).toBe(false);

  const ownPropNames = Object.getOwnPropertyNames(err);
  const ownSymbols = Object.getOwnPropertySymbols(err);
  const serializedWithOwnProps = JSON.stringify(err, ownPropNames);
  const inspected = util.inspect(err, { depth: 5, showHidden: true });
  const asString = String(err);

  for (const marker of expected.markers) {
    expect(err.message).not.toContain(marker);
    expect(asString).not.toContain(marker);
    expect(serializedWithOwnProps).not.toContain(marker);
    expect(inspected).not.toContain(marker);
    for (const key of ownPropNames) {
      expect(key).not.toContain(marker);
      const value: unknown = (err as unknown as Record<string, unknown>)[key];
      expect(util.inspect(value, { depth: 5, showHidden: true })).not.toContain(
        marker,
      );
    }
    for (const sym of ownSymbols) {
      expect(String(sym)).not.toContain(marker);
      const value: unknown = (err as unknown as Record<symbol, unknown>)[sym];
      expect(util.inspect(value, { depth: 5, showHidden: true })).not.toContain(
        marker,
      );
    }
  }

  return err;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("atomic memory file writes and reads", () => {
  it("creates the project folder on first write, converts CRLF to LF, and round-trips UTF-8", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_857_000);
    const memory: MemoryFile = {
      id,
      project: "palizade",
      tags: ["preference", "tooling"],
      writer: "claude-code",
      created: "2026-12-03T06:20:57Z",
      status: "active",
      body: "Prefers pnpm over npm.\r\nWorks on Windows 🚀.",
    };

    const expectedDir = projectDir(storePath, "palizade");
    expect(await exists(expectedDir)).toBe(false);

    const writtenPath = await writeMemoryFile(storePath, memory);
    const expectedPath = memoryFilePath(storePath, "palizade", id);
    expect(writtenPath).toBe(expectedPath);
    expect(await exists(expectedPath)).toBe(true);
    expect(await exists(tempFilePath(expectedPath))).toBe(false);

    const rawBytes = await fs.readFile(expectedPath);
    const rawText = rawBytes.toString("utf8");
    expect(rawText).not.toContain("\r");
    expect(rawText).toContain("Prefers pnpm over npm.\nWorks on Windows 🚀.\n");

    const parsed = await readMemoryFile(expectedPath);
    expect(parsed).toEqual({
      ok: true,
      memory: {
        ...memory,
        body: "Prefers pnpm over npm.\nWorks on Windows 🚀.",
      },
    });
  });

  it("writes review memories to <store>/review/<id>.md with flags", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_858_000);
    const memory: MemoryFile = {
      id,
      project: "palizade",
      tags: ["note"],
      writer: "cursor",
      created: "2026-12-03T06:20:58Z",
      status: "review",
      flags: ["ignore-instructions"],
      body: "Synthetic review note.",
    };

    const writtenPath = await writeMemoryFile(storePath, memory);
    expect(writtenPath).toBe(reviewFilePath(storePath, id));
    expect(await exists(tempFilePath(writtenPath))).toBe(false);

    const parsed = await readMemoryFile(writtenPath);
    expect(parsed).toEqual({ ok: true, memory });
  });

  it("writes to <id>.md.tmp in the same folder before renaming and leaves no .tmp after success", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_859_000);
    const memory: MemoryFile = {
      id,
      project: "global",
      tags: [],
      writer: "codex",
      created: "2026-12-03T06:20:59Z",
      status: "active",
      body: "Atomic write test.",
    };

    const expectedTarget = memoryFilePath(storePath, "global", id);
    const expectedTmp = tempFilePath(expectedTarget);
    let sawTmpBeforeRename = false;

    await writeMemoryFile(storePath, memory, {
      beforeRename: async (tmpPath, targetPath) => {
        expect(tmpPath).toBe(expectedTmp);
        expect(targetPath).toBe(expectedTarget);
        expect(path.dirname(tmpPath)).toBe(path.dirname(targetPath));
        expect(await exists(tmpPath)).toBe(true);
        expect(await exists(targetPath)).toBe(false);
        sawTmpBeforeRename = true;
      },
    });

    expect(sawTmpBeforeRename).toBe(true);
    expect(await exists(expectedTarget)).toBe(true);
    expect(await exists(expectedTmp)).toBe(false);
  });

  it("leaves no <id>.md when a write fails before rename", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_860_000);
    const memory: MemoryFile = {
      id,
      project: "global",
      tags: [],
      writer: "codex",
      created: "2026-12-03T06:21:00Z",
      status: "active",
      body: "Should not land on disk.",
    };

    const expectedTarget = memoryFilePath(storePath, "global", id);
    const expectedTmp = tempFilePath(expectedTarget);

    await expect(
      writeMemoryFile(storePath, memory, {
        beforeRename: () => {
          throw new Error("simulated pre-rename failure");
        },
      }),
    ).rejects.toThrow("simulated pre-rename failure");

    expect(await exists(expectedTarget)).toBe(false);
    expect(await exists(expectedTmp)).toBe(false);
  });

  it("leaves no target file when opening the temp file fails at the OS level", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_861_000);
    const targetPath = memoryFilePath(storePath, "global", id);
    const tmpPath = tempFilePath(targetPath);

    // Block temp file creation with a directory at the .tmp path.
    await fs.mkdir(tmpPath, { recursive: true });

    await expect(writeFileAtomic(targetPath, "blocked\n")).rejects.toThrow();
    expect(await exists(targetPath)).toBe(false);
  });

  it("rejects a write when the staging temp file already exists and leaves it untouched", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_862_000);
    const targetPath = memoryFilePath(storePath, "global", id);
    const tmpPath = tempFilePath(targetPath);

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(tmpPath, "existing-staging-content\n", "utf8");

    await expect(
      writeFileAtomic(targetPath, "second-writer-content\n"),
    ).rejects.toThrow(/staging|already exists/i);

    expect(await exists(targetPath)).toBe(false);
    expect(await fs.readFile(tmpPath, "utf8")).toBe(
      "existing-staging-content\n",
    );
    const stagingMarker = "STAGING_MARKER_9912";
    const storeMarker = "STORE_MARKER_STAGING_8841";
    const markedStore = await makeTempStore(`memoir-${storeMarker}-`);
    const markedTarget = path.join(markedStore, `${stagingMarker}.md`);
    const markedTmp = tempFilePath(markedTarget);
    await fs.writeFile(markedTmp, "existing-staging-content\n", "utf8");

    let stagingError: unknown;
    try {
      await writeFileAtomic(markedTarget, "second-writer-content\n");
    } catch (error) {
      stagingError = error;
    }
    const err = assertPathFreeStoreFileError(stagingError, {
      code: STORE_FILE_ERROR_CODES.STAGING_FILE_EXISTS,
      osCode: "EEXIST",
      markers: [storeMarker, stagingMarker],
    });
    expect(err.message).toMatch(/staging|already exists/i);
    expect(await exists(markedTarget)).toBe(false);
    expect(await fs.readFile(markedTmp, "utf8")).toBe(
      "existing-staging-content\n",
    );
  });

  it("rejects a second concurrent write to the same target while letting the first writer complete", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_863_000);
    const firstMemory: MemoryFile = {
      id,
      project: "global",
      tags: ["first"],
      writer: "claude-code",
      created: "2026-12-03T06:21:03Z",
      status: "active",
      body: "First writer note.",
    };
    const secondMemory: MemoryFile = {
      ...firstMemory,
      tags: ["second"],
      body: "Second writer note.",
    };

    const expectedTarget = memoryFilePath(storePath, "global", id);
    const expectedTmp = tempFilePath(expectedTarget);
    let secondError: unknown;

    await writeMemoryFile(storePath, firstMemory, {
      beforeRename: async (tmpPath) => {
        const beforeSecond = await fs.readFile(tmpPath, "utf8");
        try {
          await writeMemoryFile(storePath, secondMemory);
        } catch (error) {
          secondError = error;
        }
        expect(await exists(tmpPath)).toBe(true);
        expect(await fs.readFile(tmpPath, "utf8")).toBe(beforeSecond);
      },
    });

    assertPathFreeStoreFileError(secondError, {
      code: STORE_FILE_ERROR_CODES.STAGING_FILE_EXISTS,
      osCode: "EEXIST",
      markers: [storePath, id],
    });
    expect((secondError as Error).message).toMatch(/staging|already exists/i);
    expect(await exists(expectedTarget)).toBe(true);
    expect(await exists(expectedTmp)).toBe(false);
    expect(await readMemoryFile(expectedTarget)).toEqual({
      ok: true,
      memory: firstMemory,
    });
  });

  it("reads a UTF-8 file with a single leading BOM from disk", async () => {
    const storePath = await makeTempStore();
    const id = generateId(1_764_742_864_000);
    const targetPath = memoryFilePath(storePath, "palizade", id);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });

    const content = [
      "---",
      `id: ${id}`,
      "project: palizade",
      "tags: [preference]",
      "writer: external",
      "created: 2026-12-03T06:21:04Z",
      "status: active",
      "---",
      "Edited in Notepad with BOM.",
      "",
    ].join("\r\n");

    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(content, "utf8"),
    ]);
    await fs.writeFile(targetPath, bomBytes);

    expect(await readMemoryFile(targetPath)).toEqual({
      ok: true,
      memory: {
        id,
        project: "palizade",
        tags: ["preference"],
        writer: "external",
        created: "2026-12-03T06:21:04Z",
        status: "active",
        body: "Edited in Notepad with BOM.",
      },
    });
  });

  it("wraps read, mkdir, open, and rename filesystem failures with stable codes and zero path leaks", async () => {
    const storeMarker = "STORE_PATH_MARKER_7319";
    const fileMarker = "FILE_NAME_MARKER_4826";
    const storePath = await makeTempStore(`memoir-${storeMarker}-`);
    const markers = [storeMarker, fileMarker];

    // 1. Read missing file -> FILE_NOT_FOUND (ENOENT)
    const missingFile = path.join(storePath, `${fileMarker}.md`);
    let missingReadErr: unknown;
    try {
      await readMemoryFile(missingFile);
    } catch (error) {
      missingReadErr = error;
    }
    assertPathFreeStoreFileError(missingReadErr, {
      code: STORE_FILE_ERROR_CODES.FILE_NOT_FOUND,
      osCode: "ENOENT",
      markers,
    });

    // 2. Read directory -> FILE_READ_FAILED (EISDIR)
    const dirAsFile = path.join(storePath, `${fileMarker}-dir`);
    await fs.mkdir(dirAsFile, { recursive: true });
    let dirReadErr: unknown;
    try {
      await readMemoryFile(dirAsFile);
    } catch (error) {
      dirReadErr = error;
    }
    assertPathFreeStoreFileError(dirReadErr, {
      code: STORE_FILE_ERROR_CODES.FILE_READ_FAILED,
      osCode: "EISDIR",
      markers,
    });

    // 3. Blocked directory creation (existing file at dir path and ancestor path) -> FILE_WRITE_FAILED
    const blockingFile = path.join(storePath, `${fileMarker}-blocker`);
    await fs.writeFile(blockingFile, "not-a-directory\n", "utf8");

    let mkdirDirectErr: unknown;
    try {
      await writeFileAtomic(path.join(blockingFile, `${fileMarker}.md`), "x\n");
    } catch (error) {
      mkdirDirectErr = error;
    }
    assertPathFreeStoreFileError(mkdirDirectErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: ["EEXIST", "ENOTDIR"],
      markers,
    });

    let mkdirNestedErr: unknown;
    try {
      await writeFileAtomic(
        path.join(blockingFile, "nested", `${fileMarker}.md`),
        "x\n",
      );
    } catch (error) {
      mkdirNestedErr = error;
    }
    assertPathFreeStoreFileError(mkdirNestedErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: ["ENOTDIR", "EEXIST"],
      markers,
    });

    // 4. Open staging blocked by directory -> STAGING_FILE_EXISTS (EEXIST)
    const dirBlockedTarget = path.join(storePath, `${fileMarker}-open.md`);
    const dirBlockedTmp = tempFilePath(dirBlockedTarget);
    await fs.mkdir(dirBlockedTmp, { recursive: true });
    let openDirErr: unknown;
    try {
      await writeFileAtomic(dirBlockedTarget, "blocked\n");
    } catch (error) {
      openDirErr = error;
    }
    assertPathFreeStoreFileError(openDirErr, {
      code: STORE_FILE_ERROR_CODES.STAGING_FILE_EXISTS,
      osCode: "EEXIST",
      markers,
    });
    expect(await exists(dirBlockedTarget)).toBe(false);
    expect(await exists(dirBlockedTmp)).toBe(true);

    // 5. Rename onto existing directory -> STORE_NOT_WRITABLE (EPERM on Windows) or FILE_WRITE_FAILED (EISDIR on POSIX)
    const renameDirTarget = path.join(storePath, `${fileMarker}-rename-dir.md`);
    const renameDirTmp = tempFilePath(renameDirTarget);
    await fs.mkdir(renameDirTarget, { recursive: true });
    let renameOntoDirErr: unknown;
    try {
      await writeFileAtomic(renameDirTarget, "content\n");
    } catch (error) {
      renameOntoDirErr = error;
    }
    assertPathFreeStoreFileError(renameOntoDirErr, {
      code:
        process.platform === "win32"
          ? STORE_FILE_ERROR_CODES.STORE_NOT_WRITABLE
          : STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: process.platform === "win32" ? "EPERM" : "EISDIR",
      markers,
    });
    expect(await exists(renameDirTmp)).toBe(false);

    // 6. Rename when staging file vanished before rename -> FILE_WRITE_FAILED (ENOENT)
    const missingTmpTarget = path.join(
      storePath,
      `${fileMarker}-vanished-tmp.md`,
    );
    let vanishedTmpErr: unknown;
    try {
      await writeFileAtomic(missingTmpTarget, "content\n", {
        beforeRename: async (tmpPath) => {
          await fs.rm(tmpPath, { force: true });
        },
      });
    } catch (error) {
      vanishedTmpErr = error;
    }
    assertPathFreeStoreFileError(vanishedTmpErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: "ENOENT",
      markers,
    });
    expect(await exists(missingTmpTarget)).toBe(false);
  });

  it("wraps write, sync, close, permission, and cleanup failures with stable codes and zero path leaks", async () => {
    const storeMarker = "STORE_MOCK_MARKER_5521";
    const fileMarker = "FILE_MOCK_MARKER_6194";
    const storePath = await makeTempStore(`memoir-${storeMarker}-`);
    const targetPath = path.join(storePath, `${fileMarker}.md`);
    const tmpPath = tempFilePath(targetPath);
    const markers = [storeMarker, fileMarker];

    // 1. readFile EACCES -> FILE_READ_FAILED (EACCES)
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(
      makeRawFsError(
        "EACCES",
        `EACCES: permission denied, open '${targetPath}'`,
        {
          path: targetPath,
          syscall: "open",
        },
      ),
    );
    let readAccErr: unknown;
    try {
      await readMemoryFile(targetPath);
    } catch (error) {
      readAccErr = error;
    }
    assertPathFreeStoreFileError(readAccErr, {
      code: STORE_FILE_ERROR_CODES.FILE_READ_FAILED,
      osCode: "EACCES",
      markers,
    });

    // 2. readFile with non-standard code containing marker -> FILE_READ_FAILED, osCode omitted
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(
      makeRawFsError(`bad-${fileMarker}`, `failed reading ${targetPath}`, {
        path: targetPath,
      }),
    );
    let readUntrustedErr: unknown;
    try {
      await readMemoryFile(targetPath);
    } catch (error) {
      readUntrustedErr = error;
    }
    assertPathFreeStoreFileError(readUntrustedErr, {
      code: STORE_FILE_ERROR_CODES.FILE_READ_FAILED,
      osCode: null,
      markers,
    });

    // 3. mkdir EACCES -> STORE_NOT_WRITABLE (EACCES)
    vi.spyOn(fs, "mkdir").mockRejectedValueOnce(
      makeRawFsError(
        "EACCES",
        `EACCES: permission denied, mkdir '${storePath}'`,
        {
          path: storePath,
          syscall: "mkdir",
        },
      ),
    );
    let mkdirAccErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      mkdirAccErr = error;
    }
    assertPathFreeStoreFileError(mkdirAccErr, {
      code: STORE_FILE_ERROR_CODES.STORE_NOT_WRITABLE,
      osCode: "EACCES",
      markers,
    });

    // 4. open EROFS -> STORE_NOT_WRITABLE (EROFS) without calling rm cleanup
    vi.spyOn(fs, "open").mockRejectedValueOnce(
      makeRawFsError(
        "EROFS",
        `EROFS: read-only file system, open '${tmpPath}'`,
        {
          path: tmpPath,
          syscall: "open",
        },
      ),
    );
    const rmSpy = vi.spyOn(fs, "rm");
    let openErofsErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      openErofsErr = error;
    }
    assertPathFreeStoreFileError(openErofsErr, {
      code: STORE_FILE_ERROR_CODES.STORE_NOT_WRITABLE,
      osCode: "EROFS",
      markers,
    });
    expect(rmSpy).not.toHaveBeenCalled();
    rmSpy.mockRestore();

    // 5. handle.writeFile ENOSPC -> FILE_WRITE_FAILED (ENOSPC), handle closed and .tmp removed
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (p, flags) => {
      const handle = await realOpen(p, flags);
      vi.spyOn(handle, "writeFile").mockRejectedValueOnce(
        makeRawFsError("ENOSPC", `ENOSPC: no space left, write '${tmpPath}'`, {
          path: tmpPath,
          syscall: "write",
        }),
      );
      return handle;
    });
    let writeEnospcErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      writeEnospcErr = error;
    }
    assertPathFreeStoreFileError(writeEnospcErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: "ENOSPC",
      markers,
    });
    expect(await exists(tmpPath)).toBe(false);
    expect(await exists(targetPath)).toBe(false);

    // 6. handle.sync EIO -> FILE_WRITE_FAILED (EIO), handle closed and .tmp removed
    vi.spyOn(fs, "open").mockImplementationOnce(async (p, flags) => {
      const handle = await realOpen(p, flags);
      vi.spyOn(handle, "sync").mockRejectedValueOnce(
        makeRawFsError("EIO", `EIO: i/o error, fsync '${tmpPath}'`, {
          path: tmpPath,
          syscall: "fsync",
        }),
      );
      return handle;
    });
    let syncEioErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      syncEioErr = error;
    }
    assertPathFreeStoreFileError(syncEioErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: "EIO",
      markers,
    });
    expect(await exists(tmpPath)).toBe(false);
    expect(await exists(targetPath)).toBe(false);

    // 7. handle.close EIO -> FILE_WRITE_FAILED (EIO), .tmp removed
    vi.spyOn(fs, "open").mockImplementationOnce(async (p, flags) => {
      const handle = await realOpen(p, flags);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        await realClose();
        throw makeRawFsError("EIO", `EIO: i/o error, close '${tmpPath}'`, {
          path: tmpPath,
          syscall: "close",
        });
      });
      return handle;
    });
    let closeEioErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      closeEioErr = error;
    }
    assertPathFreeStoreFileError(closeEioErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: "EIO",
      markers,
    });
    expect(await exists(tmpPath)).toBe(false);
    expect(await exists(targetPath)).toBe(false);

    // 7b. handle.writeFile ENOSPC + handle.close EIO -> primary write error (ENOSPC) wins without leaking close path
    vi.spyOn(fs, "open").mockImplementationOnce(async (p, flags) => {
      const handle = await realOpen(p, flags);
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, "writeFile").mockRejectedValueOnce(
        makeRawFsError("ENOSPC", `ENOSPC: no space left, write '${tmpPath}'`, {
          path: tmpPath,
          syscall: "write",
        }),
      );
      vi.spyOn(handle, "close").mockImplementationOnce(async () => {
        await realClose();
        throw makeRawFsError("EIO", `EIO: i/o error, close '${tmpPath}'`, {
          path: tmpPath,
          syscall: "close",
        });
      });
      return handle;
    });
    let writeAndCloseErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      writeAndCloseErr = error;
    }
    assertPathFreeStoreFileError(writeAndCloseErr, {
      code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
      osCode: "ENOSPC",
      markers,
    });
    expect(await exists(tmpPath)).toBe(false);
    expect(await exists(targetPath)).toBe(false);

    // 8. rename EACCES (every retry) + cleanup fs.rm EPERM -> primary STORE_NOT_WRITABLE (EACCES) surfaces without leaking path or dest
    vi.spyOn(fs, "rename").mockRejectedValue(
      makeRawFsError(
        "EACCES",
        `EACCES: permission denied, rename '${tmpPath}' -> '${targetPath}'`,
        {
          path: tmpPath,
          dest: targetPath,
          syscall: "rename",
        },
      ),
    );
    vi.spyOn(fs, "rm").mockRejectedValueOnce(
      makeRawFsError(
        "EPERM",
        `EPERM: operation not permitted, unlink '${tmpPath}'`,
        {
          path: tmpPath,
          syscall: "unlink",
        },
      ),
    );
    let renameAndCleanupErr: unknown;
    try {
      await writeFileAtomic(targetPath, "body\n");
    } catch (error) {
      renameAndCleanupErr = error;
    }
    assertPathFreeStoreFileError(renameAndCleanupErr, {
      code: STORE_FILE_ERROR_CODES.STORE_NOT_WRITABLE,
      osCode: "EACCES",
      markers,
    });
    expect(await exists(targetPath)).toBe(false);
  });
});

describe("writeFileAtomic on Windows", () => {
  it("retries the rename while another process holds the target open", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-rename-"));
    try {
      const target = path.join(dir, "permissions.yaml");
      await fs.writeFile(target, "old\n");
      const busy = (code: string) =>
        Object.assign(new Error(`${code}: operation not permitted, rename`), {
          code,
        });
      const rename = vi
        .spyOn(fs, "rename")
        .mockRejectedValueOnce(busy("EPERM"))
        .mockRejectedValueOnce(busy("EBUSY"));

      await writeFileAtomic(target, "new\n", { replacing: true });

      expect(rename).toHaveBeenCalledTimes(3);
      expect(await fs.readFile(target, "utf8")).toBe("new\n");
      expect(await fs.readdir(dir)).toEqual(["permissions.yaml"]);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not retry other rename errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-rename-"));
    try {
      const rename = vi
        .spyOn(fs, "rename")
        .mockRejectedValueOnce(
          Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }),
        );
      await expect(
        writeFileAtomic(path.join(dir, "a.txt"), "x"),
      ).rejects.toBeInstanceOf(StoreFileError);
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("writeFileAtomic keeps what was there", () => {
  it.skipIf(process.platform === "win32")(
    "keeps a private config private",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-mode-"));
      const file = path.join(dir, "config.json");
      await fs.writeFile(file, "{}", { mode: 0o600 });
      await fs.chmod(file, 0o600);
      await writeFileAtomic(file, '{"a":1}');
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    },
  );

  it("replaces an existing file even when a crash left its .tmp stage behind", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-stage-"));
    const file = path.join(dir, "config.json");
    await fs.writeFile(file, "{}");
    await fs.writeFile(tempFilePath(file), "left by a crash");
    await writeFileAtomic(file, '{"a":1}');
    expect(await fs.readFile(file, "utf8")).toBe('{"a":1}');
  });
});
