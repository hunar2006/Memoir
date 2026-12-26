import fs from "node:fs/promises";

// On Windows, another process (an app reading its config, antivirus, an indexer)
// holding a file makes rename, copy and delete fail with EPERM, EBUSY or EACCES
// for a few milliseconds. Every store and git write retries the same way.
const RETRYABLE_FS_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EBUSY",
  "EACCES",
]);
const FS_RETRY_DELAYS_MS: readonly number[] = [
  20, 40, 60, 80, 120, 160, 200, 250,
];

const osCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

async function withRetry<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await op();
    } catch (error) {
      const code = osCode(error);
      const delay = FS_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        code === undefined ||
        !RETRYABLE_FS_CODES.has(code)
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export const readTextFileWithRetry = (file: string) =>
  withRetry(() => fs.readFile(file, "utf8"));

export const renameWithRetry = (from: string, to: string) =>
  withRetry(() => fs.rename(from, to));

export const copyFileWithRetry = (from: string, to: string) =>
  withRetry(() => fs.copyFile(from, to));

/** True once the file is gone; false when it stays locked or cannot be removed. */
export async function removeFileWithRetry(target: string): Promise<boolean> {
  try {
    await withRetry(() => fs.rm(target, { force: true }));
    return true;
  } catch (error) {
    return osCode(error) === "ENOENT";
  }
}
