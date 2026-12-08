import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const LOCK_FILE_NAME = ".write.lock";
export const LOCK_RECOVERY_GUARD_NAME = ".write.lock.recover";
export const LOCK_TIMEOUT_CODE = "LOCK_TIMEOUT";
export const LOCK_LOST_CODE = "LOCK_LOST";

export const LOCK_DEFAULTS = {
  waitTimeoutMs: 5_000,
  staleThresholdMs: 30_000,
  refreshIntervalMs: 5_000,
  retryIntervalMs: 25,
  fsRetryAttempts: 5,
  fsRetryDelayMs: 15,
} as const;

type LockConfig = Record<keyof typeof LOCK_DEFAULTS, number>;
export type WriteLockOptions = Partial<LockConfig> & {
  /** Optional warm-handle keepalive in ms for burst saves on long-lived contexts. */
  readonly keepWarmMs?: number;
};

export interface WriteLock {
  /** Check immediately before each visible write, commit or index update. */
  assertHeld(): Promise<void>;
}

export class LockTimeoutError extends Error {
  readonly code = LOCK_TIMEOUT_CODE;

  constructor(waitTimeoutMs: number) {
    super(`Timed out waiting for write lock after ${waitTimeoutMs}ms.`);
    this.name = "LockTimeoutError";
  }
}

export class LockLostError extends Error {
  readonly code = LOCK_LOST_CODE;

  constructor() {
    super("Write lock ownership was lost.");
    this.name = "LockLostError";
  }
}

class GuardExpiredError extends Error {}

const LEASE_EXPIRED_CODE = "WRITE_LOCK_LEASE_EXPIRED";

class LeaseExpiredError extends Error {
  readonly code = LEASE_EXPIRED_CODE;

  constructor() {
    super("The write lock lease could not be confirmed before it expired.");
  }
}

const GUARD_MARKER_PATTERN =
  /^\.write\.lock\.guard\.(\d+)\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const NEXT = ".write.lock.next";
const RETIRED = ".write.lock.retired";
const TRANSIENT_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const futureObservations = new Map<
  string,
  { version: string; since: number }
>();

type Deadline = { at: number; error(): Error };
type Guard = { marker: string; assertActive(): Promise<void> };

function resolveConfig(options: WriteLockOptions): LockConfig {
  const config: LockConfig = {
    ...LOCK_DEFAULTS,
    refreshIntervalMs:
      options.refreshIntervalMs ??
      Math.min(
        LOCK_DEFAULTS.refreshIntervalMs,
        Math.max(
          1,
          Math.floor(
            (options.staleThresholdMs ?? LOCK_DEFAULTS.staleThresholdMs) / 3,
          ),
        ),
      ),
  };
  for (const key of Object.keys(LOCK_DEFAULTS) as (keyof LockConfig)[]) {
    config[key] = options[key] ?? config[key];
    if (!Number.isFinite(config[key]) || config[key] < 0) {
      throw new RangeError(`${key} must be a non-negative finite number.`);
    }
  }
  if (
    config.refreshIntervalMs <= 0 ||
    config.refreshIntervalMs >= config.staleThresholdMs
  ) {
    throw new RangeError(
      "refreshIntervalMs must be positive and shorter than staleThresholdMs.",
    );
  }
  return config;
}

function code(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
}

function remaining(deadline: Deadline): number {
  const ms = deadline.at - performance.now();
  if (ms <= 0) throw deadline.error();
  return ms;
}

async function withCleanup<T>(
  work: () => Promise<T>,
  cleanup: () => Promise<void>,
): Promise<T> {
  let failure: { error: unknown } | undefined;
  try {
    return await work();
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (!failure) throw error;
      if (
        code(error) !== LOCK_LOST_CODE ||
        code(failure.error) !== LOCK_LOST_CODE
      ) {
        process.emitWarning("Write lock cleanup also failed.", {
          code: code(error) ?? "WRITE_LOCK_CLEANUP",
        });
      }
    }
  }
}

async function ifMissing<T>(
  operation: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}

function parseRecord(
  raw: string,
): { token?: string; timestamp: number } | undefined {
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return;
  }
  if (
    typeof record !== "object" ||
    record === null ||
    !("pid" in record) ||
    typeof record.pid !== "number" ||
    !("timestamp" in record) ||
    typeof record.timestamp !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
      record.timestamp,
    )
  )
    return;
  const timestamp = Date.parse(record.timestamp);
  if (!Number.isFinite(timestamp)) return;
  return {
    timestamp,
    token:
      "token" in record && typeof record.token === "string"
        ? record.token
        : undefined,
  };
}

/**
 * Acquires the store write lock. Uses the OS-backed SQLite lock (D-92) by
 * default for immediate kernel release on process death, or falls back to the
 * legacy `.write.lock` guard protocol when `MEMOIR_LEGACY_LOCK=1`.
 */
async function loadOsLock(): Promise<{
  withOsWriteLock: typeof import("./os-lock.js").withOsWriteLock;
  drainOsWriteLock: typeof import("./os-lock.js").drainOsWriteLock;
}> {
  try {
    return await import("./os-lock.js");
  } catch (error) {
    // Allow direct `node --experimental-strip-types` workers without a `.js`->`.ts` loader.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND" &&
      import.meta.url.endsWith(".ts")
    ) {
      return (await import("./os-lock.ts" as string)) as {
        withOsWriteLock: typeof import("./os-lock.js").withOsWriteLock;
        drainOsWriteLock: typeof import("./os-lock.js").drainOsWriteLock;
      };
    }
    throw error;
  }
}

export async function drainWriteLock(storePath: string): Promise<void> {
  if (process.env.MEMOIR_LEGACY_LOCK === "1") return;
  const { drainOsWriteLock } = await loadOsLock();
  await drainOsWriteLock(storePath);
}

export async function withWriteLock<T>(
  storePath: string,
  callback: (lock: WriteLock) => Promise<T> | T,
  options: WriteLockOptions = {},
): Promise<T> {
  if (process.env.MEMOIR_LEGACY_LOCK === "1") {
    return withLegacyWriteLock(storePath, callback, options);
  }
  const { withOsWriteLock } = await loadOsLock();
  return withOsWriteLock(storePath, callback, {
    waitTimeoutMs: options.waitTimeoutMs,
    staleThresholdMs: options.staleThresholdMs,
    keepWarmMs: options.keepWarmMs,
  });
}

/**
 * Legacy v0.2.3 directory-guard lock (`MEMOIR_LEGACY_LOCK=1`).
 * Holds .write.lock until callback settlement. All mutations use a short-lived
 * guard whose unique child directory binds renames to that guard generation.
 */
export async function withLegacyWriteLock<T>(
  storePath: string,
  callback: (lock: WriteLock) => Promise<T> | T,
  options: WriteLockOptions = {},
): Promise<T> {
  const config = resolveConfig(options);
  const { staleThresholdMs } = config;
  const lockPath = path.join(storePath, LOCK_FILE_NAME);
  const guardPath = path.join(storePath, LOCK_RECOVERY_GUARD_NAME);
  const token = randomUUID();
  const wait: Deadline = {
    at: performance.now() + config.waitTimeoutMs,
    error: () => new LockTimeoutError(config.waitTimeoutMs),
  };

  let acquired = false;
  let leaseIssuedAt = 0;
  let revision = 0;
  let timer: NodeJS.Timeout | undefined;
  let refresh: Promise<void> | undefined;
  let ended = false;

  async function retry<R>(
    operation: () => Promise<R>,
    deadline?: Deadline,
  ): Promise<R> {
    for (let attempt = 0; ; attempt += 1) {
      if (deadline) remaining(deadline);
      try {
        return await operation();
      } catch (error) {
        if (
          !TRANSIENT_ERRORS.has(code(error) ?? "") ||
          attempt >= Math.floor(config.fsRetryAttempts)
        ) {
          throw error;
        }
        const ms = deadline
          ? Math.min(config.fsRetryDelayMs, remaining(deadline))
          : config.fsRetryDelayMs;
        if (ms > 0) await delay(ms);
      }
    }
  }

  async function removeEmpty(
    directory: string,
    deadline?: Deadline,
  ): Promise<void> {
    try {
      await retry(() => fs.rmdir(directory), deadline);
    } catch (error) {
      if (
        code(error) !== "ENOENT" &&
        code(error) !== "ENOTEMPTY" &&
        code(error) !== "EEXIST"
      ) {
        throw error;
      }
    }
  }

  async function removeMarker(
    marker: string,
    deadline?: Deadline,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      for (const file of [NEXT, RETIRED]) {
        await retry(
          () => ifMissing(() => fs.unlink(path.join(marker, file))),
          deadline,
        );
      }
      try {
        await retry(() => ifMissing(() => fs.rmdir(marker)), deadline);
        return;
      } catch (error) {
        if (code(error) !== "ENOTEMPTY" || attempt >= config.fsRetryAttempts)
          throw error;
      }
    }
  }

  function isStale(
    timestamp: number,
    location: string,
    version: string,
  ): boolean {
    const age = Date.now() - timestamp;
    const observed = futureObservations.get(location);
    if (age >= staleThresholdMs) return true;
    if (observed?.version === version) {
      return performance.now() - observed.since >= staleThresholdMs;
    }
    if (age < 0) {
      // Keep observations across short waits. Each heartbeat has a new revision.
      futureObservations.set(location, { version, since: performance.now() });
    } else {
      futureObservations.delete(location);
    }
    return false;
  }

  async function removeGuardLeftover(
    entry: string,
    deadline: Deadline,
    legacyFile: boolean,
  ): Promise<boolean> {
    return retry(async () => {
      const stat = await ifMissing(() => fs.lstat(entry));
      if (!stat) return true;
      if (legacyFile && stat.isDirectory()) return false;
      const version = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}`;
      if (!isStale(stat.mtimeMs, entry, version)) return false;
      remaining(deadline);
      // unlink cannot remove a newly published guard directory.
      if (legacyFile) {
        try {
          await ifMissing(() => fs.unlink(entry));
        } catch (error) {
          if ((await ifMissing(() => fs.lstat(entry)))?.isDirectory())
            return false;
          throw error;
        }
      } else {
        await fs.rm(entry, { recursive: true, force: true });
      }
      futureObservations.delete(entry);
      return true;
    }, deadline);
  }

  async function guardAvailable(deadline: Deadline): Promise<boolean> {
    // Inspect the pathname itself before touching entries under it.
    const stat = await retry(
      () => ifMissing(() => fs.lstat(guardPath)),
      deadline,
    );
    if (stat && !stat.isDirectory()) {
      return removeGuardLeftover(guardPath, deadline, true);
    }
    const entries =
      stat &&
      (await retry(() => ifMissing(() => fs.readdir(guardPath)), deadline));
    if (!entries) {
      futureObservations.delete(guardPath);
      return true;
    }
    let available = true;
    for (const name of entries) {
      const marker = path.join(guardPath, name);
      const match = GUARD_MARKER_PATTERN.exec(name);
      if (!match) {
        if (!(await removeGuardLeftover(marker, deadline, false)))
          available = false;
        continue;
      }
      if (!isStale(Number(match[1]), guardPath, name)) {
        available = false;
        continue;
      }
      try {
        await removeMarker(marker, deadline);
      } catch (error) {
        if (
          code(error) !== "ENOTDIR" &&
          code(error) !== "ENOTEMPTY" &&
          code(error) !== "EEXIST"
        )
          throw error;
        await retry(
          () => fs.rm(marker, { recursive: true, force: true }),
          deadline,
        );
      }
      futureObservations.delete(guardPath);
    }
    if (!available) return false;
    // A delayed remover cannot remove a new guard because it is nonempty.
    await removeEmpty(guardPath, deadline);
    return true;
  }

  async function tryGuard(
    action: (guard: Guard) => Promise<void>,
    deadline: Deadline,
    needed?: () => Promise<boolean>,
  ): Promise<boolean> {
    if (!(await guardAvailable(deadline))) return false;
    if (needed && !(await needed())) return false;

    const preparedAt = performance.now();
    const name = `.write.lock.guard.${Date.now()}.${randomUUID()}`;
    const stage = path.join(storePath, name);
    let marker = path.join(stage, name);
    let published = false;

    await retry(() => fs.mkdir(stage), deadline);
    return await withCleanup(
      async () => {
        try {
          await retry(() => fs.mkdir(marker), deadline);
          await retry(async () => {
            if (performance.now() - preparedAt >= staleThresholdMs)
              throw new GuardExpiredError();
            try {
              await fs.rename(stage, guardPath);
            } catch (error) {
              // Windows reports EPERM when the rename destination is a directory.
              if (
                code(error) === "EPERM" &&
                (await ifMissing(() => fs.stat(guardPath)))
              )
                return;
              throw error;
            }
            published = true;
          }, deadline);
        } catch (error) {
          if (
            code(error) !== "EEXIST" &&
            code(error) !== "ENOTEMPTY" &&
            code(error) !== "ENOENT"
          )
            throw error;
        }
        if (!published) return false;
        marker = path.join(guardPath, name);

        async function assertActive(): Promise<void> {
          const exists = await retry(
            () => ifMissing(() => fs.stat(marker)),
            deadline,
          );
          if (!exists || performance.now() - preparedAt >= staleThresholdMs) {
            throw new GuardExpiredError();
          }
        }
        await assertActive();
        await action({ marker, assertActive });
        return true;
      },
      async () => {
        await removeMarker(marker);
        if (published) await removeEmpty(guardPath);
        else await retry(() => ifMissing(() => fs.rmdir(stage)));
      },
    ).catch((error: unknown) => {
      if (error instanceof GuardExpiredError) return false;
      throw error;
    });
  }

  async function waitForRetry(deadline: Deadline): Promise<void> {
    const jitter = (Math.random() * config.retryIntervalMs) / 2;
    const ms = Math.min(config.retryIntervalMs + jitter, remaining(deadline));
    if (ms > 0) await delay(ms);
  }

  async function useGuard(
    action: (guard: Guard) => Promise<void>,
    deadline: Deadline = {
      at: performance.now() + staleThresholdMs,
      error: () => new Error("Timed out waiting for the write lock guard."),
    },
  ): Promise<void> {
    while (!(await tryGuard(action, deadline))) await waitForRetry(deadline);
  }

  async function inspectLock(deadline?: Deadline) {
    const raw = await retry(
      () => ifMissing(() => fs.readFile(lockPath, "utf8")),
      deadline,
    );
    if (raw === undefined) return;
    const parsed = parseRecord(raw);
    if (parsed) return { ...parsed, version: raw };
    const stat = await retry(
      () => ifMissing(() => fs.stat(lockPath)),
      deadline,
    );
    if (stat)
      return {
        timestamp: stat.mtimeMs,
        token: undefined,
        version: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}:${raw}`,
      };
  }

  function canAcquire(
    current: Awaited<ReturnType<typeof inspectLock>>,
  ): boolean {
    if (!current) {
      futureObservations.delete(lockPath);
      return true;
    }
    return isStale(current.timestamp, lockPath, current.version);
  }

  function payload(): string {
    return `${JSON.stringify({
      pid: process.pid,
      timestamp: new Date(Date.now()).toISOString(),
      token,
      revision: ++revision,
    })}\n`;
  }

  async function retireLock(guard: Guard, deadline?: Deadline): Promise<void> {
    const retired = path.join(guard.marker, RETIRED);
    // Removing the exact marker fences this destination even if the old guard resumes.
    await retry(() => fs.rename(lockPath, retired), deadline);
    futureObservations.delete(lockPath);
  }

  async function acquire(guard: Guard): Promise<void> {
    const current = await inspectLock(wait);
    if (!canAcquire(current)) return;
    if (current) await ifMissing(() => retireLock(guard, wait));

    const handle = await retry(async () => {
      await guard.assertActive();
      remaining(wait);
      try {
        return await fs.open(lockPath, "wx");
      } catch (error) {
        if (code(error) !== "EEXIST") throw error;
      }
    }, wait);
    if (!handle) return;

    await withCleanup(
      async () => {
        await withCleanup(
          async () => {
            await guard.assertActive();
            leaseIssuedAt = performance.now();
            await handle.writeFile(payload(), "utf8");
          },
          () => handle.close(),
        );
        await guard.assertActive();
        acquired = true;
      },
      async () => {
        // An incomplete record has no reliable token. Only its original guard may retire it.
        if (!acquired) await ifMissing(() => retireLock(guard));
      },
    );
  }

  function checkLease(): void {
    if (ended || leaseExpired()) {
      throw new LeaseExpiredError();
    }
  }

  function leaseExpired(): boolean {
    return performance.now() - leaseIssuedAt >= staleThresholdMs;
  }

  async function checkOwner(): Promise<void> {
    const current = await inspectLock();
    if (!current || (current.token !== undefined && current.token !== token)) {
      throw new LockLostError();
    }
    if (current.token === undefined)
      throw new Error("Could not confirm write lock ownership.");
  }

  async function release(): Promise<void> {
    let retired = false;
    try {
      await useGuard(async (guard) => {
        await checkOwner();
        try {
          await retireLock(guard);
        } catch (error) {
          if (code(error) !== "ENOENT") throw error;
          await checkOwner();
          throw new GuardExpiredError();
        }
        retired = true;
      });
    } catch (error) {
      if (!retired) throw error;
      process.emitWarning("Write lock guard cleanup failed after release.", {
        code: code(error) ?? "WRITE_LOCK_CLEANUP",
      });
    }
  }

  function startHeartbeat(): void {
    timer = setInterval(() => {
      if (refresh) return;
      const deadline = {
        at: leaseIssuedAt + staleThresholdMs,
        error: () => new LeaseExpiredError(),
      };
      refresh = useGuard(async (guard) => {
        checkLease();
        await checkOwner();
        const next = path.join(guard.marker, NEXT);
        const issuedAt = performance.now();
        await retry(
          () => fs.writeFile(next, payload(), { flag: "wx" }),
          deadline,
        );
        await retry(async () => {
          checkLease();
          try {
            await fs.rename(next, lockPath);
          } catch (error) {
            if (code(error) !== "ENOENT") throw error;
            await checkOwner();
            throw new GuardExpiredError();
          }
        }, deadline);
        leaseIssuedAt = issuedAt;
      }, deadline)
        .catch((error: unknown) => {
          if (
            error instanceof LockLostError ||
            error instanceof LeaseExpiredError
          ) {
            clearInterval(timer);
          } else {
            process.emitWarning("Write lock heartbeat failed.", {
              code: code(error) ?? "WRITE_LOCK_HEARTBEAT",
            });
          }
        })
        .finally(() => {
          refresh = undefined;
        });
    }, config.refreshIntervalMs);
    timer.unref();
  }

  return withCleanup(
    async () => {
      // Staged guards never share a name. A later caller can collect an abandoned stage.
      const entries = await retry(() => fs.readdir(storePath), wait);
      for (const name of entries) {
        const match = GUARD_MARKER_PATTERN.exec(name);
        if (match) {
          const stage = path.join(storePath, name);
          if (!isStale(Number(match[1]), stage, name)) continue;
          await removeMarker(path.join(stage, name), wait);
          await retry(() => ifMissing(() => fs.rmdir(stage)), wait);
          futureObservations.delete(stage);
        }
      }

      for (;;) {
        await tryGuard(acquire, wait, async () =>
          canAcquire(await inspectLock(wait)),
        );
        if (acquired && !leaseExpired()) break;
        if (acquired) {
          acquired = false;
          // The lease expired during guard cleanup, before the callback could run.
          await release().catch((error: unknown) => {
            if (!(error instanceof LockLostError)) throw error;
          });
        }
        await waitForRetry(wait);
      }

      remaining(wait);
      startHeartbeat();
      return await callback({
        async assertHeld() {
          await checkOwner();
          checkLease();
        },
      });
    },
    async () => {
      clearInterval(timer);
      await refresh;
      ended = true;
      if (!acquired) return;

      const expired = leaseExpired();
      await release();
      if (expired) {
        process.emitWarning("Write lock lease expired before release.", {
          code: LEASE_EXPIRED_CODE,
        });
      }
    },
  );
}
