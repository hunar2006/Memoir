import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import {
  INDEX_ERROR_CODES,
  indexFilePath,
  isIndexError,
  openIndex,
  startIndex,
  type IndexLogger,
  type MemoryIndex,
} from "../index/index.js";
import { resolveStorePath } from "../store/index.js";
import { withWriteLock, type WriteLockOptions } from "../store/lock.js";
import {
  TOOL_ERROR_CODES,
  ToolError,
  extractErrorCode,
  mapIndexError,
} from "./errors.js";
import { resolveClientIdentity } from "./identity.js";

export interface IndexFileIdentity {
  readonly exists: boolean;
  readonly dev: bigint;
  readonly ino: bigint;
}

export type ServerLogger = (line: string) => void;

export const defaultServerLogger: ServerLogger = (line: string) => {
  process.stderr.write(`${line}\n`);
};

export interface ToolContextOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly storePath?: string;
  readonly logger?: ServerLogger;
  readonly lockOptions?: WriteLockOptions;
  readonly busyTimeoutMs?: number;
  readonly checkStoreAvailable?: (storePath: string) => Promise<boolean>;
  readonly openIndexFn?: typeof openIndex;
  readonly startIndexFn?: typeof startIndex;
  readonly withWriteLockFn?: typeof withWriteLock;
}

async function readIndexFileIdentity(
  storePath: string,
): Promise<IndexFileIdentity> {
  try {
    const stat = await fs.lstat(indexFilePath(storePath), { bigint: true });
    return {
      exists: stat.isFile(),
      dev: stat.dev,
      ino: stat.ino,
    };
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return { exists: false, dev: 0n, ino: 0n };
    }
    return { exists: false, dev: 0n, ino: 0n };
  }
}

function sameFileIdentity(
  a: IndexFileIdentity | null,
  b: IndexFileIdentity | null,
): boolean {
  if (a === null || b === null) {
    return false;
  }
  return a.exists && b.exists && a.dev === b.dev && a.ino === b.ino;
}

export async function defaultCheckStoreAvailable(
  storePath: string,
): Promise<boolean> {
  try {
    const stat = await fs.stat(storePath);
    if (!stat.isDirectory()) {
      return false;
    }
    await fs.access(storePath, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Seam for P2-05 (per-client permissions).
 * Phase 1 has no permissions layer: every client can read every project that
 * currently has indexed memories. Passing this explicit list into every index
 * read guarantees Phase 2 replaces a single function rather than auditing
 * unfiltered index calls.
 */
export function readableProjects(
  _clientId: string,
  index: MemoryIndex,
): string[] {
  return index.listProjects();
}

export class ToolContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly storePath: string;
  readonly logger: ServerLogger;
  readonly lockOptions: WriteLockOptions;
  readonly busyTimeoutMs?: number;

  private readonly checkStoreAvailableFn: (
    storePath: string,
  ) => Promise<boolean>;
  private readonly openIndexFn: typeof openIndex;
  private readonly startIndexFn: typeof startIndex;
  private readonly withWriteLockFn: typeof withWriteLock;

  private index: MemoryIndex | null = null;
  private indexIdentity: IndexFileIdentity | null = null;
  private closed = false;

  constructor(options: ToolContextOptions = {}) {
    this.env = options.env ?? process.env;
    this.storePath = options.storePath ?? resolveStorePath(this.env);
    this.logger = options.logger ?? defaultServerLogger;
    this.lockOptions = options.lockOptions ?? {};
    this.busyTimeoutMs = options.busyTimeoutMs;
    this.checkStoreAvailableFn =
      options.checkStoreAvailable ?? defaultCheckStoreAvailable;
    this.openIndexFn = options.openIndexFn ?? openIndex;
    this.startIndexFn = options.startIndexFn ?? startIndex;
    this.withWriteLockFn = options.withWriteLockFn ?? withWriteLock;
  }

  get indexLogger(): IndexLogger {
    return this.logger;
  }

  get withLock(): typeof withWriteLock {
    return this.withWriteLockFn;
  }

  logEvent(event: string, fields?: Readonly<Record<string, string | number>>): void {
    const parts = [`[memoir] ${event}`];
    if (fields) {
      for (const [key, value] of Object.entries(fields)) {
        parts.push(`${key}=${String(value)}`);
      }
    }
    this.logger(parts.join(" "));
  }

  async isStoreAvailable(): Promise<boolean> {
    return this.checkStoreAvailableFn(this.storePath);
  }

  async assertStoreAvailable(): Promise<void> {
    const available = await this.isStoreAvailable();
    if (!available) {
      throw new ToolError(TOOL_ERROR_CODES.STORE_UNAVAILABLE);
    }
  }

  /**
   * Startup sequence for `memoir serve`: opens the index in start mode under
   * the store write lock. Failures are logged to stderr and never crash the
   * server: reads will return INDEX_FAILED and saves will still persist with
   * INDEX_STALE.
   */
  async start(): Promise<void> {
    if (this.closed) {
      return;
    }

    const identity = resolveClientIdentity(this.env);
    if (!identity.ok) {
      this.logEvent("startup_identity_unverified", {
        code: TOOL_ERROR_CODES.CLIENT_UNIDENTIFIED,
        reason: identity.reason,
      });
      return;
    }

    const available = await this.isStoreAvailable();
    if (!available) {
      this.logEvent("startup_store_unavailable", {
        code: TOOL_ERROR_CODES.STORE_UNAVAILABLE,
      });
      return;
    }

    try {
      await this.withWriteLockFn(
        this.storePath,
        async (lock) => {
          await lock.assertHeld();
          await this.openWritableIndexUnderLock();
        },
        this.lockOptions,
      );
    } catch (error) {
      this.closeIndex();
      this.logEvent("startup_index_failed", {
        code: extractErrorCode(error) ?? TOOL_ERROR_CODES.INDEX_FAILED,
      });
    }
  }

  /**
   * Replaces or opens a writable index handle. Caller MUST hold the write lock.
   */
  async openWritableIndexUnderLock(): Promise<MemoryIndex> {
    this.closeIndex();
    const started = await this.startIndexFn(this.storePath, {
      logger: this.logger,
      ...(this.busyTimeoutMs !== undefined
        ? { busyTimeoutMs: this.busyTimeoutMs }
        : {}),
    });
    if (this.closed) {
      started.index.close();
      throw new ToolError(TOOL_ERROR_CODES.INTERNAL);
    }
    this.index = started.index;
    this.indexIdentity = await readIndexFileIdentity(this.storePath);
    this.logEvent("index_ready", {
      action: started.action,
      indexed: started.stats.indexed,
      skipped: started.stats.skipped,
    });
    return started.index;
  }

  /**
   * Ensures a writable handle is open for save operations while the caller
   * already holds the write lock. Returns null if the index cannot be opened
   * so saves can still write the file and report INDEX_STALE.
   */
  async ensureWritableIndexUnderLock(): Promise<MemoryIndex | null> {
    const currentIdentity = await readIndexFileIdentity(this.storePath);
    if (
      this.index !== null &&
      !this.index.isClosed &&
      !this.index.isReadOnly &&
      sameFileIdentity(this.indexIdentity, currentIdentity)
    ) {
      return this.index;
    }

    try {
      return await this.openWritableIndexUnderLock();
    } catch (error) {
      this.closeIndex();
      this.logEvent("index_reopen_failed", {
        code: extractErrorCode(error) ?? TOOL_ERROR_CODES.INDEX_FAILED,
      });
      return null;
    }
  }

  /**
   * Re-records the current on-disk index file identity after a handle mutation.
   */
  async refreshIndexIdentity(): Promise<void> {
    if (this.index !== null && !this.index.isClosed) {
      this.indexIdentity = await readIndexFileIdentity(this.storePath);
    }
  }

  /**
   * Invalidates the cached handle (for example after a failed index mutation
   * that may have left the handle unusable).
   */
  invalidateIndex(): void {
    this.closeIndex();
  }

  /**
   * Opens a read-only handle without taking the store write lock.
   */
  private async reopenReadIndex(): Promise<MemoryIndex> {
    this.closeIndex();
    const opened = await this.openIndexFn(this.storePath, {
      mode: "readonly",
      logger: this.logger,
      ...(this.busyTimeoutMs !== undefined
        ? { busyTimeoutMs: this.busyTimeoutMs }
        : {}),
    });
    if (this.closed) {
      opened.close();
      throw new ToolError(TOOL_ERROR_CODES.INTERNAL);
    }
    this.index = opened;
    this.indexIdentity = await readIndexFileIdentity(this.storePath);
    return opened;
  }

  private async ensureReadIndex(): Promise<MemoryIndex> {
    const currentIdentity = await readIndexFileIdentity(this.storePath);
    if (
      this.index !== null &&
      !this.index.isClosed &&
      sameFileIdentity(this.indexIdentity, currentIdentity)
    ) {
      return this.index;
    }

    try {
      return await this.reopenReadIndex();
    } catch (error) {
      this.closeIndex();
      throw mapIndexError(error);
    }
  }

  /**
   * Executes a lock-free read operation against the index. Compares the
   * on-disk index file identity before each call and reopens if replaced.
   * On INDEX_CLOSED, attempts one reopen before mapping to INTERNAL.
   */
  async withReadIndex<T>(operation: (index: MemoryIndex) => T): Promise<T> {
    let index = await this.ensureReadIndex();
    try {
      return operation(index);
    } catch (error) {
      if (isIndexError(error) && error.code === INDEX_ERROR_CODES.INDEX_CLOSED) {
        try {
          index = await this.reopenReadIndex();
        } catch (reopenError) {
          this.closeIndex();
          throw mapIndexError(reopenError);
        }
        try {
          return operation(index);
        } catch (retryError) {
          if (
            isIndexError(retryError) &&
            retryError.code === INDEX_ERROR_CODES.INDEX_CLOSED
          ) {
            this.closeIndex();
            throw new ToolError(TOOL_ERROR_CODES.INTERNAL);
          }
          throw mapIndexError(retryError);
        }
      }
      throw mapIndexError(error);
    }
  }

  /**
   * Test/diagnostic helper to inspect or replace the current index handle.
   */
  getCurrentIndex(): MemoryIndex | null {
    return this.index;
  }

  closeIndex(): void {
    const current = this.index;
    this.index = null;
    this.indexIdentity = null;
    if (current !== null) {
      current.close();
    }
  }

  close(): void {
    this.closed = true;
    this.closeIndex();
  }
}
