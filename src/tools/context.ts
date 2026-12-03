import { constants } from "node:fs";
import fs from "node:fs/promises";
import {
  indexDir,
  indexFilePath,
  openIndex,
  startIndex,
  type MemoryIndex,
} from "../index/index.js";
import {
  PACKAGE_SAFETY_CONFIG,
  type SaveSafetyConfig,
} from "../safety/config.js";
import { withWriteLock, type WriteLock } from "../store/lock.js";
import { errorCode, storeUnavailable, ToolError } from "./errors.js";

export async function assertStoreAvailable(storePath: string): Promise<void> {
  try {
    if (!(await fs.stat(storePath)).isDirectory())
      throw new ToolError("STORE_UNAVAILABLE");
  } catch {
    throw new ToolError("STORE_UNAVAILABLE");
  }
}

async function classifyIndexFailure(
  storePath: string,
  error: unknown,
): Promise<never> {
  if (errorCode(error) !== "INDEX_FAILED") throw error;

  // The index wraps filesystem errors. Recheck access without creating anything.
  await assertStoreAvailable(storePath);
  const database = indexFilePath(storePath);
  for (const target of [storePath, indexDir(storePath), database]) {
    try {
      if (process.platform === "win32") {
        // W_OK ignores Windows ACLs. An existing-path open checks them.
        const handle = await fs.open(target, "r+");
        await handle.close();
      } else {
        const mode = target === database ? constants.R_OK : constants.X_OK;
        await fs.access(target, constants.W_OK | mode);
      }
    } catch (accessError) {
      const code = errorCode(accessError);
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new ToolError("STORE_UNAVAILABLE");
      }
    }
  }
  throw error;
}

async function indexIdentity(storePath: string): Promise<string | null> {
  try {
    const { dev, ino } = await fs.lstat(indexFilePath(storePath), {
      bigint: true,
    });
    return `${dev}:${ino}`;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new ToolError("INDEX_FAILED");
  }
}

export function readableProjects(
  _client: string,
  index: MemoryIndex,
): string[] {
  // P2-05 replaces this catalog lookup with the client's readable projects.
  return index.listProjects();
}

export class ToolContext {
  private index: MemoryIndex | null = null;
  private identity: string | null = null;
  private pending: Promise<unknown> = Promise.resolve();
  private stopped = false;
  readonly storePath: string;
  readonly safety: SaveSafetyConfig;

  constructor(
    storePath: string,
    safety: SaveSafetyConfig = PACKAGE_SAFETY_CONFIG,
  ) {
    this.storePath = storePath;
    this.safety = safety;
  }

  async start(): Promise<void> {
    try {
      await assertStoreAvailable(this.storePath);
      await withWriteLock(this.storePath, (lock) => this.writableIndex(lock));
    } catch (error) {
      this.invalidateIndex();
      const unavailable =
        errorCode(error) === "STORE_UNAVAILABLE" || storeUnavailable(error);
      process.stderr.write(
        `[memoir] ${unavailable ? "STORE_UNAVAILABLE" : "INDEX_FAILED"}\n`,
      );
    }
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    // Serialize operations sharing the same SQLite handle, including across awaits.
    const result = this.pending.then(() => {
      if (this.stopped) throw new ToolError("INTERNAL");
      return operation();
    });
    this.pending = result.catch(() => {});
    return result;
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.pending;
    this.invalidateIndex();
  }

  invalidateIndex(): void {
    this.index?.close();
    this.index = null;
    this.identity = null;
  }

  private currentIndex(current: string | null): MemoryIndex | null {
    if (
      current !== null &&
      current === this.identity &&
      this.index &&
      !this.index.isClosed
    ) {
      return this.index;
    }
    this.invalidateIndex();
    return null;
  }

  private async openForWrite(lock: WriteLock): Promise<MemoryIndex> {
    this.invalidateIndex();
    await lock.assertHeld();
    const { index, stats } = await startIndex(this.storePath, {
      safety: this.safety,
      assertWriteLock: () => lock.assertHeld(),
    });
    this.index = index;
    this.identity = await indexIdentity(this.storePath);
    process.stderr.write(
      `[memoir] indexed=${stats.indexed} skipped=${stats.skipped}\n`,
    );
    return index;
  }

  async writableIndex(lock: WriteLock): Promise<MemoryIndex> {
    try {
      if (this.index && !this.index.isReadOnly) {
        const index = this.currentIndex(await indexIdentity(this.storePath));
        if (index) return index;
      }
      return await this.openForWrite(lock);
    } catch (error) {
      return classifyIndexFailure(this.storePath, error);
    }
  }

  private async readIndex(): Promise<MemoryIndex> {
    try {
      const before = await indexIdentity(this.storePath);
      const current = this.currentIndex(before);
      if (current) return current;
      if (before === null) throw new ToolError("INDEX_FAILED");
      const index = await openIndex(this.storePath, {
        mode: "readonly",
        safety: this.safety,
      });
      this.index = index;
      this.identity = await indexIdentity(this.storePath);
      if (this.identity === null || this.identity !== before) {
        this.invalidateIndex();
        throw new ToolError("INDEX_FAILED");
      }
      return index;
    } catch (error) {
      return classifyIndexFailure(this.storePath, error);
    }
  }

  async read<T>(read: (index: MemoryIndex) => T): Promise<T> {
    try {
      return read(await this.readIndex());
    } catch (error) {
      this.invalidateIndexOnFailure(error);
      if (errorCode(error) !== "INDEX_CLOSED") throw error;
      try {
        return read(await this.readIndex());
      } catch (retryError) {
        this.invalidateIndexOnFailure(retryError);
        if (errorCode(retryError) === "STORE_UNAVAILABLE") throw retryError;
        throw new ToolError("INTERNAL");
      }
    }
  }

  private invalidateIndexOnFailure(error: unknown): void {
    const code = errorCode(error);
    if (
      code === "INDEX_CLOSED" ||
      code === "INDEX_FAILED" ||
      code === "STORE_UNAVAILABLE"
    )
      this.invalidateIndex();
  }
}
