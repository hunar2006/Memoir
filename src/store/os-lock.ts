import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { WriteLock, WriteLockOptions } from "./lock.js";

const LOCK_FILE_NAME = ".write.lock";
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const LEGACY_STALE_MS = 30_000;

interface LockErrorConstructors {
  readonly LockTimeoutError: new (waitTimeoutMs: number) => Error;
  readonly LockLostError: new () => Error;
}

let cachedLockErrors: LockErrorConstructors | undefined;

async function loadLockErrors(): Promise<LockErrorConstructors> {
  if (cachedLockErrors !== undefined) return cachedLockErrors;
  try {
    const mod = await import("./lock.js");
    cachedLockErrors = {
      LockTimeoutError: mod.LockTimeoutError,
      LockLostError: mod.LockLostError,
    };
    return cachedLockErrors;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND" &&
      import.meta.url.endsWith(".ts")
    ) {
      const mod = (await import("./lock.ts" as string)) as LockErrorConstructors;
      cachedLockErrors = {
        LockTimeoutError: mod.LockTimeoutError,
        LockLostError: mod.LockLostError,
      };
      return cachedLockErrors;
    }
    throw error;
  }
}

export const OS_LOCK_DIR_NAME = ".lock";
export const OS_WRITE_LOCK_DB_NAME = "write.sqlite";
export const OS_LOCK_SENTINEL_TAG = "os-v1";

const SENTINEL_FRESH_MS = 10_000;
const SENTINEL_ASSERT_REFRESH_MS = 20_000;
const SENTINEL_IDLE_REMOVE_MS = 2_000;
const RETRY_BASE_MS = 3;
const RETRY_MAX_MS = 18;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

interface LockConnection {
  readonly realStore: string;
  readonly dbPath: string;
  db: DatabaseSync;
  dbOpen: boolean;
  dev: bigint;
  ino: bigint;
  queue: Promise<void>;
  waiters: number;
  held: boolean;
  sentinelRefreshedAt: number;
  idleTimer: NodeJS.Timeout | undefined;
}

// Module-private per-store lock connections (D-92 / Fable Consultation #3):
// never exported, opened once, DELETE journal mode, timeout=0 so DatabaseSync
// never blocks the Node event loop.
const connections = new Map<string, LockConnection>();

function osCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

function sqlitePrimaryCode(error: unknown): number | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    typeof (error as { errcode?: unknown }).errcode === "number"
  ) {
    return (error as { errcode: number }).errcode & 0xff;
  }
  return undefined;
}

function isSqliteContention(error: unknown): boolean {
  const code = sqlitePrimaryCode(error);
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

function closeDbQuietly(db: DatabaseSync | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Ignore close errors during cleanup.
  }
}

function openLockDatabase(dbPath: string): {
  db: DatabaseSync;
  dev: bigint;
  ino: bigint;
} {
  fsSync.mkdirSync(path.dirname(dbPath), { recursive: true });
  // Ensure the database file exists and is initialized in DELETE journal mode.
  // Never write inside the lock transaction (BEGIN EXCLUSIVE ... ROLLBACK):
  // zero journal file, zero fsync, zero hot journal on crash.
  const db = new DatabaseSync(dbPath, { timeout: 0 });
  try {
    db.exec("PRAGMA busy_timeout = 0;");
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as
        | { journal_mode?: unknown }
        | undefined;
      if (
        typeof mode?.journal_mode !== "string" ||
        mode.journal_mode.toLowerCase() !== "delete"
      ) {
        db.exec("PRAGMA journal_mode = DELETE;");
      }
    } catch (error) {
      // Another process may hold BEGIN EXCLUSIVE right now while we open the
      // already-initialized lock DB; ignore contention here and let the acquire
      // loop retry BEGIN EXCLUSIVE.
      if (!isSqliteContention(error)) throw error;
    }
    const stat = fsSync.statSync(dbPath, { bigint: true });
    return { db, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    closeDbQuietly(db);
    throw error;
  }
}

function getOrOpenConnection(realStore: string): LockConnection {
  const existing = connections.get(realStore);
  if (existing) {
    return existing;
  }
  const dbPath = path.join(realStore, OS_LOCK_DIR_NAME, OS_WRITE_LOCK_DB_NAME);
  const { db, dev, ino } = openLockDatabase(dbPath);
  const conn: LockConnection = {
    realStore,
    dbPath,
    db,
    dbOpen: true,
    dev,
    ino,
    queue: Promise.resolve(),
    waiters: 0,
    held: false,
    sentinelRefreshedAt: 0,
    idleTimer: undefined,
  };
  connections.set(realStore, conn);
  return conn;
}

function closeConnectionDb(conn: LockConnection): void {
  if (!conn.dbOpen) return;
  conn.dbOpen = false;
  closeDbQuietly(conn.db);
}

function reopenConnection(conn: LockConnection): void {
  closeConnectionDb(conn);
  const { db, dev, ino } = openLockDatabase(conn.dbPath);
  conn.db = db;
  conn.dbOpen = true;
  conn.dev = dev;
  conn.ino = ino;
}

function sameDbIdentity(conn: LockConnection): boolean {
  try {
    const stat = fsSync.statSync(conn.dbPath, { bigint: true });
    return stat.dev === conn.dev && stat.ino === conn.ino;
  } catch {
    return false;
  }
}

interface ParsedSentinel {
  readonly kind: "os-v1" | "legacy";
  readonly timestamp: number;
}

function inspectSentinelSync(lockPath: string): ParsedSentinel | "missing" {
  let raw: string;
  try {
    raw = fsSync.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (osCode(error) === "ENOENT") return "missing";
    // Unreadable sentinel: treat as fresh legacy lock so we fail safe.
    return { kind: "legacy", timestamp: Date.now() };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.pid === "number" &&
      typeof parsed.timestamp === "string"
    ) {
      const ts = Date.parse(parsed.timestamp);
      if (Number.isFinite(ts)) {
        return {
          kind: parsed.lock === OS_LOCK_SENTINEL_TAG ? "os-v1" : "legacy",
          timestamp: ts,
        };
      }
    }
  } catch {
    // Fall through to stat-based legacy classification.
  }
  try {
    const stat = fsSync.statSync(lockPath);
    return { kind: "legacy", timestamp: stat.mtimeMs };
  } catch (error) {
    if (osCode(error) === "ENOENT") return "missing";
    return { kind: "legacy", timestamp: Date.now() };
  }
}

function sentinelPayload(): string {
  return `${JSON.stringify({
    pid: process.pid,
    timestamp: new Date().toISOString(),
    token: randomUUID(),
    lock: OS_LOCK_SENTINEL_TAG,
  })}\n`;
}

function writeSentinelExclusive(lockPath: string): "created" | "exists" {
  const payload = sentinelPayload();
  const stage = `${lockPath}.os-stage.${process.pid}.${randomUUID()}`;
  try {
    fsSync.writeFileSync(stage, payload, { flag: "wx", encoding: "utf8" });
    try {
      fsSync.linkSync(stage, lockPath);
      return "created";
    } catch (error) {
      const code = osCode(error);
      if (code === "EEXIST") return "exists";
      // Fallback when hard links are unsupported on the filesystem.
      try {
        fsSync.writeFileSync(lockPath, payload, {
          flag: "wx",
          encoding: "utf8",
        });
        return "created";
      } catch (wxError) {
        if (osCode(wxError) === "EEXIST") return "exists";
        throw wxError;
      }
    }
  } finally {
    try {
      fsSync.unlinkSync(stage);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function refreshSentinelAtomic(lockPath: string): void {
  const payload = sentinelPayload();
  const stage = `${lockPath}.os-refresh.${process.pid}.${randomUUID()}`;
  try {
    fsSync.writeFileSync(stage, payload, { flag: "wx", encoding: "utf8" });
    fsSync.renameSync(stage, lockPath);
  } catch (error) {
    try {
      fsSync.unlinkSync(stage);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

function retireStaleLegacySentinel(lockPath: string): void {
  const retired = `${lockPath}.os-retired.${process.pid}.${randomUUID()}`;
  try {
    fsSync.renameSync(lockPath, retired);
  } catch (error) {
    if (osCode(error) === "ENOENT") return;
    throw error;
  }
  try {
    fsSync.unlinkSync(retired);
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Ensures the legacy `.write.lock` sentinel exists as a fresh `os-v1` record
 * while we hold the SQLite exclusive lock.
 * Returns `false` if a fresh legacy v0.2.3 lock owns `.write.lock` (caller must
 * release the SQLite lock and retry until `waitTimeoutMs`).
 */
function ensureSentinelUnderLock(
  lockPath: string,
  staleThresholdMs: number,
): boolean {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const inspected = inspectSentinelSync(lockPath);
    if (inspected === "missing") {
      if (writeSentinelExclusive(lockPath) === "created") return true;
      continue;
    }
    const ageMs = Date.now() - inspected.timestamp;
    if (inspected.kind === "os-v1") {
      if (ageMs >= 0 && ageMs < SENTINEL_FRESH_MS) return true;
      try {
        refreshSentinelAtomic(lockPath);
      } catch (error) {
        if (!TRANSIENT_FS_CODES.has(osCode(error) ?? "")) throw error;
        continue;
      }
      return true;
    }
    // Legacy or unparseable `.write.lock`
    if (ageMs < staleThresholdMs) {
      return false;
    }
    try {
      retireStaleLegacySentinel(lockPath);
    } catch (error) {
      if (!TRANSIENT_FS_CODES.has(osCode(error) ?? "")) throw error;
    }
  }
  return false;
}

function scheduleIdleSentinelCleanup(conn: LockConnection): void {
  if (conn.idleTimer !== undefined) {
    clearTimeout(conn.idleTimer);
  }
  conn.idleTimer = setTimeout(() => {
    conn.idleTimer = undefined;
    if (conn.held || !conn.dbOpen) return;
    // Acquire briefly under the SQLite lock and unlink only if still os-v1.
    try {
      conn.db.exec("BEGIN EXCLUSIVE");
    } catch {
      return;
    }
    try {
      const lockPath = path.join(conn.realStore, LOCK_FILE_NAME);
      const inspected = inspectSentinelSync(lockPath);
      if (inspected !== "missing" && inspected.kind === "os-v1") {
        try {
          fsSync.unlinkSync(lockPath);
        } catch {
          // Ignore transient cleanup failure; next acquirer re-verifies.
        }
      }
    } finally {
      try {
        conn.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
    }
  }, SENTINEL_IDLE_REMOVE_MS);
  conn.idleTimer.unref();
}

export interface OsWriteLockOptions extends Pick<
  WriteLockOptions,
  "waitTimeoutMs" | "staleThresholdMs"
> {
  /** Override idle sentinel removal delay (ms); 0 disables delayed cleanup. */
  readonly sentinelIdleMs?: number;
  /**
   * Optional ms to keep the SQLite lock handle & os-v1 sentinel warm across
   * burst saves inside a long-lived context/daemon before draining cleanly.
   * Defaults to 0 (immediate drain & handle close).
   */
  readonly keepWarmMs?: number;
}

/**
 * OS-backed per-operation write lock using SQLite `BEGIN EXCLUSIVE` on
 * `<store>/.lock/write.sqlite` (DELETE mode, zero writes inside the transaction)
 * plus a heartbeated legacy `.write.lock` sentinel so v0.2.3 processes fail safe.
 *
 * Kernel releases the lock immediately on process death (< 1 s crash recovery).
 */
export async function withOsWriteLock<T>(
  storePath: string,
  callback: (lock: WriteLock) => Promise<T> | T,
  options: OsWriteLockOptions = {},
): Promise<T> {
  const { LockTimeoutError, LockLostError } = await loadLockErrors();
  const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const staleThresholdMs = options.staleThresholdMs ?? LEGACY_STALE_MS;
  if (
    !Number.isFinite(waitTimeoutMs) ||
    waitTimeoutMs < 0 ||
    !Number.isFinite(staleThresholdMs) ||
    staleThresholdMs <= 0
  ) {
    throw new RangeError(
      "waitTimeoutMs must be non-negative and staleThresholdMs must be positive.",
    );
  }

  const realStore = connections.has(storePath)
    ? storePath
    : await fs.realpath(storePath);
  const lockPath = path.join(realStore, LOCK_FILE_NAME);
  const deadline = performance.now() + waitTimeoutMs;
  const conn = getOrOpenConnection(realStore);
  conn.waiters += 1;

  // In-process FIFO queue so same-process concurrent callers never spin.
  let releaseQueue!: () => void;
  const previous = conn.queue;
  conn.queue = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });

  // Wait for our turn in the in-process FIFO (respecting waitTimeoutMs).
  let queueTimedOut = false;
  if (waitTimeoutMs === 0) {
    await previous;
  } else {
    const remainingForQueue = Math.max(0, deadline - performance.now());
    let queueTimer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      queueTimer = setTimeout(() => resolve("timeout"), remainingForQueue);
      queueTimer.unref();
    });
    const outcome = await Promise.race([
      previous.then(() => "ready" as const),
      timeoutPromise,
    ]);
    if (queueTimer !== undefined) clearTimeout(queueTimer);
    if (outcome === "timeout") {
      queueTimedOut = true;
    }
  }
  if (queueTimedOut) {
    // Wait for previous to finish before releasing our placeholder so FIFO order stays intact.
    void previous.finally(() => {
      conn.waiters -= 1;
      if (conn.waiters === 0 && !conn.held) {
        if (conn.idleTimer !== undefined) {
          clearTimeout(conn.idleTimer);
          conn.idleTimer = undefined;
        }
        closeConnectionDb(conn);
        if (connections.get(realStore) === conn) {
          connections.delete(realStore);
        }
      }
      releaseQueue();
    });
    throw new LockTimeoutError(waitTimeoutMs);
  }

  if (conn.idleTimer !== undefined) {
    clearTimeout(conn.idleTimer);
    conn.idleTimer = undefined;
  }

  let acquired = false;
  try {
    let attempt = 0;
    for (;;) {
      if (!conn.dbOpen) {
        reopenConnection(conn);
      }
      let sqliteLocked = false;
      try {
        conn.db.exec("BEGIN EXCLUSIVE");
        sqliteLocked = true;
      } catch (error) {
        if (!isSqliteContention(error)) {
          // On transient sharing violation / reopened file, try reopening once.
          if (attempt === 0) {
            reopenConnection(conn);
          } else {
            throw error;
          }
        }
      }

      if (sqliteLocked) {
        // Verify our handle still points to the current lock DB on disk.
        if (!sameDbIdentity(conn)) {
          try {
            conn.db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error.
          }
          reopenConnection(conn);
        } else if (ensureSentinelUnderLock(lockPath, staleThresholdMs)) {
          acquired = true;
          conn.held = true;
          conn.sentinelRefreshedAt = performance.now();
          break;
        } else {
          // Active legacy v0.2.3 writer holds `.write.lock`; release SQLite lock and wait.
          try {
            conn.db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error.
          }
        }
      }

      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw new LockTimeoutError(waitTimeoutMs);
      }
      const backoff = Math.min(RETRY_BASE_MS + attempt * 2, RETRY_MAX_MS);
      const jitter = Math.random() * 4;
      await delay(Math.min(remainingMs, backoff + jitter));
      attempt += 1;
    }

    let released = false;
    // D-92 / Review #5: periodically refresh the legacy `.write.lock` sentinel
    // while an OS-locked operation runs so long scans/git ops never let v0.2.3
    // retire the sentinel and enter concurrently.
    const heartbeatMs = Math.max(
      1_000,
      Math.min(SENTINEL_FRESH_MS, Math.floor(staleThresholdMs / 3)),
    );
    const heartbeat = setInterval(() => {
      if (released || !conn.held || !conn.dbOpen) return;
      try {
        const inspected = inspectSentinelSync(lockPath);
        if (inspected !== "missing" && inspected.kind === "os-v1") {
          refreshSentinelAtomic(lockPath);
          conn.sentinelRefreshedAt = performance.now();
        }
      } catch {
        // Best-effort heartbeat; assertHeld will re-verify before mutations.
      }
    }, heartbeatMs);
    heartbeat.unref();

    const lockHandle: WriteLock = {
      async assertHeld(): Promise<void> {
        if (released || !conn.held || !conn.dbOpen) {
          throw new LockLostError();
        }
        const elapsed = performance.now() - conn.sentinelRefreshedAt;
        if (elapsed >= SENTINEL_ASSERT_REFRESH_MS) {
          const inspected = inspectSentinelSync(lockPath);
          if (inspected === "missing" || inspected.kind !== "os-v1") {
            throw new LockLostError();
          }
          refreshSentinelAtomic(lockPath);
          conn.sentinelRefreshedAt = performance.now();
        }
      },
    };

    try {
      return await callback(lockHandle);
    } finally {
      released = true;
      clearInterval(heartbeat);
    }
  } finally {
    conn.waiters -= 1;
    const drainNow = conn.waiters === 0;
    const keepWarmMs = Math.max(0, options.keepWarmMs ?? 0);
    if (acquired) {
      if (drainNow && keepWarmMs === 0) {
        // Remove our os-v1 sentinel while still holding the SQLite exclusive lock
        // so idle stores stay clean and Windows callers can remove temp dirs immediately.
        const inspected = inspectSentinelSync(lockPath);
        if (inspected !== "missing" && inspected.kind === "os-v1") {
          try {
            fsSync.unlinkSync(lockPath);
          } catch {
            // Ignore transient unlink failure; next acquirer re-verifies.
          }
        }
      }
      conn.held = false;
      try {
        conn.db.exec("ROLLBACK");
      } catch {
        // If the connection broke, reopen cleanly on next acquire.
        closeConnectionDb(conn);
      }
      if (!drainNow && (options.sentinelIdleMs ?? SENTINEL_IDLE_REMOVE_MS) > 0) {
        scheduleIdleSentinelCleanup(conn);
      }
    }
    if (drainNow && !conn.held) {
      if (conn.idleTimer !== undefined) {
        clearTimeout(conn.idleTimer);
        conn.idleTimer = undefined;
      }
      if (keepWarmMs > 0 && conn.dbOpen) {
        conn.idleTimer = setTimeout(() => {
          conn.idleTimer = undefined;
          if (conn.waiters > 0 || conn.held) return;
          drainConnectionNow(conn);
        }, keepWarmMs);
        conn.idleTimer.unref();
      } else {
        closeConnectionDb(conn);
        if (connections.get(realStore) === conn) {
          connections.delete(realStore);
        }
      }
    }
    releaseQueue();
  }
}

function drainConnectionNow(conn: LockConnection): void {
  if (conn.idleTimer !== undefined) {
    clearTimeout(conn.idleTimer);
    conn.idleTimer = undefined;
  }
  if (conn.dbOpen && !conn.held) {
    const lockPath = path.join(conn.realStore, LOCK_FILE_NAME);
    let locked = false;
    try {
      conn.db.exec("BEGIN EXCLUSIVE");
      locked = true;
      const inspected = inspectSentinelSync(lockPath);
      if (inspected !== "missing" && inspected.kind === "os-v1") {
        try {
          fsSync.unlinkSync(lockPath);
        } catch {
          // Ignore transient unlink error.
        }
      }
    } catch {
      // Another writer holds the lock; leave its sentinel alone.
    } finally {
      if (locked) {
        try {
          conn.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error.
        }
      }
    }
  }
  closeConnectionDb(conn);
  if (connections.get(conn.realStore) === conn) {
    connections.delete(conn.realStore);
  }
}

/** Immediately drains any warm OS write lock handle & sentinel for `storePath`. */
export async function drainOsWriteLock(storePath: string): Promise<void> {
  const realStore = await fs.realpath(storePath).catch(() => path.resolve(storePath));
  const conn = connections.get(realStore);
  if (conn && !conn.held && conn.waiters === 0) {
    drainConnectionNow(conn);
  }
}

/** Close and drop all cached OS write lock handles (for clean shutdown/tests). */
export function closeAllOsWriteLocks(): void {
  for (const conn of [...connections.values()]) {
    if (conn.held && conn.dbOpen) {
      try {
        conn.db.exec("ROLLBACK");
      } catch {
        // Ignore.
      }
      conn.held = false;
    }
    drainConnectionNow(conn);
  }
  connections.clear();
}

export interface SingletonLockHandle {
  readonly lockPath: string;
  readonly isHeld: boolean;
  release(): void;
}

/**
 * Acquires an OS-backed exclusive singleton lock on a dedicated SQLite file
 * (e.g., `<store>/.lock/daemon.sqlite` or `<store>/.lock/git.sqlite`).
 * Non-blocking when `waitTimeoutMs` is 0 (returns `null` if held elsewhere).
 */
export async function acquireSingletonLock(
  lockFilePath: string,
  waitTimeoutMs = 0,
): Promise<SingletonLockHandle | null> {
  const deadline = performance.now() + Math.max(0, waitTimeoutMs);
  let db: DatabaseSync | undefined;
  let held = false;

  const openAndLock = (): boolean => {
    const opened = openLockDatabase(lockFilePath);
    db = opened.db;
    try {
      db.exec("BEGIN EXCLUSIVE");
      const stat = fsSync.statSync(lockFilePath, { bigint: true });
      if (stat.dev !== opened.dev || stat.ino !== opened.ino) {
        db.exec("ROLLBACK");
        closeDbQuietly(db);
        db = undefined;
        return false;
      }
      held = true;
      return true;
    } catch (error) {
      closeDbQuietly(db);
      db = undefined;
      if (isSqliteContention(error)) return false;
      throw error;
    }
  };

  let attempt = 0;
  for (;;) {
    if (openAndLock()) {
      break;
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      return null;
    }
    await delay(Math.min(remainingMs, Math.min(4 + attempt * 2, 20)));
    attempt += 1;
  }

  return {
    lockPath: lockFilePath,
    get isHeld() {
      return held && db !== undefined;
    },
    release() {
      if (!held) return;
      held = false;
      try {
        db?.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      closeDbQuietly(db);
      db = undefined;
    },
  };
}
