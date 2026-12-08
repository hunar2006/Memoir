import fsSync from "node:fs";
import {
  journalDbPath,
  openGitJournal,
  type EnqueueSaveInput,
  type GitJournal,
  type JournalFlushOptions,
  type JournalFlushResult,
} from "./journal.js";

const DEFAULT_DEBOUNCE_MS = 1_000;
const DEFAULT_BATCH_TRIGGER = 50;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * D-93: background git commits ship behind `MEMOIR_BACKGROUND_GIT=1` until
 * reviewed and promoted to default.
 */
export function isBackgroundGitEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  return process.env.MEMOIR_BACKGROUND_GIT === "1";
}

/**
 * Synchronously drains `<store>/.journal/commits.sqlite` if it exists.
 * Fast-paths to `null` with zero SQLite opens when no journal file is present.
 */
export async function flushGitJournalIfPresent(
  storePath: string,
  options?: JournalFlushOptions,
): Promise<JournalFlushResult | null> {
  if (!fsSync.existsSync(journalDbPath(storePath))) {
    return null;
  }
  const journal = openGitJournal(storePath);
  try {
    let totalCommitted = 0;
    let totalAlready = 0;
    let totalExternal = 0;
    let tipOid: string | undefined;
    for (;;) {
      const step = await journal.flush(options);
      totalCommitted += step.committed;
      totalAlready += step.alreadyCommitted;
      totalExternal += step.externalSkipped;
      if (step.tipOid !== undefined) tipOid = step.tipOid;
      if (step.status === "empty") {
        return {
          status: totalCommitted + totalAlready + totalExternal > 0 ? "ok" : "empty",
          committed: totalCommitted,
          alreadyCommitted: totalAlready,
          externalSkipped: totalExternal,
          remaining: 0,
          ...(tipOid !== undefined ? { tipOid } : {}),
        };
      }
      if (step.status !== "ok" || step.remaining === 0) {
        return {
          ...step,
          committed: totalCommitted,
          alreadyCommitted: totalAlready,
          externalSkipped: totalExternal,
          ...(tipOid !== undefined ? { tipOid } : {}),
        };
      }
    }
  } finally {
    journal.close();
  }
}

/**
 * True if `<store>/.journal/commits.sqlite` exists and still holds an
 * uncommitted entry for `relPath` (used by `deleteMemory` after flushing).
 */
export function hasUncommittedJournalPath(
  storePath: string,
  relPath: string,
): boolean {
  if (!fsSync.existsSync(journalDbPath(storePath))) {
    return false;
  }
  const journal = openGitJournal(storePath);
  try {
    return journal.hasUncommittedPath(relPath);
  } finally {
    journal.close();
  }
}

export interface BackgroundGitCommitterOptions {
  readonly debounceMs?: number;
  readonly batchTrigger?: number;
  readonly stderr?: (line: string) => void;
  readonly flushOptions?: JournalFlushOptions;
}

/**
 * Manages durable background git journal enqueueing and debounced batched
 * `git fast-import` flushes for one store (D-93).
 */
export class BackgroundGitCommitter {
  private readonly storePath: string;
  private readonly debounceMs: number;
  private readonly batchTrigger: number;
  private readonly stderr: (line: string) => void;
  private readonly flushOptions: JournalFlushOptions | undefined;
  private journal: GitJournal | null = null;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<JournalFlushResult> | null = null;
  private pendingSinceFlush = 0;
  private backoffMs = INITIAL_BACKOFF_MS;
  private warnedFailure = false;
  private closed = false;
  private readonly inFlightPaths = new Set<string>();

  constructor(storePath: string, options?: BackgroundGitCommitterOptions) {
    this.storePath = storePath;
    this.debounceMs = options?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.batchTrigger = options?.batchTrigger ?? DEFAULT_BATCH_TRIGGER;
    this.stderr =
      options?.stderr ?? ((line: string) => process.stderr.write(line));
    this.flushOptions = options?.flushOptions;
  }

  private ensureJournal(): GitJournal {
    if (!this.journal) {
      this.journal = openGitJournal(this.storePath);
    }
    return this.journal;
  }

  /**
   * Records durable intent BEFORE `<id>.md` is written to disk without
   * triggering a flush yet, so a concurrent flush can never retire an in-flight
   * rename as `external_skipped` (D-93 / Review #4). Call `markPublished` once
   * `writeFileAtomic` finishes.
   */
  stageSave(input: EnqueueSaveInput): number {
    if (this.closed) {
      throw new Error("Background git committer is closed");
    }
    this.inFlightPaths.add(input.relPath);
    try {
      return this.ensureJournal().enqueueSave(input);
    } catch (error) {
      this.inFlightPaths.delete(input.relPath);
      throw error;
    }
  }

  /** Marks a staged save's file as published on disk and schedules batched flush. */
  markPublished(relPath: string, wroteFile: boolean): void {
    this.inFlightPaths.delete(relPath);
    if (!wroteFile || this.closed) return;
    this.pendingSinceFlush += 1;
    this.scheduleFlush(
      this.pendingSinceFlush >= this.batchTrigger ? 0 : this.debounceMs,
    );
  }

  enqueueSave(input: EnqueueSaveInput): number {
    if (this.closed) {
      throw new Error("Background git committer is closed");
    }
    const seq = this.ensureJournal().enqueueSave(input);
    this.pendingSinceFlush += 1;
    this.scheduleFlush(this.pendingSinceFlush >= this.batchTrigger ? 0 : this.debounceMs);
    return seq;
  }

  private scheduleFlush(delayMs: number): void {
    if (this.closed) return;
    if (delayMs === 0) {
      if (this.timer !== undefined) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      void this.flushNow().catch(() => {});
      return;
    }
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flushNow().catch(() => {});
    }, delayMs);
    this.timer.unref();
  }

  async flushNow(): Promise<JournalFlushResult> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.inFlight !== null) {
      return this.inFlight;
    }
    if (!this.journal && !fsSync.existsSync(journalDbPath(this.storePath))) {
      return {
        status: "empty",
        committed: 0,
        alreadyCommitted: 0,
        externalSkipped: 0,
        remaining: 0,
      };
    }

    const run = (async (): Promise<JournalFlushResult> => {
      const journal = this.ensureJournal();
      this.pendingSinceFlush = 0;
      let totalCommitted = 0;
      let totalAlready = 0;
      let totalExternal = 0;
      let tipOid: string | undefined;
      let lastResult: JournalFlushResult = {
        status: "empty",
        committed: 0,
        alreadyCommitted: 0,
        externalSkipped: 0,
        remaining: 0,
      };

      try {
        for (;;) {
          const step = await journal.flush({
            ...this.flushOptions,
            ...(this.inFlightPaths.size > 0
              ? { skipPaths: new Set(this.inFlightPaths) }
              : {}),
          });
          totalCommitted += step.committed;
          totalAlready += step.alreadyCommitted;
          totalExternal += step.externalSkipped;
          if (step.tipOid !== undefined) tipOid = step.tipOid;
          lastResult = {
            ...step,
            committed: totalCommitted,
            alreadyCommitted: totalAlready,
            externalSkipped: totalExternal,
            ...(tipOid !== undefined ? { tipOid } : {}),
          };
          if (step.status === "empty" || step.remaining === 0) {
            this.backoffMs = INITIAL_BACKOFF_MS;
            this.warnedFailure = false;
            return lastResult;
          }
          if (
            step.status === "ok" &&
            step.committed === 0 &&
            step.alreadyCommitted === 0 &&
            step.externalSkipped === 0
          ) {
            // Remaining rows are still in-flight; markPublished will schedule the next flush.
            return lastResult;
          }
          if (step.status !== "ok") {
            if (step.status === "failed" && !this.warnedFailure) {
              this.warnedFailure = true;
              this.stderr("[memoir] GIT_BACKGROUND_FLUSH_FAILED\n");
            }
            if (!this.closed) {
              const retryDelay = this.backoffMs;
              this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
              this.scheduleFlush(retryDelay);
            }
            return lastResult;
          }
        }
      } catch (error) {
        if (!this.warnedFailure) {
          this.warnedFailure = true;
          this.stderr("[memoir] GIT_BACKGROUND_FLUSH_FAILED\n");
        }
        if (!this.closed) {
          const retryDelay = this.backoffMs;
          this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
          this.scheduleFlush(retryDelay);
        }
        return {
          status: "failed",
          committed: totalCommitted,
          alreadyCommitted: totalAlready,
          externalSkipped: totalExternal,
          remaining: journal.pendingCount(),
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();

    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) {
        this.inFlight = null;
      }
      if (!this.closed && this.pendingSinceFlush > 0) {
        this.scheduleFlush(this.debounceMs);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      if (this.inFlight !== null) {
        await this.inFlight;
      }
      if (this.journal && this.journal.pendingCount() > 0) {
        await this.flushNow();
      }
    } catch {
      // Best-effort flush on shutdown; durable entries remain queued in SQLite.
    } finally {
      this.journal?.close();
      this.journal = null;
    }
  }
}
