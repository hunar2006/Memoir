import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  indexFilePath,
  openIndex,
  startIndex,
  type MemoryIndex,
} from "../index/index.js";
import { withWriteLock, type WriteLock } from "../store/lock.js";
import { errorCode, storeUnavailable, ToolError } from "./errors.js";

export async function assertStoreAvailable(storePath: string): Promise<void> {
  try {
    if (!(await fs.stat(storePath)).isDirectory())
      throw new ToolError("STORE_UNAVAILABLE");
    await fs.access(
      storePath,
      constants.R_OK | constants.W_OK | constants.X_OK,
    );
    // Windows access() ignores ACLs. Test directory creation, which the write lock also needs.
    if (process.platform === "win32") {
      const probe = await fs.mkdtemp(path.join(storePath, ".memoir-access-"));
      await fs.rmdir(probe);
    }
  } catch {
    throw new ToolError("STORE_UNAVAILABLE");
  }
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

  constructor(storePath: string) {
    this.storePath = storePath;
  }

  async start(): Promise<void> {
    try {
      await assertStoreAvailable(this.storePath);
      await withWriteLock(this.storePath, (lock) => this.openForWrite(lock));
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
      logger: () => {},
    });
    this.index = index;
    this.identity = await indexIdentity(this.storePath);
    process.stderr.write(
      `[memoir] indexed=${stats.indexed} skipped=${stats.skipped}\n`,
    );
    return index;
  }

  async writableIndex(lock: WriteLock): Promise<MemoryIndex> {
    const index = this.currentIndex(await indexIdentity(this.storePath));
    return index && !index.isReadOnly ? index : this.openForWrite(lock);
  }

  private async readIndex(): Promise<MemoryIndex> {
    const before = await indexIdentity(this.storePath);
    const current = this.currentIndex(before);
    if (current) return current;
    if (before === null) throw new ToolError("INDEX_FAILED");
    const index = await openIndex(this.storePath, { mode: "readonly" });
    this.index = index;
    this.identity = await indexIdentity(this.storePath);
    if (this.identity === null || this.identity !== before) {
      this.invalidateIndex();
      throw new ToolError("INDEX_FAILED");
    }
    return index;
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
        throw new ToolError("INTERNAL");
      }
    }
  }

  private invalidateIndexOnFailure(error: unknown): void {
    const code = errorCode(error);
    if (code === "INDEX_CLOSED" || code === "INDEX_FAILED")
      this.invalidateIndex();
  }
}
