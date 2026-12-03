import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readMemoryFile,
  writeFileAtomic,
  writeMemoryFile,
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

async function makeTempStore(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-p1-01-"));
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

afterEach(async () => {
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
    const markedTarget = path.join(storePath, `${stagingMarker}.md`);
    const markedTmp = tempFilePath(markedTarget);
    await fs.writeFile(markedTmp, "existing-staging-content\n", "utf8");

    let stagingError: unknown;
    try {
      await writeFileAtomic(markedTarget, "second-writer-content\n");
    } catch (error) {
      stagingError = error;
    }
    expect(stagingError).toBeInstanceOf(Error);
    expect((stagingError as Error).message).toMatch(/staging|already exists/i);
    expect((stagingError as Error).message).not.toContain(stagingMarker);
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

    expect(secondError).toBeInstanceOf(Error);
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
});
