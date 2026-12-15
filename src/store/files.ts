import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parseMemory, serializeMemory } from "./format.js";
import { memoryFilePath, reviewFilePath, tempFilePath } from "./paths.js";
import {
  STORE_FILE_ERROR_CODES,
  StoreFileError,
  type MemoryFile,
  type ParseMemoryResult,
  type StoreFileErrorCode,
  type StoreFileErrorInfo,
} from "./types.js";

export {
  STORE_FILE_ERROR_CODES,
  StoreFileError,
  type StoreFileErrorCode,
  type StoreFileErrorInfo,
};

export interface WriteAtomicOptions {
  beforeRename?: (tmpPath: string, targetPath: string) => void | Promise<void>;
  replacing?: boolean;
}

const OS_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const NOT_WRITABLE_OS_CODES: ReadonlySet<string> = new Set([
  "EACCES",
  "EPERM",
  "EROFS",
]);

function extractOsCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const candidate = (error as { code: string }).code;
    if (OS_CODE_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function toReadError(error: unknown): StoreFileError {
  if (error instanceof StoreFileError) {
    return error;
  }
  const osCode = extractOsCode(error);
  if (osCode === "ENOENT") {
    return new StoreFileError({
      code: STORE_FILE_ERROR_CODES.FILE_NOT_FOUND,
      osCode,
      message: "Memory file not found",
    });
  }
  return new StoreFileError({
    code: STORE_FILE_ERROR_CODES.FILE_READ_FAILED,
    ...(osCode !== undefined ? { osCode } : {}),
    message: "Failed to read memory file",
  });
}

function toWriteError(error: unknown): StoreFileError {
  if (error instanceof StoreFileError) {
    return error;
  }
  const osCode = extractOsCode(error);
  if (osCode !== undefined && NOT_WRITABLE_OS_CODES.has(osCode)) {
    return new StoreFileError({
      code: STORE_FILE_ERROR_CODES.STORE_NOT_WRITABLE,
      osCode,
      message: "Memory store is not writable",
    });
  }
  return new StoreFileError({
    code: STORE_FILE_ERROR_CODES.FILE_WRITE_FAILED,
    ...(osCode !== undefined ? { osCode } : {}),
    message: "Failed to write memory file",
  });
}

function toOpenStagingError(error: unknown): StoreFileError {
  if (error instanceof StoreFileError) {
    return error;
  }
  const osCode = extractOsCode(error);
  if (osCode === "EEXIST") {
    return new StoreFileError({
      code: STORE_FILE_ERROR_CODES.STAGING_FILE_EXISTS,
      osCode,
      message: "Staging temp file already exists",
    });
  }
  return toWriteError(error);
}

// On Windows, replacing a file fails with EPERM, EBUSY or EACCES while another process
// (an app reading its config, antivirus, an indexer) has it open; it clears in ms.
const RENAME_RETRY_DELAYS_MS: readonly number[] = [
  20, 40, 60, 80, 120, 160, 200, 250,
];

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = extractOsCode(error);
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export async function writeFileAtomic(
  targetPath: string,
  content: string | Buffer,
  options?: WriteAtomicOptions,
): Promise<void> {
  let tmpPath = tempFilePath(targetPath);
  // Keep the target's permissions: app configs such as ~/.claude.json are 0600
  // and hold tokens, and a rename would otherwise give them the default 0644.
  const targetMode = await fs
    .stat(targetPath)
    .then((s) => s.mode & 0o777)
    .catch(() => null);

  if (!options?.replacing) {
    try {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
    } catch (error) {
      throw toWriteError(error);
    }
  }

  let tmpCreated = false;
  try {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(tmpPath, "wx").catch((error: unknown) => {
        // A stage left by a crash must not block an existing file forever; a new
        // note still refuses, since its stage may belong to another writer.
        if (
          extractOsCode(error) !== "EEXIST" ||
          (!options?.replacing && targetMode === null)
        )
          throw error;
        // Leave an abandoned stage alone and create a fresh sibling exclusively.
        tmpPath = `${tmpPath}.${randomUUID()}.tmp`;
        return fs.open(tmpPath, "wx");
      });
    } catch (error) {
      throw toOpenStagingError(error);
    }
    tmpCreated = true;

    let writeError: StoreFileError | null = null;
    try {
      if (targetMode !== null && process.platform !== "win32")
        await handle.chmod(targetMode);
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } catch (error) {
      writeError = toWriteError(error);
    } finally {
      try {
        await handle.close();
      } catch (closeError) {
        if (writeError === null) {
          writeError = toWriteError(closeError);
        }
      }
    }
    if (writeError !== null) {
      throw writeError;
    }

    if (options?.beforeRename) {
      await options.beforeRename(tmpPath, targetPath);
    }

    try {
      await renameWithRetry(tmpPath, targetPath);
    } catch (error) {
      throw toWriteError(error);
    }
  } catch (error) {
    if (tmpCreated) {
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
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    throw toReadError(error);
  }
  return parseMemory(raw);
}
