import fs from "node:fs/promises";
import path from "node:path";
import { parseMemory, serializeMemory } from "./format.js";
import { memoryFilePath, reviewFilePath, tempFilePath } from "./paths.js";
import type { MemoryFile, ParseMemoryResult } from "./types.js";

export interface WriteAtomicOptions {
  beforeRename?: (tmpPath: string, targetPath: string) => void | Promise<void>;
}

export async function writeFileAtomic(
  targetPath: string,
  content: string,
  options?: WriteAtomicOptions,
): Promise<void> {
  const dir = path.dirname(targetPath);
  const tmpPath = tempFilePath(targetPath);

  await fs.mkdir(dir, { recursive: true });

  let tmpOpened = false;
  try {
    const handle = await fs.open(tmpPath, "w");
    tmpOpened = true;
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (options?.beforeRename) {
      await options.beforeRename(tmpPath, targetPath);
    }

    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    if (tmpOpened) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function writeMemoryFile(
  storePath: string,
  memory: MemoryFile,
  options?: WriteAtomicOptions,
): Promise<string> {
  const serialized = serializeMemory(memory);
  const targetPath =
    memory.status === "review"
      ? reviewFilePath(storePath, memory.id)
      : memoryFilePath(storePath, memory.project, memory.id);

  await writeFileAtomic(targetPath, serialized, options);
  return targetPath;
}

export async function readMemoryFile(
  filePath: string,
): Promise<ParseMemoryResult> {
  const raw = await fs.readFile(filePath, "utf8");
  return parseMemory(raw);
}
